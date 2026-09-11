// Loans, bonds, and exact-cent schedules.
//
// ---------------------------------------------------------------------------
// THE MODEL, AND WHAT IT IS AN APPROXIMATION OF
// ---------------------------------------------------------------------------
//
// A South African bank QUOTES and COMPUTES the instalment on a nominal-monthly
// basis — "11.75% per annum, compounded monthly" means i = 0.1175/12 per month
// and the instalment comes out of the level-annuity formula. But the same bank
// ACCRUES interest DAILY, at the quoted annual rate divided by 365, and
// capitalises what has accrued at each instalment.
//
// Those two things are not the same rate:
//
//     (1 + 0.1175/12)^12  - 1  =  12.4039%   <- what the instalment is built on
//     (1 + 0.1175/365)^365 - 1  =  12.4661%   <- what the balance actually costs
//
// 6.2 basis points, and it is not a rounding artefact — it is the reason a
// perfectly correct level-annuity schedule sits a few rand away from the
// statement every single month, and the reason the interest line moves between
// a 28-day February and a 31-day March while a level model insists every
// period is identical.
//
// A level-annuity schedule therefore CANNOT reproduce a bank statement, and no
// amount of care with cents will make it. This module refuses to pretend
// otherwise: `dayCountBasis` is a required argument everywhere it matters, the
// returned `basis` block always carries both effective rates side by side, and
// choosing DAY_COUNT.LEVEL_PERIODIC stamps `isApproximationOfDailyAccrual:
// true` onto the answer so a caller cannot present the model as the bank's
// arithmetic by accident.
//
// DAY_COUNT.ACTUAL_365_DAILY accrues at (1 + j/365)^days - 1 per period, which
// is the real convention. It needs the length of each period, and this file is
// pure — it cannot read a calendar — so the caller supplies `daysInPeriod`. If
// you ask for daily accrual without supplying them, you get a refusal, not a
// guess at 30.4.
//
// One consequence worth stating plainly: under daily accrual the timing of an
// extra payment WITHIN the period matters (the 1st versus the 30th), and even
// the daily model here cannot see it, because it only knows period lengths.
// Every "you will save R705,494" figure in this file is a scenario on a fixed
// rate, not a promise.
//
// ---------------------------------------------------------------------------
// HOUSE RULE 4 EARNS ITS KEEP HERE
// ---------------------------------------------------------------------------
//
// Schedules carry balances as INTEGER CENTS and never re-derive a balance from
// a closed form. Interest is the only float in the loop — opening x rate — and
// it is collapsed to an integer immediately. Each row defines
// principal := paymentTotal - interest, so sum(payment) = sum(principal) +
// sum(interest) holds by construction and the reconciliation assertions test
// what they are meant to test: that the LOOP never drifted, that the capital
// applied adds up to the opening balance to the cent, and that the closing
// balance is the integer 0.
//
// The final row absorbs the residue and is labelled `final: true` with a
// `residualCents` figure, because the residue is a real number the borrower
// pays, not an embarrassment to hide.

import { toCents, fromCents, roundCents, ceilCents, sumCents, requireFinite, requireRate, requirePeriods } from './money.js';
import { perPeriod, toEffectiveAnnual, netOfFee, BASIS_NOMINAL } from './rates.js';
import { ARREAR, ADVANCE, accumulationFactor, discountFactor, annuityPvFactor, annuityFvFactor, pmtFromPv } from './tvm.js';
import { bisect, NoSolutionError } from './solve.js';

/**
 * A refusal the UI can render as a sentence.
 *
 * House rule 3 says throw rather than guess; the spec asked for a
 * {ok:false, reason, ...} shape. This is both: a typed Error whose `.reason`
 * is plain English and whose `.detail` carries the number the borrower needs
 * next — almost always `minimumViablePayment`, because the case a struggling
 * borrower hits first is a payment that does not cover the interest, and
 * "NaN" is the one answer that helps nobody.
 */
export class LoanRefusal extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'LoanRefusal';
    this.reason = reason;
    this.detail = detail;
  }
}

export const DAY_COUNT = Object.freeze({
  /** Every period identical, interest = balance x periodic rate. The quote basis. */
  LEVEL_PERIODIC: 'level-periodic',
  /** Interest accrues daily at j/365 and capitalises at each instalment. The SA reality. */
  ACTUAL_365_DAILY: 'actual-365-daily',
});

export const ROUNDING = Object.freeze({
  /** Half away from zero. What the worked examples and most SA quotes use. */
  HALF_UP: 'half-up',
  /** Always up. Some lenders do this so the residue can never fail to amortise. */
  CEIL: 'ceil',
  /** No rounding of the instalment at all — a model, not a payable amount. */
  EXACT: 'exact',
});

const DAYS_PER_YEAR = 365; // ACT/365 FIXED: still 365 in a leap year, by definition.

// ---------------------------------------------------------------------------
// argument discipline
// ---------------------------------------------------------------------------

function requireTiming(timing) {
  if (timing !== ARREAR && timing !== ADVANCE) {
    throw new LoanRefusal(
      `timing must be stated explicitly as '${ARREAR}' (payment at the end of each period, ` +
      `which is how SA bank instalments work) or '${ADVANCE}' (payment at the start). ` +
      'The two differ by exactly one period of interest, so there is no safe default.',
      { got: timing }
    );
  }
  return timing;
}

function requireDayCountBasis(basis) {
  if (basis !== DAY_COUNT.LEVEL_PERIODIC && basis !== DAY_COUNT.ACTUAL_365_DAILY) {
    throw new LoanRefusal(
      `dayCountBasis must be stated explicitly as '${DAY_COUNT.LEVEL_PERIODIC}' ` +
      `(the level-annuity model the instalment is quoted on) or '${DAY_COUNT.ACTUAL_365_DAILY}' ` +
      '(daily accrual at the quoted rate over 365, which is what the balance actually does). ' +
      'They give different effective rates and a different schedule, so neither can be assumed.',
      { got: basis }
    );
  }
  return basis;
}

function requireTaggedRate(rate, name) {
  if (!rate || typeof rate !== 'object' || typeof rate.value !== 'number') {
    throw new LoanRefusal(
      `${name} must be a tagged annual rate from annualNominal(0.1175, 12) or ` +
      'annualEffective(0.124). A bare percentage is ambiguous between "11.75% compounded ' +
      'monthly" and "11.75% effective", and on R1m over 240 months those are R267 a month apart.',
      { got: rate }
    );
  }
  return rate;
}

function requireIntegerPeriods(n, name) {
  requireFinite(n, name);
  if (!Number.isInteger(n)) {
    throw new LoanRefusal(
      `${name} must be a whole number of periods (got ${n}). A part period is not a payment. ` +
      'Round the term up and expect a smaller final payment, or shorten it — but the choice ' +
      'is yours to make, not ours to make silently.',
      { [name]: n }
    );
  }
  if (n < 1) {
    throw new LoanRefusal(`${name} must be at least 1 — a loan with no payments is not a loan.`, { [name]: n });
  }
  requirePeriods(n, name);
  return n;
}

// ---------------------------------------------------------------------------
// rates
// ---------------------------------------------------------------------------

/**
 * The effective rate per period implied by a tagged annual rate.
 *
 * This is a one-line pass-through to rates.perPeriod on purpose: it is the
 * single place this module converts an annual quote into a periodic rate, so
 * there is exactly one line to inspect when someone asks "does this divide by
 * twelve, and should it?". A nominal rate quoted at the payment frequency
 * divides; anything else takes the (1+eff)^(1/m)-1 root.
 */
export function periodicRateFor(annualRate, paymentsPerYear) {
  requireTaggedRate(annualRate, 'annualRate');
  return perPeriod(annualRate, paymentsPerYear);
}

/**
 * The daily rate for the accrual model.
 *
 * For a NOMINAL quote this is deliberately the quoted number over 365, not the
 * 365th root of the effective annual rate. That is the SA convention, and it
 * is precisely why daily accrual costs more than the monthly model it is
 * quoted alongside: 0.1175/365 compounded 365 times is 12.4661%, while
 * 0.1175/12 compounded 12 times is 12.4039%. Taking the root instead would
 * make the gap vanish and would be modelling a bank that does not exist.
 *
 * For an EFFECTIVE annual quote there is no "j" to divide, so the root is the
 * only meaning available — and then the two bases agree exactly, which is the
 * honest answer rather than a manufactured discrepancy.
 */
function dailyRateFor(annualRate) {
  if (annualRate.basis === BASIS_NOMINAL) return annualRate.value / DAYS_PER_YEAR;
  return Math.expm1(Math.log1p(toEffectiveAnnual(annualRate)) / DAYS_PER_YEAR);
}

/**
 * The two effective annual rates the same quote implies, side by side.
 *
 * Show this next to any schedule. It is the whole explanation for "why is your
 * number a few rand off my statement", and it costs one row of a table.
 */
export function rateBasisComparison(annualRate, paymentsPerYear) {
  requireTaggedRate(annualRate, 'annualRate');
  const i = perPeriod(annualRate, paymentsPerYear);
  const d = dailyRateFor(annualRate);
  const quoted = toEffectiveAnnual(annualRate);
  const daily = Math.expm1(DAYS_PER_YEAR * Math.log1p(d));
  return {
    periodicRate: i,
    dailyRate: d,
    effectiveAnnualQuoted: quoted,
    effectiveAnnualDailyAccrual: daily,
    gapBasisPoints: (daily - quoted) * 10000,
    note:
      'The instalment is computed on the quoted basis; the balance accrues on the daily basis. ' +
      'A level schedule is an approximation of the second, not a reproduction of it.',
  };
}

function basisBlock(annualRate, paymentsPerYear, dayCountBasis, timing, extra = {}) {
  const cmp = rateBasisComparison(annualRate, paymentsPerYear);
  return {
    dayCountBasis,
    timing,
    paymentsPerYear,
    quotedRateBasis: annualRate.basis,
    ...cmp,
    isApproximationOfDailyAccrual: dayCountBasis === DAY_COUNT.LEVEL_PERIODIC,
    ...extra,
  };
}

function rateWarnings(annualRate) {
  const w = [];
  const pct = annualRate.value * 100;
  if (annualRate.value > 0 && pct < 0.5) {
    w.push(
      `${pct}% a year is under half a percent — if you meant 11.75%, enter 0.1175 as a decimal ` +
      'rate, not 0.001175.'
    );
  }
  if (pct > 60) {
    w.push(`${pct}% a year is above any SA credit-agreement cap we are aware of — check the figure.`);
  }
  return w;
}

// ---------------------------------------------------------------------------
// instalment
// ---------------------------------------------------------------------------

function roundInstalmentCents(exactRands, mode) {
  if (mode === ROUNDING.EXACT) return null;
  if (mode === ROUNDING.CEIL) return ceilCents(exactRands * 100);
  if (mode === ROUNDING.HALF_UP) return toCents(exactRands);
  throw new LoanRefusal(
    `rounding must be one of '${ROUNDING.HALF_UP}', '${ROUNDING.CEIL}' or '${ROUNDING.EXACT}'.`,
    { got: mode }
  );
}

