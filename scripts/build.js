// Build: inline every module, every rule of CSS and the shell into ONE file.
//
// WHY ONE FILE. dist/index.html has zero subresources — no <script src>, no
// <link rel=stylesheet>, no fonts, no fetch. The moment the page references
// nothing, the question "does this app know it is mounted at /actuarial/?"
// stops having an answer, because there is no URL that could resolve against a
// wrong base. The same bytes work at file://, at localhost, at the container's
// "/", and at alienbushman.com/actuarial/.
//
// That is the precise inverse of how tsedeq broke: its build baked a prefix
// into asset URLs, the prefix knowledge lived in uncommitted files in a sibling
// working tree, and a stray `git checkout` removed it while the status-code
// smoke test kept passing for nine days.
//
// WHY A CLASSIC <script>, NOT type="module". Chrome refuses module scripts on
// file:// origins — they are fetched with CORS and file:// is an opaque origin.
// A type="module" page fails on double-click while working perfectly over HTTP,
// which breaks exactly the scenario the single-file design exists to promise.
// So this script compiles ESM down to a function registry rather than
// concatenating module bodies.
//
// WHY NOT A REAL PARSER. Writing one in a zero-dependency script is out of
// scope, and pretending a regex is one is how bundlers silently corrupt code.
// Instead the project commits to a documented SUBSET of ESM — "the inliner
// dialect" — narrow enough that a line-oriented transform is provably correct
// on it, and the build FAILS LOUDLY on anything outside it, naming file and
// line. A dialect violation is a build error, never a best-effort guess.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..');
const ENTRY = 'src/ui/main.js';

/** Read a repo-relative file, normalising CRLF so a Windows checkout builds byte-identically. */
function read(key) {
  return readFileSync(resolve(ROOT, key), 'utf8').replace(/\r\n/g, '\n');
}

function fail(key, lineNo, message) {
  throw new Error(`${key}:${lineNo + 1}  ${message}`);
}

/**
 * Resolve './x.js' against 'src/ui/main.js' purely lexically.
 * No filesystem probing: a typo must be an error, not a lucky hit on a
 * neighbouring file.
 */
export function resolveKey(fromKey, spec) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) {
    throw new Error(`bare specifier "${spec}" — the dialect allows only relative paths`);
  }
  const parts = fromKey.split('/').slice(0, -1);
  for (const seg of spec.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      if (parts.length === 0) throw new Error(`"${spec}" escapes the repo root`);
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.join('/');
}

const RE_IMPORT_NAMED = /^import\s+\{([^}]*)\}\s+from\s+'([^']+)';?\s*$/;
const RE_IMPORT_STAR = /^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+'([^']+)';?\s*$/;
const RE_EXPORT_LIST = /^export\s+\{([^}]*)\}\s*;?\s*$/;
const RE_EXPORT_DECL = /^export\s+(async\s+function|function|const|class)\s/;

/**
 * Transform one module's source into a body the registry can run, preserving
 * the line COUNT exactly.
 *
 * The line-for-line rule is not tidiness. Without source maps — and a source
 * map is a second file, which the single-file design does not permit — a
 * runtime stack trace in the browser is the only debugging tool left. Keeping
 * line numbers means a trace points at the right line of the right module.
 */
