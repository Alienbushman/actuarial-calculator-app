// Accumulation: what a lump sum plus a recurring contribution comes to, and
// what that is worth in today's money.
//
// This module exists to answer one sentence:
//
//     "if I put 20,000 a month away for 20 years given x interest rate and
//      y rate of inflation what is that in today's money"
//
// TODAY'S MONEY IS THE HEADLINE, not a toggle. The nominal figure is always
// returned beside it and never hidden, because a person budgets in the rands
// they will actually receive — but seven digits of nominal rands read as
// wealth, and R12,777,034 of 2046 rands is R4,379,060 of buying power. Putting
// the nominal number first would answer a question nobody asked.
//
//
// ============================================================================
// THE FORK. "R20,000 A MONTH" IS TWO DIFFERENT QUESTIONS.
// ============================================================================
//
//   (1) LEVEL NOMINAL — R20,000 leaves the bank account every month for 20
//       years. The rand amount never moves; what it buys shrinks every year.
//       By month 240 that R20,000 is worth R6,854.58 in today's money at 5.5%
//       inflation.
//
//   (2) INFLATION-LINKED — R20,000 of TODAY'S buying power every month, so the
//       actual debit order rises with CPI and ends at R57,760.
//
// Same English sentence. At 9% return and 5.5% inflation the two land at
// R4,379,060 and R6,570,416 in today's money — a 50% difference — and at the
// inflation spec's 10%/6% pair the gap is 57.8%. An implementer who picks one
// silently has answered a question the user did not ask, so:
//
//   * the fork is named by CASHFLOW (`LEVEL_NOMINAL` / `ESCALATING`), NEVER by
//     rate. "Discount at the real rate" is not a cashflow; it is an operation
//     that happens to coincide with one particular cashflow under one
//     particular escalation, and reading it as an instruction is exactly how a
//     flat contribution gets accumulated at a real rate and the answer comes
//     out ~50% wrong while looking entirely reasonable;
//   * `accumulate()` REFUSES to run without an explicit `cashflow`. There is no
//     default, because the default is the answer;
//   * `contributionFork()` computes BOTH and returns them side by side, so a
//     caller can show the fork rather than resolve it.
//
//
// ============================================================================
// ESCALATION INDEX CONVENTION — WRITTEN DOWN ON PURPOSE
// ============================================================================
//
//   Payment t, for t = 1 .. n, is   P * (1+g)^(e(t))
//
//       PERIODIC_STEPS : e(t) = t - 1
//       ANNUAL_STEPS   : e(t) = floor((t-1) / periodsPerYear)
//
// So the FIRST payment is exactly P — the amount the user typed — under both
// step frequencies and under BOTH timings. Timing moves WHEN a payment lands
// (end of period 1 for ARREAR, start of period 1 for ADVANCE); it never moves
// WHICH power of (1+g) that payment carries. Shifting both at once double
// counts a period, and the resulting error is ~0.45% at monthly 5.5% CPI:
// small enough to survive review, large enough to make two implementations
// disagree forever.
//
// The reason this convention has to be written down rather than left to a loop
// index: the deflated-stream identity picks up a (1+g) divisor under this
// convention and would not under the other one. Payment t deflated to today is
//
//       P (1+g)^(t-1) / (1+pi)^t   =   P / (1+pi)          when g == pi
//
// — a LEVEL real stream of P/(1+pi), not of P. That divisor is not a fudge
// factor; it is the statement that a payment of P nominal made at the end of
// month 1 is already worth less than P. `test/contributions.test.js` asserts
// the two routes to today's money agree to 1e-9 relative, and they only do
// when the divisor is there.
//
// Under ANNUAL_STEPS there is no such identity at all: the contribution is
// fixed within each policy year, so its real value sawtooths down over the year
// and steps back up on the anniversary. Escalating annually at exactly CPI
// therefore lands 2.457% BELOW escalating monthly at exactly CPI. That is a
// convention difference, not a bug, and both are legitimate products.
//
//
// ============================================================================
// FEES ARE NETTED ANNUALLY, THEN CONVERTED. NEVER THE OTHER WAY ROUND.
// ============================================================================
//
// A fee of f% a year can also be levied against a monthly rate, as
// (1+i)(1 - f/12) - 1. That form is NOT a units error — it charges a twelfth
// of the fee against one MONTH of growth, twelve times a year. It is a
// different accrual convention, and the whole difference between the two is
// the compounding of the fee itself:
//
//     (1 - f/12)^12 = 0.985102696518583   against   (1 - f) = 0.985
//
// at f = 1.5%. So the monthly accrual takes 1.4897% a year rather than the
// 1.5% quoted, leaving 0.0104% a year more in the pot — a ratio of 1.00010426,
// two orders of magnitude smaller than "a twelfth of the fee instead of the
// whole fee" would imply. The direction is what matters: it flatters the
// saver, by R13,525.11 over 20 years on R20,000/month at 9% gross.
//
// (This paragraph used to call the monthly form dimensionally wrong. It is
// not, and a maintainer reasoning from that would mis-size every other fee
// line in the app; the real reason to pick one is stated below.)
//
// So: net the fee off the ANNUAL EFFECTIVE rate via rates.netOfFee() —
// (1+i)(1-f) - 1, the fee taken off the grown balance — and only then convert
// to a per-period rate. The fee is QUOTED annually and netOfFee() takes an
// annual rate, so netting annually is the convention that needs no conversion
// of the fee at all. rates.netOfFee() refuses a periodic rate outright, which
// is what makes the wrong order hard to write by accident.

import { MAX_SAFE_CENTS, toCents, ceilCents, sumCents, requireFinite, requireRate, requirePeriods } from './money.js';

import { annualEffective, toEffectiveAnnual, perPeriod, netOfFee, realFromNominal } from './rates.js';

import { ARREAR, ADVANCE, accumulationFactor, fvLump, annuityFvFactor, fvGrowingAnnuity, NoSolutionError } from './tvm.js';

import { solveRate, bisect } from './solve.js';

export { ARREAR, ADVANCE };

/** The cashflow the user actually means. Named by cashflow, never by rate. */
export const LEVEL_NOMINAL = 'level_nominal';
export const ESCALATING = 'escalating';

/** How often an escalating contribution steps up. */
export const ANNUAL_STEPS = 'annual_steps';
export const PERIODIC_STEPS = 'periodic_steps';

/** What a target amount is denominated in. */
export const TARGET_NOMINAL = 'nominal_at_maturity';
export const TARGET_TODAYS_MONEY = 'todays_money';

/** Below this an escalation or rate is treated as zero by the tvm limits. */
const NEAR_ZERO = 1e-12;

/**
 * The annual effective net returns requiredReturn() actually searches.
 *
 * Named here rather than left to solve.js's defaults because the reachability
 * floor is derived FROM these bounds and the message quotes them. A floor
 * computed against one range and a search run over another is the bug this
 * constant exists to make impossible.
 */
const SOLVE_LO = -0.9999;
const SOLVE_HI = 10;

/**
 * Thrown when the inputs do not describe an answerable question — a missing
 * inflation rate, an unstated cashflow shape, a term that is not a whole number
 * of periods. `message` is plain English and safe to render; `detail` carries
 * the offending values.
 */
export class ContributionInputError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'ContributionInputError';
    this.detail = detail;
  }
}