/**
 * The period at which the capital portion first exceeds the interest portion.
 *
 * The number that shocks people, and worth deriving rather than looping.
 * For a plain arrear loan the capital portion in period t is PMT*v^(n-t+1) and
 * the interest portion is PMT*(1 - v^(n-t+1)), so capital wins exactly when
 * v^(n-t+1) > 1/2, i.e. when n-t+1 < ln2/ln(1+i), i.e.
 *
 *     t  =  floor(n + 1 - ln2/ln(1+i)) + 1
 *
 * The spec's draft gave ceil(n - ln2/ln(1+i)), which is one period early: at
 * 11.75%/12 over 240 it says 169, where period 169 still runs R5,463.99 of
 * interest against R5,373.08 of capital. The crossover is 170. An off-by-one
 * here is invisible — both answers look plausible on a chart — which is why it
 * is derived, stated, and pinned by a golden that walks the actual split.
 *
 * SHORT TERMS ARE THE COMMON CASE, and the closed form goes NEGATIVE there.
 * ln2/ln(1+i) is 71.14 periods at 11.75%/12, so every term at or below 70 puts
 * n + 1 - ln2/ln(1+i) below zero and the expression returns 0, -3, -10... For
 * those loans the true answer is period 1 — v^n is already above a half at
 * t = 1, so capital wins from the very first payment — which is exactly what a
 * term-by-term walk of a 12, 36, 48 or 60-month vehicle or personal loan shows.
 * Returning null there would read as "capital never overtakes interest", the
 * opposite of the truth, so the formula is CLAMPED at 1 rather than discarded.
 *
 * The upper guard stays: only a periodic rate at or above 100% can keep
 * interest ahead of capital in the final payment, and there null is honest.
 *
 * With a balloon the shape is no longer a pure annuity, so scan. n <= 1200.
 */
function crossoverPeriodOf(i, n, pmt, balloon, timing) {
  if (timing === ADVANCE) return 1;          // the first payment is 100% capital
  if (i <= 0) return 1;                      // no interest at all
  if (balloon === 0) {
    const t = Math.floor(n + 1 - Math.LN2 / Math.log1p(i)) + 1;
    return t > n ? null : Math.max(1, t);
  }
  for (let t = 1; t <= n; t++) {
    const opening = pmt * annuityPvFactor(i, n - t + 1, ARREAR)
      + balloon * discountFactor(i, n - t + 1);
    const interest = opening * i;
    if (pmt - interest > interest) return t;
  }
  return null; // a large balloon can keep interest ahead of capital for the whole term
}

/**
 * The instalment, and what the loan costs in total.
 *
 * `balloon` is the residual due with the final payment (vehicle finance). It
 * is priced as a lump at time n: PMT amortises only (P - balloon*v^n), which
 * is why the balloon quietly accrues interest for the entire term.
 */
export function instalment({
  principal,
  annualRate,
  paymentsPerYear,
  n,
  timing,
  dayCountBasis,
  balloon = 0,
  rounding = ROUNDING.HALF_UP,
}) {
  requireFinite(principal, 'principal');
  requireTaggedRate(annualRate, 'annualRate');
  requireTiming(timing);
  requireDayCountBasis(dayCountBasis);
  requireIntegerPeriods(n, 'n');
  requireFinite(balloon, 'balloon');
  if (principal <= 0) {
    throw new LoanRefusal('principal must be positive — there is nothing to amortise.', { principal });
  }
  if (balloon < 0) throw new LoanRefusal('balloon cannot be negative.', { balloon });
  if (balloon >= principal) {
    throw new LoanRefusal(
      'a balloon at or above the principal means the instalments repay nothing (or less than ' +
      'nothing) — this is not an amortising loan, and pricing it as one would hide that.',
      { principal, balloon }
    );
  }

  const i = perPeriod(annualRate, paymentsPerYear);
  requireRate(i, 'periodic rate');

  const amortising = principal - balloon * discountFactor(i, n);
  const exact = pmtFromPv(amortising, i, n, timing);
  const cents = roundInstalmentCents(exact, rounding);
  const payable = cents === null ? exact : fromCents(cents);

  // Totals on the EXACT instalment. Reporting PMT_rounded x n is a different
  // number (R2,600,896.80 against R2,600,896.95 on the reference loan) and the
  // schedule's own total is a third, because the final payment absorbs the
  // residue. Three defensible figures; label which one you are showing.
  const totalPaidExact = exact * n + balloon;
  const totalInterestExact = totalPaidExact - principal;

  // `firstPayment` is a SPLIT of the first payment, so its two halves must add
  // up to that payment. Under an annuity-due the payment falls at time 0,
  // before a day of interest has accrued, so it is 100% capital and the
  // interest half is zero — not (principal - exact) * i, which is the interest
  // charged over period ONE on the post-payment balance and belongs to the
  // SECOND payment. Reporting it here made the two halves sum to nearly twice
  // the instalment. It is still worth showing, so it gets its own key.
  const firstInterest = timing === ARREAR ? principal * i : 0;
  const firstCapital = timing === ARREAR ? exact - principal * i : exact;
  const interestAccruedInFirstPeriod = timing === ARREAR ? principal * i : (principal - exact) * i;

  return {
    instalment: payable,
    instalmentExact: exact,
    instalmentCents: cents,
    rounding,
    periodicRate: i,
    principal,
    balloon,
    n,
    totalPaidExact,
    totalInterestExact,
    interestMultipleOfPrincipal: totalInterestExact / principal,
    firstPayment: { interest: firstInterest, capital: firstCapital },
    interestAccruedInFirstPeriod,
    crossoverPeriod: crossoverPeriodOf(i, n, exact, balloon, timing),
    basis: basisBlock(annualRate, paymentsPerYear, dayCountBasis, timing),
    warnings: rateWarnings(annualRate),
  };
}

// ---------------------------------------------------------------------------
// the closed-form term — and the guard that stops it returning NaN
// ---------------------------------------------------------------------------

/**
 * How many periods a payment of `payment` takes to clear `balance`.
 *
 *     n = -ln(1 - B*i/A) / ln(1+i)
 *
 * written with log1p at both ends, because for a small periodic rate the naive
 * form loses most of its significant digits to cancellation.
 *
 * THE GUARD IS THE POINT. When A <= B*i the logarithm's argument is zero or
 * negative and the expression yields NaN or Infinity — and that is not an
 * exotic edge, it is the first case a borrower in trouble reaches. So it
 * refuses, in words, carrying the minimum payment that would hold the balance
 * flat.
 *
 * The returned `exact` is deliberately NOT an integer, and `periods` is its
 * ceiling. Reporting total paid as A x exact is the single most common bug in
 * online loan calculators: the reference loan runs 147.6496 months, which
 * means 148 payments with a smaller last one, never 147.6496 payments.
 */
export function termFromPayment({ balance, periodicRate: i, payment }) {
  requireFinite(balance, 'balance');
  requireRate(i, 'periodicRate');
  requireFinite(payment, 'payment');
  if (balance <= 0) return { exact: 0, periods: 0, settlesImmediately: true };
  if (payment <= 0) {
    throw new LoanRefusal('a payment of zero or less never repays anything.', { payment });
  }

  const interestOnly = balance * i;
  if (i > 0 && payment <= interestOnly) {
    throw new LoanRefusal(
      `a payment of ${payment.toFixed(2)} does not cover the ${interestOnly.toFixed(2)} of ` +
      'interest this period, so the balance grows instead of shrinking and the loan never ends. ' +
      `The minimum payment that merely holds the balance flat is ${interestOnly.toFixed(2)}.`,
      { minimumViablePayment: interestOnly, payment, balance, periodicRate: i, negativeAmortisation: true }
    );
  }

  const exact = i === 0
    ? balance / payment
    : -Math.log1p(-(balance * i) / payment) / Math.log1p(i);

  return {
    exact,
    periods: Math.max(1, Math.ceil(exact - 1e-12)),
    settlesImmediately: exact <= 1,
    minimumViablePayment: interestOnly,
  };
}

/** Balance after t payments, rolled forward from an opening balance (retrospective). */
function balanceForward(balance, i, payment, t, timing = ARREAR) {
  if (t <= 0) return balance;
  const grown = balance * accumulationFactor(i, t);
  const paid = payment * annuityFvFactor(i, timing === ADVANCE ? t + 1 : t, ARREAR);
  return grown - paid;
}

/**
 * The balance standing at the instant the (paymentsMade + 1)-th payment falls
 * due — the anchor a change of instalment starts from.
 *
 * The two timings anchor at different instants and that is the whole point:
 * under ARREAR the m-th payment lands at time m, so after m payments the clock
 * reads m and the next payment is a period away; under ADVANCE the m-th
 * payment lands at time m-1, so after m payments the clock reads m-1 and the
 * next payment is due immediately. Rolling an annuity-due forward with the
 * arrear factor is the off-by-one-period error this file exists to avoid.
 */
function balanceDueAtPayment(balance, i, payment, paymentsMade, timing) {
  if (paymentsMade <= 0) return balance;
  if (timing === ADVANCE) {
    return balance * accumulationFactor(i, paymentsMade)
      - payment * annuityFvFactor(i, paymentsMade, ADVANCE);
  }
  return balanceForward(balance, i, payment, paymentsMade, ARREAR);
}

/**
 * The reduced final payment, and the totals that go with it.
 *
 * ARREAR: k-1 full payments, then whatever is left plus one more period of
 * interest.
 *
 * ADVANCE: the payment falls at the START of its period, so the balance is
 * settled by payment * ä(k), not payment * a(k). Dividing the balance by (1+i)
 * turns that into the arrear question the closed form already answers — and it
 * carries the viability guard across correctly too, since payment > B*i/(1+i)
 * is exactly the annuity-due condition for a payment to bite. The last payment
 * is the balance standing at that instant with NO further period of interest
 * added, because under an annuity-due there is no period left for it to accrue
 * over.
 */
function tailOf(balance, i, payment, timing = ARREAR) {
  if (balance <= 0) {
    return { exactTerm: 0, periods: 0, balanceBeforeFinal: 0, finalPayment: 0, totalPaid: 0 };
  }
  if (timing === ADVANCE) {
    const t = termFromPayment({ balance: balance / (1 + i), periodicRate: i, payment });
    const k = t.periods;
    const beforeLast = balanceDueAtPayment(balance, i, payment, k - 1, ADVANCE);
    const finalPayment = Math.max(0, beforeLast);
    return {
      exactTerm: t.exact,
      periods: k,
      balanceBeforeFinal: beforeLast,
      finalPayment,
      totalPaid: payment * (k - 1) + finalPayment,
    };
  }
  const t = termFromPayment({ balance, periodicRate: i, payment });
  const k = t.periods;
  const beforeLast = balanceForward(balance, i, payment, k - 1, ARREAR);
  const finalPayment = Math.max(0, beforeLast * (1 + i));
  return {
    exactTerm: t.exact,
    periods: k,
    balanceBeforeFinal: beforeLast,
    finalPayment,
    totalPaid: payment * (k - 1) + finalPayment,
  };
}

// ---------------------------------------------------------------------------
// the schedule — integer cents, exact reconciliation
// ---------------------------------------------------------------------------

