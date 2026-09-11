// The net under the whole UI layer.
//
// The lib refuses rather than guesses — a bare number as an annual rate, a
// missing timing, a missing escalation frequency. So the likeliest bug in this
// app is not bad maths, it is a calculator passing the wrong shape and getting
// a refusal on its OWN DEFAULTS. That would render as a refusal card on a cold
// load and no unit test of the lib would ever see it. This file runs every
// calculator, across every group, the way the page will.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL, CALCULATORS, GROUP_ORDER, validateRegistry, search, findCalc } from '../src/ui/registry.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides, ASSUMPTIONS, value as registryValue } from '../src/lib/assumptions.js';
import { computePlan, PLAN_INPUTS, PLAN_GLOBALS, incomeToday, contributionsToday } from '../src/ui/plan.js';

const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);

function defaultsOf(calc) {
  const vals = {};
  for (const i of calc.inputs) vals[i.key] = i.dflt;
  const all = defaultGlobals();
  const globals = {};
  for (const k of calc.uses) globals[k] = all[k];
  return { vals, globals };
}

test('the registry is valid: unique ids, known groups, a compute() on every calculator', () => {
  assert.equal(validateRegistry(), true);
  assert.ok(CALCULATORS.length >= 45, `expected the full catalogue, found ${CALCULATORS.length}`);
});

test('every group has calculators in it', () => {
  for (const g of GROUP_ORDER) {
    assert.ok(ALL.some((c) => c.group === g), `group ${g} is empty`);
  }
});

test('every descriptor declares real globals and well-formed inputs', () => {
  for (const c of CALCULATORS) {
    assert.ok(Array.isArray(c.uses), `${c.id}: uses`);
    for (const k of c.uses) assert.ok(GLOBAL_KEYS.has(k), `${c.id}: unknown global ${k}`);
    assert.ok(Array.isArray(c.inputs), `${c.id}: inputs`);
    const keys = new Set();
    for (const i of c.inputs) {
      assert.ok(KINDS.has(i.kind), `${c.id}.${i.key}: kind ${i.kind}`);
      assert.ok(!keys.has(i.key), `${c.id}: duplicate input ${i.key}`);
      assert.ok(!GLOBAL_KEYS.has(i.key), `${c.id}.${i.key}: an input may not shadow a global's URL key`);
      assert.ok(!i.key.startsWith('a.') && i.key !== 'v' && i.key !== 'view', `${c.id}.${i.key}: reserved URL key`);
      keys.add(i.key);
      assert.ok(i.dflt !== undefined, `${c.id}.${i.key}: no default`);
      if (i.kind === 'enum') {
        assert.ok(i.options.some(([v]) => v === i.dflt), `${c.id}.${i.key}: default is not an option`);
      }
    }
  }
});

for (const view of ['real', 'nom']) {
  test(`every calculator answers on its own defaults (${view} view)`, () => {
    const set = withOverrides({});
    const failures = [];
    for (const c of CALCULATORS) {
      const { vals, globals } = defaultsOf(c);
      try {
        const r = c.compute(vals, globals, { view, set });
        if (!r) failures.push(`${c.id}: returned nothing`);
        else if (r.refusal) failures.push(`${c.id}: refused its own defaults — ${r.refusal.reason}`);
        else if (typeof r.headline !== 'string' || !r.headline.trim()) failures.push(`${c.id}: no headline`);
        else if (typeof r.unit !== 'string' || !r.unit.trim()) failures.push(`${c.id}: headline has no basis (unit)`);
        else if (/NaN|undefined|Infinity/.test(r.headline)) failures.push(`${c.id}: headline "${r.headline}"`);
      } catch (err) {
        failures.push(`${c.id}: threw ${err && err.name}: ${err && (err.reason || err.message)}`);
      }
    }
    // Every failure is listed, never counted: a count hides which one broke.
    assert.deepEqual(failures, []);
  });
}