/**
 * Thrown when no contribution or no return can get from here to the target.
 * A refusal, deliberately: a solver that returns a plausible number for an
 * unreachable target is worse than one that says it cannot be done.
 */
export class UnreachableTargetError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'UnreachableTargetError';
    this.detail = detail;
  }
}

/**
 * The inflation guard, hoisted so that EVERY entry point refuses a missing
 * inflation rate the same way.
 *
 * It used to live only inside deriveRates(), which requiredReturn() never
 * calls — so the one entry point that solves for a rate answered a missing
 * inflation rate with a bare RangeError from money.js while the other three
 * threw this ContributionInputError. A UI rendering `err.detail` got nothing
 * for that input, and the module's stated taxonomy ("no inflation ->
 * ContributionInputError") was true of three functions out of four.
 */
function requireInflation(inflation) {
  if (inflation === undefined || inflation === null) {
    throw new ContributionInputError(
      "this calculator's headline is the answer in today's money, and that cannot be computed " +
      'without an inflation rate — supply one explicitly (it is an assumption about the future, ' +
      'not a measurement, and it belongs beside the answer)',
      { inflation }
    );
  }
  requireRate(inflation, 'inflation');
  return inflation;
}

/**
 * The fee guard, hoisted for the same reason. A fee of 100% or more used to
 * surface as rates.netOfFee()'s RangeError from accumulate() and as a
 * ContributionInputError from requiredReturn() — the same input, two error
 * types, depending only on which question was asked.
 */
function requireFeeRate(annualFee) {
  requireFinite(annualFee, 'annualFee');
  if (annualFee < 0) {
    throw new ContributionInputError('annualFee cannot be negative', { annualFee });
  }
  if (annualFee >= 1) {
    throw new ContributionInputError(
      'annualFee must be less than 1 (100%): a fee that takes the whole balance every year ' +
      'leaves nothing to accumulate',
      { annualFee }
    );
  }
  return annualFee;
}

function requireTiming(timing) {
  if (timing !== ARREAR && timing !== ADVANCE) {
    throw new ContributionInputError(
      `timing must be stated explicitly as '${ARREAR}' (paid at the end of each period) or ` +
      `'${ADVANCE}' (paid at the start) — a debit order on the 1st is '${ADVANCE}', and the ` +
      'two differ by one full period of growth',
      { timing }
    );
  }
  return timing;
}

/**
 * Resolve the cashflow shape. There is no default here on purpose: see the
 * fork note at the top of this file. Guessing costs ~50% of the answer.
 */
function requireCashflow(cashflow, escalation, escalationFrequency, periodsPerYear) {
  if (cashflow !== LEVEL_NOMINAL && cashflow !== ESCALATING) {
    throw new ContributionInputError(
      `cashflow must be stated explicitly as '${LEVEL_NOMINAL}' (the same rand amount every ` +
      `period, buying less each year) or '${ESCALATING}' (the amount steps up over time). ` +
      'These are different plans, not different views of one plan, and over 20 years they ' +
      'differ by more than half the answer.',
      { cashflow }
    );
  }
  if (cashflow === LEVEL_NOMINAL) {
    if (escalation !== undefined && escalation !== 0) {
      throw new ContributionInputError(
        `cashflow '${LEVEL_NOMINAL}' means the contribution never changes, so an escalation ` +
        `of ${escalation} contradicts it — choose '${ESCALATING}' instead`,
        { cashflow, escalation }
      );
    }
    // The mirror of the guard above, and it has to be here for the same reason:
    // a step frequency describes when a contribution steps up, and this one
    // never does. Accepting it silently returns the level answer with
    // reading.escalationFrequency = null — an answer to a question the caller
    // did not ask, in a shape that hides which of the two inputs was dropped.
    if (escalationFrequency !== undefined && escalationFrequency !== null) {
      throw new ContributionInputError(
        `cashflow '${LEVEL_NOMINAL}' means the contribution never steps up, so a step frequency ` +
        `of '${escalationFrequency}' contradicts it — choose '${ESCALATING}' and state the ` +
        'escalation, or drop the frequency',
        { cashflow, escalationFrequency }
      );
    }
    return { shape: LEVEL_NOMINAL, escalation: 0, escalationFrequency: null, stepRate: 0 };
  }
  requireRate(escalation, 'escalation');
  if (escalationFrequency !== ANNUAL_STEPS && escalationFrequency !== PERIODIC_STEPS) {
    throw new ContributionInputError(
      `escalationFrequency must be stated explicitly as '${ANNUAL_STEPS}' (the contribution is ` +
      `fixed within a policy year and steps on each anniversary) or '${PERIODIC_STEPS}' (it ` +
      'steps every period). At CPI over 20 years the two answers differ by 2.457%.',
      { escalationFrequency }
    );
  }
  // `escalation` is ALWAYS an annual rate — "my debit order goes up 5% a year"
  // is how anyone states it, whatever the step frequency. Converting it to a
  // per-step rate is geometric, never a division: an annual escalation of 5.5%
  // stepping monthly is (1.055)^(1/12)-1 = 0.44717% a month, not 0.45833%.
  // Dividing by twelve here is the same mistake as the i/12 trap in rates.js,
  // one column over, and it silently inflates every escalating projection.
  const stepRate = escalationFrequency === PERIODIC_STEPS
    ? perPeriod(annualEffective(escalation), periodsPerYear)
    : escalation;
  return { shape: ESCALATING, escalation, escalationFrequency, stepRate };
}

/**
 * Turn a term in years into a whole number of periods, or refuse.
 *
 * Truncating 20.05 years to 240 months silently drops a contribution; rounding
 * it silently adds one. Neither is something to do behind the user's back.
 */
function requirePeriodCount(termYears, periodsPerYear) {
  requireFinite(termYears, 'termYears');
  if (termYears < 0) throw new ContributionInputError('termYears cannot be negative', { termYears });
  if (!Number.isInteger(periodsPerYear) || periodsPerYear < 1) {
    throw new ContributionInputError(
      'periodsPerYear must be a positive whole number (12 for monthly, 1 for annual)',
      { periodsPerYear }
    );
  }
  const raw = termYears * periodsPerYear;
  const n = Math.round(raw);
  if (Math.abs(raw - n) > 1e-9) {
    throw new ContributionInputError(
      `a term of ${termYears} years is ${raw} periods at ${periodsPerYear} a year, which is not a ` +
      'whole number of contributions — round the term yourself so you can see which way it went',
      { termYears, periodsPerYear, raw }
    );
  }
  requirePeriods(n, 'n');
  return n;
}

/**
 * Every rate this module uses, derived once, in the one order that is correct.
 *
 * The fee is netted off the ANNUAL EFFECTIVE rate and only then converted to a
 * period rate — see the fee note at the top. `grossReturn` and `inflation` are
 * kept separate all the way through; the "real" rate is derived from them
 * exactly (Fisher), never by subtraction.
 */
