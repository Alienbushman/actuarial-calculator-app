// Tests for src/ui/calcs/contingent.js — the g-life calculators.
//
// What this file is for: the lib layer under these calculators is verified and
// strict, so the likeliest bug here is a BINDING — a wrong argument name, a bare
// number where a tagged rate is required, a timing left out — which throws a
// TypeError the first time anyone opens the page. Running every compute() on its
// defaults and on hostile inputs catches that class. The independent
// re-derivations below then check that the calculators bind the RIGHT lib
// calls: each recomputes a headline from the Makeham closed form written out
// here, term by term, without calling the lib function the calculator calls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { CALCULATORS } from '../src/ui/calcs/contingent.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides } from '../src/lib/assumptions.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_PATH = join(HERE, '..', 'src', 'ui', 'calcs', 'contingent.js');

const EXPECTED_IDS = [
  'life-expectancy', 'annuity-factor', 'lifetime-income', 'joint-life',
  'term-assurance', 'endowment', 'commutation', 'annuity-quote-check',
];
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);
const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));
const SET = withOverrides({});
const BY_ID = Object.fromEntries(CALCULATORS.map((c) => [c.id, c]));

// --------------------------------------------------------------------------
// Harness
// --------------------------------------------------------------------------

function defaultsOf(calc, over) {
  const vals = {};
  for (const input of calc.inputs) vals[input.key] = input.dflt;
  return { ...vals, ...(over || {}) };
}

/** Only the declared globals — an undeclared read comes back undefined and breaks the calc. */
function globalsFor(calc, over) {
  const all = { ...defaultGlobals(), ...(over || {}) };
  const out = Object.create(null);
  for (const key of calc.uses) out[key] = all[key];
  return out;
}

function run(calc, valsOver, globalsOver, view) {
  return calc.compute(defaultsOf(calc, valsOver), globalsFor(calc, globalsOver), { view: view || 'real', set: SET });
}

