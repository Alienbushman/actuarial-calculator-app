// Renders any calculator from its descriptor.
//
// Fifty-odd calculators, one renderer. A calculator is DATA — a list of inputs
// and a compute() — not a hand-written page, which is what stops the site
// drifting into fifty different ideas of what "return" means and fifty slightly
// different result layouts. The contract lives in calcs/common.js.
//
// TYPING NEVER RE-RENDERS THE FORM. Inputs update state silently and refresh
// only the result column. Re-rendering the form on each keystroke would replace
// the <input> under the user's cursor, and restoring the caret by index is
// wrong the moment a formatter inserts a thousands separator.
//
// compute() may throw. A throw is not a crash here: the lib modules refuse
// rather than guess, and their refusals carry a plain-English `reason` written
// for a person. Those are rendered as a refusal card, which is a real answer.

import { el, mount } from './dom.js';
import { resultCard, refusalCard, ledgerFor } from './card.js';
import { getLocal, setLocal, getGlobal, getState, globalMeta, isOverridden, setGlobal, globalDefaultOf, assumptionSet } from './store.js';
import { formatPercent } from '../lib/format.js';
import { value as registryValue } from '../lib/assumptions.js';

/** The kinds an input can be, and how each parses and prints. */
const KINDS = {
  money: {
    parse: (s) => {
      const cleaned = String(s).replace(/[   \s,]/g, '').replace(/^R/i, '');
      if (!/^-?\d*\.?\d+$/.test(cleaned)) return null;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    },
    print: (v) => (Number.isFinite(v) ? new Intl.NumberFormat('en-ZA', { maximumFractionDigits: 2 }).format(v) : ''),
    inputMode: 'decimal',
  },
  pct: {
    parse: (s) => {
      const cleaned = String(s).replace(/[%\s]/g, '').replace(',', '.');
      if (!/^-?\d*\.?\d+$/.test(cleaned)) return null;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n / 100 : null;
    },
    // Rounded to 6 significant places of a percent, so 0.045 prints as 4.5 and
    // not as 4.499999999999999.
    print: (v) => (Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e4) : ''),
    inputMode: 'decimal',
  },
  num: {
    parse: (s) => {
      const cleaned = String(s).trim().replace(',', '.');
      if (!/^-?\d*\.?\d+$/.test(cleaned)) return null;
      const n = Number(cleaned);
      return Number.isFinite(n) ? n : null;
    },
    print: (v) => (Number.isFinite(v) ? String(v) : ''),
    inputMode: 'decimal',
  },
  enum: { parse: (s) => String(s), print: (v) => String(v) },
  bool: { parse: (s) => Boolean(s), print: (v) => Boolean(v) },
  // Free text — for inputs that are genuinely lists, such as a series of
  // cashflows for NPV/IRR. The calculator parses it and refuses what it
  // cannot read; this layer passes the string through untouched.
  text: { parse: (s) => String(s), print: (v) => (v == null ? '' : String(v)), inputMode: 'text', wide: true },
};

export function kindOf(name) { return KINDS[name] || KINDS.num; }

/** The map parseHash needs to read this calculator's local keys correctly. */
export function localKinds(calc) {
  const out = Object.create(null);
  for (const i of calc.inputs || []) {
    out[i.key] = i.kind === 'pct' ? 'pct' : i.kind === 'money' ? 'money'
      : (i.kind === 'enum' || i.kind === 'text') ? 'enum' : i.kind === 'bool' ? 'bool' : 'num';
  }
  return out;
}

/**
 * An input's default.
 *
 * `dflt` is always a plain value — the SHIPPED default — so a descriptor can be
 * read and tested without a browser. `dfltFrom` optionally names the registry
 * record that default came from; on the page it is resolved against the ACTIVE
 * set, so an edit to that record in the assumptions drawer moves the default
 * too. Without this, the drawer would offer an edit the calculator ignores.
 */
export function defaultOf(spec) {
  if (!spec.dfltFrom) return spec.dflt;
  try {
    const v = registryValue(spec.dfltFrom, assumptionSet());
    return typeof v === 'number' && Number.isFinite(v) ? v : spec.dflt;
  } catch {
    return spec.dflt;
  }
}

/** Current values for a calculator: local inputs plus the globals it declares. */
export function valuesOf(calc) {
  const vals = Object.create(null);
  for (const i of calc.inputs || []) vals[i.key] = getLocal(calc.id, i.key, defaultOf(i));
  const globals = Object.create(null);
  for (const key of calc.uses || []) globals[key] = getGlobal(key);
  return { vals, globals };
}

