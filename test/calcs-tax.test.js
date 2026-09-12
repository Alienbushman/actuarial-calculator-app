// The g-tax calculators, exercised headless.
//
// Four kinds of test, in the order a binding bug would be caught:
//   1. SHAPE — every descriptor is complete and every input is renderable.
//   2. DEFAULTS — every compute() answers on its own defaults, in both views.
//   3. PERTURBATION — zeros, extremes, negatives, missing values and edge ages
//      never throw; they answer or refuse with a reason.
//   4. INDEPENDENT RE-DERIVATION — the headline is re-computed here term by
//      term from the bracket ROWS (ignoring the stated base amounts entirely),
//      not through satax.js, and the two must agree to the cent. Plus a few
//      figures worked by hand from the published 2026/27 tables, so a change
//      to the data itself is caught too.
// And: user edits to the assumption set reach the answer through ctx.set, and
// the source contains none of the statutory figures it is forbidden to hold.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { CALCULATORS } from '../src/ui/calcs/tax.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides } from '../src/lib/assumptions.js';
import { R, Rc } from '../src/ui/calcs/common.js';
import { transformModule } from '../scripts/build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = readFileSync(join(HERE, '..', 'src', 'ui', 'calcs', 'tax.js'), 'utf8').replace(/\r\n/g, '\n');

const SET = withOverrides({});
const TABLE = SET.tables[SET.taxYear];
const V = SET.values;

const EXPECTED_IDS = [
  'income-tax', 'tax-on-extra', 's11f', 'retirement-lump-sum-tax',
  'withdrawal-lump-sum-tax', 'two-pot', 'de-minimis', 'cgt-on-sale',
];
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);
const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));
const NOTE_TONES = new Set(['info', 'warn', 'danger']);
const VERDICT_TONES = new Set(['ok', 'warn', 'danger']);

const byId = (id) => {
  const c = CALCULATORS.find((x) => x.id === id);
  assert.ok(c, `no calculator ${id}`);
  return c;
};

function defaultsOf(c) {
  return Object.fromEntries(c.inputs.map((i) => [i.key, i.dflt]));
}

/** ONLY the declared globals — an undeclared read comes back undefined. */
function globalsFor(c, over = {}) {
  const all = defaultGlobals();
  const out = Object.create(null);
  for (const k of c.uses) out[k] = k in over ? over[k] : all[k];
  return out;
}

function run(id, vals = {}, opts = {}) {
  const c = byId(id);
  return c.compute({ ...defaultsOf(c), ...vals }, globalsFor(c, opts.globals || {}),
    { view: opts.view || 'real', set: opts.set || SET });
}

function assertAnswer(r, where) {
  assert.ok(r && typeof r === 'object', `${where}: no result`);
  assert.equal(r.refusal, undefined, `${where}: refused — ${r.refusal && r.refusal.reason}`);
  assert.equal(typeof r.headline, 'string', `${where}: headline is not a string`);
  assert.ok(r.headline.trim().length > 0, `${where}: empty headline`);
  assert.equal(typeof r.unit, 'string', `${where}: unit is not a string`);
  assert.ok(r.unit.trim().length > 0, `${where}: empty unit`);
  assert.equal(typeof r.sentence, 'string', `${where}: no sentence`);
  assert.ok(r.sentence.length > 20, `${where}: sentence too short`);
  assert.equal(typeof r.method, 'string', `${where}: no method`);
  assert.ok(Array.isArray(r.basis) && r.basis.length > 0, `${where}: no basis`);
  // The tax year is stamped on every answer, both in the unit and the basis.
  assert.ok(r.unit.includes(SET.taxYear), `${where}: unit "${r.unit}" does not carry the tax year`);
  assert.deepEqual(r.basis[0], { k: 'tax year', v: SET.taxYear }, `${where}: basis does not lead with the tax year`);
  assertRenderable(r, where);
}

