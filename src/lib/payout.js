// Payout: turning a pot into an income, and answering the whole question in one call.
//
// THE QUESTION THIS MODULE EXISTS FOR:
//   "if I have x lumpsum today, and I contribute X per month for the next 20
//    years, what will the monthly payout be"
//
// THE DEFECT THIS MODULE IS DESIGNED AROUND: A PAYOUT WITH NO TERM IS NOT AN
// ANSWER. "R19,654.91 a month" for how long? To 85? To 95? For life? Those are
// different products and they differ by roughly 1.6x on the same pot. So every
// headline function here takes an explicit `basis` and RETURNS THAT BASIS
// INSIDE THE RESULT OBJECT, where it cannot be separated from the number by a
// screenshot:
//
//   'fixed-term' — level income for exactly N years, capital exhausted at the
//                  end. A planning horizon, NOT a mortality forecast.
//   'preserve'   — income equals the real return only; capital keeps its
//                  purchasing power indefinitely. Refuses at a non-positive
//                  real return, because there is nothing to live on.
//   'life'       — life-contingent, priced on a DECLARED ILLUSTRATIVE mortality
//                  basis supplied by the caller. The basis travels inside the
//                  returned object. We never present this as an insurer's quote.
//
// REAL VERSUS NOMINAL IS LABELLED BY CASHFLOW, NEVER BY RATE. "R20,000 a month,
// level in rands" and "R20,000 a month rising with CPI" are different cashflows,
// and an implementer who reads "discount at the real rate" and applies it to a
// flat stream has silently changed the question. Here there is exactly one
// decumulation formula: a stream escalating at `e` a year, valued at the net
// NOMINAL rate. Setting e = 0 gives level-nominal; e = inflation gives
// level-real; e = 0.75 * inflation gives the 75%-of-CPI pension that is common
// in South Africa and is NEITHER of the other two. The modified rate is
// j = (1+i)/(1+e) - 1 with the ACTUAL escalation — never i minus e, and never
// "escalating therefore discount at a real rate", which is true only in the one
// special case e = inflation.
//
// FEES ARE NETTED ANNUALLY, THEN CONVERTED. i_net = (1+i)(1-f) - 1 on the ANNUAL
// rate, via rates.netOfFee, and only then perPeriod(). The tempting shorthand
// (1+i)(1-f/12)-1 is dimensionally wrong: it charges a twelfth of the annual fee
// against a full year of growth.
//
// EVERY FIGURE HERE IS PRE-TAX. Living-annuity income is taxed as income at
// marginal rates and lump sums use a separate table; modelling either without
// verified brackets would manufacture exactly the false precision this library
// exists to avoid. `preTax: true` is stamped on every result and every result
// carries a `caveats` array of plain-English strings for the UI to render.
//
// NOTHING STATUTORY IS HARDCODED HERE. The living-annuity drawdown band, the
// replacement-ratio convention and any "typical" assumption are inputs carrying
// their own provenance, supplied from assumptions.js. Where one is absent this
// module reports the raw number and withholds the verdict, rather than
// inventing the limit it would be judged against.

import { toCents, fromCents, requireFinite, requireRate } from './money.js';
import { annualEffective, toEffectiveAnnual, perPeriod, netOfFee, realFromNominal, nominalFromReal, nominalFromEffective } from './rates.js';
import { ARREAR, ADVANCE, accumulationFactor, discountFactor, annuityPvFactor, annuityFvFactor, fvGrowingAnnuity } from './tvm.js';
import { solveRate, NoSolutionError } from './solve.js';

export { ARREAR, ADVANCE, NoSolutionError };

/** Payment bases. The term is part of the answer, so it is part of the input. */
export const PAYOUT_BASIS = Object.freeze({
  FIXED_TERM: 'fixed-term',
  PRESERVE: 'preserve',
  LIFE: 'life',
});

/** How often the income steps up. Real products step annually; the clean identity is monthly. */
export const ESCALATION_FREQUENCY = Object.freeze({ MONTHLY: 'monthly', ANNUAL: 'annual' });

const MONTHS_PER_YEAR = 12;

/**
 * Thrown when the inputs cannot support an answer.
 *
 * `.reason` is written for a human to read on screen. An area with no verdict
 * is a fact about our data; a fabricated verdict is a fact about nothing, and
 * a refusal that explains itself buys more trust than a default ever does.
 */
export class PayoutRefusal extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'PayoutRefusal';
    this.reason = reason;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// Boundary helpers
// ---------------------------------------------------------------------------

/**
 * Money leaving this module is an integer number of cents. `rands` is carried
 * alongside purely as the exact decimal of those cents — it is derived from
 * `cents`, never the other way round, so the two can never disagree.
 */
function money(rands) {
  const cents = toCents(rands);
  return Object.freeze({ cents, rands: fromCents(cents) });
}

/**
 * Split a total into parts that add up to it EXACTLY in integer cents.
 *
 * Rounding each part from its own float and printing the parts beside the total
 * is how a breakdown comes to be off by a cent: each column is right to within
 * half a cent and the column SUM is not, so R587,822.27 + R12,819,741.28 is
 * displayed against a total of R13,407,563.54. On a sweep of 4,000 plausible
 * inputs a quarter of them failed to reconcile.
 *
 * The total is rounded once and is authoritative; the residue goes to the
 * LARGEST part, where a cent is proportionally smallest and can never flip a
 * sign or a zero.
 */
function splitToCents(total, parts) {
  const totalCents = toCents(total);
  const cents = parts.map((p) => toCents(p));
  const residue = totalCents - cents.reduce((a, b) => a + b, 0);
  if (residue !== 0) {
    let largest = 0;
    for (let k = 1; k < cents.length; k++) {
      if (Math.abs(cents[k]) > Math.abs(cents[largest])) largest = k;
    }
    cents[largest] += residue;
  }
  return {
    total: Object.freeze({ cents: totalCents, rands: fromCents(totalCents) }),
    parts: cents.map((c) => Object.freeze({ cents: c, rands: fromCents(c) })),
  };
}

function requireTiming(timing, name = 'timing') {
  if (timing !== ARREAR && timing !== ADVANCE) {
    throw new PayoutRefusal(
      `${name} must be stated explicitly as '${ADVANCE}' (paid at the start of the month, ` +
      `which is how pension and living-annuity income actually arrives) or '${ARREAR}' ` +
      `(paid at the end). The two differ by one month's interest and there is no safe default.`,
      { [name]: timing }
    );
  }
  return timing;
}

/**
 * Years to whole months, refusing rather than truncating.
 *
 * 20.05 years is 240.6 months. Silently flooring that loses a payment and
 * breaks every round-trip; silently rounding it answers a question the user did
 * not ask. So it is rejected, with the two nearest legal values named.
 */
export function monthsFromYears(years, name = 'years') {
  requireFinite(years, name);
  if (years < 0) throw new PayoutRefusal(`${name} cannot be negative`, { [name]: years });
  const months = years * MONTHS_PER_YEAR;
  const whole = Math.round(months);
  if (Math.abs(months - whole) > 1e-9) {
    throw new PayoutRefusal(
      `${name} of ${years} is ${months} months, which is not a whole number of monthly ` +
      `payments. Use ${(Math.floor(months) / MONTHS_PER_YEAR)} or ` +
      `${(Math.ceil(months) / MONTHS_PER_YEAR)} years instead.`,
      { [name]: years, months }
    );
  }
  return whole;
}

function requireWholeYears(years, name) {
  requireFinite(years, name);
  if (!Number.isInteger(years)) {
    throw new PayoutRefusal(
      `annual escalation steps on the anniversary, so ${name} must be a whole number of ` +
      `years (got ${years}). Switch to monthly escalation for a part-year term.`,
      { [name]: years }
    );
  }
  return years;
}

function requireTagged(rate, name) {
  if (!rate || typeof rate !== 'object' || typeof rate.value !== 'number') {
    throw new PayoutRefusal(
      `${name} must be a tagged annual rate from rates.annualEffective() or ` +
      `rates.annualNominal(). A bare number is ambiguous: "9% a year" effective and ` +
      `"9% a year compounded monthly" differ by 38 basis points, which is R580,000 over ` +
      `20 years on R20,000 a month.`,
      { [name]: rate }
    );
  }
  return rate;
}

/**
 * The pair of annual effective rates a decumulation needs, net of fees.
 *
 * `returnBasis` says which one the caller supplied. Both come back, because the
 * cashflow is nominal and the meaning is real, and every honest output in this
 * module quotes both.
 */
export function netAnnualRates({ returnRate, returnBasis, annualFee = 0, inflation }) {
  requireTagged(returnRate, 'returnRate');
  requireRate(inflation, 'inflation');
  requireFinite(annualFee, 'annualFee');
  if (returnBasis !== 'nominal' && returnBasis !== 'real') {
    throw new PayoutRefusal(
      `returnBasis must be 'nominal' (a return quoted in rands, the usual case) or 'real' ` +
      `(a return already net of inflation). Guessing this wrong moves the answer by the ` +
      `whole inflation rate.`,
      { returnBasis }
    );
  }
  // Fee first, on the ANNUAL rate. Order against the Fisher conversion does not
  // matter — (1+r)(1-f)(1+pi) is commutative — but the fee must never meet a
  // monthly rate, which is the error worth a factor of twelve.
  const suppliedNet = netOfFee(toEffectiveAnnual(returnRate), annualFee);
  const nominalAnnual = returnBasis === 'nominal'
    ? suppliedNet
    : nominalFromReal(suppliedNet, inflation);
  const realAnnual = returnBasis === 'real'
    ? suppliedNet
    : realFromNominal(suppliedNet, inflation);
  return { nominalAnnual, realAnnual, inflation, annualFee };
}