export function transformModule(key, source) {
  const lines = source.split('\n');
  const deps = [];
  const exportPairs = []; // [externalName, localName]
  const out = [];
  let seenCode = false;

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const trimmed = line.trim();

    // --- things the dialect refuses outright -------------------------------
    if (/^export\s+default\b/.test(trimmed)) {
      fail(key, n, 'export default is not in the inliner dialect — use a named export');
    }
    if (/^export\s+\*/.test(trimmed)) {
      fail(key, n, 'export * is not in the inliner dialect — list the names');
    }
    if (/^export\s+\{[^}]*\}\s+from\b/.test(trimmed)) {
      fail(key, n, 're-export (export … from) is not in the inliner dialect — import then export');
    }
    if (/^export\s+(let|var)\s/.test(trimmed)) {
      // ESM has live bindings; this dialect copies exported values once, at
      // module-evaluation time. Rather than emulate live bindings, forbid the
      // only construct that could observe the difference. Mutable module state
      // lives behind a function.
      fail(key, n, 'export let/var is not in the inliner dialect — the loader copies values once, so a later reassignment would not propagate. Put mutable state behind a function.');
    }
    if (/^import\s+[A-Za-z_$]/.test(trimmed) && !RE_IMPORT_STAR.test(trimmed)) {
      fail(key, n, 'default import is not in the inliner dialect — use a named import');
    }
    if (/^import\s+'/.test(trimmed)) {
      fail(key, n, 'side-effect import is not in the inliner dialect');
    }
    if (/\bimport\s*\(/.test(line)) {
      fail(key, n, 'dynamic import() is not in the inliner dialect — everything is bundled ahead of time');
    }
    if (/^await\s/.test(trimmed)) {
      fail(key, n, 'top-level await is not in the inliner dialect — module bodies run synchronously in the registry');
    }
    if (trimmed.startsWith('import ') && !RE_IMPORT_NAMED.test(trimmed) && !RE_IMPORT_STAR.test(trimmed)) {
      fail(key, n, `unrecognised import form — the dialect allows exactly:\n    import { a, b as c } from './x.js';\n    import * as ns from './x.js';\n  on one line, single-quoted, with the .js extension`);
    }

    // --- imports ------------------------------------------------------------
    let m = RE_IMPORT_NAMED.exec(trimmed);
    if (m) {
      if (seenCode) fail(key, n, 'imports must all precede any code');
      const dep = resolveKey(key, m[2]);
      deps.push(dep);
      const bindings = m[1].split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
        const parts = s.split(/\s+as\s+/);
        // `import { a as b }` — external name `a`, local name `b`.
        return parts.length === 2 ? `${parts[0]}: ${parts[1]}` : parts[0];
      });
      out.push(`var { ${bindings.join(', ')} } = __require(${JSON.stringify(dep)});`);
      continue;
    }
    m = RE_IMPORT_STAR.exec(trimmed);
    if (m) {
      if (seenCode) fail(key, n, 'imports must all precede any code');
      const dep = resolveKey(key, m[2]);
      deps.push(dep);
      out.push(`var ${m[1]} = __require(${JSON.stringify(dep)});`);
      continue;
    }

    // --- export list --------------------------------------------------------
    m = RE_EXPORT_LIST.exec(trimmed);
    if (m) {
      for (const spec of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        const parts = spec.split(/\s+as\s+/);
        // `export { a as b }` — local name `a`, external name `b`.
        if (parts.length === 2) exportPairs.push([parts[1], parts[0]]);
        else exportPairs.push([parts[0], parts[0]]);
      }
      out.push('');
      continue;
    }

    // --- export declaration -------------------------------------------------
    if (RE_EXPORT_DECL.test(line)) {
      if (!line.startsWith('export ')) {
        fail(key, n, 'an exported declaration must start at column 0');
      }
      const rest = line.slice('export '.length);
      const nameMatch = /^(?:async\s+function|function|const|class)\s+([A-Za-z_$][\w$]*)/.exec(rest);
      if (!nameMatch) fail(key, n, 'could not read the exported name');
      exportPairs.push([nameMatch[1], nameMatch[1]]);
      out.push(rest);
      seenCode = true;
      continue;
    }

    if (trimmed !== '' && !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*')) {
      seenCode = true;
    }
    out.push(line);
  }

  if (out.length !== lines.length) {
    throw new Error(`${key}: internal error — line count changed (${lines.length} -> ${out.length})`);
  }

  // Sorted so the emitted bytes are stable regardless of declaration-order churn.
  const seen = new Set();
  const assigns = exportPairs
    .filter(([ext]) => (seen.has(ext) ? false : (seen.add(ext), true)))
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([ext, local]) => `__x[${JSON.stringify(ext)}] = ${local};`)
    .join(' ');

  return { body: out.join('\n'), deps, assigns, exportNames: [...seen] };
}

/** Depth-first walk from the entry, refusing cycles, returning topological order. */
export function graph(entry = ENTRY) {
  const modules = new Map();
  const order = [];
  const colour = new Map();

  function visit(key, stack) {
    const c = colour.get(key);
    if (c === 'black') return;
    if (c === 'grey') {
      throw new Error(`import cycle: ${[...stack, key].join(' -> ')}`);
    }
    colour.set(key, 'grey');
    const path = resolve(ROOT, key);
    if (!existsSync(path)) {
      throw new Error(`module not found: ${key} (imported from ${stack[stack.length - 1] ?? 'entry'})`);
    }
    const mod = transformModule(key, read(key));
    modules.set(key, mod);
    for (const dep of mod.deps) visit(dep, [...stack, key]);
    colour.set(key, 'black');
    order.push(key); // post-order: dependencies first
  }

  visit(entry, []);
  return { modules, order };
}

/** Emit the whole graph as one classic script. */
export function bundle(entry = ENTRY) {
  const { modules, order } = graph(entry);
  const parts = [];
  parts.push("(function () {\n'use strict';");
  parts.push('var __m = Object.create(null);');
  parts.push('var __c = Object.create(null);');
  parts.push('function __require(k) {');
  parts.push('  if (k in __c) return __c[k];');
  parts.push('  var f = __m[k];');
  parts.push('  if (!f) throw new Error("module not bundled: " + k);');
  parts.push('  var x = Object.create(null);');
  parts.push('  __c[k] = x;');
  parts.push('  f(x, __require);');
  parts.push('  return x;');
  parts.push('}');
  for (const key of order) {
    const mod = modules.get(key);
    parts.push(`__m[${JSON.stringify(key)}] = function (__x, __require) {`);
    parts.push(mod.body);
    parts.push(mod.assigns);
    parts.push('};');
  }
  parts.push(`__require(${JSON.stringify(entry)});`);
  parts.push('})();');
  return { js: parts.join('\n'), order, modules };
}

