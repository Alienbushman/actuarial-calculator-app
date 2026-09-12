// Tests for src/lib/property.js.
//
// Four layers, checking different things on purpose:
//
//  1. THE GOLDEN FILE. Every public function has worked examples in
//     test/golden/property.json whose expected number came from a published
//     table quoted in the research or from the design brief's hand arithmetic
//     — never from running this module. The driver asserts no `source` is
//     self-referential. The fixture bundles inside it are registry DATA, and a
//     seam test proves they still equal what the live registry builds.
//
//  2. THE RECONCILIATION. House rule 4 on integers with strictEqual and no
//     tolerance: every annual row's identities, the annual vector against the
//     monthly one, the deductible interest against amortise.js's own schedule
//     (an independent module), and the mirrored portfolio's sums against the
//     property's flows.
//
//  3. THE PROPERTIES. The monthly IRR re-derived by an explicit bisection on
//     the returned flows; the two loss treatments differing by exactly the tax
//     on the loss and nothing else; the three-of-five trigger landing in the
//     third loss year; lagged settlement moving the cash and not the total;
//     the unlevered twin equalling a cash purchase; the stress and the grid
//     moving the right leg in the right direction.
//
//  4. THE REFUSALS. Every fork the design says is refused, asserted to refuse
//     with a reason a person can read — including the s20A gate, the NCA
//     ceiling, the suspect-trade mismatches and the primary residence.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as property from '../src/lib/property.js';
import {
  PropertyRefusal, PURCHASE, LOSS_TREATMENT, SETTLEMENT, TAX_BASIS, TAXPAYER_ENTITY,
  PROPERTY_ASSUMPTION_IDS, PROPERTY_FEE_SCHEDULE_IDS, propertyTaxDataFromAssumptions,
  transferDuty, steppedFee, blockFee, bondInitiationFee, transactionCosts, acquisitionCosts,
  saleCgt, s20aTriggered, buyToLet, propertyVsPortfolio,
} from '../src/lib/property.js';
import { ASSUMPTION_IDS as SATAX_IDS, taxDataFromAssumptions, taxDelta } from '../src/lib/satax.js';
import { value as registryValue, taxTable, FEE_SCHEDULES, get as registryGet } from '../src/lib/assumptions.js';
import { annualNominal, annualEffective } from '../src/lib/rates.js';
import { amortisationSchedule, DAY_COUNT } from '../src/lib/amortise.js';
import { ARREAR } from '../src/lib/tvm.js';
import { roundCents, sumCents } from '../src/lib/money.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(readFileSync(join(HERE, 'golden', 'property.json'), 'utf8'));
const TAX = GOLDEN.fixtures.taxData;
const PTD = GOLDEN.fixtures.propertyTaxData;

// ---------------------------------------------------------------------------
// layer 1 — the golden file
// ---------------------------------------------------------------------------

const FNS = {
  transferDuty, steppedFee, blockFee, bondInitiationFee, transactionCosts, acquisitionCosts,
  saleCgt, s20aTriggered, buyToLet, propertyVsPortfolio, propertyTaxDataFromAssumptions,
};

/**
 * The design's worked-example portfolio, as a stub: an opening balance earning
 * 10% interest taxed flat at 45%, with the property's running flows netted at
 * year-end, deflated one year. Test-side arithmetic; invest.js is not imported.
 */
function designAnnualLeg(cashflows) {
  const opening = -cashflows[0];
  const net = cashflows.slice(1).reduce((a, b) => a + b, 0);
  const interest = roundCents(opening * 0.10);
  const tax = roundCents(interest * 0.45);
  // A positive property flow is cash paid OUT, mirrored as a portfolio withdrawal.
  const closing = opening + interest - tax - net;
  return {
    terminalTodaysMoneyCents: roundCents(closing / 1.045),
    contributionsCents: -cashflows.slice(1).filter((c) => c < 0).reduce((a, b) => a + b, 0),
    withdrawalsCents: cashflows.slice(1).filter((c) => c > 0).reduce((a, b) => a + b, 0),
  };
}

const PLACEHOLDERS = {
  $taxData: () => TAX,
  $propertyTaxData: () => PTD,
  $transferDutyBrackets: () => PTD.transferDuty.brackets,
  $vatTransactionsExempt: () => PTD.transferDuty.vatTransactionsExempt,
  $deedsTransferRows: () => PTD.deeds.transferFeeRows,
  $deedsBondRows: () => PTD.deeds.bondFeeRows,
  $lssaRows: () => PTD.conveyancing.guidelineRows,
  $nca: () => PTD.nca,
  '$portfolioLeg:designAnnual': () => designAnnualLeg,
};

/** Placeholders and tagged rates serialise to plain JSON; revive both. */
function revive(value) {
  if (typeof value === 'string' && PLACEHOLDERS[value]) return PLACEHOLDERS[value]();
  if (Array.isArray(value)) return value.map(revive);
  if (value && typeof value === 'object') {
    if (typeof value.value === 'number' && (value.basis === 'nominal' || value.basis === 'effective')) {
      return value.basis === 'nominal'
        ? annualNominal(value.value, value.compoundsPerYear)
        : annualEffective(value.value);
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)]));
  }
  return value;
}

function pluck(obj, path) {
  if (path === undefined) return obj;
  return path.split('.').reduce((acc, key) => (acc === undefined || acc === null ? undefined : acc[key]), obj);
}

test('every public export has at least one golden case', () => {
  const covered = new Set(GOLDEN.cases.map((c) => c.fn));
  const publicFns = Object.entries(property)
    .filter(([, v]) => typeof v === 'function' && v !== PropertyRefusal)
    .map(([k]) => k);
  for (const name of publicFns) {
    // propertyTaxDataFromAssumptions is exercised by the seam tests below
    // against the live registry, which is the only honest golden for it.
    if (name === 'propertyTaxDataFromAssumptions') continue;
    assert.ok(covered.has(name), `no golden case exercises ${name}()`);
  }
});

test('no golden source is self-referential', () => {
  const banned = /our output|this code|the app|observed/i;
  for (const c of GOLDEN.cases) {
    assert.ok(c.source, `${c.id} has no source`);
    assert.ok(!banned.test(c.source), `${c.id} cites itself: ${c.source}`);
    assert.ok(c.note, `${c.id} has no note`);
  }
  assert.ok(!banned.test(GOLDEN.sourcePolicy));
});

for (const c of GOLDEN.cases) {
  test(`golden: ${c.id}`, () => {
    const fn = FNS[c.fn];
    assert.ok(fn, `golden case names an unknown function: ${c.fn}`);
    const args = revive(c.args);
    if (c.throws) {
      assert.throws(
        () => fn(...args),
        (err) => {
          assert.equal(err.name, c.throws, `expected ${c.throws}, got ${err.name}: ${err.message}`);
          assert.ok(new RegExp(c.reasonMatch, 'i').test(err.reason), `reason did not match /${c.reasonMatch}/: ${err.reason}`);
          return true;
        }
      );
      return;
    }
    const got = pluck(fn(...args), c.pick);
    if (c.tol === 0 || typeof c.expect === 'boolean') {
      assert.strictEqual(got, c.expect);
    } else {
      assert.ok(Number.isFinite(got), `${c.pick} is not finite: ${got}`);
      assert.ok(Math.abs(got - c.expect) <= c.tol, `${c.pick}: expected ${c.expect} +/- ${c.tol}, got ${got} (off by ${got - c.expect})`);
    }
  });
}

// ---------------------------------------------------------------------------
// the seam to the registry
// ---------------------------------------------------------------------------

function liveValues() {
  const values = {};
  for (const id of [...SATAX_IDS, ...PROPERTY_ASSUMPTION_IDS]) values[id] = registryValue(id);
  return values;
}

test('every PROPERTY_ASSUMPTION_IDS entry exists in the registry, and none is already in satax.ASSUMPTION_IDS', () => {
  for (const id of PROPERTY_ASSUMPTION_IDS) assert.doesNotThrow(() => registryGet(id), id);
  for (const id of PROPERTY_ASSUMPTION_IDS) assert.ok(!SATAX_IDS.includes(id), `${id} is re-listed from satax`);
  for (const id of PROPERTY_FEE_SCHEDULE_IDS) assert.ok(FEE_SCHEDULES[id], `no fee schedule ${id}`);
});

test('the golden fixtures equal what the live registry builds', () => {
  const values = liveValues();
  const live = propertyTaxDataFromAssumptions({ taxTable: taxTable(), values, feeSchedules: FEE_SCHEDULES });
  assert.deepEqual(JSON.parse(JSON.stringify(live)), PTD);
  assert.deepEqual(JSON.parse(JSON.stringify(taxDataFromAssumptions({ taxTable: taxTable(), values }))), TAX);
});

test('the top-bracket gate threshold is read from the income table, never typed', () => {
  const table = taxTable();
  assert.strictEqual(PTD.s20a.topBracketFrom, table.income[table.income.length - 1].from);
  assert.strictEqual(PTD.s20a.topBracketIncomeGate, 1);
  assert.strictEqual(registryGet('s20a.topBracketIncomeGate').confidence, 'unverified');
  // A moved top bracket moves the gate.
  const moved = { ...table, income: table.income.map((r, i, all) => (i === all.length - 1 ? { ...r, from: 2000000 } : i === all.length - 2 ? { ...r, to: 2000000 } : r)) };
  const ptd = propertyTaxDataFromAssumptions({ taxTable: moved, values: liveValues(), feeSchedules: FEE_SCHEDULES });
  assert.strictEqual(ptd.s20a.topBracketFrom, 2000000);
});