/**
 * The modified annual rate j at which a stream escalating at `e` is valued.
 *
 * j = (1+i)/(1+e) - 1 with the ACTUAL escalation. This is correction (h) in one
 * line: "escalating implies discount at a real rate" holds only when e equals
 * inflation. A pension rising at 75% of CPI is neither nominal nor real, and
 * subtracting e from i is wrong for all three.
 */
function modifiedAnnualRate({ nominalAnnual, realAnnual, inflation, escalation }) {
  // When escalation is exactly inflation the modified rate IS the real rate, by
  // Fisher. Taking it directly rather than through the round trip avoids a few
  // ulps of drift on the one case users check by hand.
  if (escalation === inflation) return realAnnual;
  if (escalation <= -1) {
    throw new PayoutRefusal('an escalation of -100% or worse leaves no income to value', { escalation });
  }
  return (1 + nominalAnnual) / (1 + escalation) - 1;
}

// ---------------------------------------------------------------------------
// The escalating-income annuity factor — the single decumulation primitive
// ---------------------------------------------------------------------------

/**
 * PV at the retirement point of R1 as the FIRST monthly payment, for a stream
 * escalating at `escalation` a year.
 *
 * INDEX CONVENTION, written where nobody can miss it: PAYMENT t IS
 * pmt1 * (1 + e)^((t-1)/12) UNDER MONTHLY ESCALATION, and
 * pmt1 * (1 + e)^(k-1) THROUGHOUT POLICY YEAR k UNDER ANNUAL ESCALATION.
 * The first payment is EXACTLY pmt1 in both. It is not pmt1*(1+e).
 *
 * That convention is load-bearing and not cosmetic: the deflated-stream
 * identity picks up a (1+g) divisor under the other convention and not under
 * this one, and the resulting ~0.45% gap looks exactly like a rounding problem
 * while being nothing of the sort.
 *
 * MONTHLY versus ANNUAL escalation is a real 2.5%-scale difference, not a
 * refinement. Real products step on the policy anniversary; the clean identity
 * with a level real annuity needs monthly steps. Neither is a default here.
 */
export function escalatingAnnuityPvFactor({
  nominalAnnual,
  escalation,
  months,
  timing,
  escalationFrequency,
  inflation,
  realAnnual,
}) {
  requireTiming(timing);
  // The triple (nominalAnnual, realAnnual, inflation) is NOT three free
  // parameters — Fisher ties them together. This function uses realAnnual for
  // the discount on the escalation === inflation path and nominalAnnual for the
  // advance carry-forward, so an inconsistent triple yields a factor built half
  // out of one rate and half out of the other, with no symptom: 9% nominal
  // against a realAnnual of -50% returns a factor eighty million times too
  // large. Internal callers always pass a consistent triple from
  // netAnnualRates(); this is exported, so the invariant is enforced rather
  // than assumed.
  requireRate(nominalAnnual, 'nominalAnnual');
  requireRate(inflation, 'inflation');
  requireRate(realAnnual, 'realAnnual');
  const impliedReal = (1 + nominalAnnual) / (1 + inflation) - 1;
  if (Math.abs(impliedReal - realAnnual) > 1e-12) {
    throw new PayoutRefusal(
      `nominalAnnual, realAnnual and inflation must satisfy Fisher exactly: ` +
      `(1+${nominalAnnual})/(1+${inflation})-1 is ${impliedReal}, but realAnnual was ` +
      `${realAnnual}. Build the pair with netAnnualRates() rather than supplying them ` +
      `separately — this factor uses one of them for the discount and the other for the ` +
      `advance carry-forward, so a mismatched pair silently prices a stream that does not exist.`,
      { nominalAnnual, realAnnual, inflation, impliedReal }
    );
  }
  const j = modifiedAnnualRate({ nominalAnnual, realAnnual, inflation, escalation });

  if (escalation === 0) {
    // No escalation: frequency is meaningless and both routes agree exactly.
    const iMonthly = perPeriod(annualEffective(nominalAnnual), MONTHS_PER_YEAR);
    return annuityPvFactor(iMonthly, months, timing);
  }

  if (escalationFrequency === ESCALATION_FREQUENCY.MONTHLY) {
    const jMonthly = perPeriod(annualEffective(j), MONTHS_PER_YEAR);
    const eMonthly = perPeriod(annualEffective(escalation), MONTHS_PER_YEAR);
    const iMonthly = perPeriod(annualEffective(nominalAnnual), MONTHS_PER_YEAR);
    // THE (1+g) DIVISOR, and why it is not a rounding fudge.
    //
    // a(j,n) is the factor for a stream whose payment at time t is (1+g)^t —
    // the escalation clock running from time 0. Our convention is that the
    // FIRST payment is exactly pmt1, i.e. payment t is (1+g)^(t-1). Under
    // arrear timing the first payment lands at time 1, so those two streams
    // differ by exactly one period of escalation and the factor must be
    // divided by (1+g) to match the convention we publish.
    //
    // Under advance timing the first payment lands at time 0 and the two
    // coincide, which is why omitting this divisor passes every begin-of-month
    // test and fails only in arrear — a 0.45%-scale error that looks exactly
    // like a rounding problem and is not. The advance form below is the same
    // expression carried forward one period, so there is one factor here, not
    // two that can drift apart.
    const base = annuityPvFactor(jMonthly, months, ARREAR) / (1 + eMonthly);
    return timing === ADVANCE ? base * (1 + iMonthly) : base;
  }

  if (escalationFrequency === ESCALATION_FREQUENCY.ANNUAL) {
    if (months % MONTHS_PER_YEAR !== 0) {
      throw new PayoutRefusal(
        `annual escalation steps on the anniversary, so the term must be a whole number of ` +
        `years (got ${months} months).`,
        { months }
      );
    }
    const years = months / MONTHS_PER_YEAR;
    const iMonthly = perPeriod(annualEffective(nominalAnnual), MONTHS_PER_YEAR);
    // Twelve level payments inside each policy year, then those year-blocks
    // discounted as an annuity-DUE at the modified annual rate j: block k is
    // worth (1+e)^(k-1) and lands (k-1) years out, so the due form is exact
    // rather than an approximation.
    return annuityPvFactor(iMonthly, MONTHS_PER_YEAR, timing) * annuityPvFactor(j, years, ADVANCE);
  }

  throw new PayoutRefusal(
    `escalationFrequency must be '${ESCALATION_FREQUENCY.MONTHLY}' or ` +
    `'${ESCALATION_FREQUENCY.ANNUAL}' whenever the income escalates. The two differ by about ` +
    `2.5% on a 30-year income, so there is no safe default.`,
    { escalationFrequency, escalation }
  );
}

/** Nominal amount of payment t (t = 1 is the first payment). */
function paymentAtMonth(first, escalation, escalationFrequency, t) {
  if (escalation === 0) return first;
  if (escalationFrequency === ESCALATION_FREQUENCY.ANNUAL) {
    const year = Math.floor((t - 1) / MONTHS_PER_YEAR); // 0-based policy year
    return first * Math.pow(1 + escalation, year);
  }
  return first * Math.pow(1 + escalation, (t - 1) / MONTHS_PER_YEAR);
}

/** Months elapsed from the retirement point to payment t, under the stated timing. */
function offsetMonths(t, timing) {
  return timing === ADVANCE ? t - 1 : t;
}

// ---------------------------------------------------------------------------
// Life-contingent basis — the factor is supplied, never invented here
// ---------------------------------------------------------------------------

/**
 * Wrap a life-annuity factor together with the mortality basis that produced
 * it, so the two cannot be separated downstream.
 *
 * WHY THIS TAKES A FACTOR INSTEAD OF IMPORTING life.js. The boundary the life
 * module draws is explicit: it ends at the annuity factor, and a mortality
 * factor must never leak into drawdown arithmetic. Injecting the factor keeps
 * that boundary visible in the type, lets this module be tested with an exact
 * factor and no mortality model at all, and — the part that matters — makes it
 * impossible for a life-contingent number to appear here without a declared
 * basis attached. The call the app should make is written up in the module
 * notes; the result of that call is what belongs in `factorPerAnnualRate`.
 *
 * `factorPerAnnualRate` is adue^(m)_x: the value of an ANNUAL RATE of 1 paid in
 * m instalments of 1/m. Two traps it is named after:
 *   - each instalment is 1/m, so monthly income = annualRate / m. Reading the
 *     factor as "per monthly payment" overstates income twelvefold.
 *   - a^(m) = adue^(m) - 1/m, NOT adue^(m) - 1. Subtracting a whole 1 from a
 *     monthly factor is out by a factor of twelve in the other direction.
 * Neither conversion happens here — supply the factor already on the timing you
 * want and say which it is.
 */
