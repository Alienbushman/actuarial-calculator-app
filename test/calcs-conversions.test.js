// Rates & conversions (g-rates) — the calculator descriptors in
// src/ui/calcs/conversions.js, exercised headless.
//
// Four kinds of test, in order of how much they would have caught:
//   1. every compute() runs on its own defaults and ANSWERS (no refusal), in
//      both views — the binding-bug net;
//   2. every compute() survives hostile inputs without a TypeError or
//      ReferenceError — a refusal is fine, a crash is a binding bug;
//   3. headlines re-derived INDEPENDENTLY, by explicit term-by-term loops or a
//      closed form written here, never by calling the lib function the
//      calculator itself calls;
//   4. hygiene: descriptor shape, imports, dialect, speed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CALCULATORS, parseCashflows } from '../src/ui/calcs/conversions.js';
import { defaultGlobals } from '../src/ui/store.js';
import { withOverrides } from '../src/lib/assumptions.js';
import { transformModule } from '../scripts/build.js';

const SOURCE_PATH = new URL('../src/ui/calcs/conversions.js', import.meta.url);
const EXPECTED_IDS = [
  'nominal-effective', 'real-return', 'force-of-interest', 'pv-fv',
  'growing-annuity', 'npv-irr', 'cagr', 'doubling-time',
];
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);
const SET = withOverrides({});
const G = defaultGlobals();

/* ── helpers ─────────────────────────────────────────────────────────── */

const byId = (id) => {
  const c = CALCULATORS.find((x) => x.id === id);
  assert.ok(c, `no calculator ${id}`);
  return c;
};

function defaultsOf(calc) {
  const vals = {};
  for (const i of calc.inputs) vals[i.key] = i.dflt;
  return vals;
}

/** Only the declared globals — an undeclared read must come back undefined. */
function globalsFor(calc, overrides) {
  const g = {};
  for (const k of calc.uses) g[k] = G[k];
  return { ...g, ...(overrides || {}) };
}

function run(id, valOverrides, globalOverrides, view, set) {
  const calc = byId(id);
  return calc.compute(
    { ...defaultsOf(calc), ...(valOverrides || {}) },
    globalsFor(calc, globalOverrides),
    { view: view || 'real', set: set || SET },
  );
}

/** "R 1 234 567" / "-R 5,20" -> number. */
function parseRand(s) {
  const cleaned = String(s).replace(/[^\d,-]/g, '').replace(',', '.');
  const n = Number(cleaned);
  assert.ok(Number.isFinite(n), `could not read an amount from ${JSON.stringify(s)}`);
  return n;
}

/** "9,60%" -> 0.096. */
function parsePct(s) {
  const m = /(-?[\d\s ]+(?:,\d+)?)%/.exec(String(s));
  assert.ok(m, `no percentage in ${JSON.stringify(s)}`);
  return Number(m[1].replace(/[\s ]/g, '').replace(',', '.')) / 100;
}

/** Every "R x,yy" amount in a piece of text, as numbers. */
function randsIn(text) {
  return [...String(text).matchAll(/-?R[\s ]?\d[\d\s ]*(?:,\d\d)?/g)].map((m) => parseRand(m[0].trim()));
}