test('the seam refuses with every missing id named', () => {
  const values = liveValues();
  delete values['nca.monthlyServiceFeeCap'];
  delete values['s20a.lossYearsRequired'];
  assert.throws(
    () => propertyTaxDataFromAssumptions({ taxTable: taxTable(), values, feeSchedules: FEE_SCHEDULES }),
    (err) => err instanceof PropertyRefusal && /nca\.monthlyServiceFeeCap/.test(err.reason) && /s20a\.lossYearsRequired/.test(err.reason)
  );
  assert.throws(
    () => propertyTaxDataFromAssumptions({ taxTable: taxTable(), values: liveValues(), feeSchedules: {} }),
    (err) => err instanceof PropertyRefusal && /deeds\.transferFee/.test(err.reason)
  );
  const badTable = { ...taxTable(), transferDuty: taxTable().transferDuty.map((r, i) => (i === 2 ? { ...r, base: 99999 } : r)) };
  assert.throws(
    () => propertyTaxDataFromAssumptions({ taxTable: badTable, values: liveValues(), feeSchedules: FEE_SCHEDULES }),
    (err) => /does not add up/.test(err.reason ?? err.message)
  );
});

// ---------------------------------------------------------------------------
// shared inputs for the property tests
// ---------------------------------------------------------------------------

const NOM105 = annualNominal(0.105, 12);
const GEARED = {
  priceCents: 150000000, depositCents: 15000000, purchaseType: PURCHASE.TRANSFER_DUTY,
  transferCostsCents: 4432025, bondCostsCents: 4291975, improvementsCents: 0,
  bond: { annualRate: NOM105, termYears: 20 }, serviceFeeMonthlyCents: 6000,
  rent: { monthlyCents: 1100000, escalation: 0.05, vacancyFraction: 0.05 },
  costs: { maintenanceFractionOfRent: 0.10, managementFractionOfRent: 0.10, vatOnManagement: true, leviesMonthlyCents: 150000, ratesMonthlyCents: 120000, insuranceMonthlyCents: 40000, escalation: 0.045 },
  growth: annualEffective(0.045), holdYears: 10,
  sale: { agentCommissionFraction: 0.05, vatOnCommission: true, otherSellingCostsCents: 0 },
  lossTreatment: LOSS_TREATMENT.OFFSET, allowances: { cgtExclusionShare: 0 },
  taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: 600000, age: 40 },
  settlement: SETTLEMENT.IN_YEAR, inflation: 0.045, taxData: TAX, propertyTaxData: PTD,
};
const CASH = { ...GEARED, depositCents: 150000000, bondCostsCents: 0, bond: null, serviceFeeMonthlyCents: 0 };
const TOP_BRACKET = { basis: TAX_BASIS.TABLES, taxableIncome: 2000000, age: 40 };
const FLAT45 = { basis: TAX_BASIS.FLAT, rate: 0.45 };
/** An arm's-length let: both halves of the s20A(2)(b)(iii) test cleared. */
const ARMS_LENGTH = { unrelatedUseShare: 1, unrelatedUseShareOfYear: 1 };
/** A let to relatives: below the 80% share, so a suspect trade. */
const TO_RELATIVES = { unrelatedUseShare: 0.5, unrelatedUseShareOfYear: 1 };
/** A bundle with the s20A gate switched off, for the flat-basis loss tests. */
const PTD_NO_GATE = JSON.parse(JSON.stringify(PTD));
PTD_NO_GATE.s20a.topBracketIncomeGate = 0;

/** A simple mirrored portfolio: monthly compounding at 0.5%/month, no tax, deflated at the horizon. */
function simpleLeg(cashflows) {
  let balance = -cashflows[0];
  for (let m = 1; m < cashflows.length; m++) {
    balance = roundCents(balance * 1.005) - cashflows[m];
  }
  const years = (cashflows.length - 1) / 12;
  return {
    terminalTodaysMoneyCents: roundCents(balance / Math.pow(1.045, years)),
    contributionsCents: -cashflows.slice(1).filter((c) => c < 0).reduce((a, b) => a + b, 0),
    withdrawalsCents: cashflows.slice(1).filter((c) => c > 0).reduce((a, b) => a + b, 0),
  };
}

// ---------------------------------------------------------------------------
// layer 2 — reconciliation, on integers, no tolerance
// ---------------------------------------------------------------------------

function assertReconciles(out, label) {
  const expenses = (y) => y.maintenanceCents + y.managementCents + y.managementVatCents + y.leviesCents + y.ratesCents + y.insuranceCents;
  for (const y of out.years) {
    for (const k of Object.keys(y)) {
      if (k.endsWith('Cents')) assert.ok(Number.isSafeInteger(y[k]), `${label} year ${y.year} ${k} is not an integer: ${y[k]}`);
    }
    assert.strictEqual(y.rentGrossCents - y.vacancyHaircutCents, y.rentCollectedCents, `${label} year ${y.year}: gross - haircut !== collected`);
    assert.strictEqual(y.rentCollectedCents - expenses(y) - y.instalmentsCents - y.serviceFeeCents, y.cashBeforeTaxCents, `${label} year ${y.year}: cash before tax identity`);
    assert.strictEqual(y.cashBeforeTaxCents - y.taxSettledCents, y.cashAfterTaxCents, `${label} year ${y.year}: cash after tax identity`);
    assert.strictEqual(y.propertyValueCents - y.bondBalanceCents, y.equityCents, `${label} year ${y.year}: equity identity`);
    assert.strictEqual(y.instalmentsCents, y.interestCents + y.capitalRepaidCents, `${label} year ${y.year}: instalment split`);
    assert.strictEqual(y.rentCollectedCents - y.deductibleExpensesCents, y.taxableBeforeCarryCents, `${label} year ${y.year}: taxable identity`);
    assert.strictEqual(y.deductibleExpensesCents, expenses(y) + y.serviceFeeCents + y.interestCents, `${label} year ${y.year}: deductible set`);
  }
  const { annualCents, monthlyCents } = out.investorCashflows;
  assert.strictEqual(annualCents.length, out.years.length + 1);
  assert.strictEqual(monthlyCents.length, out.years.length * 12 + 1);
  assert.strictEqual(annualCents[0], -out.acquisition.cashAtPurchaseCents);
  assert.strictEqual(monthlyCents[0], annualCents[0]);
  for (let y = 1; y <= out.years.length; y++) {
    const s = sumCents(monthlyCents.slice(12 * (y - 1) + 1, 12 * y + 1));
    assert.strictEqual(annualCents[y], s, `${label} year ${y}: annual !== sum of its months`);
  }
  // The running flows are the monthly flows without the sale.
  const running = out.investorCashflows.runningMonthlyCents;
  for (let m = 0; m < monthlyCents.length - 1; m++) assert.strictEqual(running[m], monthlyCents[m]);
  assert.strictEqual(monthlyCents[monthlyCents.length - 1] - running[running.length - 1], out.sale.netProceedsCents);
  // Sum of the years' after-tax cash + purchase + sale === sum of every flow.
  assert.strictEqual(
    sumCents(out.years.map((y) => y.cashAfterTaxCents)) + annualCents[0] + out.sale.netProceedsCents,
    sumCents(monthlyCents),
    `${label}: the years, the purchase and the sale do not sum to the flows`
  );
  assert.strictEqual(sumCents(out.years.map((y) => y.taxAssessedCents)), sumCents(out.years.map((y) => y.taxSettledCents)), `${label}: assessed !== settled in total`);
  assert.strictEqual(sumCents(out.years.map((y) => y.taxAssessedCents)), out.totals.rentalTaxCents);
  assert.strictEqual(out.sale.netProceedsCents, out.sale.priceCents - out.sale.sellingCostsCents - out.sale.cgt.taxCents - out.sale.bondSettledCents);
  assert.strictEqual(out.sale.sellingCostsCents, out.sale.commissionCents + out.sale.vatOnCommissionCents + out.sale.otherSellingCostsCents);
  assert.strictEqual(out.terminalEquity.nominalCents, out.sale.netProceedsCents);
  assert.strictEqual(out.reconciliation.exact, true, `${label}: the module's own reconciliation flag`);
}

test('the geared ten-year run reconciles to the cent', () => {
  assertReconciles(buyToLet(GEARED), 'geared');
});

test('the cash ten-year run reconciles to the cent', () => {
  assertReconciles(buyToLet(CASH), 'cash');
});

test('the lagged-settlement run reconciles, and moves the cash without moving the total', () => {
  const inYear = buyToLet(GEARED);
  const lagged = buyToLet({ ...GEARED, settlement: SETTLEMENT.LAGGED });
  assertReconciles(lagged, 'lagged');
  const lag = PTD.settlement.refundLagMonths;
  assert.ok(lag > 0 && lag < 12, 'this test assumes a lag inside the next year');
  for (let i = 0; i < 10; i++) {
    assert.strictEqual(lagged.years[i].taxAssessedCents, inYear.years[i].taxAssessedCents, `year ${i + 1}: assessment does not depend on settlement`);
    assert.strictEqual(inYear.years[i].taxSettledMonth, 12 * (i + 1));
    assert.strictEqual(lagged.years[i].taxSettledMonth, Math.min(12 * (i + 1) + lag, 120));
  }
  // Year 1's tax lands in year 2 under the lag; nothing lands in year 1.
  assert.strictEqual(lagged.years[0].taxSettledCents, 0);
  assert.strictEqual(lagged.years[1].taxSettledCents, inYear.years[0].taxAssessedCents);
  // The last year's own tax and the year before's both land at the sale month.
  assert.strictEqual(lagged.years[9].taxSettledCents, inYear.years[8].taxAssessedCents + inYear.years[9].taxAssessedCents);
  assert.strictEqual(sumCents(lagged.investorCashflows.monthlyCents), sumCents(inYear.investorCashflows.monthlyCents));
  assert.ok(lagged.notes.some((n) => /booked to the sale month/.test(n)));
});

