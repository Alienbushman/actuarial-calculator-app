// The build, and the properties the single-file design exists to guarantee.
//
// These are the tests that keep the app correct at ANY mount point without it
// knowing what the mount point is. If dist/index.html ever references a
// subresource, it works at "/" and 404s its own script under "/actuarial/" while
// the page itself still answers 200 — the exact shape of the failure that took
// a sibling sub-app down for nine days in August 2026 with a green smoke test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildHtml, assertSelfContained, transformModule, resolveKey, ROOT } from '../scripts/build.js';

const read = (p) => readFileSync(resolve(ROOT, p), 'utf8').replace(/\r\n/g, '\n');
const libFiles = readdirSync(resolve(ROOT, 'src/lib')).filter((f) => f.endsWith('.js'));

test('the page builds, and references nothing it would have to fetch', () => {
  const { html, moduleCount } = buildHtml();
  assert.ok(moduleCount >= 20, `expected the whole app to be bundled, got ${moduleCount} modules`);
  assert.equal(assertSelfContained(html), true);
  assert.ok(!html.includes('<!--INLINE:'), 'a build marker survived into the output');
  assert.match(html, /<meta name="x-actuarial-build" content="local [0-9a-f]{12}">/);
});

test('the build is deterministic, so a committed stamp can be compared', () => {
  const a = buildHtml({ gitSha: 'abc1234' });
  const b = buildHtml({ gitSha: 'abc1234' });
  assert.equal(a.html, b.html);
  assert.equal(a.contentHash, b.contentHash);
});

test('the stamp carries the commit it was built from', () => {
  const { html } = buildHtml({ gitSha: 'deadbee', buildTime: '2026-09-11T00:00:00Z' });
  assert.match(html, /content="deadbee [0-9a-f]{12} 2026-09-11T00:00:00Z"/);
});

test('the self-containment check actually refuses what it claims to refuse', () => {
  // A guard's reach is an assertion under test, not a comment. Each of these
  // would work at "/" and break under a prefix.
  const bad = [
    '<script src="app.js"></script>',
    '<link rel="stylesheet" href="app.css">',
    '<style>@import "x.css";</style>',
    '<div style="background:url(https://example.com/a.png)"></div>',
    '<img src="logo.png">',
    '<a href="/actuarial/">home</a>',
  ];
  for (const snippet of bad) {
    assert.throws(() => assertSelfContained(`<html>${snippet}</html>`), /not self-contained/, snippet);
  }
  assert.equal(assertSelfContained('<a href="#/retire">x</a><a href="https://www.sars.gov.za/">s</a><link rel="icon" href="data:image/svg+xml,x">'), true);
});

test('every src/lib module is inside the inliner dialect', () => {
  for (const f of libFiles) {
    assert.doesNotThrow(() => transformModule(`src/lib/${f}`, read(`src/lib/${f}`)), `src/lib/${f}`);
  }
});

test('the dialect refuses the constructs it cannot compile correctly', () => {
  const cases = [
    ['export default function x() {}', /export default/],
    ["export * from './x.js';", /export \*/],
    ["export { a } from './x.js';", /re-export/],
    ['export let x = 1;', /export let\/var/],
    ["import x from './x.js';", /default import/],
    ["import './x.js';", /side-effect/],
    ["const m = import('./x.js');", /dynamic import/],
    ["import {\n  a\n} from './x.js';", /unrecognised import form/],
  ];
  for (const [src, re] of cases) {
    assert.throws(() => transformModule('src/lib/probe.js', src), re, src);
  }
});

test('the transform preserves line numbers, so a browser stack trace points at the source', () => {
  const src = "import { a } from './a.js';\n// comment\nexport function f() {\n  return a;\n}\nexport { f as g };\n";
  const { body } = transformModule('src/lib/probe.js', src);
  assert.equal(body.split('\n').length, src.split('\n').length);
});

test('module keys resolve lexically and refuse to escape the repo', () => {
  assert.equal(resolveKey('src/ui/main.js', './store.js'), 'src/ui/store.js');
  assert.equal(resolveKey('src/ui/calcs/grow.js', '../../lib/tvm.js'), 'src/lib/tvm.js');
  assert.throws(() => resolveKey('src/ui/main.js', 'lodash'), /bare specifier/);
  assert.throws(() => resolveKey('src/main.js', '../../../x.js'), /escapes/);
});

/** Strip comments so prose like "no Math.random here" is not mistaken for a call. */
function codeOnly(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|[^:'"`\\])\/\/.*$/, '$1')).join('\n');
}

test('src/lib is pure: no DOM, no clock, no randomness, no network', () => {
  // The maths must be testable in Node forever, and two people pasting the same
  // permalink must get the same cents. Both depend on this.
  const forbidden = [
    [/\bdocument\./, 'document'], [/\bwindow\./, 'window'], [/\blocalStorage\b/, 'localStorage'],
    [/\bfetch\s*\(/, 'fetch'], [/\bnew Date\s*\(/, 'new Date'], [/\bDate\.now\s*\(/, 'Date.now'],
    [/\bMath\.random\s*\(/, 'Math.random'],
  ];
  for (const f of libFiles) {
    const code = codeOnly(read(`src/lib/${f}`));
    for (const [re, name] of forbidden) {
      assert.ok(!re.test(code), `src/lib/${f} uses ${name}`);
    }
  }
});

test('src/lib never imports from src/ui', () => {
  for (const f of libFiles) {
    for (const line of read(`src/lib/${f}`).split('\n')) {
      if (line.startsWith('import ')) assert.ok(!line.includes('/ui/'), `src/lib/${f}: ${line}`);
    }
  }
});
