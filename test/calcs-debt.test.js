// Tests for src/ui/calcs/debt.js — the Debt group.
//
// What this file is for: the lib under these calculators is verified and
// strict, so the likeliest defect here is a BINDING — a rate passed untagged,
// a timing left out, a global read without being declared, a lib field that
// does not exist. Running every compute() on its defaults, in both views and
// on a spread of hostile inputs, catches that class; re-deriving four headlines
// from scratch catches the class where the binding is well-formed but wrong.
//
// The independent derivations never call the lib function the calculator
// calls. They sum the annuity term by term, walk the schedule in cents, or
// bisect an explicit present-value sum, and then compare against the STRING
// the card will show, formatted with the same formatter.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { CALCULATORS } from '../src/ui/calcs/debt.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides, value, get as assumptionRecord } from '../src/lib/assumptions.js';
import { extraPaymentEffect, instalment, DAY_COUNT } from '../src/lib/amortise.js';
import { nominalMonthly } from '../src/ui/calcs/common.js';
import { R, Rc, P } from '../src/ui/calcs/common.js';
import { transformModule } from '../scripts/build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_PATH = join(HERE, '..', 'src', 'ui', 'calcs', 'debt.js');
const SRC = readFileSync(SRC_PATH, 'utf8').replace(/\r\n/g, '\n');

const EXPECTED_IDS = [
  'bond-repayment', 'amortisation', 'extra-payment', 'lump-prepayment', 'interest-only',
  'vehicle-balloon', 'true-cost-credit', 'bond-vs-invest', 'rate-basis',
];
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);
const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));
const SET = withOverrides({});
const PRIME = value('rates.prime', SET);

const byId = (id) => {
  const c = CALCULATORS.find((x) => x.id === id);
  assert.ok(c, `no calculator ${id}`);
  return c;
};

function defaultsOf(calc) {
  return Object.fromEntries(calc.inputs.map((i) => [i.key, i.dflt]));
}

/** ONLY the globals the calculator declared — an undeclared read comes back undefined. */
function globalsFor(calc, overrides) {
  const all = { ...defaultGlobals(), ...(overrides || {}) };
  return Object.fromEntries(calc.uses.map((k) => [k, all[k]]));
}

function run(calc, vals, opts) {
  const o = opts || {};
  return calc.compute({ ...defaultsOf(calc), ...(vals || {}) }, globalsFor(calc, o.globals), { view: o.view || 'real', set: o.set || SET });
}