function assertIsAnswer(r, where) {
  assert.ok(r && typeof r === 'object', `${where}: returned nothing`);
  assert.ok(!r.refusal, `${where}: refused — ${r.refusal && r.refusal.reason}`);
  assert.equal(typeof r.headline, 'string', `${where}: headline is not a string`);
  assert.ok(r.headline.trim() !== '' && r.headline !== '—', `${where}: empty headline`);
  assert.equal(typeof r.unit, 'string', `${where}: unit is not a string`);
  assert.ok(r.unit.trim() !== '', `${where}: a number with no basis`);
  for (const [k, v] of [['headline', r.headline], ['unit', r.unit], ['secondary', r.secondary], ['sentence', r.sentence],
    ['verdict', r.verdict && r.verdict.text], ...(r.notes || []).map((n, i) => [`note ${i}`, n.text])]) {
    if (v == null) continue;
    assert.ok(!/NaN|undefined|Infinity|\[object/.test(v), `${where}: ${k} leaks a raw value: ${v}`);
  }
}

function assertRefusalOrAnswer(r, where) {
  assert.ok(r && typeof r === 'object', `${where}: returned nothing`);
  if (r.refusal) {
    assert.equal(typeof r.refusal.title, 'string', `${where}: refusal without a title`);
    assert.equal(typeof r.refusal.reason, 'string', `${where}: refusal without a reason`);
    assert.ok(r.refusal.reason.length > 10, `${where}: a refusal must say why`);
    return 'refusal';
  }
  assert.equal(typeof r.headline, 'string', `${where}: headline is not a string`);
  assert.ok(r.headline !== '', `${where}: empty headline`);
  assert.equal(typeof r.unit, 'string', `${where}: unit is not a string`);
  assert.ok(r.unit !== '', `${where}: a number with no basis`);
  return 'answer';
}

/* ── 1. descriptors ──────────────────────────────────────────────────── */

test('exactly the eight g-rates ids, unique, in the right group', () => {
  const ids = CALCULATORS.map((c) => c.id);
  assert.deepEqual([...ids].sort(), [...EXPECTED_IDS].sort());
  assert.equal(new Set(ids).size, ids.length, 'ids must be unique');
  for (const c of CALCULATORS) assert.equal(c.group, 'g-rates', `${c.id} group`);
});

test('every descriptor carries the whole contract', () => {
  const globalKeys = new Set(Object.keys(G));
  for (const c of CALCULATORS) {
    assert.match(c.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, `${c.id} is not kebab-case`);
    for (const f of ['title', 'question']) {
      assert.equal(typeof c[f], 'string', `${c.id}.${f}`);
      assert.ok(c[f].length > 5, `${c.id}.${f} is empty`);
    }
    assert.ok(/\?$/.test(c.title) || /^(Convert|Grow|Work|Find|Turn|See|Compare)\b/.test(c.title),
      `${c.id}: title "${c.title}" is neither verb-first nor a question`);
    assert.ok(Array.isArray(c.synonyms) && c.synonyms.length >= 3, `${c.id} needs search synonyms`);
    assert.ok(Array.isArray(c.uses), `${c.id}.uses`);
    for (const k of c.uses) assert.ok(globalKeys.has(k), `${c.id} uses unknown global "${k}"`);
    assert.equal(typeof c.compute, 'function', `${c.id}.compute`);
    assert.ok(Array.isArray(c.inputs) && c.inputs.length > 0, `${c.id}.inputs`);
    const keys = new Set();
    for (const i of c.inputs) {
      assert.ok(typeof i.key === 'string' && i.key, `${c.id}: input without a key`);
      assert.ok(!keys.has(i.key), `${c.id}: duplicate input ${i.key}`);
      keys.add(i.key);
      assert.ok(!globalKeys.has(i.key), `${c.id}: local input ${i.key} shadows a global`);
      assert.ok(KINDS.has(i.kind), `${c.id}.${i.key}: invalid kind ${i.kind}`);
      assert.ok(i.dflt !== undefined && i.dflt !== null, `${c.id}.${i.key}: no dflt`);
      assert.equal(typeof i.label, 'string', `${c.id}.${i.key}: no label`);
      if (i.kind === 'enum') {
        assert.ok(Array.isArray(i.options) && i.options.length >= 2, `${c.id}.${i.key}: enum without options`);
        assert.ok(i.options.some((o) => o[0] === i.dflt), `${c.id}.${i.key}: dflt is not one of its options`);
      }
      if (i.kind === 'money' || i.kind === 'num' || i.kind === 'pct') {
        assert.ok(Number.isFinite(i.dflt), `${c.id}.${i.key}: numeric dflt`);
      }
      if (i.kind === 'pct') assert.ok(Math.abs(i.dflt) < 1, `${c.id}.${i.key}: pct dflt must be a DECIMAL`);
      if (i.kind === 'text') assert.equal(typeof i.dflt, 'string', `${c.id}.${i.key}: text dflt`);
    }
  }
});

/* ── 2. defaults answer, in both views ───────────────────────────────── */

test('every calculator answers on its defaults (real view), with basis and method', () => {
  for (const c of CALCULATORS) {
    const r = c.compute(defaultsOf(c), globalsFor(c), { view: 'real', set: SET });
    assertIsAnswer(r, `${c.id} (real)`);
    assert.ok(typeof r.sentence === 'string' && r.sentence.length > 20, `${c.id}: needs a sentence`);
    assert.match(r.sentence, /\byou\b|\byour\b/i, `${c.id}: the sentence is in the second person`);
    assert.ok(Array.isArray(r.basis) && r.basis.length > 0, `${c.id}: needs a basis`);
    assert.ok(typeof r.method === 'string' && r.method.length > 20, `${c.id}: needs a method`);
  }
});

test('every calculator answers on its defaults in the nominal view too', () => {
  for (const c of CALCULATORS) {
    const r = c.compute(defaultsOf(c), globalsFor(c), { view: 'nom', set: SET });
    assertIsAnswer(r, `${c.id} (nom)`);
  }
});

test('every calculator answers when ctx carries no assumption set (the shipped registry is used)', () => {
  for (const c of CALCULATORS) {
    assertIsAnswer(c.compute(defaultsOf(c), globalsFor(c), { view: 'real' }), `${c.id} (no set)`);
  }
});

test('projections put real first and swap in the nominal view, and say which is which', () => {
  const real = run('pv-fv', {}, {}, 'real');
  const nom = run('pv-fv', {}, {}, 'nom');
  assert.match(real.unit, /today's money/);
  assert.match(nom.unit, /nominal/);
  assert.match(real.secondary, /nominal/);
  assert.match(nom.secondary, /today's money/);
  // The secondary also carries the term ("… in 20 years"), so read only its first rand amount.
  assert.equal(parseRand(real.headline), randsIn(nom.secondary)[0]);
  assert.equal(parseRand(nom.headline), randsIn(real.secondary)[0]);
  assert.ok(parseRand(nom.headline) > parseRand(real.headline), 'with positive CPI, nominal exceeds real');
});

test('projections that depend on return or inflation carry a sensitivity strip', () => {
  for (const id of ['pv-fv', 'growing-annuity', 'real-return']) {
    const r = run(id);
    assert.ok(r.sensitivity && Array.isArray(r.sensitivity.cells) && r.sensitivity.cells.length >= 3, `${id}: sensitivity`);
    const keys = new Set(r.sensitivity.cells.filter((cell) => cell.set).map((cell) => cell.set.key));
    for (const k of keys) assert.ok(byId(id).uses.includes(k), `${id}: sensitivity moves undeclared global ${k}`);
  }
});

/* ── 3. hostile inputs: refusal or answer, never a binding bug ───────── */

function variants(calc) {
  const pick = (fn) => {
    const v = {};
    for (const i of calc.inputs) v[i.key] = fn(i);
    return v;
  };
  const same = (i) => i.dflt;
  const gAll = (x) => Object.fromEntries(calc.uses.map((k) => [k, typeof x === 'function' ? x(k) : x]));
  return [
    ['zeros', pick((i) => (i.kind === 'enum' ? i.dflt : i.kind === 'text' ? '0, 0' : i.kind === 'bool' ? false : 0)), gAll(0)],
    ['extremes', pick((i) => (i.kind === 'money' ? 1e12 : i.kind === 'pct' ? 5 : i.kind === 'num' ? 100 : i.kind === 'text' ? '-999999999999, 1, 999999999999' : i.dflt)),
      gAll((k) => ({ ret: 0.4, ret2: 0.4, inf: 0.3, fee: 0.08, iesc: 0.3 }[k]))],
    ['one-year terms', pick((i) => (i.key === 'years' ? 1 : i.kind === 'text' ? '-100, 110' : i.dflt)), gAll((k) => G[k])],
    ['zero rates', pick((i) => (i.kind === 'pct' ? 0 : same(i))), gAll(0)],
    ['negative real returns', pick((i) => (i.kind === 'pct' ? -0.05 : same(i))),
      gAll((k) => ({ ret: 0.02, ret2: 0.02, inf: 0.09, fee: 0.02, iesc: 0.09 }[k]))],
    ['negatives and minus 100%', pick((i) => (i.kind === 'money' ? -50000 : i.kind === 'num' ? -5 : i.kind === 'pct' ? -1 : i.kind === 'text' ? '-100, -50' : i.dflt)),
      gAll((k) => (k === 'fee' ? 1 : -1))],
    ['garbage', pick((i) => (i.kind === 'enum' ? 'nonsense' : i.kind === 'text' ? 'abc, 12' : NaN)), gAll(NaN)],
    ['absurd horizon', pick((i) => (i.key === 'years' ? 5000 : i.kind === 'text' ? Array(1500).fill('1').join(' ') : same(i))), gAll((k) => G[k])],
    ['fractional term', pick((i) => (i.key === 'years' ? 7.3 : i.kind === 'text' ? '-100, 230, -132' : same(i))), gAll((k) => G[k])],
    ['missing globals', pick(same), {}],
  ];
}

test('hostile inputs give a refusal or an answer, never a TypeError or ReferenceError', () => {
  const tally = { refusal: 0, answer: 0, threw: 0 };
  for (const c of CALCULATORS) {
    for (const [name, vals, globals] of variants(c)) {
      for (const view of ['real', 'nom']) {
        const where = `${c.id} / ${name} / ${view}`;
        let r;
        try {
          r = c.compute(vals, globals, { view, set: SET });
        } catch (err) {
          assert.ok(!(err instanceof TypeError), `${where}: TypeError is a binding bug — ${err.message}`);
          assert.ok(!(err instanceof ReferenceError), `${where}: ReferenceError is a binding bug — ${err.message}`);
          assert.ok(typeof (err.reason || err.message) === 'string', `${where}: an error must carry a reason`);
          tally.threw++;
          continue;
        }
        tally[assertRefusalOrAnswer(r, where)]++;
      }
    }
  }
  // Both outcomes must actually occur, or the variants are not probing anything.
  assert.ok(tally.refusal > 10, `too few refusals (${JSON.stringify(tally)})`);
  assert.ok(tally.answer > 10, `too few answers (${JSON.stringify(tally)})`);
});

/* ── 4. independent re-derivations ───────────────────────────────────── */

test('nominal-effective: prime compounds to (1 + j/12)^12 − 1, read through ctx.set', () => {
  const p = SET.values['rates.prime'];
  let acc = 1;
  for (let k = 0; k < 12; k++) acc *= 1 + p / 12;
  const r = run('nominal-effective');
  assert.match(r.unit, /effective annual/);
  assert.ok(Math.abs(parsePct(r.headline) - (acc - 1)) <= 0.000051, `${r.headline} vs ${acc - 1}`);

  // An edited assumption set must move the answer: the figure comes from ctx.set, not a literal.
  const edited = withOverrides({ 'rates.prime': 0.12 });
  const r2 = run('nominal-effective', {}, {}, 'real', edited);
  assert.equal(r2.headline, '12,68%');
});

test('nominal-effective: the i/12 trap is priced in rands, both readings by closed form', () => {
  const p = SET.values['rates.prime'];
  const L = 1500000;
  const n = 240;
  const annuityPmt = (i) => (L * i) / (1 - Math.pow(1 + i, -n));
  const right = annuityPmt(p / 12);                           // nominal monthly: divide by 12
  const wrong = annuityPmt(Math.pow(1 + p, 1 / 12) - 1);      // same figure read as effective
  const r = run('nominal-effective', { loan: L, years: 20 });
  const trap = r.notes.find((x) => /bond/.test(x.text));
  assert.ok(trap, 'the bond example note is present');
  const amounts = randsIn(trap.text);
  assert.ok(amounts.some((a) => Math.abs(a - right) < 0.006), `instalment ${right} not in: ${trap.text}`);
  assert.ok(amounts.some((a) => Math.abs(a - wrong) < 0.006), `misread instalment ${wrong} not in: ${trap.text}`);

  // The textbook direction: an EFFECTIVE rate divided by 12 overstates the instalment.
  const eff = run('nominal-effective', { quote: 'effective', rate: 0.09, m: '12' });
  const nomEquivalent = 12 * (Math.pow(1.09, 1 / 12) - 1);
  assert.ok(Math.abs(parsePct(eff.headline) - nomEquivalent) <= 0.000051);
  assert.match(eff.unit, /nominal annual, compounded monthly/);
  const effTrap = eff.notes.find((x) => /i\/12 trap/.test(x.text));
  assert.ok(effTrap && /too much/.test(effTrap.text), 'dividing an effective rate by 12 charges too much');
});

test('real-return: the exact Fisher relation, and the shortcut error is shown', () => {
  const inf = G.inf;
  const r = run('real-return', { nominal: 0.10 });
  const exact = (1.10) / (1 + inf) - 1;
  assert.ok(Math.abs(parsePct(r.headline) - exact) <= 0.000051, `${r.headline} vs ${exact}`);
  assert.ok(r.verdict && r.verdict.text.includes('basis point'), 'the size of the shortcut error is stated');
  // The rands: R1m for 20 years in today's money, by compounding the real rate year by year.
  let v = 1000000;
  for (let y = 0; y < 20; y++) v *= 1 + exact;
  assert.ok(Math.abs(randsIn(r.secondary)[1] - v) < 1, `${r.secondary} vs ${v}`);
});

test('force-of-interest: δ = ln(1 + i) and back', () => {
  const r = run('force-of-interest', { dir: 'i2d', rate: 0.09 });
  assert.ok(Math.abs(parsePct(r.headline) - Math.log(1.09)) <= 0.0000006, r.headline);
  const back = run('force-of-interest', { dir: 'd2i', rate: 0.08 });
  let e = 0; let term = 1; // e^0.08 by its series, not by expm1
  for (let k = 1; k < 30; k++) { term *= 0.08 / k; e += term; }
  assert.ok(Math.abs(parsePct(back.headline) - e) <= 0.0000006, back.headline);
});

test('pv-fv: future value by an explicit month-by-month loop, both timings', () => {
  const { ret, fee, inf } = G;
  const i = Math.pow((1 + ret) * (1 - fee), 1 / 12) - 1;
  for (const timing of ['advance', 'arrear']) {
    let bal = 100000;
    for (let k = 0; k < 240; k++) {
      if (timing === 'advance') bal += 2000;
      bal *= 1 + i;
      if (timing === 'arrear') bal += 2000;
    }
    const real = bal / Math.pow(1 + inf, 20);
    const r = run('pv-fv', { mode: 'fv', lump: 100000, pmt: 2000, freq: '12', timing, years: 20 });
    assert.ok(Math.abs(parseRand(r.headline) - real) <= 0.51, `${timing}: ${r.headline} vs ${real}`);
    const rn = run('pv-fv', { mode: 'fv', lump: 100000, pmt: 2000, freq: '12', timing, years: 20 }, {}, 'nom');
    assert.ok(Math.abs(parseRand(rn.headline) - bal) <= 0.51, `${timing} nominal: ${rn.headline} vs ${bal}`);
  }
});

test('pv-fv: present value by summing each discounted payment', () => {
  const { ret, fee } = G;
  const i = Math.pow((1 + ret) * (1 - fee), 1 / 12) - 1;
  let pv = 100000 / Math.pow(1 + i, 240);
  for (let t = 0; t < 240; t++) pv += 2000 / Math.pow(1 + i, t); // advance: first payment now
  const r = run('pv-fv', { mode: 'pv', timing: 'advance' });
  assert.ok(Math.abs(parseRand(r.headline) - pv) <= 0.51, `${r.headline} vs ${pv}`);
  assert.match(r.unit, /today's money/);
});

test('growing-annuity: annual-step escalation, summed payment by payment', () => {
  const { ret2, fee, iesc } = G;
  const j = (1 + ret2) * (1 - fee) - 1;
  const im = Math.pow(1 + j, 1 / 12) - 1;
  let pv = 0;
  for (let t = 1; t <= 300; t++) {
    const year = Math.floor((t - 1) / 12);
    pv += (20000 * Math.pow(1 + iesc, year)) / Math.pow(1 + im, t); // arrear
  }
  const r = run('growing-annuity', { pmt1: 20000, freq: '12', timing: 'arrear', escmode: 'annual', years: 25 });
  assert.ok(Math.abs(parseRand(r.headline) - pv) <= 0.51, `${r.headline} vs ${pv}`);

  // The perpetuity, as a long explicit sum of yearly blocks.
  let block = 0;
  for (let t = 1; t <= 12; t++) block += 20000 / Math.pow(1 + im, t);
  let forever = 0;
  for (let k = 0; k < 20000; k++) forever += block * Math.pow((1 + iesc) / (1 + j), k);
  assert.ok(Math.abs(randsIn(r.secondary)[0] - forever) <= 1, `${r.secondary} vs ${forever}`);
});

test('growing-annuity: smooth per-payment escalation, summed payment by payment', () => {
  const { ret2, fee, iesc } = G;
  const j = (1 + ret2) * (1 - fee) - 1;
  const im = Math.pow(1 + j, 1 / 12) - 1;
  const gm = Math.pow(1 + iesc, 1 / 12) - 1;
  let pv = 0;
  for (let t = 1; t <= 120; t++) pv += (5000 * Math.pow(1 + gm, t - 1)) / Math.pow(1 + im, t - 1); // advance
  const r = run('growing-annuity', { pmt1: 5000, freq: '12', timing: 'advance', escmode: 'period', years: 10 });
  assert.ok(Math.abs(parseRand(r.headline) - pv) <= 0.51, `${r.headline} vs ${pv}`);
});

test('growing-annuity: a perpetuity growing faster than the return has no price, and says so', () => {
  const r = run('growing-annuity', {}, { ret2: 0.05, fee: 0, iesc: 0.07 });
  assertIsAnswer(r, 'growing-annuity, g > i');
  assert.match(r.secondary, /no finite value/);
});

test('npv-irr: NPV by explicit summation, IRR by an independent bisection', () => {
  const flows = [-100000, 20000, 30000, 40000, 50000];
  const npvAt = (rate) => flows.reduce((acc, cf, t) => acc + cf / Math.pow(1 + rate, t), 0);
  const r = run('npv-irr', { flows: flows.join(', '), rate: 0.10, ppy: '1' });
  assert.ok(Math.abs(parseRand(r.headline) - npvAt(0.10)) <= 0.51, `${r.headline} vs ${npvAt(0.10)}`);

  let lo = 0; let hi = 1;
  for (let k = 0; k < 100; k++) { const mid = (lo + hi) / 2; if (npvAt(mid) > 0) lo = mid; else hi = mid; }
  assert.ok(Math.abs(parsePct(r.secondary) - lo) <= 0.000051, `${r.secondary} vs ${lo}`);
  assert.ok(r.table && r.table.rows.length === flows.length + 1, 'one row per cashflow plus a total');
});

test('npv-irr: monthly cashflows annualise the IRR by compounding, not by multiplying', () => {
  const flows = [-10000, ...Array(12).fill(900)];
  const npvM = (i) => flows.reduce((acc, cf, t) => acc + cf / Math.pow(1 + i, t), 0);
  let lo = 0; let hi = 1;
  for (let k = 0; k < 100; k++) { const mid = (lo + hi) / 2; if (npvM(mid) > 0) lo = mid; else hi = mid; }
  const annual = Math.pow(1 + lo, 12) - 1;
  const r = run('npv-irr', { flows: flows.join(' '), rate: 0.10, ppy: '12' });
  assert.ok(Math.abs(parsePct(r.secondary) - annual) <= 0.000051, `${r.secondary} vs ${annual}`);
  const monthlyRate = Math.pow(1.1, 1 / 12) - 1;
  assert.ok(Math.abs(parseRand(r.headline) - npvM(monthlyRate)) <= 0.51);
});

test('npv-irr: IRR is refused when the cashflows change sign twice, and the note shows both roots', () => {
  // -100 + 230/(1+r) - 132/(1+r)^2 is zero at exactly 10% and 20%.
  const r = run('npv-irr', { flows: '-100, 230, -132', rate: 0.05, ppy: '1' });
  assertIsAnswer(r, 'npv-irr two sign changes');
  assert.match(r.secondary, /not defined/);
  assert.match(r.secondary, /2 times/);
  const why = r.notes.find((x) => x.tone === 'danger');
  assert.ok(why, 'a danger note explains the refusal');
  assert.match(why.text, /Descartes/);
  assert.ok(why.text.includes('10,00%') && why.text.includes('20,00%'), why.text);
  // NPV is still answered: -100 + 230/1.05 - 132/1.05^2.
  assert.ok(Math.abs(parseRand(r.headline) - (-100 + 230 / 1.05 - 132 / 1.05 ** 2)) <= 0.51);
});

test('npv-irr: cashflows that never change sign have no IRR', () => {
  const r = run('npv-irr', { flows: '100, 200, 300' });
  assertIsAnswer(r, 'npv-irr no sign change');
  assert.match(r.secondary, /never change sign/);
});

test('parseCashflows reads strictly and refuses what it cannot read', () => {
  assert.deepEqual(parseCashflows('-100000, 20000, 30000, 40000, 50000'), { ok: true, flows: [-100000, 20000, 30000, 40000, 50000] });
  assert.deepEqual(parseCashflows('-100000 20000   30000\n40000'), { ok: true, flows: [-100000, 20000, 30000, 40000] });
  assert.deepEqual(parseCashflows('-100 000, 50 000, 60 000'), { ok: true, flows: [-100000, 50000, 60000] });
  assert.deepEqual(parseCashflows('−100; 50; 60.5'), { ok: true, flows: [-100, 50, 60.5] });
  assert.deepEqual(parseCashflows('-R100, R50'), { ok: true, flows: [-100, 50] });
  assert.deepEqual(parseCashflows('-100, 50, 60,'), { ok: true, flows: [-100, 50, 60] });

  for (const bad of ['', '   ', '100', 'abc', '-100, abc', '-100, , 50', '-100,000, 20,000', '-100 000 20 000',
    '-100, 1e5', '-100, 20000,50', '--5, 3', '-100, 50%', '-100, 0x10', '-100, Infinity']) {
    const got = parseCashflows(bad);
    assert.equal(got.ok, false, `should refuse ${JSON.stringify(bad)}`);
    assert.ok(typeof got.reason === 'string' && got.reason.length > 20, `refusal of ${JSON.stringify(bad)} must say why`);
  }
  assert.match(parseCashflows('-100,000, 20,000').reason, /"-100,000"/);
  assert.equal(parseCashflows(42).ok, false);

  // A refused list reaches the card as a refusal, not a crash.
  const r = run('npv-irr', { flows: '-100,000, 20,000' });
  assert.ok(r.refusal && /comma/.test(r.refusal.reason));
});

test('cagr: the closed form, and the simple average is shown as the mistake it is', () => {
  const r = run('cagr', { start: 100000, end: 250000, years: 10 });
  const expected = Math.pow(2.5, 1 / 10) - 1;
  assert.ok(Math.abs(parsePct(r.headline) - expected) <= 0.000051, `${r.headline} vs ${expected}`);
  assert.match(r.unit, /nominal/);
  assert.ok(r.notes.some((n) => /simple average/.test(n.text)));
});

test('doubling-time: ln 2 ÷ ln(1 + i) beside the rule of 72', () => {
  const r = run('doubling-time', { rate: 0.09 });
  const exact = Math.log(2) / Math.log(1.09);
  assert.ok(Math.abs(Number(r.headline.replace(',', '.')) - exact) <= 0.0051, `${r.headline} vs ${exact}`);
  assert.match(r.secondary, /rule of 72 says 8,00 years/);
  const never = run('doubling-time', { rate: 0 });
  assert.ok(never.refusal, 'money never doubles at 0%');
});

/* ── 4b. regressions from the adversarial review ─────────────────────── */
// Each test below failed against the code as first submitted.

/** Every string anywhere in a Result — tables, basis, sensitivity, charts. */
function allStrings(x, out = []) {
  if (typeof x === 'string') out.push(x);
  else if (Array.isArray(x)) for (const y of x) allStrings(y, out);
  else if (x && typeof x === 'object') for (const y of Object.values(x)) allStrings(y, out);
  return out;
}

/** Every combination of a calculator's enum options. */
function enumCombos(calc) {
  let combos = [{}];
  for (const e of calc.inputs.filter((i) => i.kind === 'enum')) {
    combos = combos.flatMap((base) => e.options.map(([o]) => ({ ...base, [e.key]: o })));
  }
  return combos;
}

// A lib RangeError reaching the card reads like "effectiveAnnual: must be
// greater than -100% (got -1)" — true, and useless to the person who typed −4000%.
const LIB_VOICE = /\(got -?[\d.]|expected a finite number|effectiveAnnual|compoundsPerYear|periodsPerYear|cashflows\[/;

test('hostile inputs under every enum combination: no raw value leaks into ANY string, no lib voice in a refusal', () => {
  let answers = 0;
  for (const c of CALCULATORS) {
    for (const [name, vals, globals] of variants(c)) {
      for (const combo of enumCombos(c)) {
        for (const view of ['real', 'nom']) {
          const where = `${c.id} / ${name} / ${JSON.stringify(combo)} / ${view}`;
          const r = c.compute({ ...vals, ...combo }, globals, { view, set: SET });
          if (r.refusal) {
            assert.doesNotMatch(r.refusal.reason, LIB_VOICE, `${where}: refusal in the lib's voice`);
            continue;
          }
          answers++;
          for (const s of allStrings(r)) assert.doesNotMatch(s, /NaN|undefined|Infinity|\[object|null/, `${where}: leaks ${s.slice(0, 120)}`);
          for (const ch of r.charts || []) {
            for (const s of ch.series) assert.ok(s.values.every(Number.isFinite), `${where}: chart series ${s.key} has a non-finite point`);
          }
        }
      }
    }
  }
  assert.ok(answers > 100, `the combinations must produce answers to scan (got ${answers})`);
});

test('real-return: when the return equals a non-zero CPI, the verdict does not claim inflation is zero', () => {
  const r = run('real-return', { nominal: 0.045 }, { inf: 0.045 });
  assert.equal(parsePct(r.headline), 0);
  assert.doesNotMatch(r.verdict.text, /inflation is zero/);
  assert.match(r.verdict.text, /matches inflation/);
  const zeroCpi = run('real-return', { nominal: 0.07 }, { inf: 0 });
  assert.match(zeroCpi.verdict.text, /inflation is zero/);
});

test('pv-fv: the method names the root correctly at every payment frequency', () => {
  const want = { 12: 'twelfth root', 4: 'fourth root', 2: 'square root', 1: 'annual rate as it is' };
  for (const [freq, words] of Object.entries(want)) {
    const r = run('pv-fv', { freq });
    assert.ok(r.method.includes(words), `freq ${freq}: ${r.method}`);
    assert.doesNotMatch(r.method, /\d+th root/, `freq ${freq}: ${r.method}`);
  }
});

test('nominal-effective: a negative effective rate is described the right way round, and never as "1 + -x"', () => {
  const r = run('nominal-effective', { quote: 'effective', rate: -0.2, m: '12', loan: 0 });
  const note = r.notes.find((n) => /a month:/.test(n.text));
  // (1 − 20%)^(1/12) − 1 by twelve explicit multiplications' inverse: bisect x^12 = 0.8.
  let lo = 0; let hi = 1;
  for (let k = 0; k < 200; k++) { const mid = (lo + hi) / 2; let p = 1; for (let j = 0; j < 12; j++) p *= mid; if (p < 0.8) lo = mid; else hi = mid; }
  assert.ok(Math.abs(parsePct(note.text) - (lo - 1)) <= 0.0000006, note.text);
  assert.match(note.text, /1 − 20,00%/);
  assert.match(note.text, /further below zero than a twelfth/);
  assert.doesNotMatch(allStrings(r).join(' '), /\+ -/);
});

test('nominal-effective: at a zero prime the two readings agree, and the note does not call R 0 "too little"', () => {
  const r = run('nominal-effective', {}, {}, 'real', withOverrides({ 'rates.prime': 0 }));
  const trap = r.notes.find((x) => /bond/.test(x.text));
  assert.match(trap.text, /the same to the cent/);
  assert.doesNotMatch(trap.text, /too little|too much/);
});

test('nominal-effective: an example bond too large to print costs the example, not the conversion', () => {
  const r = run('nominal-effective', { loan: 1e14 });
  assertIsAnswer(r, 'nominal-effective, R100 trillion bond');
  assert.equal(r.headline, run('nominal-effective').headline);
  assert.ok(r.notes.some((n) => /too large to state in rands/.test(n.text)));
  assert.doesNotMatch(r.sentence, /bond/);
});

test('force-of-interest: a force too negative to state is refused in plain English, and 1 − x is written as such', () => {
  const r = run('force-of-interest', { dir: 'd2i', rate: -40 });
  assert.ok(r.refusal, 'refused');
  assert.doesNotMatch(r.refusal.reason, LIB_VOICE);
  assert.match(r.refusal.reason, /too close to nothing/);
  const neg = run('force-of-interest', { dir: 'i2d', rate: -0.2 });
  assert.ok(neg.notes.some((n) => n.text.includes('(1 − 20,0000%)')), neg.notes[0].text);
});

test('pv-fv: with no growth, the other timing is "the same", not "R 0 more"', () => {
  const r = run('pv-fv', { freq: '1', years: 1 }, { ret: 0, fee: 0, inf: 0 });
  const note = r.notes.find((n) => /instead/.test(n.text));
  assert.match(note.text, /the same to the rand/);
  assert.doesNotMatch(note.text, /R 0 (more|less)/);
});

test('growing-annuity: a falling income "takes off" value, never "adds -R", and the strip names the return it moves', () => {
  const r = run('growing-annuity', {}, { iesc: -0.05 });
  const note = r.notes.find((n) => /A level/.test(n.text));
  assert.match(note.text, /takes off R/);
  assert.doesNotMatch(note.text, /adds -R/);
  const labels = run('growing-annuity').sensitivity.cells.filter((c) => c.set && c.set.key === 'ret2').map((c) => c.k);
  assert.ok(labels.length === 2 && labels.every((k) => /^Return in retirement /.test(k)), labels.join(', '));
});

test('npv-irr: all-zero cashflows are called zero, not "money out"', () => {
  const r = run('npv-irr', { flows: '0, 0, 0' });
  const note = r.notes.find((n) => /Every cashflow/.test(n.text));
  assert.match(note.text, /Every cashflow is zero/);
  assert.doesNotMatch(note.text, /money out/);
});

test('npv-irr: an NPV that prints as R 0 is break-even, not "positive"', () => {
  // -100 + 110.0004/1.1 = 0.00036
  const r = run('npv-irr', { flows: '-100, 110.0004', rate: 0.1, ppy: '1' });
  assert.equal(parseRand(r.headline), 0);
  assert.match(r.verdict.text, /^Break-even/);
});

test('npv-irr: the "your rate" mark is always inside the chart it marks', () => {
  for (const rate of [-0.6, -0.5, 0, 0.1, 1, 5]) {
    const r = run('npv-irr', { rate });
    if (r.refusal) continue;
    for (const ch of r.charts) {
      const xs = ch.x.values;
      for (const m of ch.marks || []) assert.ok(m.x >= xs[0] && m.x <= xs[xs.length - 1], `rate ${rate}: mark ${m.x} outside ${xs[0]}..${xs[xs.length - 1]}`);
    }
  }
  const low = run('npv-irr', { rate: -0.6 });
  assert.equal(low.charts[0].marks.length, 1, 'a rate below −50% still gets its mark');
});

test('parseCashflows: R on some space-separated items and not others is refused, not read as more cashflows', () => {
  for (const bad of ['-R150 500 R60 250 R70 750', 'R100 50', '-100 R50']) {
    const got = parseCashflows(bad);
    assert.equal(got.ok, false, `should refuse ${JSON.stringify(bad)}, got ${JSON.stringify(got)}`);
    assert.match(got.reason, /commas/);
  }
  assert.deepEqual(parseCashflows('-R150500 R60250 R70750'), { ok: true, flows: [-150500, 60250, 70750] });
  assert.deepEqual(parseCashflows('-R150 500, R60 250'), { ok: true, flows: [-150500, 60250] });
  assert.deepEqual(parseCashflows('-R100, 50'), { ok: true, flows: [-100, 50] });
});

test('doubling-time: a tiny positive rate is never printed as 0,00% beside a finite doubling time', () => {
  const r = run('doubling-time', { rate: 1e-7 });
  assertIsAnswer(r, 'doubling-time at 0.00001%');
  assert.doesNotMatch(r.unit, /\b0,00%/);
  assert.match(r.unit, /0,00001%/);
  assert.ok(Math.abs(Number(r.headline.replace(/\s/g, '').replace(',', '.')) - Math.log(2) / 1e-7) / (Math.log(2) / 1e-7) < 1e-6);
});

/* ── 5. hygiene ──────────────────────────────────────────────────────── */

test('the source imports only lib modules and common.js, and never touches the page', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0);
  for (const spec of imports) {
    assert.ok(/^\.\.\/\.\.\/lib\/[a-z]+\.js$/.test(spec) || spec === './common.js', `forbidden import ${spec}`);
  }
  assert.doesNotMatch(src, /(store|dom|card|calcpage)\.js/);
  assert.doesNotMatch(src, /\bdocument\b/);
  assert.doesNotMatch(src, /\bwindow\b/);
  assert.ok(!src.includes('import' + '('), 'no dynamic import');
});

test('the source is inside the inliner dialect', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8').replace(/\r\n/g, '\n');
  const mod = transformModule('src/ui/calcs/conversions.js', src);
  assert.ok(mod.exportNames.includes('CALCULATORS'));
});

test('no statutory or published figure is written into the source', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  for (const literal of ['0.105', '10.5', '550000', '0.275', '430000', '0.175', '360000', '0.0775']) {
    assert.ok(!src.includes(literal), `hardcoded figure ${literal}`);
  }
});

test('every compute() is fast on its defaults', () => {
  for (const c of CALCULATORS) {
    const vals = defaultsOf(c);
    const g = globalsFor(c);
    const t0 = performance.now();
    c.compute(vals, g, { view: 'real', set: SET });
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${c.id} took ${ms.toFixed(1)} ms`);
  }
});