test('the deductible interest IS the amortisation schedule\'s interest, year by year, and the bond balance its closing balance', () => {
  const out = buyToLet(GEARED);
  const schedule = amortisationSchedule({
    principal: 1350000, annualRate: NOM105, paymentsPerYear: 12, n: 240, timing: ARREAR, dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
  });
  assert.strictEqual(out.bond.instalmentCents, schedule.instalmentCents);
  for (let y = 0; y < 10; y++) {
    assert.strictEqual(out.years[y].interestCents, schedule.annualSummary[y].interestCents, `year ${y + 1} interest`);
    assert.strictEqual(out.years[y].capitalRepaidCents, schedule.annualSummary[y].principalCents, `year ${y + 1} capital`);
    assert.strictEqual(out.years[y].instalmentsCents, schedule.annualSummary[y].paymentCents, `year ${y + 1} instalments`);
    assert.strictEqual(out.years[y].bondBalanceCents, schedule.annualSummary[y].closingCents, `year ${y + 1} balance`);
  }
  assert.strictEqual(out.sale.bondSettledCents, schedule.rows[119].closingCents);
  assert.strictEqual(out.totals.interestCents, sumCents(schedule.annualSummary.slice(0, 10).map((b) => b.interestCents)));
  // Only interest is deducted: the capital line is not in the deductible set.
  assert.strictEqual(out.years[0].deductibleExpensesCents - out.years[0].interestCents,
    out.years[0].maintenanceCents + out.years[0].managementCents + out.years[0].managementVatCents + out.years[0].leviesCents + out.years[0].ratesCents + out.years[0].insuranceCents + out.years[0].serviceFeeCents);
});

test('a hold longer than the bond term carries no instalment, interest or service fee after the bond is repaid', () => {
  const out = buyToLet({ ...GEARED, bond: { annualRate: NOM105, termYears: 5 }, holdYears: 7 });
  assertReconciles(out, 'short bond');
  for (const y of out.years.slice(5)) {
    assert.strictEqual(y.instalmentsCents, 0);
    assert.strictEqual(y.interestCents, 0);
    assert.strictEqual(y.serviceFeeCents, 0);
    assert.strictEqual(y.bondBalanceCents, 0);
  }
  assert.strictEqual(out.sale.bondSettledCents, 0);
  assert.ok(out.notes.some((n) => /repaid before the sale/.test(n)));
});

test('the year\'s tax is the two-computation difference on the deflated taxable rental, reinflated', () => {
  const out = buyToLet(GEARED);
  for (const y of out.years) {
    const extra = y.assessedRentalCents / 100 / y.cpiFactor;
    const delta = taxDelta({ income: 600000, extra, age: 40 + y.year - 1, taxData: TAX });
    assert.strictEqual(y.taxAssessedCents, roundCents(delta.deltaCents * y.cpiFactor), `year ${y.year}`);
    assert.strictEqual(y.cpiFactor, Math.pow(1.045, y.year));
  }
});

test('under the nominal convention (brackets not indexed) the same run taxes the nominal amount on today\'s table', () => {
  const ptd = JSON.parse(JSON.stringify(PTD));
  ptd.indexing.bracketsIndexedToCpi = 0;
  const out = buyToLet({ ...GEARED, propertyTaxData: ptd });
  assertReconciles(out, 'nominal');
  for (const y of out.years) {
    const delta = taxDelta({ income: 600000, extra: y.assessedRentalCents / 100, age: 40 + y.year - 1, taxData: TAX });
    assert.strictEqual(y.taxAssessedCents, delta.deltaCents, `year ${y.year}`);
  }
  assert.strictEqual(out.basis.bracketsIndexedToCpi, 0);
});

// ---------------------------------------------------------------------------
// layer 3 — properties
// ---------------------------------------------------------------------------

/** An explicit bisection on NPV of the returned monthly flows: nothing from property.js's solver. */
function bisectIrr(flows, lo, hi) {
  const npvAt = (r) => flows.reduce((s, cf, t) => s + cf / Math.pow(1 + r, t), 0);
  let a = lo;
  let b = hi;
  let fa = npvAt(a);
  assert.ok(fa * npvAt(b) < 0, 'the bracket must straddle the root');
  for (let i = 0; i < 200; i++) {
    const m = (a + b) / 2;
    const fm = npvAt(m);
    if ((fm > 0) === (fa > 0)) { a = m; fa = fm; } else { b = m; }
  }
  return (a + b) / 2;
}

test('the monthly IRR is the unique root the flows have, re-derived by bisection, and annualised as (1+m)^12 - 1', () => {
  for (const [label, input] of [['geared', GEARED], ['cash', CASH], ['cash one year', { ...CASH, holdYears: 1, growth: annualEffective(0), taxpayer: FLAT45 }]]) {
    const out = buyToLet(input);
    assert.ok(out.irr.monthly !== null, `${label}: ${out.irr.refusalReason}`);
    const m = bisectIrr(out.investorCashflows.monthlyCents, -0.05, 0.05);
    assert.ok(Math.abs(m - out.irr.monthly) < 1e-10, `${label}: bisection ${m} vs ${out.irr.monthly}`);
    assert.ok(Math.abs(Math.pow(1 + m, 12) - 1 - out.irr.nominalAnnualEffective) < 1e-10);
    assert.ok(Math.abs((1 + out.irr.nominalAnnualEffective) / 1.045 - 1 - out.irr.realAnnualEffective) < 1e-12, `${label}: exact Fisher`);
  }
});

test('the monthly IRR is honest about intra-year timing: the year-end vector flatters a geared return', () => {
  const out = buyToLet(GEARED);
  assert.ok(out.irrOnAnnualFlows !== null);
  // Shortfalls paid through the year cost more than shortfalls paid at year-end.
  assert.ok(out.irrOnAnnualFlows.nominalAnnualEffective > out.irr.nominalAnnualEffective);
  // The design's cash one-year case: rent arriving through the year flatters the other way.
  const cash = buyToLet({
    ...CASH, priceCents: 100000000, depositCents: 100000000, transferCostsCents: 0, holdYears: 1, growth: annualEffective(0), taxpayer: FLAT45,
    rent: { monthlyCents: 1000000, escalation: 0, vacancyFraction: 0 },
    costs: { ...CASH.costs, maintenanceFractionOfRent: 0, managementFractionOfRent: 0, vatOnManagement: false, leviesMonthlyCents: 200000, ratesMonthlyCents: 0, insuranceMonthlyCents: 0, escalation: 0 },
    sale: { agentCommissionFraction: 0, vatOnCommission: false, otherSellingCostsCents: 0 },
  });
  assert.ok(Math.abs(cash.irrOnAnnualFlows.nominalAnnualEffective - 0.0528) < 1e-9);
  assert.ok(cash.irr.nominalAnnualEffective > 0.0528);
});

test('a geared property\'s flows flip sign at every tax settlement, and the IRR is still unique by Norstrom\'s criterion', () => {
  const out = buyToLet(GEARED);
  assert.ok(out.irr.signChanges > 1, `expected many raw sign changes, got ${out.irr.signChanges}`);
  assert.strictEqual(out.irr.cumulativeSignChanges, 1);
  assert.strictEqual(out.irr.uniquenessBasis, 'norstrom');
  assert.ok(out.irr.monthly !== null && out.irr.monthly > 0);
  // Independent check of the criterion on the returned flows.
  let cum = 0; let changes = 0; let last = 0;
  for (const cf of out.investorCashflows.monthlyCents) {
    cum += cf;
    if (cum === 0) continue;
    const s = cum > 0 ? 1 : -1;
    if (last !== 0 && s !== last) changes++;
    last = s;
  }
  assert.strictEqual(changes, 1);
  assert.ok(cum > 0);
});

test('when neither criterion holds the IRR is null with a written reason, and everything else is still returned', () => {
  // Rent so high the cumulative balance turns positive mid-hold, then the
  // year-end tax pushes it back below zero: no criterion can vouch for one root.
  const out = buyToLet({ ...GEARED, rent: { monthlyCents: 5000000, escalation: 0, vacancyFraction: 0 } });
  assert.strictEqual(out.irr.monthly, null);
  assert.strictEqual(out.irr.nominalAnnualEffective, null);
  assert.strictEqual(out.irr.uniquenessBasis, null);
  assert.match(out.irr.refusalReason, /sign/);
  assert.ok(out.irr.cumulativeSignChanges > 1);
  assert.strictEqual(out.years.length, 10);
  assert.ok(Number.isSafeInteger(out.terminalEquity.todaysMoneyCents));
  assertReconciles(out, 'no-irr');
});

test('offset and ring-fenced-from-start differ by exactly the tax on the loss, and nothing else', () => {
  // Flat 45%, gate off (a flat taxpayer cannot be gated), rent low enough for a loss.
  const base = { ...GEARED, holdYears: 1, rent: { monthlyCents: 600000, escalation: 0, vacancyFraction: 0 }, taxpayer: FLAT45, propertyTaxData: PTD_NO_GATE };
  const offset = buyToLet(base);
  const fenced = buyToLet({ ...base, lossTreatment: LOSS_TREATMENT.RING_FENCED_FROM_START, letting: TO_RELATIVES });
  const loss = -offset.years[0].taxableBeforeCarryCents;
  assert.ok(loss > 0, 'the case must be a loss');
  assert.strictEqual(offset.years[0].taxAssessedCents, -roundCents(loss * 0.45));
  assert.strictEqual(fenced.years[0].taxAssessedCents, 0);
  assert.strictEqual(fenced.years[0].ringFenced, true);
  assert.strictEqual(fenced.lossUnusedAtSaleCents, loss);
  assert.strictEqual(fenced.years[0].lossCarriedOutCents, loss);
  assert.strictEqual(offset.lossUnusedAtSaleCents, 0);
  assert.strictEqual(offset.years[0].cashAfterTaxCents - fenced.years[0].cashAfterTaxCents, roundCents(loss * 0.45));
  assert.strictEqual(offset.years[0].cashBeforeTaxCents, fenced.years[0].cashBeforeTaxCents);
  assert.strictEqual(offset.sale.netProceedsCents, fenced.sale.netProceedsCents);
  assert.ok(fenced.notes.some((n) => /still unused at sale/.test(n)));
  assertReconciles(fenced, 'fenced');
});