export function declareLifeAnnuityFactor({
  factorPerAnnualRate,
  paymentsPerYear = MONTHS_PER_YEAR,
  timing,
  interestAnnual,
  escalationAnnual = 0,
  guaranteeYears = 0,
  expenseLoading = 0,
  mortalityBasis,
  method,
}) {
  requireFinite(factorPerAnnualRate, 'factorPerAnnualRate');
  if (factorPerAnnualRate <= 0) {
    throw new PayoutRefusal('a life-annuity factor must be positive', { factorPerAnnualRate });
  }
  requireTiming(timing, 'life annuity timing');
  // m is a count of instalments a year, so it is a positive whole number or it
  // is nothing. Unvalidated it multiplies the quoted income by 1/m without ever
  // being questioned: 0.5 (a plausible slip for "semi-annual", which is 2)
  // quotes twenty-four times the income, 0 divides by zero and surfaces as a
  // raw RangeError out of toCents, and 12.7 quietly under-quotes.
  if (!Number.isInteger(paymentsPerYear) || paymentsPerYear < 1) {
    throw new PayoutRefusal(
      `paymentsPerYear must be a whole number of instalments a year, at least 1 (got ` +
      `${paymentsPerYear}). It is the divisor that turns the annual rate the factor values ` +
      `into one instalment, so a fractional or zero m multiplies the quoted income instead ` +
      `of dividing it — 0.5 for "semi-annual" quotes twenty-four times the true income.`,
      { paymentsPerYear }
    );
  }
  requireFinite(expenseLoading, 'expenseLoading');
  if (expenseLoading < 0 || expenseLoading >= 1) {
    throw new PayoutRefusal(
      'expenseLoading must be at least 0 and below 1 — a loading of 100% leaves nothing to annuitise',
      { expenseLoading }
    );
  }
  if (!mortalityBasis || typeof mortalityBasis !== 'object' || mortalityBasis.kind === 'none') {
    throw new PayoutRefusal(
      'a life-contingent income cannot be quoted without a declared mortality basis. ' +
      'Choose a basis (a table you supplied, or the illustrative parametric law) — ' +
      'this module will not fall back to one silently, because the rand figure gets ' +
      'screenshotted out of context and the basis is the only thing that makes it mean anything.',
      { mortalityBasis }
    );
  }
  // Keyed off "not annual" rather than "> 1", so that the gate cannot be walked
  // past by a fractional m. Validation above has already made the two equivalent
  // for legal input; stating it this way means they stay equivalent.
  if (paymentsPerYear !== 1 && !method) {
    throw new PayoutRefusal(
      'a monthly-payable factor must say how it was produced (for example the three-term ' +
      'Woolhouse adjustment). The two-term form drops a small, systematic, always-negative ' +
      'correction and so always overstates the income slightly — mixing methods inside one ' +
      'comparison is the bug this field exists to prevent.',
      { paymentsPerYear, method }
    );
  }
  return Object.freeze({
    factorPerAnnualRate,
    paymentsPerYear,
    timing,
    interestAnnual,
    escalationAnnual,
    guaranteeYears,
    expenseLoading,
    method: method ?? null,
    mortalityBasis: Object.freeze({ ...mortalityBasis }),
    isIllustration: mortalityBasis.isIllustration !== false,
  });
}

// ---------------------------------------------------------------------------
// The headline: a pot to a monthly income, on an explicit basis
// ---------------------------------------------------------------------------

/**
 * Monthly income from a pot, on an explicitly chosen basis.
 *
 * `pot` is stated with its own money basis, because "R5.34 million" means two
 * different amounts depending on whether it is today's money or the rands of
 * the retirement point, and they are 2.9x apart over twenty years at 5.5%.
 *
 * Returns the FIRST payment expressed both ways, and — when the income
 * escalates — says so, because a first payment is true for exactly one month
 * and labelling it "the monthly income" is the mislabelling this module was
 * rewritten to remove.
 */
export function monthlyPayoutFromPot({
  pot,
  potBasis,
  yearsToRetirement = 0,
  basis,
  termYears = null,
  returnRate,
  returnBasis,
  annualFee = 0,
  inflation,
  timing,
  escalation = null,
  escalationFrequency = null,
  terminalValueToday = 0,
  lifeAnnuity = null,
  drawdownBand = null,
}) {
  requireFinite(pot, 'pot');
  if (pot < 0) throw new PayoutRefusal('a pot cannot be negative', { pot });
  requireFinite(yearsToRetirement, 'yearsToRetirement');
  requireTiming(timing);
  requireRate(inflation, 'inflation');

  if (potBasis !== 'today' && potBasis !== 'nominal-at-retirement') {
    throw new PayoutRefusal(
      `potBasis must be 'today' (purchasing power now) or 'nominal-at-retirement' ` +
      `(the rands that will be in the account then). Over 20 years at 5.5% those differ ` +
      `by a factor of 2.92, so the label is not optional.`,
      { potBasis }
    );
  }

  const deflator = Math.pow(1 + inflation, yearsToRetirement);
  const potNominal = potBasis === 'today' ? pot * deflator : pot;
  const potToday = potNominal / deflator;

  const rates = netAnnualRates({ returnRate, returnBasis, annualFee, inflation });

  const caveats = [
    'Every figure here is before tax. Living-annuity and pension income is taxed as income at marginal rates.',
  ];

  let result;
  switch (basis) {
    case PAYOUT_BASIS.FIXED_TERM:
      result = fixedTermPayout({
        potNominal, rates, termYears, timing, escalation, escalationFrequency,
        terminalValueToday, deflator, inflation,
      });
      break;
    case PAYOUT_BASIS.PRESERVE:
      result = preservePayout({ potToday, rates, timing, escalation, inflation, deflator });
      break;
    case PAYOUT_BASIS.LIFE:
      result = lifePayout({ potNominal, lifeAnnuity, inflation, rates, timing });
      break;
    default:
      throw new PayoutRefusal(
        `basis must be one of '${PAYOUT_BASIS.FIXED_TERM}', '${PAYOUT_BASIS.PRESERVE}' or ` +
        `'${PAYOUT_BASIS.LIFE}'. An income with no term is not an answer: the same pot pays ` +
        `about 1.6x more over a fixed 30 years than it does with the capital preserved, and ` +
        `a life-contingent income is a third number again.`,
        { basis }
      );
  }

  caveats.push(...result.caveats);

  const firstNominal = result.firstPaymentNominal;
  const firstToday = firstNominal / (deflator * Math.pow(1 + inflation, offsetMonths(1, timing) / MONTHS_PER_YEAR));

  const finalPayment = result.months == null
    ? null
    : (() => {
      const t = result.months;
      const nominal = paymentAtMonth(firstNominal, result.escalation, result.escalationFrequency, t);
      const today = nominal / (deflator * Math.pow(1 + inflation, offsetMonths(t, timing) / MONTHS_PER_YEAR));
      return {
        month: t,
        nominal: money(nominal),
        today: money(today),
      };
    })();

  // Correction (c): a withdrawal rate is unusable without its convention. The
  // same pot and income give four defensible "4% rules" depending on whether
  // the rate annualises a monthly payment or an annual one, and on the timing.
  // WHICH BASES HAVE A DRAWDOWN RATE AT ALL. 'fixed-term' and 'preserve' are
  // both living annuities — capital you own, from which you withdraw — so both
  // have an initial drawdown rate and both are governed by the band. 'life' is
  // a guaranteed annuity: the capital is gone and the income is contractual, so
  // there is no withdrawal to express as a percentage and the living-annuity
  // band does not govern it. Gating on FIXED_TERM alone got this wrong in both
  // directions at once — 'preserve', the basis most likely to sit UNDER the
  // statutory minimum, drew neither a check nor a caveat, while 'life' was
  // handed a breach verdict on a product that cannot breach.
  const isDrawdownProduct = basis === PAYOUT_BASIS.FIXED_TERM || basis === PAYOUT_BASIS.PRESERVE;

  if (!isDrawdownProduct && drawdownBand != null) {
    throw new PayoutRefusal(
      `a living-annuity drawdown band does not govern the '${basis}' basis: a guaranteed ` +
      'life annuity has no capital left to withdraw from and no withdrawal rate to test. ' +
      'Supplying one here would produce a breach verdict against a limit that does not ' +
      'apply, so the band is refused rather than ignored.',
      { basis, drawdownBand }
    );
  }

  const initialDrawdownRate = isDrawdownProduct && potNominal > 0
    ? Object.freeze({
      value: (firstNominal * MONTHS_PER_YEAR) / potNominal,
      frequency: 'monthly',
      timing,
      convention: '12 x the first monthly payment, divided by the pot at inception',
    })
    : null;

  // The statutory band is not written down in this module. If the caller has
  // not supplied one from the assumption registry, the rate is reported and the
  // verdict is withheld.
  const bandCheck = drawdownBand && initialDrawdownRate
    ? checkDrawdownBand(initialDrawdownRate.value, drawdownBand)
    : null;
  if (!isDrawdownProduct) {
    caveats.push(
      'A guaranteed life annuity has no drawdown rate: the income is contractual and the '
      + 'capital has been exchanged for it, so the living-annuity drawdown band does not '
      + 'apply and no rate is reported.'
    );
  } else if (drawdownBand == null) {
    caveats.push(
      'No drawdown band was supplied, so this income is not checked against any regulated ' +
      'minimum or maximum. Supply the band from the assumption registry to have it tested.'
    );
  }

  return Object.freeze({
    basis,
    termDescription: result.termDescription,
    preTax: true,
    pot: Object.freeze({
      nominalAtRetirement: money(potNominal),
      today: money(potToday),
      yearsToRetirement,
      inflationUsed: inflation,
    }),
    rates: Object.freeze({
      nominalAnnualNetOfFees: rates.nominalAnnual,
      realAnnualNetOfFees: rates.realAnnual,
      annualFee,
      inflation,
      feeConvention: 'netted on the annual rate as (1+i)(1-f)-1, then converted to a monthly rate',
    }),
    income: Object.freeze({
      shape: result.escalation === 0 ? 'level-nominal' : 'escalating',
      escalationAnnual: result.escalation,
      escalationFrequency: result.escalationFrequency,
      timing,
      paymentsPerYear: MONTHS_PER_YEAR,
      months: result.months,
      firstPayment: Object.freeze({
        month: 1,
        nominal: money(firstNominal),
        today: money(firstToday),
        label: result.escalation === 0
          ? 'the monthly payment, level in rands for the whole term'
          : 'the FIRST monthly payment of a rising stream — true for exactly one month',
        trueForMonths: result.escalation === 0 ? result.months : 1,
      }),
      finalPayment,
      levelInRealTerms: result.escalation === inflation
        && result.escalationFrequency === ESCALATION_FREQUENCY.MONTHLY,
    }),
    initialDrawdownRate,
    drawdownBandCheck: bandCheck,
    mortalityBasis: result.mortalityBasis ?? null,
    lifeAnnuityFactorUsed: result.lifeAnnuityFactorUsed ?? null,
    caveats: Object.freeze(caveats),
  });
}