function assertResult(r, where) {
  assert.ok(r && typeof r === 'object', `${where}: compute returned ${r}`);
  assert.ok(!r.refusal, `${where}: refused — ${r.refusal && r.refusal.title}: ${r.refusal && r.refusal.reason}`);
  assert.equal(typeof r.headline, 'string', `${where}: headline must be a string`);
  assert.ok(r.headline.trim().length > 0, `${where}: headline is empty`);
  assert.notEqual(r.headline, '—', `${where}: headline is a dash, i.e. a non-finite number`);
  assert.equal(typeof r.unit, 'string', `${where}: unit must be a string`);
  assert.ok(r.unit.trim().length > 0, `${where}: unit is empty — a number with no basis`);
  for (const field of ['headline', 'unit', 'secondary', 'sentence', 'label']) {
    if (r[field] == null) continue;
    assert.equal(typeof r[field], 'string', `${where}: ${field} must be a string`);
    assert.ok(!/NaN|undefined|Infinity|\[object/.test(r[field]), `${where}: ${field} leaks a binding bug: ${r[field]}`);
  }
}

/** Anything a person can see in the card, as one string. */
function visibleText(r) {
  return JSON.stringify({
    label: r.label, headline: r.headline, unit: r.unit, secondary: r.secondary, sentence: r.sentence,
    notes: r.notes, basis: r.basis, assumptions: r.assumptions, method: r.method, table: r.table,
  });
}

/** "R 15 897" -> 15897, "22,7" -> 22.7, "5,75%" -> 5.75. Grouping is a (non-breaking) space, decimals a comma. */
function parseZA(s) {
  return Number(String(s).replace(/[^\d,-]/g, '').replace(',', '.'));
}

const BINDING_BUGS = [TypeError, ReferenceError, SyntaxError];

/**
 * Call compute and accept a refusal, a Result, or a lib error written for a
 * person. Reject only what can never be a refusal: an error of a kind that
 * means the calculator passed the lib the wrong shape.
 */
function tolerant(calc, valsOver, globalsOver, view, label) {
  const where = `${calc.id} [${label}, ${view}]`;
  let r;
  try {
    r = run(calc, valsOver, globalsOver, view);
  } catch (err) {
    for (const Bad of BINDING_BUGS) {
      assert.ok(!(err instanceof Bad), `${where}: threw ${err.name} — a binding bug, not a refusal: ${err.message}`);
    }
    assert.ok((err.reason || err.message || '').length > 0, `${where}: threw with no reason or message`);
    return { threw: err };
  }
  if (r && r.refusal) {
    assert.equal(typeof r.refusal.title, 'string', `${where}: refusal title`);
    assert.ok(r.refusal.title.length > 0, `${where}: empty refusal title`);
    assert.equal(typeof r.refusal.reason, 'string', `${where}: refusal reason`);
    assert.ok(r.refusal.reason.length > 0, `${where}: empty refusal reason`);
    return { refused: r.refusal };
  }
  assertResult(r, where);
  return { result: r };
}

// --------------------------------------------------------------------------
// Independent mortality: the Makeham closed form, written out here
// --------------------------------------------------------------------------

/** The curve the calculator's own default inputs describe (A in 1e-4, B in 1e-6). */
function curveFrom(calc, over) {
  const v = defaultsOf(calc, over);
  return { A: v.mA / 1e4, B: v.mB / 1e6, c: v.mC, omega: 120 };
}

/** t-year survival from x: exp(-A t - B/ln c · c^x (c^t - 1)), and nobody alive at or past omega. */
function tp(M, x, t) {
  if (t <= 0) return 1;
  if (x + t >= M.omega) return 0;
  return Math.exp(-M.A * t - (M.B / Math.log(M.c)) * Math.pow(M.c, x) * (Math.pow(M.c, t) - 1));
}

function mu(M, x) {
  return M.A + M.B * Math.pow(M.c, x);
}

/** Whole-life annuity-due by explicit summation of v^t · tp_x. */
function wholeDue(M, x, j) {
  const v = 1 / (1 + j);
  let s = 0;
  for (let t = 0; x + t < M.omega; t++) s += Math.pow(v, t) * tp(M, x, t);
  return s;
}

/** Woolhouse, both terms, m = 12: ä - 11/24 - (143/1728)(δ + μ_x). */
function wholeDue12(M, x, j) {
  return wholeDue(M, x, j) - 11 / 24 - (143 / 1728) * (Math.log(1 + j) + mu(M, x));
}

function tempDue(M, x, n, i) {
  const v = 1 / (1 + i);
  let s = 0;
  for (let t = 0; t < n; t++) s += Math.pow(v, t) * tp(M, x, t);
  return s;
}

/** Temporary monthly annuity-due, Woolhouse with the endpoint correction. */
function tempDue12(M, x, n, i) {
  const nE = Math.pow(1 / (1 + i), n) * tp(M, x, n);
  const d = Math.log(1 + i);
  return tempDue(M, x, n, i) - (11 / 24) * (1 - nE) - (143 / 1728) * ((d + mu(M, x)) - nE * (d + mu(M, x + n)));
}

/** Term assurance by explicit summation of v^(t+1) · tp_x · q_{x+t}. */
function termA1(M, x, n, i) {
  const v = 1 / (1 + i);
  let s = 0;
  for (let t = 0; t < n; t++) s += Math.pow(v, t + 1) * tp(M, x, t) * (1 - tp(M, x + t, 1));
  return s;
}

// --------------------------------------------------------------------------
// The descriptors
// --------------------------------------------------------------------------

test('the group exports exactly the eight g-life calculators, with stable ids', () => {
  assert.deepEqual(CALCULATORS.map((c) => c.id).sort(), [...EXPECTED_IDS].sort());
  assert.equal(new Set(CALCULATORS.map((c) => c.id)).size, CALCULATORS.length, 'ids must be unique');
});

test('every descriptor has the fields the renderer needs, with valid kinds and defaults', () => {
  for (const calc of CALCULATORS) {
    for (const field of ['id', 'group', 'title', 'question', 'uses', 'inputs', 'compute']) {
      assert.ok(field in calc, `${calc.id}: missing ${field}`);
    }
    assert.match(calc.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${calc.id}: id must be kebab-case`);
    assert.equal(calc.group, 'g-life', `${calc.id}: wrong group`);
    assert.equal(typeof calc.title, 'string');
    assert.equal(typeof calc.question, 'string');
    assert.equal(typeof calc.compute, 'function');
    assert.ok(Array.isArray(calc.synonyms) && calc.synonyms.length > 0, `${calc.id}: synonyms`);
    assert.ok(Array.isArray(calc.uses), `${calc.id}: uses must be an array`);
    for (const key of calc.uses) assert.ok(GLOBAL_KEYS.has(key), `${calc.id}: "${key}" is not a global`);
    const keys = new Set();
    for (const input of calc.inputs) {
      assert.ok(input.key && !keys.has(input.key), `${calc.id}: input key missing or repeated: ${input.key}`);
      keys.add(input.key);
      assert.ok(!GLOBAL_KEYS.has(input.key), `${calc.id}: local input "${input.key}" shadows a global`);
      assert.ok(input.key !== 'v' && input.key !== 'view', `${calc.id}: "${input.key}" is reserved in the link`);
      assert.ok(KINDS.has(input.kind), `${calc.id}.${input.key}: invalid kind ${input.kind}`);
      assert.ok('dflt' in input && input.dflt !== undefined, `${calc.id}.${input.key}: no dflt`);
      assert.equal(typeof input.label, 'string');
      if (input.kind === 'enum') {
        assert.ok(Array.isArray(input.options) && input.options.length > 0, `${calc.id}.${input.key}: enum without options`);
        assert.ok(input.options.some(([v]) => v === input.dflt), `${calc.id}.${input.key}: dflt is not one of the options`);
      }
      if (input.kind === 'pct') assert.ok(Math.abs(input.dflt) <= 1, `${calc.id}.${input.key}: pct dflt must be a decimal`);
    }
    for (const k of ['mA', 'mB', 'mC']) assert.ok(keys.has(k), `${calc.id}: the Makeham parameter ${k} must be an input`);
  }
});

test('titles are verb-first or question-shaped, never a bare noun', () => {
  for (const calc of CALCULATORS) {
    assert.ok(/\?$/.test(calc.title) || /^(Work|Price|Reproduce|Check|Find|See)\b/.test(calc.title),
      `${calc.id}: "${calc.title}"`);
  }
});

// --------------------------------------------------------------------------
// Defaults answer, in both views, and say they are illustrative
// --------------------------------------------------------------------------

for (const calc of CALCULATORS) {
  test(`${calc.id}: defaults produce an answer in today's money and in nominal`, () => {
    for (const view of ['real', 'nom']) {
      const r = run(calc, null, null, view);
      assertResult(r, `${calc.id} [defaults, ${view}]`);
      assert.equal(typeof r.sentence, 'string', `${calc.id}: sentence`);
      assert.ok(Array.isArray(r.basis) && r.basis.length > 0, `${calc.id}: basis line`);
      assert.equal(typeof r.method, 'string', `${calc.id}: method`);
    }
  });

  test(`${calc.id}: every result carries "illustrative", the Makeham parameters and "not a quote"`, () => {
    for (const view of ['real', 'nom']) {
      const r = run(calc, null, null, view);
      const where = `${calc.id} [${view}]`;
      const carried = JSON.stringify({ unit: r.unit, notes: r.notes, basis: r.basis });
      assert.match(carried, /illustrative/i, `${where}: "illustrative" missing from unit/notes/basis`);
      assert.match(carried, /A=0\.00022/, `${where}: Makeham A missing`);
      assert.match(carried, /B=0\.0000027/, `${where}: Makeham B missing`);
      assert.match(carried, /c=1\.124/, `${where}: Makeham c missing`);
      assert.ok(r.basis.some((b) => /ILLUSTRATIVE Makeham/.test(b.v)), `${where}: the basis line must name the mortality`);
      assert.ok(r.assumptions.some((a) => /ILLUSTRATIVE Makeham/.test(a.value)), `${where}: ledger row`);
      assert.match(visibleText(r), /not a quote/i, `${where}: must say it is not a quote`);
      // Nothing may read like an insurer's offer or a verdict on one.
      assert.ok(!/\b(we offer|we will pay|you will receive|guaranteed to pay you|best rate|good deal|poor value|rip.?off)\b/i
        .test(visibleText(r)), `${where}: reads like a quote or a verdict`);
    }
  });

  test(`${calc.id}: a user-supplied calibration flows through and is still labelled illustrative`, () => {
    const r = run(calc, { mA: 3, mB: 5, mC: 1.1 });
    assertResult(r, `${calc.id} [own curve]`);
    const carried = JSON.stringify({ unit: r.unit, notes: r.notes, basis: r.basis });
    assert.match(carried, /A=0\.0003/);
    assert.match(carried, /B=0\.000005/);
    assert.match(carried, /c=1\.1\b/);
    assert.match(carried, /illustrative/i);
    assert.notEqual(r.headline, run(calc).headline, `${calc.id}: the curve inputs must change the answer`);
  });
}

// --------------------------------------------------------------------------
// Hostile inputs: a refusal or a Result, never a binding bug
// --------------------------------------------------------------------------

const AGE_KEYS = new Set(['x', 'y', 'from', 'to']);
const TERM_KEYS = new Set(['n', 'u', 'g']);

function perturbations(calc) {
  const sets = [];
  const zeros = {};
  const extremes = {};
  const oneYear = {};
  const negatives = {};
  const garbage = {};
  for (const input of calc.inputs) {
    if (input.kind === 'money' || input.kind === 'num' || input.kind === 'pct') {
      zeros[input.key] = 0;
      negatives[input.key] = -1000;
    }
    if (input.kind === 'money') extremes[input.key] = 1e12;
    if (input.kind === 'pct') extremes[input.key] = 0.99;
    if (AGE_KEYS.has(input.key)) extremes[input.key] = 119;
    if (TERM_KEYS.has(input.key)) { extremes[input.key] = 100; oneYear[input.key] = 1; }
    if (input.kind === 'enum') garbage[input.key] = 'nonsense';
  }
  Object.assign(extremes, { mA: 100, mB: 1000, mC: 1.3 });
  sets.push(['zeros', zeros, null]);
  sets.push(['extremes', extremes, null]);
  sets.push(['one-year terms', oneYear, null]);
  sets.push(['one-year terms at the youngest age', { ...oneYear, x: 20, y: 20 }, null]);
  sets.push(['negatives', negatives, null]);
  sets.push(['garbage enums', garbage, null]);
  sets.push(['fractional ages', { x: 65.5, y: 61.25 }, null]);
  sets.push(['flat curve', { mA: 0, mB: 0.001, mC: 1 }, null]);
  sets.push(['falling curve', { mC: 0.95 }, null]);
  sets.push(['ages past the table', { x: 150, y: 150, from: 200, to: 10 }, null]);
  sets.push(['zero rates', null, { ret: 0, ret2: 0, inf: 0, iesc: 0 }]);
  sets.push(['negative real returns', null, { ret: 0.01, ret2: 0.02, inf: 0.08, iesc: 0.08 }]);
  sets.push(['deeply negative returns', null, { ret: -0.5, ret2: -0.5, inf: 0.3, iesc: 0.3 }]);
  sets.push(['returns of -100%', null, { ret: -1, ret2: -1, inf: 0 }]);
  sets.push(['deflation', null, { inf: -0.05, iesc: -0.05 }]);
  sets.push(['extreme ages at zero rates', { x: 119, y: 119, n: 1 }, { ret: 0, ret2: 0, inf: 0, iesc: 0 }]);
  // Every option of every enum, one at a time.
  for (const input of calc.inputs) {
    if (input.kind !== 'enum') continue;
    for (const [value] of input.options) sets.push([`${input.key}=${value}`, { [input.key]: value }, null]);
  }
  return sets;
}

for (const calc of CALCULATORS) {
  test(`${calc.id}: perturbed inputs refuse or answer, and never throw a binding error`, () => {
    let answered = 0;
    let refused = 0;
    for (const [label, vals, globals] of perturbations(calc)) {
      for (const view of ['real', 'nom']) {
        const out = tolerant(calc, vals, globals, view, label);
        if (out.result) answered++;
        else refused++;
      }
    }
    assert.ok(answered > 0, `${calc.id}: no perturbation produced an answer`);
    assert.ok(refused > 0, `${calc.id}: no perturbation was refused — the input checks are not reached`);
  });
}

test('a lump sum below zero, a fractional age and an unknown enum are refused in words', () => {
  const income = BY_ID['lifetime-income'];
  assert.ok(run(income, { fund: -5 }).refusal);
  assert.ok(run(income, { x: 65.5 }).refusal);
  assert.ok(run(income, { rise: 'nonsense' }).refusal);
  const steep = run(BY_ID['annuity-factor'], null, { ret2: -0.5, inf: 0.3 });
  assert.ok(steep.refusal, 'a factor too large to state as money is refused, not thrown from the formatter');
  assert.match(steep.refusal.reason, /net valuation rate/);
  assert.ok(run(BY_ID['annuity-factor'], { timing: 'sometimes' }).refusal);
  assert.ok(run(BY_ID['commutation'], { from: 90, to: 60 }).refusal);
  assert.ok(run(BY_ID['term-assurance'], { x: 110, n: 20 }).refusal, 'cover past the closing age');
});

test('an implausible quote is refused with the solver\'s reason, not given an endpoint rate', () => {
  const r = run(BY_ID['annuity-quote-check'], { price: 100000, income: 38000 });
  assert.ok(r.refusal, 'expected a refusal');
  assert.match(r.refusal.reason, /above 50%/);
});

// --------------------------------------------------------------------------
// Independent re-derivations of the headline
// --------------------------------------------------------------------------

test('life-expectancy: the headline matches Σ tp_x from the Makeham closed form, plus half a year', () => {
  const calc = BY_ID['life-expectancy'];
  for (const x of [30, 65, 90]) {
    const M = curveFrom(calc);
    let curtate = 0;
    for (let t = 1; x + t < M.omega; t++) curtate += tp(M, x, t);
    const complete = curtate + 0.5;       // UDD on a closed table
    const r = run(calc, { x });
    assert.ok(Math.abs(parseZA(r.headline) - complete) <= 0.05 + 1e-9,
      `x=${x}: headline ${r.headline} vs independent ${complete}`);
    assert.ok(r.secondary.includes(String(curtate.toFixed(2)).replace('.', ',')),
      `x=${x}: secondary should carry the curtate ${curtate.toFixed(2)}: ${r.secondary}`);
  }
});

test('lifetime-income: a level, unguaranteed income equals fund / (12·ä^(12)_x), summed term by term', () => {
  const calc = BY_ID['lifetime-income'];
  const g = defaultGlobals();
  for (const [fund, x] of [[3000000, 65], [1500000, 70], [5000000, 55]]) {
    const r = run(calc, { fund, x, rise: 'level', g: 0, load: 0 });
    const M = curveFrom(calc);
    const expected = fund / (12 * wholeDue12(M, x, g.ret2));
    assert.ok(Math.abs(parseZA(r.headline) - expected) <= 0.5 + 1e-6,
      `fund=${fund} x=${x}: headline ${r.headline} vs independent R${expected.toFixed(2)}`);
  }
  // CPI-linked: the same sum at the exact real rate (1+i)/(1+CPI) - 1.
  const j = (1 + g.ret2) / (1 + g.inf) - 1;
  const r = run(calc, { fund: 3000000, x: 65, rise: 'cpi', g: 0, load: 0 });
  const expected = 3000000 / (12 * wholeDue12(curveFrom(calc), 65, j));
  assert.ok(Math.abs(parseZA(r.headline) - expected) <= 0.5 + 1e-6, `cpi: ${r.headline} vs R${expected.toFixed(2)}`);
});

test('annuity-factor: whole-life monthly-in-advance matches the explicit sum with both Woolhouse terms', () => {
  const calc = BY_ID['annuity-factor'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const level = run(calc, { variant: 'whole_life', timing: 'due', m: '12', rise: 'level' });
  assert.ok(Math.abs(parseZA(level.headline) - wholeDue12(M, 65, g.ret2)) <= 0.00005 + 1e-9,
    `level: ${level.headline} vs ${wholeDue12(M, 65, g.ret2)}`);
  const yearly = run(calc, { variant: 'whole_life', timing: 'due', m: '1', rise: 'level' });
  assert.ok(Math.abs(parseZA(yearly.headline) - wholeDue(M, 65, g.ret2)) <= 0.00005 + 1e-9,
    `yearly: ${yearly.headline} vs ${wholeDue(M, 65, g.ret2)}`);
  const arrear = run(calc, { variant: 'whole_life', timing: 'immediate', m: '12', rise: 'level' });
  assert.ok(Math.abs(parseZA(arrear.headline) - (wholeDue12(M, 65, g.ret2) - 1 / 12)) <= 0.00005 + 1e-9,
    `arrear is due minus one instalment of 1/12: ${arrear.headline}`);
});

test('term-assurance: the monthly net premium is S·A¹ / (12·ä^(12)_{x:n}), each factor summed here', () => {
  const calc = BY_ID['term-assurance'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  for (const [sa, x, n] of [[2000000, 40, 20], [1000000, 30, 10], [500000, 55, 5]]) {
    const r = run(calc, { sa, x, n });
    const expected = sa * termA1(M, x, n, g.ret) / (12 * tempDue12(M, x, n, g.ret));
    assert.ok(Math.abs(parseZA(r.headline) - expected) <= 0.5 + 1e-6,
      `sa=${sa} x=${x} n=${n}: headline ${r.headline} vs independent R${expected.toFixed(2)}`);
  }
});

test('endowment: the monthly net premium is S·(A¹ + nE) / (12·ä^(12)_{x:n}), and the reserve ends at S', () => {
  const calc = BY_ID['endowment'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const [sa, x, n] = [1000000, 40, 20];
  const r = run(calc, { sa, x, n });
  const nE = Math.pow(1 / (1 + g.ret), n) * tp(M, x, n);
  const expected = sa * (termA1(M, x, n, g.ret) + nE) / (12 * tempDue12(M, x, n, g.ret));
  assert.ok(Math.abs(parseZA(r.headline) - expected) <= 0.5 + 1e-6, `headline ${r.headline} vs R${expected.toFixed(2)}`);
  assert.equal(r.table.rows.length, n);
  const lastClosing = parseZA(r.table.rows[n - 1][7]);
  assert.ok(Math.abs(lastClosing - sa) < 0.01, `closing reserve at maturity ${r.table.rows[n - 1][7]}`);
  assert.ok(Math.abs(parseZA(r.table.rows[0][2])) < 0.005, 'the opening reserve at time 0 is zero on the equivalence premium');
});

test('commutation: D_x = v^x·l_x and N_x/D_x = Σ v^t·tp_x, at the real rate, computed independently', () => {
  const calc = BY_ID['commutation'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const j = (1 + g.ret2) / (1 + g.inf) - 1;
  const r = run(calc, { x: 65, from: 60, to: 70 });
  assert.ok(Math.abs(parseZA(r.headline) - wholeDue(M, 65, j)) <= 0.00005 + 1e-9, `${r.headline} vs ${wholeDue(M, 65, j)}`);
  const row = r.table.rows.find((row) => row[0] === '65');
  const l65 = 100000 * tp(M, 20, 45);
  const D65 = Math.pow(1 / (1 + j), 65) * l65;
  assert.ok(Math.abs(parseZA(row[2]) - D65) / D65 < 2e-5, `D_65 ${row[2]} vs ${D65}`);
  assert.equal(r.table.rows.length, 11);
  // In the nominal view the columns are rebuilt at the nominal rate.
  const nom = run(calc, { x: 65, from: 60, to: 70 }, null, 'nom');
  assert.ok(Math.abs(parseZA(nom.headline) - wholeDue(M, 65, g.ret2)) <= 0.00005 + 1e-9);
});

test('annuity-quote-check: the implied rate matches an independent bisection on 12·Y·ä^(12)(i) = price', () => {
  const calc = BY_ID['annuity-quote-check'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const [price, income, x] = [3000000, 20000, 65];
  const f = (i) => 12 * income * wholeDue12(M, x, i) - price;
  let lo = -0.05;
  let hi = 0.5;
  for (let k = 0; k < 200; k++) {
    const mid = (lo + hi) / 2;
    if (f(lo) * f(mid) <= 0) hi = mid; else lo = mid;
  }
  const implied = (lo + hi) / 2;
  const nom = run(calc, { price, income, x, rise: 'level', g: 0 }, null, 'nom');
  assert.ok(Math.abs(parseZA(nom.headline) / 100 - implied) <= 0.00005 + 1e-9,
    `nominal: ${nom.headline} vs ${(implied * 100).toFixed(4)}%`);
  const real = run(calc, { price, income, x, rise: 'level', g: 0 }, null, 'real');
  const impliedReal = (1 + implied) / (1 + g.inf) - 1;
  assert.ok(Math.abs(parseZA(real.headline) / 100 - impliedReal) <= 0.00005 + 1e-9,
    `real: ${real.headline} vs ${(impliedReal * 100).toFixed(4)}%`);
});

test('joint-life: with survivor share 100%, the factor is ä_x + ä_y − ä_xy, each summed here', () => {
  const calc = BY_ID['joint-life'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const [fund, x, y] = [4000000, 65, 62];
  const v = 1 / (1 + g.ret2);
  let jointDue = 0;
  for (let t = 0; x + t < M.omega && y + t < M.omega; t++) jointDue += Math.pow(v, t) * tp(M, x, t) * tp(M, y, t);
  const delta = Math.log(1 + g.ret2);
  const w = (a, muv) => a - 11 / 24 - (143 / 1728) * (delta + muv);
  const joint12 = w(jointDue, mu(M, x) + mu(M, y));
  const last12 = w(wholeDue(M, x, g.ret2), mu(M, x)) + w(wholeDue(M, y, g.ret2), mu(M, y)) - joint12;
  const r = run(calc, { fund, x, y, sf: 1, rise: 'level', dep: 'independent', ry: 0 });
  const expected = fund / last12 / 12;
  assert.ok(Math.abs(parseZA(r.headline) - expected) <= 0.5 + 1e-6, `${r.headline} vs R${expected.toFixed(2)}`);
});

// --------------------------------------------------------------------------
// The guaranteed, deferred and temporary paths, summed independently
// --------------------------------------------------------------------------
// The re-derivations above cover whole life and g = 0 only, yet the DEFAULTS of
// lifetime-income and annuity-quote-check both carry a 10-year guarantee, so the
// path every first visitor sees was never checked against anything. These pin it.

/** Annuity-certain paid 12 times a year in advance, summed instalment by instalment. */
function certainDue12(g, j) {
  let s = 0;
  for (let k = 0; k < 12 * g; k++) s += Math.pow(1 + j, -k / 12) / 12;
  return s;
}

function pureE(M, x, n, j) {
  return Math.pow(1 / (1 + j), n) * tp(M, x, n);
}

/** Guaranteed for g years whether alive or not, then for life. */
function guaranteedDue12(M, x, g, j) {
  return certainDue12(g, j) + pureE(M, x, g, j) * wholeDue12(M, x + g, j);
}

test('lifetime-income: the DEFAULT (10-year guarantee, CPI-linked) is certain part + deferred life part, summed here', () => {
  const calc = BY_ID['lifetime-income'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const j = (1 + g.ret2) / (1 + g.inf) - 1;
  const dflt = run(calc);
  const want = 3000000 / (12 * guaranteedDue12(M, 65, 10, j));
  assert.ok(Math.abs(parseZA(dflt.headline) - want) <= 0.5 + 1e-6, `defaults: ${dflt.headline} vs R${want.toFixed(2)}`);
  for (const [fund, x, gg, load] of [[2000000, 70, 5, 0.03], [4000000, 60, 20, 0], [1000000, 75, 1, 0.1]]) {
    const r = run(calc, { fund, x, g: gg, load, rise: 'cpi' });
    const expected = fund * (1 - load) / (12 * guaranteedDue12(M, x, gg, j));
    assert.ok(Math.abs(parseZA(r.headline) - expected) <= 0.5 + 1e-6,
      `fund=${fund} x=${x} g=${gg} load=${load}: ${r.headline} vs R${expected.toFixed(2)}`);
  }
});

test('annuity-quote-check: the DEFAULT quote (level, 10-year guarantee) matches an independent bisection', () => {
  const calc = BY_ID['annuity-quote-check'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const f = (i) => 12 * 20000 * guaranteedDue12(M, 65, 10, i) - 3000000;
  let lo = -0.05;
  let hi = 0.5;
  for (let k = 0; k < 200; k++) {
    const mid = (lo + hi) / 2;
    if (f(lo) * f(mid) <= 0) hi = mid; else lo = mid;
  }
  const implied = (lo + hi) / 2;
  const nom = run(calc, null, null, 'nom');
  assert.ok(Math.abs(parseZA(nom.headline) / 100 - implied) <= 0.00005 + 1e-9, `nominal: ${nom.headline} vs ${(implied * 100).toFixed(4)}%`);
  const real = run(calc);
  const impliedReal = (1 + implied) / (1 + g.inf) - 1;
  assert.ok(Math.abs(parseZA(real.headline) / 100 - impliedReal) <= 0.00005 + 1e-9, `real: ${real.headline} vs ${(impliedReal * 100).toFixed(4)}%`);
});

test('annuity-factor: temporary, deferred and guaranteed, in advance and in arrear, match sums written here', () => {
  const calc = BY_ID['annuity-factor'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  const j = (1 + g.ret2) / (1 + g.inf) - 1; // the default income rises with CPI
  const [x, n, u, gg] = [60, 15, 7, 10];
  const vg = Math.pow(1 + j, -gg);
  // [in advance, the step to in arrear]: one instalment off the front, net of any onto the back.
  const cases = {
    temporary: [tempDue12(M, x, n, j), (1 - pureE(M, x, n, j)) / 12],
    deferred: [pureE(M, x, u, j) * wholeDue12(M, x + u, j), pureE(M, x, u, j) / 12],
    guaranteed: [guaranteedDue12(M, x, gg, j), (1 - vg + pureE(M, x, gg, j)) / 12],
  };
  for (const [variant, [due, offset]] of Object.entries(cases)) {
    for (const timing of ['due', 'immediate']) {
      const r = run(calc, { x, n, u, g: gg, variant, timing });
      const want = timing === 'due' ? due : due - offset;
      assert.ok(Math.abs(parseZA(r.headline) - want) <= 0.00005 + 1e-9, `${variant}/${timing}: ${r.headline} vs ${want}`);
    }
  }
});

// --------------------------------------------------------------------------
// Regressions: each defect found in adversarial review, pinned
// --------------------------------------------------------------------------

/** The first rand amount after `after` in `text`: "the last premium (month 240) is R 70 and" -> 70. */
function randAfter(text, after) {
  const at = text.indexOf(after);
  assert.ok(at >= 0, `"${after}" not found in: ${text}`);
  const m = /R\s?(-?\d[\d\s]*)/.exec(text.slice(at + after.length));
  assert.ok(m, `no rand amount after "${after}" in: ${text}`);
  return Number(m[1].replace(/[^\d-]/g, ''));
}

test('term-assurance: the last MONTHLY premium is deflated to month 12n (time n − 1/12), not to year n − 1', () => {
  const calc = BY_ID['term-assurance'];
  const g = defaultGlobals();
  const M = curveFrom(calc);
  for (const [sa, x, n] of [[2000000, 40, 20], [1000000, 30, 10], [500000, 60, 1]]) {
    const r = run(calc, { sa, x, n });
    const monthly = sa * termA1(M, x, n, g.ret) / (12 * tempDue12(M, x, n, g.ret));
    // Monthly in advance: instalments at 0, 1/12, ..., n − 1/12.
    const want = monthly / Math.pow(1 + g.inf, n - 1 / 12);
    const wrong = monthly / Math.pow(1 + g.inf, n - 1);
    const got = randAfter(r.secondary, 'last premium');
    assert.ok(Math.abs(got - want) <= 0.5 + 1e-6,
      `n=${n}: shown R${got}, want R${want.toFixed(2)} (deflating to year n − 1 gives R${wrong.toFixed(2)})`);
  }
});

test('term and endowment premiums say which money the headline is in, in both views, and never "1 years"', () => {
  for (const id of ['term-assurance', 'endowment']) {
    const real = run(BY_ID[id], null, null, 'real');
    const nom = run(BY_ID[id], null, null, 'nom');
    assert.match(real.unit, /today's money/, `${id}: the real-view unit must give the headline's basis: ${real.unit}`);
    assert.match(real.unit, /nominal/, `${id}: and say a level premium is a nominal amount: ${real.unit}`);
    assert.match(nom.unit, /nominal/, `${id}: nominal-view unit: ${nom.unit}`);
    const one = run(BY_ID[id], { n: 1 });
    assert.ok(!/\b1 years\b/.test(visibleText(one)), `${id}: "1 years" in the card`);
  }
});

test('annuity-factor: a negative m-thly factor is refused, never shown as a negative price', () => {
  // c = 1.25 is inside the input's range and closes the table at 75. At 70 the
  // force of mortality is so high that Woolhouse's correction exceeds the annual
  // factor, and the card used to read "-0,8189 × the annual income ... costs R -9 827".
  const calc = BY_ID['annuity-factor'];
  const r = run(calc, { x: 70, mC: 1.25 });
  assert.ok(r.refusal, `expected a refusal, got ${r.headline}: ${r.secondary}`);
  assert.match(r.refusal.reason, /cannot be worth less than nothing/);
  // Yearly payments carry no Woolhouse correction, so the same case still answers.
  assertResult(run(calc, { x: 70, mC: 1.25, m: '1' }), 'annuity-factor yearly at c = 1.25');
  for (const [label, vals, globals] of perturbations(calc)) {
    const out = tolerant(calc, vals, globals, 'real', label);
    if (out.result) assert.ok(parseZA(out.result.headline) >= 0, `${label}: headline ${out.result.headline}`);
  }
});

test('joint-life: the secondary names both ages, gives the survivor figure a basis, and still reads at the table end', () => {
  const calc = BY_ID['joint-life'];
  const r = run(calc, { x: 60, y: 75 });
  assert.match(r.secondary, /you 80 and your partner 95/, r.secondary);
  assert.match(r.secondary, /if that were now/, r.secondary);
  // At 119 and 119 there is no later payment to restate; the line used to read
  // "... Paid monthly for life. while you both live".
  const end = run(calc, { x: 119, y: 119 });
  assertResult(end, 'joint-life at 119 and 119');
  assert.ok(!/\.\s*while/.test(end.secondary), `ungrammatical: ${end.secondary}`);
});

test('the later-payment line and the chart stop before the closing age of the curve actually in use', () => {
  // c = 1.25 closes the table at 75, not 120. Both used to run on the shipped
  // closing age: "after 20 years (age 80, if alive)" and a chart out to age 90.
  const calc = BY_ID['lifetime-income'];
  const r = run(calc, { x: 60, g: 0, mC: 1.25 });
  assertResult(r, 'lifetime-income at c = 1.25');
  const omega = Number(/closed at (\d+)/.exec(r.basis.find((b) => b.k === 'table').v)[1]);
  assert.ok(omega < 100, `this curve should close early; closed at ${omega}`);
  const age = Number(/age (\d+), if alive/.exec(r.secondary)[1]);
  assert.ok(age < omega, `a payment restated at age ${age}, where nobody is alive at ${omega}: ${r.secondary}`);
  assert.ok(r.charts.length > 0, 'a chart is still drawn');
  for (const chart of r.charts) assert.ok(chart.x.values.at(-1) < omega, `the chart runs to ${chart.x.values.at(-1)}`);
});

test('annuity-factor: the label uses ä in advance and a in arrear', () => {
  const calc = BY_ID['annuity-factor'];
  assert.match(run(calc, { timing: 'due' }).label, /^ä at /);
  assert.match(run(calc, { timing: 'immediate' }).label, /^a at /);
});

test('c = 1, the input minimum, warns that mortality does not rise with age (B = 0, the same curve, is refused)', () => {
  for (const calc of CALCULATORS) {
    const r = run(calc, { mC: 1 });
    assertResult(r, `${calc.id} at c = 1`);
    assert.ok(r.notes.some((n) => n.tone === 'warn' && /c = 1 means mortality does not rise with age/.test(n.text)),
      `${calc.id}: no warning at c = 1`);
  }
});

test('no calculator tells you what to plan to', () => {
  for (const calc of CALCULATORS) {
    for (const view of ['real', 'nom']) {
      assert.ok(!/\b(plan to|you should|we recommend)\b/i.test(visibleText(run(calc, null, null, view))),
        `${calc.id} [${view}]: reads as advice`);
    }
  }
});

// --------------------------------------------------------------------------
// Real and nominal
// --------------------------------------------------------------------------

test('the nominal view swaps the primary figure and says it is nominal', () => {
  for (const id of ['lifetime-income', 'joint-life', 'term-assurance', 'endowment']) {
    const real = run(BY_ID[id], null, null, 'real');
    const nom = run(BY_ID[id], null, null, 'nom');
    assert.match(nom.secondary + nom.unit, /nominal/i, `${id}: nominal view must say nominal`);
    assert.match(real.secondary + real.unit, /today's money/i, `${id}: real view must say today's money`);
    assert.notEqual(real.secondary, nom.secondary, `${id}: the views must differ`);
  }
  const q = BY_ID['annuity-quote-check'];
  assert.match(run(q, null, null, 'real').unit, /real/);
  assert.match(run(q, null, null, 'nom').unit, /nominal/);
});

test('sensitivity strips are present where the headline depends on a return, and move it the right way', () => {
  for (const id of ['annuity-factor', 'lifetime-income', 'joint-life', 'term-assurance', 'endowment', 'commutation']) {
    const r = run(BY_ID[id]);
    assert.ok(r.sensitivity && r.sensitivity.cells.length >= 3, `${id}: sensitivity strip`);
    for (const cell of r.sensitivity.cells.filter((c) => !c.base)) {
      assert.ok(cell.set && GLOBAL_KEYS.has(cell.set.key), `${id}: every what-if must set a real global`);
      assert.ok(BY_ID[id].uses.includes(cell.set.key), `${id}: sensitivity moves ${cell.set.key}, which is not declared in uses`);
    }
  }
  // A higher return buys a larger income from the same lump sum.
  const cells = run(BY_ID['lifetime-income']).sensitivity.cells;
  const base = parseZA(cells[0].v);
  const up = cells.find((c) => c.set && c.set.key === 'ret2' && c.set.value > defaultGlobals().ret2);
  assert.ok(parseZA(up.v) > base, 'a higher return must raise the income');
});

// --------------------------------------------------------------------------
// Hygiene and speed
// --------------------------------------------------------------------------

test('the module imports only lib and common, and never touches the page', () => {
  const src = readFileSync(SRC_PATH, 'utf8');
  assert.ok(!/from '\.\.\/(store|dom|card|calcpage)\.js'/.test(src), 'must not import store/dom/card/calcpage');
  assert.ok(!/from '\.\/(store|dom|card|calcpage)\.js'/.test(src));
  for (const line of src.split('\n').filter((l) => /^import /.test(l))) {
    assert.match(line, /from '(\.\.\/\.\.\/lib\/[a-z]+\.js|\.\/common\.js)';$/, `unexpected import: ${line}`);
  }
  assert.ok(!/\bdocument\b/.test(src), 'no document');
  assert.ok(!/\bwindow\b/.test(src), 'no window');
  assert.ok(!/import\s*\(/.test(src), 'the inliner dialect forbids a dynamic import anywhere, comments included');
  assert.ok(/^export const CALCULATORS = \[/m.test(src));
});

test('no statutory figure is hardcoded in the calculators', () => {
  const src = readFileSync(SRC_PATH, 'utf8');
  for (const literal of ['550000', '550 000', '0.275', '430000', '0.025', '0.175', '360000', '500000']) {
    assert.ok(!src.includes(literal), `found the statutory-looking literal ${literal}`);
  }
});

for (const calc of CALCULATORS) {
  test(`${calc.id}: compute at defaults is fast (< 250 ms)`, () => {
    run(calc); // warm the JIT once
    for (const view of ['real', 'nom']) {
      const t0 = performance.now();
      run(calc, null, null, view);
      const ms = performance.now() - t0;
      assert.ok(ms < 250, `${calc.id} [${view}] took ${ms.toFixed(1)} ms`);
    }
  });
}
