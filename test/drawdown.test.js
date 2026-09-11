// Tests for src/lib/drawdown.js.
//
// Three layers, in order of how much they would cost if they were missing:
//
//   1. GOLDEN CASES. Worked examples whose expected numbers come from the
//      specification and from the Government Gazette notice behind the living
//      annuity band — never from running this module. A golden derived from our
//      own output is a snapshot of whatever bug was present the day it was
//      taken.
//   2. RECONCILIATION. Schedules are asserted with strictEqual on integers and
//      no tolerance. Cents either add up or they do not.
//   3. STRUCTURE AND REFUSAL. That compliance cannot be read as sustainability,
//      that the module refuses where it cannot answer, and that the refusals
//      say something a person could act on.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as D from '../src/lib/drawdown.js';
import { annualEffective } from '../src/lib/rates.js';
import { toCents } from '../src/lib/money.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const MODULE_PATH = fileURLToPath(new URL('../src/lib/drawdown.js', import.meta.url));

const golden = JSON.parse(readFileSync(new URL('./golden/drawdown.json', import.meta.url), 'utf8'));

const REAL_2PC = annualEffective(0.02);
const POT = toCents(5339456.58);

// The band as the Gazette notice states it. It is a TEST FIXTURE, not a
// default: the module has no band of its own and the application wires this in
// from assumptions.js.
const GN290_BAND = Object.freeze({
  minRate: 0.025,
  maxRate: 0.175,
  asOf: '2009-03-11',
  sourceUrl: 'https://www.gov.za/sites/default/files/gcis_document/201409/32005290.pdf',
  note: 'Government Notice 290, Gazette 32005, under the Income Tax Act definition of "living annuity"',
});

function at(object, path) {
  return path.split('.').reduce((acc, key) => (acc === undefined || acc === null ? acc : acc[key]), object);
}

// ---------------------------------------------------------------------------
// 1. Golden cases
// ---------------------------------------------------------------------------

test('every golden case cites a source that is not this module', () => {
  // A golden whose provenance is "what it printed last time" locks in bugs, so
  // the wording is checked as well as the number.
  const selfReferential = /our output|this code|the app|observed/i;
  assert.ok(golden.cases.length > 0, 'the golden file must actually contain cases');
  for (const g of golden.cases) {
    assert.ok(typeof g.id === 'string' && g.id.length > 0, 'every case needs an id');
    assert.ok(typeof g.fn === 'string' && typeof D[g.fn] === 'function', `${g.id}: fn must name an export`);
    assert.ok(g.args && typeof g.args === 'object', `${g.id}: args must be an object`);
    assert.ok(g.expect && typeof g.expect === 'object', `${g.id}: expect must be an object of field paths`);
    assert.ok(typeof g.source === 'string' && g.source.length > 40, `${g.id}: source must say where the number came from`);
    assert.ok(typeof g.note === 'string' && g.note.length > 0, `${g.id}: note must explain why the case exists`);
    assert.ok(typeof g.unit === 'string' && g.unit.length > 0, `${g.id}: unit must be stated`);
    assert.equal(selfReferential.test(g.source), false, `${g.id}: source is self-referential`);
  }
});

for (const g of golden.cases) {
  test(`golden: ${g.id}`, () => {
    const result = D[g.fn](g.args);
    for (const [path, expected] of Object.entries(g.expect)) {
      const actual = at(result, path);
      const tol = g.tol && g.tol[path] !== undefined ? g.tol[path] : 0;
      if (typeof expected === 'number') {
        assert.equal(typeof actual, 'number', `${g.id}.${path}: expected a number, got ${actual}`);
        if (tol === 0) {
          assert.equal(actual, expected, `${g.id}.${path}`);
        } else {
          assert.ok(
            Math.abs(actual - expected) <= tol,
            `${g.id}.${path}: ${actual} is not within ${tol} of ${expected}`
          );
        }
      } else {
        assert.deepEqual(actual, expected, `${g.id}.${path}`);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// 2. Reconciliation — integers, no tolerance
// ---------------------------------------------------------------------------

function assertReconciles(schedule) {
  let capital = 0;
  let growth = 0;
  let withdrawal = 0;
  let running = schedule.openingBalanceCents;

  for (const row of schedule.rows) {
    assert.equal(Number.isInteger(row.openingCents), true, 'opening must be integer cents');
    assert.equal(Number.isInteger(row.growthCents), true, 'growth must be integer cents');
    assert.equal(Number.isInteger(row.withdrawalCents), true, 'withdrawal must be integer cents');
    assert.equal(Number.isInteger(row.closingCents), true, 'closing must be integer cents');

    assert.strictEqual(row.openingCents, running, `row ${row.period}: opening must be the previous closing`);
    assert.strictEqual(
      row.closingCents,
      row.openingCents + row.growthCents - row.withdrawalCents,
      `row ${row.period}: closing = opening + growth - withdrawal`
    );
    assert.strictEqual(
      row.capitalCents,
      row.withdrawalCents - row.growthCents,
      `row ${row.period}: capital = withdrawal - growth`
    );

    capital += row.capitalCents;
    growth += row.growthCents;
    withdrawal += row.withdrawalCents;
    running = row.closingCents;
  }

  assert.strictEqual(capital, schedule.totals.capitalCents);
  assert.strictEqual(growth, schedule.totals.growthCents);
  assert.strictEqual(withdrawal, schedule.totals.withdrawalCents);
  assert.strictEqual(withdrawal, capital + growth, 'withdrawals = capital + growth');
  assert.strictEqual(
    capital,
    schedule.openingBalanceCents - schedule.closingBalanceCents,
    'capital drawn = the fall in the balance'
  );
}

test('a solved schedule exhausts to exactly zero and reconciles to the cent', () => {
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT,
    returnAnnual: REAL_2PC,
    years: 30,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'real',
    solveIncome: true,
  });

  assert.strictEqual(schedule.rows.length, 360);
  assert.strictEqual(schedule.closingBalanceCents, 0);
  assert.strictEqual(schedule.totals.capitalCents, POT);
  assertReconciles(schedule);

  const final = schedule.rows[359];
  assert.strictEqual(final.isFinal, true);
  assert.strictEqual(final.landedExactly, true);
  // The residue exists and is labelled rather than smeared across the schedule.
  assert.strictEqual(
    final.withdrawalCents - final.scheduledWithdrawalCents,
    final.residueAbsorbedCents
  );
  assert.notStrictEqual(final.residueAbsorbedCents, undefined);
});

test('the same schedule in arrear also lands on zero', () => {
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT,
    returnAnnual: REAL_2PC,
    years: 30,
    frequency: 'monthly',
    timing: D.ARREAR,
    moneyBasis: 'real',
    solveIncome: true,
  });
  assert.strictEqual(schedule.closingBalanceCents, 0);
  assertReconciles(schedule);
  // End-timing pays MORE in decumulation. The opposite of accumulation, and the
  // reason there is no shared "conservative" default.
  assert.ok(schedule.firstPaymentCents > 1965491);
});

test('a chosen terminal value is landed on exactly, not nearly', () => {
  const terminal = toCents(1000000);
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT,
    returnAnnual: REAL_2PC,
    years: 30,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'real',
    solveIncome: true,
    terminalValueCents: terminal,
  });
  assert.strictEqual(schedule.closingBalanceCents, terminal);
  assert.strictEqual(schedule.landedOnTerminalValue, true);
  assertReconciles(schedule);
});

test('an escalating schedule reconciles too, and the income really does step', () => {
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT,
    returnAnnual: annualEffective(0.075),
    years: 30,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'nominal',
    incomeEscalationAnnual: 0.055,
    escalationFrequency: 'annual',
    solveIncome: true,
  });
  assert.strictEqual(schedule.closingBalanceCents, 0);
  assertReconciles(schedule);

  // Correction (e): the FIRST payment is exactly the first payment, and the
  // step happens on the anniversary, not every month.
  assert.strictEqual(schedule.rows[0].scheduledWithdrawalCents, schedule.firstPaymentCents);
  assert.strictEqual(schedule.rows[11].scheduledWithdrawalCents, schedule.firstPaymentCents);
  assert.ok(schedule.rows[12].scheduledWithdrawalCents > schedule.firstPaymentCents);
  assert.strictEqual(
    schedule.rows[12].scheduledWithdrawalCents,
    Math.round(schedule.firstPaymentCents * 1.055)
  );
});

test('the yearly roll-up agrees with the period schedule to the cent', () => {
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT,
    returnAnnual: REAL_2PC,
    years: 30,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'real',
    solveIncome: true,
  });
  const yearly = D.toYearlySchedule(schedule);

  assert.strictEqual(yearly.rows.length, 30);
  assert.strictEqual(yearly.granularity, 'year');
  assert.deepStrictEqual(yearly.totals, schedule.totals);
  assert.strictEqual(yearly.closingBalanceCents, schedule.closingBalanceCents);

  let capital = 0;
  for (const y of yearly.rows) {
    assert.strictEqual(y.periods, 12);
    assert.strictEqual(y.capitalCents, y.withdrawalCents - y.growthCents);
    capital += y.capitalCents;
  }
  assert.strictEqual(capital, schedule.openingBalanceCents);
  assert.strictEqual(yearly.rows[29].closingCents, 0);
});