test('no calculator leaks NaN or undefined into any string it renders', () => {
  const set = withOverrides({});
  const failures = [];
  for (const c of CALCULATORS) {
    const { vals, globals } = defaultsOf(c);
    let r;
    try { r = c.compute(vals, globals, { view: 'real', set }); } catch { continue; }
    if (!r || r.refusal) continue;
    const texts = [r.headline, r.unit, r.secondary, r.sentence, r.label, r.method,
      ...(r.notes || []).map((n) => n.text), ...(r.basis || []).map((b) => `${b.k} ${b.v}`)];
    if (r.table) for (const row of r.table.rows) texts.push(...row.map(String));
    for (const t of texts) {
      if (typeof t === 'string' && /\bNaN\b|\bundefined\b|\[object Object\]/.test(t)) {
        failures.push(`${c.id}: "${t.slice(0, 100)}"`);
        break;
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('a default drawn from the registry names its record, and ships that record\'s value', () => {
  // dfltFrom is how an edit in the assumptions drawer reaches a calculator's
  // input. A typo in the id would silently fall back to the shipped default,
  // so the drawer edit would do nothing and no other test would notice.
  const ids = new Set(ASSUMPTIONS.map((r) => r.id));
  const tagged = [];
  for (const c of CALCULATORS) {
    for (const i of c.inputs) {
      if (!i.dfltFrom) continue;
      tagged.push(`${c.id}.${i.key}`);
      assert.ok(ids.has(i.dfltFrom), `${c.id}.${i.key}: dfltFrom names no record: ${i.dfltFrom}`);
      assert.equal(i.dflt, registryValue(i.dfltFrom), `${c.id}.${i.key}: dflt is not the record's shipped value`);
    }
  }
  assert.ok(tagged.length >= 3, `expected the registry-derived defaults to be tagged, found ${tagged.join(', ') || 'none'}`);
});

test('search finds calculators by what people actually type', () => {
  assert.ok(findCalc('retire'));
  assert.ok(search('bond').some((c) => c.group === 'g-debt'), 'bond');
  assert.ok(search('tax').some((c) => c.group === 'g-tax'), 'tax');
  assert.ok(search('annuity').length > 0, 'annuity');
  assert.ok(search('inflation').length > 0, 'inflation');
  assert.deepEqual(search('zzqqxx'), []);
});

test('the plan answers the user\'s first question: R20 000 a month for 20 years, in today\'s money', () => {
  const v = { age: 35, pot: 0, mon: 20000, yrs: 20, dyrs: 30, shape: 'level', tim: 'advance', ret: 0.09, ret2: 0.08, inf: 0.045, fee: 0, iesc: 0.045 };
  const plan = computePlan(v);
  assert.equal(plan.contributionsError, undefined);

  // Independent: explicit month-by-month summation, nothing from src/lib.
  const i = Math.pow(1.09, 1 / 12) - 1;
  let fv = 0;
  for (let m = 0; m < 240; m++) fv = (fv + 20000) * (1 + i); // paid at the start of each month
  const today = fv / Math.pow(1.045, 20);
  assert.ok(Math.abs(contributionsToday(plan) - today) < 0.01, `${contributionsToday(plan)} vs ${today}`);
});

test('the plan answers the user\'s second question, and the income exhausts the pot exactly', () => {
  const v = { age: 35, pot: 250000, mon: 20000, yrs: 20, dyrs: 30, shape: 'level', tim: 'advance', ret: 0.09, ret2: 0.08, inf: 0.045, fee: 0, iesc: 0.045 };
  const plan = computePlan(v);
  assert.equal(plan.payoutError, undefined);
  const inc = plan.payout.payout.income;
  const pot = plan.payout.accumulation.potNominalAtRetirement.rands;

  // Independent: pay the stated income month by month, stepping annually at the
  // stated escalation, from the stated pot at the stated return. It must reach
  // zero at the end of the term — that is what "a 30-year drawdown" means.
  const j = Math.pow(1.08, 1 / 12) - 1;
  let bal = pot;
  let pay = inc.firstPayment.nominal.rands;
  // The quoted first payment is rounded to the cent, so paying it for 360
  // months cannot land on exactly zero. The honest tolerance is the most that
  // half a cent on the first payment can grow to: half a cent on every payment,
  // escalated like the payments and accumulated to the end of the term.
  let bound = 0;
  let step = 0.005;
  for (let m = 0; m < 360; m++) {
    if (m > 0 && m % 12 === 0) { pay *= 1.045; step *= 1.045; }
    bal = (bal - pay) * (1 + j);
    bound += step * Math.pow(1 + j, 360 - m);
  }
  assert.ok(Math.abs(bal) <= bound, `pot left at the end of the term: R${bal.toFixed(2)}, rounding can explain R${bound.toFixed(2)}`);
  assert.ok(incomeToday(plan) > 0);
});

test('the plan inputs do not collide with global URL keys', () => {
  for (const i of PLAN_INPUTS) assert.ok(!GLOBAL_KEYS.has(i.key), i.key);
  for (const k of PLAN_GLOBALS) assert.ok(GLOBAL_KEYS.has(k), k);
});