test('ring-fenced-when-triggered offsets the first two loss years and ring-fences from the third (s20A(2)(a))', () => {
  const input = { ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: ARMS_LENGTH, taxpayer: TOP_BRACKET };
  const out = buyToLet(input);
  const offset = buyToLet({ ...GEARED, taxpayer: TOP_BRACKET });
  assert.ok(out.years.every((y) => y.lossYear), 'this case must lose every year');
  assert.deepEqual(out.years.map((y) => y.ringFenced), [false, false, true, true, true, true, true, true, true, true]);
  assert.deepEqual(out.years.map((y) => y.lossYearsInWindow), [1, 2, 3, 4, 5, 5, 5, 5, 5, 5]);
  // Until the trigger the two treatments are identical: earlier offsets are not clawed back.
  assert.strictEqual(out.years[0].taxAssessedCents, offset.years[0].taxAssessedCents);
  assert.strictEqual(out.years[1].taxAssessedCents, offset.years[1].taxAssessedCents);
  assert.ok(out.years[0].taxAssessedCents < 0, 'a refund in year 1');
  for (const y of out.years.slice(2)) assert.strictEqual(y.taxAssessedCents, 0);
  // The carried balance is the sum of the ring-fenced losses, and it is unused at sale.
  const fencedLosses = sumCents(out.years.slice(2).map((y) => -y.taxableBeforeCarryCents));
  assert.strictEqual(out.years[9].lossCarriedOutCents, fencedLosses);
  assert.strictEqual(out.lossUnusedAtSaleCents, fencedLosses);
  assert.strictEqual(out.basis.s20aGateApplied, true);
  assert.strictEqual(out.basis.s20aGateConfidence, 'unverified');
  assert.ok(out.notes.some((n) => /UNVERIFIED law/.test(n)));
  assertReconciles(out, 'when-triggered');
});

test('a ring-fenced balance is consumed by later rental profit before any tax is paid on it', () => {
  // Losses for three years (ring-fenced from year 3), then rent jumps so profits follow.
  const ptd = PTD_NO_GATE;
  const base = { ...GEARED, holdYears: 6, taxpayer: FLAT45, propertyTaxData: ptd, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: ARMS_LENGTH, rent: { monthlyCents: 1100000, escalation: 0.25, vacancyFraction: 0.05 } };
  const out = buyToLet(base);
  const flags = out.years.map((y) => y.lossYear);
  assert.ok(flags[0] && flags[1] && flags[2], 'three opening loss years');
  assert.strictEqual(out.years[2].ringFenced, true);
  const firstProfit = out.years.findIndex((y) => !y.lossYear);
  assert.ok(firstProfit >= 3, 'a profit year follows');
  const p = out.years[firstProfit];
  assert.ok(p.lossCarriedInCents > 0);
  const used = Math.min(p.lossCarriedInCents, p.taxableBeforeCarryCents);
  assert.strictEqual(p.assessedRentalCents, p.taxableBeforeCarryCents - used);
  assert.strictEqual(p.lossCarriedOutCents, p.lossCarriedInCents - used);
  assert.strictEqual(p.taxAssessedCents, roundCents(p.assessedRentalCents * 0.45));
  assertReconciles(out, 'consumed');
});

test('the cash purchase is its own unlevered twin, and a geared run\'s twin equals the cash purchase', () => {
  const cash = buyToLet(CASH);
  assert.strictEqual(cash.unlevered.sameAsGeared, true);
  assert.strictEqual(cash.unlevered.terminalEquityTodaysMoneyCents, cash.terminalEquity.todaysMoneyCents);
  assert.strictEqual(cash.unlevered.irrRealAnnualEffective, cash.irr.realAnnualEffective);
  const geared = buyToLet(GEARED);
  assert.strictEqual(geared.unlevered.sameAsGeared, false);
  assert.strictEqual(geared.unlevered.terminalEquityTodaysMoneyCents, cash.terminalEquity.todaysMoneyCents);
  assert.strictEqual(geared.unlevered.terminalEquityNominalCents, cash.terminalEquity.nominalCents);
  assert.strictEqual(geared.unlevered.irrRealAnnualEffective, cash.irr.realAnnualEffective);
  assert.strictEqual(geared.bond.principalCents, 135000000);
  assert.strictEqual(cash.bond, null);
  assert.strictEqual(geared.gearing.loanToValue, 0.9);
  assert.strictEqual(cash.gearing.loanToValue, 0);
});

test('the equity multiple divides by the cash at purchase PLUS every funded shortfall', () => {
  const out = buyToLet(GEARED);
  const running = out.investorCashflows.runningMonthlyCents;
  const shortfalls = -sumCents(running.slice(1).filter((c) => c < 0));
  assert.ok(shortfalls > 0, 'a negatively geared case funds shortfalls');
  assert.strictEqual(out.totals.fundedShortfallsCents, shortfalls);
  assert.strictEqual(out.totals.cashInCents, out.acquisition.cashAtPurchaseCents + shortfalls);
  assert.ok(Math.abs(out.gearing.equityMultiple - out.sale.netProceedsCents / (out.acquisition.cashAtPurchaseCents + shortfalls)) < 1e-15);
  // Dividing by the cash at purchase alone would overstate it.
  assert.ok(out.gearing.equityMultiple < out.sale.netProceedsCents / out.acquisition.cashAtPurchaseCents);
});

test('CGT at sale stacks on the sale year\'s assessed rental result and uses the shipped exclusion share', () => {
  const out = buyToLet({ ...GEARED, allowances: { cgtExclusionShare: 1 } });
  const last = out.years[9];
  const stackedIncome = Math.max(0, 600000 + last.assessedRentalCents / 100 / last.cpiFactor);
  const direct = saleCgt({
    proceedsCents: out.sale.priceCents, sellingCostsCents: out.sale.sellingCostsCents, baseCostCents: out.acquisition.baseCostCents,
    // The sale is in year 10, so the taxpayer is 40 + 10 - 1 = 49 by then.
    exclusionShare: 1, primaryResidence: false, taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: stackedIncome, age: 49 },
    cpiFactor: last.cpiFactor, taxData: TAX, propertyTaxData: PTD,
  });
  assert.strictEqual(out.sale.cgt.taxCents, direct.taxCents);
  assert.strictEqual(out.sale.ageAtSale, 49);
  assert.strictEqual(out.basis.ageAtSale, 49);
  assert.strictEqual(out.sale.cgt.annualExclusionAppliedCents, roundCents(50000 * 100 * last.cpiFactor));
  assert.strictEqual(out.sale.cgt.primaryResidenceExclusionAppliedCents, 0);
  assert.strictEqual(out.sale.commissionCents, roundCents(out.sale.priceCents * 0.05));
  assert.strictEqual(out.sale.vatOnCommissionCents, roundCents(out.sale.commissionCents * 0.15));
  assert.strictEqual(out.sale.priceCents, roundCents(150000000 * Math.pow(1.045, 10)));
});

test('saleCgt is monotone in the proceeds and never negative', () => {
  let prev = -1;
  for (const proceeds of [150000000, 200000000, 250000000, 300000000, 400000000]) {
    const r = saleCgt({ proceedsCents: proceeds, sellingCostsCents: 0, baseCostCents: 200000000, exclusionShare: 1, primaryResidence: false, taxpayer: FLAT45, taxData: TAX, propertyTaxData: PTD });
    assert.ok(r.taxCents >= prev);
    assert.ok(r.taxCents >= 0);
    prev = r.taxCents;
  }
});

test('the NCA ceiling is repo + spread exactly: 19.00% passes and 19.01% is refused', () => {
  assert.strictEqual(PTD.rates.repo + PTD.nca.mortgageMaxSpreadOverRepo, 0.19);
  assert.doesNotThrow(() => buyToLet({ ...GEARED, holdYears: 1, bond: { annualRate: annualNominal(0.19, 12), termYears: 20 } }));
  assert.throws(() => buyToLet({ ...GEARED, holdYears: 1, bond: { annualRate: annualNominal(0.1901, 12), termYears: 20 } }), (e) => e instanceof PropertyRefusal && /NCA ceiling/.test(e.reason));
  // An effective quote is converted to its nominal-monthly equivalent before the test.
  assert.throws(() => buyToLet({ ...GEARED, holdYears: 1, bond: { annualRate: annualEffective(0.21), termYears: 20 } }), (e) => /NCA ceiling/.test(e.reason));
});

test('management VAT and commission VAT are switches, and both are booked where they belong', () => {
  const withVat = buyToLet({ ...GEARED, holdYears: 1 });
  const noVat = buyToLet({ ...GEARED, holdYears: 1, costs: { ...GEARED.costs, vatOnManagement: false }, sale: { ...GEARED.sale, vatOnCommission: false } });
  // Rent 11 000 less 5% vacancy = 10 450 collected; 10% management = 1 045; VAT 156.75 a month, 12 months.
  assert.strictEqual(withVat.years[0].managementVatCents, 12 * roundCents(roundCents(1045000 * 0.10) * 0.15));
  assert.strictEqual(withVat.years[0].managementVatCents, 188100);
  assert.strictEqual(noVat.years[0].managementVatCents, 0);
  assert.strictEqual(noVat.sale.vatOnCommissionCents, 0);
  assert.ok(withVat.sale.vatOnCommissionCents > 0);
  // The VAT is part of the deductible agency fee.
  assert.strictEqual(withVat.years[0].deductibleExpensesCents - noVat.years[0].deductibleExpensesCents, withVat.years[0].managementVatCents);
});