test('a schedule stops at depletion instead of going negative', () => {
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT,
    returnAnnual: REAL_2PC,
    years: 30,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'real',
    withdrawalCents: toCents(40000),
  });
  assert.strictEqual(schedule.depleted, true);
  assert.ok(schedule.rows.length < 360);
  assert.strictEqual(schedule.closingBalanceCents, 0);
  for (const row of schedule.rows) assert.ok(row.closingCents >= 0, 'no negative balance anywhere');
  assertReconciles(schedule);

  // The last payment is short, and says by how much.
  const final = schedule.rows[schedule.rows.length - 1];
  assert.ok(final.shortfallCents > 0);
  assert.strictEqual(final.withdrawalCents + final.shortfallCents, final.scheduledWithdrawalCents);
});

test('the closed-form term and the integer-cent schedule agree on when the money runs out', () => {
  const longevity = D.howLongWillMoneyLast({
    balanceCents: POT,
    withdrawalCents: toCents(40000),
    returnAnnual: REAL_2PC,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'real',
  });
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT,
    returnAnnual: REAL_2PC,
    years: 30,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'real',
    withdrawalCents: toCents(40000),
  });
  assert.strictEqual(longevity.periodsUntilDepleted, schedule.depletedAtPeriod);
  assert.strictEqual(longevity.fullPaymentsSupported, schedule.rows.length - 1);
  // The closed form is fractional and must sit inside the last period.
  assert.ok(longevity.closedFormPeriods > longevity.fullPaymentsSupported);
  assert.ok(longevity.closedFormPeriods < longevity.periodsUntilDepleted);
});

// ---------------------------------------------------------------------------
// 3. Round trips between the questions
// ---------------------------------------------------------------------------

