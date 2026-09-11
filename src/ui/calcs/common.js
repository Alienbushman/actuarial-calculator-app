// Shared helpers for calculator descriptors, and THE CONTRACT they implement.
//
// A calculator's compute() returns PLAIN DATA — strings, numbers, arrays —
// never DOM nodes. Charts and tables are described, and card.js draws them.
// That split is what lets every calculator be exercised headless under
// `node --test`: the lib layer refuses bare rates, missing timing conventions
// and unsourced figures, so the likeliest bug in this whole app is a UI binding
// that passes the wrong shape and throws. A test that runs every compute() on
// its own defaults catches that class entirely, and it can only run if compute
// does not need a browser.
//
// ─── The descriptor ───────────────────────────────────────────────────────
//   {
//     id: 'kebab-case',            // stable: it is the URL slug, never rename
//     group: 'g-grow',             // g-plan g-grow g-draw g-debt g-life g-tax g-rates g-risk
//     title: 'Verb-first or question-shaped, never a bare noun',
//     question: 'The plain-English question, in the user\'s voice',
//     synonyms: ['words people type into search'],
//     uses: ['inf', 'ret'],        // global keys consumed (see store.js GLOBALS)
//     inputs: [{ key, label, kind, dflt, dfltFrom, step, min, max, suffix, options }],
//         kind: 'money' | 'pct' | 'num' | 'enum' | 'bool' | 'text'
//         dflt is always a plain value (the shipped default). If that default
//         came from the registry, ALSO set dfltFrom: '<record id>' so the page
//         resolves it against the active set and a drawer edit moves it.
//         Never make dflt a function: every test reads it as a value.
//         Never reuse a GLOBAL's key (inf, ret, fee, …) for a local input — the
//         URL would read it as the global.
//         pct values are DECIMALS internally (0.09), shown as 9
//         options (enum only): [['value', 'label'], ...]
//     compute(vals, globals, ctx) -> Result | { refusal }
//         vals:    this calculator's inputs, by key
//         globals: the global values for the keys in `uses`
//         ctx:     { view: 'real' | 'nom' }
//   }
//
// ─── The Result ───────────────────────────────────────────────────────────
//   {
//     label:     'At 65 you have',                  // optional, above the number
//     headline:  'R5 336 090',                      // REQUIRED, a string
//     unit:      "in today's money",                // basis ALWAYS attached
//     secondary: 'R12 869 122 nominal in 2046',     // the figure it is not
//     sentence:  'Restates the inputs, so a shared link explains itself.',
//     verdict:   { tone: 'ok' | 'warn' | 'danger', text },
//     notes:     [{ tone: 'info' | 'warn' | 'danger', text }],
//     sensitivity: { caption?, cells: [{ k, v, delta, base, set: { key, value } }] },
//                  // build it with sensitivity() below; `set` makes a cell a
//                  // one-click what-if that applies the global override
//     basis:     [{ k, v }],    // the signature line; build with basisOf()
//     assumptions: [{ label, value, tier: 'law'|'statistic'|'assumption' }],
//                  // EXTRA ledger rows — the globals in `uses` are added for you
//     method:    'One line on the conventions: timing, fee netting, escalation.',
//     charts:    [ChartSpec],
//     table:     { caption, columns: ['Year', 'Opening', ...], rows: [['1', 'R…', …]], finalRow },
//   }
//
// ─── ChartSpec ────────────────────────────────────────────────────────────
//   { type: 'line', caption, desc,             // desc is a real SENTENCE
//     x: { values: number[], label: 'Age', format: 'age' | 'year' | 'int' },
//     series: [{ key, label, values: number[], className: 'serie--real' | 'serie--nominal' }],
//     bands:  [{ lower: number[], upper: number[], className: 'band' | 'band--contrib' }],
//     marks:  [{ x, label }],                   // vertical rules, e.g. retirement
//     zeroLine: true, yFormat: 'R' | 'pct' }
//   { type: 'split', caption, segments: [{ label, value, tone: 'accent'|'muted'|'warn'|'ok' }] }
//
// ─── Refusing ─────────────────────────────────────────────────────────────
// Return refuse(title, reason) — or just let a lib error propagate: the lib
// modules attach a written `reason` to every refusal for exactly this purpose,
// and calcpage.js renders it as a refusal card. A refusal is an answer. A
// fabricated number would be indistinguishable from a real one.
//
// ─── Rates ────────────────────────────────────────────────────────────────
// Global and pct inputs arrive as plain decimals. The lib refuses a bare number
// as an ANNUAL rate, because "9% a year" is ambiguous between effective and
// nominal-compounded-monthly. eff() tags a decimal as effective annual, which is
// what every global here means. Loan and bond rates are quoted NOMINAL
// compounded monthly in South Africa — use nominalMonthly() for those.
//
// Volatility is likewise tagged: the global `vol` is the standard deviation of
// SIMPLE annual returns (that is how assumptions.js declares it). Pass it
// through simpleSd(); risk.js refuses a bare number for the same reason.

import { formatZAR, formatZARCents, formatZARCompact, formatPercent } from '../../lib/format.js';
import { annualEffective, annualNominal } from '../../lib/rates.js';
import { simpleAnnualSd } from '../../lib/risk.js';

/** Whole rands, or an em dash for anything that is not a finite number. */
export function R(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return formatZAR(v, { decimals: 0 });
}

