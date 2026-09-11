// Tests for src/lib/amortise.js.
//
// Three layers, and they check different things on purpose:
//
//  1. THE GOLDEN FILE. Every public function has at least one worked example in
//     test/golden/amortise.json whose expected number came from the spec or
//     from hand arithmetic on a formula the spec states — never from running
//     this module. A golden derived from our own output is a snapshot of a bug.
//     The driver also asserts that no `source` string is self-referential.
//
//  2. THE RECONCILIATION. House rule 4, on integers, with assert.strictEqual
//     and no tolerance anywhere: sum(principal) === opening balance,
//     sum(payment) === sum(principal) + sum(interest), closing balance === 0.
//     Run over a plain loan, a loan with extra payments, an escalating one, a
//     balloon, an interest-only phase, and a daily-accrual schedule — because a
//     reconciliation that only holds for the simplest case is decoration.
//
//  3. THE PROPERTIES. The closed forms and the schedule are two independent
//     computations of the same loan, so they can pin each other; the guards are
//     asserted to refuse rather than return NaN; and the whole public surface is
//     swept for a non-finite number, which is the cheapest test in this file and
//     catches an entire class.
//
//  4. THE REGRESSIONS. One per defect found by re-deriving the maths from first
//     principles. Every one of them fails against the code as it stood, and
//     every one pins its answer against an independent computation written out
//     in the test — an explicit simulation, a bisection on a summation, or a
//     closed form derived from scratch — rather than against a number someone
//     once saw this module print.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as amortise from '../src/lib/amortise.js';
import {
  LoanRefusal, DAY_COUNT, ROUNDING,
  periodicRateFor, rateBasisComparison, instalment, termFromPayment,
  amortisationSchedule, remainingBalance, extraPaymentEffect, lumpSumPrepayment,
  interestOnlyLoan, trueCostOfCredit, ncaStyleInitiationFee, bondPrepaymentHurdle,
} from '../src/lib/amortise.js';
import { annualNominal, annualEffective } from '../src/lib/rates.js';
import { pmtFromPv, annuityPvFactor, ARREAR } from '../src/lib/tvm.js';
import { sumCents } from '../src/lib/money.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(readFileSync(join(HERE, 'golden', 'amortise.json'), 'utf8'));

// The reference loan, restated here so the property tests do not lean on the
// golden file for their inputs.
const RATE = annualNominal(0.1175, 12);
const REF = {
  principal: 1000000,
  annualRate: RATE,
  paymentsPerYear: 12,
  n: 240,
  timing: ARREAR,
  dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
};
const I = 0.1175 / 12;

// ---------------------------------------------------------------------------
// layer 1 — the golden file
// ---------------------------------------------------------------------------

const FNS = {
  periodicRateFor, rateBasisComparison, instalment, termFromPayment,
  amortisationSchedule, remainingBalance, extraPaymentEffect, lumpSumPrepayment,
  interestOnlyLoan, trueCostOfCredit, ncaStyleInitiationFee, bondPrepaymentHurdle,
};

/** A tagged annual rate serialises to plain JSON; revive it through the constructor. */
function reviveRates(value) {
  if (Array.isArray(value)) return value.map(reviveRates);
  if (value && typeof value === 'object') {
    if (typeof value.value === 'number' && typeof value.basis === 'string') {
      return value.basis === 'nominal'
        ? annualNominal(value.value, value.compoundsPerYear)
        : annualEffective(value.value);
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, reviveRates(v)]));
  }
  return value;
}

function pluck(obj, path) {
  if (path === undefined) return obj;
  return path.split('.').reduce((acc, key) => (acc === undefined ? acc : acc[key]), obj);
}

test('every public export has at least one golden case', () => {
  const covered = new Set(GOLDEN.cases.map((c) => c.fn));
  const publicFns = Object.entries(amortise)
    .filter(([, v]) => typeof v === 'function' && v !== LoanRefusal)
    .map(([k]) => k);
  for (const name of publicFns) {
    assert.ok(covered.has(name), `no golden case exercises ${name}()`);
  }
});