function daysForPeriod(daysInPeriod, t, n) {
  if (typeof daysInPeriod === 'number') return daysInPeriod;
  if (Array.isArray(daysInPeriod)) {
    if (daysInPeriod.length < n) {
      throw new LoanRefusal(
        `daysInPeriod has ${daysInPeriod.length} entries for a ${n}-period schedule.`,
        { supplied: daysInPeriod.length, n }
      );
    }
    return daysInPeriod[t - 1];
  }
  throw new LoanRefusal(
    `dayCountBasis '${DAY_COUNT.ACTUAL_365_DAILY}' needs the length of each period, and this ` +
    'module is pure — it cannot read a calendar. Supply daysInPeriod as a number (every period ' +
    'the same) or an array of period lengths. Guessing 30.4 days a month would reintroduce ' +
    'exactly the level-model error you selected daily accrual to avoid.',
    { daysInPeriod }
  );
}

/**
 * The final row's note, naming every component that is actually in it.
 *
 * Written as a list rather than a single cause because the final payment
 * routinely carries two or three at once, and a note that names only the
 * smallest of them (or the wrong one) is worse than no note: it tells the
 * borrower a contractual balloon is a rounding artefact.
 */
function finalRowNote({ balloonDue, basisShortfall, planDeparture, residual, departures, daily }) {
  const parts = [];
  if (balloonDue !== 0) {
    parts.push(`the contractual balloon of ${fromCents(balloonDue).toFixed(2)}`);
  }
  if (basisShortfall !== 0) {
    parts.push(
      `${fromCents(Math.abs(basisShortfall)).toFixed(2)} ` +
      `${basisShortfall > 0 ? 'left over by' : 'given back by'} the daily-accrual basis, which ` +
      'the quoted instalment is not built on'
    );
  }
  if (planDeparture !== 0) {
    parts.push(
      `${fromCents(Math.abs(planDeparture)).toFixed(2)} ` +
      `${planDeparture > 0 ? 'left over by' : 'given back by'} ${joinList(departures)}` +
      (daily ? ' and the daily-accrual basis together' : '')
    );
  }
  if (residual !== 0) {
    parts.push(
      `a residue of ${fromCents(Math.abs(residual)).toFixed(2)} ` +
      `${residual > 0 ? 'left by' : 'given back by'} rounding the instalment to cents`
    );
  }
  if (parts.length === 0) return 'final payment';
  const last = parts.pop();
  const listed = parts.length === 0
    ? `final payment, absorbing ${last}`
    : `final payment, absorbing ${parts.join(', ')} and ${last}`;
  if (planDeparture === 0) return listed;
  return `${listed}. ${daily ? 'Those two land on the same payment and cannot be separated, and the' : 'The'} ` +
    'cent-rounding residue is inside that figure too, so none of it is called rounding';
}

function hasDeparted(d) {
  return d.override || d.escalated || d.interestOnlyRows > 0 || d.extraPerPeriod || d.lumpPeriods.length > 0;
}

