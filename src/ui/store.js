// Application state, and the URL that reproduces it.
//
// EVERY ANSWER ON THIS PAGE IS REPRODUCIBLE FROM ITS LINK. That is not a
// convenience feature; it is what makes a number checkable a year later, when
// nobody remembers what return was assumed.
//
// State lives in location.hash, deliberately, for three load-bearing reasons:
//   - a fragment is never sent to the server, so a private financial plan never
//     lands in alienbushman.com's nginx access log;
//   - it needs no rewrite rules to work under /actuarial/, which is what keeps
//     this app ignorant of its own mount point;
//   - it works from file://, which is the offline promise.

import { value as assumptionValue, ASSUMPTIONS, withOverrides } from '../lib/assumptions.js';

export const SCHEMA_VERSION = 1;

/**
 * The global assumptions: set once, inherited by every calculator, overridable
 * per calculator. Anything NOT in this list is a local input, because it means
 * something different on each screen.
 *
 * `a` is the assumptions.js record the default comes from — so the shipped
 * default, its source and its as-of date all travel with the control, and the
 * drawer can show which tier it belongs to.
 */
export const GLOBALS = [
  { key: 'inf', a: 'assumption.inflation', label: 'Inflation (CPI)', kind: 'pct', step: 0.25, min: -5, max: 30 },
  { key: 'ret', a: 'assumption.nominalReturn', label: 'Return before retirement', kind: 'pct', step: 0.25, min: -20, max: 40 },
  { key: 'ret2', a: null, dflt: 0.08, label: 'Return after retirement', kind: 'pct', step: 0.25, min: -20, max: 40,
    note: 'Usually lower than the pre-retirement return: a portfolio that must pay an income every month can carry less risk. This default is a judgement with no source behind it.' },
  { key: 'fee', a: 'assumption.eac.total', label: 'Total fees (EAC)', kind: 'pct', step: 0.1, min: 0, max: 8 },
  { key: 'vol', a: 'assumption.volatility', label: 'Volatility', kind: 'pct', step: 1, min: 0, max: 60 },
  { key: 'esc', a: 'assumption.contributionEscalation', label: 'Contribution escalation', kind: 'pct', step: 0.5, min: 0, max: 30 },
  { key: 'iesc', a: 'assumption.incomeEscalation', label: 'Income escalation in retirement', kind: 'pct', step: 0.5, min: 0, max: 30 },
  { key: 'draw', a: 'assumption.typicalDrawdown', label: 'Drawdown rate', kind: 'pct', step: 0.25, min: 0.1, max: 25 },
  { key: 'age', a: null, dflt: 35, label: 'Your age now', kind: 'int', step: 1, min: 0, max: 100 },
  { key: 'rage', a: null, dflt: 65, label: 'Retirement age', kind: 'int', step: 1, min: 30, max: 100 },
  { key: 'page', a: null, dflt: 95, label: 'Plan until age', kind: 'int', step: 1, min: 40, max: 120 },
];

const GLOBAL_BY_KEY = new Map(GLOBALS.map((g) => [g.key, g]));

/** The shipped default for a global — from assumptions.js where one exists. */
export function globalDefaultOf(key) {
  const g = GLOBAL_BY_KEY.get(key);
  if (!g) throw new Error(`unknown global: ${key}`);
  if (g.a) return assumptionValue(g.a);
  return g.dflt;
}

/** The assumptions.js record behind a global, or null for the UI-only ones. */
export function globalRecordOf(key) {
  const g = GLOBAL_BY_KEY.get(key);
  if (!g || !g.a) return null;
  return ASSUMPTIONS.find((r) => r.id === g.a) || null;
}

export function globalMeta(key) {
  return GLOBAL_BY_KEY.get(key) || null;
}

function defaultGlobals() {
  const out = Object.create(null);
  for (const g of GLOBALS) out[g.key] = globalDefaultOf(g.key);
  return out;
}

/* ── Number encoding for the URL ────────────────────────────────────────── */

