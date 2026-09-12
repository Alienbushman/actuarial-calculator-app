// Tests for src/lib/invest.js - the wrapper engine.
//
// Three kinds, in descending order of worth:
//   1. GOLDENS from test/golden/invest.json, every expected figure hand-derived
//      in its `source` from a published table or a closed form, never from
//      running this module (the metadata test rejects self-referential sources).
//   2. INVARIANTS that hold for any input: every row reconciles on integers,
//      the three growth buckets sum exactly, nothing is taxed inside an RA or a
//      TFSA, deferral never loses to annual realisation, the flat exit identity,
//      the exact Fisher relation, the RA bracket ordering, and the equal-cash-
//      flow assertion the comparison rests on.
//   3. REFUSALS - every fork with no default, every out-of-scope question, and
//      the critique's named cases (TFSA excess, pre-55 horizon, vested
//      component, restriction period, escalation trigger, bond over-payment).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

import * as I from '../src/lib/invest.js';
import * as satax from '../src/lib/satax.js';
import * as registry from '../src/lib/assumptions.js';
import { annualEffective, annualNominal, realFromNominal } from '../src/lib/rates.js';
import { transformModule, ROOT } from '../scripts/build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'invest.json'), 'utf8'));

// ---------------------------------------------------------------------------
// Fixtures: the two bundles built through the two seams, from the golden file
// ---------------------------------------------------------------------------

const TAX = satax.taxDataFromAssumptions({ taxTable: golden.taxTable, values: golden.saTaxValues });
const ITD = I.investTaxDataFromAssumptions({ taxTable: golden.taxTable, values: golden.investValues });

/** A bundle with a few fixture values changed. */
function itdWith(overrides) {
  return I.investTaxDataFromAssumptions({ taxTable: golden.taxTable, values: { ...golden.investValues, ...overrides } });
}

function rehydrate(value) {
  if (Array.isArray(value)) return value.map(rehydrate);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === 'annualEffective') return annualEffective(value.annualEffective);
    if (keys.length === 1 && keys[0] === 'annualNominal') return annualNominal(...value.annualNominal);
    const out = {};
    for (const k of keys) out[k] = rehydrate(value[k]);
    return out;
  }
  if (value === '$taxData') return TAX;
  if (value === '$investTaxData') return ITD;
  if (value === '$taxTable') return golden.taxTable;
  if (value === '$investValues') return golden.investValues;
  return value;
}

function at(obj, path) {
  return path.split('.').reduce((acc, key) => (acc === undefined || acc === null ? undefined : acc[key]), obj);
}

function tolFor(tol, field) {
  if (typeof tol === 'number') return tol;
  if (tol && typeof tol === 'object') return tol[field] ?? tol.default ?? 0;
  return 0;
}

const POSITIONAL = { refuseOutOfScope: ['question'] };

function call(c) {
  const fn = I[c.fn];
  assert.equal(typeof fn, 'function', `invest exports no function named ${c.fn}`);
  const args = rehydrate(c.args);
  const order = POSITIONAL[c.fn];
  return order ? fn(...order.map((k) => args[k])) : fn(args);
}

test('golden cases replay exactly', async (t) => {
  assert.ok(golden.cases.length > 0);
  for (const c of golden.cases) {
    await t.test(`${c.id} (${c.fn})`, () => {
      if (c.expectThrows) {
        assert.throws(() => call(c), (err) => {
          const text = err.reason ?? err.message;
          assert.match(text, new RegExp(c.expectThrows), `${c.id}: refusal text did not match`);
          return true;
        });
        return;
      }
      const result = call(c);
      for (const [field, want] of Object.entries(c.expect)) {
        const got = at(result, field);
        const tol = tolFor(c.tol, field);
        if (typeof want === 'number') {
          assert.equal(typeof got, 'number', `${c.id}.${field}: expected a number, got ${JSON.stringify(got)}`);
          assert.ok(Math.abs(got - want) <= tol, `${c.id}.${field}: expected ${want} +/- ${tol}, got ${got} (out by ${got - want})`);
        } else {
          assert.deepEqual(got, want, `${c.id}.${field}`);
        }
      }
    });
  }
});

test('the golden file is well formed, sourced, and not self-referential', () => {
  const selfReferential = /our output|this code|the app|observed/i;
  const seen = new Set();
  for (const c of golden.cases) {
    for (const key of ['id', 'fn', 'args', 'expect', 'tol', 'unit', 'source', 'note']) {
      assert.ok(key in c, `golden ${c.id ?? '(unnamed)'} is missing "${key}"`);
    }
    assert.ok(!seen.has(c.id), `duplicate golden id ${c.id}`);
    seen.add(c.id);
    assert.ok(!selfReferential.test(c.source), `golden ${c.id} cites itself`);
    assert.ok(c.source.length > 60, `golden ${c.id} has a source too thin to check`);
  }
  const covered = new Set(golden.cases.map((c) => c.fn));
  const publicFns = Object.entries(I).filter(([, v]) => typeof v === 'function' && !/^[A-Z]/.test(v.name)).map(([n]) => n);
  for (const name of publicFns) assert.ok(covered.has(name), `no golden case exercises ${name}()`);
});

// ---------------------------------------------------------------------------
// The seam
// ---------------------------------------------------------------------------

test('every INVEST_ASSUMPTION_IDS entry exists in the registry and none overlaps satax', () => {
  for (const id of I.INVEST_ASSUMPTION_IDS) assert.doesNotThrow(() => registry.get(id), id);
  for (const id of I.INVEST_ASSUMPTION_IDS) assert.ok(!satax.ASSUMPTION_IDS.includes(id), `${id} is already satax's`);
  // The optional id was unsettled when the module was written; it is registered now (s64I, value 1),
  // and the seam still treats it as optional so a bundle without it refuses the endowment leg.
  assert.deepEqual([...I.INVEST_OPTIONAL_ASSUMPTION_IDS], ['endowment.dividendsTaxApplies']);
  assert.equal(registry.value('endowment.dividendsTaxApplies'), 1);
});

test('the bundle builds from the live registry; the endowment leg answers with the dividends flag and refuses without it', () => {
  const set = registry.withOverrides({});
  const table = registry.taxTable(set.taxYear, set.tables);
  const values = {};
  for (const id of [...I.INVEST_ASSUMPTION_IDS, ...I.INVEST_OPTIONAL_ASSUMPTION_IDS]) values[id] = set.values[id];
  const withFlag = I.investTaxDataFromAssumptions({ taxTable: table, values });
  assert.equal(withFlag.endowment.dividendsTaxApplies, 1);
  assert.doesNotThrow(() => I.endowmentPolicy({ plan: plan({ termYears: 5 }), market: market(), settlement: 'in_year', investTaxData: withFlag }));
  delete values['endowment.dividendsTaxApplies'];
  const live = I.investTaxDataFromAssumptions({ taxTable: table, values });
  assert.equal(live.endowment.dividendsTaxApplies, null);
  assert.equal(live.tfsa.lifetimeLimit, 500000);
  assert.equal(live.indexing.bracketsIndexedToCpi, 1);
  assert.ok(Array.isArray(live.transferDuty.brackets));
  assert.throws(
    () => I.endowmentPolicy({ plan: plan({ termYears: 5 }), market: market(), settlement: 'in_year', investTaxData: live }),
    (e) => e instanceof I.InvestRefusal && /endowment\.dividendsTaxApplies/.test(e.reason),
  );
});

test('the seam refuses a missing id, a bad flag, a two-pot split that does not sum to 1, and a lag out of range', () => {
  const { 'tfsa.annualLimit': _, ...missing } = golden.investValues;
  assert.throws(() => I.investTaxDataFromAssumptions({ taxTable: golden.taxTable, values: missing }), /tfsa\.annualLimit/);
  assert.throws(() => itdWith({ 's10c.exemptNonDeductedContributions': 2 }), /neither of its two settings/);
  assert.throws(() => itdWith({ 'twoPot.savingsShareOfContributions': 0.5 }), /two-pot shares do not sum to 1/);
  assert.throws(() => itdWith({ 'assumption.tax.refundLagMonths': 30 }), /0 to 24/);
  assert.throws(() => I.investTaxDataFromAssumptions({ taxTable: { ...golden.taxTable, rebates: {} }, values: golden.investValues }), /secondaryFromAge/);
});

// ---------------------------------------------------------------------------
// Helpers for the invariant sweeps
// ---------------------------------------------------------------------------