/** Run a calculator and turn whatever comes back — result, refusal or throw — into a card. */
export function cardFor(calc) {
  const { vals, globals } = valuesOf(calc);
  try {
    const result = calc.compute(vals, globals, { view: getState().view, set: assumptionSet() });
    if (!result) return refusalCard('No answer', 'This calculator returned nothing for these inputs.');
    if (result.refusal) return refusalCard(result.refusal.title, result.refusal.reason, result.refusal.detail);
    // The globals in `uses` go into the ledger automatically, so no calculator
    // can quietly consume an assumption without it showing.
    result.assumptions = ledgerFor(calc.uses || [], result.assumptions);
    return resultCard(result);
  } catch (err) {
    return refusalCard(
      'This needs something more',
      (err && (err.reason || err.message)) || 'The inputs did not describe a calculation this can do.',
      err && err.detail ? safeJson(err.detail) : null
    );
  }
}

function safeJson(x) {
  try { return JSON.stringify(x); } catch { return null; }
}

export function renderCalculator(calc) {
  const out = el('div', { id: 'calc-out' });
  const refresh = () => mount(out, cardFor(calc));
  const { vals } = valuesOf(calc);

  const form = el('div', { class: 'panel' },
    (calc.inputs || []).length ? el('fieldset', {},
      el('legend', {}, 'Your numbers'),
      calc.inputs.map((i) => inputRow(calc, i, vals, refresh))) : null,
    (calc.uses || []).length ? globalsBlock(calc, refresh) : null);

  refresh();

  return el('div', {},
    el('div', { class: 'page__head' },
      el('div', { class: 'eyebrow' }, groupTitle(calc.group)),
      el('h1', {}, calc.title),
      calc.question ? el('p', {}, calc.question) : null),
    el('div', { class: 'grid2' }, form, out));
}

function inputRow(calc, spec, vals, refresh) {
  const kind = kindOf(spec.kind);
  const v = vals[spec.key];
  const id = `f-${calc.id}-${spec.key}`;

  if (spec.kind === 'enum') {
    const sel = el('select', {
      class: 'inp', id,
      onchange: (e) => { setLocal(calc.id, spec.key, e.target.value, { silent: true }); refresh(); },
    }, (spec.options || []).map(([val, label]) => el('option', { value: val, selected: val === v }, label)));
    return el('div', { class: 'field' }, el('label', { for: id }, spec.label), sel);
  }

  if (spec.kind === 'bool') {
    const cb = el('input', {
      type: 'checkbox', id, checked: Boolean(v),
      onchange: (e) => { setLocal(calc.id, spec.key, e.target.checked, { silent: true }); refresh(); },
    });
    return el('div', { class: 'field' }, el('label', { for: id }, spec.label), cb);
  }

  const input = el('input', {
    class: 'inp', type: 'text', id,
    inputmode: kind.inputMode || 'decimal',
    autocomplete: 'off', spellcheck: 'false',
    style: kind.wide ? 'width:15rem;text-align:left' : null,
    value: kind.print(v),
    oninput: (e) => {
      const parsed = kind.parse(e.target.value);
      if (parsed == null || (spec.kind !== 'text' && !inRange(parsed, spec))) {
        e.target.classList.add('inp--invalid');
        e.target.setAttribute('aria-invalid', 'true');
        return;
      }
      e.target.classList.remove('inp--invalid');
      e.target.removeAttribute('aria-invalid');
      setLocal(calc.id, spec.key, parsed, { silent: true });
      refresh();
    },
    onkeydown: (e) => stepKey(e, spec, calc, refresh),
  });

  return el('div', { class: 'field' },
    el('label', { for: id },
      spec.label,
      spec.suffix ? el('span', { style: 'color:var(--text-muted)' }, ' (' + spec.suffix + ')') : null),
    input,
    spec.help ? el('div', { class: 'field__echo' }, spec.help) : null);
}

/**
 * Out-of-range input is flagged, not clamped. Silently turning 900 into the
 * maximum would compute an answer to a question the user did not ask while
 * showing them the number they typed.
 */
function inRange(v, spec) {
  if (spec.min != null && v < spec.min) return false;
  if (spec.max != null && v > spec.max) return false;
  return true;
}

