// Tests for src/ui/calcs/uncertainty.js — the g-risk calculators.
//
// The likeliest bug in a calculator is a binding bug: the lib refuses bare
// rates, missing timings and untagged volatilities, so a descriptor that
// passes the wrong shape throws. These tests run every compute() headless on
// its defaults, in both views and on perturbed inputs, and re-derive five
// headlines independently — closed forms and explicit loops written here, not
// the lib functions the calculators call.
//
// The zero-volatility re-derivations cannot see the random generator, so a
// binding that scaled the volatility, doubled the inflation volatility or
// ignored the inflation floor passed every one of them (measured in review:
// three such mutants survived with no failing test). A second block therefore
// re-implements the documented Monte Carlo here, from scratch, and demands the
// calculators' simulated figures at non-zero volatility and the same seed.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { CALCULATORS } from '../src/ui/calcs/uncertainty.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides } from '../src/lib/assumptions.js';
import { formatNumber } from '../src/lib/format.js';
import { yearsText } from '../src/ui/calcs/common.js';
import { transformModule } from '../scripts/build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '..', 'src', 'ui', 'calcs', 'uncertainty.js'), 'utf8').replace(/\r\n/g, '\n');

const SET = withOverrides({});
const REAL = { view: 'real', set: SET };
const NOM = { view: 'nom', set: SET };

const EXPECTED_IDS = ['monte-carlo-saving', 'monte-carlo-drawdown', 'ruin-while-alive', 'scenario-band', 'sequence-risk'];
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);
const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));

const byId = (id) => {
  const c = CALCULATORS.find((x) => x.id === id);
  assert.ok(c, `no calculator ${id}`);
  return c;
};

function valsOf(calc, over = {}) {
  const v = {};
  for (const i of calc.inputs) v[i.key] = i.dflt;
  return { ...v, ...over };
}

/** Only the declared globals, so an undeclared read comes back undefined — as in the app. */
function globalsOf(calc, over = {}) {
  const all = defaultGlobals();
  const g = {};
  for (const k of calc.uses) g[k] = all[k];
  for (const [k, v] of Object.entries(over)) if (k in g) g[k] = v;
  return g;
}

function run(calc, vals, globals, ctx = REAL) {
  return calc.compute(vals || valsOf(calc), globals || globalsOf(calc), ctx);
}

/** Whole rands out of a formatted string such as "R 1 234 567". */
function rands(s) {
  const digits = String(s).replace(/[^\d-]/g, '');
  assert.ok(digits.length > 0, `no number in "${s}"`);
  return Number(digits);
}

function assertResult(r, label) {
  assert.ok(r && typeof r === 'object', `${label}: compute returned ${r}`);
  assert.ok(!r.refusal, `${label}: refused — ${r.refusal && r.refusal.reason}`);
  assert.equal(typeof r.headline, 'string', `${label}: headline is not a string`);
  assert.ok(r.headline.trim().length > 0, `${label}: empty headline`);
  assert.equal(typeof r.unit, 'string', `${label}: unit is not a string`);
  assert.ok(r.unit.trim().length > 0, `${label}: empty unit — a number with no basis`);
  assert.ok(!/(^|[^\d.])0%/.test(r.headline), `${label}: headline prints a bare 0%: ${r.headline}`);
}

/** compute() returns PLAIN DATA — no functions, no typed arrays, no DOM. */
function assertPlain(x, path) {
  if (x === null || x === undefined) return;
  const t = typeof x;
  if (t === 'string' || t === 'boolean') return;
  if (t === 'number') {
    assert.ok(Number.isFinite(x), `${path} is ${x}`);
    return;
  }
  assert.notEqual(t, 'function', `${path} is a function`);
  assert.ok(Array.isArray(x) || Object.getPrototypeOf(x) === Object.prototype,
    `${path} is not plain data (${Object.prototype.toString.call(x)})`);
  for (const [k, v] of Object.entries(x)) assertPlain(v, `${path}.${k}`);
}

// ── Descriptors ─────────────────────────────────────────────────────────────