function plan(o = {}) {
  return { openingCents: 10000000, contributionCents: 300000, cashflow: 'level_nominal', timing: 'advance', termYears: 5, ...o };
}
function market(o = {}) {
  return { grossReturn: annualEffective(0.09), annualFee: 0.015, inflation: 0.045, returnMix: { interest: 0.25, dividend: 0.2, capitalGrowth: 0.55 }, ...o };
}
const TABLES = { basis: 'tables', taxableIncome: 600000, age: 40 };
const NONE = { interestExemptionShare: 0, cgtExclusionShare: 0 };

function assertRowsReconcile(rows, label) {
  assert.ok(rows.length > 0, `${label}: no rows`);
  let prevClosing = 0;
  for (const r of rows) {
    const growth = r.growthInterestCents + r.growthDividendCents + r.growthCapitalCents;
    const identity = r.openingCents + r.contributionsCents + r.lumpsCents - r.withdrawalsCents + growth - r.withheldCents - r.taxSettledCents;
    assert.equal(identity, r.closingCents, `${label} row ${r.year} does not reconcile`);
    assert.equal(r.openingCents, prevClosing, `${label} row ${r.year} does not open where the last closed`);
    for (const k of ['openingCents', 'contributionsCents', 'lumpsCents', 'growthInterestCents', 'growthDividendCents', 'growthCapitalCents', 'withheldCents', 'taxSettledCents', 'closingCents']) {
      assert.ok(Number.isSafeInteger(r[k]), `${label} row ${r.year}.${k} is not integer cents`);
    }
    prevClosing = r.closingCents;
  }
}

const SCENARIOS = [
  ['level advance', plan(), market()],
  ['level arrear', plan({ timing: 'arrear' }), market()],
  ['escalating annual steps', plan({ cashflow: 'escalating', escalation: 0.06, escalationFrequency: 'annual_steps' }), market()],
  ['escalating monthly steps', plan({ cashflow: 'escalating', escalation: 0.06, escalationFrequency: 'periodic_steps', termYears: 3 }), market()],
  ['aligned to a tax year ending in 4 months', plan({ monthsToTaxYearEnd: 4 }), market()],
  ['negative growth', plan({ termYears: 2 }), market({ grossReturn: annualEffective(-0.05) })],
  ['with lumps', plan({ extraLumps: [{ month: 7, cents: 500000 }, { month: 30, cents: 250000 }] }), market()],
];

test('every wrapper reconciles every row on integers, in both settlement conventions', () => {
  for (const [label, p, m] of SCENARIOS) {
    for (const settlement of ['in_year', 'lagged']) {
      for (const cgt of ['hold_to_end', 'annual']) {
        const d = I.discretionaryAccount({ plan: p, market: m, taxpayer: TABLES, allowances: { interestExemptionShare: 0.5, cgtExclusionShare: 0.5 }, cgtRealisation: cgt, settlement, taxData: TAX, investTaxData: ITD });
        assertRowsReconcile(d.rows, `discretionary ${label} ${settlement} ${cgt}`);
        assert.equal(d.reconciliation.exact, true);
      }
      const t = I.tfsaAccount({ plan: p, market: m, priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'penalty', settlement, taxpayer: TABLES, taxData: TAX, investTaxData: ITD });
      assertRowsReconcile(t.rows, `tfsa ${label} ${settlement}`);
      for (const refund of Object.values(I.REFUND)) {
        for (const reliefTiming of Object.values(I.RELIEF_TIMING)) {
          const r = I.retirementAnnuity({ plan: p, market: m, taxpayer: TABLES, refund, reliefTiming, excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, sideAccount: { allowances: NONE, cgtRealisation: 'hold_to_end' }, settlement, taxData: TAX, investTaxData: ITD });
          assertRowsReconcile(r.rows, `ra ${label} ${refund} ${reliefTiming} ${settlement}`);
          if (r.sideAccount) assertRowsReconcile(r.sideAccount.rows, `ra side ${label} ${refund}`);
        }
      }
      const e = I.endowmentPolicy({ plan: { ...p, termYears: Math.max(5, p.termYears) }, market: m, settlement, investTaxData: ITD });
      assertRowsReconcile(e.rows, `endowment ${label} ${settlement}`);
      const c = I.cashDeposit({ plan: { ...p, extraLumps: undefined }, depositRate: annualNominal(0.08, 12), inflation: 0.045, taxpayer: TABLES, allowances: { interestExemptionShare: 0.5 }, settlement, taxData: TAX, investTaxData: ITD });
      assertRowsReconcile(c.rows, `cash ${label} ${settlement}`);
      const b = I.bondPrepayment({ plan: p, bondRate: annualNominal(0.105, 12), inflation: 0.045, outstandingBalanceCents: 200000000, remainingTermMonths: 240, propertyUse: 'let_property', taxpayer: TABLES, settlement, taxData: TAX, investTaxData: ITD });
      assertRowsReconcile(b.rows, `bond ${label} ${settlement}`);
    }
  }
});