function resolveEscalation(escalation, escalationFrequency, inflation) {
  // `escalation` used to default to inflation here. That guessed the 1.86x
  // question while escalationFrequency, worth about 2.5%, was refused two lines
  // below — an income level in rands and an income rising with CPI are the two
  // most different things this module prices, and the caller who omits the
  // field most plausibly means the level one. Neither is a default.
  if (escalation == null) {
    throw new PayoutRefusal(
      `state the income escalation explicitly: 0 for an income level in rands, ${inflation} ` +
      `to hold its purchasing power, or any rate in between (75% of CPI is a common pension ` +
      `rule and is neither). On a 30-year term the level and the CPI-linked readings of the ` +
      `same pot differ by about 1.86x in the first payment, so there is no safe default.`,
      { escalation, inflation }
    );
  }
  const e = escalation;
  requireRate(e, 'escalation');
  if (e === 0) return { escalation: 0, escalationFrequency: ESCALATION_FREQUENCY.MONTHLY };
  if (escalationFrequency !== ESCALATION_FREQUENCY.MONTHLY
    && escalationFrequency !== ESCALATION_FREQUENCY.ANNUAL) {
    throw new PayoutRefusal(
      `an income escalating at ${(e * 100).toFixed(2)}% a year must say whether it steps ` +
      `monthly or on the policy anniversary. Real products step annually; the identity with ` +
      `a level real income needs monthly steps; the gap is about 2.5% over 30 years.`,
      { escalation: e, escalationFrequency }
    );
  }
  return { escalation: e, escalationFrequency };
}

function fixedTermPayout({
  potNominal, rates, termYears, timing, escalation, escalationFrequency,
  terminalValueToday, deflator, inflation,
}) {
  if (termYears == null) {
    throw new PayoutRefusal(
      "the 'fixed-term' basis needs a term. Income for 20 years and income for 35 years " +
      'from the same pot differ by roughly 1.6x, which is the whole reason a payout must ' +
      'carry its term.',
      { termYears }
    );
  }
  const months = monthsFromYears(termYears, 'termYears');
  if (months === 0) {
    throw new PayoutRefusal('a term of zero months pays no income', { termYears });
  }
  const esc = resolveEscalation(escalation, escalationFrequency, inflation);
  if (esc.escalationFrequency === ESCALATION_FREQUENCY.ANNUAL) requireWholeYears(termYears, 'termYears');

  requireFinite(terminalValueToday, 'terminalValueToday');
  if (terminalValueToday < 0) {
    throw new PayoutRefusal('terminalValueToday cannot be negative', { terminalValueToday });
  }

  // Capital to be left at the end, stated in TODAY's money and discounted back
  // through the real rate: its nominal value at the end is
  // TV * (1+pi)^(yearsToRetirement + term), and dividing that by (1+nominal)^term
  // collapses to TV * deflator / (1+real)^term exactly.
  const realMonthly = perPeriod(annualEffective(rates.realAnnual), MONTHS_PER_YEAR);
  const terminalPv = terminalValueToday * deflator * discountFactor(realMonthly, months);
  if (terminalPv > potNominal) {
    throw new PayoutRefusal(
      'the capital you want left at the end is worth more than the pot itself, so there is ' +
      'no income to draw.',
      { terminalValueToday, potNominal, terminalPv }
    );
  }

  const factor = escalatingAnnuityPvFactor({
    nominalAnnual: rates.nominalAnnual,
    realAnnual: rates.realAnnual,
    inflation,
    escalation: esc.escalation,
    escalationFrequency: esc.escalationFrequency,
    months,
    timing,
  });
  if (!(factor > 0)) {
    throw new NoSolutionError('the annuity factor collapsed to zero or below', { factor, months });
  }

  return {
    firstPaymentNominal: (potNominal - terminalPv) / factor,
    months,
    escalation: esc.escalation,
    escalationFrequency: esc.escalationFrequency,
    termDescription:
      `level ${esc.escalation === 0 ? 'in rands' : 'in real terms'} for exactly ${termYears} ` +
      `years (${months} monthly payments), capital exhausted at the end`,
    caveats: [
      'A fixed term is a planning choice, not a forecast of how long you will live. ' +
      'Outliving the term means the income simply stops.',
    ],
  };
}

function preservePayout({ potToday, rates, timing, escalation, inflation, deflator }) {
  if (escalation != null && escalation !== inflation) {
    throw new PayoutRefusal(
      "the 'preserve' basis means preserving PURCHASING POWER, so the income has to rise " +
      'with inflation by construction. An income escalating at any other rate either eats ' +
      'the capital or leaves money on the table — use the fixed-term basis with your chosen ' +
      'escalation and a terminal value instead.',
      { escalation, inflation }
    );
  }
  if (!(rates.realAnnual > 0)) {
    throw new PayoutRefusal(
      `capital cannot be preserved in real terms at a real return of ` +
      `${(rates.realAnnual * 100).toFixed(4)}% a year — there is no real return to live on. ` +
      `Drawing the NOMINAL return instead preserves the rand number while its purchasing ` +
      `power erodes at inflation, which is a different and much worse strategy.`,
      { realAnnual: rates.realAnnual }
    );
  }
  const realMonthly = perPeriod(annualEffective(rates.realAnnual), MONTHS_PER_YEAR);
  // The preserved income is defined IN REAL TERMS — it is the real return, so
  // it is a real perpetuity of the pot in today's money, and the timing is
  // worth exactly one period's interest: arrear draws r on the whole balance,
  // advance draws r/(1+r).
  //
  // Anchoring it in today's money and inflating out to the payment, rather than
  // treating potToday*r as a nominal first payment, is the difference between
  // R16,515.81 and R16,442.29 on a R10m pot at 2% real. The second number is
  // the same stream shifted by one month of inflation, and it is not what
  // "draw only the real return" means.
  const levelReal = timing === ADVANCE
    ? (potToday * realMonthly) / (1 + realMonthly)
    : potToday * realMonthly;
  const first = levelReal * deflator
    * Math.pow(1 + inflation, offsetMonths(1, timing) / MONTHS_PER_YEAR);

  return {
    firstPaymentNominal: first,
    months: null,
    escalation: inflation,
    escalationFrequency: ESCALATION_FREQUENCY.MONTHLY,
    termDescription:
      'indefinitely — only the real return is drawn, so the capital keeps its purchasing power',
    caveats: [
      'Preserving capital means preserving its REAL value. This income never runs out on ' +
      'these assumptions, and it is materially smaller than drawing the capital down.',
    ],
  };
}

function lifePayout({ potNominal, lifeAnnuity, inflation, timing }) {
  if (!lifeAnnuity) {
    throw new PayoutRefusal(
      "the 'life' basis needs a life-annuity factor together with the mortality basis it was " +
      'built on. Build one with declareLifeAnnuityFactor(). This module will not invent a ' +
      'mortality assumption, and a life-contingent rand figure with no basis attached is ' +
      'not an answer.',
      { lifeAnnuity }
    );
  }
  // Re-run the declaration unconditionally rather than trusting the shape that
  // arrived. It is idempotent on its own output, so an already-declared factor
  // passes through unchanged, and a hand-built object still cannot reach the
  // arithmetic without a mortality basis and a stated adjustment method.
  const f = declareLifeAnnuityFactor(lifeAnnuity);
  // The factor already carries the timing it was built on, and this module does
  // not convert between them — "supply the factor already on the timing you
  // want" is the contract. But the top-level `timing` is what deflates the
  // first payment to today's money and what the result object prints as
  // income.timing, so a mismatch produces a result that contradicts itself:
  // income.timing 'advance' beside lifeAnnuityFactorUsed.timing 'arrear', with
  // the payment deflated by the wrong offset. Refuse rather than print both.
  if (f.timing !== timing) {
    throw new PayoutRefusal(
      `the life-annuity factor was built on '${f.timing}' timing but this payout was asked ` +
      `for on '${timing}'. This module never converts a mortality factor between timings — ` +
      `a^(m) = adue^(m) - 1/m, not adue^(m) - 1, and getting that wrong is out by a factor ` +
      `of twelve — so supply the factor on the timing you are asking for, or ask for the ` +
      `timing the factor was built on.`,
      { lifeAnnuityTiming: f.timing, timing }
    );
  }
  const m = f.paymentsPerYear;
  // Fund * (1 - loading) = annualRate * adue^(m)_x, and each instalment is
  // annualRate / m. The division by m is the trap this line exists to make
  // visible.
  const annualRate = (potNominal * (1 - f.expenseLoading)) / f.factorPerAnnualRate;
  const first = annualRate / m;

  const caveats = [
    'This is a guaranteed-for-life income, which pools longevity risk. It is NOT a living ' +
    'annuity and the two must never be priced with the same factor.',
  ];
  if (f.isIllustration) {
    caveats.push(
      'ILLUSTRATION — this income is priced on a declared illustrative mortality basis, not ' +
      'on any insurer\'s quote. Treat it as the shape of the answer, not the answer.'
    );
  }

  return {
    firstPaymentNominal: first,
    months: null,
    escalation: f.escalationAnnual,
    escalationFrequency: ESCALATION_FREQUENCY.ANNUAL,
    termDescription:
      `for life, priced on ${describeBasis(f.mortalityBasis)}` +
      (f.guaranteeYears ? `, with the first ${f.guaranteeYears} years guaranteed` : ''),
    mortalityBasis: f.mortalityBasis,
    lifeAnnuityFactorUsed: Object.freeze({
      factorPerAnnualRate: f.factorPerAnnualRate,
      paymentsPerYear: m,
      timing: f.timing,
      method: f.method,
      interestAnnual: f.interestAnnual,
      escalationAnnual: f.escalationAnnual,
      expenseLoading: f.expenseLoading,
      annualIncomeRate: annualRate,
    }),
    caveats,
  };
}