test('the service fee is charged every month the bond runs, is deductible, and is not escalated', () => {
  const out = buyToLet({ ...GEARED, holdYears: 3 });
  for (const y of out.years) assert.strictEqual(y.serviceFeeCents, 72000);
  const none = buyToLet({ ...GEARED, holdYears: 3, serviceFeeMonthlyCents: 0 });
  assert.strictEqual(out.years[0].deductibleExpensesCents - none.years[0].deductibleExpensesCents, 72000);
  assert.strictEqual(out.totals.serviceFeesCents, 216000);
});

test('propertyVsPortfolio mirrors the property\'s running flows exactly and reports the whole difference', () => {
  const cmp = propertyVsPortfolio({ ...GEARED, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0.10, 0.20], bondRateShock: 0.02 } });
  const running = cmp.property.investorCashflows.runningMonthlyCents;
  assert.strictEqual(cmp.portfolio.mirror.contributionsCents, -sumCents(running.slice(1).filter((c) => c < 0)));
  assert.strictEqual(cmp.portfolio.mirror.withdrawalsCents, sumCents(running.slice(1).filter((c) => c > 0)));
  assert.strictEqual(cmp.portfolio.terminalTodaysMoneyCents, simpleLeg(running).terminalTodaysMoneyCents);
  assert.strictEqual(cmp.comparison.propertyTerminalTodaysMoneyCents, cmp.property.terminalEquity.todaysMoneyCents);
  assert.strictEqual(cmp.comparison.differenceTodaysMoneyCents, cmp.comparison.propertyTerminalTodaysMoneyCents - cmp.comparison.portfolioTerminalTodaysMoneyCents);
  assert.strictEqual(cmp.comparison.cashFlowsIdentical, true);
  assert.strictEqual(cmp.comparison.gearing.gearedIrrReal, cmp.property.irr.realAnnualEffective);
  assert.strictEqual(cmp.comparison.gearing.unleveredIrrReal, cmp.property.unlevered.irrRealAnnualEffective);
  assert.strictEqual(cmp.basis.framing, 'geared property against an ungeared portfolio');
  assert.ok(cmp.notes.some((n) => /UNVERIFIED inputs/.test(n)));
});

test('a portfolio leg that received different rands is refused, and a leg returning non-integer cents is refused', () => {
  assert.throws(
    () => propertyVsPortfolio({ ...GEARED, portfolioLeg: (cf) => ({ ...simpleLeg(cf), contributionsCents: 1 }), stress: { priceFallFractions: [0.1], bondRateShock: 0 } }),
    (e) => e instanceof PropertyRefusal && /like-for-like/.test(e.reason) && /contributionsCents of 1 /.test(e.reason)
  );
  assert.throws(
    () => propertyVsPortfolio({ ...GEARED, portfolioLeg: () => ({ terminalTodaysMoneyCents: 1.5 }), stress: { priceFallFractions: [0.1], bondRateShock: 0 } }),
    (e) => e instanceof PropertyRefusal && /integer cents/.test(e.reason)
  );
  assert.throws(
    () => propertyVsPortfolio({ ...GEARED, portfolioLeg: null, stress: { priceFallFractions: [0.1], bondRateShock: 0 } }),
    (e) => e instanceof PropertyRefusal && /injected/.test(e.reason)
  );
});

test('the price-fall stress moves only the property leg, and on 90% gearing a 10% fall after one year loses the deposit', () => {
  const oneYear = { ...GEARED, holdYears: 1, growth: annualEffective(0) };
  const cmp = propertyVsPortfolio({ ...oneYear, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0.10, 0.20], bondRateShock: 0 } });
  const [ten, twenty] = cmp.stress.priceFall;
  assert.strictEqual(ten.salePriceCents, roundCents(150000000 * 0.9));
  assert.strictEqual(ten.bondSettledCents, cmp.property.sale.bondSettledCents);
  assert.strictEqual(ten.cgtCents, 0);
  assert.ok(ten.assessedCapitalLossCents > 0);
  assert.strictEqual(ten.depositLost, true);
  assert.strictEqual(ten.netProceedsCents, ten.salePriceCents - ten.sellingCostsCents - ten.cgtCents - ten.bondSettledCents);
  assert.strictEqual(ten.differenceVsPortfolioTodaysMoneyCents, ten.terminalEquityTodaysMoneyCents - cmp.comparison.portfolioTerminalTodaysMoneyCents);
  assert.strictEqual(twenty.equityWipedOut, true);
  assert.ok(twenty.shortfallToSettleBondCents > 0, 'a 20% fall leaves the investor owing the bank');
  assert.strictEqual(twenty.shortfallToSettleBondCents, -twenty.netProceedsCents);
  assert.ok(twenty.terminalEquityTodaysMoneyCents < ten.terminalEquityTodaysMoneyCents);
  assert.ok(cmp.notes.some((n) => /moves only the property/.test(n)));
});

test('the bond-rate stress reruns the whole comparison two points higher: bigger instalment, lower property terminal, re-mirrored portfolio', () => {
  const cmp = propertyVsPortfolio({ ...GEARED, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0.10], bondRateShock: 0.02 } });
  const s = cmp.stress.bondRate;
  assert.strictEqual(s.shock, 0.02);
  assert.strictEqual(s.refused, null);
  const shocked = buyToLet({ ...GEARED, bond: { annualRate: annualNominal(0.125, 12), termYears: 20 } });
  assert.strictEqual(s.instalmentCents, shocked.bond.instalmentCents);
  assert.ok(s.instalmentCents > cmp.property.bond.instalmentCents);
  assert.strictEqual(s.propertyTerminalTodaysMoneyCents, shocked.terminalEquity.todaysMoneyCents);
  assert.ok(s.propertyTerminalTodaysMoneyCents < cmp.comparison.propertyTerminalTodaysMoneyCents);
  assert.strictEqual(s.portfolioTerminalTodaysMoneyCents, simpleLeg(shocked.investorCashflows.runningMonthlyCents).terminalTodaysMoneyCents);
  assert.strictEqual(s.differenceTodaysMoneyCents, s.propertyTerminalTodaysMoneyCents - s.portfolioTerminalTodaysMoneyCents);
  // A shock over the NCA ceiling is reported as refused, not thrown.
  const over = propertyVsPortfolio({ ...GEARED, bond: { annualRate: annualNominal(0.18, 12), termYears: 20 }, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0.10], bondRateShock: 0.02 } });
  assert.match(over.stress.bondRate.refused, /NCA ceiling/);
  // No shock on a cash purchase.
  const cash = propertyVsPortfolio({ ...CASH, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0.10], bondRateShock: 0.02 } });
  assert.strictEqual(cash.stress.bondRate, null);
});

test('the yield x growth grid is nine reruns, its centre is the base case, and each axis moves the right leg', () => {
  const cmp = propertyVsPortfolio({ ...GEARED, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0.10], bondRateShock: 0 } });
  const g = cmp.sensitivity;
  assert.strictEqual(g.grid.length, 9);
  assert.ok(Math.abs(g.baseGrossYield - (1100000 * 12) / 150000000) < 1e-15);
  const centre = g.grid.find((c) => Math.abs(c.grossYield - g.baseGrossYield) < 1e-12 && Math.abs(c.growth - 0.045) < 1e-12);
  assert.strictEqual(centre.differenceTodaysMoneyCents, cmp.comparison.differenceTodaysMoneyCents);
  assert.strictEqual(centre.rentMonthlyCents, 1100000);
  // Growth moves the property's terminal value; yield does not (surpluses are paid out).
  const byGrowth = g.grid.filter((c) => Math.abs(c.grossYield - g.baseGrossYield) < 1e-12).sort((x, y) => x.growth - y.growth);
  assert.ok(byGrowth[0].propertyTerminalTodaysMoneyCents < byGrowth[1].propertyTerminalTodaysMoneyCents);
  assert.ok(byGrowth[1].propertyTerminalTodaysMoneyCents < byGrowth[2].propertyTerminalTodaysMoneyCents);
  const byYield = g.grid.filter((c) => Math.abs(c.growth - 0.045) < 1e-12).sort((x, y) => x.grossYield - y.grossYield);
  // Yield reaches the property's terminal only through the CGT that stacks on
  // the sale year's rental result — a second-order channel next to growth.
  const yieldSpread = Math.abs(byYield[2].propertyTerminalTodaysMoneyCents - byYield[0].propertyTerminalTodaysMoneyCents);
  const growthSpread = byGrowth[2].propertyTerminalTodaysMoneyCents - byGrowth[0].propertyTerminalTodaysMoneyCents;
  assert.ok(yieldSpread > 0 && yieldSpread * 20 < growthSpread, `yield spread ${yieldSpread} vs growth spread ${growthSpread}`);
  // ...but a higher yield means smaller shortfalls, so the mirrored portfolio ends lower and the property's IRR higher.
  assert.ok(byYield[0].portfolioTerminalTodaysMoneyCents > byYield[2].portfolioTerminalTodaysMoneyCents);
  assert.ok(byYield[0].irrRealAnnualEffective < byYield[2].irrRealAnnualEffective);
  for (const c of g.grid) assert.strictEqual(c.refused, null);
});

test('the whole public surface returns finite numbers and integer cents on the reference inputs', () => {
  const walk = (node, path) => {
    if (typeof node === 'number') {
      assert.ok(Number.isFinite(node), `${path} is not finite`);
      if (/Cents$/.test(path)) assert.ok(Number.isSafeInteger(node), `${path} is not integer cents: ${node}`);
    } else if (Array.isArray(node)) node.forEach((v, i) => walk(v, `${path}[${i}]`));
    else if (node && typeof node === 'object') for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(buyToLet(GEARED), 'buyToLet');
  walk(propertyVsPortfolio({ ...GEARED, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0.10, 0.20], bondRateShock: 0.02 } }), 'propertyVsPortfolio');
  walk(transactionCosts({ priceCents: 150000000, bondPrincipalCents: 135000000, sundriesCents: 500000, vatOnInitiationFee: true, propertyTaxData: PTD }), 'transactionCosts');
});