/**
 * Escape a JS payload so it can sit inside <script> in an HTML document.
 * Both substitutions are semantics-preserving in JavaScript: inside a string
 * literal "<\/script>" === "</script>", inside a regex /<\/script>/ is the
 * correct escape, and outside a literal neither sequence can legally occur.
 */
function escapeForScript(js) {
  return js.split('</script').join('<\\/script').split('<!--').join('<\\!--');
}

/** There is no equivalent safe escape for CSS, so the build asserts instead. */
function assertCssSafe(css) {
  if (css.includes('</style')) throw new Error('app.css contains "</style", which cannot be safely inlined');
  if (/@import/.test(css)) throw new Error('app.css uses @import — that is a subresource, and this page has none');
  if (/url\(\s*['"]?https?:/i.test(css)) throw new Error('app.css references a remote url() — the page must load nothing');
}

/**
 * Refuse to write a page that reaches for the network.
 *
 * This is the assertion that keeps the mount-point-agnostic property true
 * forever. A page that 404s its own script under a prefix while still
 * answering 200 at the top level is the tsedeq failure shape exactly, and this
 * is where it gets caught — at build time, not nine days into a deploy.
 */
export function assertSelfContained(html) {
  const problems = [];
  if (/<script[^>]+\bsrc=/i.test(html)) problems.push('a <script src=…>');
  if (/<link[^>]+rel=["']?stylesheet/i.test(html)) problems.push('a stylesheet <link>');
  if (/@import/i.test(html)) problems.push('an @import');
  if (/url\(\s*['"]?https?:/i.test(html)) problems.push('a remote url()');
  if (/\bsrc=["'](?!data:)[^"']+["']/i.test(html)) problems.push('an element with a non-data src');
  // href is allowed for in-page fragments, for data: (the favicon is inline —
  // it is bytes already in the document, not a fetch), and for https links a
  // human clicks. The property being protected is "the page loads nothing to
  // render", not "the page contains no href".
  for (const m of html.matchAll(/\bhref=["']([^"']*)["']/gi)) {
    const v = m[1];
    if (!v.startsWith('#') && !v.startsWith('https://') && !v.startsWith('data:')) {
      problems.push(`href="${v}"`);
    }
  }
  if (problems.length) {
    throw new Error(`dist/index.html is not self-contained — found ${problems.join(', ')}`);
  }
  return true;
}

/** Build the page in memory. Exported so tests can build without touching disk. */
export function buildHtml({ gitSha = '', buildTime = '' } = {}) {
  const shell = read('src/ui/index.html');
  const css = read('src/ui/app.css');
  assertCssSafe(css);
  const { js, order } = bundle();

  for (const marker of ['<!--INLINE:CSS-->', '<!--INLINE:JS-->', '<!--INLINE:STAMP-->']) {
    const count = shell.split(marker).length - 1;
    if (count !== 1) {
      throw new Error(`src/ui/index.html must contain exactly one ${marker} (found ${count})`);
    }
  }

  // Hashed BEFORE the stamp is inserted, so the stamp is never self-referential
  // and the build stays deterministic when GIT_SHA is unset — which is what
  // makes "the committed dist is current" a testable claim.
  const contentHash = createHash('sha256').update(css).update(js).update(shell).digest('hex').slice(0, 12);
  const stamp = `<meta name="x-actuarial-build" content="${gitSha || 'local'} ${contentHash}${buildTime ? ' ' + buildTime : ''}">`;

  const html = shell
    .replace('<!--INLINE:CSS-->', `<style>\n${css}\n</style>`)
    .replace('<!--INLINE:JS-->', `<script>\n${escapeForScript(js)}\n</script>`)
    .replace('<!--INLINE:STAMP-->', stamp);

  assertSelfContained(html);
  return { html, contentHash, moduleCount: order.length, order };
}

export function main() {
  const gitSha = process.env.GIT_SHA || '';
  const buildTime = process.env.BUILD_TIME || '';
  const { html, contentHash, moduleCount } = buildHtml({ gitSha, buildTime });
  mkdirSync(resolve(ROOT, 'dist'), { recursive: true });
  writeFileSync(resolve(ROOT, 'dist/index.html'), html, 'utf8');
  const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  process.stdout.write(
    `built dist/index.html  ${kb} KB  ${moduleCount} modules  content ${contentHash}  sha ${gitSha || 'local'}\n`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

export { relative };