function describeBasis(basis) {
  const parts = [basis.kind ?? 'an unnamed basis'];
  if (basis.sourceName) parts.push(basis.sourceName);
  if (basis.asOfYear != null) parts.push(String(basis.asOfYear));
  if (basis.populationDescribed) parts.push(basis.populationDescribed);
  return parts.join(' / ');
}

/**
 * Test an initial drawdown rate against a band supplied by the assumption
 * registry.
 *
 * WHEN THE BAND IS TESTED, which a monthly calculator gets wrong by default:
 * at inception against the amount NET OF COSTS, and thereafter on the CONTRACT
 * ANNIVERSARY against the value of the assets on that day. It is NOT a monthly
 * test, and an income that drifts outside the band mid-year has not breached
 * anything.
 */
export function checkDrawdownBand(rate, band) {
  // Number.isFinite, not typeof === 'number': NaN is a number, and a band whose
  // minRate is NaN makes every comparison false, so the verdict comes back as a
  // confident `withinBand: false` against a limit that does not exist. This is
  // the one function here whose stated job is to withhold a verdict rather than
  // invent the limit it would be judged against, so a broken band is a refusal.
  if (!band || !Number.isFinite(band.minRate) || !Number.isFinite(band.maxRate)) {
    throw new PayoutRefusal(
      'a drawdown band must supply minRate and maxRate as finite decimals, with their ' +
      'provenance. The limits are statutory and belong in the assumption registry, not in a ' +
      'formula module.',
      { band }
    );
  }
  if (band.maxRate < band.minRate) {
    throw new PayoutRefusal(
      `a drawdown band with a maximum (${band.maxRate}) below its minimum (${band.minRate}) ` +
      'admits no income at all, so every verdict it produces is a breach. Check the registry ' +
      'entry rather than reporting the breach.',
      { band }
    );
  }
  const provenance = band.provenance ?? band.sourceUrl ?? null;
  if (!provenance) {
    throw new PayoutRefusal(
      'a drawdown band must carry its own provenance — which regulation, as at when. A ' +
      'statutory limit with no source cannot be told apart from a number somebody typed, and ' +
      'this module reports the raw rate and withholds the verdict rather than judging an ' +
      'income against an unattributed limit.',
      { band }
    );
  }
  return Object.freeze({
    rate,
    minRate: band.minRate,
    maxRate: band.maxRate,
    withinBand: rate >= band.minRate - 1e-12 && rate <= band.maxRate + 1e-12,
    testedAt: 'inception, on the amount net of costs; thereafter on each contract anniversary '
      + 'against the value of the assets. This is not a monthly test.',
    provenance,
  });
}

// ---------------------------------------------------------------------------
// The whole question, in one call
// ---------------------------------------------------------------------------

/**
 * Lump sum today + monthly contributions for N years -> pot at retirement ->
 * monthly income, on an explicit basis.
 *
 * ACCUMULATION IS COMPUTED IN NOMINAL MONEY, ALWAYS. A real-rate accumulation
 * applied to a flat nominal contribution is correction (d)'s trap: it quietly
 * answers "what if I escalate my contributions with inflation" instead of the
 * question asked. So a real `preRetirementReturnBasis` is converted to nominal
 * by exact Fisher first, and the actual nominal contribution stream is
 * accumulated. The real value of the FINAL contribution comes back in the
 * result, because a flat R20,000 twenty years out is worth about R6,855 today
 * and that single number is what makes the escalation toggle self-explanatory.
 *
 * The pot is carried between the two stages at full precision. Rounding it to
 * cents first and then annuitising the rounded figure is a drift policy wearing
 * a rounding policy's clothes.
 */
export function projectRetirementPayout({
  lumpSum = 0,
  monthlyContribution = 0,
  contributionEscalationAnnual = 0,
  contributionEscalationFrequency = null,
  accumulationYears,
  preRetirementReturn,
  // NOT defaulted. netAnnualRates() refuses an unknown returnBasis with "guessing
  // this wrong moves the answer by the whole inflation rate" — a default here
  // fills the field in before that refusal can ever see `undefined`, which makes
  // it unreachable through the headline entry point. Omitting
  // postRetirementReturnBasis on the golden headline case used to return
  // R8,582.99 a month instead of R19,654.91, with no error and no caveat.
  preRetirementReturnBasis,
  preRetirementFee = 0,
  postRetirementReturn,
  postRetirementReturnBasis,
  postRetirementFee = 0,
  inflation,
  accumulationTiming,
  drawdownTiming,
  basis,
  retirementYears = null,
  incomeEscalation = null,
  incomeEscalationFrequency = null,
  terminalValueToday = 0,
  lifeAnnuity = null,
  drawdownBand = null,
}) {
  requireFinite(lumpSum, 'lumpSum');
  requireFinite(monthlyContribution, 'monthlyContribution');
  requireRate(inflation, 'inflation');
  requireTiming(accumulationTiming, 'accumulationTiming');
  requireTiming(drawdownTiming, 'drawdownTiming');

  const accum = accumulate({
    lumpSum,
    monthlyContribution,
    escalationAnnual: contributionEscalationAnnual,
    escalationFrequency: contributionEscalationFrequency,
    years: accumulationYears,
    returnRate: preRetirementReturn,
    returnBasis: preRetirementReturnBasis,
    annualFee: preRetirementFee,
    inflation,
    timing: accumulationTiming,
  });

  const payout = monthlyPayoutFromPot({
    pot: accum.potNominal,
    potBasis: 'nominal-at-retirement',
    yearsToRetirement: accumulationYears,
    basis,
    termYears: retirementYears,
    returnRate: postRetirementReturn,
    returnBasis: postRetirementReturnBasis,
    annualFee: postRetirementFee,
    inflation,
    timing: drawdownTiming,
    escalation: incomeEscalation,
    escalationFrequency: incomeEscalationFrequency,
    terminalValueToday,
    lifeAnnuity,
    drawdownBand,
  });

  // The single most useful sanity ratio on the screen: the income, in today's
  // money, against the contribution the user is making today. Both sides are in
  // today's money, which is the comparison the mixed-basis version gets wrong.
  const replacementOfContribution = monthlyContribution > 0
    ? payout.income.firstPayment.today.rands / monthlyContribution
    : null;

  return Object.freeze({
    question:
      'lump sum today plus monthly contributions for a fixed term, then a monthly income',
    accumulation: accum.summary,
    payout,
    replacementOfContribution,
    preTax: true,
  });
}

/**
 * Accumulate a lump sum plus a monthly contribution stream to the retirement
 * point, in nominal rands.
 *
 * INDEX CONVENTION for escalating contributions, again in full: contribution t
 * is P*(1+g)^((t-1)/12) under monthly escalation and P*(1+g)^(k-1) throughout
 * year k under annual escalation. The FIRST contribution is exactly P.
 */
export function accumulate({
  lumpSum = 0,
  monthlyContribution = 0,
  escalationAnnual = 0,
  escalationFrequency = null,
  years,
  returnRate,
  // NOT defaulted — see projectRetirementPayout. Reading a 9% return as nominal
  // when it was meant as real is the whole inflation rate, and silently reading
  // it either way is exactly what netAnnualRates() refuses to do.
  returnBasis,
  annualFee = 0,
  inflation,
  timing,
}) {
  requireTiming(timing, 'accumulationTiming');
  requireRate(inflation, 'inflation');
  const months = monthsFromYears(years, 'accumulationYears');
  const rates = netAnnualRates({ returnRate, returnBasis, annualFee, inflation });
  const iMonthly = perPeriod(annualEffective(rates.nominalAnnual), MONTHS_PER_YEAR);

  const fvLumpSum = lumpSum * accumulationFactor(iMonthly, months);

  let fvContributions;
  if (monthlyContribution === 0 || months === 0) {
    fvContributions = 0;
  } else if (escalationAnnual === 0) {
    fvContributions = monthlyContribution * annuityFvFactor(iMonthly, months, timing);
  } else if (escalationFrequency === ESCALATION_FREQUENCY.MONTHLY) {
    const gMonthly = perPeriod(annualEffective(escalationAnnual), MONTHS_PER_YEAR);
    fvContributions = monthlyContribution
      * fvGrowingAnnuity(1, gMonthly, iMonthly, months, timing);
  } else if (escalationFrequency === ESCALATION_FREQUENCY.ANNUAL) {
    requireWholeYears(years, 'accumulationYears');
    // Each policy year is twelve level contributions; the year-end values then
    // form an ordinary escalating annuity at the annual effective rate. Exact,
    // not an approximation.
    const yearEndValue = monthlyContribution * annuityFvFactor(iMonthly, MONTHS_PER_YEAR, timing);
    fvContributions = fvGrowingAnnuity(
      yearEndValue, escalationAnnual, rates.nominalAnnual, years, ARREAR
    );
  } else {
    throw new PayoutRefusal(
      `contributions escalating at ${(escalationAnnual * 100).toFixed(2)}% a year must say ` +
      `whether they step monthly or annually. Most debit orders step once a year.`,
      { escalationAnnual, escalationFrequency }
    );
  }

  const potNominal = fvLumpSum + fvContributions;
  const finalContributionNominal = months === 0
    ? 0
    : paymentAtMonth(
      monthlyContribution,
      escalationAnnual,
      escalationFrequency ?? ESCALATION_FREQUENCY.MONTHLY,
      months
    );

  // The pot is the total and the two sources are its parts, so they have to
  // reconcile in the integer cents the UI prints. See splitToCents().
  const split = splitToCents(potNominal, [fvLumpSum, fvContributions]);

  return {
    potNominal,
    summary: Object.freeze({
      months,
      years,
      timing,
      source: 'closed-form accumulation of the nominal contribution stream',
      contributionEscalationAnnual: escalationAnnual,
      contributionEscalationFrequency: escalationAnnual === 0 ? null : escalationFrequency,
      nominalAnnualNetOfFees: rates.nominalAnnual,
      realAnnualNetOfFees: rates.realAnnual,
      fromLumpSum: split.parts[0],
      fromContributions: split.parts[1],
      potNominalAtRetirement: split.total,
      potInTodaysMoney: money(potNominal / Math.pow(1 + inflation, years)),
      firstContribution: money(monthlyContribution),
      finalContribution: Object.freeze({
        nominal: money(finalContributionNominal),
        today: money(finalContributionNominal / Math.pow(1 + inflation, years)),
        note: 'a contribution held flat in rands loses purchasing power every month; this is '
          + 'what the last one is worth in today\'s money',
      }),
    }),
  };
}