const BAD_TEXT = /NaN|undefined|Infinity|\[object /;

/** Every string a card renders, so a binding bug cannot hide in a note. */
function strings(res) {
  const out = [res.label, res.headline, res.unit, res.secondary, res.sentence, res.method];
  if (res.verdict) out.push(res.verdict.text);
  for (const n of res.notes || []) out.push(n.text);
  for (const b of res.basis || []) out.push(b.k, b.v);
  for (const a of res.assumptions || []) out.push(a.label, a.value);
  if (res.table) {
    out.push(res.table.caption, ...res.table.columns);
    for (const r of res.table.rows) out.push(...r.map(String));
  }
  if (res.sensitivity) for (const c of res.sensitivity.cells) out.push(c.k, c.v);
  for (const ch of res.charts || []) {
    out.push(ch.caption);
    if (ch.desc) out.push(ch.desc);
    for (const s of ch.segments || []) out.push(s.label);
  }
  return out.filter((s) => s != null);
}

/** A Result the card can render, or a refusal. Throws on anything else. */
function assertAnswerShape(res, label) {
  assert.ok(res && typeof res === 'object', `${label}: compute returned ${res}`);
  if (res.refusal) {
    assert.equal(typeof res.refusal.title, 'string', `${label}: refusal has no title`);
    assert.ok(res.refusal.title.length > 0, `${label}: empty refusal title`);
    assert.equal(typeof res.refusal.reason, 'string', `${label}: refusal has no reason`);
    assert.ok(res.refusal.reason.length > 20, `${label}: refusal reason too terse: ${res.refusal.reason}`);
    assert.ok(!BAD_TEXT.test(res.refusal.reason), `${label}: refusal reason leaks ${res.refusal.reason}`);
    return 'refusal';
  }
  assert.equal(typeof res.headline, 'string', `${label}: headline is not a string`);
  assert.ok(res.headline.length > 0 && res.headline !== '—', `${label}: empty headline "${res.headline}"`);
  assert.equal(typeof res.unit, 'string', `${label}: unit is not a string`);
  assert.ok(res.unit.length > 0, `${label}: a number with no basis`);
  for (const s of strings(res)) {
    assert.equal(typeof s, 'string', `${label}: a non-string text field ${s}`);
    assert.ok(!BAD_TEXT.test(s), `${label}: text leaks a broken value: ${s}`);
  }
  // The prose a person reads (not the table or the what-if cells): a negative
  // rand under a label that says "you save" or "costs you" contradicts itself,
  // and "0 years 7 months" or "1 payments" reads as a glitch.
  const prose = [res.label, res.headline, res.unit, res.secondary, res.sentence,
    res.verdict && res.verdict.text, ...(res.notes || []).map((n) => n.text)].filter((s) => s != null);
  for (const s of prose) {
    assert.ok(!/[-−]\s?R\s?\d/.test(s), `${label}: a negative rand in prose: ${s}`);
    assert.ok(!/\b0 years\b/.test(s), `${label}: "0 years" in prose: ${s}`);
    assert.ok(!/\b1 (payments|months|instalments|years)\b/.test(s), `${label}: singular count with a plural noun: ${s}`);
  }
  for (const ch of res.charts || []) {
    if (ch.type === 'line') {
      for (const s of ch.series) {
        assert.equal(s.values.length, ch.x.values.length, `${label}: series ${s.key} length != x length`);
        for (const v of s.values) assert.ok(Number.isFinite(v), `${label}: series ${s.key} has ${v}`);
      }
      for (const x of ch.x.values) assert.ok(Number.isFinite(x), `${label}: x has ${x}`);
    } else {
      assert.equal(ch.type, 'split', `${label}: unknown chart type ${ch.type}`);
      for (const s of ch.segments) assert.ok(Number.isFinite(s.value) && s.value >= 0, `${label}: segment ${s.label} is ${s.value}`);
    }
  }
  if (res.table && res.table.finalRow != null) {
    assert.ok(res.table.finalRow >= 0 && res.table.finalRow < res.table.rows.length, `${label}: finalRow out of range`);
  }
  return 'result';
}

// ---------------------------------------------------------------------------
// the descriptors
// ---------------------------------------------------------------------------

test('the group is exactly the nine calculators asked for, with stable ids', () => {
  assert.deepEqual(CALCULATORS.map((c) => c.id).sort(), [...EXPECTED_IDS].sort());
  assert.equal(new Set(CALCULATORS.map((c) => c.id)).size, CALCULATORS.length, 'duplicate id');
});

for (const calc of CALCULATORS) {
  test(`descriptor: ${calc.id}`, () => {
    assert.match(calc.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, 'id must be kebab-case');
    assert.equal(calc.group, 'g-debt');
    assert.equal(typeof calc.title, 'string');
    assert.ok(calc.title.length > 0);
    assert.ok(!/^[A-Z][a-z]+( [a-z]+)?$/.test(calc.title), `title reads as a bare noun: ${calc.title}`);
    assert.equal(typeof calc.question, 'string');
    assert.ok(calc.question.length > 20);
    assert.ok(Array.isArray(calc.synonyms) && calc.synonyms.length > 0, 'synonyms are what people type');
    assert.ok(Array.isArray(calc.uses), 'uses must be an array');
    for (const k of calc.uses) assert.ok(GLOBAL_KEYS.has(k), `uses an unknown global: ${k}`);
    assert.ok(Array.isArray(calc.inputs) && calc.inputs.length > 0);
    assert.equal(typeof calc.compute, 'function');

    const keys = new Set();
    for (const i of calc.inputs) {
      assert.ok(i.key && !keys.has(i.key), `duplicate or missing input key ${i.key}`);
      keys.add(i.key);
      assert.ok(KINDS.has(i.kind), `${i.key}: invalid kind ${i.kind}`);
      assert.ok('dflt' in i && i.dflt !== undefined, `${i.key}: no dflt`);
      assert.equal(typeof i.label, 'string');
      if (i.kind === 'enum') {
        assert.ok(Array.isArray(i.options) && i.options.length > 0, `${i.key}: enum without options`);
        assert.ok(i.options.some(([v]) => v === i.dflt), `${i.key}: dflt ${i.dflt} is not an option`);
      } else if (i.kind === 'bool') {
        assert.equal(typeof i.dflt, 'boolean');
      } else {
        assert.ok(Number.isFinite(i.dflt), `${i.key}: dflt is not a finite number`);
        // calcpage clamps the PARSED value against min/max, and a pct parses to
        // a decimal — so a pct's bounds must be decimals too, or they never bind.
        if (i.min != null) assert.ok(i.dflt >= i.min, `${i.key}: dflt ${i.dflt} below min ${i.min}`);
        if (i.max != null) assert.ok(i.dflt <= i.max, `${i.key}: dflt ${i.dflt} above max ${i.max}`);
        if (i.kind === 'pct' && i.max != null) assert.ok(i.max <= 1, `${i.key}: pct max ${i.max} is not a decimal`);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// every compute on its defaults, both views
// ---------------------------------------------------------------------------

for (const calc of CALCULATORS) {
  for (const view of ['real', 'nom']) {
    test(`defaults answer, not refuse: ${calc.id} [${view}]`, () => {
      const res = run(calc, {}, { view });
      assert.ok(!res.refusal, `${calc.id} refused its own defaults: ${res.refusal && res.refusal.reason}`);
      assert.equal(assertAnswerShape(res, `${calc.id}/${view}`), 'result');
      assert.ok(typeof res.sentence === 'string' && /\byou\b/i.test(res.sentence), 'the sentence restates the inputs in the second person');
      assert.ok(Array.isArray(res.basis) && res.basis.length > 0, 'every projection carries a basis');
      assert.ok(typeof res.method === 'string' && res.method.length > 40, 'every projection states its method');
    });
  }
}

test('the view swaps real and nominal wherever money is projected', () => {
  for (const id of ['amortisation', 'extra-payment', 'lump-prepayment', 'interest-only']) {
    const real = run(byId(id), {}, { view: 'real' });
    const nom = run(byId(id), {}, { view: 'nom' });
    assert.match(real.unit, /today's money/, `${id}: the real headline must say so`);
    assert.match(nom.unit, /nominal/, `${id}: the nominal headline must say so`);
    assert.notEqual(real.headline, nom.headline, `${id}: the view changed nothing`);
    assert.match(real.secondary, /nominal/, `${id}: the real card must carry the nominal figure`);
    assert.match(nom.secondary, /today's money/, `${id}: the nominal card must carry the real figure`);
  }
  // Where the headline is contractual rather than projected, the projected
  // part is still ordered by the view.
  const vb = byId('vehicle-balloon');
  assert.match(run(vb, {}, { view: 'real' }).verdict.text, /^[^(]*in today's money \(/);
  assert.match(run(vb, {}, { view: 'nom' }).verdict.text, /^[^(]*nominal \(/);
});

test('every projection that rests on inflation carries a sensitivity strip', () => {
  for (const id of ['amortisation', 'extra-payment', 'lump-prepayment', 'interest-only']) {
    const res = run(byId(id));
    assert.ok(res.sensitivity && res.sensitivity.cells.length >= 3, `${id}: no sensitivity`);
    assert.ok(res.sensitivity.cells.some((c) => c.set && c.set.key === 'inf'), `${id}: the strip does not move inflation`);
  }
  const bvi = run(byId('bond-vs-invest'));
  assert.ok(bvi.sensitivity.cells.some((c) => c.set && c.set.key === 'ret'), 'bond-vs-invest: the strip must move the return');
});

// ---------------------------------------------------------------------------
// hostile inputs: a refusal or a Result, never a binding error
// ---------------------------------------------------------------------------

function perturbations(calc) {
  const zeros = {};
  const extremes = {};
  for (const i of calc.inputs) {
    if (i.kind === 'money') { zeros[i.key] = 0; extremes[i.key] = 1e9; }
    if (i.kind === 'num') { zeros[i.key] = 0; extremes[i.key] = i.max != null ? i.max : 1e4; }
    if (i.kind === 'pct') { zeros[i.key] = 0; extremes[i.key] = i.max != null ? i.max : 0.5; }
  }
  const out = [
    ['zeros', zeros, null],
    ['extremes', extremes, null],
    ['one-year term', { years: 1 }, null],
    ['half-year term', { years: 0.5 }, null],
    ['zero interest rate', { margin: -PRIME }, null],
    ['rate below zero', { margin: -PRIME - 0.02 }, null],
    ['negative real return', {}, { ret: -0.1, inf: 0.08, fee: 0 }],
    ['high inflation', {}, { inf: 0.3 }],
    ['deflation', {}, { inf: -0.03 }],
    ['fifty-year term', { years: 50 }, null],
    ['a term beyond 100 years', { years: 150 }, null],
    ['strings where numbers belong', { amount: 'lots', years: 'twenty' }, null],
  ];
  for (const i of calc.inputs) {
    if (i.kind === 'enum') for (const [v] of i.options) out.push([`${i.key}=${v}`, { [i.key]: v }, null]);
    if (i.kind === 'bool') out.push([`${i.key} flipped`, { [i.key]: !i.dflt }, null]);
  }
  return out;
}

for (const calc of CALCULATORS) {
  test(`hostile inputs never raise a binding error: ${calc.id}`, () => {
    let answered = 0;
    let refused = 0;
    for (const [label, vals, g] of perturbations(calc)) {
      for (const view of ['real', 'nom']) {
        let res;
        try {
          res = run(calc, vals, { view, globals: g });
        } catch (err) {
          assert.ok(
            !(err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError),
            `${calc.id} / ${label}: a binding bug, not a refusal — ${err && err.name}: ${err && err.message}`
          );
          assert.equal(typeof (err.reason || err.message), 'string', `${calc.id} / ${label}: an error with no reason`);
          refused += 1;
          continue;
        }
        if (assertAnswerShape(res, `${calc.id} / ${label} / ${view}`) === 'refusal') refused += 1;
        else answered += 1;
      }
    }
    assert.ok(answered > 0, `${calc.id}: every perturbation refused`);
    assert.ok(refused > 0, `${calc.id}: nothing refused — zeros and negative rates should`);
  });
}

// ---------------------------------------------------------------------------
// headlines re-derived independently
// ---------------------------------------------------------------------------

/** a(n) at rate i, summed term by term — no closed form, no lib. */
function annuitySum(i, n) {
  let s = 0;
  for (let t = 1; t <= n; t++) s += Math.pow(1 + i, -t);
  return s;
}

const round2 = (x) => Math.round(x * 100) / 100;

test('bond-repayment: the instalment is the principal over a term-by-term annuity sum', () => {
  const calc = byId('bond-repayment');
  for (const [amount, years, margin] of [[1500000, 20, 0], [800000, 10, 0.01], [2750000, 30, -0.005]]) {
    const i = (PRIME + margin) / 12;
    const pmt = amount / annuitySum(i, years * 12);
    const res = run(calc, { amount, years, margin });
    assert.equal(res.headline, Rc(round2(pmt)), `${amount} over ${years}y at prime${margin >= 0 ? '+' : ''}${margin}`);
  }
});

test('bond-repayment reads prime through ctx.set, not a constant', () => {
  const calc = byId('bond-repayment');
  const moved = withOverrides({ 'rates.prime': 0.12 });
  const pmt = 1500000 / annuitySum(0.12 / 12, 240);
  const res = run(calc, {}, { set: moved });
  assert.equal(res.headline, Rc(round2(pmt)));
  assert.notEqual(res.headline, run(calc).headline);
  const ledger = res.assumptions.find((a) => /Prime/.test(a.label));
  assert.ok(ledger && ledger.overridden === true, 'the ledger must mark a moved prime as yours');
});

test('amortisation: total interest re-walked in integer cents, and the final row is labelled', () => {
  const calc = byId('amortisation');
  const amount = 1500000;
  const n = 240;
  const i = PRIME / 12;
  const instCents = Math.round((amount / annuitySum(i, n)) * 100);
  let bal = amount * 100;
  let interest = 0;
  for (let t = 1; t <= n; t++) {
    const int = Math.round(bal * i);
    const payoff = bal + int;
    const pay = t === n || instCents >= payoff ? payoff : instCents;
    interest += int;
    bal = payoff - pay;
    if (bal === 0) break;
  }
  assert.equal(bal, 0);
  const res = run(calc, {}, { view: 'nom' });
  assert.equal(res.headline, Rc(interest / 100), 'nominal interest to the cent');
  assert.equal(res.table.rows.length, n);
  assert.equal(res.table.finalRow, n - 1);
  assert.match(res.table.rows[n - 1][0], /adjusted to clear the balance/);
  assert.equal(res.verdict.tone, 'ok', 'the schedule must reconcile to the cent');
});

test('extra-payment: the nominal saving matches a month-by-month simulation', () => {
  const calc = byId('extra-payment');
  for (const [extra, start] of [[2000, 1], [5000, 37]]) {
    const n = 240;
    const i = PRIME / 12;
    const amount = 1500000;
    const pmt = amount / annuitySum(i, n);
    let b = amount;
    let paid = 0;
    for (let t = 1; t <= 2000 && b > 1e-9; t++) {
      b *= 1 + i;
      const pay = Math.min(b, t < start ? pmt : pmt + extra);
      b -= pay;
      paid += pay;
    }
    const saved = pmt * n - paid;
    const res = run(calc, { extra, start }, { view: 'nom' });
    assert.ok(Math.abs(res.value - saved) < 0.01, `extra ${extra} from month ${start}: ${res.value} vs ${saved}`);
  }
});

test('vehicle-balloon: the instalment amortises only the principal less the discounted balloon', () => {
  const calc = byId('vehicle-balloon');
  for (const [amount, years, margin, pct] of [[400000, 5, 0.015, 0.3], [650000, 6, 0.02, 0.35], [300000, 4, 0, 0]]) {
    const n = years * 12;
    const i = (PRIME + margin) / 12;
    const balloon = amount * pct;
    const pmt = (amount - balloon * Math.pow(1 + i, -n)) / annuitySum(i, n);
    const res = run(calc, { amount, years, margin, balloonPct: pct });
    assert.equal(res.headline, Rc(round2(pmt)), `${amount}, ${n} months, balloon ${pct}`);
  }
});

test('true-cost-credit: the effective cost solves an explicit present-value sum', () => {
  const calc = byId('true-cost-credit');
  for (const financed of [true, false]) {
    const amount = 150000;
    const n = 60;
    const fee = 6000;
    const service = 69;
    const i = (PRIME + 0.06) / 12;
    const financedPrincipal = amount + (financed ? fee : 0);
    const inst = round2(financedPrincipal / annuitySum(i, n));
    const out = inst + service;
    const received = amount - (financed ? 0 : fee);
    const pv = (x) => {
      let s = 0;
      for (let t = 1; t <= n; t++) s += out * Math.pow(1 + x, -t);
      return s - received;
    };
    let lo = 1e-12;
    let hi = 1;
    for (let k = 0; k < 200; k++) { const m = (lo + hi) / 2; if (pv(m) > 0) lo = m; else hi = m; }
    const ear = Math.pow(1 + (lo + hi) / 2, 12) - 1;
    const res = run(calc, { financed });
    assert.ok(Math.abs(res.value - ear) < 1e-8, `financed=${financed}: ${res.value} vs ${ear}`);
    assert.equal(res.headline, P(ear));
  }
});

test('bond-vs-invest: the hurdle is EAR / (1 - marginal), the marginal read from the table by hand', () => {
  const calc = byId('bond-vs-invest');
  const rows = SET.tables[SET.taxYear].income;
  const tax = (x) => {
    const r = rows.find((row) => x > row.from && (row.to === null || x <= row.to));
    return r.base + r.rate * (x - r.from);
  };
  for (const income of [600000, 1000000, 2500000]) {
    // Well above the threshold, the rebate cancels in the difference.
    const m = (tax(income + 1000) - tax(income)) / 1000;
    const ear = Math.pow(1 + PRIME / 12, 12) - 1;
    const hurdle = ear / (1 - m);
    const res = run(calc, { income });
    assert.ok(Math.abs(res.value - hurdle) < 1e-9, `income ${income}: ${res.value} vs ${hurdle}`);
    assert.equal(res.headline, P(hurdle));
  }
  // A tax-free wrapper has no tax to gross up: the hurdle is the bond's EAR.
  const tfsa = run(calc, { wrapper: 'tfsa' });
  assert.ok(Math.abs(tfsa.value - (Math.pow(1 + PRIME / 12, 12) - 1)) < 1e-12);
});

test('bond-vs-invest compares against shares and dividends from the registry\'s own rates, and lets the lib refuse the RA', () => {
  const calc = byId('bond-vs-invest');
  const rows = SET.tables[SET.taxYear].income;
  const tax = (x) => {
    const r = rows.find((row) => x > row.from && (row.to === null || x <= row.to));
    return r.base + r.rate * (x - r.from);
  };
  const m = (tax(600000 + 1000) - tax(600000)) / 1000;
  const ear = Math.pow(1 + PRIME / 12, 12) - 1;
  // Shares: the tax drag is marginal x the inclusion rate, read from the registry, never typed here.
  const inclusion = value('cgt.inclusionRateIndividual', SET);
  const shares = run(calc, { wrapper: 'taxable_equity_cgt' });
  assert.ok(!shares.refusal, `shares refused: ${shares.refusal && shares.refusal.reason}`);
  assert.ok(Math.abs(shares.value - ear / (1 - m * inclusion)) < 1e-9, `${shares.value} vs ${ear / (1 - m * inclusion)}`);
  assert.ok(shares.assumptions.some((a) => /inclusion/i.test(a.label) && a.tier === 'law'), 'the inclusion rate is in the ledger');
  // Dividends: withholding at source, flat, from the registry.
  const dwt = value('dividends.withholdingRate', SET);
  const div = run(calc, { wrapper: 'dividends' });
  assert.ok(!div.refusal, `dividends refused: ${div.refusal && div.refusal.reason}`);
  assert.ok(Math.abs(div.value - ear / (1 - dwt)) < 1e-9, `${div.value} vs ${ear / (1 - dwt)}`);
  assert.ok(div.assumptions.some((a) => /dividends/i.test(a.label) && a.tier === 'law'), 'the withholding rate is in the ledger');
  // An edit to either record reaches the hurdle through ctx.set.
  const moved = withOverrides({ 'cgt.inclusionRateIndividual': 0.5 });
  const sharesMoved = run(calc, { wrapper: 'taxable_equity_cgt' }, { set: moved });
  assert.ok(Math.abs(sharesMoved.value - ear / (1 - m * 0.5)) < 1e-9);
  assert.ok(sharesMoved.assumptions.some((a) => a.overridden && /inclusion/i.test(a.label)), 'the edit is marked in the ledger');
  const ra = run(calc, { wrapper: 'retirement_annuity' });
  assert.ok(ra.refusal);
  assert.match(ra.refusal.reason, /two-computation/);
});

test('regression: no refusal text claims the registry lacks a record it holds', () => {
  // The two bond-vs-invest refusals used to say the registry "holds no record
  // of" the CGT inclusion rate and the dividends withholding rate. Both records
  // ship, so a refusal naming them absent would be a false statement about the
  // registry. Guard the source, and guard it against every record that exists.
  assert.ok(!/holds no record/i.test(SRC), 'a refusal still claims a record is absent');
  const claims = [...SRC.matchAll(/no record of ([a-zA-Z0-9.]+)/g)].map((x) => x[1]);
  for (const id of claims) assert.throws(() => value(id, SET), `refusal claims ${id} is absent, but the registry holds it`);
  for (const id of ['cgt.inclusionRateIndividual', 'dividends.withholdingRate']) {
    assert.ok(SRC.includes(`'${id}'`), `${id} is read through the active set`);
  }
});

test('lump-prepayment: shortening the term saves more than lowering the instalment', () => {
  const calc = byId('lump-prepayment');
  const sh = run(calc, { how: 'shorten_term' }, { view: 'nom' });
  const rd = run(calc, { how: 'reduce_instalment' }, { view: 'nom' });
  assert.ok(sh.value > rd.value, `${sh.value} vs ${rd.value}`);
  const settles = run(calc, { lump: 5000000 });
  assert.ok(settles.refusal, 'a lump above the balance settles the loan and must say so');
});

test('rate-basis: daily accrual costs more than the monthly quote basis', () => {
  const res = run(byId('rate-basis'));
  const j = PRIME;
  const daily = Math.pow(1 + j / 365, 365) - 1;
  assert.ok(Math.abs(res.value - daily) < 1e-12, `${res.value} vs ${daily}`);
  assert.ok(daily > Math.pow(1 + j / 12, 12) - 1);
  assert.equal(res.verdict.tone, 'warn', 'a positive rate leaves a shortfall on the final payment');
});

// ---------------------------------------------------------------------------
// regressions from the adversarial review
// ---------------------------------------------------------------------------

// Prime pinned, so these cases keep hitting the conditions they were found at
// even if the shipped prime moves.
const PINNED = withOverrides({ 'rates.prime': 0.105 });
const cpiM = (inf) => Math.pow(1 + inf, 1 / 12) - 1;
const disc = (c, t) => Math.pow(1 + c, -t);

/** Month-by-month float walk; returns the payments actually made. */
function walkPayments(balance, i, payAt) {
  const out = [];
  let b = balance;
  for (let t = 1; t <= 5000 && b > 1e-9; t++) {
    b *= 1 + i;
    const p = Math.min(b, payAt(t));
    b -= p;
    out.push(p);
  }
  return out;
}

test('regression: a loan the lib ends with a R0.00 payment is not quoted a month longer', () => {
  // The precondition, proven against the lib: at 15.5% over 420 months a zero
  // extra comes back as 421 periods with a final payment of R0.00.
  const rate = nominalMonthly(0.155);
  const q = instalment({ principal: 100000, annualRate: rate, paymentsPerYear: 12, n: 420, timing: 'arrear', dayCountBasis: DAY_COUNT.LEVEL_PERIODIC });
  const raw = extraPaymentEffect({ balance: 100000, annualRate: rate, paymentsPerYear: 12, remainingN: 420, contractualInstalment: q.instalmentExact, extraPerPeriod: 0, timing: 'arrear', dayCountBasis: DAY_COUNT.LEVEL_PERIODIC });
  assert.equal(raw.newTermPeriods, 421, 'the trap this test exists for is no longer present in the lib');
  assert.ok(raw.finalPayment < 0.005);

  const e = run(byId('extra-payment'), { balance: 100000, years: 35, margin: 0.05, extra: 0 }, { set: PINNED });
  assert.match(e.secondary, /no sooner, in month 420 instead of 420/);
  const io = run(byId('interest-only'), { amount: 100000, years: 35, margin: 0.05, ioYears: 0.5, after: 'extend' }, { set: PINNED });
  assert.match(io.secondary, /runs 6 months longer/);
  assert.match(io.verdict.text, /month 426 instead of month 420/);

  // And across a grid: with no extra, the quoted term is always the contract term.
  for (const years of [20, 30, 35, 40]) {
    for (const margin of [-0.01, 0, 0.02, 0.035, 0.05]) {
      for (const amount of [100000, 1500000, 2750000]) {
        const r = run(byId('extra-payment'), { balance: amount, years, margin, extra: 0 }, { set: PINNED });
        const n = years * 12;
        assert.match(r.secondary, new RegExp(`in month ${n} instead of ${n}\\b`), `${amount}/${years}/${margin}`);
      }
    }
  }
});

test('regression: the lump-prepayment term shortening matches a month-by-month walk', () => {
  for (const [balance, years, margin, lump] of [[1200000, 15, 0, 100000], [2000000, 25, 0.01, 500000], [300000, 2, 0, 50000]]) {
    const i = (PRIME + margin) / 12;
    const n = years * 12;
    const pmt = balance / annuitySum(i, n);
    const months = walkPayments(balance - lump, i, () => pmt).length;
    const res = run(byId('lump-prepayment'), { balance, years, margin, lump, how: 'shorten_term' });
    const row = res.table.rows.find((r) => r[0] === 'Payments left');
    assert.equal(row[2], String(months), `${balance}/${lump}`);
  }
});

test('regression: a saving that is negative in today\'s money is called a loss, not "you save -R"', () => {
  // Loan rate below CPI: a rand paid in now is worth more than the interest it saves later.
  const lump = run(byId('lump-prepayment'), { margin: -PRIME });
  assert.ok(lump.value < 0);
  assert.match(lump.label, /you lose$/);
  assert.equal(lump.headline, R(-lump.value));
  assert.ok(lump.notes.some((n) => n.tone === 'warn' && /below the .* inflation assumption/.test(n.text)));

  const extra = run(byId('extra-payment'), { margin: -0.08 });
  assert.ok(extra.value < 0);
  assert.match(extra.label, /worse off/);
  assert.equal(extra.headline, R(-extra.value));
  // Nominally the same extra still saves interest: the nominal view keeps "saves".
  const extraNom = run(byId('extra-payment'), { margin: -0.08 }, { view: 'nom' });
  assert.ok(extraNom.value > 0);
  assert.match(extraNom.label, /saves you/);

  const io = run(byId('interest-only'), { margin: -PRIME });
  assert.ok(io.value < 0);
  assert.match(io.label, /ahead by/);

  const vb = run(byId('vehicle-balloon'), { margin: -PRIME });
  assert.match(vb.verdict.text, /costs R[^(]*less in today's money/);
});

test('regression: today\'s-money headlines re-derived by discounting each payment at monthly CPI', () => {
  const inf = defaultGlobals().inf;
  const c = cpiM(inf);

  // amortisation: interest walked in cents, each month's charge discounted.
  {
    const i = PRIME / 12;
    const n = 240;
    const instCents = Math.round((1500000 / annuitySum(i, n)) * 100);
    let bal = 150000000;
    let real = 0;
    for (let t = 1; t <= n; t++) {
      const int = Math.round(bal * i);
      const payoff = bal + int;
      const pay = t === n || instCents >= payoff ? payoff : instCents;
      real += (int / 100) * disc(c, t);
      bal = payoff - pay;
      if (bal === 0) break;
    }
    const res = run(byId('amortisation'));
    assert.ok(Math.abs(res.value - real) < 1e-6, `amortisation ${res.value} vs ${real}`);
    assert.equal(res.headline, R(real));
  }

  // extra-payment: both payment streams walked, the difference discounted.
  for (const [extra, start] of [[2000, 1], [5000, 37]]) {
    const i = PRIME / 12;
    const n = 240;
    const pmt = 1500000 / annuitySum(i, n);
    const after = walkPayments(1500000, i, (t) => (t < start ? pmt : pmt + extra));
    let real = 0;
    for (let t = 1; t <= n; t++) real += (pmt - (after[t - 1] || 0)) * disc(c, t);
    const res = run(byId('extra-payment'), { extra, start });
    assert.ok(Math.abs(res.value - real) < 0.01, `extra ${extra}@${start}: ${res.value} vs ${real}`);
  }

  // lump-prepayment: both choices, net of the lump paid today.
  {
    const i = PRIME / 12;
    const n = 180;
    const pmt = 1200000 / annuitySum(i, n);
    const sh = walkPayments(1100000, i, () => pmt);
    const newPmt = 1100000 / annuitySum(i, n);
    let realSh = -100000;
    let realRd = -100000;
    for (let t = 1; t <= n; t++) {
      realSh += (pmt - (sh[t - 1] || 0)) * disc(c, t);
      realRd += (pmt - newPmt) * disc(c, t);
    }
    assert.ok(Math.abs(run(byId('lump-prepayment'), { how: 'shorten_term' }).value - realSh) < 0.01);
    assert.ok(Math.abs(run(byId('lump-prepayment'), { how: 'reduce_instalment' }).value - realRd) < 0.01);
  }

  // interest-only, both branches: nominal and today's money.
  for (const after of ['amortise', 'extend']) {
    const i = PRIME / 12;
    const n = 240;
    const ioN = 24;
    const noIo = 1500000 / annuitySum(i, n);
    const io = 1500000 * i;
    const pays = after === 'amortise'
      ? [...Array(ioN).fill(io), ...Array(n - ioN).fill(1500000 / annuitySum(i, n - ioN))]
      : [...Array(ioN).fill(io), ...walkPayments(1500000, i, () => noIo)];
    const nomExtra = pays.reduce((a, b) => a + b, 0) - noIo * n;
    let real = 0;
    for (let t = 1; t <= Math.max(n, pays.length); t++) real += ((pays[t - 1] || 0) - (t <= n ? noIo : 0)) * disc(c, t);
    const rr = run(byId('interest-only'), { after });
    const rn = run(byId('interest-only'), { after }, { view: 'nom' });
    assert.ok(Math.abs(rr.value - real) < 0.01, `io ${after} real ${rr.value} vs ${real}`);
    assert.ok(Math.abs(rn.value - nomExtra) < 0.01, `io ${after} nominal ${rn.value} vs ${nomExtra}`);
  }
});

test('regression: bond-vs-invest does not call a prime-linked return certain', () => {
  const res = run(byId('bond-vs-invest'));
  assert.ok(!/certain/i.test(res.secondary), res.secondary);
  assert.match(res.secondary, /as long as the rate holds/);
});

test('regression: the bond-vs-invest what-if strip moves in points, not a relative %', () => {
  // A let property against a TFSA puts the margin near zero, where a relative
  // change is meaningless (it read "▼ 210%" before).
  const res = run(byId('bond-vs-invest'), { use: 'let_property', wrapper: 'tfsa' });
  const fee = defaultGlobals().fee;
  for (const c of res.sensitivity.cells.filter((x) => !x.base)) {
    assert.match(c.delta, /^[▲▼] \d+[.,]\d{2} pts$/, `${c.k}: ${c.delta}`);
  }
  // d(margin)/d(return) = (1 - fee) for a tax-free wrapper: +1 point of return
  // moves the margin by (1 - fee) points.
  const up = res.sensitivity.cells.find((x) => x.set && x.set.key === 'ret' && x.set.value > defaultGlobals().ret);
  // (1 - fee) can sit on a rounding half (0.985), so compare the number, to
  // the two decimals shown, rather than a toFixed string.
  assert.ok(up.delta.startsWith('▲ '), up.delta);
  const shown = Number(up.delta.slice(2, -4).replace(',', '.'));
  assert.ok(Math.abs(shown - (1 - fee)) <= 0.005 + 1e-9, `${up.delta} vs ${(1 - fee)} pts`);
});

test('regression: the prime ledger row carries the registry\'s own doubt about prime', () => {
  const rec = assumptionRecord('rates.prime');
  const res = run(byId('bond-repayment'));
  const row = res.assumptions.find((a) => /Prime/.test(a.label));
  if (rec.confidence !== 'verified') assert.ok(row.label.includes(rec.confidence), row.label);
  assert.ok(row.label.includes(rec.asOf));
});

test('regression: true-cost-credit says what you actually receive when the fee is paid in cash', () => {
  const res = run(byId('true-cost-credit'), { financed: false });
  assert.ok(res.sentence.includes(`walk away with ${R(144000)}`), res.sentence);
  assert.ok(res.verdict.text.includes(`on the ${R(144000)} you actually receive`), res.verdict.text);
  const fin = run(byId('true-cost-credit'), { financed: true });
  assert.ok(fin.sentence.includes(`worked out on ${R(156000)}`), fin.sentence);
});

test('regression: short terms read as months, not "0 years"', () => {
  const r = run(byId('extra-payment'), { balance: 400000, years: 5, extra: 1000 });
  assert.match(r.secondary, /ends 7 months sooner/);
  const one = run(byId('amortisation'), { years: 1 / 12 }, { view: 'nom' });
  assert.match(one.unit, /over 1 payment$/);
});

// ---------------------------------------------------------------------------
// the source itself
// ---------------------------------------------------------------------------

test('debt.js is plain data: no DOM, no store, imports only lib and common', () => {
  assert.ok(!/from\s+'[^']*\b(store|dom|card|calcpage)\.js'/.test(SRC), 'imports a UI module');
  assert.ok(!/\bdocument\b/.test(SRC), 'mentions document');
  assert.ok(!/\bwindow\b/.test(SRC), 'mentions window');
  assert.ok(!SRC.includes('import' + '('), 'contains a dynamic-import token');
  for (const m of SRC.matchAll(/^import .* from '([^']+)';$/gm)) {
    assert.ok(/^\.\.\/\.\.\/lib\/[a-z]+\.js$/.test(m[1]) || m[1] === './common.js', `unexpected import ${m[1]}`);
  }
});

test('debt.js hardcodes no statutory figure', () => {
  const code = SRC.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  for (const figure of ['550000', '430000', '360000', '0.275', '0.175', '0.025', '0.105', '0.1075', '46000', '23800', '1207', '5250']) {
    assert.ok(!new RegExp(`(^|[^0-9.])${figure.replace('.', '\\.')}([^0-9]|$)`).test(code), `hardcodes ${figure}`);
  }
});

test('debt.js is in the inliner dialect', () => {
  const mod = transformModule('src/ui/calcs/debt.js', SRC);
  assert.ok(mod.exportNames.includes('CALCULATORS'));
});

test('every compute is fast at its defaults', () => {
  for (const calc of CALCULATORS) {
    const t0 = performance.now();
    run(calc);
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${calc.id} took ${ms.toFixed(1)} ms`);
  }
});