test('no golden source is self-referential', () => {
  // House rule 5: a golden whose expected number came from running this code is
  // a snapshot of whatever the code does, bug included.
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
    const args = reviveRates(c.args);

    if (c.throws) {
      assert.throws(
        () => fn(...args),
        (err) => {
          assert.equal(err.name, c.throws, `expected ${c.throws}, got ${err.name}: ${err.message}`);
          assert.ok(
            new RegExp(c.reasonMatch, 'i').test(err.reason),
            `reason did not match /${c.reasonMatch}/: ${err.reason}`
          );
          if (c.detailPick !== undefined) {
            const got = pluck(err.detail, c.detailPick);
            assert.ok(
              Math.abs(got - c.expect) <= c.tol,
              `${c.detailPick}: expected ${c.expect} +/- ${c.tol}, got ${got}`
            );
          }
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
      assert.ok(
        Math.abs(got - c.expect) <= c.tol,
        `${c.pick ?? 'result'}: expected ${c.expect} +/- ${c.tol}, got ${got} (off by ${got - c.expect})`
      );
    }
  });
}

// ---------------------------------------------------------------------------
// layer 2 — reconciliation, on integers, with no tolerance
// ---------------------------------------------------------------------------

/** House rule 4, asserted the way the rule states it: integers, strictEqual. */
function assertReconciles(schedule, openingCents, label) {
  const interest = sumCents(schedule.rows.map((r) => r.interestCents));
  const principal = sumCents(schedule.rows.map((r) => r.principalCents));
  const paid = sumCents(schedule.rows.map((r) => r.paymentTotalCents));
  const last = schedule.rows[schedule.rows.length - 1];

  for (const r of schedule.rows) {
    assert.ok(Number.isSafeInteger(r.openingCents), `${label} row ${r.period} opening not an integer`);
    assert.ok(Number.isSafeInteger(r.interestCents), `${label} row ${r.period} interest not an integer`);
    assert.ok(Number.isSafeInteger(r.principalCents), `${label} row ${r.period} principal not an integer`);
    assert.ok(Number.isSafeInteger(r.closingCents), `${label} row ${r.period} closing not an integer`);
    assert.ok(Number.isSafeInteger(r.balloonCents), `${label} row ${r.period} balloon not an integer`);
    assert.ok(Number.isSafeInteger(r.basisShortfallCents), `${label} row ${r.period} basis shortfall not an integer`);
    assert.ok(Number.isSafeInteger(r.planDepartureCents), `${label} row ${r.period} plan departure not an integer`);
    assert.ok(Number.isSafeInteger(r.residualCents), `${label} row ${r.period} residual not an integer`);
    // The payment columns are a DECOMPOSITION, so they add back to the payment
    // on every row. Before the split, the balloon and the day-count gap were
    // both booked into extraCents and both labelled "rounding"; after it, the
    // gap left by extras, overrides, escalation and interest-only phases still
    // was, until it got a column of its own.
    assert.strictEqual(
      r.paymentTotalCents,
      r.paymentCents + r.extraCents + r.balloonCents + r.basisShortfallCents
        + r.planDepartureCents + r.residualCents,
      `${label} row ${r.period}: payment + extra + balloon + basis + departure + residual !== paymentTotal`
    );
    if (!r.final) {
      assert.strictEqual(r.balloonCents, 0, `${label} row ${r.period}: a balloon on a non-final row`);
      assert.strictEqual(r.basisShortfallCents, 0, `${label} row ${r.period}: a basis shortfall on a non-final row`);
      assert.strictEqual(r.planDepartureCents, 0, `${label} row ${r.period}: a plan departure on a non-final row`);
      assert.strictEqual(r.residualCents, 0, `${label} row ${r.period}: a residue on a non-final row`);
    }
    assert.strictEqual(
      r.principalCents, r.paymentTotalCents - r.interestCents,
      `${label} row ${r.period}: principal !== paymentTotal - interest`
    );
    assert.strictEqual(
      r.closingCents, r.openingCents - r.principalCents,
      `${label} row ${r.period}: closing !== opening - principal`
    );
  }

  assert.strictEqual(principal, openingCents, `${label}: sum(principal) !== opening balance`);
  assert.strictEqual(paid, principal + interest, `${label}: sum(payment) !== principal + interest`);
  assert.strictEqual(last.closingCents, 0, `${label}: closing balance is not exactly zero`);
  assert.strictEqual(schedule.reconciliation.exact, true, `${label}: reconciliation flag is false`);
  assert.strictEqual(schedule.reconciliation.columnsSumToPayment, true, `${label}: the payment columns do not sum`);
  assert.strictEqual(schedule.finalRowBreakdown.sumsToPayment, true, `${label}: the final-row breakdown does not sum`);
  assert.strictEqual(last.final, true, `${label}: the last row is not labelled final`);
}

test('reconciliation: the plain reference loan', () => {
  const s = amortisationSchedule({ ...REF });
  assertReconciles(s, 100000000, 'plain');
  assert.strictEqual(s.rows.length, 240);
  // The final row absorbs the residue left by rounding the instalment to cents,
  // and says so rather than quietly differing from every other row.
  assert.notStrictEqual(s.residualCents, 0);
  assert.match(s.rows[239].note, /residue/);
});

test('reconciliation: extra every month, an irregular lump, and escalation', () => {
  const s = amortisationSchedule({
    ...REF,
    extraPerPeriod: 2000,
    extraSchedule: [{ period: 13, amount: 25000 }, { period: 25, amount: 25000 }],
    annualEscalationRate: 0.06,
  });
  assertReconciles(s, 100000000, 'extra+escalation');
  assert.ok(s.rows.length < 240, 'paying more should end the loan sooner');
});

test('reconciliation: a balloon, an interest-only phase, and daily accrual', () => {
  const balloon = amortisationSchedule({
    principal: 400000,
    annualRate: annualNominal(0.12, 12),
    paymentsPerYear: 12, n: 60, timing: ARREAR,
    dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
    balloon: 120000,
  });
  assertReconciles(balloon, 40000000, 'balloon');
  // The final payment is the instalment plus the residual, which IS the balloon.
  assert.ok(balloon.finalPayment > 120000, 'the balloon has to fall due somewhere');

  const io = amortisationSchedule({ ...REF, interestOnlyPeriods: 24 });
  assertReconciles(io, 100000000, 'interest-only');
  for (let t = 0; t < 24; t++) {
    assert.strictEqual(io.rows[t].principalCents, 0, `period ${t + 1} should repay no capital`);
    assert.strictEqual(io.rows[t].closingCents, 100000000, 'the balance must not move during the phase');
  }

  const monthLengths = Array.from({ length: 240 }, (_, k) =>
    [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][k % 12]);
  const daily = amortisationSchedule({
    ...REF, dayCountBasis: DAY_COUNT.ACTUAL_365_DAILY, daysInPeriod: monthLengths,
  });
  assertReconciles(daily, 100000000, 'daily accrual');
});

// ---------------------------------------------------------------------------
// layer 3 — properties
// ---------------------------------------------------------------------------

test('the schedule agrees with the closed form at 1, n/4, n/2, 3n/4 and n', () => {
  // Two independent computations of the same loan. The closed form never
  // materialises a row; the schedule never evaluates a power. If they agree at
  // five points across the term, an off-by-one in the balance index cannot hide.
  const s = amortisationSchedule({ ...REF });
  for (const t of [1, 60, 120, 180, 240]) {
    const closed = remainingBalance({ ...REF, t });
    const walked = s.rows[t - 1].closing;
    assert.ok(
      Math.abs(walked - closed.balanceProspective) <= 0.50,
      `t=${t}: schedule ${walked} vs closed form ${closed.balanceProspective}`
    );
  }
  // The gap is not noise: it is the rounded instalment being R0.000625 light
  // every month, accumulated at the loan rate. It therefore grows, and is
  // largest in the middle of the term rather than at either end.
  const mid = Math.abs(s.rows[119].closing - remainingBalance({ ...REF, t: 120 }).balanceProspective);
  const early = Math.abs(s.rows[0].closing - remainingBalance({ ...REF, t: 1 }).balanceProspective);
  assert.ok(mid > early, 'rounding drift should accumulate, not cancel');
});

test('prospective and retrospective balances agree, and the discrepancy is reported', () => {
  for (const t of [0, 1, 60, 120, 239, 240]) {
    const b = remainingBalance({ ...REF, t });
    assert.ok(Math.abs(b.discrepancy) < 1e-6, `t=${t}: discrepancy ${b.discrepancy}`);
  }
  assert.ok(Math.abs(remainingBalance({ ...REF, t: 0 }).balanceProspective - 1000000) < 1e-6);
  assert.ok(Math.abs(remainingBalance({ ...REF, t: 240 }).balanceProspective) < 1e-6);

  // With the ROUNDED instalment the two formulas diverge by rands over 240
  // periods. The point is that the number is reported, not that it is small.
  const rounded = remainingBalance({ ...REF, t: 120, actualInstalment: 10837.07 });
  assert.ok(Math.abs(rounded.discrepancy) < 5.00);
  assert.ok(Math.abs(rounded.discrepancy) > 0);
});

test('termFromPayment inverts the instalment formula exactly', () => {
  for (const n of [12, 60, 240, 360]) {
    const pmt = pmtFromPv(1000000, I, n, ARREAR);
    const back = termFromPayment({ balance: 1000000, periodicRate: I, payment: pmt });
    assert.ok(Math.abs(back.exact - n) < 1e-9, `n=${n} round-tripped to ${back.exact}`);
  }
});

test('the crossover period is walked, not just asserted from a formula', () => {
  // The closed form and the spec's printed form disagree by one, so the split
  // itself is the arbiter: capital must LOSE at t-1 and WIN at t.
  const q = instalment({ ...REF });
  const t = q.crossoverPeriod;
  const splitAt = (k) => {
    const opening = q.instalmentExact * annuityPvFactor(I, REF.n - k + 1, ARREAR);
    const interest = opening * I;
    return { interest, capital: q.instalmentExact - interest };
  };
  const before = splitAt(t - 1);
  const at = splitAt(t);
  assert.ok(before.capital < before.interest, `capital already wins at ${t - 1}`);
  assert.ok(at.capital > at.interest, `capital does not win at ${t}`);
});

test('a zero balloon collapses to the plain annuity', () => {
  const plain = instalment({ ...REF });
  const withZero = instalment({ ...REF, balloon: 0 });
  assert.strictEqual(plain.instalmentExact, withZero.instalmentExact);

  // And a balloon loan's retrospective balance at n is the balloon, exactly.
  const args = {
    principal: 400000, annualRate: annualNominal(0.12, 12), paymentsPerYear: 12,
    n: 60, timing: ARREAR, dayCountBasis: DAY_COUNT.LEVEL_PERIODIC, balloon: 120000,
  };
  const at60 = remainingBalance({ ...args, t: 60 });
  assert.ok(Math.abs(at60.balanceRetrospective - 120000) < 0.01);
  assert.ok(Math.abs(at60.balanceProspective - 120000) < 0.01);
});

test('the annuity-due instalment is the arrear one over exactly (1+i)', () => {
  const arrear = instalment({ ...REF }).instalmentExact;
  const advance = instalment({ ...REF, timing: 'advance' }).instalmentExact;
  assert.ok(Math.abs(arrear / advance - (1 + I)) < 1e-12);
});

test('daily accrual costs more than the level model it is quoted alongside', () => {
  // This is the correction the module exists to carry: the bank quotes and
  // computes the instalment on the nominal-monthly basis but accrues daily, so
  // the level schedule systematically UNDER-charges and the shortfall lands on
  // the final payment.
  const cmp = rateBasisComparison(RATE, 12);
  assert.ok(cmp.effectiveAnnualDailyAccrual > cmp.effectiveAnnualQuoted);
  assert.ok(Math.abs(cmp.gapBasisPoints - 6.21) < 0.05);

  const level = amortisationSchedule({ ...REF });
  const monthLengths = Array.from({ length: 240 }, (_, k) =>
    [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][k % 12]);
  const daily = amortisationSchedule({
    ...REF, dayCountBasis: DAY_COUNT.ACTUAL_365_DAILY, daysInPeriod: monthLengths,
  });
  assert.ok(daily.totals.interestCents > level.totals.interestCents);
  assert.strictEqual(level.basis.isApproximationOfDailyAccrual, true);
  assert.strictEqual(daily.basis.isApproximationOfDailyAccrual, false);
  assert.ok(
    daily.warnings.some((w) => /final payment differs/.test(w)),
    'a schedule whose last payment is a multiple of the instalment must say so'
  );

  // Interest varies with the length of the period — the thing a level model
  // cannot express at all. February is cheaper than March at the same rate.
  const feb = daily.rows[1].interestCents;
  const mar = daily.rows[2].interestCents;
  assert.ok(mar > feb, 'a 31-day month must cost more than a 28-day one');
});

test('zero interest is a branch, not an accident', () => {
  // 0% dealer finance and interest-free family loans are real, and every
  // annuity formula divides by i.
  const free = { ...REF, annualRate: annualNominal(0, 12), n: 24, principal: 240000 };
  const q = instalment(free);
  assert.strictEqual(q.instalmentExact, 10000);
  assert.strictEqual(q.totalInterestExact, 0);
  assert.strictEqual(q.crossoverPeriod, 1);

  const s = amortisationSchedule(free);
  assertReconciles(s, 24000000, 'zero rate');
  assert.strictEqual(s.totals.interestCents, 0);

  const t = termFromPayment({ balance: 240000, periodicRate: 0, payment: 10000 });
  assert.strictEqual(t.exact, 24);
});

test('a rate small enough to cancel does not lose precision', () => {
  // (1+i)^-n loses its significant digits for tiny i unless log1p/expm1 are used.
  const tiny = { ...REF, annualRate: annualNominal(1.2e-8, 12), n: 240 };
  const q = instalment(tiny);
  assert.ok(Number.isFinite(q.instalmentExact));
  assert.ok(Math.abs(q.instalmentExact - 1000000 / 240) < 0.01);
  const back = termFromPayment({ balance: 1000000, periodicRate: 1e-9, payment: q.instalmentExact });
  assert.ok(Math.abs(back.exact - 240) < 1e-6);
});

test('shortening the term beats cutting the instalment, and both are net of the lump', () => {
  const common = { ...REF, paidAtPeriod: 60, lumpSum: 100000 };
  const shorten = lumpSumPrepayment({ ...common, afterLumpBehaviour: 'shorten_term' });
  const reduce = lumpSumPrepayment({ ...common, afterLumpBehaviour: 'reduce_instalment' });
  assert.ok(shorten.interestSaved > reduce.interestSaved * 2);
  // The gross figure is also available, because that is the number the spec's
  // own "40% less" comparison used on one side and not the other.
  assert.ok(reduce.cashSavedOnInstalments > reduce.interestSaved);
  assert.ok(Math.abs(reduce.cashSavedOnInstalments - reduce.interestSaved - 100000) < 1e-6);
});

test('an extra payment that starts late saves markedly less', () => {
  const base = {
    balance: 1000000, annualRate: RATE, paymentsPerYear: 12, remainingN: 240,
    contractualInstalment: instalment({ ...REF }).instalmentExact,
    extraPerPeriod: 2000, timing: ARREAR, dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
  };
  const now = extraPaymentEffect({ ...base, startExtraAtPeriod: 1 });
  const later = extraPaymentEffect({ ...base, startExtraAtPeriod: 61 });
  assert.ok(later.interestSaved < now.interestSaved);
  assert.ok(later.periodsSaved < now.periodsSaved);
  assert.ok(now.breakEvenPeriod > 1, 'break-even at period 1 would be a definition error');
});

test('the fee must be solved against the amount advanced, not the amount financed', () => {
  // THE TRAP. Solving against the capitalised principal returns the headline
  // rate exactly — a beautifully wrong answer that looks like a working
  // calculator. Assert the fee actually shows up.
  const withFees = trueCostOfCredit({
    ...REF, amountAdvanced: 1000000,
    initiationFee: 6037.50, initiationFeeFinanced: true, monthlyServiceFee: 69,
  });
  assert.ok(withFees.effectivePeriodicRate > I, 'fees must raise the effective rate');
  assert.ok(withFees.effectiveAnnualCost > withFees.feeFreeEffectiveAnnual);
  assert.ok(withFees.rateUpliftBasisPoints > 20 && withFees.rateUpliftBasisPoints < 23);

  // The present-value identity, checked independently of how it was solved.
  const x = withFees.effectivePeriodicRate;
  const pv = withFees.totalPeriodicOutflow * (1 - Math.pow(1 + x, -240)) / x;
  assert.ok(Math.abs(pv - 1000000) < 0.01, `PV identity: ${pv}`);

  // Financed and cash-paid fees are different agreements with different rates.
  const cash = trueCostOfCredit({
    ...REF, amountAdvanced: 1000000,
    initiationFee: 6037.50, initiationFeeFinanced: false, monthlyServiceFee: 69,
  });
  assert.notStrictEqual(cash.effectivePeriodicRate, withFees.effectivePeriodicRate);

  // Both annualisations are returned, and they are not the same number.
  assert.ok(withFees.effectiveAnnualCost > withFees.aprNominal);
  assert.ok(withFees.conventions.warning.length > 0);
});

test('the bond hurdle rates satisfy EAR/(1-t) for every wrapper, to 1e-9', () => {
  const ear = 0.124039021372784;
  const common = { bondRate: RATE, propertyUse: 'primary_residence', marginalRate: 0.45 };
  const cases = [
    [{ ...common, wrapper: 'taxable_interest' }, 0.45],
    [{ ...common, wrapper: 'taxable_equity_cgt', cgtInclusionRate: 0.40 }, 0.18],
    [{ ...common, wrapper: 'tfsa' }, 0],
    [{ ...common, wrapper: 'dividends', dividendsWithholdingRate: 0.20 }, 0.20],
  ];
  for (const [args, t] of cases) {
    const out = bondPrepaymentHurdle(args);
    assert.ok(
      Math.abs(out.requiredPreTaxReturn - ear / (1 - t)) < 1e-9,
      `${args.wrapper}: ${out.requiredPreTaxReturn} vs ${ear / (1 - t)}`
    );
    assert.strictEqual(out.isAdvice, false);
    assert.ok(out.caveats.some((c) => /not advice/i.test(c)));
  }

  // The exemption is a band, not a rate: collapsing it would be wrong at both ends.
  const banded = bondPrepaymentHurdle({
    ...common, wrapper: 'taxable_interest', interestExemptionRemaining: 23800,
  });
  assert.strictEqual(banded.requiredPreTaxReturn, null);
  assert.ok(banded.requiredPreTaxReturnBand.whileWithinExemption < banded.requiredPreTaxReturnBand.onceExemptionExhausted);

  // Correction (a): an annual fee is netted ANNUALLY, (1+i)(1-f)-1, before any
  // conversion. Netting a twelfth of it against a full year understates the drag.
  const withFee = bondPrepaymentHurdle({
    ...common, wrapper: 'tfsa',
    expectedInvestmentReturn: annualEffective(0.10), investmentFeeRate: 0.01,
  });
  assert.ok(Math.abs(withFee.expectedReturnNetOfFees - (1.10 * 0.99 - 1)) < 1e-12);
  assert.strictEqual(withFee.leansTowards, 'bond');
});

// ---------------------------------------------------------------------------
// layer 4 — regressions
//
// One test per defect found by re-deriving the maths from first principles.
// Each of these FAILS against the code as it stood, and each pins the answer
// against an independent computation rather than against a remembered number.
// ---------------------------------------------------------------------------

const VEHICLE = {
  principal: 400000,
  annualRate: annualNominal(0.12, 12),
  paymentsPerYear: 12,
  n: 60,
  timing: ARREAR,
  dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
  balloon: 120000,
};

test('a lump sum against a balloon loan saves the lump compounded to the balloon date', () => {
  // THE SIGN IS THE FIRST TEST. A prepayment at a positive rate cannot save
  // less than nothing, and this branch used to return -R90,682.66 because it
  // amortised the post-lump balance to zero at the level instalment — clearing
  // a loan on paper while R120,000 was still contractually due at period 60 —
  // and then differenced that against a baseline with no balloon in it.
  const j = 0.12 / 12;
  const shorten = lumpSumPrepayment({
    ...VEHICLE, paidAtPeriod: 12, lumpSum: 50000, afterLumpBehaviour: 'shorten_term',
  });
  assert.ok(shorten.interestSaved > 0, `saving is ${shorten.interestSaved}`);

  // Independent: the balloon date does not move and no instalment changes, so
  // the ONLY difference between the two contracts is R50,000 leaving now
  // rather than being borrowed for the 48 periods to the balloon date.
  const independent = 50000 * (Math.pow(1 + j, 48) - 1);
  assert.ok(
    Math.abs(shorten.interestSaved - independent) < 1e-6,
    `${shorten.interestSaved} vs ${independent}`
  );

  // And the term does NOT shorten, because the lump has not eaten the balloon.
  assert.strictEqual(shorten.newRemainingPeriods, 48);
  assert.strictEqual(shorten.periodsSaved, 0);
  assert.ok(Math.abs(shorten.balloonAtTermEnd - (120000 - 50000 * Math.pow(1 + j, 48))) < 1e-6);

  // Keeping the term re-prices only the AMORTISING part: the balloon is still
  // due at term end and is not spread across the instalments.
  let a48 = 0;
  for (let t = 1; t <= 48; t++) a48 += Math.pow(1 + j, -t);
  const reduce = lumpSumPrepayment({
    ...VEHICLE, paidAtPeriod: 12, lumpSum: 50000, afterLumpBehaviour: 'reduce_instalment',
  });
  assert.ok(reduce.interestSaved > 0);
  assert.ok(
    Math.abs(reduce.instalmentReduction - 50000 / a48) < 1e-6,
    `${reduce.instalmentReduction} vs ${50000 / a48}`
  );
  assert.strictEqual(reduce.balloonAtTermEnd, 120000);
  // Shortening still beats cutting the instalment, as it does without a balloon.
  assert.ok(shorten.interestSaved > reduce.interestSaved);
});

test('the crossover period is period 1 on every short term, not null', () => {
  // ln2/ln(1+i) is 71.14 periods at 11.75%/12, so n + 1 - 71.14 is NEGATIVE for
  // every term of 70 or less — every vehicle and personal loan this module
  // prices. The closed form returned null there, which reads as "capital never
  // overtakes interest": the exact opposite of the truth.
  const walk = (n) => {
    const q = instalment({ ...REF, principal: 400000, n });
    let b = 400000;
    for (let t = 1; t <= n; t++) {
      const interest = b * I;
      if (q.instalmentExact - interest > interest) return t;
      b = b * (1 + I) - q.instalmentExact;
    }
    return null;
  };
  for (const n of [12, 36, 48, 60, 70, 71, 72, 120, 240]) {
    const reported = instalment({ ...REF, principal: 400000, n }).crossoverPeriod;
    assert.strictEqual(reported, walk(n), `n=${n}: reported ${reported}, walked ${walk(n)}`);
  }
});

test('extraPaymentEffect honours timing instead of relabelling arrear arithmetic', () => {
  const base = {
    balance: 1000000, annualRate: RATE, paymentsPerYear: 12, remainingN: 240,
    contractualInstalment: 10731.986590068387,   // the annuity-DUE instalment
    extraPerPeriod: 2000, dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
  };
  const advance = extraPaymentEffect({ ...base, timing: 'advance' });
  const arrear = extraPaymentEffect({ ...base, timing: ARREAR });

  // The two conventions differ by a period of interest on every discounted
  // quantity, so they cannot return the same numbers under different labels.
  assert.notStrictEqual(advance.newTermPeriodsExact, arrear.newTermPeriodsExact);
  assert.notStrictEqual(advance.interestSaved, arrear.interestSaved);
  assert.strictEqual(advance.basis.timing, 'advance');

  // Independent: an explicit annuity-due simulation. The payment falls at the
  // START of the period, so it lands before any interest accrues and the
  // balance grows only after it.
  const pay = base.contractualInstalment + base.extraPerPeriod;
  let b = base.balance;
  let k = 0;
  let paid = 0;
  let lastPayment = 0;
  while (b > 1e-9 && k < 1000) {
    k += 1;
    lastPayment = Math.min(pay, b);
    b -= lastPayment;
    paid += lastPayment;
    if (b <= 1e-9) break;
    b *= (1 + I);
  }
  assert.strictEqual(advance.newTermPeriods, k, `term: ${advance.newTermPeriods} vs ${k}`);
  assert.ok(Math.abs(advance.finalPayment - lastPayment) < 0.01,
    `final: ${advance.finalPayment} vs ${lastPayment}`);
  assert.ok(Math.abs(advance.totalInterestAfter - (paid - base.balance)) < 0.01,
    `interest: ${advance.totalInterestAfter} vs ${paid - base.balance}`);
});

test('a lump sum under advance timing counts the payments an annuity-due actually has left', () => {
  // Payments fall at times 0..n-1, so after the one at time 60 there are 179
  // left, not 180. Counting one too many overstated the baseline cash — and
  // with it the interest saved — by exactly one instalment.
  const args = {
    ...REF, timing: 'advance', paidAtPeriod: 60, lumpSum: 100000,
  };
  const pmtDue = instalment({ ...REF, timing: 'advance' }).instalmentExact;
  const shorten = lumpSumPrepayment({ ...args, afterLumpBehaviour: 'shorten_term' });

  // Independent baseline: 179 remaining payments of the annuity-due instalment.
  const baseline = pmtDue * 179;
  assert.ok(
    Math.abs(shorten.interestSaved - (baseline - shorten.cashPaidAfter - 100000)) < 1e-6,
    `saving ${shorten.interestSaved} is not baseline(179) - cash - lump`
  );
  assert.strictEqual(shorten.periodsSaved, 179 - shorten.newRemainingPeriods);

  // Keeping the term prices the balance over 179 payments, not 180.
  let a179 = 0;
  for (let t = 1; t <= 179; t++) a179 += Math.pow(1 + I, -t);
  const reduce = lumpSumPrepayment({ ...args, afterLumpBehaviour: 'reduce_instalment' });
  assert.strictEqual(reduce.newRemainingPeriods, 179);
  assert.ok(
    Math.abs(reduce.newInstalment - reduce.balanceAfter / a179) < 1e-6,
    `${reduce.newInstalment} vs ${reduce.balanceAfter / a179}`
  );
});

test('interestOnlyLoan refuses advance rather than mixing two conventions', () => {
  // It used to price the no-interest-only baseline as an annuity-due and the
  // post-phase instalment in arrear, and report the difference between the two
  // CONVENTIONS as the cost of the interest-only phase — a R25,220 swing on the
  // reference loan produced by no change in the agreement at all.
  assert.throws(
    () => interestOnlyLoan({ ...REF, timing: 'advance', ioPeriods: 24, afterIo: 'amortise' }),
    (err) => {
      assert.strictEqual(err.name, 'LoanRefusal');
      assert.match(err.reason, /advance/);
      return true;
    }
  );
  // Arrear still answers, and the two legs are on the same convention.
  const io = interestOnlyLoan({ ...REF, ioPeriods: 24, afterIo: 'amortise' });
  assert.strictEqual(io.comparisonIsLikeForLike, true);
  assert.strictEqual(io.instalmentWithoutIo, instalment({ ...REF, rounding: ROUNDING.EXACT }).instalmentExact);
});

test('an annuity-due has no balance to report at time n', () => {
  // Payments fall at times 0..n-1, so t = n is past the end. Letting it through
  // counted n+1 payments and produced a NEGATIVE retrospective balance — the
  // refund this guard exists to refuse — and a `discrepancy` of one whole
  // instalment in a field documented as the measure of our own rounding.
  assert.throws(
    () => remainingBalance({ ...REF, timing: 'advance', t: 240 }),
    (err) => {
      assert.strictEqual(err.name, 'LoanRefusal');
      assert.match(err.reason, /239/);
      return true;
    }
  );
  // t = n - 1 is the real endpoint, and there both balances are zero.
  const last = remainingBalance({ ...REF, timing: 'advance', t: 239 });
  assert.ok(Math.abs(last.balanceProspective) < 1e-6);
  assert.ok(Math.abs(last.discrepancy) < 1e-6);
  const pmtDue = instalment({ ...REF, timing: 'advance' }).instalmentExact;
  assert.ok(Math.abs(last.paidSoFar - pmtDue * 240) < 1e-6, `paid ${last.paidSoFar}`);
  // The arrear endpoint is unchanged: t = n is legal there.
  assert.ok(Math.abs(remainingBalance({ ...REF, t: 240 }).balanceProspective) < 1e-6);
});

test('the final row names what is actually in it, and a balloon is not an extra payment', () => {
  const balloon = amortisationSchedule({ ...VEHICLE });
  const last = balloon.rows[balloon.rows.length - 1];

  // The balloon gets its own column. It used to be booked into extraCents,
  // where any UI reading that column reads a contractual R120,000 as a
  // voluntary extra payment the borrower chose to make.
  assert.strictEqual(last.balloonCents, 12000000);
  assert.strictEqual(last.extraCents, 0);
  // And the residue attributed to cent rounding is the 36c that IS cent
  // rounding, not the R119,999.64 the note used to claim.
  assert.strictEqual(last.residualCents, -36);
  assert.match(last.note, /balloon/);
  assert.ok(!/119999\.64|119,999\.64/.test(last.note), `note still calls the balloon a residue: ${last.note}`);
  assert.strictEqual(sumCents(balloon.rows.map((r) => r.extraCents)), 0,
    'sum(extra) must be a sum of voluntary extras');

  // Daily accrual: the shortfall on the last payment is the 6.2bp basis gap the
  // module's own header explains, not cent rounding, and the row now says so.
  const monthLengths = Array.from({ length: 240 }, (_, k) =>
    [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][k % 12]);
  const daily = amortisationSchedule({
    ...REF, dayCountBasis: DAY_COUNT.ACTUAL_365_DAILY, daysInPeriod: monthLengths,
  });
  const dailyLast = daily.rows[daily.rows.length - 1];
  assert.ok(dailyLast.basisShortfallCents > 3000000, `${dailyLast.basisShortfallCents}`);
  assert.strictEqual(dailyLast.residualCents, 0);
  assert.match(dailyLast.note, /daily-accrual/);
  assert.ok(!/rounding the instalment/.test(dailyLast.note),
    `note blames rounding for a basis gap: ${dailyLast.note}`);

  // A plain loan still reports a genuine rounding residue and says so.
  const plain = amortisationSchedule({ ...REF });
  const plainLast = plain.rows[239];
  assert.strictEqual(plainLast.balloonCents, 0);
  assert.strictEqual(plainLast.basisShortfallCents, 0);
  assert.notStrictEqual(plainLast.residualCents, 0);
  assert.match(plainLast.note, /rounding the instalment/);
});

test('a lump that has just eaten the balloon shrinks the last instalment, and a bigger lump never saves less', () => {
  // The band the balloon branch used to swallow. The lump, grown to the
  // balloon date, is more than the balloon — yet the level instalments still
  // need every remaining period, so what stands after the last of them is
  // NEGATIVE: that instalment only needs to be part of one. Clamping it to zero
  // reported a full final instalment and a saving of exactly balloon - lump
  // (R44,000 on a R76,000 lump), so a larger lump saved LESS, and R7,426
  // reappeared between a R79,000 lump and a R79,100 one.
  const j = 0.12 / 12;
  const v = (t) => Math.pow(1 + j, -t);
  let a60 = 0;
  let aDue60 = 0;
  for (let t = 1; t <= 60; t++) a60 += v(t);
  for (let t = 0; t < 60; t++) aDue60 += v(t);
  // spec/loans.json balloon-residual-loan: PMT = (400,000 - 120,000 v^60) / a(60),
  // and the annuity-due version over the same 60 payments.
  const pmtArrear = (400000 - 120000 * v(60)) / a60;
  const pmtAdvance = (400000 - 120000 * v(60)) / aDue60;

  // Independent: walk the contract as written, month by month. Level
  // instalments until the balance is cleared; whatever still stands at month
  // 60 is the balloon owed then.
  const walk = (lump, timing) => {
    const advance = timing === 'advance';
    const p = advance ? pmtAdvance : pmtArrear;
    let b = advance ? 400000 - p : 400000; // an annuity-due pays at time 0
    for (let t = 1; t <= 12; t++) b = b * (1 + j) - p;
    b -= lump;
    const lastInstalment = advance ? 59 : 60;
    let cash = 0;
    let count = 0;
    let finalPayment = 0;
    for (let t = 13; t <= lastInstalment; t++) {
      b *= 1 + j;
      count += 1;
      if (b <= p) {
        finalPayment = b;
        cash += b;
        b = 0;
        break;
      }
      b -= p;
      cash += p;
    }
    const balloonOwed = advance ? b * (1 + j) : b;
    cash += balloonOwed;
    const baseline = p * (lastInstalment - 12) + 120000;
    return { count, finalPayment, balloonOwed, saved: baseline - cash - lump };
  };

  for (const timing of ['arrear', 'advance']) {
    const call = (lumpSum) => lumpSumPrepayment({
      ...VEHICLE, timing, paidAtPeriod: 12, lumpSum, afterLumpBehaviour: 'shorten_term',
    });
    const m = call(76000);
    const w = walk(76000, timing);
    assert.strictEqual(w.balloonOwed, 0, `${timing}: the walk must itself be in the band for this to test it`);
    assert.strictEqual(m.balloonAtTermEnd, 0, `${timing}: no balloon is left once the lump has eaten it`);
    assert.strictEqual(m.newRemainingPeriods, w.count, `${timing}: ${m.newRemainingPeriods} vs ${w.count}`);
    assert.ok(Math.abs(m.finalPayment - w.finalPayment) < 1e-6, `${timing}: final ${m.finalPayment} vs ${w.finalPayment}`);
    assert.ok(m.finalPayment < m.contractualInstalment, `${timing}: the last instalment must be part of one`);
    assert.ok(Math.abs(m.interestSaved - w.saved) < 1e-6, `${timing}: saved ${m.interestSaved} vs ${w.saved}`);
    assert.ok(!/shrinks the balloon/.test(m.note), `${timing}: the note describes a balloon that is gone: ${m.note}`);

    // Across both edges of the band: every lump agrees with the walk, and the
    // saving never falls as the lump grows.
    let prev = -Infinity;
    for (let lump = 70000; lump <= 85000; lump += 100) {
      const got = call(lump).interestSaved;
      const want = walk(lump, timing).saved;
      assert.ok(Math.abs(got - want) < 1e-6, `${timing} lump ${lump}: ${got} vs ${want}`);
      assert.ok(got >= prev, `${timing} lump ${lump}: the saving fell from ${prev} to ${got}`);
      prev = got;
    }
  }
  // The recheck's independent figures, to the cent.
  assert.ok(Math.abs(walk(76000, 'arrear').saved - 46529.18) < 0.005);
  assert.ok(Math.abs(walk(76000, 'advance').saved - 46504.14) < 0.005);
});

test('a final payment moved by the payment plan is never called rounding', () => {
  // The cent-rounding residue on the reference loan is 59c: the plain
  // schedule's own remainder, where nothing but rounding can differ.
  const plain = amortisationSchedule({ ...REF });
  assert.strictEqual(plain.rows[239].residualCents, 59);
  assert.strictEqual(plain.rows[239].planDepartureCents, 0);
  assert.match(plain.finalRowBreakdown.note, /only source of a residue is rounding/);

  const i = 0.1175 / 12;
  const priced = 10837.07; // golden: R10,837.07, half-away-from-zero
  // Independent: the same plan walked in floats, with no cent rounding of the
  // interest, returning the period it settles and what clears it then.
  const floatWalk = ({ pay, extra = 0, ioMonths = 0, escalation = 0, lumps = {} }) => {
    let b = 1000000;
    for (let t = 1; t <= 240; t++) {
      if (t <= ioMonths) continue; // interest paid, balance unmoved
      const payoff = b * (1 + i);
      const scheduled = pay * Math.pow(1 + escalation, Math.floor((t - 1) / 12));
      const x = extra + (lumps[t] ?? 0);
      if (scheduled + x >= payoff || t === 240) return { period: t, scheduled, payoff };
      b = payoff - scheduled - x;
    }
    return null;
  };

  const cases = [
    { label: 'R2,000 a month extra', args: { extraPerPeriod: 2000 }, names: /extra paid every period/, walk: { pay: priced, extra: 2000 } },
    { label: 'an override above the priced instalment', args: { instalmentOverride: 12000 }, names: /instalment of 12000\.00 where 10837\.07 was priced/, walk: { pay: 12000 } },
    { label: 'an override below it', args: { instalmentOverride: 10830 }, names: /instalment of 10830\.00 where 10837\.07 was priced/, walk: { pay: 10830 } },
    // Escalation re-rounds the instalment every year, which the float walk does not.
    { label: '5% escalation', args: { annualEscalationRate: 0.05 }, names: /escalating at 5% a year/, walk: { pay: priced, escalation: 0.05 }, tol: 5 },
    { label: 'a lump at period 60', args: { extraSchedule: [{ period: 60, amount: 100000 }] }, names: /lump sum at period 60/, walk: { pay: priced, lumps: { 60: 100000 } } },
    { label: 'a 24-period interest-only phase', args: { interestOnlyPeriods: 24 }, names: /24-period interest-only phase/, walk: { pay: priced, ioMonths: 24 } },
  ];
  for (const c of cases) {
    const s = amortisationSchedule({ ...REF, ...c.args });
    assertReconciles(s, 100000000, c.label);
    const last = s.rows[s.rows.length - 1];
    const w = floatWalk(c.walk);
    assert.strictEqual(last.period, w.period, `${c.label}: settles at ${last.period}, the walk at ${w.period}`);
    const expected = w.payoff - w.scheduled;
    assert.ok(Math.abs(last.planDeparture - expected) < (c.tol ?? 1),
      `${c.label}: departure ${last.planDeparture} vs ${expected}`);
    assert.ok(Math.abs(last.planDepartureCents) > 100000, `${c.label}: this is not a cents-sized gap`);
    assert.strictEqual(last.residualCents, 0, `${c.label}: ${last.residualCents}c booked to rounding`);
    assert.strictEqual(s.residualCents, 0, c.label);
    assert.strictEqual(s.finalRowBreakdown.roundingResidueCents, 0, c.label);
    assert.strictEqual(s.finalRowBreakdown.planDepartureCents, last.planDepartureCents, c.label);
    assert.ok(!/rounding the instalment/.test(last.note), `${c.label}: the note still blames rounding: ${last.note}`);
    assert.match(last.note, c.names);
    assert.ok(!/only source of a residue is rounding/.test(s.finalRowBreakdown.note),
      `${c.label}: the breakdown still says rounding is the only source`);
    assert.match(s.finalRowBreakdown.note, c.names);
    // A level-basis schedule has no daily accrual to blame. The old drift
    // warning did, on escalation, a lump and an interest-only phase, quoting a
    // whole-schedule sum (R444,943.10 at 5% escalation) as "the final payment".
    assert.ok(!s.warnings.some((x) => /daily-accrual/.test(x)), `${c.label}: ${s.warnings.join(' | ')}`);
  }

  // Capital still owing at n is warned about, in its own words.
  const io = amortisationSchedule({ ...REF, interestOnlyPeriods: 24 });
  const ioLast = io.rows[239];
  assert.ok(io.warnings.some((x) =>
    x.includes(`leave ${ioLast.planDeparture.toFixed(2)} to fall due`) && /interest-only phase/.test(x)),
  io.warnings.join(' | '));

  // Departures are what HAPPENED, not what was asked for: an escalation on a
  // loan that is over inside a year, a lump after the loan has ended, and an
  // override equal to the priced instalment change nothing.
  for (const [label, args] of [
    ['escalation on a 12-month loan', { n: 12, annualEscalationRate: 0.05 }],
    ['a lump after the loan ends', { extraSchedule: [{ period: 500, amount: 100000 }] }],
    ['an override equal to the priced instalment', { instalmentOverride: priced }],
  ]) {
    const s = amortisationSchedule({ ...REF, ...args });
    assert.strictEqual(s.rows[s.rows.length - 1].planDepartureCents, 0, label);
    assert.deepStrictEqual(s.finalRowBreakdown.planDepartures, [], label);
  }

  // A lump before a balloon: the balloon is still the contractual R120,000, and
  // what the lump gives back is the lump grown one period at 1%, R50,500 — the
  // old note called that "a residue ... given back by rounding".
  const bl = amortisationSchedule({ ...VEHICLE, extraSchedule: [{ period: 59, amount: 50000 }] });
  assertReconciles(bl, 40000000, 'balloon + lump');
  const blLast = bl.rows[59];
  assert.strictEqual(blLast.balloonCents, 12000000);
  assert.strictEqual(blLast.residualCents, 0);
  assert.ok(Math.abs(blLast.planDeparture + 50000 * 1.01) < 1, `${blLast.planDeparture}`);
  assert.match(blLast.note, /balloon/);
  assert.match(blLast.note, /lump sum at period 59/);
  assert.ok(!/rounding the instalment/.test(blLast.note), blLast.note);

  // Daily accrual with extras. The old note booked the whole early-settlement
  // gap as "given back by the daily-accrual basis" — but daily accrual COSTS
  // more than the monthly quote basis (the 6.2bp in the golden file), so it
  // cannot give anything back. The two are named together instead.
  const monthLengths = Array.from({ length: 240 }, (_, k) =>
    [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][k % 12]);
  const de = amortisationSchedule({
    ...REF, dayCountBasis: DAY_COUNT.ACTUAL_365_DAILY, daysInPeriod: monthLengths, extraPerPeriod: 2000,
  });
  assertReconciles(de, 100000000, 'daily + extra');
  const deLast = de.rows[de.rows.length - 1];
  assert.strictEqual(deLast.basisShortfallCents, 0);
  assert.strictEqual(deLast.residualCents, 0);
  assert.ok(deLast.planDepartureCents < 0, `${deLast.planDepartureCents}`);
  assert.match(deLast.note, /extra paid every period and the daily-accrual basis together/);
  assert.match(de.finalRowBreakdown.note, /daily-accrual basis gap/);
});

test('an interest-only payment of zero has no jump multiple, and does not emit Infinity', () => {
  const io = interestOnlyLoan({
    ...REF, ioPeriods: 24, ioPayment: 0, capitaliseShortfall: true, afterIo: 'amortise',
  });
  assert.strictEqual(io.instalmentJumpFraction, null);
  assert.strictEqual(io.paymentShock.band, 'from zero');
  assert.ok(Number.isFinite(io.instalmentJump));
  assert.strictEqual(io.instalmentJump, io.postIoInstalment);
  const walk = (value, path) => {
    if (typeof value === 'number') assert.ok(Number.isFinite(value), `${path} is ${value}`);
    else if (Array.isArray(value)) value.forEach((v, k) => walk(v, `${path}[${k}]`));
    else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
  };
  walk(io, 'zeroIoPayment');
});

test('a balloon is discounted from term end, not from the last instalment', () => {
  // Under advance the instalments sit at times 0..n-1 and the balloon rode
  // along on the last of them — a full period early — so a fee-free, cost-free
  // agreement reported an effective rate ABOVE its own headline rate.
  const args = {
    amountAdvanced: 400000, annualRate: annualNominal(0.12, 12), paymentsPerYear: 12,
    n: 60, timing: 'advance', dayCountBasis: DAY_COUNT.LEVEL_PERIODIC, balloon: 120000,
  };
  const out = trueCostOfCredit(args);
  assert.ok(
    Math.abs(out.effectivePeriodicRate - 0.01) < 1e-5,
    `a fee-free agreement at 1% a month priced at ${out.effectivePeriodicRate}`
  );

  // Independent: bisection on an explicit summation with the instalments at
  // t = 0..59 and the balloon at t = 60.
  const j = 0.12 / 12;
  let a60 = 0;
  for (let t = 1; t <= 60; t++) a60 += Math.pow(1 + j, -t);
  const due = (400000 - 120000 * Math.pow(1 + j, -60)) / (a60 * (1 + j));
  const pmt = Math.round(due * 100) / 100;
  const pv = (x) => {
    let s = 0;
    for (let t = 0; t < 60; t++) s += pmt * Math.pow(1 + x, -t);
    return s + 120000 * Math.pow(1 + x, -60) - 400000;
  };
  let lo = 1e-12;
  let hi = 1;
  for (let k = 0; k < 200; k++) { const m = (lo + hi) / 2; if (pv(m) > 0) lo = m; else hi = m; }
  assert.ok(
    Math.abs(out.effectivePeriodicRate - (lo + hi) / 2) < 1e-12,
    `${out.effectivePeriodicRate} vs ${(lo + hi) / 2}`
  );
});

test('the first payment of an annuity-due splits into the payment, not into twice it', () => {
  const q = instalment({ ...REF, timing: 'advance' });
  // The payment falls at time 0, before a day of interest has accrued.
  assert.strictEqual(q.firstPayment.interest, 0);
  assert.strictEqual(q.firstPayment.capital, q.instalmentExact);
  assert.ok(
    Math.abs(q.firstPayment.interest + q.firstPayment.capital - q.instalmentExact) < 1e-9,
    'the split does not sum to the payment'
  );
  // The period-1 accrual is still reported — under its own name, on the
  // post-payment balance, where it belongs.
  assert.ok(
    Math.abs(q.interestAccruedInFirstPeriod - (REF.principal - q.instalmentExact) * I) < 1e-9
  );
  // Arrear is unchanged and still sums.
  const arrear = instalment({ ...REF });
  assert.ok(
    Math.abs(arrear.firstPayment.interest + arrear.firstPayment.capital - arrear.instalmentExact) < 1e-9
  );
  assert.strictEqual(arrear.interestAccruedInFirstPeriod, arrear.firstPayment.interest);
});

test('the investment fee goes through the guarded netOfFee, and paymentsPerYear is refused', () => {
  const common = {
    bondRate: RATE, wrapper: 'tfsa', propertyUse: 'primary_residence', marginalRate: 0.45,
    expectedInvestmentReturn: annualEffective(0.10),
  };
  // A negative fee used to IMPROVE the return to 65% and flip the verdict to
  // 'invest'; a fee of 150% used to return -155% without a word.
  for (const bad of [-0.5, -1e-9, 1, 1.5]) {
    assert.throws(
      () => bondPrepaymentHurdle({ ...common, investmentFeeRate: bad }),
      (err) => {
        assert.ok(err instanceof LoanRefusal || err.name === 'RangeError', `got ${err.name}`);
        return true;
      },
      `investmentFeeRate ${bad} was accepted`
    );
  }
  // A real fee still nets annually, (1+i)(1-f)-1.
  const ok = bondPrepaymentHurdle({ ...common, investmentFeeRate: 0.01 });
  assert.ok(Math.abs(ok.expectedReturnNetOfFees - (1.10 * 0.99 - 1)) < 1e-12);

  // paymentsPerYear implies a frequency dependence this answer does not have,
  // so it is refused rather than validated and then never read.
  assert.throws(
    () => bondPrepaymentHurdle({ ...common, paymentsPerYear: 12 }),
    (err) => {
      assert.strictEqual(err.name, 'LoanRefusal');
      assert.match(err.reason, /paymentsPerYear/);
      return true;
    }
  );
});

// ---------------------------------------------------------------------------
// refusals, and the sweep that proves there is no NaN anywhere
// ---------------------------------------------------------------------------

const REFUSALS = [
  ['timing must be explicit', () => instalment({ ...REF, timing: undefined })],
  ['day count must be explicit', () => instalment({ ...REF, dayCountBasis: undefined })],
  ['a bare number is not a rate', () => instalment({ ...REF, annualRate: 0.1175 })],
  ['non-integer n', () => instalment({ ...REF, n: 246.5 })],
  ['n below one', () => instalment({ ...REF, n: 0 })],
  ['balloon at or above the principal', () => instalment({ ...REF, balloon: 1000000 })],
  ['t past the end of the loan', () => remainingBalance({ ...REF, t: 241 })],
  ['payment below the interest', () => termFromPayment({ balance: 1e6, periodicRate: I, payment: 100 })],
  ['negative amortisation in a schedule', () => amortisationSchedule({ ...REF, instalmentOverride: 5000 })],
  ['daily accrual with no period lengths', () =>
    amortisationSchedule({ ...REF, dayCountBasis: DAY_COUNT.ACTUAL_365_DAILY })],
  ['the lump-sum branch is unchosen', () =>
    lumpSumPrepayment({ ...REF, paidAtPeriod: 60, lumpSum: 100000 })],
  ['a lump that settles the loan', () =>
    lumpSumPrepayment({ ...REF, paidAtPeriod: 60, lumpSum: 2000000, afterLumpBehaviour: 'shorten_term' })],
  ['an unchosen post-interest-only branch', () =>
    interestOnlyLoan({ ...REF, ioPeriods: 24 })],
  ['an unstated shortfall', () =>
    interestOnlyLoan({ ...REF, ioPeriods: 24, afterIo: 'amortise', ioPayment: 100 })],
  ['a regulated constant we were not given', () =>
    ncaStyleInitiationFee({ advance: 1e6, base: 1207, marginalRate: 0.1, threshold: 10000, cap: 5250 })],
  ['an unstated fee-financing choice', () =>
    trueCostOfCredit({ ...REF, amountAdvanced: 1e6, initiationFee: 6037.5 })],
  ['a retirement annuity priced on a marginal rate', () =>
    bondPrepaymentHurdle({ bondRate: RATE, wrapper: 'retirement_annuity', propertyUse: 'primary_residence', marginalRate: 0.45 })],
  ['a missing marginal rate', () =>
    bondPrepaymentHurdle({ bondRate: RATE, wrapper: 'tfsa', propertyUse: 'primary_residence' })],
  ['an unstated property use', () =>
    bondPrepaymentHurdle({ bondRate: RATE, wrapper: 'tfsa', marginalRate: 0.45 })],
];

for (const [label, run] of REFUSALS) {
  test(`refuses rather than guesses: ${label}`, () => {
    assert.throws(run, (err) => {
      assert.ok(
        err instanceof LoanRefusal || err.name === 'RangeError' || err.name === 'NoSolutionError',
        `expected a typed refusal, got ${err.name}`
      );
      // Plain English the UI can render, not a stack trace or a bare code.
      assert.ok(err.message.length > 40, `refusal is too terse to render: ${err.message}`);
      assert.ok(!/NaN|undefined is not/.test(err.message));
      return true;
    });
  });
}

test('nothing in the public surface produces NaN or Infinity', () => {
  // The cheapest test in this file, and it catches a whole class: a guard that
  // is missing shows up as a non-finite number long before anyone notices the
  // arithmetic is wrong.
  const results = [
    periodicRateFor(RATE, 12),
    rateBasisComparison(RATE, 12),
    instalment({ ...REF }),
    instalment({ ...REF, timing: 'advance', rounding: ROUNDING.CEIL }),
    instalment({ ...REF, balloon: 250000 }),
    termFromPayment({ balance: 1e6, periodicRate: I, payment: 12837.07 }),
    amortisationSchedule({ ...REF }),
    amortisationSchedule({ ...REF, extraPerPeriod: 2000, annualEscalationRate: 0.05 }),
    remainingBalance({ ...REF, t: 60, noticeDays: 90, earlySettlementPenaltyRate: 0.03 }),
    extraPaymentEffect({
      balance: 1e6, annualRate: RATE, paymentsPerYear: 12, remainingN: 240,
      contractualInstalment: 10837.070625429478, extraPerPeriod: 2000,
      timing: ARREAR, dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
    }),
    lumpSumPrepayment({ ...REF, paidAtPeriod: 60, lumpSum: 100000, afterLumpBehaviour: 'shorten_term' }),
    lumpSumPrepayment({ ...REF, paidAtPeriod: 0, lumpSum: 100000, afterLumpBehaviour: 'reduce_instalment' }),
    extraPaymentEffect({
      balance: 1e6, annualRate: RATE, paymentsPerYear: 12, remainingN: 240,
      contractualInstalment: 10731.986590068387, extraPerPeriod: 2000,
      timing: 'advance', dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
    }),
    lumpSumPrepayment({
      ...VEHICLE, paidAtPeriod: 12, lumpSum: 50000, afterLumpBehaviour: 'shorten_term',
    }),
    lumpSumPrepayment({
      ...VEHICLE, paidAtPeriod: 12, lumpSum: 50000, afterLumpBehaviour: 'reduce_instalment',
    }),
    interestOnlyLoan({ ...REF, ioPeriods: 24, afterIo: 'amortise' }),
    interestOnlyLoan({ ...REF, ioPeriods: 24, afterIo: 'extend' }),
    // A stated interest-only payment of ZERO: the case that used to put
    // Infinity straight into instalmentJumpFraction, which this very sweep is
    // supposed to be the net for.
    interestOnlyLoan({
      ...REF, ioPeriods: 24, ioPayment: 0, capitaliseShortfall: true, afterIo: 'amortise',
    }),
    trueCostOfCredit({
      amountAdvanced: 400000, annualRate: annualNominal(0.12, 12), paymentsPerYear: 12,
      n: 60, timing: 'advance', dayCountBasis: DAY_COUNT.LEVEL_PERIODIC, balloon: 120000,
    }),
    interestOnlyLoan({ ...REF, ioPeriods: 240, afterIo: 'amortise' }),
    interestOnlyLoan({
      ...REF, ioPeriods: 24, afterIo: 'amortise',
      ioRate: annualNominal(0.09, 12),
    }),
    trueCostOfCredit({
      ...REF, amountAdvanced: 1e6, initiationFee: 6037.5, initiationFeeFinanced: true,
      monthlyServiceFee: 69, creditLifePerPeriod: 250, otherUpfrontCosts: 30000,
    }),
    ncaStyleInitiationFee({ advance: 1e6, base: 1207, marginalRate: 0.1, threshold: 10000, cap: 5250, vatRate: 0.15 }),
    bondPrepaymentHurdle({
      bondRate: RATE, wrapper: 'taxable_equity_cgt',
      propertyUse: 'let_property', marginalRate: 0.45, cgtInclusionRate: 0.4,
      expectedInvestmentReturn: annualEffective(0.14), investmentFeeRate: 0.012,
    }),
  ];

  const walk = (value, path) => {
    if (typeof value === 'number') {
      assert.ok(Number.isFinite(value), `${path} is ${value}`);
    } else if (Array.isArray(value)) {
      value.forEach((v, k) => walk(v, `${path}[${k}]`));
    } else if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`);
    }
  };
  results.forEach((r, k) => walk(r, `result[${k}]`));
});

test('src/lib/amortise.js is pure', () => {
  // House rule 1. No calendar, no browser, no network, no entropy — so that the
  // same permalink produces the same cents on every machine forever.
  const src = readFileSync(join(HERE, '..', 'src', 'lib', 'amortise.js'), 'utf8');
  const forbidden = [
    /\bdocument\b/, /\bwindow\b/, /\blocalStorage\b/, /\bsessionStorage\b/,
    /\bfetch\s*\(/, /\bnew\s+Date\b/, /\bDate\s*\./, /Math\.random/,
    /\bprocess\b/, /\brequire\s*\(/,
  ];
  for (const pattern of forbidden) {
    assert.ok(!pattern.test(src), `impure reference matching ${pattern}`);
  }
  // And it imports only from the verified foundation.
  const imports = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
  for (const spec of imports) {
    assert.match(spec, /^\.\/(money|rates|tvm|solve)\.js$/, `unexpected import: ${spec}`);
  }
});