// ---------------------------------------------------------------------------
// Inversions
// ---------------------------------------------------------------------------

/**
 * The pot needed to support a given monthly income.
 *
 * The depleting and the capital-preserved answers come back side by side,
 * because the gap between them is the price of the inheritance and quoting
 * either alone is misleading.
 */
export function requiredPotForIncome({
  monthlyIncome,
  incomeBasis,
  termYears,
  returnRate,
  returnBasis,
  annualFee = 0,
  inflation,
  timing,
  escalation = null,
  escalationFrequency = null,
  terminalValueToday = 0,
  yearsToRetirement = 0,
}) {
  requireFinite(monthlyIncome, 'monthlyIncome');
  if (monthlyIncome <= 0) throw new PayoutRefusal('the income you want must be positive', { monthlyIncome });
  requireTiming(timing);
  requireRate(inflation, 'inflation');
  requireFinite(yearsToRetirement, 'yearsToRetirement');
  if (incomeBasis !== 'today' && incomeBasis !== 'nominal-at-retirement') {
    throw new PayoutRefusal(
      `incomeBasis must be 'today' or 'nominal-at-retirement' — R40,000 a month means two ` +
      `different things and they are 2.92x apart over 20 years at 5.5%.`,
      { incomeBasis }
    );
  }

  const months = monthsFromYears(termYears, 'termYears');
  // The same two refusals its sibling fixedTermPayout applies, and for the same
  // reasons. A zero term used to return a required pot of R0 with an implied
  // drawdown rate of Infinity, which JSON.stringify renders as `null` — a field
  // that reads as "withheld on purpose" when it is really a divide by zero.
  if (months === 0) {
    throw new PayoutRefusal('a term of zero months pays no income', { termYears });
  }
  requireFinite(terminalValueToday, 'terminalValueToday');
  // A negative terminal value is a debt at the end of the term, not capital
  // left over, and it silently REDUCES the pot you are told you need.
  if (terminalValueToday < 0) {
    throw new PayoutRefusal('terminalValueToday cannot be negative', { terminalValueToday });
  }
  const rates = netAnnualRates({ returnRate, returnBasis, annualFee, inflation });
  const esc = resolveEscalation(escalation, escalationFrequency, inflation);
  if (esc.escalationFrequency === ESCALATION_FREQUENCY.ANNUAL) requireWholeYears(termYears, 'termYears');

  const deflator = Math.pow(1 + inflation, yearsToRetirement);
  const firstPaymentNominal = incomeBasis === 'today'
    ? monthlyIncome * deflator * Math.pow(1 + inflation, offsetMonths(1, timing) / MONTHS_PER_YEAR)
    : monthlyIncome;

  const factor = escalatingAnnuityPvFactor({
    nominalAnnual: rates.nominalAnnual,
    realAnnual: rates.realAnnual,
    inflation,
    escalation: esc.escalation,
    escalationFrequency: esc.escalationFrequency,
    months,
    timing,
  });

  const realMonthly = perPeriod(annualEffective(rates.realAnnual), MONTHS_PER_YEAR);
  const terminalPv = terminalValueToday * deflator * discountFactor(realMonthly, months);
  const potNominal = firstPaymentNominal * factor + terminalPv;
  const potToday = potNominal / deflator;

  // The preserved-capital form is a perpetuity on the REAL return, computed on
  // the same monthly basis as everything else. Quoting it as annualIncome/realAnnual
  // mixes an annual perpetuity into a monthly world and lands about 1% low.
  let preservedPot = null;
  let preservedRefusal = null;
  if (rates.realAnnual > 0) {
    const firstReal = incomeBasis === 'today' ? monthlyIncome : monthlyIncome / deflator;
    const perp = timing === ADVANCE
      ? (firstReal * (1 + realMonthly)) / realMonthly
      : firstReal / realMonthly;
    preservedPot = Object.freeze({ today: money(perp), nominalAtRetirement: money(perp * deflator) });
  } else {
    preservedRefusal =
      `capital cannot be preserved in real terms at a real return of ` +
      `${(rates.realAnnual * 100).toFixed(4)}% a year, so there is no finite pot that does it.`;
  }

  return Object.freeze({
    basis: PAYOUT_BASIS.FIXED_TERM,
    termDescription: `${termYears} years (${months} monthly payments), capital exhausted at the end`,
    preTax: true,
    requiredPot: Object.freeze({ today: money(potToday), nominalAtRetirement: money(potNominal) }),
    requiredPotIfCapitalPreserved: preservedPot,
    capitalPreservedRefusal: preservedRefusal,
    impliedInitialDrawdownRate: Object.freeze({
      value: (firstPaymentNominal * MONTHS_PER_YEAR) / potNominal,
      frequency: 'monthly',
      timing,
      convention: '12 x the first monthly payment, divided by the pot at inception',
    }),
    income: Object.freeze({
      firstPayment: Object.freeze({
        nominal: money(firstPaymentNominal),
        today: money(firstPaymentNominal / (deflator
          * Math.pow(1 + inflation, offsetMonths(1, timing) / MONTHS_PER_YEAR))),
      }),
      escalationAnnual: esc.escalation,
      escalationFrequency: esc.escalationFrequency,
      timing,
      months,
    }),
    rates: Object.freeze({
      nominalAnnualNetOfFees: rates.nominalAnnual,
      realAnnualNetOfFees: rates.realAnnual,
      inflation,
      annualFee,
    }),
    caveats: Object.freeze([
      'Before tax.',
      'A 2.9 percentage-point swing in the assumed real return moves this pot by roughly 53%. '
      + 'Treat it as a range, not a target.',
    ]),
  });
}

/**
 * Replacement ratio: does the retirement income actually replace the salary?
 *
 * BOTH SIDES MUST BE AT THE SAME POINT IN TIME AND IN THE SAME MONEY. Putting a
 * nominal retirement income over a today's-money salary turns 43.68% into 127%
 * and reads as good news, which is why this function grows the salary itself
 * rather than accepting two numbers and trusting the caller.
 *
 * The gross and net-of-contributions bases are BOTH returned, always. They sit
 * 35 percentage points apart on identical facts — in retirement you stop
 * contributing to retirement — and quoting either one alone is misleading.
 */
export function replacementRatio({
  currentMonthlySalary = null,
  finalMonthlySalary = null,
  salaryGrowthAnnual = null,
  yearsToRetirement = null,
  monthlyRetirementContribution = 0,
  firstRetirementIncomeNominal,
  targetRatio = null,
}) {
  requireFinite(firstRetirementIncomeNominal, 'firstRetirementIncomeNominal');
  requireFinite(monthlyRetirementContribution, 'monthlyRetirementContribution');
  // An unvalidated target reaches the arithmetic as NaN, and `gross < NaN` is
  // false, so the shortfall branch is never taken and the result reads "on
  // target, R0.00 short" from input that was never a rate at all.
  if (targetRatio != null) requireRate(targetRatio, 'targetRatio');

  let grossAtRetirement;
  let contributionAtRetirement;
  if (finalMonthlySalary != null) {
    requireFinite(finalMonthlySalary, 'finalMonthlySalary');
    grossAtRetirement = finalMonthlySalary;
    contributionAtRetirement = monthlyRetirementContribution;
  } else {
    if (currentMonthlySalary == null || salaryGrowthAnnual == null || yearsToRetirement == null) {
      throw new PayoutRefusal(
        'give either the final salary at retirement, or the current salary with a growth rate ' +
        'and a term. Comparing a retirement income against today\'s salary overstates the ' +
        'ratio by the whole inflation factor and is the defect this function exists to block.',
        { currentMonthlySalary, salaryGrowthAnnual, yearsToRetirement }
      );
    }
    requireFinite(currentMonthlySalary, 'currentMonthlySalary');
    requireRate(salaryGrowthAnnual, 'salaryGrowthAnnual');
    requireFinite(yearsToRetirement, 'yearsToRetirement');
    const growth = Math.pow(1 + salaryGrowthAnnual, yearsToRetirement);
    grossAtRetirement = currentMonthlySalary * growth;
    contributionAtRetirement = monthlyRetirementContribution * growth;
  }

  if (!(grossAtRetirement > 0)) {
    throw new PayoutRefusal(
      'the replacement ratio is undefined against a salary of zero — if there is no salary ' +
      'left to replace, the ratio says nothing and is suppressed rather than divided by zero.',
      { grossAtRetirement }
    );
  }
  const netAtRetirement = grossAtRetirement - contributionAtRetirement;

  const gross = firstRetirementIncomeNominal / grossAtRetirement;
  const net = netAtRetirement > 0 ? firstRetirementIncomeNominal / netAtRetirement : null;

  // gross = net-of-contributions + contribution is a column the UI prints, so
  // it has to hold in the integer cents it prints. Rounding all three from
  // their own floats left one in four plausible cases a cent out. See
  // splitToCents().
  //
  // Only when the net column is actually printed. With contributions at or
  // above the salary it is withheld, and a residue pushed onto the contribution
  // then reconciles it with nothing on the page — it just prints the one
  // visible part a cent off its own rounding.
  const salarySplit = netAtRetirement > 0
    ? splitToCents(grossAtRetirement, [netAtRetirement, contributionAtRetirement])
    : { total: money(grossAtRetirement), parts: [null, money(contributionAtRetirement)] };

  return Object.freeze({
    preTax: true,
    comparedAt: 'the retirement point, both sides in the rands of that month',
    finalSalary: Object.freeze({
      gross: salarySplit.total,
      netOfRetirementContributions: salarySplit.parts[0],
      contributionAtRetirement: salarySplit.parts[1],
    }),
    firstRetirementIncome: money(firstRetirementIncomeNominal),
    ratioGross: gross,
    ratioNetOfContributions: net,
    target: targetRatio == null
      ? null
      : Object.freeze({
        value: targetRatio,
        surplusOrShortfallGross: gross - targetRatio,
        shortfallIncomeMonthly: gross < targetRatio
          ? money((targetRatio - gross) * grossAtRetirement)
          : money(0),
      }),
    targetRefusal: targetRatio == null
      ? 'No target ratio was supplied, so no verdict is given. The 70-80% convention has no '
      + 'authoritative source, varies by household, and changes completely with a paid-off '
      + 'bond — it belongs in the editable assumption registry, not in this formula.'
      : null,
    caveats: Object.freeze([
      'Two ratios on identical facts, roughly 35 percentage points apart. The net-of-'
      + 'contributions basis is the more meaningful one: in retirement you stop contributing '
      + 'to retirement.',
    ]),
  });
}