// ---------------------------------------------------------------------------
// the reversed criterion: a property that lost money still has one honest IRR
// ---------------------------------------------------------------------------

test('a nominally losing geared run reports its NEGATIVE monthly IRR by the mirror of Norstrom\'s criterion, re-derived by bisection on [-0.05, 0]', () => {
  // Zero growth on 90% gearing: the sale does not cover the shortfalls funded,
  // so the flows sum below zero and the only rate that fits is negative.
  for (const [label, input] of [
    ['zero growth', { ...GEARED, growth: annualEffective(0) }],
    ['falling market', { ...GEARED, growth: annualEffective(-0.02) }],
    ['costs outrunning rent', { ...GEARED, rent: { ...GEARED.rent, escalation: 0 }, costs: { ...GEARED.costs, escalation: 0.20 } }],
  ]) {
    const out = buyToLet(input);
    const flows = out.investorCashflows.monthlyCents;
    assert.ok(sumCents(flows) < 0, `${label}: the case must lose money nominally`);
    assert.strictEqual(out.irr.sumOfFlowsCents, sumCents(flows));
    assert.strictEqual(out.irr.refusalReason, null, `${label}: ${out.irr.refusalReason}`);
    assert.strictEqual(out.irr.uniquenessBasis, 'norstrom-reversed');
    assert.ok(out.irr.signChanges > 1, 'Descartes cannot vouch for this shape');
    assert.strictEqual(out.irr.cumulativeSignChanges, 0, 'the forward balance never rises above zero');
    assert.strictEqual(out.irr.reversedCumulativeSignChanges, 1);
    assert.ok(out.irr.monthly < 0 && out.irr.monthly > -1, `${label}: monthly ${out.irr.monthly}`);
    // Independent: bisection on NPV of the returned flows, confined to the half-line the mirror vouches for.
    const m = bisectIrr(flows, -0.05, 0);
    assert.ok(Math.abs(m - out.irr.monthly) < 1e-10, `${label}: bisection ${m} vs ${out.irr.monthly}`);
    assert.ok(Math.abs(Math.pow(1 + m, 12) - 1 - out.irr.nominalAnnualEffective) < 1e-10);
    assert.ok(out.irr.nominalAnnualEffective < 0);
    assert.ok(Math.abs((1 + out.irr.nominalAnnualEffective) / 1.045 - 1 - out.irr.realAnnualEffective) < 1e-12, `${label}: exact Fisher`);
    assert.ok(out.irr.realAnnualEffective < out.irr.nominalAnnualEffective, 'real is below nominal under positive inflation');
    // Independent check of the mirror itself on the returned flows: reverse, negate, apply Norstrom.
    const reversed = flows.slice().reverse().map((c) => -c);
    let cum = 0; let changes = 0; let last = 0;
    for (const cf of reversed) {
      cum += cf;
      if (cum === 0) continue;
      const s = cum > 0 ? 1 : -1;
      if (last !== 0 && s !== last) changes++;
      last = s;
    }
    assert.ok(reversed[0] < 0 && changes === 1 && cum > 0, `${label}: the mirror criterion holds on the returned flows`);
    // The annual vector loses money too and is reported: its year-end sums
    // usually run (-, -, ..., +sale) so Descartes vouches for it, and where
    // the sale year's own shortfall outweighs the sale the mirror does.
    assert.ok(out.irrOnAnnualFlows !== null, 'annual IRR reported');
    assert.ok(['descartes', 'norstrom-reversed'].includes(out.irrOnAnnualFlows.uniquenessBasis), out.irrOnAnnualFlows.uniquenessBasis);
    assert.ok(out.irrOnAnnualFlows.nominalAnnualEffective < 0);
    const a = bisectIrr(out.investorCashflows.annualCents, -0.5, 0);
    assert.ok(Math.abs(a - out.irrOnAnnualFlows.nominalAnnualEffective) < 1e-10, `${label}: annual bisection ${a} vs ${out.irrOnAnnualFlows.nominalAnnualEffective}`);
    assertReconciles(out, label);
  }
});

test('a losing run that neither criterion certifies is null with a TRUE reason: it says less cash came back and that no proof exists, not that several roots exist', () => {
  // Big rent takes the balance positive early; a collapse at sale takes the
  // whole thing below zero again: two forward crossings, and the reversed
  // balance starts positive (the last flow is negative), so neither holds.
  const out = buyToLet({ ...GEARED, holdYears: 2, rent: { monthlyCents: 5000000, escalation: 0, vacancyFraction: 0 }, growth: annualEffective(-0.6), taxpayer: TOP_BRACKET });
  assert.ok(sumCents(out.investorCashflows.monthlyCents) < 0, 'the case must lose money nominally');
  assert.strictEqual(out.irr.monthly, null);
  assert.strictEqual(out.irr.uniquenessBasis, null);
  assert.match(out.irr.refusalReason, /returned less cash than it took in/);
  assert.match(out.irr.refusalReason, /no uniqueness proof/);
  assert.doesNotMatch(out.irr.refusalReason, /more than one IRR can exist/);
  assert.ok(out.irr.cumulativeSignChanges > 1);
  // ...while a run that made money but crosses twice keeps the multiple-root wording.
  const gain = buyToLet({ ...GEARED, rent: { monthlyCents: 5000000, escalation: 0, vacancyFraction: 0 } });
  assert.ok(sumCents(gain.investorCashflows.monthlyCents) > 0);
  assert.strictEqual(gain.irr.monthly, null);
  assert.match(gain.irr.refusalReason, /more than one IRR can exist/);
});

// ---------------------------------------------------------------------------
// age advances through the hold
// ---------------------------------------------------------------------------

test('age advances one year per plan year: a 64-year-old gets the 65 rebate from year 2, and the sale is assessed at age + holdYears - 1', () => {
  const rent = { monthlyCents: 1500000, escalation: 0.05, vacancyFraction: 0.05 };
  const taxpayer = { basis: TAX_BASIS.TABLES, taxableIncome: 100000, age: 64 };
  const out = buyToLet({ ...CASH, holdYears: 3, rent, taxpayer, allowances: { cgtExclusionShare: 1 } });
  assert.strictEqual(out.years.length, 3);
  // Re-derived year by year at the advancing age (secondaryFromAge is 65 on this table).
  assert.strictEqual(TAX.incomeTax.rebates.secondaryFromAge, 65);
  for (const y of out.years) {
    const delta = taxDelta({ income: 100000, extra: y.assessedRentalCents / 100 / y.cpiFactor, age: 64 + y.year - 1, taxData: TAX });
    assert.strictEqual(y.taxAssessedCents, roundCents(delta.deltaCents * y.cpiFactor), `year ${y.year} at age ${64 + y.year - 1}`);
  }
  // The step: year 2 at 65 is assessed with the secondary rebate, so it pays
  // LESS than year 1 did at 64 although the rent escalated; frozen at 64 it would pay more.
  assert.ok(out.years[1].taxAssessedCents < out.years[0].taxAssessedCents, `year 2 ${out.years[1].taxAssessedCents} vs year 1 ${out.years[0].taxAssessedCents}`);
  const frozen = taxDelta({ income: 100000, extra: out.years[1].assessedRentalCents / 100 / out.years[1].cpiFactor, age: 64, taxData: TAX });
  const stepped = taxDelta({ income: 100000, extra: out.years[1].assessedRentalCents / 100 / out.years[1].cpiFactor, age: 65, taxData: TAX });
  assert.ok(frozen.deltaCents > stepped.deltaCents, 'the rebate step is real on this table');
  assert.strictEqual(out.years[1].taxAssessedCents, roundCents(stepped.deltaCents * out.years[1].cpiFactor));
  // The sale, in year 3, is at 66: the CGT equals a direct call at that age, and not at 64.
  const last = out.years[2];
  const stackedIncome = Math.max(0, 100000 + last.assessedRentalCents / 100 / last.cpiFactor);
  const at = (age) => saleCgt({
    proceedsCents: out.sale.priceCents, sellingCostsCents: out.sale.sellingCostsCents, baseCostCents: out.acquisition.baseCostCents,
    exclusionShare: 1, primaryResidence: false, taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: stackedIncome, age },
    cpiFactor: last.cpiFactor, taxData: TAX, propertyTaxData: PTD,
  }).taxCents;
  assert.strictEqual(out.sale.cgt.taxCents, at(66));
  assert.strictEqual(out.sale.ageAtSale, 66);
  assert.strictEqual(out.basis.ageAtSale, 66);
  // At R100 000 plus the rental the rebate cancels in the two-computation
  // difference, so that case cannot tell 64 from 66 at the sale. With no
  // other income and a small rent the stacked income sits under the tax
  // threshold, so the rebate is unused before the gain lands and the gain
  // (15% growth, no exclusion credited) is what first uses it: the sale-year
  // age moves the CGT by the secondary rebate — and the model uses 66, not 64.
  const low = buyToLet({ ...CASH, holdYears: 3, rent: { monthlyCents: 600000, escalation: 0, vacancyFraction: 0 }, taxpayer: { ...taxpayer, taxableIncome: 0 }, growth: annualEffective(0.15), allowances: { cgtExclusionShare: 0 } });
  const lowLast = low.years[2];
  const lowStacked = Math.max(0, 0 + lowLast.assessedRentalCents / 100 / lowLast.cpiFactor);
  const lowAt = (age) => saleCgt({
    proceedsCents: low.sale.priceCents, sellingCostsCents: low.sale.sellingCostsCents, baseCostCents: low.acquisition.baseCostCents,
    exclusionShare: 0, primaryResidence: false, taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: lowStacked, age },
    cpiFactor: lowLast.cpiFactor, taxData: TAX, propertyTaxData: PTD,
  }).taxCents;
  assert.ok(lowAt(64) > lowAt(66), `the rebate step must show at the sale: 64 -> ${lowAt(64)}, 66 -> ${lowAt(66)}`);
  assert.strictEqual(low.sale.cgt.taxCents, lowAt(66));
  assert.notStrictEqual(low.sale.cgt.taxCents, lowAt(64));
  assert.match(out.basis.ageConvention, /age \+ y - 1/);
  assert.ok(out.notes.some((n) => /Age advances one year per plan year: year 1 is assessed at 64 and the sale year at 66/.test(n)));
  // A flat taxpayer has no age and says so.
  const flat = buyToLet({ ...CASH, holdYears: 1, taxpayer: FLAT45 });
  assert.strictEqual(flat.basis.ageConvention, null);
  assert.strictEqual(flat.basis.ageAtSale, null);
  // The stress path settles the sale at the same age.
  const cmp = propertyVsPortfolio({ ...CASH, holdYears: 3, rent, taxpayer, allowances: { cgtExclusionShare: 1 }, portfolioLeg: simpleLeg, stress: { priceFallFractions: [0], bondRateShock: 0 } });
  assert.strictEqual(cmp.stress.priceFall[0].cgtCents, out.sale.cgt.taxCents);
  // An age that would leave the person's range before the sale is refused up front.
  refuses({ ...CASH, holdYears: 30, taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: 100000, age: 100 } }, /assessed at 129 in the sale year/);
});