function deriveRates({ grossReturn, annualFee, inflation, periodsPerYear }) {
  requireInflation(inflation);
  requireFeeRate(annualFee);

  const grossAnnualEffective = toEffectiveAnnual(grossReturn);
  const netAnnualEffective = netOfFee(grossAnnualEffective, annualFee);

  return {
    grossAnnualEffective,
    netAnnualEffective,
    annualFee,
    // A nominal quote converts by division at its own frequency; everything
    // else is geometric. perPeriod() is the only place that decision is made.
    grossPeriodRate: perPeriod(grossReturn, periodsPerYear),
    netPeriodRate: perPeriod(annualEffective(netAnnualEffective), periodsPerYear),
    inflationAnnual: inflation,
    inflationPeriodRate: perPeriod(annualEffective(inflation), periodsPerYear),
    realAnnualEffective: realFromNominal(netAnnualEffective, inflation),
    realPeriodRate: realFromNominal(
      perPeriod(annualEffective(netAnnualEffective), periodsPerYear),
      perPeriod(annualEffective(inflation), periodsPerYear)
    ),
    periodsPerYear,
    feeLevyBasis: 'annual_on_assets',
    feeLevyNote:
      'the fee is netted off the annual effective return as (1+i)(1-f)-1 and the result is then ' +
      'converted to a period rate. The alternative convention, levying f/12 against each monthly ' +
      'rate, accrues the fee monthly and so charges (1-f/12)^12 rather than (1-f) over a year, ' +
      'which leaves a little more in the pot (at f = 1.5%: 1.4897% taken against 1.5% quoted)',
  };
}

/**
 * Value AT PERIOD k of the contributions paid up to period k, accumulated at
 * `rate` per period. One function, used for three different questions:
 *
 *   rate = the net return  -> the pot
 *   rate = inflation       -> the pot's contributions in end-of-term money,
 *                             which divided by the CPI factor is what the
 *                             contributions are worth in today's money
 *   rate = 0               -> the plain nominal sum paid in
 *
 * Having one implementation is the point: three near-identical geometric sums
 * written out three times is three chances to put the escalation exponent in
 * the wrong place.
 */
function contributionsValueAt(k, rate, plan) {
  const { first, shape, stepRate, escalationFrequency, periodsPerYear, timing } = plan;
  if (k <= 0 || first === 0) return 0;

  if (shape === LEVEL_NOMINAL) {
    return first * annuityFvFactor(rate, k, timing);
  }
  if (escalationFrequency === PERIODIC_STEPS) {
    // payment t = first*(1+g)^(t-1) — exactly what fvGrowingAnnuity's `pmt1`
    // argument means, which is why it is named pmt1 there and not pmt.
    return fvGrowingAnnuity(first, stepRate, rate, k, timing);
  }

  // ANNUAL_STEPS. Treat each policy year as one block: within the year the
  // contribution is level, so the block is a plain annuity; across years the
  // blocks form a growing annuity at the annual effective rate. A part-year at
  // the end is paid at the CURRENT year's rate — the anniversary has not
  // arrived, so no step has happened.
  const p = periodsPerYear;
  const fullYears = Math.floor(k / p);
  const strayPeriods = k - fullYears * p;
  const annualRate = accumulationFactor(rate, p) - 1;
  const blockValue = first * annuityFvFactor(rate, p, timing); // year 1's block, valued at its own year end
  const fullPart = fullYears > 0
    ? fvGrowingAnnuity(blockValue, stepRate, annualRate, fullYears, ARREAR) *
      accumulationFactor(rate, strayPeriods)
    : 0;
  const strayPart = strayPeriods > 0
    ? first * Math.exp(fullYears * Math.log1p(stepRate)) * annuityFvFactor(rate, strayPeriods, timing)
    : 0;
  return fullPart + strayPart;
}

/**
 * A rand figure for a refusal message. Deliberately not Intl: this file is
 * pure, and ICU data differs between builds, so the same refusal has to read
 * the same on every machine.
 */