// ---------------------------------------------------------------------------
// Living annuity versus guaranteed annuity — stated as an inversion
// ---------------------------------------------------------------------------

/**
 * Living annuity against a guaranteed life annuity, expressed the only way a
 * calculator honestly can: as the conditions under which each one wins.
 *
 * THIS FUNCTION NEVER RECOMMENDS. It never says "buy the annuity". It says: the
 * living annuity wins if you net more than X% a year net of every fee, or if
 * you die within Y years of purchase. Both are arithmetic.
 *
 * BREAK-EVEN IS IN YEARS FROM PURCHASE, NEVER AS AN AGE. A break-even age
 * embeds a mortality assumption we do not have; years from purchase is pure
 * division and needs none.
 *
 * The guaranteed income is an INPUT, from a real quote or from an explicitly
 * labelled illustration. Nothing here prices it.
 *
 * BOTH "X% a year" thresholds are REAL, so both value the guaranteed stream on
 * ITS OWN escalation — which is why `guaranteedEscalationAnnual` has to say how
 * it steps, exactly as a drawdown income does. Only when the quote escalates at
 * inflation is it level in real terms; a level-nominal quote decays at
 * inflation, and valuing it as though it were level real reports the required
 * NOMINAL return under a REAL label.
 */
export function livingVsGuaranteed({
  capital,
  guaranteedMonthlyIncome,
  // NOT defaulted. Both thresholds now value the quote on its own escalation,
  // so a default of 0 silently prices a CPI-linked quote as level-nominal: on
  // the CPI-linked worked example the for-life bar falls from 6.17% real to
  // 0.66% real. `escalation` is refused in resolveEscalation for the same reason.
  guaranteedEscalationAnnual,
  guaranteedEscalationFrequency = null,
  guaranteedQuoteSource,
  inflation,
  livingReturnRate,
  // NOT defaulted — see projectRetirementPayout. A default of 'real' read every
  // supplied rate as already net of inflation, which is the whole inflation
  // rate wrong for the usual case, and it made netAnnualRates' own refusal
  // unreachable from here.
  livingReturnBasis,
  livingAnnualFee = 0,
  horizonYears,
  timing,
}) {
  requireFinite(capital, 'capital');
  if (capital <= 0) throw new PayoutRefusal('capital must be positive', { capital });
  requireFinite(guaranteedMonthlyIncome, 'guaranteedMonthlyIncome');
  if (guaranteedMonthlyIncome <= 0) {
    throw new PayoutRefusal('the guaranteed income must be positive', { guaranteedMonthlyIncome });
  }
  requireRate(inflation, 'inflation');
  requireTiming(timing);
  if (!guaranteedQuoteSource || typeof guaranteedQuoteSource !== 'string') {
    throw new PayoutRefusal(
      'say where the guaranteed income came from — a real quote reference, or an explicit ' +
      'illustration label. We do not price guaranteed annuities here, so an unattributed ' +
      'income figure has no standing to be compared against anything.',
      { guaranteedQuoteSource }
    );
  }
  if (guaranteedEscalationAnnual == null) {
    throw new PayoutRefusal(
      `state how the guaranteed income escalates: 0 for a quote level in rands, ${inflation} ` +
      `for one linked to inflation, or the quoted fixed rate. Both real-return bars value the ` +
      `quote on its own escalation, and on the same capital and first payment the level and ` +
      `the CPI-linked readings put the for-life bar about 5.5 percentage points apart, so ` +
      `there is no safe default.`,
      { guaranteedEscalationAnnual, guaranteedEscalationFrequency, inflation }
    );
  }
  requireRate(guaranteedEscalationAnnual, 'guaranteedEscalationAnnual');

  const months = monthsFromYears(horizonYears, 'horizonYears');
  const rates = netAnnualRates({
    returnRate: livingReturnRate, returnBasis: livingReturnBasis,
    annualFee: livingAnnualFee, inflation,
  });

  // The guaranteed income, restated in REAL terms so it can be compared with a
  // level-real living-annuity income at all. A level-nominal quote is always
  // bigger on day one and is typically behind within about fifteen years; that
  // is what crossoverYears measures.
  const realEscalation = (1 + guaranteedEscalationAnnual) / (1 + inflation) - 1;
  const guaranteedIsLevelReal = Math.abs(realEscalation) < 1e-15;

  // A quote that escalates has to say whether it steps monthly or on the policy
  // anniversary, for the same reason a drawdown income does: the two are about
  // 2.5% apart over thirty years. A level quote (escalation 0) does not step at
  // all, so the question does not arise and no answer is demanded.
  if (guaranteedEscalationAnnual !== 0
    && guaranteedEscalationFrequency !== ESCALATION_FREQUENCY.MONTHLY
    && guaranteedEscalationFrequency !== ESCALATION_FREQUENCY.ANNUAL) {
    throw new PayoutRefusal(
      `a guaranteed income escalating at ` +
      `${(guaranteedEscalationAnnual * 100).toFixed(2)}% a year must say whether it steps ` +
      `monthly or on the policy anniversary. Real quotes step annually; the identity with a ` +
      `level real income needs monthly steps; the gap is about 2.5% over 30 years.`,
      { guaranteedEscalationAnnual, guaranteedEscalationFrequency }
    );
  }
  const escFrequency = guaranteedEscalationAnnual === 0
    ? ESCALATION_FREQUENCY.MONTHLY // meaningless for a level quote; both routes agree exactly
    : guaranteedEscalationFrequency;

  // Correction (f): the reachability guard is a TIMING question, and it has to
  // run BEFORE anything divides by (capital - income).
  //
  // Paid in advance the annuity factor tends to 1 as the rate rises, so the
  // income can never exceed the capital and a target at or above it is
  // unreachable at every rate. Paid in ARREAR the factor tends to zero instead,
  // so every positive income is reachable at some rate and the identical guard
  // would reject perfectly valid input. Gating it on timing is the whole point;
  // an ungated version is a confident rejection of a real answer.
  if (timing === ADVANCE && guaranteedMonthlyIncome >= capital) {
    throw new PayoutRefusal(
      `paid in advance, a pot of ${capital} can never support a first payment of ` +
      `${guaranteedMonthlyIncome} at any rate of return.`,
      { capital, guaranteedMonthlyIncome, timing }
    );
  }

  // The perpetual real return the living annuity must earn just to match the
  // guaranteed income and never run out. This is the mortality cross-subsidy
  // made visible: the gap between this and the horizon figure below is exactly
  // what the insurer can pay because it pools longevity risk and you cannot.
  //
  // BOTH thresholds are stated in REAL terms, so BOTH must value the guaranteed
  // stream on ITS OWN escalation. A level-nominal quote is not level in real
  // terms — it decays at inflation — and pricing it as though it were turns the
  // required NOMINAL return into a number labelled "real": on the level-nominal
  // worked example the for-life bar read 10.01% real, a bar no fund clears,
  // against a true bar of 4.27% real. That flips the very decision this
  // function exists to inform, and it contradicts the module's own doctrine
  // that real versus nominal is labelled by CASHFLOW, never by rate.
  const perpetualAnnualEffective = perpetualRealAnnualEffective({
    capital,
    income: guaranteedMonthlyIncome,
    inflation,
    escalation: guaranteedEscalationAnnual,
    realEscalation,
    escalationFrequency: escFrequency,
    timing,
  });

  const horizonAnnualEffective = solveRate(
    (realAnnual) => capital / guaranteedRealPvFactor({
      realAnnual,
      inflation,
      escalation: guaranteedEscalationAnnual,
      escalationFrequency: escFrequency,
      months,
      timing,
    }) - guaranteedMonthlyIncome,
    { guess: 0.02 }
  );

  // What the living annuity actually pays on the assumed return, both ways.
  const livingRealMonthly = perPeriod(annualEffective(rates.realAnnual), MONTHS_PER_YEAR);
  const livingDepleting = capital / annuityPvFactor(livingRealMonthly, months, timing);
  const livingPreserving = rates.realAnnual > 0
    ? (timing === ADVANCE
      ? (capital * livingRealMonthly) / (1 + livingRealMonthly)
      : capital * livingRealMonthly)
    : null;

  // Undiscounted capital return: how long before the guaranteed annuity has
  // simply handed back the money it was given. Before that point the living
  // annuity's residual capital is worth more to your heirs.
  const capitalReturnedYears = guaranteedEscalationAnnual === 0
    ? capital / (guaranteedMonthlyIncome * MONTHS_PER_YEAR)
    : solveCapitalReturnYears(
      capital, guaranteedMonthlyIncome, guaranteedEscalationAnnual, escFrequency
    );

  // When the guaranteed income's real value drops below the living annuity's.
  let crossoverYears = null;
  let crossoverNote = null;
  const drift = (1 + inflation) / (1 + guaranteedEscalationAnnual) - 1;
  if (guaranteedMonthlyIncome <= livingDepleting) {
    crossoverNote = 'the guaranteed income starts below the living annuity income, so there is '
      + 'no crossover to find';
  } else if (drift <= 0) {
    crossoverNote = 'the guaranteed income escalates at or above inflation, so its real value '
      + 'never falls below the living annuity income';
  } else {
    crossoverYears = Math.log(guaranteedMonthlyIncome / livingDepleting) / Math.log(1 + drift);
  }

  return Object.freeze({
    preTax: true,
    capital: money(capital),
    guaranteed: Object.freeze({
      firstMonthlyPayment: money(guaranteedMonthlyIncome),
      escalationAnnual: guaranteedEscalationAnnual,
      escalationFrequency: guaranteedEscalationAnnual === 0 ? null : escFrequency,
      levelInRealTerms: guaranteedIsLevelReal,
      realEscalationAnnual: realEscalation,
      quoteSource: guaranteedQuoteSource,
      note: 'taken as an input. This module does not price guaranteed life annuities.',
    }),
    living: Object.freeze({
      depletingOverHorizon: money(livingDepleting),
      preservingCapital: livingPreserving == null ? null : money(livingPreserving),
      horizonYears,
      timing,
      realAnnualNetOfFees: rates.realAnnual,
    }),
    livingAnnuityWinsIf: Object.freeze({
      netRealReturnForLife: Object.freeze({
        annualEffective: perpetualAnnualEffective,
        annualNominalConvertibleMonthly: nominalFromEffective(perpetualAnnualEffective, MONTHS_PER_YEAR),
        statement:
          `the living annuity matches this income for life only if it nets more than ` +
          `${(perpetualAnnualEffective * 100).toFixed(2)}% a year in REAL terms, after every ` +
          `fee, forever`,
      }),
      netRealReturnForHorizon: Object.freeze({
        annualEffective: horizonAnnualEffective,
        annualNominalConvertibleMonthly: nominalFromEffective(horizonAnnualEffective, MONTHS_PER_YEAR),
        statement:
          `or more than ${(horizonAnnualEffective * 100).toFixed(2)}% a year in real terms if ` +
          `you accept a hard stop after ${horizonYears} years with nothing left`,
      }),
      orDeathWithinYearsOfPurchase: Object.freeze({
        years: capitalReturnedYears,
        statement:
          `or if death comes within ${capitalReturnedYears.toFixed(2)} years of purchase, ` +
          `before the guaranteed annuity has paid back the capital it was given. Years from ` +
          `purchase, not an age — an age would need a mortality assumption we do not have.`,
      }),
    }),
    crossoverYears,
    crossoverNote,
    caveats: Object.freeze([
      'Before tax.',
      'This is a risk-transfer decision, not a return-maximisation one. A living annuity means '
      + 'you keep the capital AND the longevity risk; a guaranteed annuity means the insurer '
      + 'takes both. No calculator settles that.',
      'A living annuity leaves capital to heirs; a guaranteed annuity generally does not beyond '
      + 'any guarantee term. If post-death outcomes do not matter to you, that materially '
      + 'changes the comparison.',
      'The gap between the for-life and the fixed-horizon return requirements IS the mortality '
      + 'cross-subsidy — what the insurer can pay by pooling longevity risk.',
    ]),
  });
}