/** Arrow keys step the value. Faster than retyping, and it is how people explore. */
function stepKey(e, spec, calc, refresh) {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  if (spec.kind === 'text') return;
  e.preventDefault();
  const kind = kindOf(spec.kind);
  const cur = kind.parse(e.target.value);
  if (cur == null) return;
  let step = spec.step != null ? spec.step : 1;
  if (spec.kind === 'pct') step = step / 100;
  if (e.shiftKey) step *= 10;
  if (e.altKey) step /= 10;
  let next = cur + (e.key === 'ArrowUp' ? step : -step);
  // Snap to the step so repeated presses do not accumulate float dust into a
  // value like 4.499999999999999.
  next = Math.round(next / step) * step;
  if (spec.min != null) next = Math.max(spec.min, next);
  if (spec.max != null) next = Math.min(spec.max, next);
  e.target.value = kind.print(next);
  e.target.classList.remove('inp--invalid');
  setLocal(calc.id, spec.key, next, { silent: true });
  refresh();
}

/**
 * The globals this calculator consumes, editable in place.
 *
 * Shown on every screen rather than hidden in the drawer, because the single
 * most common way to misread a projection is not knowing what return it assumed.
 */
function globalsBlock(calc, refresh) {
  const rows = (calc.uses || []).map((key) => {
    const meta = globalMeta(key);
    if (!meta) return null;
    const v = getGlobal(key);
    const id = `g-${calc.id}-${key}`;
    const input = el('input', {
      class: 'inp', type: 'text', inputmode: 'decimal', autocomplete: 'off', id,
      dataset: { override: isOverridden(key) ? '1' : '0' },
      value: meta.kind === 'pct' ? String(Math.round(v * 1e6) / 1e4) : String(v),
      oninput: (e) => {
        const raw = Number(String(e.target.value).replace(/[%\s]/g, '').replace(',', '.'));
        if (!Number.isFinite(raw) || raw < meta.min || raw > meta.max) {
          e.target.classList.add('inp--invalid');
          return;
        }
        e.target.classList.remove('inp--invalid');
        setGlobal(key, meta.kind === 'pct' ? raw / 100 : raw, { silent: true });
        e.target.dataset.override = isOverridden(key) ? '1' : '0';
        refresh();
      },
      onkeydown: (e) => {
        if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
        e.preventDefault();
        const cur = Number(String(e.target.value).replace(/[%\s]/g, '').replace(',', '.'));
        if (!Number.isFinite(cur)) return;
        let step = meta.step != null ? meta.step : 1;
        if (e.shiftKey) step *= 10;
        let next = Math.round((cur + (e.key === 'ArrowUp' ? step : -step)) / step) * step;
        next = Math.min(meta.max, Math.max(meta.min, next));
        e.target.value = String(Math.round(next * 1e4) / 1e4);
        setGlobal(key, meta.kind === 'pct' ? next / 100 : next, { silent: true });
        e.target.dataset.override = isOverridden(key) ? '1' : '0';
        refresh();
      },
    });
    return el('div', { class: 'field' },
      el('label', { for: id },
        meta.label,
        meta.kind === 'pct' ? el('span', { style: 'color:var(--text-muted)' }, ' %') : null),
      input,
      isOverridden(key) ? el('div', { class: 'field__echo' },
        'shipped default ',
        meta.kind === 'pct' ? formatPercent(globalDefaultOf(key), { decimals: 2 }) : String(globalDefaultOf(key)),
        ' · ',
        el('button', {
          class: 'btn btn--ghost', type: 'button', style: 'padding:0 .3rem;font-size:.72rem',
          onclick: () => setGlobal(key, globalDefaultOf(key)),
        }, 'reset')) : null);
  });

  return el('fieldset', {},
    el('legend', {}, 'Assumptions used here'),
    rows,
    el('div', { class: 'field__echo', style: 'margin-top:.2rem' },
      'These are shared by every calculator. Change them here or in Assumptions.'));
}

const GROUP_TITLES = {
  'g-plan': 'Plan',
  'g-grow': 'Save & grow',
  'g-invest': 'Compare investments',
  'g-draw': 'Draw down',
  'g-debt': 'Debt',
  'g-life': 'Life-contingent',
  'g-tax': 'Tax (South Africa)',
  'g-rates': 'Rates & conversions',
  'g-risk': 'Risk & uncertainty',
};

export function groupTitle(id) { return GROUP_TITLES[id] || id; }
export { GROUP_TITLES };
