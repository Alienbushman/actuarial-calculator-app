// Tests for src/ui/calcs/draw.js — the "Draw down" group.
//
// The binding layer is where this app is likeliest to break: the lib refuses a
// bare rate, a missing timing or an unsourced band, so a descriptor that passes
// the wrong shape throws. So every compute() runs on its defaults (must answer),
// in both views, and on a spread of hostile inputs (may refuse, must never
// throw a TypeError). Several headlines are then re-derived here from first
// principles — explicit sums and closed forms — without calling the lib
// function the calculator uses.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CALCULATORS } from '../src/ui/calcs/draw.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides, value } from '../src/lib/assumptions.js';
import { yearsText, P } from '../src/ui/calcs/common.js';

const SOURCE = readFileSync(new URL('../src/ui/calcs/draw.js', import.meta.url), 'utf8');
const SET = withOverrides({});
const IDS = [
  'income-from-pot', 'money-last', 'safe-withdrawal-rate', 'living-annuity-band',
  'living-annuity-projection', 'required-pot', 'living-vs-guaranteed', 'replacement-ratio',
];
const KINDS = ['money', 'pct', 'num', 'enum', 'bool', 'text'];
const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));
const byId = Object.fromEntries(CALCULATORS.map((c) => [c.id, c]));

function defaults(calc) {
  const v = {};
  for (const i of calc.inputs) v[i.key] = i.dflt;
  return v;
}

function globalsFor(calc, over = {}) {
  const all = defaultGlobals();
  const g = Object.create(null);
  for (const k of calc.uses) g[k] = k in over ? over[k] : all[k];
  return g;
}

function run(calc, vals = {}, over = {}, view = 'real', set = SET) {
  return calc.compute({ ...defaults(calc), ...vals }, globalsFor(calc, over), { view, set });
}

function assertAnswer(res, label) {
  assert.ok(res, `${label}: compute returned nothing`);
  assert.ok(!res.refusal, `${label} refused: ${res.refusal && res.refusal.reason}`);
  assert.equal(typeof res.headline, 'string', `${label}: headline must be a string`);
  assert.ok(res.headline.length > 0 && !res.headline.includes('NaN') && res.headline !== '—', `${label}: empty headline "${res.headline}"`);
  assert.equal(typeof res.unit, 'string', `${label}: unit must be a string`);
  assert.ok(res.unit.length > 0, `${label}: the headline has no basis attached`);
  assert.equal(typeof res.sentence, 'string', `${label}: sentence missing`);
  assert.ok(res.sentence.length > 40, `${label}: sentence too thin to explain a shared link`);
}

/** A refusal or an answer is fine. A throw must be a lib refusal with a written reason. */
function assertNoBindingBug(fn, label) {
  let res;
  try {
    res = fn();
  } catch (err) {
    assert.ok(!(err instanceof TypeError) && !(err instanceof ReferenceError),
      `${label}: binding bug — ${err && err.name}: ${err && err.message}`);
    assert.ok(typeof err.reason === 'string' && err.reason.length > 10,
      `${label}: threw without a written reason — ${err && err.name}: ${err && err.message}`);
    return;
  }
  assert.ok(res, `${label}: returned nothing`);
  if (res.refusal) {
    assert.ok(typeof res.refusal.reason === 'string' && res.refusal.reason.length > 10, `${label}: refusal without a reason`);
  } else {
    assert.equal(typeof res.headline, 'string', `${label}: headline`);
    assert.ok(res.headline.length > 0, `${label}: empty headline`);
    assert.ok(typeof res.unit === 'string' && res.unit.length > 0, `${label}: no unit`);
  }
}

/** "R 5 000 000" (any separators) -> 5000000. Whole rands only. */
function rands(s) {
  const neg = /-/.test(s);
  const n = Number(String(s).replace(/[^\d]/g, ''));
  return neg ? -n : n;
}

/** A term in years as text, rounded to a whole month first (see the "12 months" regression). */
function ytxt(years) {
  return yearsText(Math.round(years * 12) / 12);
}