function randsForMessage(x) {
  return `R${x.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

/**
 * A rand figure for a message that may have to quote a pot far past the
 * cents range — the value of a plan at +1000% a year over decades.
 * toFixed() switches to exponent notation at 1e21, which the comma regex
 * would then mangle, so beyond that the figure is quoted as a power of ten.
 */
function randsForMessageAnySize(x) {
  return Math.abs(x) < 1e15 ? randsForMessage(x) : `R${x.toExponential(3)}`;
}

function pctForMessage(r) {
  return `${(r * 100).toFixed(4)}%`;
}

/**
 * requiredReturn() for a plan whose opening balance and contributions have
 * OPPOSITE signs — a debt being paid off by contributions, or a balance with
 * regular withdrawals. For these the pot is not monotone in the return, and
 * the floor argument in requiredReturn() is false: that argument assumes the
 * worst return searched gives the smallest pot, which is only so when every
 * cashflow is non-negative. (Starting R100,000 in debt and paying R1,000 a
 * month for 20 years, the pot is R1,866.22 at -99.99%, peaks near R146,300 at
 * about 3%, and falls to about -R6.4e25 at +1000%; R1,000 is reachable at
 * about 11%, which the floor argument refused as below R1,866.22.)
 *
 * WHY THERE IS AT MOST ONE TURNING POINT. Write x = 1 + (period rate). The pot
 * is a polynomial in x: OB·x^n + Σ c_t·x^(e_t). Every c_t carries the sign of
 * the first contribution (an escalation above -100% cannot flip it), so the
 * derivative's coefficients, read by degree, change sign at most once — the
 * leading one may be OB (or OB + c_1 under advance), the rest all carry c's
 * sign. By Descartes' rule of signs the derivative has at most one positive
 * root, so the pot has at most one turning point, and x is increasing in the
 * annual rate. So the searched range splits at that turning point into two
 * monotone pieces, each holding at most one root, and a bisection on each
 * finds every root there is. A grid scan could step over two roots that sit
 * close together near the turning point; this cannot.
 *
 * TWO ROOTS ARE REFUSED, NOT PICKED. Both returns hit the target exactly;
 * choosing one would be guessing which the person meant, and "you need 3%"
 * and "you need 40%" are different advice.
 */
function solveMixedSignPlan(valueAt, targetNominal, contribution) {
  // Where the plan's figures overflow a double, no root there can be found or
  // checked; the search stops at the last computable rate and the message says
  // so. Magnitudes only grow with the rate, so finiteness has one boundary.
  if (!Number.isFinite(valueAt(SOLVE_LO))) {
    throw new ContributionInputError(
      'this plan grows past what can be computed even at the lowest return searched, which ' +
      'almost always means a units mistake in the escalation or the term',
      { searchedFrom: SOLVE_LO }
    );
  }
  let top = SOLVE_HI;
  if (!Number.isFinite(valueAt(top))) {
    let ok = SOLVE_LO;
    let bad = SOLVE_HI;
    for (let k = 0; k < 200 && bad - ok > 1e-12; k++) {
      const mid = ok + (bad - ok) / 2;
      if (Number.isFinite(valueAt(mid))) ok = mid; else bad = mid;
    }
    top = ok;
  }

  // The turning point is a maximum when the contributions are positive (a debt
  // being outrun) and a minimum when they are negative; maximising sign·value
  // finds either. Golden-section search is exact on a unimodal function: it
  // only ever compares two values, so a flat top cannot mislead it, and if
  // the turning point lies outside the range it converges to the end.
  const sign = contribution > 0 ? 1 : -1;
  const score = (r) => sign * valueAt(r);
  const PHI = (Math.sqrt(5) - 1) / 2;
  let a = SOLVE_LO;
  let b = top;
  let c = b - PHI * (b - a);
  let d = a + PHI * (b - a);
  let sc = score(c);
  let sd = score(d);
  for (let k = 0; k < 300 && b - a > 1e-14; k++) {
    if (sc >= sd) {
      b = d; d = c; sd = sc;
      c = b - PHI * (b - a);
      sc = score(c);
    } else {
      a = c; c = d; sc = sd;
      d = a + PHI * (b - a);
      sd = score(d);
    }
  }
  // The ends are candidates too: golden-section never evaluates them.
  let turn = a + (b - a) / 2;
  for (const r of [SOLVE_LO, top]) if (score(r) > score(turn)) turn = r;

  const f = (r) => valueAt(r) - targetNominal;
  const roots = [];
  for (const [lo, hi] of [[SOLVE_LO, turn], [turn, top]]) {
    if (hi <= lo) continue;
    const flo = f(lo);
    const fhi = f(hi);
    if (flo === 0 || fhi === 0 || (flo > 0) !== (fhi > 0)) roots.push(bisect(f, lo, hi));
  }
  // A target exactly at the turning point is one (double) root, found from both sides.
  const distinct = roots.filter((r, k) => k === 0 || Math.abs(r - roots[0]) > 1e-9);

  const loPct = `${(SOLVE_LO * 100).toFixed(2)}%`;
  const hiPct = top === SOLVE_HI
    ? `+${(SOLVE_HI * 100).toFixed(0)}%`
    : `+${(top * 100).toFixed(2)}% (past that this plan's figures overflow)`;
  const why = contribution > 0
    ? 'the plan starts in debt, so a higher return grows the debt as well as the contributions'
    : 'the contributions are withdrawals, so a higher return grows the balance and the amount ' +
      'owed on the withdrawals at once';

  if (distinct.length === 0) {
    const turnValue = valueAt(turn);
    const endValues = [valueAt(SOLVE_LO), valueAt(top)];
    const extreme = sign > 0 ? Math.min(...endValues) : Math.max(...endValues);
    const [least, most] = sign > 0 ? [extreme, turnValue] : [turnValue, extreme];
    throw new UnreachableTargetError(
      `over the returns this solver searches (${loPct} to ${hiPct} a year) this plan's pot never ` +
      `comes to that: ${why}, and the pot ${targetNominal > most
        ? `comes to at most ${randsForMessageAnySize(most)}`
        : `comes to at least ${randsForMessageAnySize(least)}`}. The honest levers are a bigger ` +
      'contribution, a longer term, or a different target',
      { targetNominal, leastNominal: least, mostNominal: most, turningPoint: turn, searchedFrom: SOLVE_LO, searchedTo: top }
    );
  }
  if (distinct.length > 1) {
    throw new ContributionInputError(
      `two different returns both turn this plan into this target — ${pctForMessage(distinct[0])} ` +
      `and ${pctForMessage(distinct[1])} a year after fees — because ${why}. There is no single ` +
      'required return to report, and picking one would be a guess about which you meant',
      { targetNominal, roots: distinct.slice(), turningPoint: turn }
    );
  }
  return distinct[0];
}

/** The rand amount of payment t (t = 1..n), under the index convention above. */
function paymentAt(t, plan) {
  const { first, shape, stepRate, escalationFrequency, periodsPerYear } = plan;
  if (shape === LEVEL_NOMINAL) return first;
  const steps = escalationFrequency === PERIODIC_STEPS
    ? t - 1
    : Math.floor((t - 1) / periodsPerYear);
  return first * Math.exp(steps * Math.log1p(stepRate));
}

/** Years from today to the moment payment t lands. Timing, and only timing, moves this. */
function paymentTimeInYears(t, plan) {
  return (plan.timing === ADVANCE ? t - 1 : t) / plan.periodsPerYear;
}

function describeReading(plan, inflation) {
  if (plan.shape === LEVEL_NOMINAL) {
    return {
      shape: LEVEL_NOMINAL,
      escalation: 0,
      escalationPerStep: 0,
      escalationFrequency: null,
      tracksInflation: inflation === 0,
      indexConvention: 'every payment is the same amount: P',
      description:
        'the same number of rands every period for the whole term; the amount never moves and ' +
        'what it buys falls every year',
    };
  }
  const stepwise = plan.escalationFrequency === PERIODIC_STEPS;
  return {
    shape: ESCALATING,
    escalation: plan.escalation,
    escalationPerStep: plan.stepRate,
    escalationFrequency: plan.escalationFrequency,
    tracksInflation: Math.abs(plan.escalation - inflation) < NEAR_ZERO,
    indexConvention: stepwise
      ? 'payment t (t = 1..n) is P*(1+g)^(t-1); the first payment is exactly P'
      : 'payment t (t = 1..n) is P*(1+g)^floor((t-1)/periodsPerYear); the first policy year is ' +
        'paid at exactly P and the step lands on each anniversary',
    description: stepwise
      ? 'the contribution steps up every period'
      : 'the contribution is fixed within each policy year and steps up on each anniversary',
  };
}

/**
 * THE MAIN ENTRY. Accumulate an opening balance plus a recurring contribution,
 * and report both what it comes to and what that is worth in today's money.
 *
 * Money comes back as integer cents (`...Cents`). The `exact` block carries the
 * same figures unrounded, in rands, for callers that need to compose further
 * without stacking two roundings — it is not for display.
 */
export function accumulate(input = {}) {
  const {
    openingBalance = 0,
    contribution = 0,
    cashflow,
    escalation,
    escalationFrequency,
    termYears,
    periodsPerYear = 12,
    grossReturn,
    inflation,
    annualFee = 0,
    timing,
  } = input;

  requireFinite(openingBalance, 'openingBalance');
  requireFinite(contribution, 'contribution');
  requireTiming(timing);
  const n = requirePeriodCount(termYears, periodsPerYear);
  const shapeSpec = requireCashflow(cashflow, escalation, escalationFrequency, periodsPerYear);
  const rates = deriveRates({ grossReturn, annualFee, inflation, periodsPerYear });

  const plan = {
    first: contribution,
    shape: shapeSpec.shape,
    escalation: shapeSpec.escalation,
    stepRate: shapeSpec.stepRate,
    escalationFrequency: shapeSpec.escalationFrequency,
    periodsPerYear,
    timing,
  };

  const openingFv = fvLump(openingBalance, rates.netPeriodRate, n);
  const contributionsFv = contributionsValueAt(n, rates.netPeriodRate, plan);
  const nominal = openingFv + contributionsFv;

  // "In today's money" is division by the CPI factor over the WHOLE term, and
  // the term is measured in years, not periods — a fractional term deflates by
  // a fractional power, never by a rounded one.
  const cpiFactor = accumulationFactor(rates.inflationAnnual, termYears);
  const todaysMoney = nominal / cpiFactor;

  const totalNominal = contributionsValueAt(n, 0, plan);
  // Accumulating the stream AT inflation and then deflating the whole term is
  // the same operation as deflating each payment on its own date, and it is one
  // closed form instead of a loop.
  const totalTodaysMoney = contributionsValueAt(n, rates.inflationPeriodRate, plan) / cpiFactor;

  const finalPayment = n > 0 ? paymentAt(n, plan) : 0;
  const realValueOfFinal = n > 0
    ? finalPayment / accumulationFactor(rates.inflationAnnual, paymentTimeInYears(n, plan))
    : 0;

  return {
    // Named, not implied: a caller that renders the wrong field is rendering
    // the wrong answer, and the field name says which one the user asked for.
    headline: 'todaysMoneyCents',
    todaysMoneyCents: toCents(todaysMoney),
    nominalCents: toCents(nominal),
    cpiFactor,
    purchasingPowerLostPct: (1 - 1 / cpiFactor) * 100,
    openingBalanceCents: toCents(openingBalance),
    openingBalanceFvCents: toCents(openingFv),
    contributions: {
      count: n,
      firstCents: n > 0 ? toCents(plan.first) : 0,
      finalCents: toCents(finalPayment),
      realValueOfFinalCents: toCents(realValueOfFinal),
      totalNominalCents: toCents(totalNominal),
      totalTodaysMoneyCents: toCents(totalTodaysMoney),
      futureValueCents: toCents(contributionsFv),
    },
    reading: describeReading(plan, rates.inflationAnnual),
    timing,
    term: { termYears, periodsPerYear, periods: n },
    rates,
    exact: {
      nominal,
      todaysMoney,
      openingFv,
      contributionsFv,
      totalNominal,
      totalTodaysMoney,
      firstPayment: plan.first,
      finalPayment,
      realValueOfFinal,
    },
  };
}

/**
 * Both readings of "R20,000 a month", computed and returned together.
 *
 * This is the function a UI should call first. It does not decide the fork; it
 * makes the fork visible. `inflationLinked` escalates at EXACTLY the inflation
 * rate supplied — which is the reading "R20,000 in today's money" actually
 * means — and `escalationFrequency` still has to be stated, because annual and
 * per-period steps are different products and differ by 2.457% over 20 years.
 */
export function contributionFork(input = {}) {
  const { escalationFrequency, escalation, cashflow, ...rest } = input;
  if (escalation !== undefined && escalation !== rest.inflation) {
    // Silently ignoring it would be worse: the caller asked for a fork between
    // two specific readings and would get one of a different pair.
    throw new ContributionInputError(
      'the second leg of the fork is inflation-linked by definition, so it escalates at exactly ' +
      'the inflation rate you supplied — a contribution that escalates at some other rate (a ' +
      'fixed 5% or 10% debit-order increase, say) is a third reading, and accumulate() prices it',
      { escalation, inflation: rest.inflation }
    );
  }
  if (cashflow !== undefined) {
    throw new ContributionInputError(
      'the fork exists to avoid choosing a cashflow shape, so it does not take one — call ' +
      'accumulate() when the reading is already settled',
      { cashflow }
    );
  }
  const levelNominal = accumulate({ ...rest, cashflow: LEVEL_NOMINAL });
  const inflationLinked = accumulate({
    ...rest,
    cashflow: ESCALATING,
    escalation: rest.inflation,
    escalationFrequency,
  });

  const todayGap = inflationLinked.todaysMoneyCents - levelNominal.todaysMoneyCents;
  return {
    levelNominal,
    inflationLinked,
    difference: {
      todaysMoneyCents: todayGap,
      nominalCents: inflationLinked.nominalCents - levelNominal.nominalCents,
      todaysMoneyPct: levelNominal.todaysMoneyCents === 0
        ? null
        : (todayGap / levelNominal.todaysMoneyCents) * 100,
      contributedNominalCents:
        inflationLinked.contributions.totalNominalCents -
        levelNominal.contributions.totalNominalCents,
    },
    note:
      'both of these are honest readings of the same sentence: one keeps the debit order fixed ' +
      'in rands, the other keeps it fixed in buying power. They are different plans and they ' +
      'cost different amounts, so the choice belongs to the person paying.',
  };
}

/**
 * Year-by-year path, in integer cents, for charting — nominal and real.
 *
 * RECONCILIATION. Each row's growth is the RESIDUAL of the row:
 *
 *     growth = closing - opening - contributions
 *
 * so opening + contributions + growth === closing exactly, every row, on
 * integers, with no tolerance — and the last row's closing is exactly the
 * headline from accumulate(). Balances come from the closed form and are
 * rounded once each; nothing is re-derived from a previously rounded balance,
 * so there is no drift to accumulate.
 *
 * THE CONTRIBUTION COLUMN NEEDS NO RESIDUE SWEEP, and this used to carry one.
 * Each row's figure is toCents(contributedTo(k)) - toCents(contributedTo(k-1)),
 * so the column telescopes: it sums to toCents(contributedTo(n)) exactly, and
 * because `marks` always ends at n and contributedTo(n) is the very expression
 * accumulate() rounds into contributions.totalNominalCents, that sum IS the
 * total. The sweep was therefore dead by construction — `residueCents` was
 * provably 0 and `absorbsResidue: true` labelled a row for absorbing nothing.
 * What replaced it is an assertion, because a non-zero residue would not be a
 * rounding artefact to spread quietly: it would mean this function's plan had
 * drifted from accumulate's, and that is a bug to surface, not to absorb.
 *
 * Growth here is NET of the fee, because the fee lives inside the net rate.
 * decomposeOutcome() is where the fee is pulled back out and shown separately.
 */
export function accumulationPath(input = {}) {
  const summary = accumulate(input);
  const { periodsPerYear, periods: n } = summary.term;
  const {
    openingBalance = 0,
    contribution = 0,
    timing,
    inflation,
  } = input;

  const plan = {
    first: contribution,
    shape: summary.reading.shape,
    escalation: summary.reading.escalation,
    stepRate: summary.reading.escalationPerStep,
    escalationFrequency: summary.reading.escalationFrequency,
    periodsPerYear,
    timing,
  };
  const i = summary.rates.netPeriodRate;

  const balanceAt = (k) => fvLump(openingBalance, i, k) + contributionsValueAt(k, i, plan);
  const contributedTo = (k) => contributionsValueAt(k, 0, plan);

  // Year boundaries, plus a final stub row when the term is not whole years.
  const marks = [];
  for (let k = periodsPerYear; k <= n; k += periodsPerYear) marks.push(k);
  if (marks.length === 0 || marks[marks.length - 1] !== n) marks.push(n);

  const openingCents = toCents(openingBalance);
  const rows = [];
  let prevPeriod = 0;
  let prevBalanceCents = openingCents;
  let prevContributedCents = 0;

  for (const k of marks) {
    if (k === 0) break;
    const closingCents = toCents(balanceAt(k));
    const cumulativeContributedCents = toCents(contributedTo(k));
    const rowContribCents = cumulativeContributedCents - prevContributedCents;
    const years = k / periodsPerYear;
    const cpi = accumulationFactor(summary.rates.inflationAnnual, years);
    rows.push({
      year: years,
      period: k,
      openingCents: prevBalanceCents,
      contributionsCents: rowContribCents,
      growthNetOfFeeCents: closingCents - prevBalanceCents - rowContribCents,
      closingCents,
      closingTodaysMoneyCents: toCents(balanceAt(k) / cpi),
      contributedToDateCents: cumulativeContributedCents,
      contributedToDateTodaysMoneyCents: toCents(
        contributionsValueAt(k, summary.rates.inflationPeriodRate, plan) / cpi
      ),
      cpiFactor: cpi,
      periodsInRow: k - prevPeriod,
    });
    prevPeriod = k;
    prevBalanceCents = closingCents;
    prevContributedCents = cumulativeContributedCents;
  }

  // The telescoping identity, checked rather than assumed. See the note above:
  // this cannot fire on any input, so if it ever does, the two plans disagree
  // and every row in the table is suspect.
  if (rows.length > 0) {
    const residue = summary.contributions.totalNominalCents -
      sumCents(rows.map((r) => r.contributionsCents));
    if (residue !== 0) {
      throw new Error(
        `accumulationPath: the contribution column sums to ${residue} cents away from the total ` +
        'accumulate() reports. The column telescopes, so this cannot be a rounding artefact — ' +
        "the path's contribution plan has drifted from accumulate's."
      );
    }
  }

  const series = {
    years: [0, ...rows.map((r) => r.year)],
    nominalCents: [openingCents, ...rows.map((r) => r.closingCents)],
    todaysMoneyCents: [openingCents, ...rows.map((r) => r.closingTodaysMoneyCents)],
    contributedToDateCents: [0, ...rows.map((r) => r.contributedToDateCents)],
    contributedToDateTodaysMoneyCents: [0, ...rows.map((r) => r.contributedToDateTodaysMoneyCents)],
  };

  const closingCents = rows.length > 0 ? rows[rows.length - 1].closingCents : openingCents;
  return {
    rows,
    series,
    summary,
    reconciliation: {
      openingCents,
      totalContributionsCents: sumCents(rows.map((r) => r.contributionsCents)),
      totalGrowthNetOfFeeCents: sumCents(rows.map((r) => r.growthNetOfFeeCents)),
      closingCents,
      // opening + contributions + growth === closing, on integers, exactly.
      identity: 'openingCents + totalContributionsCents + totalGrowthNetOfFeeCents === closingCents',
    },
  };
}

/**
 * The final value, taken apart. The "analysis of change" a reviewer asks for
 * when a projection is the deliverable.
 *
 * Four parts that sum EXACTLY to the value the same plan would have reached
 * with no fee at all:
 *
 *     openingBalance + contributions + growthNetOfFee + feeDrag = grossOutcome
 *
 * and then two more lines to the headline:
 *
 *     grossOutcome - feeDrag  = nominal
 *     nominal - inflationLoss = todaysMoney
 *
 * Growth and inflation loss are computed as residuals, which is what makes the
 * identities hold on integers rather than to within a rounding tolerance.
 *
 * ON THE FEE NUMBER. `feeDragFactor` is (1+r)^n / (1+r_net)^n — the ratio of
 * two accumulation factors over the same term, and nothing else. It is
 * arithmetic on the two rates the caller supplied. It is not a measurement of
 * what any fund charges, not a claim about what fees buy, and not evidence that
 * a cheaper fund would have returned r gross. Both rates are assumptions; this
 * only says what those assumptions imply.
 */
export function decomposeOutcome(input = {}) {
  const net = accumulate(input);
  const gross = accumulate({ ...input, annualFee: 0 });

  const openingCents = net.openingBalanceCents;
  const contributionsCents = net.contributions.totalNominalCents;
  const nominalCents = net.nominalCents;
  const grossOutcomeCents = gross.nominalCents;

  const growthNetOfFeeCents = nominalCents - openingCents - contributionsCents;
  const feeDragCents = grossOutcomeCents - nominalCents;
  const todaysMoneyCents = net.todaysMoneyCents;
  const inflationLossCents = nominalCents - todaysMoneyCents;

  const n = net.term.periods;
  const feeDragFactor =
    accumulationFactor(net.rates.grossPeriodRate, n) /
    accumulationFactor(net.rates.netPeriodRate, n);

  return {
    headline: 'todaysMoneyCents',
    todaysMoneyCents,
    nominalCents,
    grossOfFeeOutcomeCents: grossOutcomeCents,
    parts: {
      openingBalanceCents: openingCents,
      contributionsCents,
      growthNetOfFeeCents,
      feeDragCents,
    },
    inflationLossCents,
    identities: {
      partsSumToGross:
        'openingBalanceCents + contributionsCents + growthNetOfFeeCents + feeDragCents === grossOfFeeOutcomeCents',
      grossToNominal: 'grossOfFeeOutcomeCents - feeDragCents === nominalCents',
      nominalToToday: 'nominalCents - inflationLossCents === todaysMoneyCents',
    },
    fee: {
      annualFeeRate: net.rates.annualFee,
      grossAnnualEffective: net.rates.grossAnnualEffective,
      netAnnualEffective: net.rates.netAnnualEffective,
      levyBasis: net.rates.feeLevyBasis,
      dragFactor: feeDragFactor,
      dragFactorFormula: '(1+r)^n / (1+r_net)^n, with r and r_net the per-period gross and net rates',
      shareOfGrossOutcomePct: grossOutcomeCents === 0 ? null : (feeDragCents / grossOutcomeCents) * 100,
      note:
        'this is arithmetic on the two rates supplied, and nothing more: the ratio of two ' +
        'accumulation factors over the same term. It is not a claim about what any fund charges, ' +
        'what any fund earns, or what a fee buys. Both rates are assumptions about the future.',
    },
    net,
    grossOfFee: gross,
  };
}

/** Shared by the two inversions: put the target on a nominal footing, or refuse. */
function resolveTarget({ target, targetBasis, inflation, termYears }) {
  requireFinite(target, 'target');
  if (target <= 0) {
    throw new ContributionInputError('a target of zero or less is not a savings goal', { target });
  }
  if (targetBasis !== TARGET_NOMINAL && targetBasis !== TARGET_TODAYS_MONEY) {
    throw new ContributionInputError(
      `targetBasis must be stated explicitly as '${TARGET_TODAYS_MONEY}' (what the pot should buy, ` +
      `in today's prices) or '${TARGET_NOMINAL}' (the rand figure at maturity). At 5.5% over 20 ` +
      'years the two differ by a factor of 2.92, so the basis is not a formatting detail.',
      { targetBasis }
    );
  }
  requireRate(inflation, 'inflation');
  const cpiFactor = accumulationFactor(inflation, termYears);
  const nominal = targetBasis === TARGET_TODAYS_MONEY ? target * cpiFactor : target;
  // Refuse early rather than solving happily and blowing up on the way out.
  // Past this size a rand figure is no longer an exact number of cents, and an
  // answer that cannot be stated to the cent is not an answer this app gives.
  if (!Number.isFinite(nominal) || nominal * 100 > MAX_SAFE_CENTS) {
    throw new ContributionInputError(
      'that target is larger than any amount this calculator can state to the cent (about ' +
      'R90 trillion), which almost always means a units mistake rather than a plan',
      { target, targetBasis, nominal }
    );
  }
  return { nominal, todaysMoney: nominal / cpiFactor, cpiFactor, basis: targetBasis };
}

/**
 * What must I put away each period to hit a target?
 *
 * The target may be given in today's money — which is usually what a person
 * means by "I want R5 million" — and is inflated to a maturity figure first.
 *
 * ROUNDING HAS A DIRECTION HERE. The required contribution is rounded UP, never
 * to nearest: a contribution rounded down misses the target, and missing it is
 * not a rounding error to the person who ends up short. Both the cent and the
 * whole-rand ceiling are returned, and `achievedCents` says where the rounded
 * figure actually lands so the overshoot is visible rather than implied.
 *
 * A `contribution` is REFUSED rather than ignored: it is the answer, so
 * supplying one is a contradiction, and the object a caller most naturally
 * reuses here is the one they passed to accumulate() — which carries exactly
 * that field.
 */
export function requiredContribution(input = {}) {
  const {
    target,
    targetBasis,
    contribution,
    openingBalance = 0,
    cashflow,
    escalation,
    escalationFrequency,
    termYears,
    periodsPerYear = 12,
    grossReturn,
    inflation,
    annualFee = 0,
    timing,
  } = input;

  if (contribution !== undefined) {
    throw new ContributionInputError(
      'you are asking what contribution is needed, so a contribution is not an input — this ' +
      'function solves for the figure you supplied, and answering anyway would return a number ' +
      'that silently contradicts one of its own arguments. Drop it, or call accumulate() to see ' +
      'where that contribution actually lands',
      { contribution, target }
    );
  }
  requireFinite(openingBalance, 'openingBalance');
  requireTiming(timing);
  const n = requirePeriodCount(termYears, periodsPerYear);
  const shapeSpec = requireCashflow(cashflow, escalation, escalationFrequency, periodsPerYear);
  const rates = deriveRates({ grossReturn, annualFee, inflation, periodsPerYear });
  const resolved = resolveTarget({ target, targetBasis, inflation, termYears });

  const plan = {
    first: 1, // the factor is linear in the first payment, so solve on a unit stream
    shape: shapeSpec.shape,
    escalation: shapeSpec.escalation,
    stepRate: shapeSpec.stepRate,
    escalationFrequency: shapeSpec.escalationFrequency,
    periodsPerYear,
    timing,
  };

  const openingFv = fvLump(openingBalance, rates.netPeriodRate, n);
  const shortfall = resolved.nominal - openingFv;

  if (shortfall <= 0) {
    return {
      alreadyMet: true,
      requiredFirstCents: 0,
      requiredFirstWholeRandCents: 0,
      requiredFinalCents: 0,
      surplusCents: toCents(-shortfall),
      openingBalanceFvCents: toCents(openingFv),
      shortfallCents: 0,
      target: {
        nominalCents: toCents(resolved.nominal),
        todaysMoneyCents: toCents(resolved.todaysMoney),
        basis: resolved.basis,
        cpiFactor: resolved.cpiFactor,
      },
      reading: describeReading(plan, rates.inflationAnnual),
      timing,
      term: { termYears, periodsPerYear, periods: n },
      rates,
      reason:
        'the opening balance alone already reaches the target over this term at this return, so ' +
        'no further contribution is needed',
    };
  }

  const unitFactor = contributionsValueAt(n, rates.netPeriodRate, plan);
  if (!(unitFactor > 0)) {
    throw new UnreachableTargetError(
      n === 0
        ? 'a term of zero periods holds no contributions, so no contribution can close the gap'
        : 'at this return a contribution stream accumulates to nothing or less, so no positive ' +
          'contribution reaches the target',
      { n, unitFactor, shortfall }
    );
  }

  const exactFirst = shortfall / unitFactor;
  const requiredFirstCents = ceilCents(exactFirst * 100);
  // Derived from the CENT figure, never from the float a second time. Rounding
  // the raw value up again used a 1e-9 tolerance in RANDS where ceilCents uses
  // 1e-9 in CENTS — a hundredfold difference in the same units, and any exact
  // figure sitting between 1e-11 and 1e-9 rands above a whole rand fell in the
  // gap and came back with a whole-rand "ceiling" a cent BELOW the cent figure
  // it is supposed to sit at or above. Deriving it makes wholeRand >= cent true
  // by construction and leaves exactly one epsilon in the function.
  const requiredFirstWholeRandCents = Math.ceil(requiredFirstCents / 100) * 100;
  const achievedPlan = { ...plan, first: requiredFirstCents / 100 };

  return {
    alreadyMet: false,
    requiredFirstCents,
    requiredFirstWholeRandCents,
    requiredFinalCents: toCents(paymentAt(n, achievedPlan)),
    openingBalanceFvCents: toCents(openingFv),
    shortfallCents: toCents(shortfall),
    totalContributedNominalCents: toCents(contributionsValueAt(n, 0, achievedPlan)),
    achievedCents: toCents(openingFv + contributionsValueAt(n, rates.netPeriodRate, achievedPlan)),
    target: {
      nominalCents: toCents(resolved.nominal),
      todaysMoneyCents: toCents(resolved.todaysMoney),
      basis: resolved.basis,
      cpiFactor: resolved.cpiFactor,
    },
    reading: describeReading(plan, rates.inflationAnnual),
    timing,
    term: { termYears, periodsPerYear, periods: n },
    rates,
    rounding: 'the required contribution is rounded UP; rounding it down would miss the target',
    exact: { firstPayment: exactFirst, unitFactor, shortfall },
  };
}

/**
 * What return would it take to hit the target, given this contribution plan?
 *
 * Solved by bisection over the annual effective NET rate (solve.js), because a
 * root finder that returns a plausible wrong rate is the failure that costs
 * money, and bisection cannot do that — it converges or it throws.
 *
 * THE FLOOR IS GATED ON TIMING, and it is the floor of the SEARCH, not the
 * limit of the algebra. Both halves of that sentence matter.
 *
 * In the limit, as the rate falls towards -100%, the two timings do differ:
 * under ARREAR the final contribution lands at the very end and never grows,
 * so the pot tends to that one payment; under ADVANCE even the last payment is
 * multiplied by (1+r), so the limit is zero. A guard written for one timing and
 * applied to both rejects valid input under the other.
 *
 * But nothing here searches to -100%. solveRate() stops at SOLVE_LO = -99.99%
 * a year, which is -53.58% a MONTH — nowhere near the limit, and at that rate
 * the pot is still a geometric series rather than a single payment. On the
 * headline case (R20,000/month, 240 months, level) the real floors are
 *
 *     ARREAR   R37,324.50        ADVANCE   R17,324.50   (= arrear x (1+i))
 *
 * against the R20,000 and R0 the limit argument gives. This function used to
 * report those limit figures, which was wrong in both directions at once: it
 * accepted arrear targets between R20,000 and R37,324.50 and then failed them
 * in the solver with a generic message, and it told every refused arrear caller
 * that advance timing would reach the same target — false for anything under
 * R17,324.50, i.e. for 87% of the interval in which the refusal fired.
 *
 * So both floors are computed, from the same bound the solver searches, and the
 * "try advance instead" sentence is only said when advance actually reaches it.
 *
 * ALL OF THAT NEEDS EVERY CASHFLOW TO BE NON-NEGATIVE. A negative opening
 * balance or negative contributions make the pot rise and then fall (or fall
 * and then rise) with the return, so the worst return searched is not the
 * smallest pot, and there can be two returns that hit the same target. Those
 * plans go to solveMixedSignPlan(), which finds every root and refuses the
 * ambiguous case instead of picking one; their result carries null floors.
 *
 * A `grossReturn` is REFUSED rather than ignored: it is the answer.
 */
export function requiredReturn(input = {}) {
  const {
    target,
    targetBasis,
    grossReturn,
    openingBalance = 0,
    contribution = 0,
    cashflow,
    escalation,
    escalationFrequency,
    termYears,
    periodsPerYear = 12,
    inflation,
    annualFee = 0,
    timing,
  } = input;

  if (grossReturn !== undefined) {
    throw new ContributionInputError(
      'you are asking what return is needed, so a return is not an input — this function solves ' +
      'for the figure you supplied, and answering anyway would return a rate that silently ' +
      'contradicts one of its own arguments. Drop it, or call accumulate() to see where that ' +
      'return actually lands',
      { grossReturn, target }
    );
  }
  requireFinite(openingBalance, 'openingBalance');
  requireFinite(contribution, 'contribution');
  requireTiming(timing);
  // Same guards, same errors, as the three entry points that go through
  // deriveRates(). This one has no rate to derive, which is exactly how it
  // drifted into answering these two inputs with a different error type.
  requireInflation(inflation);
  requireFeeRate(annualFee);
  const n = requirePeriodCount(termYears, periodsPerYear);
  const shapeSpec = requireCashflow(cashflow, escalation, escalationFrequency, periodsPerYear);
  const resolved = resolveTarget({ target, targetBasis, inflation, termYears });

  const plan = {
    first: contribution,
    shape: shapeSpec.shape,
    escalation: shapeSpec.escalation,
    stepRate: shapeSpec.stepRate,
    escalationFrequency: shapeSpec.escalationFrequency,
    periodsPerYear,
    timing,
  };

  if (n === 0) {
    throw new UnreachableTargetError(
      'over a term of zero periods nothing compounds, so no return changes the answer',
      { n }
    );
  }
  if (contribution === 0 && openingBalance <= 0) {
    throw new UnreachableTargetError(
      'with no opening balance and no contributions there is nothing for a return to act on',
      { openingBalance, contribution }
    );
  }

  // Solve on the annual effective NET rate: it is the rate a person can compare
  // against a fund fact sheet, and it keeps the fee conversion in one place.
  const valueAt = (netAnnual, atTiming = timing) => {
    const iP = perPeriod(annualEffective(netAnnual), periodsPerYear);
    return fvLump(openingBalance, iP, n) +
      contributionsValueAt(n, iP, atTiming === timing ? plan : { ...plan, timing: atTiming });
  };

  // Everything from here to the solve assumes the pot rises with the return,
  // which holds only when no cashflow is negative. With a debt to outrun or
  // withdrawals to fund, the worst return searched is not the smallest pot, and
  // a floor taken there refused targets that were reachable with a figure that
  // was false. Those plans are solved piecewise instead.
  if (!(openingBalance >= 0 && contribution >= 0)) {
    const net = solveMixedSignPlan(valueAt, resolved.nominal, contribution);
    return requiredReturnResult({
      netAnnualEffective: net, annualFee, inflation, periodsPerYear, resolved, plan, timing, termYears, n,
      floorNominalCents: null,
      advanceFloorNominalCents: null,
      floorBasis:
        'none: the opening balance and the contributions have opposite signs, so the pot is not ' +
        'monotone in the return and no single floor exists; the return reported is the only one ' +
        'in the searched range that reaches the target',
    });
  }

  // The floor is what this plan is worth at the WORST return searched — the
  // same bound the solver is about to use, so the two cannot disagree.
  const floor = valueAt(SOLVE_LO);
  const advanceFloor = timing === ARREAR ? valueAt(SOLVE_LO, ADVANCE) : floor;
  const loPct = `${(SOLVE_LO * 100).toFixed(2)}%`;
  const hiPct = `${(SOLVE_HI * 100).toFixed(0)}%`;

  if (resolved.nominal < floor) {
    // Only say advance would help when advance would in fact help. The old
    // message said it unconditionally, and below the advance floor that is
    // advice to make a second call that throws.
    const advanceReaches = timing === ARREAR && resolved.nominal >= advanceFloor;
    throw new UnreachableTargetError(
      timing === ARREAR
        ? 'contributions paid at the end of each period arrive with the least time to grow — the ' +
          `last one gets none at all — so over the returns this solver searches (down to ${loPct} ` +
          `a year) the pot cannot come to less than ${randsForMessage(floor)}. This target is below ` +
          'that, and no return in that range reaches it.' +
          (advanceReaches
            ? ' (Paid at the start of the period instead, the same target would be reachable: ' +
              `that floor is ${randsForMessage(advanceFloor)}.)`
            : ' Paying at the start of each period would not help either — that floor is ' +
              `${randsForMessage(advanceFloor)}, still above this target.`)
        : 'contributions paid at the start of each period all earn at least one period of return, ' +
          `so over the returns this solver searches (down to ${loPct} a year) the pot cannot come ` +
          `to less than ${randsForMessage(floor)}. This target is below that, and no return in ` +
          `that ` +
          'range reaches it.',
      {
        targetNominal: resolved.nominal,
        floorNominal: floor,
        advanceFloorNominal: advanceFloor,
        searchedFrom: SOLVE_LO,
        timing,
      }
    );
  }

  let netAnnualEffective;
  try {
    netAnnualEffective = solveRate((r) => valueAt(r) - resolved.nominal, {
      guess: 0.08,
      lo: SOLVE_LO,
      hi: SOLVE_HI,
    });
  } catch (err) {
    if (err instanceof NoSolutionError) {
      throw new UnreachableTargetError(
        `no return between ${loPct} and +${hiPct} a year turns this plan into this target — the ` +
        'honest levers are a bigger contribution, a longer term, or a smaller target',
        { target: resolved.nominal, detail: err.detail }
      );
    }
    throw err;
  }

  return requiredReturnResult({
    netAnnualEffective, annualFee, inflation, periodsPerYear, resolved, plan, timing, termYears, n,
    // Named for what it is. It was `floorPaymentCents` while it held one
    // payment under arrear and a hardcoded zero under advance; it is a pot
    // value at a stated rate, and under neither timing is it a payment.
    floorNominalCents: toCents(floor),
    advanceFloorNominalCents: toCents(advanceFloor),
    floorBasis:
      `the smallest pot this plan produces at the worst return searched (${loPct} a year net); ` +
      'a target below it is refused rather than solved',
  });
}

/** One result shape for requiredReturn(), whichever route found the rate. */
function requiredReturnResult({
  netAnnualEffective, annualFee, inflation, periodsPerYear, resolved, plan, timing, termYears, n,
  floorNominalCents, advanceFloorNominalCents, floorBasis,
}) {
  // Invert the annual netting to report the number a fact sheet would quote.
  // (1+net) = (1+gross)(1-f)  =>  gross = (1+net)/(1-f) - 1.
  const grossAnnualEffective = (1 + netAnnualEffective) / (1 - annualFee) - 1;

  return {
    requiredNetAnnualEffective: netAnnualEffective,
    requiredGrossAnnualEffective: grossAnnualEffective,
    requiredNetPeriodRate: perPeriod(annualEffective(netAnnualEffective), periodsPerYear),
    requiredRealAnnualEffective: realFromNominal(netAnnualEffective, inflation),
    annualFee,
    feeLevyBasis: 'annual_on_assets',
    target: {
      nominalCents: toCents(resolved.nominal),
      todaysMoneyCents: toCents(resolved.todaysMoney),
      basis: resolved.basis,
      cpiFactor: resolved.cpiFactor,
    },
    reading: describeReading(plan, inflation),
    timing,
    term: { termYears, periodsPerYear, periods: n },
    floorNominalCents,
    advanceFloorNominalCents,
    floorBasis,
    note:
      'a required return is what the arithmetic demands, not what a market supplies. Compare the ' +
      'gross figure against a fund fact sheet, and read a high one as a statement about the ' +
      'target rather than about any investment.',
  };
}