// ---------------------------------------------------------------------------
// the two registry figures that were read and never consulted
// ---------------------------------------------------------------------------

test('transferDuty.vatTransactionsExempt gates the zero-duty branch: a VAT purchase is refused when the registry says duty is payable, and when the flag is absent', () => {
  const base = { priceCents: 250000000, purchaseType: PURCHASE.VAT_INCLUSIVE, brackets: PTD.transferDuty.brackets };
  assert.strictEqual(PTD.transferDuty.vatTransactionsExempt, 1);
  assert.strictEqual(transferDuty({ ...base, vatTransactionsExempt: 1 }).dutyCents, 0);
  assert.throws(() => transferDuty({ ...base, vatTransactionsExempt: 0 }), (e) => e instanceof PropertyRefusal && /duty IS payable on a VAT transaction/.test(e.reason) && /transferDuty\.vatTransactionsExempt/.test(e.reason));
  assert.throws(() => transferDuty(base), (e) => e instanceof PropertyRefusal && /transferDuty\.vatTransactionsExempt/.test(e.reason));
  // A duty-bearing purchase does not need the flag.
  assert.doesNotThrow(() => transferDuty({ ...base, purchaseType: PURCHASE.TRANSFER_DUTY }));
  // Through the seam: a bundle whose flag is 0 refuses the whole run.
  const ptd = JSON.parse(JSON.stringify(PTD));
  ptd.transferDuty.vatTransactionsExempt = 0;
  assert.throws(() => acquisitionCosts({ priceCents: 250000000, depositCents: 25000000, purchaseType: PURCHASE.VAT_INCLUSIVE, transferCostsCents: 0, bondCostsCents: 0, brackets: ptd.transferDuty.brackets, vatTransactionsExempt: ptd.transferDuty.vatTransactionsExempt }), (e) => /duty IS payable/.test(e.reason));
  refuses({ ...GEARED, holdYears: 1, purchaseType: PURCHASE.VAT_INCLUSIVE, propertyTaxData: ptd }, /duty IS payable on a VAT transaction/);
  const ok = buyToLet({ ...GEARED, holdYears: 1, purchaseType: PURCHASE.VAT_INCLUSIVE });
  assert.strictEqual(ok.acquisition.dutyCents, 0);
  assert.match(ok.acquisition.duty.note, /vatTransactionsExempt = 1/);
});

test('s20a.residentialLettingMinShareOfYear is the second half of the suspect-trade test: 100% non-relatives for less than half the year is still a suspect trade', () => {
  assert.strictEqual(PTD.s20a.residentialLettingMinShareOfYear, 0.5);
  const shortYear = { unrelatedUseShare: 1, unrelatedUseShareOfYear: 0.4 };
  refuses({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: shortYear, taxpayer: TOP_BRACKET }, /for 40% of the year.*FIRST loss year/s);
  const fenced = buyToLet({ ...GEARED, holdYears: 1, lossTreatment: LOSS_TREATMENT.RING_FENCED_FROM_START, letting: shortYear, taxpayer: TOP_BRACKET });
  assert.strictEqual(fenced.basis.suspectTrade, true);
  assert.strictEqual(fenced.basis.unrelatedUseShareOfYear, 0.4);
  assert.strictEqual(fenced.years[0].ringFenced, true);
  // Exactly half the year clears it (the law says "at least half").
  const half = buyToLet({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: { unrelatedUseShare: 1, unrelatedUseShareOfYear: 0.5 }, taxpayer: TOP_BRACKET });
  assert.strictEqual(half.basis.suspectTrade, false);
  // Under OFFSET the short year is warned about, and the full year is not.
  const warned = buyToLet({ ...GEARED, holdYears: 1, letting: shortYear, taxpayer: TOP_BRACKET });
  assert.ok(warned.warnings.some((w) => /suspect trade/.test(w)));
  const clean = buyToLet({ ...GEARED, holdYears: 1, letting: ARMS_LENGTH, taxpayer: TOP_BRACKET });
  assert.ok(!clean.warnings.some((w) => /suspect trade/.test(w)));
  // The share of the year is required wherever letting is given, with a typed reason.
  refuses({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: { unrelatedUseShare: 1 }, taxpayer: TOP_BRACKET }, /letting\.unrelatedUseShareOfYear must be given/);
  refuses({ ...GEARED, letting: { unrelatedUseShare: 1 } }, /letting\.unrelatedUseShareOfYear must be given/);
  // Both ids are now consulted by logic, not only listed at the seam.
  assert.ok(PROPERTY_ASSUMPTION_IDS.includes('transferDuty.vatTransactionsExempt'));
  assert.ok(PROPERTY_ASSUMPTION_IDS.includes('s20a.residentialLettingMinShareOfYear'));
});

// ---------------------------------------------------------------------------
// the offset warning a top-bracket taxpayer was owed
// ---------------------------------------------------------------------------

test('under OFFSET a top-bracket arm\'s-length taxpayer is warned in the year the s20A(2)(a) count is met, and a gated-out taxpayer is not', () => {
  const top = buyToLet({ ...GEARED, taxpayer: TOP_BRACKET, letting: ARMS_LENGTH });
  assert.ok(top.years.every((y) => y.lossYear), 'this case must lose every year');
  const w = top.warnings.filter((x) => /Section 20A\(2\)\(a\)/.test(x));
  assert.strictEqual(w.length, 1);
  assert.match(w[0], /met the loss-year count in year 3 \(3 loss years in the 5 ending with it\)/);
  assert.match(w[0], /at or above the top marginal bracket/);
  assert.match(w[0], /s20A\(3\)/);
  assert.match(w[0], /ring_fenced_when_triggered/);
  // The refund is still credited in full: this is a warning, not a change of treatment.
  for (const y of top.years) assert.ok(y.taxAssessedCents < 0 && y.ringFenced === false);
  // Same without a letting block: the count runs regardless.
  assert.ok(buyToLet({ ...GEARED, taxpayer: TOP_BRACKET }).warnings.some((x) => /Section 20A\(2\)\(a\)/.test(x)));
  // Below the gate nothing can be ring-fenced, so no warning.
  const below = buyToLet(GEARED);
  assert.ok(below.years.every((y) => y.lossYear));
  assert.ok(!below.warnings.some((x) => /20A\(2\)\(a\)/.test(x)));
  // Exactly at the threshold the law says "equals or exceeds", so the warning fires.
  assert.ok(buyToLet({ ...GEARED, taxpayer: { ...TOP_BRACKET, taxableIncome: PTD.s20a.topBracketFrom } }).warnings.some((x) => /20A\(2\)\(a\)/.test(x)));
  // Gate off: the count alone reaches everyone, flat taxpayers included.
  const off = buyToLet({ ...GEARED, taxpayer: FLAT45, propertyTaxData: PTD_NO_GATE });
  assert.ok(off.warnings.some((x) => /20A\(2\)\(a\).*gate is switched off/.test(x)));
  // Fewer loss years than the count needs: no warning.
  assert.ok(!buyToLet({ ...GEARED, holdYears: 2, taxpayer: TOP_BRACKET }).warnings.some((x) => /20A\(2\)\(a\)/.test(x)));
  // A suspect trade gets its own warning instead, not both.
  const suspect = buyToLet({ ...GEARED, taxpayer: TOP_BRACKET, letting: TO_RELATIVES });
  assert.ok(suspect.warnings.some((x) => /suspect trade/.test(x)));
  assert.ok(!suspect.warnings.some((x) => /20A\(2\)\(a\)/.test(x)));
});

// ---------------------------------------------------------------------------
// the taxpayer is a natural person
// ---------------------------------------------------------------------------