/** Rands and cents — for instalments and tax, where the cents are the point. */
export function Rc(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return formatZAR(v, { decimals: 2 });
}

/** Compact: R1.2m, R450k. For chart axes and dense cells only, never a headline. */
export function Rk(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  return formatZARCompact(v);
}

/**
 * Integer cents from the lib layer, shown as whole rands.
 *
 * Integer cents go through the exact integer path. formatZAR refuses above R10tn
 * because its 15-digit pre-round cannot keep the cents there; the digits of an
 * integer are exact all the way to MAX_SAFE_CENTS, so nothing needs refusing.
 */
export function RfromCents(cents) {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—';
  if (Number.isInteger(cents)) return formatZARCents(cents, { decimals: 0 });
  return R(cents / 100);
}

/** Integer cents, shown with cents. */
export function RcFromCents(cents) {
  if (typeof cents !== 'number' || !Number.isFinite(cents)) return '—';
  if (Number.isInteger(cents)) return formatZARCents(cents, { decimals: 2 });
  return Rc(cents / 100);
}

/** A decimal rate as a percentage. */
export function P(rate, decimals) {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
  return formatPercent(rate, { decimals: decimals == null ? 2 : decimals });
}

/** "20 years", "1 year", "20 years 6 months". */
export function yearsText(years) {
  if (!Number.isFinite(years)) return '—';
  const whole = Math.floor(years + 1e-9);
  const months = Math.round((years - whole) * 12);
  const y = whole === 1 ? '1 year' : `${whole} years`;
  if (months === 0) return y;
  return `${y} ${months} month${months === 1 ? '' : 's'}`;
}

/** Tag a decimal as an EFFECTIVE annual rate. Every global rate means this. */
export function eff(rate) {
  return annualEffective(rate);
}

/** Tag a decimal as NOMINAL annual compounded monthly — how SA banks quote loans. */
export function nominalMonthly(rate) {
  return annualNominal(rate, 12);
}

/** Tag a decimal standard deviation as the sd of SIMPLE annual returns. */
export function simpleSd(sd) {
  return simpleAnnualSd(sd);
}

export function refuse(title, reason, detail) {
  return { refusal: { title, reason, detail: detail || null } };
}

/** A signed relative change, with a glyph — never colour alone. */
export function signedPct(fraction) {
  if (!Number.isFinite(fraction)) return '';
  if (Math.abs(fraction) < 0.0005) return '± 0%';
  const glyph = fraction > 0 ? '▲' : '▼';
  return `${glyph} ${Math.abs(fraction * 100).toFixed(Math.abs(fraction) < 0.1 ? 1 : 0)}%`;
}

/**
 * The sensitivity strip.
 *
 *   sensitivity(globals, (g) => headlineNumber(g), [
 *     { key: 'ret', label: 'Return', step: 0.01 },
 *     { key: 'inf', label: 'Inflation', step: 0.01 },
 *   ])
 *
 * `fn` recomputes the HEADLINE NUMBER (a Number, not a string) under a
 * perturbed set of globals. A perturbation the lib refuses shows as a dash
 * rather than failing the whole card — at an extreme input one neighbour can
 * legitimately have no answer while the base case does.
 */
export function sensitivity(globals, fn, axes, format) {
  const fmt = format || R;
  let base;
  try { base = fn(globals); } catch { return null; }
  if (!Number.isFinite(base)) return null;

  const cells = [{ k: 'As assumed', v: fmt(base), delta: '', base: true }];
  for (const ax of axes) {
    for (const d of [-ax.step, ax.step]) {
      const moved = { ...globals, [ax.key]: globals[ax.key] + d };
      let v = null;
      try { v = fn(moved); } catch { v = null; }
      const ok = typeof v === 'number' && Number.isFinite(v);
      cells.push({
        k: `${ax.label} ${P(moved[ax.key], ax.decimals == null ? 1 : ax.decimals)}`,
        v: ok ? fmt(v) : '—',
        delta: ok && base !== 0 ? signedPct((v - base) / Math.abs(base)) : '',
        base: false,
        set: { key: ax.key, value: moved[ax.key] },
      });
    }
  }
  return {
    cells,
    caption: 'One percentage point either way. Small changes in assumptions move this a lot — which is why it is a projection, not a forecast.',
  };
}

/**
 * The basis signature: the rates actually used and the conventions, in the
 * order an actuary would quote them. Pass extra conventions as [k, v] pairs.
 */
export function basisOf(globals, keys, extra) {
  const labels = {
    ret: 'return', ret2: 'return in retirement', inf: 'CPI', fee: 'fees',
    esc: 'contribution escalation', iesc: 'income escalation', draw: 'drawdown',
    vol: 'volatility',
  };
  const out = [];
  for (const k of keys) {
    if (!(k in globals)) continue;
    const v = globals[k];
    if (k === 'age' || k === 'rage' || k === 'page') continue;
    out.push({ k: labels[k] || k, v: P(v, 2) });
  }
  for (const pair of extra || []) out.push({ k: pair[0], v: pair[1] });
  return out;
}

/** Sum an array of numbers, ignoring nothing — a NaN anywhere is a real bug. */
export function sum(list) {
  let t = 0;
  for (const x of list) t += x;
  return t;
}