/**
 * Percentages serialise as bare numbers meaning percent — `inf=4.5`, never
 * `inf=0.045`. Hand-editability is worth more here than internal consistency:
 * the point of a legible URL is that a person can change one number in it
 * without opening the app.
 */
function encodePct(v) { return trimNum(v * 100); }
function decodePct(s) { const n = Number(s); return Number.isFinite(n) ? n / 100 : null; }

/** Money accepts and emits k/m suffixes: pot=250k, pot=2.5m, pot=250000. */
export function encodeMoney(v) {
  const a = Math.abs(v);
  if (a >= 1e6 && v % 1e5 === 0) return trimNum(v / 1e6) + 'm';
  if (a >= 1e3 && v % 1e2 === 0) return trimNum(v / 1e3) + 'k';
  return trimNum(v);
}

export function decodeMoney(s) {
  const m = /^(-?\d*\.?\d+)([km])?$/i.exec(String(s).trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const suffix = (m[2] || '').toLowerCase();
  return suffix === 'm' ? n * 1e6 : suffix === 'k' ? n * 1e3 : n;
}

/** Locale-independent, so a link means the same thing in every timezone. */
function trimNum(v) {
  if (!Number.isFinite(v)) return '0';
  const s = v.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

export function encodeValue(kind, v) {
  if (kind === 'pct') return encodePct(v);
  if (kind === 'money') return encodeMoney(v);
  if (kind === 'bool') return v ? '1' : '0';
  if (kind === 'enum') return String(v);
  return trimNum(v);
}

export function decodeValue(kind, s) {
  if (kind === 'pct') return decodePct(s);
  if (kind === 'money') return decodeMoney(s);
  if (kind === 'bool') return s === '1' || s === 'true';
  if (kind === 'enum') return String(s);
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/* ── The state object ───────────────────────────────────────────────────── */

const listeners = new Set();

const state = {
  route: 'deck',
  view: 'real',
  globals: defaultGlobals(),
  /** Only the globals the user actually moved. Everything else is the default. */
  overridden: new Set(),
  /** Per-calculator local inputs, keyed by calculator id. */
  local: Object.create(null),
  /**
   * Edits to the assumption REGISTRY — the statutory and published figures
   * (tax tables, the living-annuity band, TFSA limits). Separate from globals
   * because they are not knobs a projection turns; they are facts the user
   * may need to correct when a gazette changes before this app does.
   */
  asm: Object.create(null),
  /** Set when a link was made by a newer schema version than this build knows. */
  unknownVersion: null,
  unknownKeys: [],
};

let cachedSet = null;

export function getState() { return state; }
export function getGlobal(key) { return state.globals[key]; }
export function isOverridden(key) { return state.overridden.has(key); }

/**
 * The active assumption set, as assumptions.withOverrides() builds it. Every
 * calculator reads statutory figures through this, which is what makes the
 * registry editable in practice rather than only in principle.
 */
export function assumptionSet() {
  if (!cachedSet) cachedSet = withOverrides({ ...state.asm });
  return cachedSet;
}

export function assumptionOverrides() { return { ...state.asm }; }

/**
 * Change a registry figure. withOverrides() validates the whole set and throws
 * with a readable reason if the edit is not acceptable (out of range, breaks a
 * tax table's bracket chain); the caller shows that reason instead of saving.
 */
export function setAssumption(id, v) {
  const next = { ...state.asm, [id]: v };
  const set = withOverrides(next);
  state.asm = next;
  cachedSet = set;
  emit(false, false);
}

export function clearAssumption(id) {
  const next = { ...state.asm };
  delete next[id];
  state.asm = next;
  cachedSet = null;
  emit(false, false);
}

export function resetAssumptions() {
  state.asm = Object.create(null);
  cachedSet = null;
  emit(false, false);
}

/**
 * Set a global. `{ silent: true }` updates state and the URL without asking the
 * page to re-render — used while the user is typing, so the input they are
 * typing into is not torn down under their cursor. The calling view refreshes
 * its own result instead.
 */
export function setGlobal(key, v, opts) {
  if (!GLOBAL_BY_KEY.has(key)) throw new Error(`unknown global: ${key}`);
  state.globals[key] = v;
  // Float equality is the right test here: a value is "overridden" exactly when
  // it is not the number we shipped, and both sides come from the same source.
  if (v === globalDefaultOf(key)) state.overridden.delete(key);
  else state.overridden.add(key);
  emit(false, Boolean(opts && opts.silent));
}

export function resetGlobals() {
  state.globals = defaultGlobals();
  state.overridden.clear();
  emit(false, false);
}

export function getLocal(calcId, key, dflt) {
  const bag = state.local[calcId];
  if (!bag || !(key in bag)) return dflt;
  return bag[key];
}

export function setLocal(calcId, key, v, opts) {
  if (!state.local[calcId]) state.local[calcId] = Object.create(null);
  state.local[calcId][key] = v;
  emit(false, Boolean(opts && opts.silent));
}

export function setRoute(route) {
  if (state.route === route) return;
  state.route = route;
  state.unknownVersion = null;
  emit(true, false);
}

/**
 * Follow a bare in-app link (`#/bond-repayment`) WITHOUT resetting anything.
 *
 * The globals are "set once, inherited by every calculator"; if following a
 * rail or palette link re-parsed state from that link, every assumption the
 * user had changed would silently snap back to its default on the first click.
 * So a bare link only changes the route, and the URL is immediately rewritten
 * to the full permalink of the state the user actually has. A link that DOES
 * carry `v=` is a permalink and is taken as the whole truth by parseHash.
 */
export function navigateTo(route) {
  state.route = route;
  state.unknownVersion = null;
  state.unknownKeys = [];
  writeHash(false);
}

/**
 * Which bag of local inputs a route reads. The home deck is a view onto the
 * retirement plan, so it reads and writes the plan's inputs — and its link must
 * carry them, or a copied link to the home screen would drop every number on it.
 */
function bagFor(route) {
  return route === 'deck' ? 'retire' : route;
}

/**
 * The input kinds of each bag, recorded as routes are parsed or visited.
 *
 * The serialiser cannot work without them. A percentage is HELD as a decimal
 * (0.1175) but WRITTEN as a percent (11.75), so a rate serialised without its
 * kind would go out as 0.1175 and come back as 0.1175% — a copied link that
 * silently changes the answer by a factor of a hundred.
 */
const kindsByBag = Object.create(null);

export function registerKinds(route, kinds) {
  if (kinds) kindsByBag[bagFor(route)] = kinds;
}

export function setView(view) {
  state.view = view === 'nom' ? 'nom' : 'real';
  emit(false, false);
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let suppress = false;

function emit(push, silent) {
  if (suppress) return;
  writeHash(Boolean(push));
  if (silent) return;
  for (const fn of listeners) fn(state);
}

/* ── Hash serialisation ─────────────────────────────────────────────────── */

/**
 * Serialise to `#/route?v=1&…`.
 *
 * Defaults are omitted, so a link to a default plan is just `#/retire?v=1` and
 * a diff between two links shows only what actually differs. Ordering is
 * canonical — version, globals in GLOBALS order, view, registry edits sorted by
 * id, then locals in the order they were set — so two identical states always
 * produce byte-identical URLs.
 */
export function serialise() {
  const parts = [`v=${SCHEMA_VERSION}`];
  for (const g of GLOBALS) {
    if (!state.overridden.has(g.key)) continue;
    parts.push(`${g.key}=${encodeValue(g.kind === 'int' ? 'num' : g.kind, state.globals[g.key])}`);
  }
  if (state.view !== 'real') parts.push('view=nom');
  for (const id of Object.keys(state.asm).sort()) {
    parts.push(`a.${id}=${trimNum(state.asm[id])}`);
  }
  const bag = state.local[bagFor(state.route)];
  const known = kindsByBag[bagFor(state.route)];
  if (bag) {
    for (const [k, v] of Object.entries(bag)) {
      if (v == null) continue;
      // The declared kind wins. Inferring from typeof is the fallback for keys
      // this build does not know, which are kept verbatim as strings.
      const kind = (known && known[k]) || (typeof v === 'boolean' ? 'bool' : typeof v === 'string' ? 'enum' : 'num');
      parts.push(`${k}=${encodeURIComponent(encodeValue(kind, v))}`);
    }
  }
  return `#/${state.route}?${parts.join('&')}`;
}

/** The route named by a hash, without parsing the rest. */
export function routeOf(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const qi = raw.indexOf('?');
  return (qi === -1 ? raw : raw.slice(0, qi)) || 'deck';
}

/**
 * Read the hash back into state.
 *
 * `localKinds` tells the parser how to read this route's local keys; without it
 * a money value like `250k` would come back as the string "250k".
 */
export function parseHash(hash, localKinds) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const qi = raw.indexOf('?');
  const route = routeOf(hash);
  const query = qi === -1 ? '' : raw.slice(qi + 1);

  suppress = true;
  state.route = route;
  state.unknownVersion = null;
  state.unknownKeys = [];
  // The link is the whole truth for its route: a value set earlier in the
  // session but absent from the link must not survive into it.
  const bagKey = bagFor(route);
  state.local[bagKey] = Object.create(null);
  if (localKinds) kindsByBag[bagKey] = localKinds;

  const params = new URLSearchParams(query);
  const v = params.get('v');
  if (v != null && Number(v) > SCHEMA_VERSION) {
    // Never silently drop. A link from a newer build renders what it can and
    // says so, rather than quietly answering a different question.
    state.unknownVersion = Number(v);
  }

  state.globals = defaultGlobals();
  state.overridden.clear();
  state.view = params.get('view') === 'nom' ? 'nom' : 'real';

  let asm = Object.create(null);
  for (const [k, val] of params.entries()) {
    if (k === 'v' || k === 'view') continue;
    if (k.startsWith('a.')) {
      // Registry edits are admitted one at a time, each validated against the
      // ones already admitted, so one bad value in a hand-edited link costs
      // that value only rather than every edit in the link.
      const n = Number(val);
      if (!Number.isFinite(n)) { state.unknownKeys.push(k); continue; }
      try {
        withOverrides({ ...asm, [k.slice(2)]: n });
        asm = { ...asm, [k.slice(2)]: n };
      } catch {
        state.unknownKeys.push(k);
      }
      continue;
    }
    const g = GLOBAL_BY_KEY.get(k);
    if (g) {
      const parsed = decodeValue(g.kind === 'int' ? 'num' : g.kind, val);
      if (parsed != null) {
        state.globals[k] = parsed;
        if (parsed !== globalDefaultOf(k)) state.overridden.add(k);
      }
      continue;
    }
    const kind = localKinds && localKinds[k];
    if (kind) {
      const parsed = decodeValue(kind, val);
      if (parsed != null) state.local[bagKey][k] = parsed;
    } else {
      // Unknown to this build. Kept, so a round trip does not destroy it.
      state.unknownKeys.push(k);
      state.local[bagKey][k] = val;
    }
  }
  state.asm = asm;
  cachedSet = null;
  suppress = false;
  return state;
}

/**
 * replaceState on input changes, pushState on navigation.
 * Keystrokes must not fill the back stack — "back" should mean "the previous
 * calculator", which is what a person expects it to mean.
 */
function writeHash(push) {
  if (typeof location === 'undefined') return; // under node --test
  const next = serialise();
  if (location.hash === next) return;
  try {
    if (push) history.pushState(null, '', next);
    else history.replaceState(null, '', next);
  } catch {
    // file:// in some browsers refuses history writes. The app still works;
    // only the shareable link stops updating.
    location.hash = next;
  }
}

/** The absolute URL of the current state, for Copy link. */
export function permalink() {
  if (location.protocol === 'file:') return location.href.split('#')[0] + serialise();
  return location.origin + location.pathname + location.search + serialise();
}

export { defaultGlobals };