describe('descriptors', () => {
  test('exactly the five ids asked for, unique, in the g-risk group', () => {
    const ids = CALCULATORS.map((c) => c.id);
    assert.deepStrictEqual([...ids].sort(), [...EXPECTED_IDS].sort());
    assert.equal(new Set(ids).size, ids.length, 'duplicate ids');
    for (const c of CALCULATORS) assert.equal(c.group, 'g-risk', `${c.id} is in ${c.group}`);
  });

  test('every descriptor is complete', () => {
    for (const c of CALCULATORS) {
      for (const f of ['id', 'group', 'title', 'question', 'uses', 'inputs', 'compute']) {
        assert.ok(f in c, `${c.id} is missing ${f}`);
      }
      assert.match(c.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${c.id} is not kebab-case`);
      assert.equal(typeof c.compute, 'function');
      assert.ok(typeof c.title === 'string' && c.title.length > 10);
      assert.ok(/\?$/.test(c.title) || /^(See|Compare|Check|Find|Work|Estimate|Test|Show)\b/.test(c.title),
        `${c.id}: title should be verb-first or a question, got "${c.title}"`);
      assert.ok(typeof c.question === 'string' && c.question.length > 20);
      assert.ok(Array.isArray(c.synonyms) && c.synonyms.length >= 3, `${c.id} needs synonyms`);
      assert.ok(Array.isArray(c.uses));
    }
  });

  test('every `uses` key is a real global', () => {
    for (const c of CALCULATORS) {
      for (const k of c.uses) assert.ok(GLOBAL_KEYS.has(k), `${c.id} uses unknown global "${k}"`);
    }
  });

  test('every input has a valid kind, a key, a label and a default', () => {
    for (const c of CALCULATORS) {
      const keys = new Set();
      for (const i of c.inputs) {
        assert.ok(typeof i.key === 'string' && i.key.length > 0, `${c.id}: input without a key`);
        assert.ok(!keys.has(i.key), `${c.id}: duplicate input ${i.key}`);
        keys.add(i.key);
        assert.ok(!GLOBAL_KEYS.has(i.key), `${c.id}: input ${i.key} shadows a global`);
        assert.ok(KINDS.has(i.kind), `${c.id}.${i.key}: bad kind ${i.kind}`);
        assert.ok(typeof i.label === 'string' && i.label.length > 0, `${c.id}.${i.key}: no label`);
        assert.ok('dflt' in i && i.dflt !== undefined && i.dflt !== null, `${c.id}.${i.key}: no dflt`);
        if (i.kind === 'enum') {
          assert.ok(Array.isArray(i.options) && i.options.length >= 2, `${c.id}.${i.key}: enum without options`);
          assert.ok(i.options.some(([v]) => v === i.dflt), `${c.id}.${i.key}: dflt is not an option`);
        }
        if (i.kind === 'money' || i.kind === 'num' || i.kind === 'pct') {
          assert.ok(Number.isFinite(i.dflt), `${c.id}.${i.key}: numeric dflt is not finite`);
          if (i.min != null) assert.ok(i.dflt >= i.min, `${c.id}.${i.key}: dflt below min`);
          if (i.max != null) assert.ok(i.dflt <= i.max, `${c.id}.${i.key}: dflt above max`);
        }
      }
    }
  });

  test('simulated calculators carry the seed and path count as inputs', () => {
    for (const id of ['monte-carlo-saving', 'monte-carlo-drawdown', 'ruin-while-alive', 'scenario-band']) {
      const keys = byId(id).inputs.map((i) => i.key);
      assert.ok(keys.includes('seed'), `${id} has no seed input`);
      assert.ok(keys.includes('paths'), `${id} has no paths input`);
      assert.ok(byId(id).uses.includes('vol'), `${id} simulates without declaring vol`);
    }
  });
});

// ── Defaults, both views ────────────────────────────────────────────────────

describe('every calculator answers on its own defaults', () => {
  for (const c of CALCULATORS) {
    test(`${c.id} — real view`, () => {
      const r = run(c);
      assertResult(r, c.id);
      assertPlain(r, c.id);
      assert.ok(typeof r.sentence === 'string' && /\byou\b/i.test(r.sentence), `${c.id}: sentence must restate the inputs in the second person`);
      assert.ok(Array.isArray(r.basis) && r.basis.length > 0, `${c.id}: no basis`);
      assert.ok(typeof r.method === 'string' && r.method.length > 40, `${c.id}: no method`);
      assert.ok(r.sensitivity && r.sensitivity.cells.length >= 5, `${c.id}: no sensitivity strip`);
      assert.ok(r.sensitivity.cells[0].base, `${c.id}: first sensitivity cell must be the base case`);
    });

    test(`${c.id} — nominal view`, () => {
      const r = run(c, null, null, NOM);
      assertResult(r, `${c.id} (nom)`);
      assertPlain(r, `${c.id} (nom)`);
    });
  }

  test('where money is projected, real leads and nominal follows — and the views swap', () => {
    for (const id of ['monte-carlo-saving', 'scenario-band', 'sequence-risk']) {
      const real = run(byId(id));
      const nom = run(byId(id), null, null, NOM);
      assert.match(real.unit, /today's money/, `${id}: real view unit`);
      assert.match(real.secondary, /nominal/i, `${id}: real view must show the nominal figure, labelled`);
      assert.match(nom.unit, /nominal/, `${id}: nominal view must say it is nominal`);
      assert.match(nom.secondary, /today's money/, `${id}: nominal view must show today's money beside it`);
      assert.notEqual(real.headline, nom.headline, `${id}: the views did not swap`);
    }
  });

  test('simulated cards say the figures describe the assumed distribution and nothing more', () => {
    for (const id of ['monte-carlo-saving', 'monte-carlo-drawdown', 'ruin-while-alive', 'scenario-band']) {
      const r = run(byId(id));
      const text = r.notes.map((n) => n.text).join(' ');
      assert.match(text, /ASSUMED distribution and nothing more/, `${id} does not carry the caveat`);
      assert.match(text, /Seed \d+/, `${id} does not echo its seed`);
      assert.ok(r.basis.some((b) => b.k === 'seed') && r.basis.some((b) => b.k === 'paths'), `${id}: seed and paths missing from basis`);
    }
  });

  test('probabilities come at the precision the sample supports, never a bare 0%', () => {
    for (const id of ['monte-carlo-drawdown', 'ruin-while-alive']) {
      const r = run(byId(id));
      assert.match(r.headline, /^(\d+%|below \d+(\.\d+)?%|above \d+(\.\d+)?%)$/, `${id}: headline "${r.headline}"`);
      assert.match(r.notes.map((n) => n.text).join(' '), /meaningful only to the nearest|in this model/, `${id}: precision note missing`);
    }
    // A draw so small no path fails: the answer is a bound, not "0%".
    const dd = byId('monte-carlo-drawdown');
    const r = run(dd, null, globalsOf(dd, { draw: 0.001 }));
    assertResult(r, 'tiny draw');
    assert.match(r.headline, /^below /, `a zero count must read as a bound, got "${r.headline}"`);
  });

  test('ruin-while-alive shows the unconditional figure beside it, and it is larger', () => {
    const rwa = run(byId('ruin-while-alive'));
    const dd = run(byId('monte-carlo-drawdown'));
    assert.ok(rwa.secondary.includes(dd.headline), `the unconditional ${dd.headline} is not beside the headline: ${rwa.secondary}`);
    assert.ok(parseInt(rwa.headline, 10) < parseInt(dd.headline, 10), 'conditioning on survival should lower the figure');
    assert.ok(rwa.charts.some((c) => c.type === 'split'), 'the gap should be drawn');
  });

  test('a permalink reproduces the same percentiles, and the seed is what moves them', () => {
    const c = byId('monte-carlo-saving');
    const a = run(c);
    const b = run(c);
    assert.deepStrictEqual(a.table, b.table);
    assert.equal(a.headline, b.headline);
    const other = run(c, valsOf(c, { seed: 7 }));
    assert.notDeepStrictEqual(other.table, a.table, 'a different seed should give different percentiles');
  });
});

// ── Perturbations: refusal or answer, never a binding bug ───────────────────

const PERTURBATIONS = [
  {
    name: 'zeros',
    input: (i) => ({ money: 0, num: 0, pct: 0, text: '0, 0', bool: false }[i.kind]),
    globals: { ret: 0, ret2: 0, inf: 0, fee: 0, vol: 0, esc: 0, iesc: 0, draw: 0 },
  },
  {
    name: 'extremes',
    input: (i) => {
      if (i.key === 'paths') return 1000;
      if (i.key === 'seed') return 4294967295;
      if (i.kind === 'money') return 1e9;
      if (i.kind === 'num') return i.max != null ? i.max : 1e6;
      if (i.kind === 'pct') return i.max != null ? i.max : 0.5;
      if (i.kind === 'text') return '80, -60, 90, -50, 70';
      return undefined;
    },
    globals: { ret: 0.4, ret2: 0.4, inf: 0.3, fee: 0.08, vol: 0.6, iesc: 0.3, draw: 0.25, rage: 100, page: 120 },
  },
  {
    name: 'one-year terms',
    input: (i) => (i.key === 'years' ? 1 : i.kind === 'text' ? '10, -10' : undefined),
    globals: { rage: 64, page: 65 },
  },
  {
    name: 'zero rates',
    input: () => undefined,
    globals: { ret: 0, ret2: 0, inf: 0, fee: 0, iesc: 0 },
  },
  {
    name: 'negative real returns',
    input: (i) => (i.kind === 'text' ? '-5, -2, 3, -8' : undefined),
    globals: { ret: 0.02, ret2: 0.02, inf: 0.08, iesc: 0.08 },
  },
  {
    name: 'no volatility at all',
    input: (i) => (i.key === 'infVol' ? 0 : undefined),
    globals: { vol: 0 },
  },
  {
    name: 'garbage',
    input: (i) => ({ money: Number.NaN, num: 2.5, pct: -2, text: 'abc, def', enum: 'nonsense', bool: true }[i.kind]),
    globals: { draw: -0.1, inf: -1.5, fee: 1.2 },
  },
  {
    name: 'too few paths, bad seed',
    input: (i) => (i.key === 'paths' ? 10 : i.key === 'seed' ? -1 : undefined),
    globals: {},
  },
  {
    name: 'ages the mortality basis cannot speak to',
    input: () => undefined,
    globals: { rage: 10, page: 40 },
  },
  {
    name: 'plan ends before it starts',
    input: (i) => (i.kind === 'money' ? -1000 : undefined),
    globals: { rage: 70, page: 60, vol: -0.05 },
  },
];

describe('perturbed inputs give a refusal or an answer, never a TypeError', () => {
  for (const c of CALCULATORS) {
    for (const p of PERTURBATIONS) {
      for (const ctx of [REAL, NOM]) {
        test(`${c.id} — ${p.name} (${ctx.view})`, () => {
          const over = {};
          for (const i of c.inputs) {
            const v = p.input(i);
            if (v !== undefined) over[i.key] = v;
          }
          let r;
          try {
            r = run(c, valsOf(c, over), globalsOf(c, p.globals), ctx);
          } catch (err) {
            assert.ok(!(err instanceof TypeError) && !(err instanceof ReferenceError),
              `${c.id} / ${p.name}: binding bug — ${err && err.stack}`);
            assert.ok(typeof (err.reason || err.message) === 'string' && (err.reason || err.message).length > 10,
              `${c.id} / ${p.name}: a refusal must carry a reason`);
            return;
          }
          assert.ok(r && typeof r === 'object', `${c.id} / ${p.name}: returned ${r}`);
          if (r.refusal) {
            assert.equal(typeof r.refusal.reason, 'string');
            assert.ok(r.refusal.reason.length > 10, `${c.id} / ${p.name}: terse refusal "${r.refusal.reason}"`);
            assert.equal(typeof r.refusal.title, 'string');
            return;
          }
          assertResult(r, `${c.id} / ${p.name}`);
          assertPlain(r, `${c.id} / ${p.name}`);
        });
      }
    }
  }
});

// ── Independent re-derivations ──────────────────────────────────────────────
//
// Closed forms and explicit loops written here, from the stated conventions,
// without calling any lib function. Where a model is random the check is made
// at zero volatility, where every simulated path must equal the arithmetic.

const net = (ret, fee) => (1 + ret) * (1 - fee) - 1;

/**
 * A monthly savings plan, contributions held flat within a year and escalated
 * at the year boundary, summed year by year in closed form:
 *   year y pays C_y = C (1+e)^y twelve times; within the year that is an
 *   annuity of 12 payments at monthly factor g, then it grows g^(12(n-y-1)).
 */
function savingClosedForm({ lump, monthly, years, timing, escalation, annualReturn, inflation }) {
  const g = Math.pow(1 + annualReturn, 1 / 12);
  const yearAnnuity = g === 1 ? 12 : (Math.pow(g, 12) - 1) / (g - 1);
  const inYear = timing === 'advance' ? yearAnnuity * g : yearAnnuity;
  let fv = lump * Math.pow(g, 12 * years);
  for (let y = 0; y < years; y++) {
    const cy = monthly * Math.pow(1 + escalation, y);
    fv += cy * inYear * Math.pow(g, 12 * (years - y - 1));
  }
  const cpi = Math.pow(1 + inflation, years);
  return { nominal: fv, real: fv / cpi };
}

const MAKEHAM = { A: 0.00022, B: 0.0000027, c: 1.124 }; // the documented illustrative law
const survive = (x, t) => Math.exp(-MAKEHAM.A * t - (MAKEHAM.B / Math.log(MAKEHAM.c)) * Math.pow(MAKEHAM.c, x) * (Math.pow(MAKEHAM.c, t) - 1));

/** Draw at the start of each month, grow after; stop at the first month the pot cannot pay. */
function depletionTime({ pot, draw, years, annualReturn, escalation }) {
  const g = Math.pow(1 + annualReturn, 1 / 12);
  let bal = pot;
  let d = (pot * draw) / 12;
  for (let y = 0; y < years; y++) {
    for (let m = 0; m < 12; m++) {
      bal -= d;
      if (bal <= 0) return y + (m + 1) / 12;
      bal *= g;
    }
    d *= 1 + escalation;
  }
  return null;
}

describe('headlines agree with an independent derivation', () => {
  test('monte-carlo-saving at zero volatility equals the closed-form plan, real and nominal', () => {
    const c = byId('monte-carlo-saving');
    const g = globalsOf(c, { vol: 0 });
    const vals = valsOf(c, { infVol: 0 });
    const expected = savingClosedForm({
      lump: vals.lump, monthly: vals.monthly, years: vals.years, timing: vals.timing,
      escalation: g.inf, annualReturn: net(g.ret, g.fee), inflation: g.inf,
    });
    const real = run(c, vals, g, REAL);
    assertResult(real, 'saving vol 0');
    assert.ok(Math.abs(rands(real.headline) - expected.real) <= 1,
      `headline ${real.headline} vs closed form R${expected.real.toFixed(2)}`);
    const nom = run(c, vals, g, NOM);
    assert.ok(Math.abs(rands(nom.headline) - expected.nominal) <= 1,
      `nominal headline ${nom.headline} vs closed form R${expected.nominal.toFixed(2)}`);
    // And the flat-contribution fork, at the other timing.
    const flatVals = valsOf(c, { infVol: 0, escalate: 'flat', timing: 'advance' });
    const flat = savingClosedForm({
      lump: flatVals.lump, monthly: flatVals.monthly, years: flatVals.years, timing: 'advance',
      escalation: 0, annualReturn: net(g.ret, g.fee), inflation: g.inf,
    });
    const flatR = run(c, flatVals, g, REAL);
    assert.ok(Math.abs(rands(flatR.headline) - flat.real) <= 1, `flat/advance ${flatR.headline} vs R${flat.real.toFixed(2)}`);
  });

  test('scenario-band endpoints equal term-by-term summation of each case', () => {
    const c = byId('scenario-band');
    const g = globalsOf(c);
    const vals = valsOf(c);
    const caseAt = (dr, di) => savingClosedForm({
      lump: vals.lump, monthly: vals.monthly, years: vals.years, timing: vals.timing,
      escalation: g.inf + di, annualReturn: net(g.ret, g.fee) + dr, inflation: g.inf + di,
    });
    const pess = caseAt(vals.pessRet, vals.pessInf);
    const opt = caseAt(vals.optRet, vals.optInf);
    const r = run(c, vals, g, REAL);
    assertResult(r, 'scenario-band');
    const [lo, hi] = r.headline.split('–').map(rands);
    assert.ok(Math.abs(lo - pess.real) <= 1, `pessimistic ${lo} vs R${pess.real.toFixed(2)}`);
    assert.ok(Math.abs(hi - opt.real) <= 1, `optimistic ${hi} vs R${opt.real.toFixed(2)}`);
    const nom = run(c, vals, g, NOM);
    const [nlo, nhi] = nom.headline.split('–').map(rands);
    assert.ok(Math.abs(nlo - pess.nominal) <= 1 && Math.abs(nhi - opt.nominal) <= 1, `nominal band ${nom.headline}`);
  });

  test('sequence-risk worst-first equals an explicit year-by-year loop', () => {
    const c = byId('sequence-risk');
    const g = globalsOf(c);
    const vals = valsOf(c);
    const rs = vals.returns.split(',').map((s) => Number(s) / 100);
    const endAt = (order) => {
      let bal = vals.pot;
      let flow = vals.withdrawal;
      for (const r of order) {
        bal = (bal - flow) * (1 + r);
        flow *= 1 + g.iesc;
      }
      return bal;
    };
    const worst = endAt([...rs].sort((a, b) => a - b));
    const best = endAt([...rs].sort((a, b) => b - a));
    assert.ok(worst > 0, 'the default is meant to survive the worst order');
    const r = run(c, vals, g, REAL);
    assertResult(r, 'sequence');
    const expectedReal = worst / Math.pow(1 + g.inf, rs.length);
    assert.ok(Math.abs(rands(r.headline) - expectedReal) <= 1, `worst-first ${r.headline} vs R${expectedReal.toFixed(2)}`);
    assert.ok(r.secondary.includes(`${formatNumber(best / worst, { decimals: 1 })}×`), `best/worst multiple missing from: ${r.secondary}`);
    const nom = run(c, vals, g, NOM);
    assert.ok(Math.abs(rands(nom.headline) - worst) <= 1, `nominal worst-first ${nom.headline} vs R${worst.toFixed(2)}`);
  });

  test('ruin-while-alive at zero volatility is the Makeham survival probability at the depletion date', () => {
    const c = byId('ruin-while-alive');
    const g = globalsOf(c, { vol: 0, draw: 0.06 });
    const vals = valsOf(c, { infVol: 0 });
    const T = depletionTime({ pot: vals.pot, draw: g.draw, years: g.page - g.rage, annualReturn: net(g.ret2, g.fee), escalation: g.inf });
    assert.ok(T !== null && T < g.page - g.rage, 'this case is meant to deplete inside the horizon');
    const S = survive(g.rage, T);
    const r = run(c, vals, g, REAL);
    assertResult(r, 'rwa vol 0');
    assert.equal(r.headline, `${Math.round(S * 100)}%`, `S(${T.toFixed(4)}) = ${S}`);
    assert.match(r.secondary, /certain/, 'with no volatility the unconditional ruin is certain');
  });

  test('monte-carlo-drawdown at zero volatility reports the depletion date, not a probability', () => {
    const c = byId('monte-carlo-drawdown');
    const g = globalsOf(c, { vol: 0, draw: 0.06 });
    const vals = valsOf(c, { infVol: 0 });
    const T = depletionTime({ pot: vals.pot, draw: g.draw, years: g.page - g.rage, annualReturn: net(g.ret2, g.fee), escalation: g.inf });
    const r = run(c, vals, g, REAL);
    assertResult(r, 'drawdown vol 0');
    assert.equal(r.headline, `Runs out after ${yearsText(T)}`);
    assert.match(r.unit, /not a probability/);
  });
});

// ── An independent Monte Carlo, for the checks at NON-zero volatility ──────
//
// Written from the method as documented — mulberry32, Marsaglia polar normals,
// lognormal monthly steps with the simple-to-log volatility conversion taken at
// the GROSS mean and the half-variance drift at the NET mean, fees netted
// annually, one normal inflation draw a year held at the stated floor, ruin
// absorbing at the start-of-month draw — without calling risk.js.

function mulberry(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function polarNormals(rng) {
  let spare = null;
  return () => {
    if (spare !== null) {
      const s = spare;
      spare = null;
      return s;
    }
    let u;
    let v;
    let q;
    do {
      u = rng() * 2 - 1;
      v = rng() * 2 - 1;
      q = u * u + v * v;
    } while (q >= 1 || q === 0);
    const f = Math.sqrt((-2 * Math.log(q)) / q);
    spare = v * f;
    return u * f;
  };
}

function monthlyLogStep(ret, fee, vol) {
  const logSd = Math.sqrt(Math.log(1 + (vol / (1 + ret)) ** 2));
  const drift = Math.log(1 + net(ret, fee)) - (logSd * logSd) / 2;
  return { mu: drift / 12, sd: logSd / Math.sqrt(12) };
}

const quantile = (sorted, f) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];

/** The order-statistic standard error of a quantile, as the method states it. */
function quantileSe(sorted, f) {
  const n = sorted.length;
  const spread = Math.sqrt(f * (1 - f) * n);
  const lo = Math.max(0, Math.min(n - 1, Math.floor(f * n - spread)));
  const hi = Math.max(0, Math.min(n - 1, Math.ceil(f * n + spread)));
  return (sorted[hi] - sorted[lo]) / 2;
}

/** A simulated amount rounded to the power of ten at or below its standard error. */
const roundedToSe = (v, se) => {
  const step = 10 ** Math.floor(Math.log10(se));
  return Math.round(v / step) * step;
};

function simulateSavingHere(v, g) {
  const s = monthlyLogStep(g.ret, g.fee, g.vol);
  const z = polarNormals(mulberry(v.seed));
  const real = new Float64Array(v.paths);
  const nominal = new Float64Array(v.paths);
  let clamped = 0;
  for (let p = 0; p < v.paths; p++) {
    let bal = v.lump;
    let cpi = 1;
    let c = v.monthly;
    for (let y = 0; y < v.years; y++) {
      let infl = g.inf + v.infVol * z();
      if (infl < v.infFloor) {
        infl = v.infFloor;
        clamped += 1;
      }
      for (let m = 0; m < 12; m++) {
        const gross = Math.exp(s.mu + s.sd * z());
        bal = v.timing === 'advance' ? (bal + c) * gross : bal * gross + c;
      }
      cpi *= 1 + infl;
      if (v.escalate === 'cpi') c *= 1 + infl;
    }
    nominal[p] = bal;
    real[p] = bal / cpi;
  }
  real.sort();
  nominal.sort();
  return { real, nominal, clamped };
}

function simulateRuinTimesHere(v, g) {
  const s = monthlyLogStep(g.ret2, g.fee, g.vol);
  const z = polarNormals(mulberry(v.seed));
  const ruinTimes = [];
  for (let p = 0; p < v.paths; p++) {
    let bal = v.pot;
    let draw = (v.pot * g.draw) / 12;
    let ruined = null;
    for (let y = 0; y < g.page - g.rage && ruined === null; y++) {
      let infl = g.inf + v.infVol * z();
      if (infl < v.infFloor) infl = v.infFloor;
      for (let m = 0; m < 12; m++) {
        bal -= draw;
        if (bal <= 0) {
          ruined = y + (m + 1) / 12;
          break;
        }
        bal *= Math.exp(s.mu + s.sd * z());
      }
      if (v.escalate === 'cpi') draw *= 1 + infl;
    }
    if (ruined !== null) ruinTimes.push(ruined);
  }
  return ruinTimes;
}

/** A probability on the finest grid (1% or 5%) whose step is at least two standard errors. */
function onGrid(value, se) {
  const grid = 0.01 >= 2 * se ? 0.01 : 0.05;
  return `${Math.round(Math.round(value / grid) * grid * 100)}%`;
}

function ordinalHere(k) {
  const t = k % 100;
  return `${k}${t >= 11 && t <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[k % 10] || 'th')}`;
}

describe('simulated figures agree with an independent generator at non-zero volatility', () => {
  test('monte-carlo-saving: every percentile, real and nominal, at the same seed', () => {
    const c = byId('monte-carlo-saving');
    const fractions = [0.05, 0.25, 0.5, 0.75, 0.95];
    for (const over of [{}, { escalate: 'flat', timing: 'advance', years: 30, lump: 0, monthly: 20000 }]) {
      const vals = valsOf(c, over);
      const g = globalsOf(c);
      const mine = simulateSavingHere(vals, g);
      const r = run(c, vals, g, REAL);
      assertResult(r, `saving ${JSON.stringify(over)}`);
      r.table.rows.forEach((row, i) => {
        const wantReal = quantile(mine.real, fractions[i]);
        const wantNom = quantile(mine.nominal, fractions[i]);
        assert.ok(Math.abs(rands(row[1]) - wantReal) <= 0.5, `${row[0]}: ${row[1]} vs R${wantReal.toFixed(2)} in today's money`);
        assert.ok(Math.abs(rands(row[2]) - wantNom) <= 0.5, `${row[0]}: ${row[2]} vs R${wantNom.toFixed(2)} nominal`);
      });
      const want = roundedToSe(quantile(mine.real, 0.5), quantileSe(mine.real, 0.5));
      assert.equal(rands(r.headline), want, `headline ${r.headline}`);
      const nom = run(c, vals, g, NOM);
      const wantN = roundedToSe(quantile(mine.nominal, 0.5), quantileSe(mine.nominal, 0.5));
      assert.equal(rands(nom.headline), wantN, `nominal headline ${nom.headline}`);
    }
  });

  test('monte-carlo-saving: the inflation floor binds, and the clamp count is reported', () => {
    const c = byId('monte-carlo-saving');
    const vals = valsOf(c, { infVol: 0.08, infFloor: -0.01 });
    const g = globalsOf(c);
    const mine = simulateSavingHere(vals, g);
    assert.ok(mine.clamped > 100, `this case is meant to clamp, got ${mine.clamped}`);
    const r = run(c, vals, g, REAL);
    assertResult(r, 'floor');
    const want = quantile(mine.real, 0.5);
    assert.ok(Math.abs(rands(r.table.rows[2][1]) - want) <= 0.5, `median ${r.table.rows[2][1]} vs R${want.toFixed(2)}`);
    assert.ok(r.notes.some((n) => n.text.includes(`${formatNumber(mine.clamped)} inflation draws`)), 'clamp count not reported');
  });

  test('monte-carlo-drawdown: the ruin frequency, on the grid its sampling error supports', () => {
    const c = byId('monte-carlo-drawdown');
    for (const [vo, go] of [
      [{}, {}],
      [{ pot: 3000000, escalate: 'flat' }, { rage: 60, page: 90, draw: 0.06, ret2: 0.09, vol: 0.16 }],
    ]) {
      const vals = valsOf(c, vo);
      const g = globalsOf(c, go);
      const ruins = simulateRuinTimesHere(vals, g);
      const p = ruins.length / vals.paths;
      assert.ok(p > 0.05 && p < 0.95, `meant to be an interior probability, got ${p}`);
      const r = run(c, vals, g, REAL);
      assertResult(r, 'drawdown');
      assert.equal(r.headline, onGrid(p, Math.sqrt((p * (1 - p)) / vals.paths)), `${ruins.length} of ${vals.paths} ran out`);
    }
  });

  test('ruin-while-alive: each simulated ruin weighted by the Makeham chance of being alive then', () => {
    const c = byId('ruin-while-alive');
    for (const [vo, go] of [
      [{}, {}],
      [{ pot: 3000000, escalate: 'flat' }, { rage: 60, page: 90, draw: 0.06, ret2: 0.09, vol: 0.16 }],
    ]) {
      const vals = valsOf(c, vo);
      const g = globalsOf(c, go);
      const weights = simulateRuinTimesHere(vals, g).map((t) => survive(g.rage, Math.round(t * 12) / 12));
      let sum = 0;
      let sumSq = 0;
      for (const w of weights) {
        sum += w;
        sumSq += w * w;
      }
      const value = sum / vals.paths;
      const se = Math.sqrt(Math.max(0, sumSq / vals.paths - value * value) / vals.paths);
      const r = run(c, vals, g, REAL);
      assertResult(r, 'rwa');
      assert.equal(r.headline, onGrid(value, se), `weighted value ${value}`);
    }
  });

  test('scenario-band: each case sits where an independent simulation of the same plan puts it', () => {
    const c = byId('scenario-band');
    const vals = valsOf(c);
    const g = globalsOf(c);
    const mine = simulateSavingHere(vals, g);
    const shareBelow = (x) => {
      let k = 0;
      for (const y of mine.real) if (y < x) k += 1;
      return (k / mine.real.length) * 100;
    };
    const where = (p) => (p < 0.5 ? 'below the 1st percentile' : p >= 99.5 ? 'above the 99th percentile' : `at the ${ordinalHere(Math.round(p))} percentile`);
    const caseAt = (dr, di) => savingClosedForm({
      lump: vals.lump, monthly: vals.monthly, years: vals.years, timing: vals.timing,
      escalation: g.inf + di, annualReturn: net(g.ret, g.fee) + dr, inflation: g.inf + di,
    }).real;
    const expected = [caseAt(vals.pessRet, vals.pessInf), caseAt(0, 0), caseAt(vals.optRet, vals.optInf)].map((x) => where(shareBelow(x)));
    const r = run(c, vals, g, REAL);
    assertResult(r, 'band');
    assert.deepStrictEqual(r.table.rows.map((row) => row[5]), expected);
  });
});

// ── Regressions from the adversarial review ─────────────────────────────────

describe('review regressions', () => {
  test('ruin-while-alive states the unconditional figure in a sentence that reads, at both ends of the scale', () => {
    const c = byId('ruin-while-alive');
    for (const draw of [0.001, 0.04, 0.15]) {
      const r = run(c, null, globalsOf(c, { draw }));
      assertResult(r, `draw ${draw}`);
      assert.ok(!/Beside (above|below)/.test(r.secondary), `ungrammatical: ${r.secondary}`);
      assert.match(r.secondary, /^If you are simply assumed to live to 95, the chance of running out is (\d+%|above \d|below \d)/, r.secondary);
    }
  });

  test('a depletion date carries its own sensitivity strip', () => {
    const c = byId('monte-carlo-drawdown');
    const g = globalsOf(c, { vol: 0, draw: 0.06 });
    const vals = valsOf(c, { infVol: 0 });
    const at = (ret2) => depletionTime({ pot: vals.pot, draw: g.draw, years: g.page - g.rage, annualReturn: net(ret2, g.fee), escalation: g.inf });
    const T = at(g.ret2);
    const r = run(c, vals, g);
    assertResult(r, 'depletion');
    assert.ok(r.sensitivity && r.sensitivity.cells.length === 5, 'a depletion date that depends on the return has no sensitivity strip');
    assert.equal(r.sensitivity.cells[0].v, `Runs out at ${Math.floor(g.rage + T)}`);
    const up = r.sensitivity.cells.find((x) => x.set && x.set.key === 'ret2' && x.set.value > g.ret2);
    const Tup = at(g.ret2 + 0.01);
    assert.equal(up.v, Tup === null ? `Lasts to ${g.page}` : `Runs out at ${Math.floor(g.rage + Tup)}`);
    if (Tup !== null) assert.match(up.delta, /^▲ /, 'a higher return should run out later');
    const never = run(c, vals, globalsOf(c, { vol: 0, draw: 0.01 }));
    assert.equal(never.headline, 'Never runs out');
    assert.equal(never.sensitivity.cells[0].v, 'Lasts to 95');
  });

  test('a flat income at zero volatility is a date on every path, not "above 99.85%"', () => {
    const c = byId('monte-carlo-drawdown');
    const g = globalsOf(c, { vol: 0, draw: 0.09 });
    const vals = valsOf(c, { escalate: 'flat' });
    assert.ok(vals.infVol > 0, 'inflation volatility stays at its default: inflation still varies');
    const T = depletionTime({ pot: vals.pot, draw: g.draw, years: g.page - g.rage, annualReturn: net(g.ret2, g.fee), escalation: 0 });
    assert.ok(T !== null && T < g.page - g.rage, 'this case is meant to deplete');
    const r = run(c, vals, g);
    assertResult(r, 'flat, no vol');
    assert.equal(r.headline, `Runs out after ${yearsText(T)}`);
    assert.ok(!r.notes.some((n) => /above 99/.test(n.text)), 'a certainty reported as a bound');
    const rc = byId('ruin-while-alive');
    const w = run(rc, valsOf(rc, { escalate: 'flat' }), globalsOf(rc, { vol: 0, draw: 0.09 }));
    assertResult(w, 'rwa flat, no vol');
    assert.equal(w.headline, `${Math.round(survive(g.rage, T) * 100)}%`);
    assert.match(w.secondary, /certain/);
  });

  test("the drawdown's first income says what money it is in, and the income is not called fixed when it rises", () => {
    const r = run(byId('monte-carlo-drawdown'));
    assert.match(r.secondary, /First month's income R[^.]* in today's money\./, r.secondary);
    assert.ok(!r.notes.some((n) => /fixed rand income/.test(n.text)), 'a CPI-linked income is described as fixed');
    assert.ok(r.notes.some((n) => /set rand income, raised each year with inflation/.test(n.text)));
  });

  test('the path ceiling is what a keystroke can afford', (t) => {
    for (const calc of CALCULATORS.filter((x) => x.inputs.some((i) => i.key === 'paths'))) {
      const max = calc.inputs.find((i) => i.key === 'paths').max;
      assert.ok(max <= 20000, `${calc.id}: paths up to ${max} (100 000 measured 5-6 s a keystroke)`);
      const over = run(calc, valsOf(calc, { paths: max + 1 }));
      assert.ok(over.refusal && /or fewer/.test(over.refusal.reason), `${calc.id}: ${max + 1} paths should refuse`);
    }
    const c = byId('monte-carlo-drawdown');
    const t0 = performance.now();
    assertResult(run(c, valsOf(c, { paths: 20000 })), 'at the ceiling');
    const ms = performance.now() - t0;
    t.diagnostic(`monte-carlo-drawdown at 20 000 paths: ${ms.toFixed(0)} ms`);
    assert.ok(ms < 4000, `${ms.toFixed(0)} ms at the ceiling`);
  });

  test('a simulated median is printed to the precision its sampling error supports', () => {
    const c = byId('monte-carlo-saving');
    const stepOf = (res) => {
      const n = res.notes.find((x) => /rounded to the nearest/.test(x.text));
      assert.ok(n, 'no note says the amounts are rounded');
      return rands(n.text.slice(n.text.indexOf('nearest'), n.text.indexOf(':')));
    };
    const r = run(c);
    const exact = rands(r.table.rows[2][1]);
    const head = rands(r.headline);
    assert.equal(stepOf(r), 10000, 'at 2 000 paths the median error is about R18 000');
    assert.equal(head % 10000, 0, `headline ${r.headline} claims digits below its sampling error`);
    assert.ok(Math.abs(head - exact) <= 5000, `headline ${r.headline} vs exact ${exact}`);
    assert.notEqual(exact % 10000, 0, 'the table keeps every rand');
    const fine = run(c, valsOf(c, { paths: 20000 }));
    assert.ok(stepOf(fine) < stepOf(r), 'more paths should earn a finer rounding');
    assert.equal(rands(fine.headline) % stepOf(fine), 0);
  });

  test('scenario-band says so when the pessimistic case ends above the optimistic one', () => {
    const c = byId('scenario-band');
    const flag = (res) => res.notes.some((n) => /pessimistic case ends above/.test(n.text));
    assert.ok(flag(run(c, valsOf(c, { pessRet: 0.05, optRet: -0.05 }))));
    assert.ok(!flag(run(c)));
  });

  test('scenario-band places each case in a sentence that reads', () => {
    const c = byId('scenario-band');
    const r = run(c, valsOf(c, { pessRet: -0.05, pessInf: 0.03, escalate: 'flat', timing: 'advance' }), globalsOf(c, { ret: 0.1, fee: 0.01, inf: 0.05 }));
    assertResult(r, 'band placement');
    const text = [r.secondary, ...r.notes.map((n) => n.text)].join(' ');
    assert.ok(!/sits at (below|above)|, at at /.test(text), 'ungrammatical placement');
    assert.match(text, /pessimistic case sits below the 1st percentile/);
    assert.match(r.secondary, /sits at the \d+(st|nd|rd|th) percentile of simulated futures/);
  });

  test('sequence-risk labels the ordering, not the outcome, so a saver is not told the better result is the worst', () => {
    const c = byId('sequence-risk');
    const r = run(c, valsOf(c, { withdrawal: -100000 }));
    assertResult(r, 'saver');
    assert.ok(!/worst order/.test(r.label), r.label);
    assert.match(r.label, /with the worst years first$/);
  });
});

// ── Speed ───────────────────────────────────────────────────────────────────

describe('compute() is fast enough to run per keystroke', () => {
  for (const c of CALCULATORS) {
    test(`${c.id} under 250 ms at defaults`, (t) => {
      const t0 = performance.now();
      run(c);
      const cold = performance.now() - t0;
      const times = [];
      for (let k = 0; k < 3; k++) {
        const s = performance.now();
        run(c);
        times.push(performance.now() - s);
      }
      times.sort((a, b) => a - b);
      const median = times[1];
      t.diagnostic(`${c.id}: cold ${cold.toFixed(1)} ms, warm median ${median.toFixed(1)} ms`);
      assert.ok(median < 250, `${c.id} took ${median.toFixed(1)} ms warm`);
      assert.ok(cold < 500, `${c.id} took ${cold.toFixed(1)} ms cold`);
    });
  }
});

// ── Source hygiene ──────────────────────────────────────────────────────────

describe('the module stays inside its contract', () => {
  test('imports only from the lib and common.js — never store, dom, card or calcpage', () => {
    const importLines = SOURCE.split('\n').filter((l) => /^import\b/.test(l));
    assert.ok(importLines.length > 0);
    for (const l of importLines) {
      assert.match(l, /^import (\{[^}]+\}|\* as \w+) from '(\.\.\/\.\.\/lib\/[a-z]+\.js|\.\/common\.js)';$/, `import outside the contract: ${l}`);
    }
    assert.ok(!/(store|dom|card|calcpage)\.js/.test(SOURCE), 'references a UI module');
  });

  test('no browser globals, no dynamic loading', () => {
    assert.ok(!/\bdocument\b/.test(SOURCE), 'mentions document');
    assert.ok(!/\bwindow\b/.test(SOURCE), 'mentions window');
    assert.ok(!SOURCE.includes('import('), 'contains the dynamic-load token');
    assert.ok(!/Math\.random|Date\.now|new Date/.test(SOURCE), 'ambient randomness or clock');
  });

  test('no hardcoded statutory figures', () => {
    for (const lit of ['550000', '550 000', '0.275', '430000', '0.025', '0.175', '360000', '36000']) {
      assert.ok(!SOURCE.includes(lit), `hardcodes ${lit}`);
    }
  });

  test('passes the inliner dialect', () => {
    const out = transformModule('src/ui/calcs/uncertainty.js', SOURCE);
    assert.ok(out.exportNames.includes('CALCULATORS'));
    assert.deepStrictEqual(out.exportNames, ['CALCULATORS'], 'export only the array');
  });
});