/** "4,42%" or "4.42 %" -> 0.0442. */
function pct(s) {
  return Number(String(s).replace(/[\s  %]/g, '').replace(',', '.')) / 100;
}

// ─── Descriptors ────────────────────────────────────────────────────────────

test('the group has exactly the eight ids, unique and in the right group', () => {
  assert.deepStrictEqual(CALCULATORS.map((c) => c.id).sort(), [...IDS].sort());
  assert.equal(new Set(CALCULATORS.map((c) => c.id)).size, CALCULATORS.length);
  for (const c of CALCULATORS) {
    assert.equal(c.group, 'g-draw', c.id);
    assert.match(c.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${c.id} is not kebab-case`);
  }
});

test('every descriptor is complete and uses only real globals and real input kinds', () => {
  for (const c of CALCULATORS) {
    for (const f of ['title', 'question']) assert.ok(typeof c[f] === 'string' && c[f].length > 5, `${c.id}.${f}`);
    assert.ok(Array.isArray(c.synonyms) && c.synonyms.length > 0, `${c.id}.synonyms`);
    assert.ok(Array.isArray(c.uses), `${c.id}.uses`);
    for (const k of c.uses) assert.ok(GLOBAL_KEYS.has(k), `${c.id} uses unknown global "${k}"`);
    assert.ok(Array.isArray(c.inputs) && c.inputs.length > 0, `${c.id}.inputs`);
    assert.equal(typeof c.compute, 'function', `${c.id}.compute`);
    const keys = new Set();
    for (const i of c.inputs) {
      assert.ok(KINDS.includes(i.kind), `${c.id}.${i.key}: bad kind ${i.kind}`);
      assert.ok('dflt' in i && i.dflt !== undefined, `${c.id}.${i.key}: no default`);
      assert.ok(!keys.has(i.key), `${c.id}: duplicate input ${i.key}`);
      keys.add(i.key);
      // Locals and globals share one URL query: parseHash reads any key that
      // names a global AS that global, so a local called `esc` would come back
      // from a shared link as contribution escalation. `v` and `view` are
      // reserved by the hash format itself.
      assert.ok(!GLOBAL_KEYS.has(i.key), `${c.id}.${i.key} shadows a global in the URL`);
      assert.ok(i.key !== 'v' && i.key !== 'view', `${c.id}.${i.key} is a reserved URL key`);
      if (i.kind === 'enum') {
        assert.ok(Array.isArray(i.options) && i.options.some(([v]) => v === i.dflt), `${c.id}.${i.key}: default not among options`);
      }
    }
  }
});

// ─── Defaults answer, in both views ─────────────────────────────────────────

for (const id of IDS) {
  test(`${id}: answers on its defaults, with basis, method and sensitivity`, () => {
    const res = run(byId[id]);
    assertAnswer(res, id);
    assert.ok(Array.isArray(res.basis) && res.basis.length > 0, `${id}: no basis line`);
    assert.ok(typeof res.method === 'string' && res.method.length > 20, `${id}: no method`);
    assert.ok(res.sensitivity && res.sensitivity.cells.length >= 3, `${id}: no sensitivity strip`);
    assert.ok(/before tax|pre-tax/i.test(JSON.stringify(res)), `${id}: never says it is pre-tax`);
  });

  test(`${id}: answers in the nominal view too`, () => {
    assertAnswer(run(byId[id], {}, {}, 'nom'), `${id} (nom)`);
  });

  test(`${id}: answers when ctx carries no assumption set`, () => {
    const c = byId[id];
    assertAnswer(c.compute(defaults(c), globalsFor(c), { view: 'real' }), `${id} (no set)`);
  });

  test(`${id}: defaults compute fast`, () => {
    const c = byId[id];
    c.compute(defaults(c), globalsFor(c), { view: 'real', set: SET });
    const t0 = performance.now();
    c.compute(defaults(c), globalsFor(c), { view: 'real', set: SET });
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${id} took ${ms.toFixed(1)} ms`);
  });
}