test('the sustainable income and the required return invert each other', () => {
  const income = D.sustainableIncome({
    potCents: POT, returnAnnual: REAL_2PC, years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  const solved = D.solveRealReturnForIncome({
    potCents: POT, incomeCents: income.firstPaymentCents, years: 30,
    frequency: 'monthly', timing: D.ADVANCE,
  });
  // Rounding the income to whole cents moves the implied return a hair; a
  // hundredth of a basis point is the size of that hair.
  assert.ok(Math.abs(solved.realReturnAnnualEffective - 0.02) < 1e-6);
});

test('the withdrawal rate and the implied return invert each other', () => {
  const swr = D.safeWithdrawalRate({
    years: 30, realReturnAnnual: REAL_2PC, frequency: 'monthly', timing: D.ADVANCE,
  });
  const back = D.impliedRealReturn({
    rate: swr.rate, years: 30, frequency: 'monthly', timing: D.ADVANCE,
  });
  assert.ok(Math.abs(back.realReturnAnnualEffective - 0.02) < 1e-9);
});

test('correction (h): an escalating income equals a level one discounted at j', () => {
  // j = (1+i)/(1+e) - 1 with the ACTUAL escalation, which here is NOT inflation
  // and NOT the return. This is the identity a 75%-of-CPI pension needs.
  const nominal = 0.075;
  const escalation = 0.055;
  const j = (1 + nominal) / (1 + escalation) - 1;

  const escalating = D.sustainableIncome({
    potCents: POT, returnAnnual: annualEffective(nominal), years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
    incomeEscalationAnnual: escalation, escalationFrequency: 'per_period',
  });
  const level = D.sustainableIncome({
    potCents: POT, returnAnnual: annualEffective(j), years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  assert.strictEqual(escalating.firstPaymentCents, level.firstPaymentCents);

  // And the escalation named here is a fraction of CPI, so the naive "escalating
  // means discount at the real rate" shortcut gives a different, wrong answer.
  const cpi = 0.055 / 0.75;
  const naiveReal = (1 + nominal) / (1 + cpi) - 1;
  const naive = D.sustainableIncome({
    potCents: POT, returnAnnual: annualEffective(naiveReal), years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  assert.notStrictEqual(naive.firstPaymentCents, level.firstPaymentCents);
});

test('escalationDiscountRate is the exact ratio, never a subtraction', () => {
  const j = D.escalationDiscountRate(0.075, 0.055);
  assert.ok(Math.abs(j - (1.075 / 1.055 - 1)) < 1e-15);
  assert.notEqual(j, 0.075 - 0.055);
});

test('correction (a): a fee is netted annually, then converted', () => {
  const gross = annualEffective(0.09);
  const net = D.netOfFeeAnnual(gross, 0.015);
  assert.ok(Math.abs(net.value - (1.09 * 0.985 - 1)) < 1e-15);
  // The dimensionally wrong version charges a twelfth of the fee against a full
  // year of growth, and flatters the answer by a visible margin.
  const wrong = 1.09 * (1 - 0.015 / 12) - 1;
  assert.ok(wrong - net.value > 0.01, 'the wrong netting overstates the net return by over a point');
});

test('correction (c): the same rule gives four different numbers, each stamped', () => {
  const seen = new Map();
  for (const frequency of ['monthly', 'annual']) {
    for (const timing of [D.ADVANCE, D.ARREAR]) {
      const r = D.safeWithdrawalRate({
        years: 30, realReturnAnnual: REAL_2PC, frequency, timing,
      });
      assert.strictEqual(r.convention.frequency, frequency);
      assert.strictEqual(r.convention.timing, timing);
      assert.strictEqual(r.convention.moneyBasis, 'real');
      assert.strictEqual(r.convention.preTax, true);
      seen.set(`${frequency}/${timing}`, r.rate);
    }
  }
  const values = [...seen.values()];
  assert.strictEqual(new Set(values).size, 4, 'all four conventions must differ');
  // They are all "about 4.4%", which is exactly why an unstamped figure is
  // useless: the spread is a fifth of a percentage point of the pot per year.
  assert.ok(Math.max(...values) - Math.min(...values) > 0.0008);
});

test('the withdrawal-rate table reproduces the horizon grid', () => {
  const table = D.safeWithdrawalRateTable({
    horizonsYears: [15, 20, 25, 30, 40, 45],
    realReturnsAnnualEffective: [0, 0.01, 0.02, 0.03, 0.04],
    frequency: 'monthly',
    timing: D.ADVANCE,
  });
  const pct = (x) => Number((x * 100).toFixed(2));
  // spec/retirement.json 'swr-safe-withdrawal' declares this grid a required
  // fixture: horizon by real return, initial % of pot, level-real, begin-of-month.
  assert.deepStrictEqual(table.rows.map((r) => r.rates.map(pct)), [
    [6.67, 7.17, 7.70, 8.24, 8.80],
    [5.00, 5.51, 6.05, 6.61, 7.20],
    [4.00, 4.52, 5.07, 5.65, 6.27],
    [3.33, 3.85, 4.42, 5.02, 5.66],
    [2.50, 3.03, 3.62, 4.26, 4.95],
    [2.22, 2.76, 3.35, 4.01, 4.72],
  ]);
  // At a zero real return the rate is simply 1/horizon, which is the sanity
  // anchor the whole table hangs off.
  assert.equal(pct(table.rows[3].rates[0]), Number((100 / 30).toFixed(2)));
});

test('capital preservation and depletion are one function with a toggle', () => {
  const shared = {
    potCents: toCents(10000000), returnAnnual: REAL_2PC,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real', years: 30,
  };
  const preserve = D.capitalStrategy({ ...shared, mode: 'preserve' });
  const deplete = D.capitalStrategy({ ...shared, mode: 'deplete' });

  assert.strictEqual(preserve.terminalValueCents, shared.potCents);
  assert.strictEqual(deplete.terminalValueCents, 0);
  assert.ok(deplete.incomeCents > preserve.incomeCents);

  // Both directions must agree about the same comparison, and the comparison is
  // computed at ONE timing so it is not two conventions quietly stacked.
  assert.ok(Math.abs(preserve.upliftFactor - deplete.upliftFactor) < 1e-9);
  assert.strictEqual(preserve.alternative.incomeCents, deplete.incomeCents);
  assert.strictEqual(deplete.alternative.incomeCents, preserve.incomeCents);
  assert.strictEqual(preserve.costOfPreservationCents, deplete.costOfPreservationCents);

  // Partial preservation sits between the two.
  const partial = D.capitalStrategy({
    ...shared, mode: 'partial', terminalValueCents: toCents(5000000),
  });
  assert.ok(partial.incomeCents > preserve.incomeCents);
  assert.ok(partial.incomeCents < deplete.incomeCents);
});

// ---------------------------------------------------------------------------
// 4. Compliance is not sustainability
// ---------------------------------------------------------------------------

test('a compliance result carries no sustainability verdict at all', () => {
  const compliance = D.complianceCheck({
    assetValueCents: toCents(5000000),
    annualIncomeCents: toCents(875000), // exactly the 17.5% ceiling
    band: GN290_BAND,
    testPoint: 'anniversary',
  });
  assert.strictEqual(compliance.compliant, true);
  assert.strictEqual(compliance.breach, null);
  // Legal, and catastrophic. The object must not contain anything a rendering
  // layer could mistake for "this is fine".
  assert.strictEqual(compliance.sustainability, null);
  assert.strictEqual(compliance.answersSustainability, false);
  assert.strictEqual(Object.isFrozen(compliance), true);
  for (const key of Object.keys(compliance)) {
    assert.equal(/sustainab/i.test(key) && compliance[key] === true, false,
      `no truthy sustainability-shaped field may exist (${key})`);
  }
});

test('combinedVerdict refuses to answer from compliance alone', () => {
  const compliance = D.complianceCheck({
    assetValueCents: toCents(5000000),
    annualIncomeCents: toCents(300000),
    band: GN290_BAND,
    testPoint: 'anniversary',
  });
  assert.throws(
    () => D.combinedVerdict({ compliance }),
    (err) => err instanceof D.DrawdownError && /will not render a verdict from compliance alone/.test(err.reason)
  );
  assert.throws(
    () => D.combinedVerdict({ compliance, sustainability: { kind: 'not-a-sustainability-result' } }),
    D.DrawdownError
  );

  const sustainability = D.howLongWillMoneyLast({
    balanceCents: toCents(5000000),
    withdrawalCents: toCents(25000),
    returnAnnual: REAL_2PC,
    frequency: 'monthly',
    timing: D.ADVANCE,
    moneyBasis: 'real',
  });
  const verdict = D.combinedVerdict({ compliance, sustainability });
  assert.strictEqual(verdict.legal.kind, 'living-annuity-compliance');
  assert.strictEqual(verdict.willItLast.kind, 'sustainability-longevity');
  // Two branches, never merged into a single boolean.
  assert.equal('compliant' in verdict, false);
  assert.equal('ok' in verdict, false);
});

test('the band is never assumed: no band, no answer', () => {
  const call = (band) => D.complianceCheck({
    assetValueCents: toCents(5000000),
    annualIncomeCents: toCents(300000),
    band,
    testPoint: 'anniversary',
  });
  assert.throws(() => call(undefined), (e) => e instanceof D.DrawdownError && /must be supplied/.test(e.reason));
  // Percentages where decimals are meant is the mistake that silently multiplies
  // the ceiling by a hundred, so it is caught rather than accepted.
  assert.throws(() => call({ minRate: 2.5, maxRate: 17.5, asOf: 'x', sourceUrl: 'y' }), D.DrawdownError);
  // A regulated limit with no provenance is exactly the unsourced authority the
  // house rules forbid.
  assert.throws(() => call({ minRate: 0.025, maxRate: 0.175 }), (e) => /asOf/.test(e.reason));
  assert.throws(() => call({ minRate: 0.025, maxRate: 0.175, asOf: '2009-03-11' }), D.DrawdownError);
  // A pre-2007 contract sits on a different band, and that has to just work.
  const older = call({ ...GN290_BAND, minRate: 0.05, maxRate: 0.20 });
  assert.strictEqual(older.compliant, true);
  assert.strictEqual(older.maxAnnualIncomeCents, toCents(1000000));
});

test('correction (i): the band is tested at inception net of costs, and otherwise only on the anniversary', () => {
  assert.throws(
    () => D.complianceCheck({
      assetValueCents: toCents(5000000),
      annualIncomeCents: toCents(300000),
      band: GN290_BAND,
      testPoint: 'monthly',
    }),
    (e) => e instanceof D.DrawdownError && /no monthly test/.test(e.reason)
  );
  // Costs belong to inception only; at the anniversary the test is against the
  // value of the assets.
  assert.throws(
    () => D.complianceCheck({
      assetValueCents: toCents(5000000),
      annualIncomeCents: toCents(300000),
      band: GN290_BAND,
      testPoint: 'anniversary',
      costsCents: toCents(1000),
    }),
    D.DrawdownError
  );

  const gross = D.complianceCheck({
    assetValueCents: toCents(5000000), annualIncomeCents: toCents(125000),
    band: GN290_BAND, testPoint: 'inception',
  });
  const net = D.complianceCheck({
    assetValueCents: toCents(5000000), annualIncomeCents: toCents(125000),
    band: GN290_BAND, testPoint: 'inception', costsCents: toCents(150000),
  });
  assert.strictEqual(gross.electedRate, 0.025);
  assert.ok(net.electedRate > gross.electedRate, 'netting costs raises the elected percentage');
  assert.strictEqual(net.testBaseCents, toCents(4850000));
});

test('the floor forces income the annuitant did not ask for', () => {
  const c = D.complianceCheck({
    assetValueCents: toCents(5000000),
    annualIncomeCents: 0,
    band: GN290_BAND,
    testPoint: 'anniversary',
  });
  assert.strictEqual(c.compliant, false);
  assert.strictEqual(c.breach, 'below_minimum');
  // Not protection: R125,000 of taxable income the annuitant wanted to leave
  // invested.
  assert.strictEqual(c.forcedAnnualIncomeCents, toCents(125000));
});

test('a living annuity collapses rather than depleting, and the loop knows it', () => {
  const projection = D.livingAnnuityProjection({
    startingCapitalCents: POT,
    targetAnnualIncomeCents: toCents(480000),
    returnAnnual: REAL_2PC,
    years: 40,
    band: GN290_BAND,
    moneyBasis: 'real',
    timing: D.ADVANCE,
  });

  assert.strictEqual(projection.rows.length, 40);
  assert.strictEqual(projection.neverDepletes, true);
  // The balance strictly decreases and never reaches zero. A depletion test
  // would not terminate this loop, which is why the year count does.
  for (const row of projection.rows) {
    assert.ok(row.closingCents > 0, `year ${row.year}: the balance must stay positive`);
    assert.ok(row.closingCents < row.openingCents);
  }
  // Every year is inside the band by construction — that is a legal fact and
  // says nothing at all about the income holding up.
  for (const row of projection.rows) {
    assert.ok(row.appliedRate >= GN290_BAND.minRate - 1e-12);
    assert.ok(row.appliedRate <= GN290_BAND.maxRate + 1e-12);
  }
  // The failure is the cap binding, and after it binds the income falls every
  // single year while remaining perfectly compliant.
  assert.strictEqual(projection.firstCappedYear, 8);
  for (let y = projection.firstCappedYear; y < 40; y++) {
    assert.ok(projection.rows[y].annualIncomeCents < projection.rows[y - 1].annualIncomeCents);
  }
  assert.ok(projection.rows[19].perMonthIncomeCents < projection.rows[0].perMonthIncomeCents * 0.12);
});

// ---------------------------------------------------------------------------
// 5. Sequence of returns
// ---------------------------------------------------------------------------

test('with no cashflow every ordering gives the identical answer', () => {
  const result = D.sequenceOfReturns({
    startingValueCents: toCents(1000000),
    annualReturns: [0.30, 0.10, 0.05, -0.20, -0.10],
    annualCashflowCents: 0,
    cashflowTiming: 'start_of_period',
  });
  const terminals = Object.values(result.orderings).map((o) => o.terminalValueCents);
  assert.strictEqual(new Set(terminals).size, 1, 'multiplication commutes');
  assert.strictEqual(terminals[0], toCents(1081080));
  assert.strictEqual(result.spreadCents, 0);
  assert.strictEqual(result.noCashflowOrderIndependent, true);
});

test('the direction reverses between the saver and the retiree', () => {
  const shared = {
    startingValueCents: toCents(1000000),
    annualReturns: [0.30, 0.10, 0.05, -0.20, -0.10],
    cashflowTiming: 'start_of_period',
    orderings: ['as_entered', 'reversed', 'worst_first'],
  };
  const drawing = D.sequenceOfReturns({ ...shared, annualCashflowCents: toCents(-60000) });
  const saving = D.sequenceOfReturns({ ...shared, annualCashflowCents: toCents(60000) });

  assert.strictEqual(drawing.worstOrdering, 'worst_first');
  assert.strictEqual(saving.bestOrdering, 'worst_first');
  // Same five returns, same average, same starting value: only the sign of the
  // cashflow changed, and the ranking flipped end to end.
  assert.ok(Math.abs(drawing.geometricMeanReturn - saving.geometricMeanReturn) < 1e-15);
});

test('a ruinous draw is clamped at zero and reported, not carried negative', () => {
  const result = D.sequenceOfReturns({
    startingValueCents: toCents(100000),
    annualReturns: [-0.50, 0.30, 0.30],
    annualCashflowCents: toCents(-60000),
    cashflowTiming: 'start_of_period',
    orderings: ['as_entered'],
  });
  const run = result.orderings.as_entered;
  assert.strictEqual(run.terminalValueCents, 0);
  assert.strictEqual(run.ruinedInPeriod, 2);
  for (const step of run.path) assert.ok(step.closingCents >= 0);
});

test('the ordering is stable, so equal returns cannot reorder unpredictably', () => {
  const a = D.sequenceOfReturns({
    startingValueCents: toCents(1000000),
    annualReturns: [0.05, 0.05, 0.05, -0.10],
    annualCashflowCents: toCents(-50000),
    cashflowTiming: 'end_of_period',
    orderings: ['worst_first', 'best_first'],
  });
  const b = D.sequenceOfReturns({
    startingValueCents: toCents(1000000),
    annualReturns: [0.05, 0.05, 0.05, -0.10],
    annualCashflowCents: toCents(-50000),
    cashflowTiming: 'end_of_period',
    orderings: ['worst_first', 'best_first'],
  });
  assert.deepStrictEqual(
    a.orderings.worst_first.series,
    b.orderings.worst_first.series
  );
  assert.deepStrictEqual([...a.orderings.best_first.series], [0.05, 0.05, 0.05, -0.10]);
});

// ---------------------------------------------------------------------------
// 6. Refusals — where the module will not guess
// ---------------------------------------------------------------------------

test('correction (f): the unreachable-pot guard is gated on timing', () => {
  const args = {
    potCents: toCents(30000), incomeCents: toCents(40000), years: 30, frequency: 'monthly',
  };
  // In advance the first payment leaves before any interest, so no rate solves it.
  assert.throws(
    () => D.solveRealReturnForIncome({ ...args, timing: D.ADVANCE }),
    (err) => err instanceof D.DrawdownError
      && /unreachable/.test(err.reason)
      && /30000\.00/.test(err.reason)
      && /40000\.00/.test(err.reason)
  );
  // In arrear the present value tends to zero as the rate grows, so it IS
  // reachable — at an absurd rate. Applying the advance guard here would reject
  // valid input.
  const arrear = D.solveRealReturnForIncome({ ...args, timing: D.ARREAR });
  assert.ok(Number.isFinite(arrear.realReturnAnnualEffective));
  assert.ok(arrear.realReturnAnnualEffective > 1);
});

test('no plausibility verdict is offered without a sourced reference range', () => {
  const silent = D.solveRealReturnForIncome({
    potCents: POT, incomeCents: toCents(40000), years: 30,
    frequency: 'monthly', timing: D.ADVANCE,
  });
  assert.strictEqual(silent.verdict, null);
  assert.match(silent.verdictWithheld, /assumptions\.js/);

  const judged = D.solveRealReturnForIncome({
    potCents: POT, incomeCents: toCents(40000), years: 30,
    frequency: 'monthly', timing: D.ADVANCE,
    plausibilityBand: { lowRate: 0.0, highRate: 0.06 },
  });
  assert.strictEqual(judged.verdict, 'above the supplied reference range');
});

test('a non-whole number of payments is refused, never truncated', () => {
  assert.throws(
    () => D.sustainableIncome({
      potCents: POT, returnAnnual: REAL_2PC, years: 20.05,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
    }),
    (err) => err instanceof D.DrawdownError && /not a whole number/.test(err.reason)
  );
  // One month is a legitimate term; it just has to be expressed as one.
  const oneMonth = D.sustainableIncome({
    potCents: POT, returnAnnual: REAL_2PC, years: 1 / 12,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  assert.strictEqual(oneMonth.periods, 1);
  assert.strictEqual(oneMonth.firstPaymentCents, POT);
});

test('preservation at a non-positive real return is refused, not returned as zero', () => {
  assert.throws(
    () => D.capitalStrategy({
      potCents: toCents(10000000), returnAnnual: annualEffective(-0.0093),
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real', mode: 'preserve',
    }),
    (err) => err instanceof D.DrawdownError && /no return to live on/.test(err.reason)
  );
  // Depleting at a negative real return is ordinary in South Africa and must
  // work: 6% nominal against 7% CPI is -0.93% real.
  const deplete = D.capitalStrategy({
    potCents: toCents(10000000), returnAnnual: annualEffective(1.06 / 1.07 - 1),
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real', mode: 'deplete', years: 30,
  });
  assert.ok(deplete.incomeCents > 0);
  assert.strictEqual(deplete.alternative, null);
  assert.match(deplete.alternativeWithheld, /no return to live on/);
});

test('timing and money basis are required, with reasons a person can read', () => {
  const base = {
    potCents: POT, returnAnnual: REAL_2PC, years: 30, frequency: 'monthly',
  };
  assert.throws(
    () => D.sustainableIncome({ ...base, moneyBasis: 'real' }),
    (e) => e instanceof D.DrawdownError && /timing must be/.test(e.reason)
  );
  assert.throws(
    () => D.sustainableIncome({ ...base, timing: D.ADVANCE }),
    (e) => e instanceof D.DrawdownError && /moneyBasis must be/.test(e.reason)
  );
  assert.throws(
    () => D.sustainableIncome({ ...base, timing: D.ADVANCE, moneyBasis: 'real', frequency: 'weekly' }),
    (e) => e instanceof D.DrawdownError && /frequency must be one of/.test(e.reason)
  );
});

test('money crossing the boundary must be integer cents', () => {
  assert.throws(
    () => D.sustainableIncome({
      potCents: 5339456.58, returnAnnual: REAL_2PC, years: 30,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
    }),
    (e) => e instanceof D.DrawdownError && /whole number of cents/.test(e.reason)
  );
});

test('a terminal value that costs more than the pot is refused with both figures', () => {
  assert.throws(
    () => D.sustainableIncome({
      potCents: toCents(1000000), returnAnnual: REAL_2PC, years: 30,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
      terminalValueCents: toCents(5000000),
    }),
    (e) => e instanceof D.DrawdownError && /needs contributions, not a drawdown/.test(e.reason)
  );
  assert.throws(
    () => D.capitalStrategy({
      potCents: toCents(1000000), returnAnnual: REAL_2PC, frequency: 'monthly',
      timing: D.ADVANCE, moneyBasis: 'real', mode: 'partial', years: 30,
      terminalValueCents: toCents(2000000),
    }),
    D.DrawdownError
  );
});

test('an uplift cannot be produced without the horizon it depends on', () => {
  assert.throws(
    () => D.capitalStrategy({
      potCents: toCents(10000000), returnAnnual: REAL_2PC, frequency: 'monthly',
      timing: D.ADVANCE, moneyBasis: 'real', mode: 'deplete',
    }),
    (e) => e instanceof D.DrawdownError && /needs a horizon/.test(e.reason)
  );
});

test('sequenceOfReturns takes an explicit series and will not invent one', () => {
  assert.throws(
    () => D.sequenceOfReturns({
      startingValueCents: toCents(1000000), annualReturns: [],
      annualCashflowCents: 0, cashflowTiming: 'start_of_period',
    }),
    (e) => e instanceof D.DrawdownError && /deterministic on purpose/.test(e.reason)
  );
  assert.throws(
    () => D.sequenceOfReturns({
      startingValueCents: toCents(1000000), annualReturns: [0.1],
      annualCashflowCents: 0, cashflowTiming: 'sometimes',
    }),
    D.DrawdownError
  );
});

test('every refusal is a DrawdownError carrying a plain-English reason', () => {
  const attempts = [
    () => D.sustainableIncome({ potCents: 0, returnAnnual: REAL_2PC, years: 30, frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real' }),
    () => D.howLongWillMoneyLast({ balanceCents: POT, withdrawalCents: 0, returnAnnual: REAL_2PC, frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real' }),
    () => D.livingAnnuityProjection({ startingCapitalCents: POT, targetAnnualIncomeCents: 0, returnAnnual: REAL_2PC, years: 12.5, band: GN290_BAND, moneyBasis: 'real', timing: D.ADVANCE }),
    () => D.capitalStrategy({ potCents: POT, returnAnnual: REAL_2PC, frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real', mode: 'whatever' }),
    () => D.toYearlySchedule({ kind: 'not-a-schedule' }),
    () => D.impliedRealReturn({ rate: 0, years: 30, frequency: 'monthly', timing: D.ADVANCE }),
  ];
  for (const attempt of attempts) {
    assert.throws(attempt, (err) => {
      assert.ok(err instanceof D.DrawdownError, `expected a DrawdownError, got ${err.name}`);
      assert.equal(typeof err.reason, 'string');
      // A refusal that says "invalid input" teaches nobody anything.
      assert.ok(err.reason.length > 30, `reason too terse: ${err.reason}`);
      assert.ok(/ /.test(err.reason.trim()), 'the reason must be a sentence, not a code');
      return true;
    });
  }
});

// ---------------------------------------------------------------------------
// 7. Purity
// ---------------------------------------------------------------------------

test('the module is pure: no browser, no clock, no randomness', () => {
  const source = readFileSync(MODULE_PATH, 'utf8');
  // Assembled from fragments so this test file does not itself trip a
  // repository-wide scan for the same words.
  const banned = [
    ['docu' + 'ment', /\bdocu(?:ment)\b/],
    ['win' + 'dow', /\bwin(?:dow)\b/],
    ['local' + 'Storage', /local(?:Storage)/],
    ['fet' + 'ch', /\bfet(?:ch)\s*\(/],
    ['Da' + 'te', /\bDa(?:te)\b/],
    ['Math.ran' + 'dom', /Math\.ran(?:dom)/],
    ['process', /\bprocess\./],
  ];
  for (const [name, pattern] of banned) {
    assert.equal(pattern.test(source), false, `src/lib must not reference ${name}`);
  }
  // And no imports beyond the library's own kernel. Anchored to the start of a
  // line so that the word "from" inside a prose message is not mistaken for an
  // import statement.
  const imports = [...source.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+'([^']+)'/gm)].map((m) => m[1]);
  assert.ok(imports.length >= 4, 'the kernel imports should be found');
  for (const spec of imports) {
    assert.ok(spec.startsWith('./'), `unexpected import ${spec}: src/lib has no dependencies`);
  }
  assert.ok(HERE.length > 0);
});

test('results are frozen, so a rendering layer cannot quietly edit a number', () => {
  const income = D.sustainableIncome({
    potCents: POT, returnAnnual: REAL_2PC, years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  assert.strictEqual(Object.isFrozen(income), true);
  assert.strictEqual(Object.isFrozen(income.convention), true);
  assert.throws(() => { 'use strict'; income.firstPaymentCents = 1; }, TypeError);
});

test('the same inputs give the same cents every time', () => {
  const call = () => D.projectDrawdown({
    openingBalanceCents: POT, returnAnnual: REAL_2PC, years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real', solveIncome: true,
  });
  assert.deepStrictEqual(call().rows, call().rows);
});

// ---------------------------------------------------------------------------
// 8. Regressions. Each of these fails against the code as it stood before the
//    fix beside it, and each names the wrong number rather than just asserting
//    the right one — a regression test that does not say what it caught is a
//    tripwire nobody can read.
// ---------------------------------------------------------------------------

test('regression: a NEGATIVE terminal value is refused, not priced as extra income', () => {
  // Before the fix terminalValueCents was checked for integrality and never for
  // sign, so a negative one produced a negative terminalPv, and drawablePv came
  // out ABOVE the pot: R1,000,000 at 2% real over 30 years returned 469717
  // cents a month against the honest 368107 — a 27.6% overstatement of a
  // drawdown that ends R500,000 in debt, with no refusal anywhere.
  const args = {
    potCents: toCents(1000000), returnAnnual: REAL_2PC, years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  };
  assert.throws(
    () => D.sustainableIncome({ ...args, terminalValueCents: toCents(-500000) }),
    (e) => e instanceof D.DrawdownError && /negative one is a loan, not a drawdown/.test(e.reason)
  );
  // The honest answer is unchanged and is strictly below the fabricated one.
  const level = D.sustainableIncome({ ...args, terminalValueCents: 0 });
  assert.strictEqual(level.firstPaymentCents, 368107);
  assert.ok(level.firstPaymentCents < 469717);

  // capitalStrategy already refused this number; the refusal must not be one
  // call deep, because sustainableIncome is what capitalStrategy calls.
  assert.throws(
    () => D.capitalStrategy({
      ...args, mode: 'partial', terminalValueCents: toCents(-500000),
    }),
    D.DrawdownError
  );
  // And the schedule cannot be aimed at a negative closing balance either.
  assert.throws(
    () => D.projectDrawdown({
      openingBalanceCents: toCents(1000000), returnAnnual: REAL_2PC, years: 30,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
      solveIncome: true, terminalValueCents: toCents(-500000),
    }),
    (e) => e instanceof D.DrawdownError && /negative one is a loan/.test(e.reason)
  );
});

test('regression: year-one income under per-period escalation is a geometric sum, not p equal payments', () => {
  const escalation = 0.055;
  const result = D.sustainableIncome({
    potCents: POT, returnAnnual: annualEffective(0.075), years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
    incomeEscalationAnnual: escalation, escalationFrequency: 'per_period',
  });
  assert.strictEqual(result.firstPaymentCents, 1938501);

  // The income steps EVERY month, so year one is sum_{t=1..12} pmt1*(1+e_p)^(t-1)
  // with e_p = (1+e)^(1/12)-1. Computed here, in the test, not read back off the
  // result under test.
  const ePeriod = Math.pow(1 + escalation, 1 / 12) - 1;
  let yearOne = 0;
  for (let t = 1; t <= 12; t++) yearOne += Math.round(result.firstPaymentCents * Math.pow(1 + ePeriod, t - 1));
  assert.strictEqual(yearOne, 23842740);

  // The old code reported firstPaymentCents * 12 = 23262012, understating the
  // year-one total by R5,807.28 and the drawdown rate by 11 basis points.
  assert.strictEqual(result.incomePerYearCents, yearOne);
  assert.notStrictEqual(result.incomePerYearCents, result.firstPaymentCents * 12);
  assert.strictEqual(result.initialDrawdownRate, yearOne / POT);
  assert.ok(result.initialDrawdownRate > (result.firstPaymentCents * 12) / POT);

  // It reconciles with the schedule that pays it: the first twelve rows of
  // projectDrawdown must add up to exactly the reported year-one income, on
  // integers with no tolerance.
  const schedule = D.projectDrawdown({
    openingBalanceCents: POT, returnAnnual: annualEffective(0.075), years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
    incomeEscalationAnnual: escalation, escalationFrequency: 'per_period',
    solveIncome: true,
  });
  const scheduledYearOne = schedule.rows.slice(0, 12)
    .reduce((acc, r) => acc + r.scheduledWithdrawalCents, 0);
  assert.strictEqual(scheduledYearOne, result.incomePerYearCents);

  // The understatement ran in the direction of a FALSE PASS. Over 74 months the
  // same escalating stream draws 17.5883% of the pot in year one — outside the
  // GN 290 ceiling — while p times the first payment reports 17.1599%, comfortably
  // inside it. That is the whole failure this module exists to prevent, at a
  // gap of 43 basis points.
  const breaching = D.sustainableIncome({
    potCents: POT, returnAnnual: annualEffective(0.075), years: 74 / 12,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
    incomeEscalationAnnual: escalation, escalationFrequency: 'per_period',
  });
  assert.ok(breaching.initialDrawdownRate > GN290_BAND.maxRate,
    `the true year-one rate ${breaching.initialDrawdownRate} must be above the ceiling`);
  assert.ok((breaching.firstPaymentCents * 12) / POT < GN290_BAND.maxRate,
    'and the old p-times-the-first-payment figure sat inside it');
  // The rate the module now reports is the one complianceCheck agrees with.
  const compliance = D.complianceCheck({
    assetValueCents: POT,
    annualIncomeCents: breaching.incomePerYearCents,
    band: GN290_BAND,
    testPoint: 'anniversary',
  });
  assert.strictEqual(compliance.compliant, false);
  assert.strictEqual(compliance.breach, 'above_maximum');
  // Whereas the figure the old code reported would have passed.
  const falsePass = D.complianceCheck({
    assetValueCents: POT,
    annualIncomeCents: breaching.firstPaymentCents * 12,
    band: GN290_BAND,
    testPoint: 'anniversary',
  });
  assert.strictEqual(falsePass.compliant, true);
});

test('regression: level income and annual steps still report p payments in year one', () => {
  // The fix must not move the cases that were already right. With no escalation
  // and with annual steps the income is level THROUGH year one either way.
  const level = D.sustainableIncome({
    potCents: POT, returnAnnual: REAL_2PC, years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  assert.strictEqual(level.incomePerYearCents, level.firstPaymentCents * 12);
  assert.strictEqual(level.initialDrawdownRate, (level.firstPaymentCents * 12) / POT);

  const annualSteps = D.sustainableIncome({
    potCents: POT, returnAnnual: annualEffective(0.075), years: 30,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
    incomeEscalationAnnual: 0.055, escalationFrequency: 'annual',
  });
  assert.strictEqual(annualSteps.incomePerYearCents, annualSteps.firstPaymentCents * 12);

  // A term shorter than a year still reports an ANNUAL rate: the pot drawn in a
  // single month is being drawn at twelve times the pot a year while it runs.
  const oneMonth = D.sustainableIncome({
    potCents: POT, returnAnnual: REAL_2PC, years: 1 / 12,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  assert.strictEqual(oneMonth.firstPaymentCents, POT);
  assert.strictEqual(oneMonth.incomePerYearCents, POT * 12);
  assert.strictEqual(oneMonth.initialDrawdownRate, 12);
});

test('regression: sustainableIncome and capitalStrategy report one drawdown rate on identical inputs, whatever the term', () => {
  // The first fix made sustainableIncome sum only the payments that arrive when
  // the term is under a year, while capitalStrategy kept p x the payment. At
  // years 0.25 on R1m the two same-named fields read 1.001651 and 4.006603 — a
  // factor of p/n apart — so the elected rate a caller handed complianceCheck
  // depended on which function had produced it.
  const pot = toCents(1000000);
  for (const years of [1 / 12, 0.25, 0.5, 11 / 12, 1, 30]) {
    const base = {
      potCents: pot, returnAnnual: REAL_2PC, years,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
    };
    const s = D.sustainableIncome(base);
    const c = D.capitalStrategy({ ...base, mode: 'deplete' });
    assert.strictEqual(s.firstPaymentCents, c.incomeCents, `years ${years}: same payment`);
    assert.strictEqual(s.incomePerYearCents, c.incomePerYearCents, `years ${years}: incomePerYearCents`);
    assert.strictEqual(s.initialDrawdownRate, c.initialDrawdownRate, `years ${years}: initialDrawdownRate`);
    // Level income: the annual rate is twelve payments, by hand.
    assert.strictEqual(s.incomePerYearCents, s.firstPaymentCents * 12, `years ${years}: 12 x the payment`);
  }

  // The reviewer's exact figures. 33388356 a month for three months is drawn at
  // 400660272 a year; reporting 100165068 understated the pace by a factor of
  // four, in the direction that passes a ceiling it should fail.
  const quarter = D.sustainableIncome({
    potCents: pot, returnAnnual: REAL_2PC, years: 0.25,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
  });
  assert.strictEqual(quarter.firstPaymentCents, 33388356);
  assert.strictEqual(quarter.incomePerYearCents, 400660272);

  // Under per-period escalation the annual rate is still all twelve steps of
  // year one, summed by hand here, even when the term stops after three.
  const esc = D.sustainableIncome({
    potCents: pot, returnAnnual: annualEffective(0.075), years: 0.25,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
    incomeEscalationAnnual: 0.055, escalationFrequency: 'per_period',
  });
  const ePeriod = Math.pow(1.055, 1 / 12) - 1;
  let twelveSteps = 0;
  for (let t = 1; t <= 12; t++) twelveSteps += Math.round(esc.firstPaymentCents * Math.pow(1 + ePeriod, t - 1));
  assert.strictEqual(esc.incomePerYearCents, twelveSteps);
});

test('regression: an unrecognised escalationFrequency is refused everywhere, not silently read as annual', () => {
  // Every one of these used to fall through to the ANNUAL branch, answering the
  // other question. On the module's own worked example the two answers differ by
  // 2.46%: too small to notice, far too large to ignore.
  const typos = ['per-period', 'perPeriod', 'per_period ', 'PER_PERIOD', 'quarterly-ish-nonsense', 'monthly', '', null, 0];
  const isRefusal = (e) => e instanceof D.DrawdownError && /escalationFrequency must be/.test(e.reason);

  for (const typo of typos) {
    assert.throws(() => D.howLongWillMoneyLast({
      balanceCents: POT, withdrawalCents: toCents(40000), returnAnnual: REAL_2PC,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
      incomeEscalationAnnual: 0.05, escalationFrequency: typo,
    }), isRefusal, `howLongWillMoneyLast accepted ${JSON.stringify(typo)}`);

    assert.throws(() => D.projectDrawdown({
      openingBalanceCents: POT, returnAnnual: annualEffective(0.075), years: 20,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
      withdrawalCents: toCents(25000), incomeEscalationAnnual: 0.055,
      escalationFrequency: typo,
    }), isRefusal, `projectDrawdown accepted ${JSON.stringify(typo)}`);

    assert.throws(() => D.sustainableIncome({
      potCents: POT, returnAnnual: annualEffective(0.075), years: 30,
      frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'nominal',
      incomeEscalationAnnual: 0.055, escalationFrequency: typo,
    }), isRefusal, `sustainableIncome accepted ${JSON.stringify(typo)}`);
  }

  // The refusal fires on the never-depletes branch too, which returns before the
  // simulation loop and so never reached escalationMultiplier at all.
  assert.throws(() => D.howLongWillMoneyLast({
    balanceCents: POT, withdrawalCents: toCents(8800), returnAnnual: REAL_2PC,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
    escalationFrequency: 'per-period',
  }), isRefusal);

  // And it is a refusal, not a change of answer: both real conventions still
  // work and still disagree, which is why the typo mattered.
  const perPeriod = D.howLongWillMoneyLast({
    balanceCents: POT, withdrawalCents: toCents(40000), returnAnnual: REAL_2PC,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
    incomeEscalationAnnual: 0.05, escalationFrequency: 'per_period',
  });
  const annual = D.howLongWillMoneyLast({
    balanceCents: POT, withdrawalCents: toCents(40000), returnAnnual: REAL_2PC,
    frequency: 'monthly', timing: D.ADVANCE, moneyBasis: 'real',
    incomeEscalationAnnual: 0.05, escalationFrequency: 'annual',
  });
  assert.strictEqual(perPeriod.periodsUntilDepleted, 116);
  assert.strictEqual(annual.periodsUntilDepleted, 119);
});

test('regression: the zero-cashflow control is a product, not a per-period rounding walk', () => {
  // Rounding to whole cents every period does not commute, so the old control —
  // which ran the rounded schedule — disagreed with itself at ordinary scale.
  // These inputs used to return spreadCents 1 and noCashflowOrderIndependent
  // false with no cashflow at all.
  const awkward = D.sequenceOfReturns({
    startingValueCents: 1001,
    annualReturns: [0.07, -0.03, 0.11, 0.045, -0.155],
    annualCashflowCents: 0,
    cashflowTiming: 'start_of_period',
  });
  assert.strictEqual(awkward.noCashflowOrderIndependent, true);
  assert.strictEqual(awkward.noCashflowSpreadCents, 0);

  // At realistic scale the old control failed on every trial. 300 starting
  // values against a 30-entry series, and the control must hold on all of them.
  const series = Array.from({ length: 30 }, (_, k) => ((k * 7) % 23 - 11) / 100);
  let worstSpread = 0;
  for (let k = 0; k < 300; k++) {
    const r = D.sequenceOfReturns({
      startingValueCents: toCents(1000000) + k * 137,
      annualReturns: series,
      annualCashflowCents: 0,
      cashflowTiming: 'start_of_period',
      orderings: ['as_entered', 'reversed', 'worst_first', 'best_first'],
    });
    assert.strictEqual(r.noCashflowOrderIndependent, true, `trial ${k}`);
    worstSpread = Math.max(worstSpread, r.noCashflowSpreadCents);
  }
  assert.strictEqual(worstSpread, 0);

  // The claim is scoped rather than absolute: the note no longer says every
  // ordering of the ROUNDED schedule agrees, because it does not.
  assert.match(awkward.note, /does NOT commute/);
  assert.ok(awkward.spreadCents >= awkward.noCashflowSpreadCents);

  // The control still reproduces the worked example exactly.
  const worked = D.sequenceOfReturns({
    startingValueCents: toCents(1000000),
    annualReturns: [0.30, 0.10, 0.05, -0.20, -0.10],
    annualCashflowCents: toCents(-60000),
    cashflowTiming: 'start_of_period',
    orderings: ['as_entered', 'reversed', 'worst_first'],
  });
  assert.strictEqual(worked.terminalValueWithNoCashflowCents.as_entered, toCents(1081080));
  assert.strictEqual(worked.terminalValueWithNoCashflowCents.worst_first, toCents(1081080));
  assert.strictEqual(worked.noCashflowSpreadCents, 0);
});

test('regression: a living annuity below the resolution of its own band is refused, not given a breaching rate', () => {
  const tiny = {
    startingCapitalCents: 100,
    targetAnnualIncomeCents: 100,
    returnAnnual: REAL_2PC,
    years: 60,
    band: GN290_BAND,
    moneyBasis: 'real',
    timing: D.ADVANCE,
  };
  // This used to return neverDepletes true beside finalBalanceCents 0, with
  // year 21 carrying an appliedRate of 0.2 against a maxRate of 0.175 (the floor
  // clamp ran second and overrode the cap) and years 31-60 carrying appliedRate
  // NaN and requestedRate Infinity on an opening balance of zero.
  assert.throws(
    () => D.livingAnnuityProjection(tiny),
    (e) => e instanceof D.DrawdownError
      && /below the resolution of the band/.test(e.reason)
      && /policy year 21/.test(e.reason)
  );

  // Wherever a projection IS returned, every rate it reports is finite and
  // inside the band, and every balance is a real number.
  for (const capital of [POT, toCents(100000), toCents(10000), toCents(500)]) {
    const projection = D.livingAnnuityProjection({
      startingCapitalCents: capital,
      targetAnnualIncomeCents: Math.round(capital * 0.09),
      returnAnnual: REAL_2PC,
      years: 40,
      band: GN290_BAND,
      moneyBasis: 'real',
      timing: D.ADVANCE,
    });
    for (const row of projection.rows) {
      assert.ok(Number.isFinite(row.appliedRate), `year ${row.year}: appliedRate must be finite`);
      assert.ok(Number.isFinite(row.requestedRate), `year ${row.year}: requestedRate must be finite`);
      assert.ok(row.openingCents > 0, `year ${row.year}: opening balance must be positive`);
      assert.ok(row.appliedRate <= GN290_BAND.maxRate + 1e-12,
        `year ${row.year}: applied ${row.appliedRate} breaches the ceiling`);
      assert.ok(row.appliedRate >= GN290_BAND.minRate - 1e-12,
        `year ${row.year}: applied ${row.appliedRate} breaches the floor`);
    }
    // neverDepletes is now read off those rows rather than asserted from
    // minRate > 0, so it cannot claim survival beside a zero balance.
    assert.strictEqual(
      projection.neverDepletes,
      projection.rows.every((r) => r.closingCents > 0)
    );
    assert.strictEqual(projection.neverDepletes, projection.finalBalanceCents > 0);
  }
});

test('regression: a living annuity horizon is capped the way every other horizon is', () => {
  const base = {
    startingCapitalCents: toCents(5000000),
    targetAnnualIncomeCents: toCents(300000),
    returnAnnual: REAL_2PC,
    band: GN290_BAND,
    moneyBasis: 'real',
    timing: D.ADVANCE,
  };
  // 100,000 policy years used to be accepted and to return 100,000 rows.
  assert.throws(
    () => D.livingAnnuityProjection({ ...base, years: 100000 }),
    (e) => e instanceof D.DrawdownError && /beyond any sane horizon/.test(e.reason)
  );
  // The same ceiling wholePeriods uses, so the two agree on what "sane" means.
  assert.throws(
    () => D.livingAnnuityProjection({ ...base, years: 12001 }),
    D.DrawdownError
  );
  assert.strictEqual(D.livingAnnuityProjection({ ...base, years: 40 }).rows.length, 40);
});

test('regression: a quoted annuity factor must reproduce its own case', () => {
  // The advance headline golden cited 271.2122682058 — the ARREAR factor, which
  // divides the same pot to the arrear case's expected value, not to its own.
  // A source whose stated derivation does not produce its stated number is a
  // number with no provenance, whatever the prose says.
  let checked = 0;
  for (const g of golden.cases) {
    if (g.fn !== 'sustainableIncome') continue;
    if (g.expect.firstPaymentCents === undefined) continue;
    // Every number in the source carrying eight or more decimals is a candidate
    // annuity factor; at least one of them must divide this case's pot to this
    // case's expected payment.
    const candidates = [...g.source.matchAll(/[0-9]+\.[0-9]{8,}/g)].map((m) => Number(m[0]));
    // Two cases legitimately quote no factor: the zero-real-return limit, whose
    // factor is the integer 360, and the required-pot round trip, which is
    // pinned from the other end. The floor on `checked` below is what stops a
    // source from escaping this test by quietly dropping its derivation.
    if (candidates.length === 0) continue;
    const reproduces = candidates.filter(
      (f) => f > 0 && Math.round(g.args.potCents / f) === g.expect.firstPaymentCents
    );
    assert.ok(
      reproduces.length > 0,
      `${g.id}: none of the quoted figures [${candidates.join(', ')}] divides ` +
      `${g.args.potCents} to the expected ${g.expect.firstPaymentCents}`
    );
    checked += 1;
  }
  assert.ok(checked >= 4, `expected the four sustainableIncome derivations to be checkable, found ${checked}`);
});

test('regression: the headline goldens are reproducible without the module or the spec', () => {
  // Explicit term-by-term summation, done here rather than by calling anything
  // under test, so these four expected values stand on arithmetic a reader can
  // repeat with a calculator instead of on a citation that cannot be followed.
  const factorSum = (n, term) => {
    let total = 0;
    for (let t = 1; t <= n; t++) total += term(t);
    return total;
  };
  const iReal = Math.pow(1.02, 1 / 12) - 1;
  const advance = factorSum(360, (t) => Math.pow(1 + iReal, -(t - 1)));
  const arrear = factorSum(360, (t) => Math.pow(1 + iReal, -t));
  assert.ok(Math.abs(advance - 271.6601973168358) < 1e-9);
  assert.ok(Math.abs(arrear - 271.2122682058157) < 1e-9);
  assert.strictEqual(Math.round(POT / advance), 1965491);
  assert.strictEqual(Math.round(POT / arrear), 1968737);

  const iNom = Math.pow(1.075, 1 / 12) - 1;
  const ePeriod = Math.pow(1.055, 1 / 12) - 1;
  const perPeriodFactor = factorSum(360, (t) => Math.pow(1 + ePeriod, t - 1) * Math.pow(1 + iNom, -(t - 1)));
  const annualFactor = factorSum(360, (t) => Math.pow(1.055, Math.floor((t - 1) / 12)) * Math.pow(1 + iNom, -(t - 1)));
  assert.strictEqual(Math.round(POT / perPeriodFactor), 1938501);
  assert.strictEqual(Math.round(POT / annualFactor), 1986259);
  // The 2.46% gap between the two escalation conventions, which is the whole
  // reason both cases exist.
  const gap = (POT / annualFactor) / (POT / perPeriodFactor) - 1;
  assert.ok(gap > 0.024 && gap < 0.025, `the convention gap is ${gap}`);
});

// Independent re-derivations of every golden case, from the case's own inputs.
// Nothing here calls the module: each is the arithmetic the case's
// `derivation` states, so a golden rests on something a reader can repeat
// rather than on a spec/ citation that cannot be followed from this repo.
// Money is rounded once, at the end, as a hand calculation would be.
const ORACLE = (() => {
  const monthlyOf = (annual) => Math.pow(1 + annual, 1 / 12) - 1;
  const sumTo = (n, term) => { let s = 0; for (let t = 1; t <= n; t++) s += term(t); return s; };
  const dueFactor = (i, n) => sumTo(n, (t) => Math.pow(1 + i, -(t - 1)));
  const immFactor = (i, n) => sumTo(n, (t) => Math.pow(1 + i, -t));
  // Unique root: every function solved below is monotone in r.
  const bisect = (f, lo, hi) => {
    for (let k = 0; k < 200; k++) {
      const mid = (lo + hi) / 2;
      if (f(lo) * f(mid) <= 0) hi = mid; else lo = mid;
    }
    return (lo + hi) / 2;
  };
  const i2 = monthlyOf(0.02);
  const sequence = (cashflow) => {
    const rs = [0.3, 0.1, 0.05, -0.2, -0.1];
    const orders = { as_entered: rs, reversed: [...rs].reverse(), worst_first: [...rs].sort((a, b) => a - b) };
    const run = (series, c) => Math.round(series.reduce((v, r) => (v + c) * (1 + r), 100000000));
    const out = {};
    for (const [name, series] of Object.entries(orders)) out[`orderings.${name}.terminalValueCents`] = run(series, cashflow);
    const terminals = Object.values(out);
    out.spreadCents = Math.max(...terminals) - Math.min(...terminals);
    out.bestOrdering = Object.keys(orders)[terminals.indexOf(Math.max(...terminals))];
    out.geometricMeanReturn = Math.pow(rs.reduce((a, r) => a * (1 + r), 1), 1 / rs.length) - 1;
    const noFlow = Object.values(orders).map((series) => run(series, 0));
    out['terminalValueWithNoCashflowCents.as_entered'] = noFlow[0];
    out['terminalValueWithNoCashflowCents.worst_first'] = noFlow[2];
    out.noCashflowOrderIndependent = noFlow.every((v) => v === noFlow[0]);
    return out;
  };
  const headline = () => Math.round(533945658 / dueFactor(i2, 360));
  return {
    'sustainable-income-headline-advance': () => ({
      firstPaymentCents: headline(), initialDrawdownRate: (headline() * 12) / 533945658,
    }),
    'sustainable-income-headline-arrear': () => ({ firstPaymentCents: Math.round(533945658 / immFactor(i2, 360)) }),
    'sustainable-income-zero-real-return': () => ({ firstPaymentCents: Math.round(533945658 / 360) }),
    'required-pot-round-trip': () => ({ firstPaymentCents: Math.round(1086640789 / dueFactor(i2, 360)) }),
    'swr-30-years-2pc-real': () => ({
      rate: 12 / dueFactor(i2, 360), 'convention.timing': 'advance', 'convention.frequency': 'monthly',
    }),
    'swr-45-years-2pc-real': () => ({ rate: 12 / dueFactor(i2, 540) }),
    'swr-implied-real-return-of-the-4pc-rule': () => ({
      realReturnAnnualEffective: bisect((r) => 12 / dueFactor(monthlyOf(r), 360) - 0.04, -0.5, 0.5),
    }),
    'required-real-return-for-40k': () => {
      const r = bisect((x) => 533945658 / dueFactor(monthlyOf(x), 360) - 4000000, -0.5, 0.5);
      return { realReturnAnnualEffective: r, realRatePerPeriod: monthlyOf(r) };
    },
    'required-real-return-is-negative-and-that-is-an-answer': () => ({
      realReturnAnnualEffective: bisect((r) => 10000000000 / dueFactor(monthlyOf(r), 360) - 4000000, -0.5, 0.5),
    }),
    'how-long-will-it-last': () => {
      const x = 1 - (533945658 * i2) / (4000000 * (1 + i2));
      const n = -Math.log(x) / Math.log(1 + i2);
      const age = 65 + n / 12;
      return {
        neverDepletes: false, closedFormPeriods: n, yearsUntilDepleted: n / 12,
        'ageAtDepletion.years': Math.floor(age),
        'ageAtDepletion.months': Math.round((age - Math.floor(age)) * 12),
        fullPaymentsSupported: Math.floor(n),
      };
    },
    'how-long-never-depletes-branch': () => {
      const boundary = (533945658 * i2) / (1 + i2);
      return { neverDepletes: 880000 <= boundary, boundaryIncomeCents: Math.floor(boundary) };
    },
    'capital-preservation-real': () => ({ incomeCents: Math.round(1000000000 * i2), terminalValueCents: 1000000000 }),
    'capital-depletion-30-years': () => ({ incomeCents: Math.round(1000000000 / dueFactor(i2, 360)), terminalValueCents: 0 }),
    'capital-depletion-40-years': () => ({ incomeCents: Math.round(1000000000 / dueFactor(i2, 480)) }),
    'schedule-exhausts-to-zero': () => ({
      // The last three are the solve's target and the balance identity, not
      // computed quantities; the derivation says so.
      firstPaymentCents: headline(), periods: 30 * 12,
      closingBalanceCents: 0, landedOnTerminalValue: true, 'totals.capitalCents': 533945658 - 0,
    }),
    'escalating-equals-level-real-at-j': () => {
      const i = monthlyOf(0.075);
      const e = monthlyOf(0.055);
      return { firstPaymentCents: Math.round(533945658 / sumTo(360, (t) => Math.pow(1 + e, t - 1) * Math.pow(1 + i, -(t - 1)))) };
    },
    'annual-steps-are-not-per-period-steps': () => {
      const i = monthlyOf(0.075);
      return { firstPaymentCents: Math.round(533945658 / sumTo(360, (t) => Math.pow(1.055, Math.floor((t - 1) / 12)) * Math.pow(1 + i, -(t - 1)))) };
    },
    'living-annuity-band-projection': () => {
      const out = {};
      let b = 533945658;
      for (let y = 1; y <= 40; y++) {
        if (y === 5) out['rows.4.openingCents'] = b;
        const income = Math.min(Math.max(48000000, 0.025 * b), 0.175 * b);
        if (y === 10) out['rows.9.capped'] = 48000000 > 0.175 * b;
        if ([10, 13, 15, 20, 30, 40].includes(y)) out[`rows.${y - 1}.perMonthIncomeCents`] = income / 12;
        b = (b - income) * 1.02;
      }
      out.neverDepletes = b > 0;
      return out;
    },
    'living-annuity-two-years-to-the-cent': () => {
      const close1 = (500000000 - 30000000) * 1.09;
      const income2 = 30000000 * 1.05;
      return {
        'rows.0.closingCents': Math.round(close1),
        'rows.1.annualIncomeCents': Math.round(income2),
        'rows.1.closingCents': Math.round((close1 - income2) * 1.09),
      };
    },
    'compliance-inside-the-band': () => {
      const rate = 30000000 / 500000000;
      const inside = rate >= 0.025 && rate <= 0.175;
      return {
        compliant: inside, electedRate: rate, breach: inside ? null : 'outside',
        minAnnualIncomeCents: 0.025 * 500000000, maxAnnualIncomeCents: 0.175 * 500000000,
        // Contract, not arithmetic: a legal check never answers "will it last".
        sustainability: null, answersSustainability: false,
      };
    },
    'compliance-at-inception-is-net-of-costs': () => {
      const base = 500000000 - 15000000;
      const rate = 12500000 / base;
      return { testBaseCents: base, electedRate: rate, compliant: rate >= 0.025 && rate <= 0.175 };
    },
    'sequence-of-returns-drawing': () => sequence(-6000000),
    'sequence-of-returns-saving-inverts-the-lesson': () => sequence(6000000),
  };
})();

test('regression: every golden case is re-derived without the module', () => {
  // Nineteen of these cases rested on spec/ files that are not in the repo, and
  // the only check on them was a wording regex. Now each must state its
  // derivation, and every expected field must be reproduced by the arithmetic
  // above to within the case's own tolerance.
  const underived = [];
  for (const g of golden.cases) {
    assert.ok(typeof g.derivation === 'string' && g.derivation.length > 40,
      `${g.id}: needs a derivation reproducible without the module or the spec`);
    assert.equal(/our output|this code|the app|observed/i.test(g.derivation), false,
      `${g.id}: derivation is self-referential`);
    const oracle = ORACLE[g.id];
    if (!oracle) { underived.push(g.id); continue; }
    const derived = oracle();
    for (const [path, expected] of Object.entries(g.expect)) {
      assert.ok(Object.hasOwn(derived, path), `${g.id}.${path}: no independent re-derivation`);
      const value = derived[path];
      const tol = g.tol && g.tol[path] !== undefined ? g.tol[path] : 0;
      if (typeof expected === 'number') {
        assert.ok(Math.abs(value - expected) <= tol,
          `${g.id}.${path}: re-derived ${value}, golden ${expected}, tolerance ${tol}`);
      } else {
        assert.deepEqual(value, expected, `${g.id}.${path}`);
      }
    }
  }
  assert.deepEqual(underived, [], 'every golden case needs an entry in ORACLE');
});

test('regression: a living annuity cannot close its FINAL policy year overdrawn or at zero', () => {
  const crash = {
    startingCapitalCents: toCents(5000000),
    targetAnnualIncomeCents: toCents(1000000),
    returnAnnual: annualEffective(-0.9),
    band: GN290_BAND,
    moneyBasis: 'real',
  };
  // Arrear: the whole R5m falls 90% to R500,000 and the capped draw of
  // 17.5% x R5m = R875,000 comes out afterwards, closing at -R375,000. The
  // zero test ran only at the top of a year, so on the last year this was
  // returned — an overdrawn living annuity beside "the pot never hits zero".
  assert.throws(
    () => D.livingAnnuityProjection({ ...crash, years: 1, timing: D.ARREAR }),
    (e) => e instanceof D.DrawdownError
      && /closed policy year 1 at -375000\.00/.test(e.reason)
      && e.detail.closingCents === -37500000
  );
  // The same refusal, from the same row, whatever the horizon — it no longer
  // depends on whether another year follows to catch it.
  assert.throws(
    () => D.livingAnnuityProjection({ ...crash, years: 2, timing: D.ARREAR }),
    (e) => e instanceof D.DrawdownError && /closed policy year 1/.test(e.reason)
  );
  // Advance on the same inputs draws first and survives: 0.1 x (R5m - R875,000).
  const advance = D.livingAnnuityProjection({ ...crash, years: 1, timing: D.ADVANCE });
  assert.strictEqual(advance.finalBalanceCents, 41250000);
  assert.strictEqual(advance.neverDepletes, true);

  // A final row closing at exactly zero was also returned, with neverDepletes
  // false beside the same note. One cent, a zero floor, a 60% fall: the draw is
  // floor(0.175 x 1) = 0 and the growth rounds to -1.
  assert.throws(
    () => D.livingAnnuityProjection({
      startingCapitalCents: 1, targetAnnualIncomeCents: 0, returnAnnual: annualEffective(-0.6),
      years: 1, band: { ...GN290_BAND, minRate: 0 }, moneyBasis: 'real', timing: D.ADVANCE,
    }),
    (e) => e instanceof D.DrawdownError && /closed policy year 1 at 0\.00/.test(e.reason)
  );
});

test('regression: living annuity inception costs are whole, non-negative cents', () => {
  const base = {
    startingCapitalCents: toCents(5000000),
    targetAnnualIncomeCents: toCents(200000),
    returnAnnual: REAL_2PC,
    years: 2,
    band: GN290_BAND,
    moneyBasis: 'real',
    timing: D.ADVANCE,
  };
  // Half a cent used to become an opening balance of 499999999.5 cents.
  assert.throws(
    () => D.livingAnnuityProjection({ ...base, inceptionCostsCents: 0.5 }),
    (e) => e instanceof D.DrawdownError && /inceptionCostsCents must be a whole number of cents/.test(e.reason)
  );
  // "Costs" of -R1,000,000 used to turn R5m into an opening balance of R6m.
  assert.throws(
    () => D.livingAnnuityProjection({ ...base, inceptionCostsCents: -toCents(1000000) }),
    (e) => e instanceof D.DrawdownError && /negative/.test(e.reason)
  );
  // complianceCheck already refused both; the two doors now agree.
  for (const costsCents of [0.5, -toCents(1000000)]) {
    assert.throws(() => D.complianceCheck({
      assetValueCents: base.startingCapitalCents, annualIncomeCents: base.targetAnnualIncomeCents,
      band: GN290_BAND, testPoint: 'inception', costsCents,
    }), D.DrawdownError);
  }
  // Real costs still come off the investment amount, to the cent.
  const net = D.livingAnnuityProjection({ ...base, inceptionCostsCents: toCents(150000) });
  assert.strictEqual(net.rows[0].openingCents, toCents(4850000));
  assert.strictEqual(D.livingAnnuityProjection(base).rows[0].openingCents, toCents(5000000));
});