function joinList(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The departures that actually happened, in words a borrower can check against their own plan. */
function departureList(d, baseInstalmentCents, pricedInstalmentCents, annualEscalationRate) {
  const out = [];
  if (d.override) {
    out.push(
      `an instalment of ${fromCents(baseInstalmentCents).toFixed(2)} where ` +
      `${fromCents(pricedInstalmentCents).toFixed(2)} was priced`
    );
  }
  if (d.escalated) {
    out.push(`the instalment escalating at ${+(annualEscalationRate * 100).toFixed(4)}% a year`);
  }
  if (d.interestOnlyRows > 0) {
    out.push(
      `the ${d.interestOnlyRows}-period interest-only phase, which the instalment was priced without`
    );
  }
  if (d.extraPerPeriod) out.push('the extra paid every period');
  const lumps = d.lumpPeriods;
  if (lumps.length === 1) out.push(`the lump sum at period ${lumps[0]}`);
  else if (lumps.length > 1 && lumps.length <= 3) out.push(`the lump sums at periods ${joinList(lumps.map(String))}`);
  else if (lumps.length > 3) out.push(`the lump sums at ${lumps.length} different periods`);
  return out;
}

/**
 * The full schedule, in integer cents, reconciling exactly.
 *
 * Conventions, stated because every one of them changes the answer:
 *  - Interest is charged on the OPENING balance of the period. B_t is the
 *    balance AFTER the t-th payment. Getting this index wrong shifts the whole
 *    schedule by a period and still looks right.
 *  - An extra payment lands at the END of its period, alongside the
 *    instalment, so it reduces the NEXT period's interest, never this one's.
 *  - `principal` on each row is paymentTotal - interest, so it INCLUDES the
 *    extra. That is what makes sum(principal) === opening balance exact.
 *  - Escalation applies every `paymentsPerYear` periods, re-rounded each time.
 *  - The loan settles the moment the payment on the table would clear it, and
 *    at period n regardless, with the final row absorbing the residue.
 *  - The final row's payment is DECOMPOSED, not lumped: `paymentCents` is the
 *    scheduled instalment, `extraCents` the voluntary extra, `balloonCents` the
 *    contractual balloon, `basisShortfallCents` the daily-versus-monthly gap,
 *    `planDepartureCents` the gap left because the payments made were not the
 *    priced level instalment (extras, lumps, an override, escalation, an
 *    interest-only phase), and `residualCents` what is genuinely left by
 *    rounding the instalment to cents — non-zero ONLY on a schedule that paid
 *    the priced instalment on the level basis. The six add to
 *    `paymentTotalCents` on every row, so a UI that sums the extra column is
 *    summing voluntary extras and nothing else.
 */

/** The payment columns are a decomposition, so they add back to the payment. */
function rowColumnsSum(r) {
  return r.paymentCents + r.extraCents + r.balloonCents + r.basisShortfallCents
    + r.planDepartureCents + r.residualCents === r.paymentTotalCents;
}
export function amortisationSchedule({
  principal,
  annualRate,
  paymentsPerYear,
  n,
  timing,
  dayCountBasis,
  daysInPeriod,
  balloon = 0,
  instalmentOverride,
  extraPerPeriod = 0,
  extraSchedule = [],
  annualEscalationRate = 0,
  interestOnlyPeriods = 0,
  rounding = ROUNDING.HALF_UP,
  maxPeriods = 1200,
}) {
  requireTiming(timing);
  requireDayCountBasis(dayCountBasis);
  requireIntegerPeriods(n, 'n');
  requireFinite(extraPerPeriod, 'extraPerPeriod');
  requireFinite(annualEscalationRate, 'annualEscalationRate');
  if (extraPerPeriod < 0) throw new LoanRefusal('extraPerPeriod cannot be negative.', { extraPerPeriod });
  if (n > maxPeriods) {
    throw new LoanRefusal(`n = ${n} exceeds maxPeriods = ${maxPeriods}.`, { n, maxPeriods });
  }
  if (timing === ADVANCE) {
    throw new LoanRefusal(
      'the cent-exact schedule is built for arrear instalments, which is how SA bank loans work. ' +
      'An advance schedule shifts every interest charge by a period and needs its own reconciliation ' +
      'rules; use instalment() for the annuity-due figure and treat the schedule as arrear-only ' +
      'rather than trusting a shifted one.',
      { timing }
    );
  }

  const quote = instalment({
    principal, annualRate, paymentsPerYear, n, timing, dayCountBasis, balloon, rounding,
  });
  const i = quote.periodicRate;
  const dailyRate = dailyRateFor(annualRate);

  const pricedInstalmentCents =
    quote.instalmentCents === null ? toCents(quote.instalmentExact) : quote.instalmentCents;
  const baseInstalmentCents = instalmentOverride === undefined
    ? pricedInstalmentCents
    : toCents(instalmentOverride);

  // Every way the payments actually made can depart from the priced level
  // instalment. Recorded as they HAPPEN rather than read off the arguments, so
  // an escalation on a loan that settles inside year one, or a lump scheduled
  // after the loan has ended, is correctly not a departure.
  const departed = {
    override: baseInstalmentCents !== pricedInstalmentCents,
    escalated: false,
    interestOnlyRows: 0,
    extraPerPeriod: false,
    lumpPeriods: [],
  };

  const openingCents = toCents(principal);
  const balloonCents = toCents(balloon);
  const extraPerPeriodCents = toCents(extraPerPeriod);
  const escalation = 1 + annualEscalationRate;

  const extraByPeriod = new Map();
  for (const e of extraSchedule) {
    requireFinite(e.amount, 'extraSchedule amount');
    requireIntegerPeriods(e.period, 'extraSchedule period');
    extraByPeriod.set(e.period, (extraByPeriod.get(e.period) ?? 0) + toCents(e.amount));
  }

  const rows = [];
  const warnings = [...quote.warnings];
  let balance = openingCents;
  let settled = false;

  for (let t = 1; t <= n && !settled; t++) {
    const opening = balance;

    // interest: the one float in the loop, collapsed to an integer at once.
    let interest;
    if (dayCountBasis === DAY_COUNT.ACTUAL_365_DAILY) {
      const days = daysForPeriod(daysInPeriod, t, n);
      requireFinite(days, 'daysInPeriod entry');
      interest = roundCents(opening * Math.expm1(days * Math.log1p(dailyRate)));
    } else {
      interest = roundCents(opening * i);
    }

    const cycles = Math.floor((t - 1) / paymentsPerYear);
    const scheduled = annualEscalationRate === 0
      ? baseInstalmentCents
      : roundCents(baseInstalmentCents * Math.pow(escalation, cycles));

    const inInterestOnlyPhase = t <= interestOnlyPeriods;
    let contractual = inInterestOnlyPhase ? interest : scheduled;
    const lumpThisRow = extraByPeriod.get(t) ?? 0;
    let extra = lumpThisRow;
    if (!inInterestOnlyPhase) extra += extraPerPeriodCents;
    if (inInterestOnlyPhase) departed.interestOnlyRows += 1;
    else if (scheduled !== baseInstalmentCents) departed.escalated = true;

    // The balloon needs no term of its own here: the instalment was priced to
    // amortise the loan down to exactly the balloon by period n, so at period n
    // the opening balance IS the balloon and clearing it clears the loan. Adding
    // the balloon on top would charge it twice and drive the closing balance
    // negative — a row that reconciles to nothing.
    const payoff = opening + interest;
    let paymentTotal = contractual + extra;
    let final = false;
    let residual = 0;
    let balloonDue = 0;
    let basisShortfall = 0;
    let planDeparture = 0;

    if (paymentTotal >= payoff || t === n) {
      // Settle. The final payment is whatever clears the loan — and the gap
      // between that and the scheduled payment is NOT one thing. Four
      // different amounts hide in it and they differ by five orders of
      // magnitude on the same loan:
      //
      //   - the BALLOON, which the borrower always contractually owed at n;
      //   - the DAY-COUNT gap, because the instalment is quoted on the monthly
      //     basis while the balance accrued daily (R34,615.36 on the reference
      //     loan, which the schedule's own warning already describes);
      //   - the PLAN DEPARTURE, when the payments made were not the priced
      //     level instalment — extras and lumps settle the loan early and leave
      //     most of the last instalment unneeded (R2,483.52 of it at R2,000 a
      //     month extra), an undersized override or an interest-only phase
      //     leaves capital standing at n (R230,788.51 after a 24-month phase);
      //   - the cent-rounding residue, R0.59 on the plain reference loan.
      //
      // Calling any of the first three "rounding the instalment to cents" — as
      // this row's note once did — tells the borrower a balloon, a basis gap
      // or their own extra payments are a rounding artefact. Each is booked to
      // its own integer-cent column, and the columns still sum to the payment
      // exactly.
      final = true;
      settled = true;
      balloonDue = t === n ? balloonCents : 0;
      // Clamp an over-large extra rather than letting the row claim the
      // borrower paid more than cleared the loan.
      extra = Math.min(extra, Math.max(0, payoff - contractual - balloonDue));
      const remainder = payoff - contractual - extra - balloonDue;
      if (hasDeparted(departed)) {
        // Once the plan departs, the cent residue (and, under daily accrual,
        // the basis gap) ride on a balance the priced instalment was never
        // aimed at, and cannot be separated from the departure. The whole
        // remainder goes to the departure — the one cause that is certainly
        // present — and the note says the smaller ones are inside it. Booking
        // it to `residualCents` is what called R2,483.52 of extra payments
        // "rounding".
        planDeparture = remainder;
      } else if (dayCountBasis === DAY_COUNT.ACTUAL_365_DAILY) {
        // Under daily accrual the two are not separately identifiable — the
        // basis gap and the cent residue land on the same payment — so the
        // remainder is booked where it overwhelmingly comes from and the
        // breakdown says so rather than implying a split it cannot prove.
        basisShortfall = remainder;
      } else {
        // The priced instalment, on the basis it was priced on, with nothing
        // added: the only thing left to differ is the cent rounding.
        residual = remainder;
      }
      paymentTotal = payoff;
    } else if (paymentTotal <= interest && !inInterestOnlyPhase) {
      throw new LoanRefusal(
        `at period ${t} the payment of ${fromCents(paymentTotal).toFixed(2)} does not cover the ` +
        `${fromCents(interest).toFixed(2)} of interest, so the balance grows. This payment never ` +
        `repays the loan. The minimum that holds it flat is ${fromCents(interest).toFixed(2)}.`,
        {
          minimumViablePayment: fromCents(interest),
          period: t,
          openingBalance: fromCents(opening),
          negativeAmortisation: true,
        }
      );
    }

    // Extras count as a departure only on rows they ran on in full. The final
    // row's own extra is clamped to what clears the loan, so it cannot be the
    // cause of that row's remainder.
    if (!final) {
      if (lumpThisRow !== 0) departed.lumpPeriods.push(t);
      if (!inInterestOnlyPhase && extraPerPeriodCents > 0) departed.extraPerPeriod = true;
    }

    const principalApplied = paymentTotal - interest;
    balance = opening - principalApplied;

    rows.push({
      period: t,
      openingCents: opening,
      interestCents: interest,
      paymentCents: contractual,
      extraCents: extra,
      balloonCents: balloonDue,
      basisShortfallCents: basisShortfall,
      planDepartureCents: planDeparture,
      paymentTotalCents: paymentTotal,
      principalCents: principalApplied,
      closingCents: balance,
      final,
      residualCents: residual,
      opening: fromCents(opening),
      interest: fromCents(interest),
      payment: fromCents(contractual),
      extra: fromCents(extra),
      balloon: fromCents(balloonDue),
      basisShortfall: fromCents(basisShortfall),
      planDeparture: fromCents(planDeparture),
      paymentTotal: fromCents(paymentTotal),
      principal: fromCents(principalApplied),
      closing: fromCents(balance),
      note: final
        ? finalRowNote({
          balloonDue, basisShortfall, planDeparture, residual,
          departures: departureList(departed, baseInstalmentCents, pricedInstalmentCents, annualEscalationRate),
          daily: dayCountBasis === DAY_COUNT.ACTUAL_365_DAILY,
        })
        : (inInterestOnlyPhase ? 'interest only — no capital repaid' : ''),
    });
  }

  if (!settled) {
    throw new LoanRefusal(
      `the balance was still ${fromCents(balance).toFixed(2)} after ${n} periods.`,
      { remainingBalance: fromCents(balance), n }
    );
  }

  const interestSum = sumCents(rows.map((r) => r.interestCents));
  const principalSum = sumCents(rows.map((r) => r.principalCents));
  const paymentSum = sumCents(rows.map((r) => r.paymentTotalCents));
  const last = rows[rows.length - 1];

  // Read off the final row's own columns. This used to difference EVERY payment
  // against a level instalment, which on an escalating or extra-paying plan
  // summed the whole plan (R444,943.10 at 5% escalation, against a final-row
  // gap of R10,573.06) and then blamed daily accrual for it on a loan priced on
  // the level basis.
  if (Math.abs(last.basisShortfallCents) > last.paymentCents) {
    warnings.push(
      `the final payment differs from a level instalment by ${fromCents(Math.abs(last.basisShortfallCents)).toFixed(2)}. ` +
      'On the daily-accrual basis that is expected — the instalment is quoted on the monthly basis ' +
      'and the balance costs more than that basis says — and a real lender would re-quote the ' +
      'instalment along the way rather than let it land on the last payment.'
    );
  }
  // Only the positive side warrants a warning: capital still owing at n lands
  // on the borrower in one sum. A negative departure is a smaller last payment.
  if (last.planDepartureCents > last.paymentCents) {
    const departures = departureList(departed, baseInstalmentCents, pricedInstalmentCents, annualEscalationRate);
    warnings.push(
      `the payments made leave ${fromCents(last.planDepartureCents).toFixed(2)} to fall due with the ` +
      `final payment at period ${last.period}, because of ${joinList(departures)}` +
      `${dayCountBasis === DAY_COUNT.ACTUAL_365_DAILY ? ' and the daily-accrual basis' : ''}. ` +
      'A real lender would re-quote the instalment rather than let that land in one sum.'
    );
  }
  if (dayCountBasis === DAY_COUNT.ACTUAL_365_DAILY) {
    const supplied = rows.reduce((s, r) => s + daysForPeriod(daysInPeriod, r.period, n), 0);
    const expected = (DAYS_PER_YEAR * rows.length) / paymentsPerYear;
    if (Math.abs(supplied - expected) > 2) {
      warnings.push(
        `the supplied period lengths total ${supplied} days where ${rows.length} periods at ` +
        `${paymentsPerYear} a year span about ${expected.toFixed(0)}. Check them — a day-count ` +
        'error moves the interest line directly.'
      );
    }
  }

  const annualSummary = [];
  for (const r of rows) {
    const year = Math.ceil(r.period / paymentsPerYear);
    let bucket = annualSummary[year - 1];
    if (!bucket) {
      bucket = { year, interestCents: 0, principalCents: 0, paymentCents: 0, closingCents: 0 };
      annualSummary[year - 1] = bucket;
    }
    bucket.interestCents += r.interestCents;
    bucket.principalCents += r.principalCents;
    bucket.paymentCents += r.paymentTotalCents;
    bucket.closingCents = r.closingCents;
  }
  for (const b of annualSummary) {
    b.interest = fromCents(b.interestCents);
    b.principal = fromCents(b.principalCents);
    b.payment = fromCents(b.paymentCents);
    b.closing = fromCents(b.closingCents);
  }

  return {
    rows,
    annualSummary,
    finalPeriod: last.period,
    finalPayment: last.paymentTotal,
    finalPaymentCents: last.paymentTotalCents,
    residualCents: last.residualCents,
    // What the final payment is actually made of. `residualCents` alone used to
    // carry all three of these and was labelled as the last one.
    finalRowBreakdown: {
      contractualInstalmentCents: last.paymentCents,
      voluntaryExtraCents: last.extraCents,
      balloonCents: last.balloonCents,
      basisShortfallCents: last.basisShortfallCents,
      planDepartureCents: last.planDepartureCents,
      roundingResidueCents: last.residualCents,
      planDepartures: departureList(departed, baseInstalmentCents, pricedInstalmentCents, annualEscalationRate),
      sumsToPayment: rowColumnsSum(last),
      // Each branch states only what is true of THIS schedule. The level-basis
      // sentence below used to be unconditional, and on any plan with extras,
      // an override, escalation or an interest-only phase it asserted that the
      // thousands of rand it had booked were rounding.
      note: hasDeparted(departed)
        ? `the payments made departed from the priced level instalment — ${joinList(
          departureList(departed, baseInstalmentCents, pricedInstalmentCents, annualEscalationRate)
        )} — so the final payment settles a different balance from the one the instalment was ` +
          'priced to clear. That gap is booked to planDepartureCents. ' +
          `${dayCountBasis === DAY_COUNT.ACTUAL_365_DAILY
            ? 'The cent-rounding residue and the daily-accrual basis gap land'
            : 'The cent-rounding residue lands'} ` +
          'on the same payment and cannot be separated from it, so nothing is booked to ' +
          'rounding rather than a guess at how much of it is.'
        : dayCountBasis === DAY_COUNT.ACTUAL_365_DAILY
          ? 'under daily accrual the basis gap and the cent-rounding residue land on the same ' +
            'payment and are not separately identifiable, so the whole remainder is booked to the ' +
            'basis gap — which is the larger of the two by orders of magnitude, not by assumption.'
          : 'the payments made were the priced level instalment on the basis it was priced on, so ' +
            'the only source of a residue is rounding the instalment to cents, and the remainder ' +
            'is booked there.',
    },
    totals: {
      interestCents: interestSum,
      principalCents: principalSum,
      paymentCents: paymentSum,
      interest: fromCents(interestSum),
      principal: fromCents(principalSum),
      paid: fromCents(paymentSum),
    },
    // House rule 4, stated as data so a caller can assert it too.
    reconciliation: {
      openingBalanceCents: openingCents,
      principalSumCents: principalSum,
      closingBalanceCents: last.closingCents,
      paymentSumCents: paymentSum,
      interestPlusPrincipalCents: interestSum + principalSum,
      balloonCents,
      // The payment columns are a decomposition, so they must add back to the
      // payment on every row — otherwise a UI summing a column is summing
      // something that is not there.
      columnsSumToPayment: rows.every(rowColumnsSum),
      exact:
        principalSum === openingCents
        && last.closingCents === 0
        && paymentSum === interestSum + principalSum
        && rows.every(rowColumnsSum),
    },
    instalmentCents: baseInstalmentCents,
    quote,
    basis: quote.basis,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// remaining balance, closed form
// ---------------------------------------------------------------------------

/**
 * What is still owed after t payments, without materialising t rows.
 *
 * PROSPECTIVE (the present value of what is left) is canonical.
 * RETROSPECTIVE (roll the opening balance forward, subtract the payments made)
 * is computed as a self-check and the discrepancy is REPORTED, not hidden.
 * The two are algebraically identical and numerically diverge once the
 * instalment is rounded to cents — by a rand or two over 240 periods. A
 * calculator that shows whichever looks tidier is concealing the size of its
 * own rounding, and that number is the honest measure of it.
 */
export function remainingBalance({
  principal,
  annualRate,
  paymentsPerYear,
  n,
  t,
  timing,
  dayCountBasis,
  actualInstalment,
  balloon = 0,
  noticeDays = 0,
  earlySettlementPenaltyRate = 0,
}) {
  requireTiming(timing);
  requireDayCountBasis(dayCountBasis);
  requireIntegerPeriods(n, 'n');
  requireFinite(t, 't');
  requireFinite(noticeDays, 'noticeDays');
  requireFinite(earlySettlementPenaltyRate, 'earlySettlementPenaltyRate');
  if (!Number.isInteger(t) || t < 0) {
    throw new LoanRefusal('t must be a whole number of elapsed periods, zero or more.', { t });
  }
  // An annuity-due's payments fall at times 0..n-1, so the LAST one is at
  // n-1 and t = n is already past the end. Letting it through counted t+1 = n+1
  // payments and produced a negative retrospective balance — exactly the refund
  // this guard exists to refuse — plus a `discrepancy` of one whole instalment
  // in a field documented as the honest measure of our own rounding.
  const lastPaymentTime = timing === ADVANCE ? n - 1 : n;
  if (t > lastPaymentTime) {
    throw new LoanRefusal(
      `t = ${t} is past the end of a ${n}-period loan. There is no balance to report — a negative ` +
      'one would be a refund the lender does not owe.' +
      (timing === ADVANCE
        ? ` Under '${ADVANCE}' timing the payments fall at times 0 to ${n - 1}, so the last one is ` +
          `at ${n - 1} and the loan is already closed at ${n}.`
        : ''),
      { t, n, lastPaymentTime, timing }
    );
  }

  const quote = instalment({
    principal, annualRate, paymentsPerYear, n, timing, dayCountBasis, balloon,
    rounding: ROUNDING.EXACT,
  });
  const i = quote.periodicRate;
  const pmt = actualInstalment === undefined ? quote.instalmentExact : actualInstalment;
  requireFinite(pmt, 'actualInstalment');

  // For an annuity-due, payments fall at times 0..n-1 and B_t is taken just
  // after any payment at time t: t+1 payments have been made by then.
  //
  // With a balloon, B_t is the balance after the t-th INSTALMENT and before the
  // balloon is settled. So B_n = balloon under both formulas rather than zero
  // under one and the balloon under the other — the alternative convention makes
  // the self-check disagree with itself by exactly the balloon at the last point
  // anyone would look.
  const remaining = timing === ADVANCE ? n - 1 - t : n - t;
  const paymentsMade = timing === ADVANCE ? t + 1 : t;

  const prospective = pmt * annuityPvFactor(i, Math.max(0, remaining), ARREAR)
    + balloon * discountFactor(i, Math.max(0, n - t));
  const retrospective = principal * accumulationFactor(i, t)
    - pmt * annuityFvFactor(i, paymentsMade, ARREAR);

  const paidSoFar = pmt * paymentsMade;
  const capitalRepaid = principal - prospective;

  // Settlement accrues SIMPLE daily interest over the notice period at the
  // quoted rate over 365 — the NCA s126 shape. The penalty is separate and
  // applies to fixed-rate agreements only; it defaults to zero because we
  // cannot know the agreement, and a fabricated default here would be a
  // number nobody could source.
  const d = dailyRateFor(annualRate);
  const settlement = prospective * (1 + d * noticeDays) * (1 + earlySettlementPenaltyRate);

  const overpaying = actualInstalment !== undefined && pmt > quote.instalmentExact + 1e-9;

  return {
    balanceProspective: prospective,
    balanceRetrospective: retrospective,
    discrepancy: prospective - retrospective,
    interestPaidSoFar: paidSoFar - capitalRepaid,
    capitalRepaidSoFar: capitalRepaid,
    paidSoFar,
    fractionOfCapitalRepaid: capitalRepaid / principal,
    settlementAmount: settlement,
    noticeDays,
    earlySettlementPenaltyRate,
    contractualInstalment: quote.instalmentExact,
    periodicRate: i,
    basis: basisBlock(annualRate, paymentsPerYear, dayCountBasis, timing),
    warnings: [
      ...quote.warnings,
      ...(overpaying
        ? ['the actual instalment is above the contractual one, so the loan is already shorter than ' +
           'n - t periods; the prospective figure above uses the ORIGINAL n and overstates what is ' +
           'left. Run termFromPayment() on this balance for the real remaining term.']
        : []),
      ...(dayCountBasis === DAY_COUNT.LEVEL_PERIODIC
        ? ['this is the level-model balance, not the statement balance; the statement accrues daily.']
        : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// paying extra
// ---------------------------------------------------------------------------

/**
 * What an extra amount every period buys: an exact new term, and the interest
 * it avoids.
 *
 * The saving is much smaller when the extra starts late, so
 * `startExtraAtPeriod` is a first-class input rather than an assumed 1: the
 * balance is rolled forward at the contractual instalment first, and only then
 * does the closed form apply.
 */
export function extraPaymentEffect({
  balance,
  annualRate,
  paymentsPerYear,
  remainingN,
  contractualInstalment,
  extraPerPeriod,
  startExtraAtPeriod = 1,
  timing,
  dayCountBasis,
}) {
  requireTiming(timing);
  requireDayCountBasis(dayCountBasis);
  requireTaggedRate(annualRate, 'annualRate');
  requireFinite(balance, 'balance');
  requireFinite(contractualInstalment, 'contractualInstalment');
  requireFinite(extraPerPeriod, 'extraPerPeriod');
  requireIntegerPeriods(remainingN, 'remainingN');
  requireIntegerPeriods(startExtraAtPeriod, 'startExtraAtPeriod');
  if (extraPerPeriod < 0) throw new LoanRefusal('extraPerPeriod cannot be negative.', { extraPerPeriod });
  if (startExtraAtPeriod > remainingN) {
    throw new LoanRefusal(
      `starting the extra at period ${startExtraAtPeriod} of a ${remainingN}-period remaining term ` +
      'means it is never paid.',
      { startExtraAtPeriod, remainingN }
    );
  }

  const i = perPeriod(annualRate, paymentsPerYear);
  const s = startExtraAtPeriod;
  const bigger = contractualInstalment + extraPerPeriod;

  // `timing` is honoured here, not merely stamped on the answer. Under ADVANCE
  // the payments fall at times 0..remainingN-1, so `balance` is what is owing
  // on the day of the first payment and the extra changes the payment due THAT
  // day; under ARREAR the first payment is a period away. The balance the extra
  // starts from, the term it buys and the size of the final payment all shift
  // by a factor of (1+i) between the two, so running arrear arithmetic under an
  // 'advance' label described a different agreement from the one requested.
  const balanceAtStart = balanceDueAtPayment(balance, i, contractualInstalment, s - 1, timing);
  const tail = tailOf(balanceAtStart, i, bigger, timing);

  const totalPeriodsAfter = (s - 1) + tail.periods;
  const totalPaidBefore = contractualInstalment * remainingN;
  const totalPaidAfter = contractualInstalment * (s - 1) + tail.totalPaid;
  const interestBefore = totalPaidBefore - balance;
  const interestAfter = totalPaidAfter - balance;

  // Break-even, defined precisely because the loose phrasing has two readings.
  // Contributing `extra` per period into a loan at i builds an equity gap of
  // extra * s(t); of that, extra * t is the cash contributed and the rest —
  // extra * (s(t) - t) — is interest avoided. Break-even is the first period
  // where the avoided interest overtakes the cash: s(t) > 2t.
  let breakEvenPeriod = null;
  if (extraPerPeriod > 0 && i > 0) {
    for (let k = 1; k <= tail.periods; k++) {
      if (annuityFvFactor(i, k, ARREAR) > 2 * k) { breakEvenPeriod = (s - 1) + k; break; }
    }
  }

  const periodsSaved = remainingN - totalPeriodsAfter;
  return {
    newTermPeriodsExact: (s - 1) + tail.exactTerm,
    newTermPeriods: totalPeriodsAfter,
    finalPayment: tail.finalPayment,
    balanceBeforeFinalPayment: tail.balanceBeforeFinal,
    periodsSaved,
    yearsAndPeriodsSaved: {
      years: Math.floor(periodsSaved / paymentsPerYear),
      periods: periodsSaved % paymentsPerYear,
    },
    totalInterestBefore: interestBefore,
    totalInterestAfter: interestAfter,
    interestSaved: interestBefore - interestAfter,
    totalExtraPaid: extraPerPeriod * (tail.periods - 1) + Math.max(0, tail.finalPayment - contractualInstalment),
    interestSavedPerRandOfExtra:
      (interestBefore - interestAfter) / Math.max(1e-12, extraPerPeriod * (tail.periods - 1)),
    breakEvenPeriod,
    periodicRate: i,
    basis: basisBlock(annualRate, paymentsPerYear, dayCountBasis, timing),
    warnings: [
      'a scenario on a fixed rate. Almost every SA home loan is prime-linked, so the instalment ' +
      'in year eight is not knowable today.',
      'if the loan has an access facility the extra is redrawable, and the saving above assumes ' +
      'it is never redrawn. That is an assumption about you, not about the loan.',
    ],
  };
}

/**
 * What a lump sum buys, and the choice that decides how much.
 *
 * `afterLumpBehaviour` has no default on purpose. Keeping the instalment and
 * shortening the term saves roughly twice what keeping the term and cutting
 * the instalment does, and many SA lenders do the second one unless
 * instructed otherwise — so the branch is the answer, and a hidden default
 * would be answering the user's question for them.
 */
export function lumpSumPrepayment({
  principal,
  annualRate,
  paymentsPerYear,
  n,
  paidAtPeriod,
  lumpSum,
  afterLumpBehaviour,
  timing,
  dayCountBasis,
  balloon = 0,
}) {
  requireTiming(timing);
  requireDayCountBasis(dayCountBasis);
  requireIntegerPeriods(n, 'n');
  requireFinite(lumpSum, 'lumpSum');
  if (!Number.isInteger(paidAtPeriod) || paidAtPeriod < 0 || paidAtPeriod >= n) {
    throw new LoanRefusal(
      `paidAtPeriod must be a whole number from 0 to ${n - 1}.`, { paidAtPeriod, n }
    );
  }
  if (afterLumpBehaviour !== 'shorten_term' && afterLumpBehaviour !== 'reduce_instalment') {
    throw new LoanRefusal(
      "afterLumpBehaviour must be 'shorten_term' or 'reduce_instalment'. The choice is the whole " +
      'point of this calculation — shortening the term saves roughly twice as much interest — and ' +
      'many SA lenders reduce the instalment unless told otherwise, so it cannot be assumed.',
      { got: afterLumpBehaviour }
    );
  }
  if (lumpSum <= 0) throw new LoanRefusal('the lump sum must be positive.', { lumpSum });

  const before = remainingBalance({
    principal, annualRate, paymentsPerYear, n, t: paidAtPeriod, timing, dayCountBasis, balloon,
  });
  const i = before.periodicRate;
  const pmt = before.contractualInstalment;
  const balanceBefore = before.balanceProspective;

  // How many instalments are actually left. An annuity-due's payments fall at
  // times 0..n-1, so after the one at time `paidAtPeriod` there are
  // n-1-paidAtPeriod to come, not n-paidAtPeriod. Counting one too many
  // overstated the baseline cash by a whole instalment, and with it the
  // interest saved, the periods saved and the reduced instalment.
  //
  // What does NOT differ between the timings is the shape of what is left: we
  // stand just after a payment and the next one is a full period away, so the
  // remaining stream is ARREAR from here under both conventions. That is why
  // the tail below is priced arrear on purpose rather than by omission.
  const remaining = timing === ADVANCE ? n - 1 - paidAtPeriod : n - paidAtPeriod;
  // The balloon is due at the end of the ORIGINAL term, which under an
  // annuity-due is one period after the last instalment.
  const balloonDueIn = n - paidAtPeriod;

  if (remaining < 1) {
    throw new LoanRefusal(
      `there are no instalments left to change: under '${timing}' timing the last of the ${n} ` +
      `payments falls at period ${timing === ADVANCE ? n - 1 : n}, and this lump lands at ` +
      `${paidAtPeriod}. Ask for a settlement figure instead.`,
      { paidAtPeriod, n, timing, remaining }
    );
  }

  if (lumpSum >= balanceBefore) {
    throw new LoanRefusal(
      `the lump sum of ${lumpSum.toFixed(2)} is at or above the ${balanceBefore.toFixed(2)} ` +
      'outstanding, so this settles the loan rather than reducing it. Ask for the settlement ' +
      'figure — which includes notice-period interest — and expect change back, not a negative ' +
      'balance.',
      {
        settlesLoan: true,
        balanceBefore,
        settlementAmount: before.settlementAmount,
        changeDue: lumpSum - before.settlementAmount,
      }
    );
  }

  const balanceAfter = balanceBefore - lumpSum;
  // The balloon is cash the borrower pays under the DO-NOTHING contract too, so
  // it belongs on the baseline side of the comparison. Leaving it out while the
  // post-lump branch amortised the balance (balloon included) to zero
  // differenced two different contracts, and reported a NEGATIVE saving on a
  // positive-rate prepayment — a sign that refutes itself.
  const baselineCash = pmt * remaining + balloon;

  const out = {
    balanceBefore,
    balanceAfter,
    lumpSum,
    paidAtPeriod,
    afterLumpBehaviour,
    contractualInstalment: pmt,
    periodicRate: i,
    // The lump earns exactly the loan's rate, with no spread, no fee and no
    // variance. Stated as an effective annual figure because that is the
    // number a fund would quote back at you.
    effectiveAnnualReturnOnLump: toEffectiveAnnual(annualRate),
    basis: basisBlock(annualRate, paymentsPerYear, dayCountBasis, timing),
    warnings: [
      'many SA lenders do NOT shorten the term automatically — they cut the instalment unless you ' +
      'instruct them in writing. Confirm which one your agreement does.',
      'a fixed-rate agreement may carry an early-settlement penalty; a variable-rate one under the ' +
      'NCA generally may not. Check the agreement rather than this page.',
    ],
  };

  if (afterLumpBehaviour === 'shorten_term') {
    // A BALLOON DOES NOT MOVE. It is the capital contractually standing at the
    // end of the original term, so a prepayment shrinks it rather than bringing
    // it forward, and the term cannot shorten at all until the lump — grown at
    // the loan rate — has eaten the whole balloon. Amortising the post-lump
    // balance to zero at the level instalment, as this branch used to, reported
    // a loan cleared while the balloon was still contractually due.
    //
    // The test is the SIGN of what still stands after the last level
    // instalment, not a count of instalments. `tail.periods >= remaining` once
    // decided it, and that also caught the band where the lump has eaten the
    // balloon but the level instalments still need every remaining period: the
    // standing balance there is NEGATIVE (the last instalment only needs to be
    // part of one), the clamp threw the overpayment away, and the saving came
    // out as exactly balloon - lump, so a bigger lump saved LESS — R7,426 of it
    // reappearing between a R79,000 lump and a R79,100 one. Only a positive
    // standing balance is a balloon; zero or less is a loan the level
    // instalments clear, which is the ordinary branch below.
    const standing = balloon > 0 ? balanceForward(balanceAfter, i, pmt, remaining, ARREAR) : 0;
    if (standing > 0) {
      const balloonAtTermEnd = standing * accumulationFactor(i, balloonDueIn - remaining);
      out.newRemainingPeriodsExact = remaining;
      out.newRemainingPeriods = remaining;
      out.periodsSaved = 0;
      out.balloonAtTermEnd = balloonAtTermEnd;
      out.balanceBeforeFinalPayment = balanceForward(balanceAfter, i, pmt, remaining - 1, ARREAR);
      // Under arrear the last instalment and the balloon fall on the same day;
      // under an annuity-due the balloon lands one period after it.
      out.finalPayment = timing === ADVANCE ? balloonAtTermEnd : pmt + balloonAtTermEnd;
      out.cashPaidAfter = pmt * remaining + balloonAtTermEnd;
      out.interestSaved = baselineCash - out.cashPaidAfter - lumpSum;
      out.note =
        'the term does not shorten: the balloon falls at the end of the original term whatever ' +
        'you prepay, so the lump shrinks the balloon instead. It still earns the loan rate for ' +
        'every period between now and then, which is exactly the interest saved above.';
    } else {
      const tail = tailOf(balanceAfter, i, pmt, ARREAR);
      out.newRemainingPeriodsExact = tail.exactTerm;
      out.newRemainingPeriods = tail.periods;
      out.periodsSaved = remaining - tail.periods;
      out.balloonAtTermEnd = 0;
      out.finalPayment = tail.finalPayment;
      out.balanceBeforeFinalPayment = tail.balanceBeforeFinal;
      out.cashPaidAfter = tail.totalPaid;
      out.interestSaved = baselineCash - tail.totalPaid - lumpSum;
      if (balloon > 0) {
        // Said because the balloon branch's note would now be false: there is
        // no balloon left to shrink, and periodsSaved can still be 0 here (the
        // last instalment shrinks before the term does).
        out.note =
          `the lump, grown at the loan rate, is more than the ${balloon.toFixed(2)} balloon, so no ` +
          'balloon falls due at all: the level instalment clears the whole balance after ' +
          `${tail.periods} more instalment${tail.periods === 1 ? '' : 's'}, the last of them ` +
          `${tail.finalPayment.toFixed(2)}.`;
      }
    }
  } else {
    // Only the AMORTISING part of the balance is re-priced over the remaining
    // term — the balloon is still due at term end and is not spread across the
    // instalments. Pricing the whole balance to zero would have the borrower
    // repaying the balloon twice.
    const newPmt = pmtFromPv(balanceAfter - balloon * discountFactor(i, balloonDueIn), i, remaining, ARREAR);
    out.newInstalment = newPmt;
    out.instalmentReduction = pmt - newPmt;
    out.newRemainingPeriods = remaining;
    out.balloonAtTermEnd = balloon;
    out.cashPaidAfter = newPmt * remaining + balloon;
    // Two figures, because mixing them up is how this branch gets flattered.
    // `cashSavedOnInstalments` is the sum of the smaller payments; `interestSaved`
    // takes the lump back out of it, which is what makes it comparable with the
    // shorten-term branch. Comparing a net-of-lump saving against a gross-of-lump
    // one is what turns "69% less benefit" into "40% less benefit".
    out.cashSavedOnInstalments = (pmt - newPmt) * remaining;
    out.interestSaved = (pmt - newPmt) * remaining - lumpSum;
    out.note =
      'keeping the term and cutting the instalment saves markedly less than keeping the instalment ' +
      'and shortening the term, because the lump then earns the loan rate for fewer periods.';
  }

  if (paidAtPeriod === 0) {
    out.warnings.push(
      'a lump at drawdown is arithmetically the same as borrowing less — and usually cheaper still, ' +
      'because a smaller advance also cuts the initiation fee.'
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// interest-only
// ---------------------------------------------------------------------------

/**
 * The instalment jump as a multiple — or null when there is no multiple.
 *
 * A stated interest-only payment of zero is legal input (with
 * capitaliseShortfall) and post/0 is Infinity, which then propagated straight
 * into the public surface and banded itself 'severe'. An increase from nothing
 * has no fraction: the absolute jump is the whole of the answer.
 */
function jumpFractionOf(post, payment) {
  if (payment === 0) return null;
  return post / payment - 1;
}

/**
 * An interest-only phase, and what it really costs.
 *
 * `afterIo` has no default. The two branches answer different questions and
 * only one of them permits a straight total-interest comparison:
 *  - 'amortise' keeps the contract term, so the capital is squeezed into
 *    fewer periods and the instalment jumps. Same term, so comparing total
 *    interest against the no-IO loan is fair.
 *  - 'extend' keeps the instalment and lets the term run longer. The terms
 *    then differ, and comparing total interest across different terms is the
 *    rigged comparison this whole file exists to avoid — compare at a common
 *    horizon instead, balance included.
 */
export function interestOnlyLoan({
  principal,
  annualRate,
  paymentsPerYear,
  n,
  ioPeriods,
  ioRate,
  ioPayment,
  afterIo,
  capitaliseShortfall = false,
  timing,
  dayCountBasis,
}) {
  requireTiming(timing);
  requireDayCountBasis(dayCountBasis);
  requireIntegerPeriods(n, 'n');
  requireIntegerPeriods(ioPeriods, 'ioPeriods');
  if (timing === ADVANCE) {
    throw new LoanRefusal(
      "an interest-only phase cannot be priced under 'advance' timing. An interest-only payment " +
      'IS the interest that has accrued over the period just ended, so it can only fall at the ' +
      'end of that period — there is nothing to pay at the start of the first one. This function ' +
      'used to accept the flag, price the no-interest-only baseline as an annuity-due and the ' +
      'post-phase instalment in arrear, and report the difference between two conventions as the ' +
      'cost of the interest-only phase: a R25,220 swing on the reference loan that no change in ' +
      'the agreement produced. Use arrear, which is how SA bank instalments work.',
      { timing }
    );
  }
  if (afterIo !== 'amortise' && afterIo !== 'extend') {
    throw new LoanRefusal(
      "afterIo must be 'amortise' (keep the contract term, instalment jumps) or 'extend' " +
      '(keep the instalment, term runs longer). They are different agreements.',
      { got: afterIo }
    );
  }
  if (ioPeriods > n) {
    throw new LoanRefusal(`ioPeriods (${ioPeriods}) cannot exceed the term (${n}).`, { ioPeriods, n });
  }

  const main = perPeriod(annualRate, paymentsPerYear);
  const io = ioRate === undefined ? main : perPeriod(requireTaggedRate(ioRate, 'ioRate'), paymentsPerYear);

  const contractualIoPayment = principal * io;
  const payment = ioPayment === undefined ? contractualIoPayment : ioPayment;
  requireFinite(payment, 'ioPayment');

  let balanceAfterIo = principal;
  if (payment < contractualIoPayment - 1e-9) {
    if (!capitaliseShortfall) {
      throw new LoanRefusal(
        `a payment of ${payment.toFixed(2)} is below the ${contractualIoPayment.toFixed(2)} of ` +
        'interest, so the shortfall capitalises and the balance grows above the original ' +
        'principal. If that is really the agreement, set capitaliseShortfall: true so the growth ' +
        'is a stated choice rather than a silent one.',
        { minimumViablePayment: contractualIoPayment, ioPayment: payment }
      );
    }
    balanceAfterIo = principal * accumulationFactor(io, ioPeriods)
      - payment * annuityFvFactor(io, ioPeriods, ARREAR);
  }

  const noIo = instalment({
    principal, annualRate, paymentsPerYear, n, timing, dayCountBasis, rounding: ROUNDING.EXACT,
  });

  const out = {
    ioPeriods,
    ioPeriodicRate: io,
    mainPeriodicRate: main,
    ioInstalment: payment,
    balanceAtEndOfIo: balanceAfterIo,
    instalmentWithoutIo: noIo.instalmentExact,
    totalInterestWithoutIo: noIo.totalInterestExact,
    isBulletLoan: ioPeriods === n,
    basis: basisBlock(annualRate, paymentsPerYear, dayCountBasis, timing),
    warnings: [],
  };

  if (ioPeriods === n) {
    out.postIoInstalment = null;
    out.totalInterestWithIo = payment * n + (balanceAfterIo - principal);
    out.balloonDueAtTerm = balanceAfterIo;
    out.warnings.push(
      `this is a bullet loan, not a loan with an interest-only phase: the whole ` +
      `${balanceAfterIo.toFixed(2)} of capital falls due in one payment at period ${n}.`
    );
    return out;
  }

  if (afterIo === 'amortise') {
    const remaining = n - ioPeriods;
    const post = pmtFromPv(balanceAfterIo, main, remaining, ARREAR);
    out.postIoInstalment = post;
    out.instalmentJump = post - payment;
    out.instalmentJumpFraction = jumpFractionOf(post, payment);
    out.totalTermPeriods = n;
    out.totalInterestWithIo = payment * ioPeriods + post * remaining - principal;
    out.extraCostOfIoPhase = out.totalInterestWithIo - noIo.totalInterestExact;
    out.comparisonIsLikeForLike = true;
    if (ioRate !== undefined && io !== main) {
      // Split the shock: part is the rate reset, part is capital starting.
      const atMainRateIo = principal * main;
      out.jumpFromRateReset = atMainRateIo - payment;
      out.jumpFromCapitalStarting = post - atMainRateIo;
      out.warnings.push(
        'the instalment jump has two causes — the teaser rate ending and capital repayment ' +
        'starting. They are reported separately above because only one of them is a choice.'
      );
    }
  } else {
    const tail = tailOf(balanceAfterIo, main, noIo.instalmentExact, ARREAR);
    out.postIoInstalment = noIo.instalmentExact;
    out.instalmentJump = noIo.instalmentExact - payment;
    out.instalmentJumpFraction = jumpFractionOf(noIo.instalmentExact, payment);
    out.newTermPeriodsExact = ioPeriods + tail.exactTerm;
    out.totalTermPeriods = ioPeriods + tail.periods;
    out.finalPayment = tail.finalPayment;
    out.totalInterestWithIo = payment * ioPeriods + tail.totalPaid - principal;
    out.extraCostOfIoPhase = out.totalInterestWithIo - noIo.totalInterestExact;
    out.comparisonIsLikeForLike = false;
    out.warnings.push(
      `this branch runs ${out.totalTermPeriods} periods against the original ${n}, so comparing ` +
      'total interest between them is not like-for-like. Compare cash paid PLUS the balance still ' +
      'owed at a common horizon.'
    );
  }

  out.paymentShock = {
    absolute: out.instalmentJump,
    fraction: out.instalmentJumpFraction,
    band: out.instalmentJumpFraction === null ? 'from zero'
      : out.instalmentJumpFraction >= 0.25 ? 'severe'
        : out.instalmentJumpFraction >= 0.10 ? 'material' : 'mild',
  };
  if (out.instalmentJumpFraction === null) {
    out.warnings.push(
      'the interest-only payment is zero, so there is no multiple to express the jump as — an ' +
      'increase from nothing is not 100% or 1000%, it is undefined. The absolute jump above is ' +
      'the whole of the answer, and it is the entire new instalment.'
    );
  }
  out.warnings.push(
    `the balance is still ${balanceAfterIo.toFixed(2)} at the end of the interest-only phase — ` +
    'nothing has been repaid.'
  );
  return out;
}

// ---------------------------------------------------------------------------
// true cost of credit
// ---------------------------------------------------------------------------

/**
 * The NCA-style initiation fee, as a FORMULA with no constants of its own.
 *
 * Every number in "R1,207 plus 10% of the advance above R10,000, capped at
 * R5,250, excluding VAT" is a regulated figure that changes, so not one of
 * them is written here: base, marginalRate, threshold, cap and vatRate are all
 * required arguments. House rule 2 — they belong in assumptions.js with an
 * as-of stamp and a source, editable and visible, never buried in a formula
 * where a stale value is invisible.
 */
export function ncaStyleInitiationFee({ advance, base, marginalRate, threshold, cap, vatRate }) {
  for (const [k, v] of Object.entries({ advance, base, marginalRate, threshold, cap, vatRate })) {
    if (v === undefined) {
      throw new LoanRefusal(
        `${k} must be supplied. The initiation-fee figures are regulated numbers that change; ` +
        'this module owns the shape of the formula and refuses to own the values.',
        { missing: k }
      );
    }
    requireFinite(v, k);
  }
  const exclVat = Math.min(cap, base + marginalRate * Math.max(0, advance - threshold));
  return {
    exclVat,
    inclVat: exclVat * (1 + vatRate),
    vat: exclVat * vatRate,
    cappedOut: base + marginalRate * Math.max(0, advance - threshold) > cap,
    note:
      'the fee figures used here came from the caller, not from this module. Show them with their ' +
      'as-of stamp and a "check against the current NCA Regulations or your quote" line.',
  };
}

/**
 * What the loan actually costs once the fees are in the cash flows.
 *
 * THE TRAP, and it is the one that makes fees vanish: when the initiation fee
 * is financed, the instalment is computed on (advance + fee) but the rate must
 * be solved against the SMALLER amount the borrower actually received. Solve
 * against the capitalised amount instead and you recover the headline rate
 * exactly — a beautifully wrong answer that looks like a working calculator.
 *
 * Two annualisations are reported because two conventions are in circulation
 * and they are not the same number. m*x is the nominal Reg-Z / NCA-style
 * disclosure and it ignores intra-year compounding; (1+x)^m - 1 is the honest
 * effective cost. On the reference loan that is 11.94% against 12.62%. Two
 * quotes annualised under different conventions cannot be ranked, so both are
 * always returned, labelled.
 */
export function trueCostOfCredit({
  amountAdvanced,
  annualRate,
  paymentsPerYear,
  n,
  timing,
  dayCountBasis,
  initiationFee = 0,
  initiationFeeFinanced,
  monthlyServiceFee = 0,
  creditLifePerPeriod = 0,
  otherUpfrontCosts = 0,
  includeOtherUpfrontInApr = false,
  balloon = 0,
  rounding = ROUNDING.HALF_UP,
}) {
  requireTiming(timing);
  requireDayCountBasis(dayCountBasis);
  requireIntegerPeriods(n, 'n');
  requireFinite(amountAdvanced, 'amountAdvanced');
  requireFinite(initiationFee, 'initiationFee');
  requireFinite(monthlyServiceFee, 'monthlyServiceFee');
  requireFinite(creditLifePerPeriod, 'creditLifePerPeriod');
  requireFinite(otherUpfrontCosts, 'otherUpfrontCosts');
  if (initiationFee > 0 && typeof initiationFeeFinanced !== 'boolean') {
    throw new LoanRefusal(
      'initiationFeeFinanced must be stated as true or false. Financing the fee raises the ' +
      'instalment and leaves the advance alone; paying it in cash does the opposite. The two give ' +
      'different effective rates, so it cannot be assumed.',
      { initiationFee }
    );
  }

  const financedPrincipal = amountAdvanced + (initiationFeeFinanced ? initiationFee : 0);
  const quote = instalment({
    principal: financedPrincipal, annualRate, paymentsPerYear, n, timing, dayCountBasis,
    balloon, rounding,
  });
  const contractual = quote.instalment;
  const perPeriodOutflow = contractual + monthlyServiceFee + creditLifePerPeriod;

  // What the borrower actually walked away with.
  const netAdvance = amountAdvanced
    - (initiationFeeFinanced ? 0 : initiationFee)
    - (includeOtherUpfrontInApr ? otherUpfrontCosts : 0);

  // Each flow carries its own DATE. Folding the balloon into the last
  // instalment worked only in arrear, where they happen to coincide at time n;
  // under an annuity-due the instalments sit at 0..n-1 and the balloon rode
  // along at n-1, a full period early. That priced a fee-free, cost-free
  // agreement at 1.00522% a month against its own headline 1.00000% and
  // reported ~7 basis points of phantom fee cost. The balloon falls at term end
  // whatever the instalment timing, so it is dated separately and explicitly.
  const flows = [];
  for (let t = 1; t <= n; t++) {
    flows.push({ amount: perPeriodOutflow, exponent: timing === ADVANCE ? t - 1 : t });
  }
  if (balloon > 0) flows.push({ amount: balloon, exponent: n });
  const totalOut = flows.reduce((a, f) => a + f.amount, 0);

  if (totalOut <= netAdvance) {
    throw new LoanRefusal(
      `the payments total ${totalOut.toFixed(2)} against ${netAdvance.toFixed(2)} advanced, so the ` +
      'borrower repays less than they received. There is no positive rate that prices this — it is ' +
      'a subsidy, and calling it an APR would be a category error.',
      { totalPayments: totalOut, netAdvance }
    );
  }

  const pvAt = (x) => {
    let pv = 0;
    for (const f of flows) pv += f.amount * Math.exp(-f.exponent * Math.log1p(x));
    return pv - netAdvance;
  };

  // PV is strictly decreasing in x, so a sign change brackets the only root and
  // bisection is unconditionally convergent. Newton would be faster and can
  // leave the domain on a short high-fee agreement; the extra microseconds buy
  // a guarantee.
  let hi = 0.01;
  let guard = 0;
  while (pvAt(hi) > 0) {
    hi *= 2;
    if (++guard > 60) {
      throw new NoSolutionError('no periodic rate in a sane range prices these cash flows', { hi });
    }
  }
  const x = bisect(pvAt, 1e-12, hi, { xTol: 1e-15, yTol: 1e-9, maxIter: 300 });

  const feeFreeEar = toEffectiveAnnual(annualRate);
  const effectiveAnnualCost = Math.expm1(paymentsPerYear * Math.log1p(x));
  const cashFeesPaid = (initiationFeeFinanced ? 0 : initiationFee)
    + (includeOtherUpfrontInApr ? otherUpfrontCosts : 0);

  return {
    contractualInstalment: contractual,
    financedPrincipal,
    amountAdvanced,
    netAdvance,
    totalPeriodicOutflow: perPeriodOutflow,
    effectivePeriodicRate: x,
    aprNominal: paymentsPerYear * x,
    effectiveAnnualCost,
    feeFreeEffectiveAnnual: feeFreeEar,
    rateUpliftBasisPoints: (effectiveAnnualCost - feeFreeEar) * 10000,
    totalCostOfCredit: totalOut + cashFeesPaid - amountAdvanced,
    excludedFromApr: includeOtherUpfrontInApr ? 0 : otherUpfrontCosts,
    conventions: {
      aprNominal:
        'm x x — the Reg-Z / NCA-style nominal annualisation. It ignores intra-year compounding ' +
        'and therefore understates the annual cost.',
      effectiveAnnualCost:
        '(1+x)^m - 1 — the effective annual cost, and the only one of the two that can be compared ' +
        'against a savings rate or an investment return.',
      warning:
        'two quotes annualised under different conventions cannot be ranked. Compare the effective ' +
        'annual cost, or compare nothing.',
    },
    basis: basisBlock(annualRate, paymentsPerYear, dayCountBasis, timing),
    warnings: [
      ...quote.warnings,
      ...(includeOtherUpfrontInApr
        ? []
        : ['bond registration and attorney costs are excluded from this rate by default — they are ' +
           'transaction costs of the property, not costs of the credit. Set includeOtherUpfrontInApr ' +
           'to fold them in.']),
      ...(creditLifePerPeriod === 0
        ? ['credit life is a cost of credit under the NCA and belongs in these cash flows. Zero here ' +
           'means none was supplied, not that none is payable.']
        : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// bond versus invest
// ---------------------------------------------------------------------------

/**
 * The hurdle rate an investment has to clear to beat paying extra into a bond.
 *
 * WHY THE CLAIM IS STRONGER THAN IT LOOKS, and this is the whole argument:
 *
 * An extra rand into the bond returns the loan's effective annual rate. Not
 * "about" it, and not "on average" — exactly it, because the return is
 * avoided interest, which is arithmetic rather than a market outcome. That
 * means the return arrives with:
 *
 *   - ZERO variance. No sequence risk, no drawdown, no bad decade.
 *   - NO fees. No TER, no platform fee, no bid-offer spread, no advice fee.
 *   - NO tax, on a PRIMARY RESIDENCE in SA — you are not receiving income, you
 *     are not incurring an expense. There is nothing for SARS to tax.
 *   - NO reinvestment risk. The "coupon" is reinvested at the same rate by
 *     construction, because it simply never leaves the loan.
 *
 * The alternative has none of those properties, and this is exactly where the
 * intuitive comparison goes wrong: a fund's headline return is BEFORE tax,
 * BEFORE fees and NOT guaranteed. So putting "11.75%" next to "10% expected"
 * is not a close call favouring the fund — it is the wrong two numbers. The
 * bond's 12.4039% effective must be grossed up before an interest account can
 * be compared to it: a 45% taxpayer needs 22.55% PRE-TAX to match it, and
 * roughly 15.13% in equities at the effective CGT rate. Those are the numbers
 * that belong side by side.
 *
 * THE FORK THAT REVERSES IT: on a LET property the bond interest is deductible
 * against rental income, so prepaying gives up a deduction and the after-tax
 * return falls to rate x (1 - marginal). Copying US mortgage-versus-invest
 * reasoning without this fork gets landlords exactly backwards, so
 * `propertyUse` is required.
 *
 * And the honest counterweights, which are returned rather than left to the
 * page: the money is illiquid unless the bond has an access facility; a TFSA's
 * zero tax and a retirement annuity's deduction on the way in can beat it; and
 * on a prime-linked loan the "guaranteed" return floats with the rate.
 *
 * No tax rate has a default here. Marginal rates, CGT inclusion and dividends
 * withholding are all statutory figures that change — they belong in
 * assumptions.js with an as-of stamp, and this module refuses to invent one.
 */
export function bondPrepaymentHurdle({
  bondRate,
  paymentsPerYear,
  wrapper,
  propertyUse,
  marginalRate,
  cgtInclusionRate,
  dividendsWithholdingRate,
  expectedInvestmentReturn,
  investmentFeeRate = 0,
  interestExemptionRemaining = 0,
}) {
  requireTaggedRate(bondRate, 'bondRate');
  // `paymentsPerYear` is refused rather than accepted and ignored. This hurdle
  // compares two ANNUAL EFFECTIVE returns, and the rate a prepayment earns is
  // the rate the loan BALANCE compounds at — which the tagged bond rate already
  // carries (annualNominal(0.1175, 12) says 12) and which has nothing to do
  // with how often an instalment is paid. It used to be required and validated
  // here and then never read, implying a frequency dependence the answer does
  // not have. Refusing is the only option that does not lie in one direction or
  // the other.
  if (paymentsPerYear !== undefined) {
    throw new LoanRefusal(
      'paymentsPerYear has no meaning here and is refused rather than quietly ignored. The return ' +
      'on a prepayment is the rate the loan balance compounds at, which comes from the tagged ' +
      'bond rate itself — annualNominal(0.1175, 12) already states the 12 — not from how often ' +
      'an instalment falls due. Drop the argument.',
      { paymentsPerYear }
    );
  }
  if (propertyUse !== 'primary_residence' && propertyUse !== 'let_property') {
    throw new LoanRefusal(
      "propertyUse must be 'primary_residence' or 'let_property'. On a primary residence the " +
      'bond interest is not deductible, which is what makes prepaying an after-tax return; on a ' +
      'let property it IS deductible, so prepaying gives up a deduction and the after-tax return ' +
      'drops to rate x (1 - marginal). The fork reverses the answer, so there is no default.',
      { got: propertyUse }
    );
  }
  if (marginalRate === undefined) {
    throw new LoanRefusal(
      'marginalRate must be supplied. It is a statutory figure that changes every year and it ' +
      'belongs in assumptions.js with an as-of stamp, not inside this formula.',
      { missing: 'marginalRate' }
    );
  }
  requireFinite(marginalRate, 'marginalRate');

  const earBond = toEffectiveAnnual(bondRate);

  let effectiveTaxRate;
  let taxNote;
  switch (wrapper) {
    case 'tfsa':
      effectiveTaxRate = 0;
      taxNote = 'a tax-free savings account pays no tax, so its headline return is its net return.';
      break;
    case 'taxable_interest':
      effectiveTaxRate = marginalRate;
      taxNote = 'interest is taxed at the marginal rate above the annual exemption.';
      break;
    case 'taxable_equity_cgt':
      if (cgtInclusionRate === undefined) {
        throw new LoanRefusal(
          'cgtInclusionRate must be supplied for an equity comparison — it is a statutory figure ' +
          'with an as-of stamp, not a constant of this module.',
          { missing: 'cgtInclusionRate' }
        );
      }
      requireFinite(cgtInclusionRate, 'cgtInclusionRate');
      effectiveTaxRate = marginalRate * cgtInclusionRate;
      taxNote =
        'marginal x inclusion, charged only on disposal. Because the tax is deferred for years, ' +
        'the true annualised drag is LOWER than this — treating it as an annual charge overstates ' +
        'the tax and flatters the bond. Stated so the bias runs the way you can see.';
      break;
    case 'dividends':
      if (dividendsWithholdingRate === undefined) {
        throw new LoanRefusal(
          'dividendsWithholdingRate must be supplied — a statutory figure, not a constant here.',
          { missing: 'dividendsWithholdingRate' }
        );
      }
      requireFinite(dividendsWithholdingRate, 'dividendsWithholdingRate');
      effectiveTaxRate = dividendsWithholdingRate;
      taxNote = 'dividends withholding tax, deducted at source.';
      break;
    case 'retirement_annuity':
      throw new LoanRefusal(
        'a retirement annuity is not comparable on a hurdle rate. The benefit is a deduction on ' +
        'the way in and tax on the way out, and both are two-computation differences — ' +
        'tax(income + contribution) - tax(income) — not a flat marginal rate. That calculation ' +
        "belongs to the tax module's taxDelta, and faking it with a marginal rate here would " +
        'overstate the relief for anyone near a bracket edge.',
        { wrapper }
      );
    default:
      throw new LoanRefusal(
        "wrapper must be 'taxable_interest', 'taxable_equity_cgt', 'tfsa' or 'dividends'.",
        { got: wrapper }
      );
  }

  // The let-property fork: prepaying forfeits a deduction.
  const riskFreeAfterTaxReturn = propertyUse === 'let_property'
    ? earBond * (1 - marginalRate)
    : earBond;

  const requiredPreTaxReturn = effectiveTaxRate >= 1
    ? Infinity
    : riskFreeAfterTaxReturn / (1 - effectiveTaxRate);

  const out = {
    effectiveAnnualBondRate: earBond,
    riskFreeAfterTaxReturn,
    wrapper,
    propertyUse,
    effectiveTaxRate,
    requiredPreTaxReturn,
    taxNote,
    isAdvice: false,
    caveats: [
      'the bond return is arithmetic and certain; the investment return is a forecast and is not. ' +
      'They are not the same kind of number and a single margin cannot express that.',
      'unless the bond has an access facility, money paid in is illiquid. That is a real cost this ' +
      'calculation cannot price, and inventing a haircut for it would be worse than saying so.',
      'on a prime-linked loan the "guaranteed" return floats with the rate — it is locked in only ' +
      'for as long as the rate holds.',
      'this is arithmetic on your assumptions, not advice.',
    ],
  };

  if (interestExemptionRemaining > 0 && wrapper === 'taxable_interest') {
    // The exemption is a BAND, not a rate. Collapsing it into a single hurdle
    // would understate the required return for a large saver and overstate it
    // for a small one, so both edges are returned instead of an average.
    out.requiredPreTaxReturn = null;
    out.requiredPreTaxReturnBand = {
      whileWithinExemption: riskFreeAfterTaxReturn,
      onceExemptionExhausted: riskFreeAfterTaxReturn / (1 - marginalRate),
      exemptionRemaining: interestExemptionRemaining,
      note:
        'the first slice of interest each year is untaxed, so a small saver faces the lower hurdle ' +
        'and only income above the exemption faces the higher one. One blended number would be ' +
        'wrong at both ends.',
    };
  }

  if (expectedInvestmentReturn !== undefined) {
    requireTaggedRate(expectedInvestmentReturn, 'expectedInvestmentReturn');
    const gross = toEffectiveAnnual(expectedInvestmentReturn);
    // Correction (a): the fee is ANNUAL and is charged on the whole balance,
    // so it is netted ANNUALLY via (1+i)(1-f)-1 and only then compared. Netting
    // a twelfth of an annual fee against a full year of growth is dimensionally
    // wrong and understates the drag by roughly a factor of twelve.
    //
    // It goes through rates.netOfFee rather than being written out again here.
    // The inline copy had the arithmetic right and the GUARDS missing: a fee of
    // -50% improved the return to 65% and flipped the verdict to 'invest', and
    // a fee of 150% returned -155% without a word. Re-deriving a verified
    // function inline is how a guard gets left behind.
    if (investmentFeeRate < 0 || investmentFeeRate >= 1) {
      throw new LoanRefusal(
        `an investmentFeeRate of ${investmentFeeRate} is not a fee: below zero the fund would be ` +
        'paying you to hold it, and at or above 100% there is nothing left to hold. Supply the ' +
        'total expense ratio as a decimal — 0.0125 for 1.25% a year.',
        { investmentFeeRate }
      );
    }
    const netOfFees = netOfFee(gross, investmentFeeRate);
    const afterTax = netOfFees * (1 - effectiveTaxRate);
    out.expectedGrossReturn = gross;
    out.expectedReturnNetOfFees = netOfFees;
    out.expectedReturnNetOfFeesAndTax = afterTax;
    out.marginVsBond = afterTax - riskFreeAfterTaxReturn;
    out.leansTowards = afterTax > riskFreeAfterTaxReturn ? 'invest' : 'bond';
    out.verdictNote =
      'a margin, not a recommendation. The bond side of it has no variance and the investment side ' +
      'has a great deal, so a thin margin favouring the investment is not a reason to prefer it.';
  }

  return out;
}