test('the nominal view swaps the headline basis where money is projected', () => {
  const real = run(byId['required-pot']);
  const nom = run(byId['required-pot'], {}, {}, 'nom');
  assert.notEqual(real.headline, nom.headline, 'required-pot: real and nominal headlines should differ 30 years out');
  assert.match(nom.unit, /nominal/);
  assert.match(real.unit, /today's money/);
  const proj = run(byId['living-annuity-projection'], {}, {}, 'nom');
  assert.match(proj.unit, /nominal/);
});

// ─── Hostile inputs: refuse or answer, never a binding bug ──────────────────

function perturbations(calc) {
  const zeros = {};
  const huge = {};
  const tiny = {};
  const oneYear = {};
  const nan = {};
  for (const i of calc.inputs) {
    if (i.kind === 'money') { zeros[i.key] = 0; huge[i.key] = 5e9; tiny[i.key] = 1; nan[i.key] = NaN; }
    if (i.kind === 'pct') { zeros[i.key] = 0; huge[i.key] = 0.4; tiny[i.key] = -0.5; nan[i.key] = NaN; }
    if (i.kind === 'num') { zeros[i.key] = 0; huge[i.key] = 100; tiny[i.key] = 0.5; oneYear[i.key] = 1; nan[i.key] = NaN; }
    if (i.kind === 'text') { zeros[i.key] = ''; huge[i.key] = 'x'.repeat(500); }
    if (i.kind === 'bool') { zeros[i.key] = true; huge[i.key] = true; }
  }
  return [
    ['zeros', zeros, { ret2: 0, inf: 0, fee: 0, iesc: 0, draw: 0 }],
    ['extremes', huge, { ret2: 0.4, inf: 0.3, fee: 0.08, iesc: 0.3, draw: 0.25, age: 20, rage: 30, page: 120 }],
    ['one-year terms', oneYear, { age: 64, rage: 65, page: 66 }],
    ['zero-length plan', {}, { age: 65, rage: 65, page: 65 }],
    ['zero rates', {}, { ret2: 0, fee: 0, inf: 0, iesc: 0 }],
    ['negative real return', {}, { ret2: 0.02, fee: 0.02, inf: 0.08 }],
    ['deeply negative return', {}, { ret2: -0.2, inf: 0.1 }],
    ['tiny and fractional', tiny, { draw: 0.001 }],
    ['past retirement', {}, { age: 80, rage: 65, page: 95 }],
    ['unreadable input', nan, {}],
    ['fee of 100%', {}, { fee: 1 }],
    ['inflation of -100%', {}, { inf: -1 }],
    // Both used to escape as a FormatError with no `reason`: a projected nominal
    // figure the rand formatter will not print (an income escalating faster than
    // the return for centuries; a fund at 40% for 65 years).
    ['income escalating past the return', { pot: 5000000, income: 1, incEsc: 'iesc', escFreq: 'annual' },
      { ret2: 0.08, fee: 0, inf: 0.02, iesc: 0.1, rage: 55, page: 95 }],
    ['huge return for 65 years', { pot: 3000000, costs: 1 }, { draw: 0.01, ret2: 0.4, fee: 0, inf: 0.045, rage: 55, page: 120 }],
    ['non-number global', {}, { ret2: undefined }],
  ];
}

for (const id of IDS) {
  test(`${id}: hostile inputs refuse in words or answer — never a TypeError`, () => {
    const c = byId[id];
    for (const [name, vals, over] of perturbations(c)) {
      for (const view of ['real', 'nom']) {
        assertNoBindingBug(() => run(c, vals, over, view), `${id} / ${name} / ${view}`);
      }
    }
  });

  test(`${id}: every enum option and toggle is bound`, () => {
    const c = byId[id];
    for (const i of c.inputs) {
      if (i.kind === 'enum') {
        for (const [v] of i.options) assertNoBindingBug(() => run(c, { [i.key]: v }), `${id} / ${i.key}=${v}`);
        assertNoBindingBug(() => run(c, { [i.key]: 'not-an-option' }), `${id} / ${i.key}=garbage`);
      }
      if (i.kind === 'bool') assertNoBindingBug(() => run(c, { [i.key]: !i.dflt }), `${id} / ${i.key} toggled`);
    }
  });
}

test('the documented alternatives answer rather than refuse', () => {
  assertAnswer(run(byId['income-from-pot'], { basis: 'preserve' }), 'preserve basis');
  assertAnswer(run(byId['income-from-pot'], { basis: 'leave' }), 'leave-capital basis');
  assertAnswer(run(byId['income-from-pot'], { escFreq: 'monthly', incEsc: 'level' }), 'level income');
  assertAnswer(run(byId['money-last'], { escFreq: 'monthly' }), 'monthly escalation');
  assertAnswer(run(byId['living-vs-guaranteed'], { quoteEsc: 'level', quote: 40000 }), 'level quote');
  assertAnswer(run(byId['living-vs-guaranteed'], { quoteEsc: 'fixed' }), 'fixed-escalation quote');
  assertAnswer(run(byId['replacement-ratio'], { useTarget: true }), 'with a target');
  assertAnswer(run(byId['living-annuity-band'], { contract: 'pre2007', testPoint: 'inception', costs: 50000 }), 'legacy band at inception');
});

// ─── Independent re-derivations ─────────────────────────────────────────────

// The post-retirement return net of fees, re-derived here rather than imported.
function netNominalRate(g) { return (1 + g.ret2) * (1 - g.fee) - 1; }

test('safe-withdrawal-rate: the headline matches 12 / (annuity-due factor) summed term by term', () => {
  const c = byId['safe-withdrawal-rate'];
  const g = globalsFor(c);
  const real = (1 + g.ret2) * (1 - g.fee) / (1 + g.inf) - 1;
  const i = Math.pow(1 + real, 1 / 12) - 1;
  let factor = 0;
  for (let t = 0; t < 30 * 12; t++) factor += Math.pow(1 + i, -t); // paid in advance: first payment at time 0
  const expected = 12 / factor;
  const res = run(c);
  assert.ok(Math.abs(pct(res.headline) - expected) < 0.00006, `headline ${res.headline} vs ${expected}`);
  // And every cell in the table carries its convention.
  for (const row of res.table.rows) for (const cell of row.slice(1)) assert.match(cell, /monthly, in advance/);
});

test('income-from-pot: the first payment matches an explicit sum over 300 payments', () => {
  const c = byId['income-from-pot'];
  const g = globalsFor(c);
  const iM = Math.pow(1 + netNominalRate(g), 1 / 12) - 1;
  let factor = 0;
  for (let t = 1; t <= 25 * 12; t++) {
    // CPI escalation on each anniversary; first payment unescalated; paid in advance.
    factor += Math.pow(1 + g.inf, Math.floor((t - 1) / 12)) / Math.pow(1 + iM, t - 1);
  }
  const expected = 5000000 / factor;
  const res = run(c);
  assert.ok(Math.abs(rands(res.headline) - expected) <= 1, `headline ${res.headline} vs ${expected.toFixed(2)}`);
  assert.match(res.unit, /first payment/);
  assert.match(res.sentence, /25 years/, 'the term must be in the sentence');
});

test('required-pot: the pot matches an explicit sum, deflated 30 years to today', () => {
  const c = byId['required-pot'];
  const g = globalsFor(c);
  const ytr = g.rage - g.age;
  const n = (g.page - g.rage) * 12;
  const iM = Math.pow(1 + netNominalRate(g), 1 / 12) - 1;
  const first = 25000 * Math.pow(1 + g.inf, ytr);
  let potNominal = 0;
  for (let t = 1; t <= n; t++) potNominal += first * Math.pow(1 + g.inf, Math.floor((t - 1) / 12)) / Math.pow(1 + iM, t - 1);
  const expectedToday = potNominal / Math.pow(1 + g.inf, ytr);
  const res = run(c);
  assert.ok(Math.abs(rands(res.headline) - expectedToday) <= 1, `headline ${res.headline} vs ${expectedToday.toFixed(2)}`);
  const nom = run(c, {}, {}, 'nom');
  assert.ok(Math.abs(rands(nom.headline) - potNominal) <= 1, `nominal ${nom.headline} vs ${potNominal.toFixed(2)}`);
});

test('replacement-ratio: the ratio matches the closed form', () => {
  const c = byId['replacement-ratio'];
  const g = globalsFor(c);
  const y = g.rage - g.age;
  const expected = (25000 * Math.pow(1 + g.inf, y)) / (45000 * Math.pow(1.055, y));
  const res = run(c);
  assert.ok(Math.abs(pct(res.headline) - expected) < 0.0006, `headline ${res.headline} vs ${expected}`);
});

/** Months of income a pot pays, simulated here: whole payments, then the short one pro rata. */
function monthsOfIncome(pot, first, iM, stepOf) {
  let bal = pot;
  for (let t = 1; t < 20000; t++) {
    const want = first * stepOf(t);
    if (want >= bal) return t - 1 + bal / want;
    bal = (bal - want) * (1 + iM);
  }
  return Infinity;
}

test('money-last: the term matches a month-by-month simulation written here, the last payment pro rata', () => {
  const c = byId['money-last'];
  const g = globalsFor(c);
  const iM = Math.pow(1 + netNominalRate(g), 1 / 12) - 1;
  const months = monthsOfIncome(3000000, 20000, iM, (t) => Math.pow(1 + g.inf, Math.floor((t - 1) / 12)));
  const res = run(c);
  // Regression: this read "14 years 6 months" — the COUNT of payments, the
  // 41%-sized last one counted whole — while a level income on the same card
  // was reported on the fractional closed form.
  assert.equal(res.headline, ytxt(months / 12));
  assert.equal(res.headline, '14 years 5 months');
});

test('money-last: a level income is reported on the same basis — the closed form, which the simulation agrees with', () => {
  const c = byId['money-last'];
  const g = globalsFor(c);
  const iM = Math.pow(1 + netNominalRate(g), 1 / 12) - 1;
  // Level annuity-due: pot = W(1+i)(1-v^n)/i  =>  n = -ln(1 - i·pot/(W(1+i))) / ln(1+i).
  const n = -Math.log(1 - (iM * 3000000) / (20000 * (1 + iM))) / Math.log(1 + iM);
  const sim = monthsOfIncome(3000000, 20000, iM, () => 1);
  assert.ok(Math.abs(n - sim) < 0.05, `closed form ${n} vs pro-rata simulation ${sim}`);
  assert.equal(run(c, { incEsc: 'level' }).headline, ytxt(n / 12));
});

test('living-annuity-projection: the last-year income matches a banded loop written here', () => {
  const c = byId['living-annuity-projection'];
  const g = globalsFor(c);
  const lo = value('livingAnnuity.minPct', SET);
  const hi = value('livingAnnuity.maxPct', SET);
  const real = (1 + g.ret2) * (1 - g.fee) / (1 + g.inf) - 1;
  const years = g.page - g.rage;
  const target = g.draw * 5000000;
  let bal = 5000000;
  let income = 0;
  let firstCapped = null;
  for (let y = 1; y <= years; y++) {
    income = Math.min(Math.max(target, lo * bal), hi * bal);
    if (income < target && firstCapped === null) firstCapped = y;
    bal = (bal - income) * (1 + real);
  }
  const res = run(c);
  assert.ok(Math.abs(rands(res.headline) - income / 12) <= 2, `headline ${res.headline} vs ${(income / 12).toFixed(2)}`);
  if (firstCapped) assert.match(res.secondary, new RegExp(`year ${firstCapped} `));
});

test('living-vs-guaranteed: a level quote reproduces the perpetuity-due bar, and never recommends', () => {
  const c = byId['living-vs-guaranteed'];
  const g = globalsFor(c);
  const G = 40000;
  const C = 5000000;
  const nominalMonthly = G / (C - G); // perpetuity in advance: C = G(1+i)/i
  const expected = Math.pow(1 + nominalMonthly, 12) / (1 + g.inf) - 1;
  const res = run(c, { quoteEsc: 'level', quote: G, capital: C });
  assert.ok(Math.abs(pct(res.headline) - expected) < 0.00006, `headline ${res.headline} vs ${expected}`);
  const blob = JSON.stringify(res);
  assert.ok(!/you should|we recommend|buy the annuity|best option/i.test(blob), 'a recommendation leaked in');
  assert.ok(!/break-?even age|at age \d/i.test(blob), 'a break-even age leaked in');
  assert.match(res.secondary, /years from purchase/);
});

// ─── Compliance is never sustainability ─────────────────────────────────────

test('living-annuity-band: a legal drawdown that runs out is still reported as running out', () => {
  const c = byId['living-annuity-band'];
  const hi = value('livingAnnuity.maxPct', SET);
  const res = run(c, {}, { draw: hi });
  assertAnswer(res, 'at the legal maximum');
  assert.match(res.headline, /^Legal · runs out/);
  assert.match(res.verdict.text, /LEGAL: yes/);
  assert.match(res.verdict.text, /WILL IT LAST/);
  assert.equal(res.verdict.tone, 'danger', 'legal but unsustainable must not render as ok');
});

test('living-annuity-band: the band is read through ctx.set, not hardcoded', () => {
  const c = byId['living-annuity-band'];
  const hi = value('livingAnnuity.maxPct', SET);
  const above = hi + 0.01;
  assert.match(run(c, {}, { draw: above }).headline, /^Outside the band/);
  const wider = withOverrides({ 'livingAnnuity.maxPct': hi + 0.05 });
  assert.match(run(c, {}, { draw: above }, 'real', wider).headline, /^Legal/);
});

test('safe-withdrawal-rate: the classic rule is shown for what it is', () => {
  const res = run(byId['safe-withdrawal-rate']);
  const note = res.notes.map((n) => n.text).join(' ');
  assert.match(note, /United States/);
  assert.match(note, /no South African regulatory standing/);
  assert.match(note, /annual withdrawals paid in advance/);
});

// ─── Regressions from the adversarial review ────────────────────────────────

test('the sensitivity strip restates the headline in the view shown — nominal in the nominal view', () => {
  for (const id of IDS) {
    for (const view of ['real', 'nom']) {
      const res = run(byId[id], {}, {}, view);
      if (!res.sensitivity || !/^R/.test(res.headline)) continue;
      // required-pot and living-annuity-projection put the today's-money figure
      // under "As assumed" beside a nominal headline (R 6 837 173 vs R 25 607 388).
      assert.equal(res.sensitivity.cells[0].v, res.headline, `${id} (${view})`);
    }
  }
  const c = byId['required-pot'];
  const nom = run(c, {}, {}, 'nom');
  const up = globalsFor(c).ret2 + 0.01;
  const cell = nom.sensitivity.cells.find((x) => x.set && x.set.key === 'ret2' && x.set.value === up);
  assert.equal(cell.v, run(c, {}, { ret2: up }, 'nom').headline, 'a what-if cell must be the nominal headline under that return');
});

test('income-from-pot: the preserve basis states the monthly CPI indexing it is computed on', () => {
  const c = byId['income-from-pot'];
  const res = run(c, { basis: 'preserve', escFreq: 'annual' });
  assertAnswer(res, 'preserve');
  // It said "rising with inflation once a year" and "escalating annually" beside
  // a unit saying every payment is equal in today's money — the lib indexes
  // the preserve income monthly.
  assert.doesNotMatch(res.sentence, /once a year/);
  assert.match(res.sentence, /every month/);
  assert.equal(res.basis.find((b) => b.k === 'income').v, 'escalating monthly');
  assert.ok(res.notes.some((n) => /indexed to CPI every month/.test(n.text)));
  // Independent: a real perpetuity in advance, P·j/(1+j) at the monthly real rate.
  const g = globalsFor(c);
  const j = Math.pow((1 + g.ret2) * (1 - g.fee) / (1 + g.inf), 1 / 12) - 1;
  assert.ok(Math.abs(rands(res.headline) - (5000000 * j) / (1 + j)) <= 1, res.headline);
});

test('required-pot: the capital-preserved gap is offered only against a CPI-linked income', () => {
  const cpi = run(byId['required-pot']);
  assert.ok(cpi.notes.some((n) => /you would need/.test(n.text)), 'the CPI case keeps the comparison');
  for (const incEsc of ['level', 'iesc']) {
    const res = run(byId['required-pot'], { incEsc });
    assertAnswer(res, incEsc);
    // A level income's pot set against a CPI-linked perpetuity called the
    // R12.7m gap "the price of leaving the capital intact".
    assert.ok(!res.notes.some((n) => /you would need/.test(n.text)), `${incEsc}: compares against a different income`);
    assert.ok(res.notes.some((n) => /No capital-preserving comparison/.test(n.text)), `${incEsc}: says why`);
  }
});

test('safe-withdrawal-rate: an edited rule is shown at its own value, not rounded into the classic one', () => {
  const edited = run(byId['safe-withdrawal-rate'], {}, {}, 'real', withOverrides({ 'assumption.safeWithdrawalRate': 0.035 }));
  const note = edited.notes[0].text;
  // P(rule, 0) printed an edited 3.5% as "the classic 4% rule".
  assert.match(note, /3[.,]50\s?%/);
  assert.match(note, /holds this rate at/);
  const plain = run(byId['safe-withdrawal-rate']).notes[0].text;
  assert.match(plain, /"4\s?% rule"/);
  assert.doesNotMatch(plain, /holds this rate at/);
});

test('living-annuity-band: the band contrast is derived from the active band, and re-derives here', () => {
  const c = byId['living-annuity-band'];
  const g = globalsFor(c);
  const iM = Math.pow(1 + netNominalRate(g), 1 / 12) - 1;
  const cpiSteps = (t) => Math.pow(1 + g.inf, Math.floor((t - 1) / 12));
  for (const max of [value('livingAnnuity.maxPct', SET), 0.05]) {
    const set = withOverrides({ 'livingAnnuity.maxPct': max });
    const res = run(c, {}, {}, 'real', set);
    assertAnswer(res, `max ${max}`);
    const text = res.notes[0].text;
    // "runs a fund down within about a decade" was asserted of whatever the maximum was.
    assert.doesNotMatch(text, /decade/);
    const months = monthsOfIncome(5000000, (max * 5000000) / 12, iM, cpiSteps);
    assert.ok(text.includes(ytxt(months / 12)), `max ${max}: "${text}" should state ${ytxt(months / 12)}`);
  }
});

test('living-annuity-band: the headline term is the pro-rata term of a simulation written here', () => {
  const c = byId['living-annuity-band'];
  const g = globalsFor(c);
  const iM = Math.pow(1 + netNominalRate(g), 1 / 12) - 1;
  const months = monthsOfIncome(5000000, (g.draw * 5000000) / 12, iM, (t) => Math.pow(1 + g.inf, Math.floor((t - 1) / 12)));
  assert.equal(run(c).headline, `Legal · runs out in ${ytxt(months / 12)}`);
});

test('a term a hair under a whole year never prints as "12 months"', () => {
  // common.yearsText(33.9999) is "33 years 12 months", which is what the band
  // card printed on its defaults once its term was counted pro rata.
  assert.equal(run(byId['living-annuity-band']).headline, 'Legal · runs out in 34 years');
  for (const id of IDS) {
    const c = byId[id];
    for (const [name, vals, over] of perturbations(c)) {
      for (const view of ['real', 'nom']) {
        let res;
        try { res = run(c, vals, over, view); } catch { continue; }
        if (res && !res.refusal) assert.ok(!/\b12 months\b/.test(JSON.stringify(res)), `${id} / ${name} / ${view}`);
      }
    }
  }
});

test('living-annuity-projection: a clamped first year states the rate actually drawn', () => {
  const c = byId['living-annuity-projection'];
  const lo = value('livingAnnuity.minPct', SET);
  const floored = run(c, {}, { draw: 0.01 });
  assertAnswer(floored, 'floored');
  // It said "(1,00% of the fund)" beside an income the 2.5% floor had set.
  assert.ok(floored.secondary.includes(`(${P(lo)} of the fund`), floored.secondary);
  assert.match(floored.secondary, /legal minimum applies/);
  assert.equal(rands(floored.secondary.match(/starts at (R[\d\s  ]+)/)[1]), Math.round((lo * 5000000) / 12));
  const capped = run(c, {}, { draw: 0.2 });
  assertAnswer(capped, 'capped');
  assert.match(capped.secondary, /legal maximum applies/);
  assert.match(run(c).secondary, /\(4[.,]00\s?% of the fund\)/);
});

test('pct input bounds are decimals, because calcpage compares the parsed decimal against them', () => {
  for (const c of CALCULATORS) {
    for (const i of c.inputs) {
      if (i.kind !== 'pct') continue;
      // growth was bounded -10..30, i.e. -1000%..3000%; target to 20000%.
      if (i.min != null) assert.ok(i.min >= -1 && i.min <= i.dflt, `${c.id}.${i.key} min ${i.min}`);
      if (i.max != null) assert.ok(i.max <= 5 && i.max >= i.dflt, `${c.id}.${i.key} max ${i.max}`);
    }
  }
});

test('a nominal figure too large to print is refused in words, not thrown', () => {
  const a = run(byId['money-last'], { pot: 5000000, income: 1, incEsc: 'iesc', escFreq: 'annual' },
    { ret2: 0.08, fee: 0, inf: 0.02, iesc: 0.1, rage: 55, page: 95 });
  assert.ok(a.refusal && /counted to the cent/.test(a.refusal.reason), JSON.stringify(a).slice(0, 200));
  const b = run(byId['living-annuity-projection'], { pot: 3000000, costs: 1 },
    { draw: 0.01, ret2: 0.4, fee: 0, inf: 0.045, rage: 55, page: 120 });
  assert.ok(b.refusal && /counted to the cent/.test(b.refusal.reason), JSON.stringify(b).slice(0, 200));
});

test('start-of-drawdown money is not labelled today\'s money without saying when today is', () => {
  const c = byId['money-last'];
  assert.doesNotMatch(c.inputs.find((i) => i.key === 'income').label, /today/i);
  assert.match(run(c).method, /as at the first payment/);
  assert.match(run(byId['living-annuity-projection']).method, /as at the first payment/);
  assert.match(run(byId['replacement-ratio']).sentence, /rands of that year/);
});

// ─── Source hygiene ─────────────────────────────────────────────────────────

test('the source imports only the lib and common.js, and touches no DOM', () => {
  assert.ok(!/from '\.\.?\/(\.\.\/)?(store|dom|card|calcpage)\.js'/.test(SOURCE), 'imports a UI module');
  for (const m of SOURCE.matchAll(/^import .* from '([^']+)';$/gm)) {
    assert.ok(m[1].startsWith('../../lib/') || m[1] === './common.js', `unexpected import ${m[1]}`);
  }
  assert.ok(!/\bdocument\b/.test(SOURCE) && !/\bwindow\b/.test(SOURCE), 'touches the DOM');
  assert.ok(!SOURCE.includes('import' + '('), 'dynamic import');
  assert.ok(!/\b0\.025\b|\b0\.175\b/.test(SOURCE), 'hardcodes the living-annuity band');
});