/**
 * PV at purchase of the guaranteed stream, per R1 of FIRST CASH payment, at the
 * nominal rate a given real annual effective return implies.
 *
 * WHY THE NOMINAL FACTOR IS THE ANSWER. The capital is spent at month 0, where
 * a nominal rand and a purchase-date real rand are the same rand, so "the real
 * return that makes the capital buy this stream" is just the nominal break-even
 * converted by exact Fisher. What has to be pinned is what G IS: the first rand
 * the insurer pays, because that is what a quote states, what the result
 * prints as firstMonthlyPayment, and what the capital-return clock pays out.
 *
 * Arrear used to be valued differently — as the advance factor pulled back one
 * month at the REAL rate, which reads G as the purchase-date real value of a
 * month-end payment, i.e. a first cash payment of G(1+pi)^(1/12). The bars came
 * out 4-5bp too high at every escalation, and the "only if" was false in cash: a
 * fund netting 2bp under the stated bar paid a level quote forever.
 *
 * Routed through escalatingAnnuityPvFactor, not re-derived, so the monthly-
 * versus-annual step, the (1+g) divisor and the modified rate stay in one
 * place: the guaranteed side is valued with the same primitive as the living one.
 */
function guaranteedRealPvFactor({
  realAnnual, inflation, escalation, escalationFrequency, months, timing,
}) {
  const nominalAnnual = (1 + realAnnual) * (1 + inflation) - 1;
  return escalatingAnnuityPvFactor({
    nominalAnnual,
    // Recomputed from nominalAnnual so the Fisher triple is exact rather than
    // merely consistent to a rounding.
    realAnnual: (1 + nominalAnnual) / (1 + inflation) - 1,
    inflation,
    escalation,
    escalationFrequency,
    months,
    timing,
  });
}

/**
 * The real annual effective return at which the living annuity matches the
 * guaranteed income FOREVER, on that income's own escalation.
 *
 * Closed form for a level or monthly-stepping quote, because the goldens pin it
 * to six decimals and a bisection would not be exact there. Annual steps have
 * no closed form — the twelve level payments inside each policy year do not
 * collapse — so that case is solved.
 */
function perpetualRealAnnualEffective({
  capital, income, inflation, escalation, realEscalation, escalationFrequency, timing,
}) {
  if (escalation === 0 || escalationFrequency === ESCALATION_FREQUENCY.MONTHLY) {
    // A REAL growing perpetuity whose real payments move at g a month. Stated
    // in real terms rather than solved in nominal terms and converted: the two
    // are algebraically identical, but at escalation === inflation the real
    // form gives g = 0 exactly, where the round trip through the nominal rate
    // loses about 7e-9 to cancellation.
    //
    // `income` is the first CASH payment (see guaranteedRealPvFactor), so its
    // purchase-date real value depends on when it lands: `income` itself in
    // advance, but `income` deflated by one month in arrear. Leaving that
    // deflator out read the quote as paying income x (1+pi)^(1/12).
    //   advance  capital = income (1+r)/(r-g) -> r = (income + capital g)/(capital - income)
    //   arrear   capital = firstReal/(r-g)    -> r = firstReal/capital + g,
    //            firstReal = income / (1+pi)^(1/12)
    const gMonthly = perPeriod(annualEffective(realEscalation), MONTHS_PER_YEAR);
    const firstReal = timing === ADVANCE
      ? income
      : income / (1 + perPeriod(annualEffective(inflation), MONTHS_PER_YEAR));
    const rMonthly = timing === ADVANCE
      ? (income + capital * gMonthly) / (capital - income)
      : firstReal / capital + gMonthly;
    if (!(rMonthly > -1) || !(rMonthly > gMonthly) || !Number.isFinite(rMonthly)) {
      throw new PayoutRefusal(
        'the guaranteed income is at least as large as the capital itself, so no return ' +
        'matches it in perpetuity.',
        { capital, income }
      );
    }
    return Math.pow(1 + rMonthly, MONTHS_PER_YEAR) - 1;
  }

  return solveRate(
    (realAnnual) => {
      const nominalAnnual = (1 + realAnnual) * (1 + inflation) - 1;
      // At or below the escalation the sum diverges: an income rising as fast
      // as the money grows is infinitely expensive. Reported as "the capital is
      // never enough" so the bracket search walks past it rather than throwing.
      if (nominalAnnual <= escalation) return -income;
      const iMonthly = perPeriod(annualEffective(nominalAnnual), MONTHS_PER_YEAR);
      // Twelve level payments a policy year, then the year-blocks as a growing
      // perpetuity-due at the nominal rate. In arrear every cash payment lands
      // one month later, so the whole stream is one NOMINAL month further off —
      // not one real month, which would read the quote as G(1+pi)^(1/12).
      const factor = annuityPvFactor(iMonthly, MONTHS_PER_YEAR, timing)
        * ((1 + nominalAnnual) / (nominalAnnual - escalation));
      return capital / factor - income;
    },
    { guess: 0.02 }
  );
}

/** Years until an escalating guaranteed income has repaid the capital, undiscounted. */
function solveCapitalReturnYears(capital, monthlyIncome, escalation, escalationFrequency) {
  if (escalationFrequency === ESCALATION_FREQUENCY.MONTHLY) {
    // Monthly steps: no level block to interpolate across, so walk the payments
    // and interpolate inside the single month that crosses.
    let paidMonthly = 0;
    for (let t = 1; t <= 200 * MONTHS_PER_YEAR; t++) {
      const pay = monthlyIncome * Math.pow(1 + escalation, (t - 1) / MONTHS_PER_YEAR);
      if (paidMonthly + pay >= capital) {
        return (t - 1 + (capital - paidMonthly) / pay) / MONTHS_PER_YEAR;
      }
      paidMonthly += pay;
    }
    throw new NoSolutionError(
      'this income does not repay the capital within 200 years',
      { capital, monthlyIncome, escalation }
    );
  }
  // Paid monthly, escalating annually on the anniversary. Walk whole years,
  // then interpolate inside the year the total crosses — the crossing is linear
  // within a year because the payment is level inside it.
  let paid = 0;
  for (let year = 0; year < 200; year++) {
    const yearly = monthlyIncome * MONTHS_PER_YEAR * Math.pow(1 + escalation, year);
    if (paid + yearly >= capital) {
      return year + (capital - paid) / yearly;
    }
    paid += yearly;
  }
  throw new NoSolutionError(
    'this income does not repay the capital within 200 years',
    { capital, monthlyIncome, escalation }
  );
}