test('the three growth buckets sum exactly to the growth and the split follows the mix', () => {
  const d = I.discretionaryAccount({ plan: plan(), market: market(), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  const total = d.growth.interestCents + d.growth.dividendCents + d.growth.capitalCents;
  assert.equal(total, d.rows.reduce((a, r) => a + r.growthInterestCents + r.growthDividendCents + r.growthCapitalCents, 0));
  assert.ok(Math.abs(d.growth.interestCents / total - 0.25) < 1e-3);
  assert.ok(Math.abs(d.growth.dividendCents / total - 0.20) < 1e-3);
});

test('nothing is taxed inside an RA or a TFSA, and the buckets are still reported', () => {
  const r = I.retirementAnnuity({ plan: plan(), market: market(), taxpayer: TABLES, refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.deepEqual(r.taxesInsideFund, { interestCents: 0, dividendsCents: 0, cgtCents: 0 });
  assert.ok(r.growth.dividendCents > 0);
  for (const row of r.rows) { assert.equal(row.withheldCents, 0); assert.equal(row.taxSettledCents, 0); }
  const t = I.tfsaAccount({ plan: plan({ openingCents: 0, contributionCents: 300000 }), market: market(), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'refuse', settlement: 'in_year', taxpayer: TABLES, taxData: TAX, investTaxData: ITD });
  assert.equal(t.taxes.totalSettledCents, 0);
  assert.equal(t.penalty.totalCents, 0);
  assert.ok(t.wouldHaveBeenTaxed.interestCents > 0, 'the shadow computes what a taxable account would have paid');
  assert.equal(t.afterTaxValueCents, t.closingCents);
});

test('a TFSA within its limits beats the same money in a discretionary account (the restated invariant)', () => {
  const p = plan({ openingCents: 0, contributionCents: 300000, termYears: 10 });
  const t = I.tfsaAccount({ plan: p, market: market(), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'refuse', settlement: 'in_year', investTaxData: ITD });
  const d = I.discretionaryAccount({ plan: p, market: market(), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.ok(t.afterTaxValueTodaysMoneyCents > d.afterTaxValueTodaysMoneyCents);
  assert.equal(t.contributions.totalNominalCents, d.contributions.totalNominalCents);
});

test('the TFSA lifetime cap stays nominal under the indexing flag while the annual limit is indexed', () => {
  const indexed = itdWith({ 'assumption.tax.bracketsIndexedToCpi': 1 });
  const p = plan({ openingCents: 0, contributionCents: 383333, termYears: 30 });
  const t = I.tfsaAccount({ plan: p, market: market(), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'penalty', settlement: 'in_year', investTaxData: indexed });
  assert.equal(t.limits.lifetimeLimitCents, 50000000);
  assert.equal(t.limits.lifetimeCapIndexed, false);
  assert.equal(t.limits.annualLimitIndexed, true);
  assert.ok(t.limits.yearLifetimeCapReached !== null && t.limits.yearLifetimeCapReached <= 11, 'R46 000 a year hits R500 000 nominal inside eleven years');
  assert.ok(t.penalty.byYear.every((y) => y.cause === 'lifetime'), 'the indexed annual limit never binds; the nominal lifetime cap does');
  const opted = I.tfsaAccount({ plan: p, market: market(), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'penalty', lifetimeCapIndexed: true, settlement: 'in_year', investTaxData: indexed });
  assert.ok(opted.penalty.totalCents < t.penalty.totalCents, 'only an explicit switch indexes the lifetime cap');
});

test('deferral never loses: hold-to-end after-tax value >= annual realisation for positive growth', () => {
  for (const tp of [TABLES, { basis: 'flat', rate: 0.45 }]) {
    const hold = I.discretionaryAccount({ plan: plan({ termYears: 15 }), market: market(), taxpayer: tp, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
    const annual = I.discretionaryAccount({ plan: plan({ termYears: 15 }), market: market(), taxpayer: tp, allowances: NONE, cgtRealisation: 'annual', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
    assert.ok(hold.afterTaxValueCents >= annual.afterTaxValueCents);
    assert.equal(annual.deferredCgtCents, 0);
    assert.ok(hold.deferredCgtCents > 0);
  }
});

test('DWT is withheld at source each month and never exceeds the withholding rate on gross local dividends', () => {
  const d = I.discretionaryAccount({ plan: plan(), market: market({ returnMix: { interest: 0, dividend: 1, capitalGrowth: 0 }, dividendSplit: { foreign: 0, reit: 0 } }), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.ok(Math.abs(d.taxes.dividendsWithholdingCents - 0.2 * d.growth.dividendCents) <= d.rows.length * 12);
  assert.equal(d.taxes.interestCents, 0);
  assert.equal(d.taxes.reitCents, 0);
  assert.equal(d.taxes.foreignDividendsCents, 0);
});

test('with zero inflation the indexed and nominal readings agree exactly; with inflation the exemption holds its real value', () => {
  const a = itdWith({ 'assumption.tax.bracketsIndexedToCpi': 1 });
  const b = itdWith({ 'assumption.tax.bracketsIndexedToCpi': 0 });
  const m = market({ inflation: 0 });
  const x = I.discretionaryAccount({ plan: plan(), market: m, taxpayer: TABLES, allowances: { interestExemptionShare: 1, cgtExclusionShare: 1 }, cgtRealisation: 'annual', settlement: 'in_year', taxData: TAX, investTaxData: a });
  const y = I.discretionaryAccount({ plan: plan(), market: m, taxpayer: TABLES, allowances: { interestExemptionShare: 1, cgtExclusionShare: 1 }, cgtRealisation: 'annual', settlement: 'in_year', taxData: TAX, investTaxData: b });
  assert.equal(x.closingCents, y.closingCents);
  // Indexed: the year-1 exemption is R23 800 x 1.045 in nominal cents (interest is plentiful here).
  const z = I.discretionaryAccount({ plan: plan({ openingCents: 200000000 }), market: market({ returnMix: { interest: 1, dividend: 0, capitalGrowth: 0 } }), taxpayer: TABLES, allowances: { interestExemptionShare: 1, cgtExclusionShare: 0 }, cgtRealisation: 'annual', settlement: 'in_year', taxData: TAX, investTaxData: a });
  assert.equal(z.rows[0].exemptionCreditedCents, Math.round(2380000 * 1.045));
  assert.equal(z.basis.bracketsIndexedToCpi, 1);
});

test('the exemption steps to the 65+ figure in the year the taxpayer turns 65, read from the table', () => {
  const d = I.discretionaryAccount({ plan: plan({ openingCents: 200000000, termYears: 3 }), market: market({ inflation: 0, returnMix: { interest: 1, dividend: 0, capitalGrowth: 0 } }), taxpayer: { basis: 'tables', taxableIncome: 600000, age: 63 }, allowances: { interestExemptionShare: 1, cgtExclusionShare: 0 }, cgtRealisation: 'annual', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.deepEqual(d.rows.map((r) => r.exemptionCreditedCents), [2380000, 2380000, 3450000]);
});

test('the plan-year convention is stamped, and an aligned plan carries a partial first year', () => {
  const d = I.discretionaryAccount({ plan: plan(), market: market(), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.equal(d.basis.yearConvention, I.YEAR_CONVENTION.PLAN_YEAR_EQUALS_TAX_YEAR);
  assert.equal(d.rows.length, 5);
  const e = I.discretionaryAccount({ plan: plan({ monthsToTaxYearEnd: 3 }), market: market(), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.equal(e.basis.yearConvention, I.YEAR_CONVENTION.ALIGNED_TO_TAX_YEAR);
  assert.equal(e.rows.length, 6);
  assert.deepEqual([e.rows[0].fromMonth, e.rows[0].toMonth, e.rows[1].fromMonth, e.rows[5].toMonth], [1, 3, 4, 60]);
});

test('the flat exit identity holds for any rate and horizon, and the bracket is ordered', () => {
  for (const rate of [0, 0.18, 0.26, 0.45]) {
    for (const horizon of [5, 20, 40]) {
      const x = I.retirementExit({ fundCents: 300000000, savingsComponentCents: 100000000, retirementComponentCents: 200000000, cashElection: 'max', postRetirement: { basis: 'flat', rate, horizonYears: horizon, realRate: 0.02 }, yearsToRetirement: 10, inflation: 0.045, taxData: TAX, investTaxData: ITD });
      assert.equal(x.annuity.afterTaxValueCents, 200000000 - Math.round(200000000 * rate));
      assert.ok(x.bracket.lowerAfterTaxCashOnlyCents <= x.bracket.upperWealthEquivalentCents);
      assert.equal(x.headline, 'bracket');
      assert.ok(!('value' in x), 'no single value is reported');
      assert.equal(x.wealthEquivalentTodaysMoneyCents, Math.round(x.wealthEquivalentCents / Math.pow(1.045, 10)));
    }
  }
});

test('the exit refuses a vested component, a mismatched split, an over-election and a missing basis', () => {
  const base = { fundCents: 120000000, savingsComponentCents: 40000000, retirementComponentCents: 80000000, cashElection: 'max', postRetirement: { basis: 'flat', rate: 0.18 }, yearsToRetirement: 0, inflation: 0, taxData: TAX, investTaxData: ITD };
  assert.throws(() => I.retirementExit({ ...base, vestedCents: 1 }), /vested component/);
  assert.throws(() => I.retirementExit({ ...base, savingsComponentCents: 40000001 }), /do not add up/);
  assert.throws(() => I.retirementExit({ ...base, cashElection: { cashCents: 40000001 } }), /exceeds the/);
  assert.throws(() => I.retirementExit({ ...base, postRetirement: {} }), /postRetirement\.basis/);
  // De minimis: a retirement component at or below the threshold may be cash.
  const small = I.retirementExit({ ...base, fundCents: 45000000, savingsComponentCents: 15000000, retirementComponentCents: 30000000 });
  assert.equal(small.components.deMinimisAppliesToRetirementComponent, true);
  assert.equal(small.cash.availableCents, 45000000);
  // s10C off: nothing is sheltered.
  const off = I.retirementExit({ ...base, fundCents: 210000000, savingsComponentCents: 70000000, retirementComponentCents: 140000000, nonDeductedContributionsCents: 10000000, investTaxData: itdWith({ 's10c.exemptNonDeductedContributions': 0 }) });
  assert.equal(off.cash.s10cSetOffCents, 0);
  assert.equal(off.cash.lumpSumTaxCents, 2700000);
});

test('the RA refund forks are ordered: reinvest_ra >= spent on both bounds, and the refund never enters the fund when spent', () => {
  const base = { plan: plan({ termYears: 20 }), market: market(), taxpayer: { basis: 'tables', taxableIncome: 600000, age: 35 }, reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, settlement: 'in_year', taxData: TAX, investTaxData: ITD };
  const spent = I.retirementAnnuity({ ...base, refund: 'spent' });
  const ra = I.retirementAnnuity({ ...base, refund: 'reinvest_ra' });
  const disc = I.retirementAnnuity({ ...base, refund: 'reinvest_discretionary', sideAccount: { allowances: NONE, cgtRealisation: 'hold_to_end' } });
  assert.ok(ra.fund.closingCents > spent.fund.closingCents);
  assert.equal(spent.refunds.reinvestedIntoRaCents, 0);
  assert.ok(spent.refunds.returnedToInvestorCents > 0);
  assert.equal(spent.sideAccount, null);
  assert.equal(disc.fund.closingCents, spent.fund.closingCents, 'a refund reinvested outside leaves the fund as it was');
  assert.ok(disc.sideAccount.closingCents > 0);
  assert.equal(spent.fund.savingsComponentCents + spent.fund.retirementComponentCents, spent.fund.closingCents);
  assert.equal(spent.headline, 'fund.closingTodaysMoneyCents');
});

test('RA excess diverted to a side account keeps the relief and the cash flows identical', () => {
  const p = plan({ openingCents: 30000000, contributionCents: 0, termYears: 2 });
  const carry = I.retirementAnnuity({ plan: p, market: market({ inflation: 0 }), taxpayer: { basis: 'flat', rate: 0.41, taxableIncome: 600000, age: 40 }, refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  const divert = I.retirementAnnuity({ plan: p, market: market({ inflation: 0 }), taxpayer: { basis: 'flat', rate: 0.41, taxableIncome: 600000, age: 40 }, refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'divert_to_discretionary', otherRetirementContributionsCents: 0, sideAccount: { allowances: NONE, cgtRealisation: 'hold_to_end' }, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.equal(carry.relief.byYear[0].carriedOutCents, 13500000);
  assert.equal(divert.diverted.totalCents, 13500000);
  assert.equal(divert.relief.byYear[0].savingCents, carry.relief.byYear[0].savingCents);
  assert.equal(divert.relief.carriedForwardAtEndCents, 0);
  // The deductible R165 000 grows two years at the net-of-fee 9% x (1 - 1.5%).
  assert.ok(Math.abs(divert.fund.closingCents - 16500000 * Math.pow(1.09 * 0.985, 2)) <= 3);
  assert.equal(divert.contributions.totalNominalCents + divert.diverted.totalCents, 30000000);
});

test('the employer match lands on own contributions only, never on a recycled refund, and the own-cash identity holds under reinvest_ra', () => {
  const tp = { basis: 'flat', rate: 0.41, taxableIncome: 600000, age: 40 };
  const r = I.retirementAnnuity({ plan: plan({ openingCents: 10000000, contributionCents: 0, termYears: 2 }), market: market({ inflation: 0, grossReturn: annualEffective(0.10), annualFee: 0 }), taxpayer: tp, refund: 'reinvest_ra', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, employerMatchFraction: 0.5, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  // Own R100 000 + match R50 000 = R150 000 in year 1; relief 0.41 x (150 000 - 50 000) = 41 000 lands at month 12 with NO match on it.
  assert.equal(r.contributions.employerMatchCents, 5000000);
  assert.equal(r.contributions.reinvestedReliefCents, 4100000 + r.relief.byYear[1].savingCents);
  assert.equal(r.contributions.ownNominalCents, 10000000);
  assert.equal(r.contributions.totalNominalCents, 10000000 + 5000000 + r.contributions.reinvestedReliefCents);
  assert.equal(r.contributions.ownTodaysMoneyCents, 10000000);
  // In the comparison the identity is on OWN cash, so reinvest_ra does not break it.
  const c = I.compareWrappers({
    plan: plan({ openingCents: 0, contributionCents: 300000, termYears: 25 }), market: market(),
    taxpayer: { basis: 'tables', taxableIncome: 600000, age: 35 }, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', ageNow: 35,
    ra: { refund: 'reinvest_ra', reliefTiming: 'monthly_paye', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, employerMatchFraction: 0.5, exit: { postRetirement: { basis: 'flat', rate: 0.26 }, priors: {}, cashElection: 'max' } },
    tfsa: { priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'divert_to_discretionary' }, cash: { depositRate: annualNominal(0.08, 12) },
    taxData: TAX, investTaxData: ITD,
  });
  assert.equal(c.contributionsIdenticalAcrossLegs, true);
  assert.equal(c.legs.retirement_annuity.refused, null);
  assert.ok(c.legs.retirement_annuity.detail.contributions.totalNominalCents > c.legs.retirement_annuity.detail.contributions.ownNominalCents);
});

test('the TFSA shadow is fed the placed amounts, so it answers even at the lifetime cap', () => {
  const t = I.tfsaAccount({ plan: plan({ openingCents: 0, contributionCents: 383333, termYears: 20 }), market: market(), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'divert_to_discretionary', sideAccount: { taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end' }, taxpayer: TABLES, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.ok(t.limits.yearLifetimeCapReached !== null);
  assert.ok(t.wouldHaveBeenTaxed.interestCents > 0);
  assert.equal(t.contributions.totalNominalCents, t.limits.lifetimeUsedAtEndCents);
  assert.equal(t.contributions.totalNominalCents + t.diverted.totalCents, 383333 * 240);
});

test('other retirement contributions consume the s11F limit first', () => {
  const tp = { basis: 'flat', rate: 0.41, taxableIncome: 600000, age: 40 };
  const r = I.retirementAnnuity({ plan: plan({ openingCents: 10000000, contributionCents: 0, termYears: 1 }), market: market({ inflation: 0 }), taxpayer: tp, refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 12000000, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  // 165 000 limit less 120 000 other = 45 000 of the RA's 100 000 is deductible; 55 000 carries.
  assert.equal(r.relief.byYear[0].allowableCents, 4500000);
  assert.equal(r.relief.byYear[0].savingCents, 1845000);
  assert.equal(r.relief.byYear[0].carriedOutCents, 5500000);
});

test('the real rate is the exact Fisher relation on every basis block', () => {
  const d = I.discretionaryAccount({ plan: plan(), market: market(), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.equal(d.basis.realAnnualEffective, realFromNominal(d.basis.netAnnualEffective, 0.045));
  assert.ok(Math.abs(d.basis.netAnnualEffective - (1.09 * 0.985 - 1)) < 1e-12);
  assert.equal(d.closingTodaysMoneyCents, Math.round(d.closingCents / Math.pow(1.045, 5)));
});

test('compareWrappers: equal contributions, ordered brackets, caught refusals, stamps', () => {
  const input = {
    plan: plan({ openingCents: 10000000, contributionCents: 300000, termYears: 30 }),
    market: market(),
    taxpayer: { basis: 'tables', taxableIncome: 600000, age: 35 }, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', ageNow: 35,
    ra: { refund: 'reinvest_discretionary', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, exit: { postRetirement: { basis: 'tables', otherIncome: 0, age: 65, horizonYears: 25, realRate: 0.02 }, priors: {}, cashElection: 'max' } },
    tfsa: { priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 } },
    cash: { depositRate: annualNominal(0.08, 12) },
    // A bond with ten years still to run after the horizon, so the prepayments never settle it.
    bond: { bondRate: annualNominal(0.105, 12), outstandingBalanceCents: 5000000000, remainingTermMonths: 480, propertyUse: 'primary_residence' },
    taxData: TAX, investTaxData: ITD,
  };
  const c = I.compareWrappers(input);
  assert.deepEqual(c.refusedLegs.map((r) => r.wrapper), ['tfsa'], 'R100 000 up front breaches the TFSA and is refused, not penalised');
  assert.equal(c.contributionsIdenticalAcrossLegs, true);
  for (const [w, l] of Object.entries(c.legs)) {
    if (l.refused) continue;
    assert.equal(l.detail.contributions.ownTodaysMoneyCents, c.contributedTodaysMoneyCents, w);
    assert.ok(l.value.afterTaxValueTodaysMoneyCents.lower <= l.value.afterTaxValueTodaysMoneyCents.upper, w);
    assert.equal(l.sharedAssumptions.sameGrossReturnAcrossLegs, true);
  }
  assert.equal(c.legs.retirement_annuity.value.isBracket, true);
  assert.equal(c.legs.discretionary.value.isBracket, false);
  const ra = c.legs.retirement_annuity;
  assert.ok(ra.byRefundFork.reinvest_ra.value.afterTaxValueTodaysMoneyCents.upper >= ra.byRefundFork.spent.value.afterTaxValueTodaysMoneyCents.upper);
  assert.ok(ra.byRefundFork.spent.refundsReturnedTodaysMoneyCents > 0);
  for (const list of [c.ranking.byLowerBound, c.ranking.byUpperBound]) {
    for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].afterTaxValueTodaysMoneyCents >= list[i].afterTaxValueTodaysMoneyCents, 'ranking sorted descending');
  }
  assert.equal(c.sharedAssumptions.sameGrossReturn, true);
  assert.equal(c.sharedAssumptions.feeOverrides.endowment, 0.02);
  assert.equal(c.legs.endowment.detail.basis.annualFee, 0.02);
  assert.equal(c.sharedAssumptions.yearConvention, I.YEAR_CONVENTION.PLAN_YEAR_EQUALS_TAX_YEAR);
  // Diverting the TFSA excess makes the leg answer with identical cash flows.
  const d = I.compareWrappers({ ...input, tfsa: { priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'divert_to_discretionary' } });
  assert.equal(d.legs.tfsa.refused, null);
  // The two halves are deflated separately, so they may differ from the whole by a cent of rounding.
  assert.ok(Math.abs(d.legs.tfsa.detail.contributions.totalTodaysMoneyCents + d.legs.tfsa.detail.sideAccount.contributions.totalTodaysMoneyCents - d.contributedTodaysMoneyCents) <= 2);
  assert.equal(d.legs.tfsa.detail.contributions.totalNominalCents + d.legs.tfsa.detail.sideAccount.contributions.totalNominalCents, d.legs.discretionary.detail.contributions.totalNominalCents);
  // A gross-return override is stamped and named.
  const o = I.compareWrappers({ ...input, overrides: { discretionary: { grossReturn: annualEffective(0.10) } } });
  assert.equal(o.sharedAssumptions.sameGrossReturn, false);
  assert.deepEqual(o.sharedAssumptions.legsWithOverrides.filter((w) => w === 'discretionary'), ['discretionary']);
  // The penalty path is refused as a leg.
  const pen = I.compareWrappers({ ...input, tfsa: { priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'penalty' } });
  assert.match(pen.legs.tfsa.refused, /not a like-for-like leg/);
  // A horizon before the minimum retirement age refuses the RA leg and the others still answer.
  const young = I.compareWrappers({ ...input, plan: plan({ termYears: 10 }), ageNow: 30 });
  assert.match(young.legs.retirement_annuity.refused, /minimum retirement age/);
  assert.equal(young.legs.discretionary.refused, null);
});

test('afterTaxReturn: refusals surface as `refused`, the TFSA keeps the net-of-fee return inside its limits, the RA is a bracket', () => {
  const common = { grossReturn: annualEffective(0.09), annualFee: 0.015, inflation: 0.045, returnMix: { interest: 0.25, dividend: 0.2, capitalGrowth: 0.55 }, taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', termYears: 10, taxData: TAX, investTaxData: ITD };
  const disc = I.afterTaxReturn({ ...common, wrapper: 'discretionary' });
  assert.equal(disc.refused, null);
  assert.ok(disc.afterTaxAnnualEffectiveNominal < disc.netOfFeeAnnualEffective);
  assert.ok(Math.abs(disc.feeDragAnnual - (0.09 - (1.09 * 0.985 - 1))) < 1e-12);
  // The TFSA solves on a lump INSIDE its limits (the annual limit), so it answers, and the
  // answer is the net-of-fee return by construction - within the cent rounding of 120 months.
  const tfsa = I.afterTaxReturn({ ...common, wrapper: 'tfsa' });
  assert.equal(tfsa.refused, null, 'the TFSA row must answer inside its limits');
  assert.equal(tfsa.lumpCents, 4600000, 'the lump is the annual limit, not the R1m unit');
  assert.ok(Math.abs(tfsa.afterTaxAnnualEffectiveNominal - tfsa.netOfFeeAnnualEffective) < 1e-5, `tfsa keeps net-of-fee: ${tfsa.afterTaxAnnualEffectiveNominal} vs ${tfsa.netOfFeeAnnualEffective}`);
  assert.ok(Math.abs(tfsa.taxDragAnnual) < 1e-5);
  assert.match(tfsa.method, /R46 ?000\.00|R46000\.00/);
  for (const termYears of [1, 40]) assert.equal(I.afterTaxReturn({ ...common, wrapper: 'tfsa', termYears }).refused, null, `tfsa answers over ${termYears} years`);
  const ra = I.afterTaxReturn({ ...common, wrapper: 'retirement_annuity', ageNow: 30 });
  assert.match(ra.refused, /minimum retirement age/);
  const raOk = I.afterTaxReturn({ ...common, wrapper: 'retirement_annuity', ageNow: 50, ra: { refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', exit: { postRetirement: { basis: 'flat', rate: 0.26 }, cashElection: 'max' } } });
  assert.equal(raOk.isBracket, true);
  assert.ok(raOk.afterTaxAnnualEffectiveNominal.lower < raOk.afterTaxAnnualEffectiveNominal.upper);
  const endowment = I.afterTaxReturn({ ...common, wrapper: 'endowment', annualFee: undefined });
  assert.equal(endowment.basis.annualFee, 0.02, 'the endowment fee defaults to endowment.feePerYear');
  assert.throws(() => I.afterTaxReturn({ ...common, wrapper: 'unit_trust' }), /wrapper must be one of/);
});

// ---------------------------------------------------------------------------
// Regressions for the verified defects. Each of these failed on the code that
// carried the defect and is pinned here beside its golden in invest.json.
// ---------------------------------------------------------------------------

test('regression: relief reinvested in the RA is next year\'s contribution ONCE under both relief timings', () => {
  // Under reliefTiming monthly_paye the reinvested twelfths were scheduled for next year's
  // assessment AND deferred into next year's pool a second time, doubling the s11F pool,
  // the relief, the carry-forward and nonDeductedContributionsCents every year.
  for (const tp of [{ basis: 'flat', rate: 0.41, taxableIncome: 600000, age: 40 }, TABLES]) {
    const p = plan({ openingCents: 10000000, contributionCents: 200000, termYears: 4 });
    const results = {};
    for (const reliefTiming of Object.values(I.RELIEF_TIMING)) {
      const r = I.retirementAnnuity({ plan: p, market: market({ inflation: 0 }), taxpayer: tp, refund: 'reinvest_ra', reliefTiming, excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
      results[reliefTiming] = r;
      const by = r.relief.byYear;
      for (let y = 1; y < by.length; y++) {
        // planned own cash this year = 12 x 2 000; everything above it is last year's relief, once.
        assert.equal(by[y].contributionsCents - 200000 * 12, by[y - 1].savingCents, `${tp.basis} ${reliefTiming} year ${y + 1} pool = own cash + last year's relief`);
      }
      assert.equal(r.relief.nonDeductedContributionsCents, by[by.length - 1].savingCents + r.relief.carriedForwardAtEndCents, `${tp.basis} ${reliefTiming}: only the final year's relief lands undeducted`);
    }
    // With a zero refund lag the two timings assess the same pool each year; the fund differs
    // only by when inside the year the twelfths landed.
    assert.deepEqual(results.monthly_paye.relief.byYear.map((y) => y.contributionsCents), results.annual_refund.relief.byYear.map((y) => y.contributionsCents), `${tp.basis}: same pool under both timings`);
    assert.deepEqual(results.monthly_paye.relief.byYear.map((y) => y.savingCents), results.annual_refund.relief.byYear.map((y) => y.savingCents));
  }
});

test('regression: a losing year is taxed at nothing on both bases, in every wrapper, and the bases agree', () => {
  const p = plan({ termYears: 2 });
  const m = market({ grossReturn: annualEffective(-0.05), inflation: 0 });
  const nonNegative = (obj, label) => { for (const [k, v] of Object.entries(obj)) if (typeof v === 'number') assert.ok(v >= 0, `${label}.${k} = ${v} is a refund`); };
  for (const cgt of Object.values(I.CGT_REALISATION)) {
    const flat = I.discretionaryAccount({ plan: p, market: m, taxpayer: { basis: 'flat', rate: 0.45 }, allowances: { interestExemptionShare: 1, cgtExclusionShare: 1 }, cgtRealisation: cgt, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
    const tables = I.discretionaryAccount({ plan: p, market: m, taxpayer: TABLES, allowances: { interestExemptionShare: 1, cgtExclusionShare: 1 }, cgtRealisation: cgt, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
    nonNegative(flat.taxes, `flat ${cgt}`);
    nonNegative(tables.taxes, `tables ${cgt}`);
    assert.equal(flat.taxes.totalSettledCents, 0);
    assert.equal(tables.taxes.totalSettledCents, 0);
    assert.equal(flat.closingCents, tables.closingCents, `${cgt}: nothing taxed, so the bases agree to the cent`);
    for (const r of [...flat.rows, ...tables.rows]) { assert.ok(r.exemptionCreditedCents >= 0); assert.ok(r.exclusionCreditedCents >= 0); }
  }
  const e = I.endowmentPolicy({ plan: { ...p, termYears: 5 }, market: m, settlement: 'in_year', investTaxData: ITD });
  nonNegative(e.taxes, 'endowment');
  assert.equal(e.taxes.totalCents, 0);
  const c = I.cashDeposit({ plan: plan({ extraLumps: undefined, termYears: 1 }), depositRate: annualNominal(-0.02, 12), inflation: 0, taxpayer: { basis: 'flat', rate: 0.45 }, allowances: { interestExemptionShare: 1 }, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.equal(c.taxes.interestCents, 0);
  assert.equal(c.rows[0].exemptionCreditedCents, 0);
});

test('regression: annual realisation taxes a year with a mid-year withdrawal exactly once, on both bases', () => {
  const p = plan({ openingCents: 100000000, contributionCents: 0, termYears: 3, withdrawals: [{ month: 6, cents: 50000000 }, { month: 20, cents: 10000000 }, { month: 33, cents: 5000000 }] });
  const m = market({ returnMix: { interest: 0, dividend: 0, capitalGrowth: 1 }, inflation: 0, annualFee: 0 });
  const flatAnnual = I.discretionaryAccount({ plan: p, market: m, taxpayer: { basis: 'flat', rate: 0.45 }, allowances: NONE, cgtRealisation: 'annual', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  // Flat basis: the year's CGT is inclusion x rate x the year's capital growth, every year.
  for (const r of flatAnnual.rows) {
    assert.equal(r.taxAccrued.cgt ?? 0, Math.round(0.45 * Math.round(0.4 * r.growthCapitalCents)), `row ${r.year}: cgt on the year's growth once`);
  }
  // Hold-to-end realises the slices and defers the rest; the total taxed is identical on a flat rate.
  const flatHold = I.discretionaryAccount({ plan: p, market: m, taxpayer: { basis: 'flat', rate: 0.45 }, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  const growth = flatHold.growth.capitalCents;
  assert.ok(Math.abs(flatHold.taxes.cgtRealisedCents + flatHold.deferredCgtCents - Math.round(0.45 * Math.round(0.4 * growth))) <= 3);
  // Tables basis: the same identity through the two-computation difference, year by year.
  const tablesAnnual = I.discretionaryAccount({ plan: p, market: m, taxpayer: TABLES, allowances: NONE, cgtRealisation: 'annual', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  const T = (x) => satax.incomeTax({ taxableIncome: x, age: 40, taxData: TAX }).taxPayableCents;
  for (const r of tablesAnnual.rows) {
    const included = Math.round(0.4 * r.growthCapitalCents);
    assert.equal(r.taxAccrued.cgt ?? 0, T(600000 + included / 100) - T(600000), `tables row ${r.year}`);
  }
});

test('regression: the deferred CGT at the horizon is stacked above the final year\'s income items (tables)', () => {
  // T(income + interest + REIT + foreign + included gain) - T(income) is the whole year's tax;
  // the module's interest + reit + foreign + deferred must reproduce it in the disposal year.
  const d = I.discretionaryAccount({ plan: plan({ openingCents: 300000000, contributionCents: 0, termYears: 1 }), market: market({ inflation: 0, annualFee: 0, returnMix: { interest: 0.4, dividend: 0.2, capitalGrowth: 0.4 }, dividendSplit: { foreign: 0.5, reit: 0.5 } }), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  const T = (x) => satax.incomeTax({ taxableIncome: x, age: 40, taxData: TAX }).taxPayableCents;
  const row = d.rows[0];
  const reit = Math.round(row.growthDividendCents * 0.5);
  const foreign = Math.round(row.growthDividendCents * 0.5);
  const foreignIncluded = Math.round(foreign * ITD.dividends.foreignIncludedFraction);
  const included = Math.round(0.4 * d.growth.capitalCents);
  const whole = T(600000 + (row.growthInterestCents + reit + foreignIncluded + included) / 100) - T(600000);
  const module = d.taxes.interestCents + d.taxes.reitCents + d.taxes.foreignDividendsCents + d.deferredCgtCents;
  assert.ok(Math.abs(module - whole) <= 2, `stacked total ${module} vs two-computation ${whole}`);
  // And the deferred slice alone is the top of the stack, not tax(income + gain) - tax(income).
  const bottomOnly = T(600000 + included / 100) - T(600000);
  assert.ok(d.deferredCgtCents > bottomOnly, 'the gain sits above the income items and pays the higher band');
});

test('regression: raBreakEven and retirementExit refuse a horizon that ends before the minimum retirement age', () => {
  const base = {
    plan: plan({ openingCents: 0, contributionCents: 500000, termYears: 10 }), market: market({ returnMix: { interest: 1, dividend: 0, capitalGrowth: 0 } }),
    allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', solveFor: 'postRetirementFlatRate',
    ra: { refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, exit: { postRetirement: { basis: 'flat', rate: 0.2 }, cashElection: 'max', priors: {} } },
    taxData: TAX, investTaxData: ITD,
  };
  const refuses = (fn, re) => assert.throws(fn, (e) => e instanceof I.InvestRefusal && re.test(e.reason));
  refuses(() => I.raBreakEven({ ...base, taxpayer: { basis: 'tables', taxableIncome: 600000, age: 30 } }), /before the fund's minimum retirement age of 55/);
  // ageNow, when given, is the age used (taxpayer.age 30 would be refused; ageNow 50 reaches 60).
  assert.equal(I.raBreakEven({ ...base, taxpayer: { basis: 'tables', taxableIncome: 600000, age: 30 }, ageNow: 50 }).solveFor, 'postRetirementFlatRate');
  refuses(() => I.raBreakEven({ ...base, taxpayer: { basis: 'tables', taxableIncome: 600000, age: 50 }, ageNow: 40 }), /minimum retirement age/);
  // A direct exit cannot value locked money either, once it is told the age.
  const exitBase = { fundCents: 120000000, savingsComponentCents: 40000000, retirementComponentCents: 80000000, cashElection: 'max', postRetirement: { basis: 'flat', rate: 0.18 }, yearsToRetirement: 10, inflation: 0, taxData: TAX, investTaxData: ITD };
  refuses(() => I.retirementExit({ ...exitBase, ageAtExit: 54 }), /before the fund's minimum retirement age/);
  assert.equal(I.retirementExit({ ...exitBase, ageAtExit: 55 }).headline, 'bracket');
  assert.equal(I.retirementExit(exitBase).headline, 'bracket', 'without an age the exit still answers (the callers gate)');
});

test('regression: bondPrepayment refuses a rate above repo + the NCA spread and stamps the ceiling', () => {
  const base = { plan: plan(), inflation: 0.045, outstandingBalanceCents: 1000000000, remainingTermMonths: 240, propertyUse: 'primary_residence', settlement: 'in_year', taxData: TAX, investTaxData: ITD };
  assert.throws(() => I.bondPrepayment({ ...base, bondRate: annualNominal(0.60, 12) }), (e) => e instanceof I.InvestRefusal && /NCA ceiling/.test(e.reason) && e.detail.ncaCeilingNominalMonthly === 0.19);
  // Just above the ceiling on the effective basis is refused; the ceiling itself is not.
  assert.throws(() => I.bondPrepayment({ ...base, bondRate: annualNominal(0.1901, 12) }), /NCA ceiling/);
  assert.throws(() => I.bondPrepayment({ ...base, bondRate: annualEffective(0.2075) }), /NCA ceiling/);
  const at = I.bondPrepayment({ ...base, bondRate: annualNominal(0.19, 12) });
  assert.deepEqual(at.basis.ncaCeiling, { repo: 0.07, spreadOverRepo: 0.12, nominalMonthly: 0.19, annualEffective: Math.pow(1 + 0.19 / 12, 12) - 1 });
  // The ceiling moves with the registry, never a hardcoded figure.
  const highRepo = itdWith({ 'rates.repo': 0.10 });
  assert.equal(I.bondPrepayment({ ...base, bondRate: annualNominal(0.21, 12), investTaxData: highRepo }).basis.ncaCeiling.nominalMonthly, 0.22);
  assert.ok(ITD.rates.repo === 0.07 && ITD.nca.mortgageMaxSpreadOverRepo === 0.12, 'the bundle carries both ids');
  assert.ok(I.INVEST_ASSUMPTION_IDS.includes('rates.repo') && I.INVEST_ASSUMPTION_IDS.includes('nca.mortgageMaxSpreadOverRepo'));
  // The comparison's bond leg records the refusal instead of throwing.
  const c = I.compareWrappers({
    plan: plan({ openingCents: 0, contributionCents: 300000, termYears: 1 }), market: market(), taxpayer: { basis: 'tables', taxableIncome: 600000, age: 55 }, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', ageNow: 55,
    ra: { refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, exit: { postRetirement: { basis: 'flat', rate: 0.26 }, priors: {}, cashElection: 'max' } },
    tfsa: { priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 } }, cash: { depositRate: annualNominal(0.08, 12) },
    bond: { bondRate: annualNominal(0.60, 12), outstandingBalanceCents: 5000000000, remainingTermMonths: 480, propertyUse: 'primary_residence' },
    taxData: TAX, investTaxData: ITD,
  });
  assert.match(c.legs.bond_prepayment.refused, /NCA ceiling/);
  assert.equal(c.legs.discretionary.refused, null);
});

test('regression: afterTaxReturn returns `refused` with a reason, never a bare RangeError, when a bracket bound is zero', () => {
  const common = { grossReturn: annualEffective(0.09), annualFee: 0.015, inflation: 0.045, returnMix: { interest: 0.25, dividend: 0.2, capitalGrowth: 0.55 }, taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', termYears: 10, taxData: TAX, investTaxData: ITD };
  let r;
  assert.doesNotThrow(() => { r = I.afterTaxReturn({ ...common, wrapper: 'retirement_annuity', ageNow: 50, ra: { refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', exit: { postRetirement: { basis: 'flat', rate: 0.26 }, cashElection: { cashCents: 0 } } } }); });
  assert.match(r.refused, /cash-only \(lower\) bound of zero/);
  assert.match(r.refused, /no annual return is defined/);
  assert.equal(r.afterTaxAnnualEffectiveNominal, null);
  assert.equal(r.method, 'refused');
});

test('regression: the employer match is one figure - paid on the contribution requested, whatever the s11F room', () => {
  const tp = { basis: 'flat', rate: 0.41, taxableIncome: 600000, age: 40 };
  // Room exhausted by other contributions under divert: the own cash is diverted, the match still lands.
  const r = I.retirementAnnuity({ plan: plan({ openingCents: 10000000, contributionCents: 0, termYears: 1 }), market: market({ inflation: 0, grossReturn: annualEffective(0.10), annualFee: 0 }), taxpayer: tp, refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'divert_to_discretionary', otherRetirementContributionsCents: 16500000, employerMatchFraction: 0.5, sideAccount: { allowances: NONE, cgtRealisation: 'hold_to_end' }, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
  assert.equal(r.contributions.employerMatchCents, 5000000);
  assert.equal(r.relief.employerMatchTotalCents, r.contributions.employerMatchCents);
  assert.ok(r.fund.closingCents > 0, 'the match is in the fund');
  assert.equal(r.diverted.totalCents, 10000000);
  assert.equal(r.contributions.totalNominalCents + r.diverted.totalCents, 10000000 + 5000000);
  // The identity holds for every shape: lumps, escalation, both treatments, both timings, odd fractions.
  for (const excessTreatment of Object.values(I.EXCESS_TREATMENT)) {
    for (const fraction of [0.07, 0.333, 1]) {
      const x = I.retirementAnnuity({ plan: plan({ cashflow: 'escalating', escalation: 0.06, escalationFrequency: 'periodic_steps', termYears: 3, extraLumps: [{ month: 5, cents: 123457 }] }), market: market(), taxpayer: TABLES, refund: 'reinvest_ra', reliefTiming: 'monthly_paye', excessTreatment, otherRetirementContributionsCents: 0, employerMatchFraction: fraction, sideAccount: { allowances: NONE, cgtRealisation: 'hold_to_end' }, settlement: 'in_year', taxData: TAX, investTaxData: ITD });
      assert.equal(x.relief.employerMatchTotalCents, x.contributions.employerMatchCents, `${excessTreatment} match ${fraction}: relief and contributions report one match total`);
      assert.equal(x.relief.byYear.reduce((a, y) => a + y.employerMatchCents, 0), x.contributions.employerMatchCents);
    }
  }
});

test('regression: compareWrappers lists only real gross-return overrides; own-rate legs are stamped separately', () => {
  const input = {
    plan: plan({ openingCents: 0, contributionCents: 300000, termYears: 1 }), market: market(), taxpayer: { basis: 'tables', taxableIncome: 600000, age: 55 }, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', ageNow: 55,
    ra: { refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, exit: { postRetirement: { basis: 'flat', rate: 0.26 }, priors: {}, cashElection: 'max' } },
    tfsa: { priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 } }, cash: { depositRate: annualNominal(0.08, 12) },
    bond: { bondRate: annualNominal(0.105, 12), outstandingBalanceCents: 5000000000, remainingTermMonths: 480, propertyUse: 'primary_residence' },
    taxData: TAX, investTaxData: ITD,
  };
  const c = I.compareWrappers(input);
  assert.deepEqual(c.sharedAssumptions.legsWithOverrides, []);
  assert.deepEqual(c.sharedAssumptions.ownRateLegs, ['cash', 'bond_prepayment']);
  assert.equal(c.sharedAssumptions.sameGrossReturn, true);
  assert.match(c.notes[0], /^Same gross return/);
  const o = I.compareWrappers({ ...input, overrides: { tfsa: { grossReturn: annualEffective(0.11) } } });
  assert.deepEqual(o.sharedAssumptions.legsWithOverrides, ['tfsa']);
  assert.deepEqual(o.sharedAssumptions.ownRateLegs, ['cash', 'bond_prepayment']);
  assert.equal(o.sharedAssumptions.sameGrossReturn, false);
  assert.match(o.notes[0], /overridden for: tfsa - /);
});

test('raBreakEven: found:false with a reason when the sign does not change, and the root verifies by re-running', () => {
  const base = {
    plan: plan({ openingCents: 0, contributionCents: 500000, termYears: 20 }), market: market({ returnMix: { interest: 1, dividend: 0, capitalGrowth: 0 } }),
    taxpayer: { basis: 'tables', taxableIncome: 600000, age: 40 }, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year',
    ra: { refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, exit: { postRetirement: { basis: 'flat', rate: 0.2 }, cashElection: 'max', priors: {} } },
    taxData: TAX, investTaxData: ITD,
  };
  const r = I.raBreakEven({ ...base, solveFor: 'postRetirementFlatRate' });
  assert.equal(r.found, true);
  assert.ok(r.rate > 0 && r.rate < 0.6);
  assert.ok(r.edges.lo.diffCents > 0 && r.edges.hi.diffCents < 0, 'the RA is ahead at 0% post-retirement tax and behind at 60%');
  assert.ok(Math.abs(r.valueAtRate.raCents - r.valueAtRate.discretionaryCents) <= 100);
  const none = I.raBreakEven({ ...base, solveFor: 'postRetirementFlatRate', searchRange: [0, 0.01] });
  assert.equal(none.found, false);
  assert.match(none.reason, /ahead at every post-retirement rate/);
  assert.equal(none.rate, null);
  assert.throws(() => I.raBreakEven({ ...base, solveFor: 'postRetirementFlatRate', ra: { ...base.ra, exit: { postRetirement: { basis: 'tables', otherIncome: 0, age: 60, horizonYears: 20, realRate: 0.02 }, cashElection: 'max' } } }), /flat basis/);
  assert.throws(() => I.raBreakEven({ ...base, solveFor: 'somethingElse' }), /solveFor must be/);
});

test('the endowment warns-by-refusal above the excess-premium trigger unless the restart is accepted, and refuses a taxpayer', () => {
  const p = plan({ cashflow: 'escalating', escalation: 0.25, escalationFrequency: 'annual_steps', termYears: 6 });
  assert.throws(() => I.endowmentPolicy({ plan: p, market: market(), settlement: 'in_year', investTaxData: ITD }), /excess-premium trigger/);
  const ok = I.endowmentPolicy({ plan: p, market: market(), settlement: 'in_year', investTaxData: ITD, allowRestartedRestriction: true });
  assert.equal(ok.restriction.escalationRestartsRestriction, true);
  assert.throws(() => I.endowmentPolicy({ plan: plan({ termYears: 5 }), market: market(), taxpayer: TABLES, settlement: 'in_year', investTaxData: ITD }), /taxpayer is refused/);
  assert.throws(() => I.endowmentPolicy({ plan: plan({ termYears: 5 }), market: market(), settlement: 'in_year', investTaxData: ITD, secondHand: true }), /second-hand/);
  const dflt = I.endowmentPolicy({ plan: plan({ termYears: 5 }), market: { grossReturn: annualEffective(0.09), inflation: 0.045, returnMix: { interest: 1, dividend: 0, capitalGrowth: 0 } }, settlement: 'in_year', investTaxData: ITD });
  assert.equal(dflt.basis.annualFee, 0.02);
  assert.equal(dflt.basis.feeOverridden, false);
  assert.equal(dflt.basis.effectiveCgtRate, 0.4 * 0.3);
});

test('refusals: every fork without a default, bare rates, mixes, allowances, withdrawals, out-of-scope questions', () => {
  const base = { plan: plan(), market: market(), taxpayer: TABLES, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', taxData: TAX, investTaxData: ITD };
  const refuses = (fn, re) => assert.throws(fn, (e) => { assert.ok(e instanceof I.InvestRefusal || e instanceof satax.TaxRefusal || e instanceof RangeError, `wrong error type ${e.name}: ${e.message}`); assert.match(e.reason ?? e.message, re); return true; });
  refuses(() => I.discretionaryAccount({ ...base, market: market({ grossReturn: 0.09 }) }), /tagged annual rate/);
  refuses(() => I.discretionaryAccount({ ...base, plan: plan({ cashflow: undefined }) }), /cashflow must be stated/);
  refuses(() => I.discretionaryAccount({ ...base, plan: plan({ timing: undefined }) }), /timing must be stated/);
  refuses(() => I.discretionaryAccount({ ...base, plan: plan({ termYears: 2.5 }) }), /termYears must be a whole number/);
  refuses(() => I.discretionaryAccount({ ...base, market: market({ returnMix: { interest: 0.5, dividend: 0.5, capitalGrowth: 0.5 } }) }), /returnMix must sum to 1/);
  refuses(() => I.discretionaryAccount({ ...base, allowances: undefined }), /allowances must be supplied/);
  refuses(() => I.discretionaryAccount({ ...base, allowances: { interestExemptionShare: 1.5, cgtExclusionShare: 0 } }), /fraction from 0 to 1/);
  refuses(() => I.discretionaryAccount({ ...base, cgtRealisation: 'sometimes' }), /cgtRealisation must be one of/);
  refuses(() => I.discretionaryAccount({ ...base, settlement: undefined }), /settlement must be one of/);
  refuses(() => I.discretionaryAccount({ ...base, taxpayer: undefined }), /taxpayer must be supplied/);
  refuses(() => I.discretionaryAccount({ ...base, taxpayer: { basis: 'tables', taxableIncome: -1, age: 40 } }), /cannot be negative/);
  refuses(() => I.discretionaryAccount({ ...base, market: market({ inflation: undefined }) }), /inflation/);
  refuses(() => I.discretionaryAccount({ ...base, plan: plan({ withdrawals: [{ month: 1, cents: 999999999 }] }) }), /exceeds the balance/);
  refuses(() => I.discretionaryAccount({ ...base, plan: plan({ contributionSchedule: new Array(59).fill(0) }) }), /exactly 60 monthly entries/);
  refuses(() => I.tfsaAccount({ ...base, plan: plan({ contributionSchedule: new Array(60).fill(0) }), allowances: undefined, priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'refuse' }), /internal diversion channel/);
  refuses(() => I.tfsaAccount({ ...base, plan: plan({ withdrawals: [{ month: 1, cents: 1 }] }), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'refuse' }), /does not restore/);
  refuses(() => I.tfsaAccount({ ...base, priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'refuse' }), /nothing to exempt/);
  refuses(() => I.tfsaAccount({ plan: plan(), market: market(), excessTreatment: 'refuse', settlement: 'in_year', investTaxData: ITD }), /priorContributions must be supplied/);
  refuses(() => I.tfsaAccount({ plan: plan(), market: market(), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, settlement: 'in_year', investTaxData: ITD }), /excessTreatment must be one of/);
  refuses(() => I.tfsaAccount({ plan: plan(), market: market(), priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: 'divert_to_discretionary', settlement: 'in_year', investTaxData: ITD }), /needs sideAccount/);
  const raBase = { plan: plan(), market: market(), taxpayer: TABLES, refund: 'spent', reliefTiming: 'annual_refund', excessTreatment: 'carry_forward', otherRetirementContributionsCents: 0, settlement: 'in_year', taxData: TAX, investTaxData: ITD };
  refuses(() => I.retirementAnnuity({ ...raBase, refund: undefined }), /refund must be one of/);
  refuses(() => I.retirementAnnuity({ ...raBase, reliefTiming: 'yearly' }), /reliefTiming must be one of/);
  refuses(() => I.retirementAnnuity({ ...raBase, excessTreatment: undefined }), /excessTreatment must be one of/);
  refuses(() => I.retirementAnnuity({ ...raBase, refund: 'reinvest_discretionary' }), /sideAccount/);
  refuses(() => I.retirementAnnuity({ ...raBase, plan: plan({ withdrawals: [{ month: 1, cents: 1 }] }) }), /twoPotSavingsWithdrawal/);
  refuses(() => I.retirementAnnuity({ ...raBase, allowances: NONE }), /nothing to exempt/);
  refuses(() => I.retirementAnnuity({ ...raBase, vestedCents: 100 }), /vested component/);
  refuses(() => I.retirementAnnuity({ ...raBase, taxpayer: { basis: 'flat', rate: 0.41 } }), /taxpayer\.taxableIncome and taxpayer\.age/);
  refuses(() => I.retirementAnnuity({ ...raBase, otherRetirementContributionsCents: -1 }), /otherRetirementContributionsCents/);
  refuses(() => I.retirementAnnuity({ ...raBase, employerMatchFraction: 2 }), /employerMatchFraction/);
  refuses(() => I.cashDeposit({ plan: plan({ extraLumps: undefined }), depositRate: 0.08, inflation: 0.045, taxpayer: TABLES, allowances: { interestExemptionShare: 0 }, settlement: 'in_year', taxData: TAX, investTaxData: ITD }), /tagged annual rate/);
  refuses(() => I.cashDeposit({ plan: plan(), market: market(), depositRate: annualNominal(0.08, 12), inflation: 0.045, taxpayer: TABLES, allowances: { interestExemptionShare: 0 }, settlement: 'in_year', taxData: TAX, investTaxData: ITD }), /not a market block/);
  refuses(() => I.cashDeposit({ plan: plan({ extraLumps: undefined }), depositRate: annualNominal(0.08, 12), inflation: 0.045, taxpayer: TABLES, allowances: { interestExemptionShare: 0, cgtExclusionShare: 0 }, settlement: 'in_year', taxData: TAX, investTaxData: ITD }), /no capital gains/);
  refuses(() => I.bondPrepayment({ plan: plan(), bondRate: annualNominal(0.105, 12), inflation: 0.045, outstandingBalanceCents: 100000000, remainingTermMonths: 240, propertyUse: 'holiday_let', settlement: 'in_year', taxData: TAX, investTaxData: ITD }), /propertyUse must be one of/);
  refuses(() => I.bondPrepayment({ plan: plan(), bondRate: annualNominal(0.105, 12), inflation: 0.045, outstandingBalanceCents: 100000000, remainingTermMonths: 240, propertyUse: 'let_property', settlement: 'in_year', taxData: TAX, investTaxData: ITD }), /taxpayer must be supplied/);
  refuses(() => I.bondPrepayment({ plan: plan(), bondRate: annualNominal(0.105, 12), inflation: 0.045, outstandingBalanceCents: 100000000, propertyUse: 'primary_residence', settlement: 'in_year', taxData: TAX, investTaxData: ITD }), /remainingTermMonths/);
  refuses(() => I.bondPrepayment({ plan: plan(), bondRate: annualNominal(0.105, 12), inflation: 0.045, outstandingBalanceCents: 100000000, remainingTermMonths: 24, propertyUse: 'primary_residence', settlement: 'in_year', taxData: TAX, investTaxData: ITD }), /nothing to prepay/);
  refuses(() => I.compareWrappers({ plan: plan(), market: market(), taxpayer: { basis: 'flat', rate: 0.4 }, allowances: NONE, cgtRealisation: 'hold_to_end', settlement: 'in_year', ageNow: 40, ra: {}, tfsa: {}, cash: {}, taxData: TAX, investTaxData: ITD }), /needs taxpayer\.basis 'tables'/);
  for (const q of ['offshore_direct', 'preservation_fund', 'asset_ranking', 'second_hand_endowment', 'stt_on_units', 'employer_fund_without_match']) {
    refuses(() => I.refuseOutOfScope(q), /./);
  }
  refuses(() => I.refuseOutOfScope('crypto'), /Unknown out-of-scope question/);
});

test('the refusal type carries a readable reason and the enums are frozen', () => {
  const e = new I.InvestRefusal('why', { a: 1 });
  assert.equal(e.name, 'InvestRefusal');
  assert.equal(e.reason, 'why');
  assert.deepEqual(e.detail, { a: 1 });
  for (const en of [I.WRAPPER, I.REFUND, I.RELIEF_TIMING, I.CGT_REALISATION, I.TAX_BASIS, I.SETTLEMENT, I.EXCESS_TREATMENT, I.TFSA_EXCESS, I.PROPERTY_USE, I.CASHFLOW, I.ESCALATION_FREQUENCY, I.TIMING, I.YEAR_CONVENTION]) {
    assert.ok(Object.isFrozen(en));
  }
  assert.equal(I.TFSA_EXCESS.REFUSE, 'refuse');
  assert.equal(I.WRAPPER.BOND_PREPAYMENT, 'bond_prepayment');
});

test('src/lib/invest.js is inside the inliner dialect', () => {
  const src = readFileSync(resolve(ROOT, 'src/lib/invest.js'), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotThrow(() => transformModule('src/lib/invest.js', src));
  assert.ok(!/import\s*\(/.test(src), 'never write a dynamic import, even in a comment');
});