/** Everything card.js will touch has the shape it expects. */
function assertRenderable(r, where) {
  const text = JSON.stringify(r);
  assert.ok(!/NaN|undefined|Infinity|\[object /.test(text), `${where}: a binding leaked into the text: ${text.slice(0, 400)}`);
  for (const n of r.notes || []) {
    assert.ok(NOTE_TONES.has(n.tone), `${where}: note tone ${n.tone}`);
    assert.equal(typeof n.text, 'string');
    // The lib's raw "99000.00" amounts are re-rendered as rands.
    assert.ok(!/\d{4,}\.\d{2}/.test(n.text), `${where}: unformatted amount in note: ${n.text}`);
  }
  if (r.verdict) {
    assert.ok(VERDICT_TONES.has(r.verdict.tone), `${where}: verdict tone`);
    assert.equal(typeof r.verdict.text, 'string');
  }
  for (const ch of r.charts || []) {
    assert.equal(ch.type, 'split', `${where}: only split charts are used here`);
    assert.ok(ch.segments.length >= 2);
    for (const s of ch.segments) {
      assert.ok(Number.isFinite(s.value) && s.value >= 0, `${where}: segment ${s.label} = ${s.value}`);
    }
  }
  if (r.table) {
    for (const row of r.table.rows) assert.equal(row.length, r.table.columns.length, `${where}: ragged table row`);
    assert.ok(r.table.finalRow >= 0 && r.table.finalRow < r.table.rows.length);
  }
  for (const a of r.assumptions || []) {
    assert.equal(typeof a.label, 'string');
    assert.equal(typeof a.value, 'string');
    assert.ok(['law', 'statistic', 'assumption'].includes(a.tier));
  }
}

function assertAcceptable(r, where) {
  if (r && r.refusal) {
    assert.equal(typeof r.refusal.title, 'string', `${where}: refusal without a title`);
    assert.ok(r.refusal.reason && typeof r.refusal.reason === 'string', `${where}: refusal without a reason`);
    return;
  }
  assert.equal(typeof r.headline, 'string', `${where}: neither a refusal nor a result`);
  assert.ok(r.headline.length > 0 && typeof r.unit === 'string' && r.unit.length > 0, `${where}: result without headline/unit`);
  assertRenderable(r, where);
}

/* ── The independent arithmetic ─────────────────────────────────────────── */

// Term by term: the rate on each slice of the amount that falls in each band.
// The tables' stated `base` amounts are never read, so a base typo in the data
// or a lookup bug in the lib cannot make both sides agree by accident.
function sumTax(rows, x) {
  let t = 0;
  for (const b of rows) {
    const top = b.to === null ? Infinity : b.to;
    if (x > b.from) t += b.rate * (Math.min(x, top) - b.from);
  }
  return Math.round(t * 100) / 100;
}

function rebates(age, table = TABLE) {
  const r = table.rebates;
  return r.primary + (age >= r.secondaryFromAge ? r.secondary : 0) + (age >= r.tertiaryFromAge ? r.tertiary : 0);
}

function incomeTaxInd(x, age, table = TABLE) {
  return Math.max(0, Math.round((sumTax(table.income, x) - rebates(age, table)) * 100) / 100);
}

/* ── 1. Shape ───────────────────────────────────────────────────────────── */

test('the group ships exactly the eight ids, in order, unique and kebab-case', () => {
  assert.deepEqual(CALCULATORS.map((c) => c.id), EXPECTED_IDS);
  assert.equal(new Set(CALCULATORS.map((c) => c.id)).size, CALCULATORS.length);
  for (const c of CALCULATORS) assert.match(c.id, /^[a-z0-9]+(-[a-z0-9]+)*$/);
});

test('every descriptor is complete, and every input is renderable with a default', () => {
  for (const c of CALCULATORS) {
    for (const f of ['id', 'group', 'title', 'question']) {
      assert.equal(typeof c[f], 'string', `${c.id}.${f}`);
      assert.ok(c[f].trim().length > 0, `${c.id}.${f} empty`);
    }
    assert.equal(c.group, 'g-tax', `${c.id} group`);
    assert.equal(typeof c.compute, 'function', `${c.id} compute`);
    assert.ok(Array.isArray(c.uses), `${c.id} uses`);
    assert.ok(Array.isArray(c.inputs) && c.inputs.length > 0, `${c.id} inputs`);
    assert.ok(Array.isArray(c.synonyms) && c.synonyms.length >= 3, `${c.id} synonyms`);
    // Verb-first or question-shaped, never a bare noun.
    assert.ok(/^(What|Can|How|Is|Should|Work|Find|Check)\b/.test(c.title) || c.title.endsWith('?'), `${c.id} title "${c.title}"`);
    for (const k of c.uses) assert.ok(GLOBAL_KEYS.has(k), `${c.id} uses unknown global ${k}`);
    const keys = new Set();
    for (const i of c.inputs) {
      assert.equal(typeof i.key, 'string', `${c.id} input key`);
      assert.ok(!keys.has(i.key), `${c.id} duplicate input ${i.key}`);
      keys.add(i.key);
      assert.ok(!GLOBAL_KEYS.has(i.key), `${c.id} input ${i.key} shadows a global`);
      assert.equal(typeof i.label, 'string', `${c.id}.${i.key} label`);
      assert.ok(KINDS.has(i.kind), `${c.id}.${i.key} kind ${i.kind}`);
      assert.ok(i.dflt !== undefined && i.dflt !== null, `${c.id}.${i.key} has no dflt`);
      if (i.kind === 'money' || i.kind === 'num' || i.kind === 'pct') {
        assert.ok(Number.isFinite(i.dflt), `${c.id}.${i.key} dflt not a number`);
        if (i.min != null) assert.ok(i.dflt >= i.min, `${c.id}.${i.key} dflt below min`);
        if (i.max != null) assert.ok(i.dflt <= i.max, `${c.id}.${i.key} dflt above max`);
      }
      if (i.kind === 'enum') {
        assert.ok(Array.isArray(i.options) && i.options.length > 0, `${c.id}.${i.key} options`);
        assert.ok(i.options.some(([v]) => v === i.dflt), `${c.id}.${i.key} dflt not an option`);
      }
      if (i.kind === 'bool') assert.equal(typeof i.dflt, 'boolean');
    }
  }
});

/* ── 2. Defaults, both views ────────────────────────────────────────────── */

test('every compute() answers on its defaults in the real view — never a refusal', () => {
  for (const c of CALCULATORS) {
    const r = c.compute(defaultsOf(c), globalsFor(c), { view: 'real', set: SET });
    assertAnswer(r, `${c.id} (defaults, real)`);
  }
});

test('every compute() answers in the nominal view, and a single tax year is the same figure in both', () => {
  for (const c of CALCULATORS) {
    const real = c.compute(defaultsOf(c), globalsFor(c), { view: 'real', set: SET });
    const nom = c.compute(defaultsOf(c), globalsFor(c), { view: 'nom', set: SET });
    assertAnswer(nom, `${c.id} (defaults, nom)`);
    assert.equal(nom.headline, real.headline, `${c.id}: nothing is projected, so the view must not move the number`);
    assert.match(nom.method, /nominal/, `${c.id}: the method must say why real and nominal coincide`);
  }
});

test('with no assumption set passed, the shipped figures are used and the answer says so', () => {
  for (const c of CALCULATORS) {
    const r = c.compute(defaultsOf(c), globalsFor(c), { view: 'real' });
    assertAnswer(r, `${c.id} (no ctx.set)`);
    assert.ok(r.notes.some((n) => n.tone === 'warn' && /shipped/.test(n.text)), `${c.id}: fallback not disclosed`);
  }
});

test('compute() at defaults is fast (< 250 ms each)', () => {
  for (const c of CALCULATORS) {
    const t0 = performance.now();
    c.compute(defaultsOf(c), globalsFor(c), { view: 'real', set: SET });
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${c.id} took ${ms.toFixed(1)} ms`);
  }
});

/* ── 3. Perturbation: answer or refuse, never throw ─────────────────────── */

// These calculators use no return, inflation or term, so "zero rates" and
// "negative real returns" have nothing to act on; their analogues here are the
// amounts and the age, which drive every rebate tier and table lookup.
function perturbations(c) {
  const map = (fn) => Object.fromEntries(c.inputs.map((i) => [i.key, fn(i)]));
  const sets = {
    zeros: map((i) => (i.kind === 'enum' ? i.dflt : 0)),
    tiny: map((i) => (i.kind === 'money' ? 0.01 : i.dflt)),
    extremes: map((i) => (i.kind === 'money' ? 5e9 : i.kind === 'num' ? 3 : i.dflt)),
    negatives: map((i) => (i.kind === 'money' || i.kind === 'num' ? -1 : i.dflt)),
    beyondBound: map((i) => (i.kind === 'money' ? 1e15 : i.dflt)),
    missing: map((i) => (i.kind === 'enum' ? i.dflt : undefined)),
    nan: map((i) => (i.kind === 'money' ? NaN : i.dflt)),
    fractionalCents: map((i) => (i.kind === 'money' ? 12345.678 : i.dflt)),
    oneRand: map((i) => (i.kind === 'money' ? 1 : i.kind === 'num' ? 1 : i.dflt)),
    unknownEnum: map((i) => (i.kind === 'enum' ? 'fortnight' : i.dflt)),
  };
  // The lump sums with a very large prior aggregate and a small benefit.
  sets.hugePrior = { ...defaultsOf(c) };
  for (const i of c.inputs) if (/^prior/.test(i.key)) sets.hugePrior[i.key] = 9e8;
  return sets;
}

const AGES = [0, 18, 64, 65, 74, 75, 100, 120, 120.5, 121, -1, NaN, undefined];

test('perturbed inputs never throw: each answers or refuses with a reason', () => {
  let cases = 0;
  for (const c of CALCULATORS) {
    for (const [name, vals] of Object.entries(perturbations(c))) {
      for (const view of ['real', 'nom']) {
        let r;
        assert.doesNotThrow(() => { r = c.compute(vals, globalsFor(c), { view, set: SET }); }, `${c.id} threw on ${name}`);
        assertAcceptable(r, `${c.id} ${name} ${view}`);
        cases++;
      }
    }
    if (c.uses.includes('age')) {
      for (const age of AGES) {
        let r;
        assert.doesNotThrow(() => { r = c.compute(defaultsOf(c), globalsFor(c, { age }), { view: 'real', set: SET }); }, `${c.id} threw at age ${age}`);
        assertAcceptable(r, `${c.id} age ${age}`);
        cases++;
      }
    }
  }
  assert.ok(cases > 150, `only ${cases} perturbed cases ran`);
});

test('negative amounts and impossible ages are refused with a reason, not answered', () => {
  const neg = run('income-tax', { income: -5 });
  assert.ok(neg.refusal, 'a negative taxable income must be refused');
  assert.match(neg.refusal.reason, /negative/i);
  const old = run('income-tax', {}, { globals: { age: 130 } });
  assert.ok(old.refusal, 'age 130 must be refused');
  const huge = run('retirement-lump-sum-tax', { lump: 1e15 });
  assert.ok(huge.refusal, 'an amount past exact-cent range must be refused');
  const vested = run('de-minimis', { interest: 100000, vested: 200000 });
  assert.ok(vested.refusal, 'vested rights larger than the fund must be refused');
});

/* ── 4. Independent re-derivation ───────────────────────────────────────── */

test('income-tax: the headline equals a term-by-term bracket sum less the age rebates', () => {
  const incomes = [0, 50000, 99000, 99001, 150000, 245100, 245101, 420000, 600000, 1000000, 1878600, 2500000];
  const ages = [18, 35, 64, 65, 74, 75, 90];
  for (const age of ages) {
    for (const income of incomes) {
      const r = run('income-tax', { income, per: 'year' }, { globals: { age } });
      assertAnswer(r, `income-tax ${income} @ ${age}`);
      assert.equal(r.headline, Rc(incomeTaxInd(income, age)), `income-tax ${income} @ ${age}`);
    }
  }
  // Monthly input is annualised by twelve.
  const m = run('income-tax', { income: 35000, per: 'month' });
  assert.equal(m.headline, Rc(incomeTaxInd(420000, 35)));
});

test('income-tax: hand-worked figures from the published 2026/27 table', () => {
  // 79 998 + 31% x (420 000 - 383 100) = 91 437, less the rebates for the age.
  assert.equal(run('income-tax', { income: 420000 }, { globals: { age: 35 } }).headline, Rc(91437 - 17820));
  assert.equal(run('income-tax', { income: 420000 }, { globals: { age: 70 } }).headline, Rc(91437 - 17820 - 9765));
  assert.equal(run('income-tax', { income: 420000 }, { globals: { age: 80 } }).headline, Rc(91437 - 17820 - 9765 - 3249));
  const r = run('income-tax', { income: 420000 }, { globals: { age: 35 } });
  assert.match(r.secondary, /17,5%/, 'average rate 73 617 / 420 000 = 17.5%');
  assert.match(r.secondary, /31%/, 'marginal rate on the next rand');
  // Below the threshold: no tax, the verdict says so, and the lib's raw
  // "99000.00" is shown as rands.
  const low = run('income-tax', { income: 80000 });
  assert.equal(low.headline, Rc(0));
  assert.equal(low.verdict.tone, 'ok');
  assert.ok(low.verdict.text.includes(R(TABLE.thresholds.under65)), low.verdict.text);
});

test('income-tax: the bracket breakdown rows add up to the tax before rebates', () => {
  const income = 1250000;
  const r = run('income-tax', { income });
  const bandRows = r.table.rows.slice(0, TABLE.income.length);
  const parse = (s) => Number(String(s).replace(/[^\d,-]/g, '').replace(',', '.'));
  const total = bandRows.reduce((t, row) => t + parse(row[3]), 0);
  assert.ok(Math.abs(total - sumTax(TABLE.income, income)) < 0.05, `bands sum to ${total}`);
});

test('tax-on-extra: two full computations, never extra x marginal rate', () => {
  // Straddles the 383 100 bracket edge. Hand-worked:
  //   T(420 000) = 79 998 + 31% x 36 900  = 91 437
  //   T(370 000) = 44 118 + 26% x 124 900 = 76 592      -> 14 845
  // "26% x 50 000" would say 13 000 — which is the bug this calculator exists to avoid.
  const r = run('tax-on-extra', { income: 370000, extra: 50000 });
  assertAnswer(r, 'tax-on-extra straddle');
  assert.equal(r.headline, Rc(14845));
  assert.notEqual(r.headline, Rc(13000));
  assert.ok(r.notes.some((n) => n.tone === 'warn' && n.text.includes(Rc(13000))), 'the shortcut figure is shown as wrong');

  const pairs = [[420000, 50000], [0, 30000], [60000, 20000], [90000, 20000], [800000, 250000], [2000000, 1], [500000, 0], [500000, -100000]];
  for (const age of [35, 66, 76]) {
    for (const [income, extra] of pairs) {
      const expected = Math.round((incomeTaxInd(income + extra, age) - incomeTaxInd(income, age)) * 100) / 100;
      const res = run('tax-on-extra', { income, extra }, { globals: { age } });
      assertAnswer(res, `tax-on-extra ${income}+${extra} @ ${age}`);
      assert.equal(res.headline, Rc(Math.abs(expected)), `tax-on-extra ${income}+${extra} @ ${age}`);
    }
  }
  // Crossing the threshold: rebates do not cancel, so the rate is far below 18%.
  const t = run('tax-on-extra', { income: 90000, extra: 20000 });
  assert.equal(t.headline, Rc(incomeTaxInd(110000, 35)));
});

test('s11f: the lowest of three limits, and relief as a two-computation difference', () => {
  const pct = V['s11f.percentageLimit'];
  const cap = V['s11f.annualCap'];
  assert.equal(V['s11f.thirdLegExcludesCapitalGain'], 1, 'this test assumes the Act\'s reading is shipped');
  const cases = [
    { remuneration: 600000, taxable: 600000, contributions: 90000, carry: 0, gain: 0 },
    { remuneration: 3000000, taxable: 3000000, contributions: 1000000, carry: 0, gain: 0 },
    { remuneration: 0, taxable: 500000, contributions: 200000, carry: 0, gain: 400000 },
    { remuneration: 400000, taxable: 380000, contributions: 60000, carry: 150000, gain: 0 },
    { remuneration: 100000, taxable: 100000, contributions: 20000, carry: 0, gain: 0 },
  ];
  for (const k of cases) {
    const allowable = Math.min(k.contributions + k.carry, cap, pct * Math.max(k.remuneration, k.taxable), k.taxable - k.gain);
    const saving = Math.round((incomeTaxInd(k.taxable, 35) - incomeTaxInd(k.taxable - allowable, 35)) * 100) / 100;
    const r = run('s11f', k);
    assertAnswer(r, `s11f ${JSON.stringify(k)}`);
    assert.equal(r.headline, Rc(saving), `s11f ${JSON.stringify(k)}`);
    assert.ok(r.secondary.includes(R(allowable)), `s11f deduction ${allowable}: ${r.secondary}`);
  }
  // The cap binds and the excess carries forward — not "wasted".
  const capped = run('s11f', cases[1]);
  assert.equal(capped.verdict.tone, 'warn');
  assert.match(capped.verdict.text, /not lost/);
  assert.ok(capped.verdict.text.includes(R(1000000 - cap)));
  // A capital gain flags the unresolved third-limit wording.
  const gain = run('s11f', cases[2]);
  assert.ok(gain.notes.some((n) => /Unresolved/.test(n.text)));
});

test('retirement-lump-sum-tax: aggregated difference on the retirement table', () => {
  const rows = TABLE.retirementLumpSum;
  const cases = [
    [1000000, 0, 0, 0], [400000, 0, 0, 0], [1000000, 0, 300000, 0],
    [2000000, 400000, 100000, 50000], [100000, 1500000, 0, 0],
  ];
  for (const [lump, pr, pw, ps] of cases) {
    const agg = pr + pw + ps;
    const expected = Math.round((sumTax(rows, agg + lump) - sumTax(rows, agg)) * 100) / 100;
    const r = run('retirement-lump-sum-tax', { lump, priorRet: pr, priorWd: pw, priorSev: ps });
    assertAnswer(r, `retirement ${lump}/${agg}`);
    assert.equal(r.headline, Rc(expected), `retirement ${lump} on top of ${agg}`);
  }
  // Hand-worked: 18% x 220 000 + 27% x 230 000 = 39 600 + 62 100.
  assert.equal(run('retirement-lump-sum-tax', { lump: 1000000 }).headline, Rc(101700));
  // Priors are aggregated, and the cost of them is spelled out.
  const withPrior = run('retirement-lump-sum-tax', { lump: 1000000, priorWd: 300000 });
  assert.ok(withPrior.notes.some((n) => /never taken a lump sum/.test(n.text)));
});

test('withdrawal-lump-sum-tax: its own, harsher table — not the retirement one', () => {
  const rows = TABLE.withdrawalLumpSum;
  for (const [lump, agg] of [[300000, 0], [20000, 0], [800000, 0], [300000, 500000], [50000, 1200000]]) {
    const expected = Math.round((sumTax(rows, agg + lump) - sumTax(rows, agg)) * 100) / 100;
    const r = run('withdrawal-lump-sum-tax', { lump, priorWd: agg });
    assertAnswer(r, `withdrawal ${lump}/${agg}`);
    assert.equal(r.headline, Rc(expected), `withdrawal ${lump} on top of ${agg}`);
  }
  // Hand-worked: 18% x (300 000 - 27 500).
  assert.equal(run('withdrawal-lump-sum-tax', { lump: 300000 }).headline, Rc(49050));
  // Same money, same priors: the two calculators must differ.
  assert.notEqual(run('withdrawal-lump-sum-tax', { lump: 300000 }).headline,
    run('retirement-lump-sum-tax', { lump: 300000 }).headline);
});

test('two-pot: annual-payment method on the income table, no tax-free slice, then debt and fee', () => {
  const cases = [
    { amount: 30000, balance: 45000, other: 420000, debt: 0, adminFee:0 },
    { amount: 30000, balance: 45000, other: 420000, debt: 5000, adminFee:300 },
    { amount: 30000, balance: 30000, other: 0, debt: 0, adminFee:0 },
    { amount: 100000, balance: 150000, other: 360000, debt: 0, adminFee:500 },
  ];
  for (const k of cases) {
    const tax = Math.round((incomeTaxInd(k.other + k.amount, 35) - incomeTaxInd(k.other, 35)) * 100) / 100;
    const afterTax = k.amount - tax;
    const debt = Math.min(k.debt, afterTax);
    const fee = Math.min(k.adminFee, afterTax - debt);
    const r = run('two-pot', { ...k, taken: 0 });
    assertAnswer(r, `two-pot ${JSON.stringify(k)}`);
    assert.equal(r.headline, Rc(afterTax - debt - fee), `two-pot ${JSON.stringify(k)}`);
  }
  // Hand-worked: 31% of R30 000 on top of R420 000.
  assert.equal(run('two-pot').headline, Rc(30000 - 9300));
  // Ineligible is refused with the fund's reason — no payout shown beside it.
  const again = run('two-pot', { taken: 1 });
  assert.ok(again.refusal);
  assert.match(again.refusal.reason, /tax year/);
  const tooSmall = run('two-pot', { amount: V['twoPot.minimumWithdrawal'] - 1 });
  assert.ok(tooSmall.refusal);
  const tooBig = run('two-pot', { amount: 50000, balance: 45000 });
  assert.ok(tooBig.refusal);
});

test('de-minimis: full cash at or below the threshold, the cash fraction above it', () => {
  const threshold = V['retirement.deMinimisThreshold'];
  const frac = V['retirement.maxCashFraction'];
  const atEdge = run('de-minimis', { interest: threshold });
  assertAnswer(atEdge, 'de-minimis at the threshold');
  assert.equal(atEdge.headline, Rc(threshold), 'equal to the threshold takes it all');
  assert.match(atEdge.label, /^Yes/);

  const above = run('de-minimis', { interest: 900000 });
  assert.match(above.label, /^No/);
  assert.equal(above.headline, Rc(frac * 900000));

  const vested = run('de-minimis', { interest: 900000, vested: 90000 });
  assert.equal(vested.headline, Rc(90000 + frac * (900000 - 90000)), 'vested rights on top of the fraction of the rest');

  const la = run('de-minimis', { la: V['livingAnnuity.commutationThreshold'] + 1 });
  assert.ok(la.notes.some((n) => /may not be commuted in full/.test(n.text)));
});

test('cgt-on-sale: gain, exclusion, inclusion, then the two-computation difference — re-derived from the rows', () => {
  const inclusion = V['cgt.inclusionRateIndividual'];
  const exclusion = V['cgt.annualExclusion'];
  const cases = [
    { proceeds: 3000000, sellingCosts: 172500, baseCost: 2000000, improvements: 0, exclusionUsed: 0, income: 600000, age: 35 },
    { proceeds: 3000000, sellingCosts: 172500, baseCost: 2000000, improvements: 100000, exclusionUsed: 0, income: 600000, age: 35 },
    { proceeds: 1500000, sellingCosts: 0, baseCost: 1000000, improvements: 0, exclusionUsed: 0, income: 0, age: 70 },
    { proceeds: 12000000, sellingCosts: 500000, baseCost: 2000000, improvements: 0, exclusionUsed: 20000, income: 2000000, age: 40 },
    { proceeds: 2060000, sellingCosts: 0, baseCost: 2000000, improvements: 0, exclusionUsed: 0, income: 600000, age: 35 },
  ];
  for (const k of cases) {
    const { age, ...vals } = k;
    const gain = k.proceeds - k.sellingCosts - k.baseCost - k.improvements;
    const available = Math.max(0, exclusion - k.exclusionUsed);
    const net = gain - Math.min(gain, available);
    const included = Math.round(net * inclusion * 100) / 100;
    const expected = Math.round((incomeTaxInd(k.income + included, age) - incomeTaxInd(k.income, age)) * 100) / 100;
    const r = run('cgt-on-sale', vals, { globals: { age } });
    assertAnswer(r, `cgt-on-sale ${JSON.stringify(k)}`);
    assert.equal(r.headline, Rc(expected), `cgt-on-sale ${JSON.stringify(k)}`);
  }
  // The exclusion is credited only once: with more than the exclusion already used, none is.
  const none = run('cgt-on-sale', { exclusionUsed: exclusion * 2 });
  const gain = 3000000 - 172500 - 2000000;
  assert.equal(none.headline, Rc(Math.round((incomeTaxInd(600000 + gain * inclusion, 35) - incomeTaxInd(600000, 35)) * 100) / 100));
  // A gain that crosses a bracket flags the flat shortcut as wrong.
  const big = run('cgt-on-sale', { proceeds: 12000000, baseCost: 2000000, income: 600000 });
  assert.ok(big.notes.some((n) => n.tone === 'warn' && /Marginal rate times/.test(n.text)), 'the shortcut is shown as wrong');
});

test('cgt-on-sale: a loss is R0 with the assessed-loss note, never a negative tax; a primary residence is refused by name', () => {
  const loss = run('cgt-on-sale', { proceeds: 1500000, baseCost: 2000000 });
  assertAnswer(loss, 'cgt-on-sale loss');
  assert.equal(loss.headline, Rc(0));
  assert.match(loss.secondary, /assessed capital loss/);
  assert.match(loss.label, /loss/);
  assert.ok(!/[-−]\s?R\s?\d/.test(loss.headline + loss.secondary + loss.label));
  const home = run('cgt-on-sale', { primaryResidence: true });
  assert.ok(home.refusal, 'a primary residence must be refused');
  assert.match(home.refusal.reason, /sibling/);
  assert.match(home.refusal.reason, /primary residence/i);
  // The refusal names the registry's exclusion as rands, not as a raw decimal.
  assert.ok(home.refusal.reason.includes(R(V['cgt.primaryResidenceGainExclusion'])), home.refusal.reason);
  assert.ok(!/\d{4,}\.\d{2}/.test(home.refusal.reason));
  const homeLoss = run('cgt-on-sale', { primaryResidence: true, proceeds: 1000000 });
  assert.ok(homeLoss.refusal, 'a primary residence is refused even at a loss');
});

/* ── Regressions from the adversarial review ────────────────────────────── */
// Each of these failed against the code as first submitted.

test('regression: the zero-tax verdict counts the band left AFTER this lump sum, not before it', () => {
  const retBand = TABLE.retirementLumpSum[0].to;
  const wdBand = TABLE.withdrawalLumpSum[0].to;
  const cases = [
    ['retirement-lump-sum-tax', 300000, 0, retBand],
    ['retirement-lump-sum-tax', 100000, 200000, retBand],
    ['withdrawal-lump-sum-tax', 20000, 0, wdBand],
  ];
  for (const [id, lump, prior, band] of cases) {
    const r = run(id, { lump, priorRet: prior });
    assertAnswer(r, `${id} ${lump}/${prior}`);
    assert.equal(r.headline, Rc(0), `${id}: ${lump} on ${prior} is inside the tax-free band`);
    const left = band - prior - lump;
    assert.ok(r.verdict.text.includes(`${R(left)} of that band still unused`), `${id} ${lump}/${prior}: ${r.verdict.text}`);
    assert.ok(!r.verdict.text.includes(`${R(band - prior)} of`), `${id}: quotes the band as it stood before this lump sum`);
  }
});

test('regression: the "times your marginal rate" note is not raised, with a false reason, over a one-cent rounding residue', () => {
  // Both amounts sit in the one bracket, far above every threshold: no clamp and
  // no crossing, so rate x extra and the two computations differ only by rounding.
  const r = run('tax-on-extra', { income: 463422.61, extra: 15752.47 });
  assertAnswer(r, 'tax-on-extra with cents');
  assert.ok(!r.notes.some((n) => /Times your marginal rate/.test(n.text)), JSON.stringify(r.notes));
  // A real rebate clamp still explains the gap, with the rebate reason.
  const t = run('tax-on-extra', { income: 90000, extra: 20000 });
  assert.ok(t.notes.some((n) => /rebates for your age have not been used up/.test(n.text)), 'a real clamp lost its note');
});

test('regression: an income period the calculator does not know is refused, not read as a year', () => {
  const r = run('income-tax', { income: 35000, per: 'fortnight' });
  assert.ok(r.refusal, 'per=fortnight must be refused');
  assert.match(r.refusal.reason, /fortnight/);
  assertAnswer(run('income-tax', { income: 35000, per: 'month' }), 'per=month still answers');
});

test('regression: a negative living annuity balance is refused, not read as none', () => {
  const r = run('de-minimis', { la: -50000 });
  assert.ok(r.refusal, 'a negative balance must be refused');
  assert.match(r.refusal.reason, /negative/i);
  const none = run('de-minimis', { la: 0 });
  assertAnswer(none, 'la=0 means none');
  assert.ok(!none.notes.some((n) => /living annuity is/.test(n.text)));
});

test('regression: a negative or fractional count of withdrawals already taken is refused', () => {
  for (const taken of [-1, 0.5, 1.5]) {
    const r = run('two-pot', { taken });
    assert.ok(r.refusal, `taken=${taken} must be refused`);
    assert.match(r.refusal.reason, /whole number/);
  }
  assertAnswer(run('two-pot', { taken: 0 }), 'taken=0 answers');
});

test('regression: the rebates go by year-end age, and a birthday before it is flagged with its worth', () => {
  const sec = TABLE.rebates.secondaryFromAge;
  const ter = TABLE.rebates.tertiaryFromAge;
  const young = run('income-tax', { income: 420000 }, { globals: { age: sec - 1 } });
  assertAnswer(young, 'income-tax a year below the secondary tier');
  const w = young.notes.find((n) => n.tone === 'warn' && n.text.includes(`turn ${sec}`));
  assert.ok(w, 'no note that turning into the secondary tier before year end changes the rebate');
  // Its worth, re-derived independently: here exactly the secondary rebate.
  assert.ok(w.text.includes(Rc(TABLE.rebates.secondary)), w.text);
  assert.ok(w.text.includes(Rc(incomeTaxInd(420000, sec))), w.text);
  assert.ok(w.text.includes(TABLE.endsOn), 'the year-end date is named');
  const older = run('income-tax', { income: 420000 }, { globals: { age: ter - 1 } });
  assert.ok(older.notes.some((n) => n.text.includes(`turn ${ter}`) && n.text.includes(Rc(TABLE.rebates.tertiary))));
  // Not raised where it cannot matter: mid-tier, or where no tax is due either way.
  const turning = /turn \d+ on or before/;
  assert.ok(!run('income-tax', { income: 420000 }, { globals: { age: 40 } }).notes.some((n) => turning.test(n.text)));
  assert.ok(!run('income-tax', { income: 80000 }, { globals: { age: sec - 1 } }).notes.some((n) => turning.test(n.text)));
  assert.match(young.method, /last day of the tax year/);
});

test('regression: the de minimis maximum is shown in cents, never rounded up past the legal cap', () => {
  const frac = V['retirement.maxCashFraction'];
  const interest = 1000001;
  const exact = frac * interest; // whole rands would round this UP, over the maximum
  const r = run('de-minimis', { interest });
  assertAnswer(r, 'de-minimis rounding');
  assert.equal(r.headline, Rc(exact));
  assert.notEqual(r.headline, R(exact), 'whole rands overstate a maximum');
  assert.ok(r.sentence.includes(Rc(exact)), r.sentence);
});

test('regression: the withdrawal comparison says "harsher" only when the numbers say so', () => {
  const ret = TABLE.retirementLumpSum;
  const wd = TABLE.withdrawalLumpSum;
  const prior = 3000000;
  const lump = 100000;
  // Premise, derived independently: past both top bands the tables charge the same.
  assert.equal(sumTax(wd, prior + lump) - sumTax(wd, prior), sumTax(ret, prior + lump) - sumTax(ret, prior));
  const big = run('withdrawal-lump-sum-tax', { lump, priorRet: prior });
  const note = big.notes.find((n) => /taken at retirement would cost/.test(n.text));
  assert.ok(note, 'the comparison is still shown');
  assert.ok(!/harsher/.test(note.text), `claims harsher at equal cost: ${note.text}`);
  const small = run('withdrawal-lump-sum-tax', { lump: 300000 });
  assert.ok(small.notes.some((n) => /harsher/.test(n.text)), 'the ordinary case still says harsher');
});

/* ── Every figure arrives through ctx.set ───────────────────────────────── */

test('edits to the assumption set reach the answer through ctx.set', () => {
  const rebate = withOverrides({ 'tax.rebate.primary': 20000 });
  const r1 = run('income-tax', { income: 420000 }, { set: rebate });
  assert.equal(r1.headline, Rc(91437 - 20000));
  assert.ok(r1.assumptions.some((a) => a.overridden && /Primary rebate/.test(a.label)), 'the edit is marked in the ledger');

  const dm = withOverrides({ 'retirement.deMinimisThreshold': 200000 });
  const r2 = run('de-minimis', { interest: 300000 }, { set: dm });
  assert.match(r2.label, /^No/, 'a lower de minimis flips the answer');

  const band = withOverrides({ 'lumpSum.retirement.taxFreeAmount': 600000 });
  const r3 = run('retirement-lump-sum-tax', { lump: 1000000 }, { set: band });
  const moved = band.tables[band.taxYear].retirementLumpSum;
  assert.equal(r3.headline, Rc(sumTax(moved, 1000000)));
  assert.notEqual(r3.headline, Rc(101700));

  const cap = withOverrides({ 's11f.annualCap': 50000 });
  const r4 = run('s11f', {}, { set: cap });
  assert.equal(r4.headline, Rc(incomeTaxInd(600000, 35) - incomeTaxInd(550000, 35)));

  const min = withOverrides({ 'twoPot.minimumWithdrawal': 40000 });
  assert.ok(run('two-pot', {}, { set: min }).refusal, 'a raised minimum refuses the default withdrawal');
});

/* ── The source itself ──────────────────────────────────────────────────── */

test('the module imports only lib and common, and never touches the DOM', () => {
  const imports = SOURCE.split('\n').filter((l) => /^import\s/.test(l));
  assert.ok(imports.length > 0);
  for (const line of imports) {
    assert.match(line, /from '(\.\.\/\.\.\/lib\/[a-z]+\.js|\.\/common\.js)';$/, `forbidden import: ${line}`);
  }
  assert.ok(!/(store|dom|card|calcpage)\.js/.test(SOURCE), 'imports a UI module');
  assert.ok(!/\bdocument\b/.test(SOURCE), 'mentions document');
  assert.ok(!/\bwindow\b/.test(SOURCE), 'mentions window');
  assert.ok(!SOURCE.includes('import' + '('), 'contains the dynamic-import token');
});

test('the module passes the inliner dialect and exports CALCULATORS', () => {
  const out = transformModule('src/ui/calcs/tax.js', SOURCE);
  assert.deepEqual(out.exportNames, ['CALCULATORS']);
  assert.ok(out.deps.every((d) => d.startsWith('src/lib/') || d === 'src/ui/calcs/common.js'));
});

test('no statutory figure is written into the source', () => {
  // Every number the tables and the statutory records carry, as literals and as
  // the grouped "550 000" forms a string would use. Built from the data, so a
  // new figure in next year's table is guarded without editing this test.
  const figures = new Set();
  const add = (v) => { if (typeof v === 'number' && Number.isFinite(v)) figures.add(v); };
  for (const key of ['income', 'retirementLumpSum', 'withdrawalLumpSum']) {
    for (const b of TABLE[key]) { add(b.from); add(b.to); add(b.base); add(b.rate); }
  }
  for (const v of Object.values(TABLE.rebates)) add(v);
  for (const v of Object.values(TABLE.thresholds)) add(v);
  for (const id of ['s11f.percentageLimit', 's11f.annualCap', 'retirement.deMinimisThreshold',
    'retirement.maxCashFraction', 'livingAnnuity.commutationThreshold', 'twoPot.minimumWithdrawal',
    'lumpSum.retirement.taxFreeAmount', 'lumpSum.withdrawal.taxFreeAmount']) add(V[id]);

  const code = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
  const hits = [];
  for (const v of figures) {
    if (v === 0) continue;
    const patterns = [];
    if (Number.isInteger(v) && v >= 1000) {
      const s = String(v);
      const grouped = s.replace(/\B(?=(\d{3})+(?!\d))/g, '[\\s_,\\u00a0]?');
      patterns.push(new RegExp(`(?<![\\d.])${grouped}(?![\\d])`));
    } else if (Number.isInteger(v)) {
      // The age tiers (65, 75).
      patterns.push(new RegExp(`(?<![\\d.])${v}(?![\\d.])`));
    } else if (v > 0 && v < 1) {
      patterns.push(new RegExp(`(?<![\\d])${String(v).replace('.', '\\.')}(?![\\d])`));
      const pctText = String(Math.round(v * 1000) / 10).replace('.', '[.,]');
      patterns.push(new RegExp(`(?<![\\d.])${pctText}\\s?%`));
    }
    for (const re of patterns) if (re.test(code)) hits.push(`${v} (${re})`);
  }
  assert.deepEqual(hits, [], `statutory figures hardcoded in tax.js: ${hits.join(', ')}`);
  assert.ok(figures.size > 30, `only ${figures.size} figures guarded`);
});