test('the model says it is for a natural person, on the flat basis too, and refuses a company or trust by name', () => {
  const flat = buyToLet({ ...CASH, holdYears: 1, taxpayer: { basis: TAX_BASIS.FLAT, rate: 0.27 } });
  assert.strictEqual(flat.basis.taxpayerEntity, TAXPAYER_ENTITY.NATURAL_PERSON);
  assert.ok(flat.notes.some((n) => /natural person/.test(n) && /company or trust is out of scope/.test(n) && /never a company or trust rate/.test(n)));
  assert.ok(flat.sale.cgt.notes.some((n) => /natural person/.test(n) && /company or trust/.test(n)));
  // saleCgt on its own, on both the gain and the loss branch.
  const gain = saleCgt({ proceedsCents: 300000000, sellingCostsCents: 0, baseCostCents: 200000000, exclusionShare: 1, primaryResidence: false, taxpayer: FLAT45, taxData: TAX, propertyTaxData: PTD });
  const loss = saleCgt({ proceedsCents: 100000000, sellingCostsCents: 0, baseCostCents: 200000000, exclusionShare: 1, primaryResidence: false, taxpayer: FLAT45, taxData: TAX, propertyTaxData: PTD });
  for (const r of [gain, loss]) assert.ok(r.notes.some((n) => /natural person/.test(n) && /company or trust/.test(n)));
  // Declared as anything else, refused before a cent is computed.
  for (const entity of ['company', 'trust', 'special_trust']) {
    refuses({ ...CASH, holdYears: 1, taxpayer: { basis: TAX_BASIS.FLAT, rate: 0.27, entity } }, /natural person only.*company or trust/s);
    assert.throws(() => saleCgt({ proceedsCents: 1, sellingCostsCents: 0, baseCostCents: 0, exclusionShare: 0, primaryResidence: false, taxpayer: { basis: TAX_BASIS.FLAT, rate: 0.27, entity }, taxData: TAX, propertyTaxData: PTD }), (e) => e instanceof PropertyRefusal && /natural person only/.test(e.reason));
  }
  // Declared as a natural person, it runs as before.
  const declared = buyToLet({ ...CASH, holdYears: 1, taxpayer: { ...FLAT45, entity: TAXPAYER_ENTITY.NATURAL_PERSON } });
  assert.strictEqual(declared.sale.cgt.taxCents, buyToLet({ ...CASH, holdYears: 1, taxpayer: FLAT45 }).sale.cgt.taxCents);
});

// ---------------------------------------------------------------------------
// layer 4 — refusals
// ---------------------------------------------------------------------------

function refuses(input, re) {
  assert.throws(() => buyToLet(input), (e) => {
    assert.ok(e instanceof PropertyRefusal, `expected PropertyRefusal, got ${e.name}: ${e.message}`);
    assert.match(e.reason, re);
    return true;
  });
}

test('every fork is refused when missing or wrong, with the enum in the reason', () => {
  refuses({ ...GEARED, lossTreatment: undefined }, /lossTreatment must be one of 'offset'/);
  refuses({ ...GEARED, settlement: 'whenever' }, /settlement must be one of 'in_year', 'lagged'/);
  refuses({ ...GEARED, purchaseType: undefined }, /purchaseType must be one of/);
  refuses({ ...GEARED, taxpayer: { basis: 'guess' } }, /taxpayer.basis must be one of/);
  refuses({ ...GEARED, costs: { ...GEARED.costs, vatOnManagement: undefined } }, /vatOnManagement must be stated/);
  refuses({ ...GEARED, sale: { ...GEARED.sale, vatOnCommission: 'yes' } }, /vatOnCommission must be stated/);
});

test('bond and deposit must agree, and rates must be tagged', () => {
  refuses({ ...GEARED, bond: null }, /no bond was given/);
  refuses({ ...CASH, bond: { annualRate: NOM105, termYears: 20 } }, /nothing to borrow/);
  refuses({ ...CASH, serviceFeeMonthlyCents: 6000 }, /no monthly bond service fee/);
  refuses({ ...GEARED, serviceFeeMonthlyCents: undefined }, /nca\.monthlyServiceFeeCap/);
  refuses({ ...GEARED, bond: { annualRate: 0.105, termYears: 20 } }, /tagged annual rate/);
  refuses({ ...GEARED, growth: 0.045 }, /tagged annual rate/);
  refuses({ ...GEARED, depositCents: 160000000 }, /exceeds the price/);
  refuses({ ...GEARED, bond: { annualRate: NOM105, termYears: 20.5 } }, /whole number of years/);
});

test('ranges: vacancy below 1, fractions in [0,1], whole years, integer cents', () => {
  refuses({ ...GEARED, rent: { ...GEARED.rent, vacancyFraction: 1 } }, /vacancyFraction/);
  refuses({ ...GEARED, costs: { ...GEARED.costs, maintenanceFractionOfRent: 1.2 } }, /maintenanceFractionOfRent/);
  refuses({ ...GEARED, holdYears: 0 }, /holdYears/);
  refuses({ ...GEARED, holdYears: 2.5 }, /holdYears/);
  refuses({ ...GEARED, rent: { ...GEARED.rent, monthlyCents: 11000.5 } }, /whole number of cents/);
  refuses({ ...GEARED, costs: { ...GEARED.costs, leviesMonthlyCents: -1 } }, /cannot be below/);
  refuses({ ...GEARED, allowances: { cgtExclusionShare: 2 } }, /cgtExclusionShare/);
});

test('an offset loss that would take taxable income below zero is refused with the year named', () => {
  refuses({ ...GEARED, taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: 10000, age: 40 } }, /In year 1 the rental loss/);
});

test('the s20A gate: ring-fenced modes need the top bracket (or the gate off), and a flat taxpayer cannot be gated', () => {
  refuses({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: ARMS_LENGTH }, /below the top marginal bracket.*UNVERIFIED law/s);
  refuses({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: ARMS_LENGTH, taxpayer: FLAT45 }, /flat-rate.*taxable income to test/s);
  // Gate off: the same inputs run.
  assert.doesNotThrow(() => buyToLet({ ...GEARED, propertyTaxData: PTD_NO_GATE, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: ARMS_LENGTH }));
  const off = buyToLet({ ...GEARED, propertyTaxData: PTD_NO_GATE, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: ARMS_LENGTH });
  assert.strictEqual(off.basis.s20aGateApplied, false);
  assert.ok(off.notes.some((n) => /switched off/.test(n)));
  // Exactly at the threshold passes (the law says "equals or exceeds").
  assert.doesNotThrow(() => buyToLet({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: ARMS_LENGTH, taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: PTD.s20a.topBracketFrom, age: 40 } }));
});

test('the suspect-trade test: relative occupancy decides the mode, and letting is required for a ring-fenced mode', () => {
  refuses({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_FROM_START, taxpayer: TOP_BRACKET }, /letting: \{ unrelatedUseShare, unrelatedUseShareOfYear \}/);
  refuses({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_FROM_START, letting: { unrelatedUseShare: 0.8, unrelatedUseShareOfYear: 0.5 }, taxpayer: TOP_BRACKET }, /NOT a suspect trade/);
  refuses({ ...GEARED, lossTreatment: LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, letting: { unrelatedUseShare: 0.79, unrelatedUseShareOfYear: 1 }, taxpayer: TOP_BRACKET }, /FIRST loss year/);
  // Offsetting a suspect trade's losses is allowed but warned.
  const warned = buyToLet({ ...GEARED, holdYears: 1, letting: TO_RELATIVES, taxpayer: TOP_BRACKET });
  assert.ok(warned.warnings.some((w) => /suspect trade/.test(w)));
});

test('primaryResidence is refused everywhere it could appear', () => {
  refuses({ ...GEARED, primaryResidence: false }, /sibling/);
  assert.throws(() => saleCgt({ proceedsCents: 1, sellingCostsCents: 0, baseCostCents: 0, exclusionShare: 0, primaryResidence: true, taxpayer: FLAT45, taxData: TAX, propertyTaxData: PTD }), (e) => /cgt\.primaryResidenceGainExclusion/.test(JSON.stringify(e.detail)) && /3000000\.00/.test(e.reason));
  assert.throws(() => saleCgt({ proceedsCents: 1, sellingCostsCents: 0, baseCostCents: 0, exclusionShare: 0, primaryResidence: 'no', taxpayer: FLAT45, taxData: TAX, propertyTaxData: PTD }), (e) => /primaryResidence must be stated/.test(e.reason));
});

test('the fee helpers refuse a value in no band, a stepped schedule with a rate, and an unstated VAT switch', () => {
  assert.throws(() => steppedFee({ valueCents: 0, rows: PTD.deeds.transferFeeRows }), (e) => /valueCents cannot be below 1/.test(e.reason));
  assert.throws(() => steppedFee({ valueCents: 100, rows: [{ from: 0, to: null, base: 10, rate: 0.5 }] }), (e) => /wrong kind/.test(e.reason));
  assert.throws(() => bondInitiationFee({ bondPrincipalCents: 135000000, nca: PTD.nca, vatRate: 0.15 }), (e) => /vatOnFee must be stated/.test(e.reason));
  assert.throws(() => bondInitiationFee({ bondPrincipalCents: 135000000, nca: {}, vatRate: 0.15, vatOnFee: true }), (e) => /nca\.bondInitiationFeeBase/.test(e.reason));
  assert.throws(() => transactionCosts({ priceCents: 150000000, bondPrincipalCents: 135000000, sundriesCents: 0, propertyTaxData: PTD }), (e) => /vatOnInitiationFee must be stated/.test(e.reason));
  assert.throws(() => transferDuty({ priceCents: 250000000, purchaseType: PURCHASE.TRANSFER_DUTY, brackets: PTD.transferDuty.brackets.map((r, i) => (i === 1 ? { ...r, base: 5 } : r)) }), (e) => /does not add up/.test(e.reason));
});

test('s20aTriggered refuses malformed flags and an impossible trigger', () => {
  assert.throws(() => s20aTriggered({ lossYearFlags: [], lossYearsRequired: 3, lossWindowYears: 5 }), (e) => e instanceof PropertyRefusal);
  assert.throws(() => s20aTriggered({ lossYearFlags: [true, 1], lossYearsRequired: 3, lossWindowYears: 5 }), (e) => /true or false/.test(e.reason));
  assert.throws(() => s20aTriggered({ lossYearFlags: [true], lossYearsRequired: 6, lossWindowYears: 5 }), (e) => /at least lossYearsRequired/.test(e.reason));
});
