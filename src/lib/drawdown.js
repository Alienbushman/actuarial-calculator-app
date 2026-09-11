// Decumulation: spending a pot down, and the several different questions that
// all sound like "is this enough?".
//
// THE ONE THING THIS MODULE EXISTS TO KEEP APART.
//
// "Am I allowed to draw this?" and "will this last?" are different questions
// with different answers, and a South African living annuity is the place they
// diverge most violently. A 17.5% drawdown is perfectly legal and will halve
// the income inside a decade. A 2.5% drawdown is legally forced on an annuitant
// who wanted to draw nothing at all. So compliance and sustainability are
// modelled as two separate shapes here, each carrying its own `kind` tag, and
// combinedVerdict() refuses to produce a single verdict unless it is handed
// both. There is no code path that turns a compliance pass into an
// "affordable", because there is no field on the compliance object that could
// carry one.
//
// EVERY OUTPUT HERE IS PRE-TAX. Living annuity income is taxed as income at
// marginal rates. Modelling that without verified brackets would manufacture
// false precision; satax.js owns tax, and the caller composes.
//
// CONVENTIONS ARE STAMPED ON THE NUMBER, NEVER ASSUMED.
// "The 4% rule" has at least four defensible values depending on whether the
// income is annual or monthly and whether it is paid in advance or in arrear.
// A withdrawal rate without its {frequency, timing} stamp is not a number a
// second person can reproduce, so every rate and income this module returns
// carries a frozen `convention` block, and every function takes its timing
// explicitly — there is no default that silently picks one.
//
// THE MONEY BASIS IS A PROPERTY OF THE CASHFLOW, NOT OF THE RATE.
// "R20,000 a month, level" and "R20,000 a month rising with CPI" are different
// cashflows, and an implementer who reads "discount at the real rate" and
// applies it to the first one has silently answered a different question. So
// `moneyBasis` ('real' | 'nominal') is a required input describing the
// CASHFLOW, it is echoed on every result, and nothing here infers it.

import { roundCents, floorCents, ceilCents, requireFinite, requireRate } from './money.js';

import { perPeriod, toEffectiveAnnual, annualEffective, netOfFee, realFromNominal } from './rates.js';

import { ARREAR, ADVANCE, annuityPvFactor, pvGrowingAnnuity, discountFactor, accumulationFactor } from './tvm.js';

import { solveRate } from './solve.js';

export { ARREAR, ADVANCE };

/**
 * Thrown wherever the inputs cannot support an answer.
 *
 * `.reason` is plain English meant to be rendered verbatim to a person. A
 * refusal that says "invalid input" teaches nobody anything; a refusal that
 * says which two numbers are in conflict, and why, is the most useful output
 * this module ever produces.
 */
export class DrawdownError extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'DrawdownError';
    this.reason = reason;
    this.detail = detail;
  }
}

/** Payment frequencies whose periods divide a year exactly. */
export const FREQUENCY = Object.freeze({
  ANNUAL: 'annual',
  SEMIANNUAL: 'semiannual',
  QUARTERLY: 'quarterly',
  MONTHLY: 'monthly',
});

const PERIODS_PER_YEAR = Object.freeze({
  annual: 1,
  semiannual: 2,
  quarterly: 4,
  monthly: 12,
});

// Weekly and fortnightly are deliberately absent. 52 weeks is not a year, so
// "weekly" needs a day-count convention to mean anything, and guessing one
// would put an unsourced approximation underneath every answer in the module.
export function periodsPerYear(frequency) {
  const p = PERIODS_PER_YEAR[frequency];
  if (p === undefined) {
    throw new DrawdownError(
      `frequency must be one of ${Object.keys(PERIODS_PER_YEAR).join(', ')}; got ${JSON.stringify(frequency)}`,
      { frequency }
    );
  }
  return p;
}

function requireTiming(timing) {
  if (timing !== ARREAR && timing !== ADVANCE) {
    throw new DrawdownError(
      `timing must be '${ADVANCE}' (paid at the start of each period, which is how a pension or ` +
      `living annuity income actually arrives) or '${ARREAR}' (paid at the end); got ${JSON.stringify(timing)}. ` +
      'The difference is exactly one period of interest and it is never assumed here.',
      { timing }
    );
  }
  return timing;
}

// The cashflow's money basis, not the rate's. See the header note.
function requireMoneyBasis(moneyBasis) {
  if (moneyBasis !== 'real' && moneyBasis !== 'nominal') {
    throw new DrawdownError(
      "moneyBasis must be 'real' (the income is level in today's purchasing power, so the rate you " +
      "pass must be a real rate) or 'nominal' (the income is level in rands, so the rate must be " +
      'nominal). It describes the CASHFLOW, and it is required because a real rate applied to a ' +
      'level nominal income silently answers a different question.',
      { moneyBasis }
    );
  }
  return moneyBasis;
}

function requireCents(value, name) {
  if (!Number.isInteger(value)) {
    throw new DrawdownError(
      `${name} must be a whole number of cents (integer), got ${value}. Money crossing a boundary ` +
      'in this library is integer cents so that schedules reconcile exactly rather than nearly.',
      { [name]: value }
    );
  }
  if (!Number.isSafeInteger(value)) {
    throw new DrawdownError(`${name}: ${value} is beyond exact-cent range`, { [name]: value });
  }
  return value;
}

// The same sanity ceiling everywhere a horizon is turned into a loop. A horizon
// is a modelling choice, not a memory budget, and a projection nobody can read
// is a denial of service dressed as an answer.
const MAX_HORIZON_PERIODS = 12000;

/**
 * Years -> whole periods, refusing rather than truncating.
 *
 * 20.05 years at monthly frequency is 240.6 payments. Truncating loses a whole
 * payment and quietly breaks every round-trip test in the suite; rounding
 * changes the term the user asked for. Neither is ours to choose silently.
 */
function wholePeriods(years, p) {
  requireFinite(years, 'years');
  if (years < 0) throw new DrawdownError(`years must not be negative (got ${years})`, { years });
  const raw = years * p;
  const n = Math.round(raw);
  if (Math.abs(raw - n) > 1e-9) {
    throw new DrawdownError(
      `${years} years at ${p} payments a year is ${raw} payments, which is not a whole number. ` +
      'Pass a term that lands on a whole payment (for one month, pass 1/12) rather than letting ' +
      'this be truncated — a lost part-payment is invisible and breaks every round trip.',
      { years, periodsPerYear: p, rawPeriods: raw }
    );
  }
  if (n > MAX_HORIZON_PERIODS) {
    throw new DrawdownError(`${n} periods is beyond any sane horizon`, { periods: n });
  }
  return n;
}

/**
 * The escalation convention, refused rather than defaulted.
 *
 * This is hoisted out of incomePvFactor because incomePvFactor is not on every
 * path that takes the argument: howLongWillMoneyLast never calls it, and
 * projectDrawdown only calls it when solving the income. Anything that reached
 * escalationMultiplier instead fell through to the ANNUAL branch, so a mistyped
 * 'per-period' silently answered the other question — and the two answers differ
 * by ~2.46% on the module's own worked example, which is far too small to notice
 * and far too large to ignore.
 */
function requireEscalationFrequency(escalationFrequency) {
  if (escalationFrequency !== 'annual' && escalationFrequency !== 'per_period') {
    throw new DrawdownError(
      `escalationFrequency must be 'annual' (the income steps on the contract anniversary, which is ` +
      "what real products do) or 'per_period' (it steps every payment, which is what closes the " +
      `real-versus-nominal identity exactly); got ${JSON.stringify(escalationFrequency)}`,
      { escalationFrequency }
    );
  }
  return escalationFrequency;
}

/**
 * Correction (h). The discount rate for an income escalating at e, when the
 * fund earns i:  j = (1+i)/(1+e) - 1.
 *
 * "Escalating income means discount at the real rate" is true ONLY when the
 * escalation equals inflation. A South African pension escalating at 75% of
 * CPI is neither a real nor a nominal cashflow, and the honest handling is to
 * use the ACTUAL escalation rate here, not CPI.
 *
 * Both arguments must be per the SAME period. j > 0 means the fund out-earns
 * the escalation; j <= 0 means the income outruns the fund and no finite pot
 * can pay it forever.
 */
export function escalationDiscountRate(ratePerPeriod, escalationPerPeriod) {
  requireRate(ratePerPeriod, 'ratePerPeriod');
  requireRate(escalationPerPeriod, 'escalationPerPeriod');
  return (1 + ratePerPeriod) / (1 + escalationPerPeriod) - 1;
}

/**
 * Correction (a). Net an annual fee off an annual rate, ANNUALLY, and hand back
 * a tagged annual rate ready for perPeriod().
 *
 * The wrong version — i_net = (1+i)*(1 - f/12) - 1 applied to an annual i —
 * charges one twelfth of the fee against a full year of growth. Net the fee at
 * annual scale first, convert second, never the other way round.
 */
export function netOfFeeAnnual(returnAnnual, annualFeeRate) {
  return annualEffective(netOfFee(toEffectiveAnnual(returnAnnual), annualFeeRate));
}

/**
 * A real annual rate from a nominal one, by the exact Fisher relation.
 * Convenience so that callers of this module never reach for subtraction.
 */
export function realReturnAnnual(nominalAnnual, annualInflation) {
  return annualEffective(realFromNominal(toEffectiveAnnual(nominalAnnual), annualInflation));
}

/**
 * PV, per R1 of FIRST payment, of an income stream over n periods.
 *
 * INDEX CONVENTION, stated once and relied on everywhere below:
 *   payment at period t is  pmt1 * (1+e)^k
 * where k = t-1 for per-period escalation, and k = floor((t-1)/p) for annual
 * escalation (the income steps only on the contract anniversary and is level
 * within each policy year). Under BOTH conventions the FIRST payment is
 * exactly pmt1, never pmt1*(1+e).
 *
 * This matters more than it looks. The identity between a nominal escalating
 * stream and a level real one only closes with a (1+e) divisor:
 *   pvGrowingAnnuity(1, e, i, n, arrear) === annuityPvFactor(j, n, arrear)/(1+e)
 * Omit the divisor and the two routes disagree by a fraction of a percent,
 * which reads exactly like a rounding problem and is not one.
 */
function incomePvFactor({ i, n, p, timing, escalation, escalationFrequency }) {
  requireEscalationFrequency(escalationFrequency);
  if (n === 0) return 0;
  if (escalation === 0) return annuityPvFactor(i, n, timing);

  if (escalationFrequency === 'per_period') {
    const ePeriod = Math.pow(1 + escalation, 1 / p) - 1;
    return pvGrowingAnnuity(1, ePeriod, i, n, timing);
  }

  {
    const yearCount = n / p;
    if (!Number.isInteger(yearCount)) {
      throw new DrawdownError(
        `annual escalation steps on the policy anniversary, so the term must be a whole number of ` +
        `years; ${n} payments at ${p} a year is ${yearCount} years`,
        { periods: n, periodsPerYear: p }
      );
    }
    // Each policy year is a level annuity of p payments; the years themselves
    // form a geometric annuity in advance, because year k's block is valued at
    // the START of year k.
    const annualRate = accumulationFactor(i, p) - 1;
    return annuityPvFactor(i, p, timing) * pvGrowingAnnuity(1, escalation, annualRate, yearCount, ADVANCE);
  }
}

function escalationMultiplier(t, p, escalation, escalationFrequency) {
  // Validated even when the escalation is zero: an unrecognised convention on a
  // level income is still a convention block that says something untrue.
  requireEscalationFrequency(escalationFrequency);
  if (escalation === 0) return 1;
  if (escalationFrequency === 'per_period') {
    const ePeriod = Math.pow(1 + escalation, 1 / p) - 1;
    return Math.pow(1 + ePeriod, t - 1);
  }
  return Math.pow(1 + escalation, Math.floor((t - 1) / p));
}

/**
 * The ANNUAL rate at which income is drawn in the first policy year, in cents:
 * the p payments of year one, each escalated and rounded the way
 * projectDrawdown's rows are.
 *
 * Not p times the first payment. Under 'per_period' the income steps every
 * period, so year one is a geometric sum and p x pmt1 understates it — and the
 * understated figure is precisely what a caller divides by the pot and hands to
 * complianceCheck, so the error runs in the direction of a false pass.
 *
 * It is a RATE, not an amount received, and it always spans p periods — even
 * when the term is shorter than a year. The band it is compared against is a
 * per-annum percentage; a stream that stops after three months was still being
 * drawn at its annual pace while it ran. Summing only the payments that arrive
 * understated that pace by a factor of p/n — the false-pass direction again —
 * and made sustainableIncome disagree with capitalStrategy, which reports p x
 * the payment, on identical inputs. Both now go through this one function.
 *
 * Reconciliation: where the term runs past the first year (n > p) this equals
 * the first p withdrawals of the matching schedule to the cent. Where n <= p it
 * cannot, and is not meant to: the schedule has at most p rows, and its last
 * row absorbs the rounding residue so that the balance closes exactly.
 */
function firstYearIncomeCents(firstPaymentCents, p, escalation, escalationFrequency) {
  let total = 0;
  for (let t = 1; t <= p; t++) {
    total += roundCents(firstPaymentCents * escalationMultiplier(t, p, escalation, escalationFrequency));
  }
  return total;
}

function conventionBlock({ frequency, p, timing, moneyBasis, escalation, escalationFrequency, years, i }) {
  return Object.freeze({
    frequency,
    periodsPerYear: p,
    timing,
    moneyBasis,
    cashflowShape: escalation === 0
      ? (moneyBasis === 'real' ? 'level_real' : 'level_nominal')
      : `escalating_at_${escalation}_${escalationFrequency}`,
    incomeEscalationAnnual: escalation,
    escalationFrequency,
    horizonYears: years,
    ratePerPeriod: i,
    preTax: true,
  });
}

// ---------------------------------------------------------------------------
// Sustainability: what a pot can pay, and for how long.
// ---------------------------------------------------------------------------

/**
 * The level (or escalating) income that exhausts a pot to a chosen terminal
 * value over a chosen horizon.
 *
 * This is an ARITHMETIC statement about one assumed return, not a safety
 * property and not a legal one. It says: if the fund earns exactly this every
 * period, the last payment lands and the balance is the terminal value. Nothing
 * about the probability of that return, and nothing about whether the draw is
 * inside a regulated band.
 */
export function sustainableIncome({
  potCents,
  returnAnnual,
  years,
  frequency,
  timing,
  moneyBasis,
  incomeEscalationAnnual = 0,
  escalationFrequency = 'annual',
  terminalValueCents = 0,
}) {
  requireCents(potCents, 'potCents');
  requireCents(terminalValueCents, 'terminalValueCents');
  requireTiming(timing);
  requireMoneyBasis(moneyBasis);
  requireEscalationFrequency(escalationFrequency);
  requireRate(incomeEscalationAnnual, 'incomeEscalationAnnual');
  if (potCents <= 0) {
    throw new DrawdownError('potCents must be positive — there is no income from nothing', { potCents });
  }
  // A terminal value is money LEFT OVER. A negative one is a debt, and its
  // present value is subtracted from the pot, so it inflates the drawable
  // amount above the pot and prices a drawdown that ends owing money as though
  // it were a sustainable income. capitalStrategy mode 'partial' already refuses
  // exactly this number; sustainableIncome is what capitalStrategy calls, so the
  // guard belongs here too or the refusal is one call deep and skippable.
  if (terminalValueCents < 0) {
    throw new DrawdownError(
      `a terminal value of ${(terminalValueCents / 100).toFixed(2)} is negative; a terminal value is ` +
      'what is left at the end, and a negative one is a loan, not a drawdown. Drawing income cannot ' +
      'put the fund into debt and still be called sustainable.',
      { potCents, terminalValueCents }
    );
  }

  const p = periodsPerYear(frequency);
  const n = wholePeriods(years, p);
  if (n === 0) {
    throw new DrawdownError('a zero-length horizon supports no payments', { years });
  }
  const i = perPeriod(returnAnnual, p);

  const factor = incomePvFactor({ i, n, p, timing, escalation: incomeEscalationAnnual, escalationFrequency });
  if (!(factor > 0)) {
    throw new DrawdownError(
      'the income stream has a non-positive present value, so no first payment solves this',
      { factor, i, n }
    );
  }

  const terminalPv = terminalValueCents * discountFactor(i, n);
  const drawablePv = potCents - terminalPv;
  if (drawablePv <= 0) {
    throw new DrawdownError(
      `keeping ${(terminalValueCents / 100).toFixed(2)} at the end needs ${(terminalPv / 100).toFixed(2)} ` +
      `set aside today, which is the whole pot of ${(potCents / 100).toFixed(2)} or more. There is no ` +
      'income left to draw; this needs contributions, not a drawdown.',
      { potCents, terminalValueCents, terminalPvCents: terminalPv }
    );
  }

  const firstPaymentCents = roundCents(drawablePv / factor);
  const finalMultiplier = escalationMultiplier(n, p, incomeEscalationAnnual, escalationFrequency);
  const yearOneCents = firstYearIncomeCents(firstPaymentCents, p, incomeEscalationAnnual, escalationFrequency);

  return Object.freeze({
    kind: 'sustainability-income',
    firstPaymentCents,
    finalPaymentCents: roundCents(firstPaymentCents * finalMultiplier),
    incomePerYearCents: yearOneCents,
    initialDrawdownRate: yearOneCents / potCents,
    potCents,
    terminalValueCents,
    periods: n,
    convention: conventionBlock({
      frequency, p, timing, moneyBasis,
      escalation: incomeEscalationAnnual, escalationFrequency, years, i,
    }),
    note:
      'Arithmetic sustainability at one assumed return, pre-tax. It is not a probability, and it is ' +
      'not a statement about whether this draw is inside any regulated band — see complianceCheck().',
  });
}

/**
 * Correction (c). The withdrawal rate that exactly exhausts a pot over a
 * horizon at a given real return — expressed as a fraction of the STARTING pot
 * per year, with the convention that produced it welded to it.
 *
 * At 2% real over 30 years this is 4.42% monthly-in-advance, 4.44%
 * monthly-in-arrear, 4.35% annually-in-advance and 4.46% annually-in-arrear.
 * All four are "the 4% rule" and they are not the same number, which is why
 * the stamp is inside the returned object rather than in a caption somewhere.
 *
 * This is the DETERMINISTIC equivalent of Bengen's rule, not the rule itself.
 * Bengen (1994) is a historical failure-rate statement computed on US asset
 * returns and US inflation over rolling 30-year spans from 1926, on a 50/50 US
 * stock/bond portfolio, before fees and before tax. It is not a South African
 * result and it is not a guarantee; this function returns arithmetic.
 */
export function safeWithdrawalRate({
  years,
  realReturnAnnual: realReturn,
  frequency,
  timing,
  terminalValueFraction = 0,
}) {
  requireTiming(timing);
  requireFinite(terminalValueFraction, 'terminalValueFraction');
  if (terminalValueFraction < 0 || terminalValueFraction >= 1) {
    throw new DrawdownError(
      'terminalValueFraction is the share of the STARTING pot you want left at the end, as a ' +
      `decimal in [0, 1); got ${terminalValueFraction}`,
      { terminalValueFraction }
    );
  }
  const p = periodsPerYear(frequency);
  const n = wholePeriods(years, p);
  if (n === 0) throw new DrawdownError('a zero-length horizon supports no withdrawal', { years });

  const i = perPeriod(realReturn, p);
  const factor = annuityPvFactor(i, n, timing);
  const drawable = 1 - terminalValueFraction * discountFactor(i, n);
  if (drawable <= 0) {
    throw new DrawdownError(
      'the terminal value you want to keep is worth the whole pot today, so the sustainable rate is zero or less',
      { terminalValueFraction, i, n }
    );
  }
  const perPeriodRate = drawable / factor;

  return Object.freeze({
    kind: 'sustainability-rate',
    // The headline: income in year one as a fraction of the starting pot.
    rate: perPeriodRate * p,
    ratePerPeriod: perPeriodRate,
    convention: conventionBlock({
      frequency, p, timing,
      moneyBasis: 'real',
      escalation: 0,
      escalationFrequency: 'annual',
      years, i,
    }),
    realReturnAnnualEffective: toEffectiveAnnual(realReturn),
    terminalValueFraction,
    periods: n,
    note:
      'The income is level in REAL terms: it rises with inflation each year, which is what Bengen ' +
      "specifies. Deterministic exhaustion at one assumed return — not a failure probability, and " +
      'never validated for South Africa.',
  });
}

/**
 * The same rate across a grid of horizons and real returns.
 *
 * The horizon is the whole story and it belongs on screen rather than behind a
 * click: at 2% real the sustainable rate runs from 7.70% over 15 years to 3.35%
 * over 45. A single "4%" hides that entirely.
 */
export function safeWithdrawalRateTable({
  horizonsYears,
  realReturnsAnnualEffective,
  frequency,
  timing,
  terminalValueFraction = 0,
}) {
  if (!Array.isArray(horizonsYears) || horizonsYears.length === 0) {
    throw new DrawdownError('horizonsYears must be a non-empty array of years', { horizonsYears });
  }
  if (!Array.isArray(realReturnsAnnualEffective) || realReturnsAnnualEffective.length === 0) {
    throw new DrawdownError(
      'realReturnsAnnualEffective must be a non-empty array of annual effective real rates, as decimals',
      { realReturnsAnnualEffective }
    );
  }
  const rows = horizonsYears.map((years) => Object.freeze({
    years,
    rates: Object.freeze(realReturnsAnnualEffective.map((r) =>
      safeWithdrawalRate({
        years,
        realReturnAnnual: annualEffective(r),
        frequency,
        timing,
        terminalValueFraction,
      }).rate
    )),
  }));

  return Object.freeze({
    kind: 'sustainability-rate-table',
    horizonsYears: Object.freeze([...horizonsYears]),
    realReturnsAnnualEffective: Object.freeze([...realReturnsAnnualEffective]),
    rows: Object.freeze(rows),
    convention: Object.freeze({
      frequency,
      periodsPerYear: periodsPerYear(frequency),
      timing,
      moneyBasis: 'real',
      cashflowShape: 'level_real',
      preTax: true,
    }),
  });
}

/**
 * Invert the rate: what real return does a chosen withdrawal rate silently
 * assume, if the pot is to last exactly the horizon?
 *
 * This is the number that reframes "4% is safe" into "4% is a bet that you
 * clear 1.27% real, after every fee". Monotone increasing in the return, so
 * the bracketing search is unconditional.
 */
export function impliedRealReturn({
  rate,
  years,
  frequency,
  timing,
  terminalValueFraction = 0,
}) {
  requireFinite(rate, 'rate');
  if (rate <= 0) {
    throw new DrawdownError('rate must be a positive fraction of the pot per year, e.g. 0.04 for 4%', { rate });
  }
  requireTiming(timing);
  const p = periodsPerYear(frequency);
  wholePeriods(years, p); // refuse a non-whole term before doing any solving

  const f = (annualReal) => safeWithdrawalRate({
    years,
    realReturnAnnual: annualEffective(annualReal),
    frequency,
    timing,
    terminalValueFraction,
  }).rate - rate;

  const solved = solveRate(f, { lo: -0.9899, hi: 5, guess: 0.02 });

  return Object.freeze({
    kind: 'sustainability-implied-return',
    realReturnAnnualEffective: solved,
    rate,
    years,
    convention: Object.freeze({
      frequency,
      periodsPerYear: p,
      timing,
      moneyBasis: 'real',
      cashflowShape: 'level_real',
      preTax: true,
    }),
    note:
      'The real return, net of every fee and before tax, that this withdrawal rate assumes if the ' +
      'pot is to last exactly this horizon and no longer.',
  });
}

/**
 * What return would a given pot need to pay a given income for a given term?
 *
 * CORRECTION (f), and it is the reason this function exists rather than a bare
 * call to solveRate. The guard "a pot smaller than one payment is unreachable
 * at any rate" is true for ADVANCE timing only: the first payment comes out
 * before any interest, so PV >= PMT however large the rate. Under ARREAR the
 * present value tends to ZERO as the rate grows, so every positive pot is
 * reachable at some (usually absurd) rate, and applying the advance guard there
 * rejects perfectly valid input. Hence the gate on timing.
 *
 * A NEGATIVE answer is an answer, not an error: a very large pot paying a small
 * income implies a negative required return, and clamping it would be a lie.
 *
 * `plausibilityBand` is optional and must come from assumptions.js if supplied.
 * Without it no verdict is returned — this module has no sourced view on what
 * counts as an achievable long-run return, and inventing one is exactly the
 * unsourced authority the house rules forbid.
 */
export function solveRealReturnForIncome({
  potCents,
  incomeCents,
  years,
  frequency,
  timing,
  plausibilityBand = null,
}) {
  requireCents(potCents, 'potCents');
  requireCents(incomeCents, 'incomeCents');
  requireTiming(timing);
  if (potCents <= 0) throw new DrawdownError('potCents must be positive', { potCents });
  if (incomeCents <= 0) throw new DrawdownError('incomeCents must be positive', { incomeCents });

  const p = periodsPerYear(frequency);
  const n = wholePeriods(years, p);

  if (timing === ADVANCE && potCents <= incomeCents) {
    throw new DrawdownError(
      `unreachable: a pot of ${(potCents / 100).toFixed(2)} is less than one payment of ` +
      `${(incomeCents / 100).toFixed(2)}, and with income paid in advance the first payment comes out ` +
      'before any interest is earned. No rate solves this. (Paid in arrear it would be solvable, at ' +
      'an absurd rate — which is why this guard is gated on timing.)',
      { potCents, incomeCents, timing }
    );
  }

  // Solve on the FORCE of interest, delta = ln(1+annual), not on the annual
  // rate itself. Two reasons, both about the arrear branch above.
  //
  // Under arrear an under-funded pot genuinely needs an astronomical rate, so
  // the search has to reach out to millions of percent. Bisection's absolute
  // x-tolerance cannot be met out there: at a bracket around 25,000 the spacing
  // between adjacent doubles is already wider than the tolerance, so the search
  // stalls at the limit of the float and reports non-convergence on a root it
  // has actually found. In delta-space that same rate is about 10, where the
  // tolerance is reachable, and the map back is exact.
  //
  // It also spaces the search sensibly: equal steps in delta are equal
  // proportional steps in the accumulation factor, which is the scale the
  // answer actually lives on.
  const f = (delta) =>
    incomeCents * annuityPvFactor(perPeriod(annualEffective(Math.expm1(delta)), p), n, timing) - potCents;

  const annual = Math.expm1(solveRate(f, {
    lo: Math.log(1 - 0.9899),
    hi: Math.log(1e6),
    guess: Math.log1p(0.05),
    // The residual is in cents on a pot that may be millions of rand, so a flat
    // 1e-10 y-tolerance is unreachable; scale it to the size of the pot.
    yTol: Math.abs(potCents) * 1e-12,
  }));

  let verdict = null;
  let verdictWithheld = null;
  if (plausibilityBand === null) {
    verdictWithheld =
      'no plausibility reference range was supplied, so no verdict is offered. Pass one from ' +
      'assumptions.js, with its as-of stamp and source, if the interface needs to say whether this ' +
      'return is achievable.';
  } else {
    const { lowRate, highRate } = plausibilityBand;
    if (typeof lowRate !== 'number' || typeof highRate !== 'number') {
      throw new DrawdownError(
        'plausibilityBand must be {lowRate, highRate} as decimal annual effective real rates',
        { plausibilityBand }
      );
    }
    verdict = annual > highRate ? 'above the supplied reference range'
      : annual < lowRate ? 'below the supplied reference range'
        : 'inside the supplied reference range';
  }

  return Object.freeze({
    kind: 'sustainability-required-return',
    realReturnAnnualEffective: annual,
    realRatePerPeriod: perPeriod(annualEffective(annual), p),
    potCents,
    incomeCents,
    periods: n,
    convention: Object.freeze({
      frequency,
      periodsPerYear: p,
      timing,
      moneyBasis: 'real',
      cashflowShape: 'level_real',
      preTax: true,
    }),
    verdict,
    verdictWithheld,
    plausibilityBand,
    note:
      'Net of all fees and before tax. A negative answer is a real answer: a large pot paying a ' +
      'small income requires a negative real return.',
  });
}

/**
 * How long will the money last?
 *
 * Three answers, deliberately, because each is wrong on its own:
 *   - `neverDepletes` with the boundary income, when the draw is at or below
 *     what the fund earns. The naive log form takes the log of a non-positive
 *     number here and returns NaN or a negative month count.
 *   - the exact integer-cent simulation, which is what actually happens: some
 *     whole payments and then one short final one.
 *   - the closed form in fractional periods, for the "12.55 years" headline.
 *
 * Escalation is handled by correction (h): a stream escalating at e, discounted
 * at i, is a level stream discounted at j = (1+i)/(1+e)-1. For annual steps
 * there is no single-rate closed form, so `closedFormPeriods` is null and says
 * why rather than quietly reporting the per-period approximation.
 */
export function howLongWillMoneyLast({
  balanceCents,
  withdrawalCents,
  returnAnnual,
  frequency,
  timing,
  moneyBasis,
  incomeEscalationAnnual = 0,
  escalationFrequency = 'annual',
  currentAgeYears = null,
  maxPeriods = 12000,
}) {
  requireCents(balanceCents, 'balanceCents');
  requireCents(withdrawalCents, 'withdrawalCents');
  requireTiming(timing);
  requireMoneyBasis(moneyBasis);
  // Checked here rather than left to escalationMultiplier: the never-depletes
  // branch returns without ever reaching the simulation loop.
  requireEscalationFrequency(escalationFrequency);
  requireRate(incomeEscalationAnnual, 'incomeEscalationAnnual');
  if (withdrawalCents <= 0) throw new DrawdownError('withdrawalCents must be positive', { withdrawalCents });
  if (balanceCents <= 0) throw new DrawdownError('balanceCents must be positive', { balanceCents });

  const p = periodsPerYear(frequency);
  const i = perPeriod(returnAnnual, p);
  const due = timing === ADVANCE ? 1 : 0;

  // PV per R1 of first payment of the income continuing FOREVER. Finite only
  // when the fund out-earns the escalation; infinite means no pot funds it
  // forever, so it always depletes.
  let perpetuityFactor = null;
  if (escalationFrequency === 'per_period' || incomeEscalationAnnual === 0) {
    const ePeriod = incomeEscalationAnnual === 0 ? 0 : Math.pow(1 + incomeEscalationAnnual, 1 / p) - 1;
    if (i > ePeriod) perpetuityFactor = Math.pow(1 + i, due) / (i - ePeriod);
  } else {
    const annualRate = accumulationFactor(i, p) - 1;
    if (annualRate > incomeEscalationAnnual) {
      perpetuityFactor = annuityPvFactor(i, p, timing) * (1 + annualRate) / (annualRate - incomeEscalationAnnual);
    }
  }

  const boundaryIncomeCents = perpetuityFactor === null ? null : balanceCents / perpetuityFactor;
  const neverDepletes = perpetuityFactor !== null && withdrawalCents <= boundaryIncomeCents + 1e-9;

  // The closed form, in fractional periods. Only for a single escalation rate
  // applied every period (or none) — the annual-step case has no such form.
  let closedFormPeriods = null;
  let closedFormWithheld = null;
  if (escalationFrequency === 'per_period' || incomeEscalationAnnual === 0) {
    const ePeriod = incomeEscalationAnnual === 0 ? 0 : Math.pow(1 + incomeEscalationAnnual, 1 / p) - 1;
    const j = escalationDiscountRate(i, ePeriod);
    if (!neverDepletes) {
      // balance = W * a(j,n) * (1+i)^due / (1+e), so a(j,n) = balance*(1+e)/(W*(1+i)^due).
      const a = (balanceCents * (1 + ePeriod)) / (withdrawalCents * Math.pow(1 + i, due));
      if (Math.abs(j) < 1e-12) {
        closedFormPeriods = a;
      } else {
        const x = 1 - j * a;
        closedFormPeriods = x > 0 ? -Math.log(x) / Math.log1p(j) : null;
      }
    }
  } else {
    closedFormWithheld =
      'the income steps only on the contract anniversary, so it is not a single-rate geometric ' +
      'stream and has no closed-form term. The integer-cent simulation below is the answer.';
  }

  let fullPayments = 0;
  let finalPaymentCents = null;
  let periodsUntilDepleted = null;
  let hitCap = false;

  if (!neverDepletes) {
    let bal = balanceCents;
    for (let t = 1; t <= maxPeriods; t++) {
      const want = roundCents(withdrawalCents * escalationMultiplier(t, p, incomeEscalationAnnual, escalationFrequency));
      const growthFirst = timing === ARREAR ? roundCents(bal * i) : 0;
      const available = bal + growthFirst;
      if (available <= 0) { periodsUntilDepleted = t; finalPaymentCents = 0; break; }
      if (want >= available) {
        finalPaymentCents = available;
        periodsUntilDepleted = t;
        break;
      }
      fullPayments = t;
      const afterDraw = timing === ADVANCE ? bal - want : available - want;
      bal = timing === ADVANCE ? afterDraw + roundCents(afterDraw * i) : afterDraw;
      if (t === maxPeriods) hitCap = true;
    }
    if (periodsUntilDepleted === null && !hitCap) hitCap = true;
  }

  const forAge = closedFormPeriods !== null
    ? closedFormPeriods / p
    : (periodsUntilDepleted !== null ? periodsUntilDepleted / p : null);

  let ageAtDepletion = null;
  if (currentAgeYears !== null && !neverDepletes && forAge !== null) {
    requireFinite(currentAgeYears, 'currentAgeYears');
    const atAge = currentAgeYears + forAge;
    ageAtDepletion = Object.freeze({
      years: Math.floor(atAge),
      months: Math.round((atAge - Math.floor(atAge)) * 12),
    });
  }

  return Object.freeze({
    kind: 'sustainability-longevity',
    neverDepletes,
    boundaryIncomeCents: boundaryIncomeCents === null ? null : Math.floor(boundaryIncomeCents),
    fullPaymentsSupported: neverDepletes ? null : fullPayments,
    finalPaymentCents,
    periodsUntilDepleted,
    yearsUntilDepleted: forAge,
    closedFormPeriods,
    closedFormWithheld,
    reachedPeriodCap: hitCap,
    ageAtDepletion,
    convention: conventionBlock({
      frequency, p, timing, moneyBasis,
      escalation: incomeEscalationAnnual, escalationFrequency,
      years: null, i,
    }),
    note: neverDepletes
      ? 'At this rate of return the income never exhausts the pot. That is arithmetic about one ' +
        'assumed return, not a guarantee about markets.'
      : 'The final payment is short: the whole payments run out first and the last one is whatever ' +
        'the balance covers.',
  });
}

// ---------------------------------------------------------------------------
// Capital preservation versus capital depletion — ONE function, one toggle.
// ---------------------------------------------------------------------------

/**
 * Preserve the capital in real terms, spend it to zero, or land on a chosen
 * terminal value. One function, because they are one decision — and because two
 * functions is how the two answers end up computed on different timings and
 * quietly compared against each other.
 *
 * 'preserve' means preserving REAL value: drawing only the real return, so the
 * capital keeps its purchasing power indefinitely. Drawing the NOMINAL return
 * instead preserves the rand figure while the purchasing power erodes at CPI —
 * a materially worse strategy that many people believe is preservation. To model
 * that, pass a nominal return with moneyBasis 'nominal' and read the label.
 *
 * A non-positive real return makes preservation impossible: there is no real
 * return to live on. This refuses rather than returning zero.
 */
export function capitalStrategy({
  potCents,
  returnAnnual,
  frequency,
  timing,
  moneyBasis,
  mode,
  years = null,
  terminalValueCents = 0,
}) {
  requireCents(potCents, 'potCents');
  requireTiming(timing);
  requireMoneyBasis(moneyBasis);
  if (potCents <= 0) throw new DrawdownError('potCents must be positive', { potCents });
  if (mode !== 'preserve' && mode !== 'deplete' && mode !== 'partial') {
    throw new DrawdownError(
      `mode must be 'preserve' (live off the return, capital intact), 'deplete' (spend it to zero ` +
      `over the horizon) or 'partial' (land on a chosen terminal value); got ${JSON.stringify(mode)}`,
      { mode }
    );
  }

  const p = periodsPerYear(frequency);
  const i = perPeriod(returnAnnual, p);
  const due = timing === ADVANCE ? 1 : 0;

  const preserveIncome = () => {
    if (i <= 0) {
      throw new DrawdownError(
        'capital cannot be preserved at a non-positive return: there is no return to live on, so any ' +
        'income at all eats the capital. Choose a horizon and spend it down, or change the return.',
        { ratePerPeriod: i }
      );
    }
    // Perpetuity: pmt/i in arrear, pmt*(1+i)/i in advance. Invert for pmt.
    return roundCents((potCents * i) / Math.pow(1 + i, due));
  };

  const depleteIncome = (terminal) => {
    if (years === null) {
      throw new DrawdownError(
        'spending capital down needs a horizon: "how long" is the whole question, and an uplift ' +
        'quoted without its horizon is meaningless',
        { mode }
      );
    }
    return sustainableIncome({
      potCents,
      returnAnnual,
      years,
      frequency,
      timing,
      moneyBasis,
      terminalValueCents: terminal,
    }).firstPaymentCents;
  };

  let incomeCents;
  let terminalCents;
  if (mode === 'preserve') {
    incomeCents = preserveIncome();
    terminalCents = potCents; // in the money basis declared above
  } else if (mode === 'deplete') {
    if (terminalValueCents !== 0) {
      throw new DrawdownError(
        "mode 'deplete' spends the capital to zero; to keep something at the end use mode 'partial'",
        { terminalValueCents }
      );
    }
    incomeCents = depleteIncome(0);
    terminalCents = 0;
  } else {
    requireCents(terminalValueCents, 'terminalValueCents');
    if (terminalValueCents < 0 || terminalValueCents > potCents) {
      throw new DrawdownError(
        `a terminal value of ${(terminalValueCents / 100).toFixed(2)} is negative or larger than the ` +
        `pot of ${(potCents / 100).toFixed(2)}; drawing income cannot grow the capital past its start`,
        { potCents, terminalValueCents }
      );
    }
    incomeCents = depleteIncome(terminalValueCents);
    terminalCents = terminalValueCents;
  }

  // The comparison, computed at the SAME timing and frequency so it is a fair
  // one. Where the alternative cannot exist, say why instead of omitting it.
  let alternative = null;
  let alternativeWithheld = null;
  try {
    alternative = mode === 'preserve'
      ? Object.freeze({ mode: 'deplete', incomeCents: depleteIncome(0), terminalValueCents: 0, years })
      : Object.freeze({ mode: 'preserve', incomeCents: preserveIncome(), terminalValueCents: potCents, years: null });
  } catch (err) {
    if (!(err instanceof DrawdownError)) throw err;
    alternativeWithheld = err.reason;
  }

  const uplift = alternative === null ? null
    : mode === 'preserve'
      ? alternative.incomeCents / incomeCents
      : incomeCents / alternative.incomeCents;

  // The same function sustainableIncome uses, so the two same-named fields
  // cannot drift apart again. The income here is level, which makes it p x the
  // payment; routing it through the helper is what keeps that true by
  // construction rather than by coincidence.
  const yearOneCents = firstYearIncomeCents(incomeCents, p, 0, 'annual');

  return Object.freeze({
    kind: 'sustainability-strategy',
    mode,
    incomeCents,
    incomePerYearCents: yearOneCents,
    initialDrawdownRate: yearOneCents / potCents,
    potCents,
    terminalValueCents: terminalCents,
    alternative,
    alternativeWithheld,
    // How much more the depleting strategy pays than the preserving one.
    upliftFactor: uplift,
    costOfPreservationCents: alternative === null ? null
      : Math.abs((mode === 'preserve' ? alternative.incomeCents : incomeCents)
        - (mode === 'preserve' ? incomeCents : alternative.incomeCents)),
    convention: conventionBlock({
      frequency, p, timing, moneyBasis,
      escalation: 0, escalationFrequency: 'annual', years, i,
    }),
    note:
      "'Preserve' here means preserving REAL purchasing power when the return you passed is a real " +
      'return. Drawing the NOMINAL return preserves the rand figure only, and erodes at inflation. ' +
      'The uplift is horizon-dependent and must never be quoted without its horizon.',
  });
}

// ---------------------------------------------------------------------------
// The schedule: integer cents, reconciling exactly.
// ---------------------------------------------------------------------------

/**
 * The withdrawal that lands the closing balance exactly on `target`.
 *
 * Under ARREAR this is closed form. Under ADVANCE the withdrawal changes the
 * balance that earns interest, so it is a fixed point; because rounding to cents
 * makes the map a step function, a tiny integer search is more honest than a
 * formula that lands a cent out and calls it exact.
 */
function finalWithdrawalToLand(openingCents, i, timing, targetCents) {
  if (timing === ARREAR) {
    const growth = roundCents(openingCents * i);
    return { withdrawalCents: openingCents + growth - targetCents, growthCents: growth, exact: true };
  }
  const estimate = Math.round(targetCents / (1 + i));
  let best = null;
  for (let d = -8; d <= 8; d++) {
    const b = estimate + d;
    const growth = roundCents(b * i);
    const closing = b + growth;
    const miss = Math.abs(closing - targetCents);
    if (best === null || miss < best.miss) best = { b, growth, miss };
    if (miss === 0) break;
  }
  return {
    withdrawalCents: openingCents - best.b,
    growthCents: best.growth,
    exact: best.miss === 0,
  };
}

/**
 * A period-by-period drawdown schedule in integer cents.
 *
 * RECONCILIATION, by construction and re-checked before returning:
 *   every row:  closing = opening + growth - withdrawal
 *   every row:  capital = withdrawal - growth       (the bite out of the pot)
 *   totals:     sum(capital)    === opening - closing
 *               sum(withdrawal) === sum(capital) + sum(growth)
 *   solved:     closing         === terminalValueCents, exactly
 *
 * The balance is carried as an integer and never re-derived from a formula, so
 * there is no drift to accumulate. The one float per row is balance*rate, and it
 * is collapsed to an integer immediately.
 *
 * The FINAL row absorbs the residue left by rounding the level payment to whole
 * cents, and says so: `residueAbsorbedCents` and `isFinal` are on the row.
 */
export function projectDrawdown({
  openingBalanceCents,
  returnAnnual,
  years,
  frequency,
  timing,
  moneyBasis,
  withdrawalCents = null,
  solveIncome = false,
  incomeEscalationAnnual = 0,
  escalationFrequency = 'annual',
  terminalValueCents = 0,
}) {
  requireCents(openingBalanceCents, 'openingBalanceCents');
  requireCents(terminalValueCents, 'terminalValueCents');
  requireTiming(timing);
  requireMoneyBasis(moneyBasis);
  requireEscalationFrequency(escalationFrequency);
  requireRate(incomeEscalationAnnual, 'incomeEscalationAnnual');
  // Same reason as sustainableIncome: a schedule aimed at a negative closing
  // balance is a schedule that ends in debt, and finalWithdrawalToLand would
  // dutifully land on it.
  if (terminalValueCents < 0) {
    throw new DrawdownError(
      `a terminal value of ${(terminalValueCents / 100).toFixed(2)} is negative; a terminal value is ` +
      'what is left at the end, and a negative one is a loan, not a drawdown.',
      { openingBalanceCents, terminalValueCents }
    );
  }

  const p = periodsPerYear(frequency);
  const n = wholePeriods(years, p);
  const i = perPeriod(returnAnnual, p);

  let firstPaymentCents;
  if (solveIncome) {
    if (withdrawalCents !== null) {
      throw new DrawdownError(
        'pass either withdrawalCents or solveIncome:true, not both — otherwise it is ambiguous which ' +
        'one the schedule is meant to honour',
        { withdrawalCents, solveIncome }
      );
    }
    firstPaymentCents = sustainableIncome({
      potCents: openingBalanceCents,
      returnAnnual, years, frequency, timing, moneyBasis,
      incomeEscalationAnnual, escalationFrequency, terminalValueCents,
    }).firstPaymentCents;
  } else {
    if (withdrawalCents === null) {
      throw new DrawdownError(
        'give the schedule a withdrawalCents (the FIRST payment) or set solveIncome:true',
        {}
      );
    }
    requireCents(withdrawalCents, 'withdrawalCents');
    if (withdrawalCents <= 0) throw new DrawdownError('withdrawalCents must be positive', { withdrawalCents });
    firstPaymentCents = withdrawalCents;
  }

  const rows = [];
  let balance = openingBalanceCents;
  let depletedAtPeriod = null;

  for (let t = 1; t <= n; t++) {
    const scheduled = roundCents(firstPaymentCents * escalationMultiplier(t, p, incomeEscalationAnnual, escalationFrequency));
    let draw = scheduled;
    let residue = 0;
    let landedExactly = true;

    if (t === n && solveIncome) {
      const landed = finalWithdrawalToLand(balance, i, timing, terminalValueCents);
      residue = landed.withdrawalCents - scheduled;
      draw = landed.withdrawalCents;
      landedExactly = landed.exact;
    }

    // What the pot can actually pay this period. Under advance the payment
    // comes out before interest; under arrear the interest is credited first.
    const growthIfArrear = timing === ARREAR ? roundCents(balance * i) : 0;
    const available = timing === ADVANCE ? balance : balance + growthIfArrear;
    let shortfall = 0;
    if (draw > available) {
      shortfall = draw - available;
      draw = available > 0 ? available : 0;
    }

    const growth = timing === ADVANCE ? roundCents((balance - draw) * i) : growthIfArrear;
    const closing = balance + growth - draw;

    rows.push(Object.freeze({
      period: t,
      year: Math.ceil(t / p),
      openingCents: balance,
      growthCents: growth,
      withdrawalCents: draw,
      capitalCents: draw - growth,
      closingCents: closing,
      scheduledWithdrawalCents: scheduled,
      residueAbsorbedCents: residue,
      shortfallCents: shortfall,
      landedExactly,
      isFinal: t === n || shortfall > 0,
    }));

    balance = closing;
    if (shortfall > 0 || (balance <= 0 && t < n)) {
      depletedAtPeriod = t;
      break;
    }
  }

  let totalWithdrawal = 0;
  let totalGrowth = 0;
  let totalCapital = 0;
  for (const r of rows) {
    totalWithdrawal += r.withdrawalCents;
    totalGrowth += r.growthCents;
    totalCapital += r.capitalCents;
  }

  const closingBalanceCents = rows.length === 0 ? openingBalanceCents : rows[rows.length - 1].closingCents;

  // Self-check. If these ever fail the schedule is lying about its own
  // arithmetic, and a silent lie in a balance sheet is worse than a crash.
  if (totalCapital !== openingBalanceCents - closingBalanceCents) {
    throw new DrawdownError('schedule does not reconcile: capital drawn does not equal the fall in balance', {
      totalCapital, openingBalanceCents, closingBalanceCents,
    });
  }
  if (totalWithdrawal !== totalCapital + totalGrowth) {
    throw new DrawdownError('schedule does not reconcile: withdrawals do not equal capital plus growth', {
      totalWithdrawal, totalCapital, totalGrowth,
    });
  }

  return Object.freeze({
    kind: 'drawdown-schedule',
    granularity: 'period',
    rows: Object.freeze(rows),
    openingBalanceCents,
    closingBalanceCents,
    terminalValueCents,
    landedOnTerminalValue: closingBalanceCents === terminalValueCents,
    totals: Object.freeze({
      withdrawalCents: totalWithdrawal,
      growthCents: totalGrowth,
      capitalCents: totalCapital,
    }),
    firstPaymentCents,
    finalPaymentCents: rows.length === 0 ? null : rows[rows.length - 1].withdrawalCents,
    depletedAtPeriod,
    depleted: depletedAtPeriod !== null,
    periods: n,
    convention: conventionBlock({
      frequency, p, timing, moneyBasis,
      escalation: incomeEscalationAnnual, escalationFrequency, years, i,
    }),
    note:
      'Integer cents throughout; the final row absorbs the rounding residue and is labelled. Pre-tax.',
  });
}

/**
 * Roll a period schedule up into policy years. The yearly view is what a person
 * reads; the period view is what reconciles. Both must agree to the cent, and
 * the totals are carried across rather than recomputed so they cannot drift.
 */
export function toYearlySchedule(schedule) {
  if (!schedule || schedule.kind !== 'drawdown-schedule') {
    throw new DrawdownError('toYearlySchedule needs a schedule from projectDrawdown()', {});
  }
  const p = schedule.convention.periodsPerYear;
  const years = [];
  for (const r of schedule.rows) {
    const idx = r.year - 1;
    if (!years[idx]) {
      years[idx] = {
        year: r.year,
        openingCents: r.openingCents,
        growthCents: 0,
        withdrawalCents: 0,
        capitalCents: 0,
        closingCents: r.closingCents,
        periods: 0,
      };
    }
    const y = years[idx];
    y.growthCents += r.growthCents;
    y.withdrawalCents += r.withdrawalCents;
    y.capitalCents += r.capitalCents;
    y.closingCents = r.closingCents;
    y.periods += 1;
  }
  return Object.freeze({
    kind: 'drawdown-schedule',
    granularity: 'year',
    rows: Object.freeze(years.map((y) => Object.freeze(y))),
    openingBalanceCents: schedule.openingBalanceCents,
    closingBalanceCents: schedule.closingBalanceCents,
    terminalValueCents: schedule.terminalValueCents,
    landedOnTerminalValue: schedule.landedOnTerminalValue,
    totals: schedule.totals,
    firstPaymentCents: schedule.firstPaymentCents,
    finalPaymentCents: schedule.finalPaymentCents,
    depletedAtPeriod: schedule.depletedAtPeriod,
    depleted: schedule.depleted,
    periods: schedule.periods,
    periodsPerYear: p,
    convention: schedule.convention,
    note: schedule.note,
  });
}

// ---------------------------------------------------------------------------
// South African living annuity: the regulated band, and what it is NOT.
// ---------------------------------------------------------------------------

/**
 * The band is NOT hardcoded here, and this is not fussiness.
 *
 * The 2.5%-17.5% band is set by Government Notice No. 290, Gazette 32005 of
 * 11 March 2009, under paragraph (b) of the definition of "living annuity" in
 * section 1 of the Income Tax Act. It is NOT Regulation 28 and it is NOT an
 * FSCA rule — those are different instruments that get blamed for it constantly.
 * Contracts concluded before 21 February 2007 sit on 5%-20% unless the
 * annuitant agreed to be bound by the newer band, so there is not even one band
 * to hardcode. The COVID-era widening to 0.5%-20% has lapsed.
 *
 * And the honest part: the research pass that sourced GN 290 proved it says
 * 2.5/17.5 but could NOT prove that no later notice has re-prescribed
 * paragraph (b) — the same definition's paragraph (c) WAS re-prescribed in 2026,
 * so it is actively amended. A figure that might already be superseded must not
 * be frozen into a formula module. It comes from assumptions.js, with its as-of
 * stamp and its source, or this refuses.
 */
function requireBand(band) {
  if (!band || typeof band !== 'object') {
    throw new DrawdownError(
      'the living-annuity drawdown band must be supplied, from assumptions.js. This module will not ' +
      'assume 2.5%/17.5% or any other pair: the band is a ministerial notice under the Income Tax Act ' +
      'definition of "living annuity", it differs for contracts concluded before 21 February 2007, ' +
      'and it can be re-prescribed without this code changing.',
      { band }
    );
  }
  const { minRate, maxRate, asOf, sourceUrl } = band;
  if (typeof minRate !== 'number' || typeof maxRate !== 'number') {
    throw new DrawdownError(
      'band must carry {minRate, maxRate} as DECIMAL fractions of the asset value per year ' +
      '(0.025 and 0.175, not 2.5 and 17.5)',
      { band }
    );
  }
  if (!(minRate >= 0) || !(maxRate > 0) || minRate > 1 || maxRate > 1) {
    throw new DrawdownError(
      `band rates must be decimals in [0, 1]; got minRate ${minRate} and maxRate ${maxRate}. ` +
      'If you meant 2.5% and 17.5%, pass 0.025 and 0.175.',
      { minRate, maxRate }
    );
  }
  if (minRate > maxRate) {
    throw new DrawdownError(`band minRate ${minRate} is above maxRate ${maxRate}`, { minRate, maxRate });
  }
  if (typeof asOf !== 'string' || asOf.length === 0 || typeof sourceUrl !== 'string' || sourceUrl.length === 0) {
    throw new DrawdownError(
      'band must carry a non-empty asOf stamp and sourceUrl. A regulated limit without provenance is ' +
      'exactly the unsourced authority this library refuses to present — the reader has to be able to ' +
      'check whether the notice behind it is still the operative one.',
      { asOf, sourceUrl }
    );
  }
  return Object.freeze({ ...band });
}

/**
 * Is this income legally permitted? That is the ONLY question answered here.
 *
 * CORRECTION (i), and it is on the object rather than in a comment because
 * people read objects: the band is tested at the CONTRACT ANNIVERSARY against
 * the value of the assets, and at INCEPTION against the investment amount NET
 * OF COSTS. It is not a monthly test. GN 290 paragraph 2 is explicit that the
 * annuitant may not elect a different drawdown percentage at any other time, so
 * an interface offering a continuously draggable slider is modelling something
 * that does not exist.
 *
 * The returned object has NO sustainability field that could be read as a pass.
 * `sustainability` is null and `answersSustainability` is false, permanently.
 * To put the two together, hand both to combinedVerdict(), which refuses to
 * proceed on one.
 */
export function complianceCheck({
  assetValueCents,
  annualIncomeCents,
  band,
  testPoint,
  costsCents = 0,
}) {
  requireCents(assetValueCents, 'assetValueCents');
  requireCents(annualIncomeCents, 'annualIncomeCents');
  requireCents(costsCents, 'costsCents');
  const checked = requireBand(band);

  if (testPoint !== 'inception' && testPoint !== 'anniversary') {
    throw new DrawdownError(
      "testPoint must be 'inception' (the band applies to the investment amount NET OF COSTS) or " +
      "'anniversary' (it applies to the value of the assets on the contract anniversary). There is no " +
      'monthly test, and there is no test on any other day: the drawdown percentage may only be ' +
      're-elected on the anniversary.',
      { testPoint }
    );
  }
  if (assetValueCents <= 0) {
    throw new DrawdownError('assetValueCents must be positive', { assetValueCents });
  }
  if (testPoint === 'anniversary' && costsCents !== 0) {
    throw new DrawdownError(
      'costsCents applies only at inception. At the anniversary the band is tested against the value ' +
      'of the assets, gross.',
      { testPoint, costsCents }
    );
  }
  if (costsCents < 0) throw new DrawdownError('costsCents must not be negative', { costsCents });

  const testBaseCents = assetValueCents - costsCents;
  if (testBaseCents <= 0) {
    throw new DrawdownError(
      `costs of ${(costsCents / 100).toFixed(2)} consume the whole investment amount of ` +
      `${(assetValueCents / 100).toFixed(2)}; there is nothing to test the band against`,
      { assetValueCents, costsCents }
    );
  }

  const electedRate = annualIncomeCents / testBaseCents;
  // ROUNDING HAS A DIRECTION HERE, because these are legal limits rather than
  // estimates. The ceiling rounds DOWN and the floor rounds UP, so the amounts
  // this returns are always inside the band. Rounding both to the nearest cent
  // produces a "maximum" that is a half-cent over the maximum — harmless on a
  // R5m fund, and on a fund that has collapsed to a few thousand rand it is a
  // breach that a compliance screen has just told the annuitant was fine.
  const minAnnualIncomeCents = ceilCents(checked.minRate * testBaseCents);
  const maxAnnualIncomeCents = floorCents(checked.maxRate * testBaseCents);

  const belowMinimum = electedRate < checked.minRate;
  const aboveMaximum = electedRate > checked.maxRate;

  return Object.freeze({
    kind: 'living-annuity-compliance',
    compliant: !belowMinimum && !aboveMaximum,
    breach: belowMinimum ? 'below_minimum' : aboveMaximum ? 'above_maximum' : null,
    electedRate,
    electedAnnualIncomeCents: annualIncomeCents,
    minRate: checked.minRate,
    maxRate: checked.maxRate,
    minAnnualIncomeCents,
    maxAnnualIncomeCents,
    // What the law forces if the election is outside the band. Below the floor
    // this is not protection: the annuitant is compelled to draw, and to pay
    // income tax on money they did not want, in a year they may have wanted to
    // leave the fund alone.
    forcedAnnualIncomeCents: belowMinimum ? minAnnualIncomeCents : aboveMaximum ? maxAnnualIncomeCents : annualIncomeCents,
    testPoint,
    testBaseCents,
    assetValueCents,
    costsCents,
    testBasisDescription: testPoint === 'inception'
      ? 'the investment amount net of costs, tested once at inception'
      : 'the value of the assets, tested on the contract anniversary',
    band: checked,
    // Deliberately, permanently null. Compliance says nothing about survival.
    sustainability: null,
    answersSustainability: false,
    note:
      'This is a legal test and nothing more. A compliant drawdown is not a sustainable one: 17.5% is ' +
      'inside the band and collapses the income within a decade, and 2.5% is inside the band and may ' +
      'be far more than the fund earns. To say anything about whether the money lasts, compute a ' +
      'sustainability result separately and pass both to combinedVerdict(). Pre-tax.',
  });
}

/**
 * The only place the two questions are allowed to appear together, and it
 * refuses to run on one of them.
 *
 * The output keeps them in separate branches with separate labels. There is no
 * merged boolean, because there is no honest merged boolean: "legal and
 * probably fine" and "legal and certain to collapse" are both compliant.
 */
export function combinedVerdict({ compliance, sustainability }) {
  if (!compliance || compliance.kind !== 'living-annuity-compliance') {
    throw new DrawdownError(
      'combinedVerdict needs a compliance result from complianceCheck()',
      { got: compliance && compliance.kind }
    );
  }
  if (!sustainability || typeof sustainability.kind !== 'string' || !sustainability.kind.startsWith('sustainability-')) {
    throw new DrawdownError(
      'combinedVerdict needs a sustainability result too — from sustainableIncome(), ' +
      'howLongWillMoneyLast(), safeWithdrawalRate() or capitalStrategy(). It will not render a ' +
      'verdict from compliance alone, because "you are allowed to draw this" is not an answer to ' +
      '"will this last", and presenting one as the other is how people run out of money.',
      { got: sustainability && sustainability.kind }
    );
  }
  return Object.freeze({
    kind: 'living-annuity-verdict',
    legal: compliance,
    willItLast: sustainability,
    note:
      'Two answers, deliberately not merged. The first is about the law and is certain; the second is ' +
      'about a return assumption and is not. Both pre-tax.',
  });
}

/**
 * Year-by-year living annuity projection under the regulated band.
 *
 * THE STRUCTURAL POINT. A living annuity cannot run out, because the drawdown is
 * a percentage of whatever is left. The balance asymptotes toward zero and never
 * reaches it. Any model that reports "your living annuity is exhausted in year
 * N" is modelling a different product. So this loop is terminated by a year
 * count and NEVER by a depletion test — a depletion test here does not terminate.
 *
 * The real failure is the cap binding: once the wanted income exceeds the
 * maximum percentage of a shrinking balance, the income tracks the balance
 * downwards and the target is abandoned. `firstCappedYear` is the number that
 * matters on this screen.
 */
export function livingAnnuityProjection({
  startingCapitalCents,
  targetAnnualIncomeCents,
  returnAnnual,
  years,
  band,
  moneyBasis,
  timing,
  incomeEscalationAnnual = 0,
  inceptionCostsCents = 0,
}) {
  requireCents(startingCapitalCents, 'startingCapitalCents');
  requireCents(targetAnnualIncomeCents, 'targetAnnualIncomeCents');
  // Costs are money crossing the boundary like any other: a half-cent here put
  // a fractional balance into every row, and a negative "cost" silently ADDED
  // capital — R1m of negative costs turned a R5m fund into R6m. complianceCheck
  // already refuses both for its costsCents; the projection takes the same
  // number and must not be the laxer door.
  requireCents(inceptionCostsCents, 'inceptionCostsCents');
  if (inceptionCostsCents < 0) {
    throw new DrawdownError(
      `inception costs of ${(inceptionCostsCents / 100).toFixed(2)} are negative; costs reduce the ` +
      'investment amount and cannot add to it',
      { inceptionCostsCents }
    );
  }
  requireMoneyBasis(moneyBasis);
  requireTiming(timing);
  requireRate(incomeEscalationAnnual, 'incomeEscalationAnnual');
  const checked = requireBand(band);
  if (!Number.isInteger(years) || years <= 0) {
    throw new DrawdownError(
      `years must be a positive whole number of policy years; got ${years}. The band is tested on the ` +
      'contract anniversary, so a part-year has no anniversary to test.',
      { years }
    );
  }
  // The same ceiling wholePeriods applies. Without it a horizon of 100,000 was
  // accepted and returned 100,000 rows — and the tail of that projection is
  // where the small-balance pathologies below live.
  if (years > MAX_HORIZON_PERIODS) {
    throw new DrawdownError(`${years} policy years is beyond any sane horizon`, { years });
  }
  if (startingCapitalCents <= 0) throw new DrawdownError('startingCapitalCents must be positive', { startingCapitalCents });
  if (targetAnnualIncomeCents < 0) throw new DrawdownError('targetAnnualIncomeCents must not be negative', { targetAnnualIncomeCents });

  const annualRate = toEffectiveAnnual(returnAnnual);
  const rows = [];
  let balance = startingCapitalCents - inceptionCostsCents;
  if (balance <= 0) {
    throw new DrawdownError('inception costs consume the whole investment amount', { startingCapitalCents, inceptionCostsCents });
  }
  let firstCappedYear = null;
  let firstFlooredYear = null;

  for (let y = 1; y <= years; y++) {
    const wanted = roundCents(targetAnnualIncomeCents * Math.pow(1 + incomeEscalationAnnual, y - 1));
    const requestedRate = wanted / balance;
    // Same directional rounding as complianceCheck: the clamp must never itself
    // put the applied percentage outside the band. Once the cap binds and the
    // balance is small, a half-cent is no longer negligible against it.
    const minIncome = ceilCents(checked.minRate * balance);
    const maxIncome = floorCents(checked.maxRate * balance);

    // The two directional clamps can cross on a fund of a few cents: the floor
    // rounds UP and the ceiling rounds DOWN, so below roughly 1/maxRate cents
    // there is no whole-cent income that is both. The floor clamp runs second
    // and used to override the cap, emitting an applied rate ABOVE maxRate —
    // the exact breach the directional rounding exists to prevent. Refuse
    // instead: a fund below the resolution of the band is a fact, not a rate.
    if (maxIncome < minIncome) {
      throw new DrawdownError(
        `by policy year ${y} the fund has fallen to ${(balance / 100).toFixed(2)}, which is below the ` +
        `resolution of the band: the floor rounds up to ${minIncome} cent(s) a year and the ceiling ` +
        `rounds down to ${maxIncome}, so no whole-cent income is both at least the minimum and at most ` +
        'the maximum. The projection stops here rather than emitting a rate outside the band it is ' +
        'enforcing.',
        { year: y, openingCents: balance, minIncome, maxIncome, minRate: checked.minRate, maxRate: checked.maxRate }
      );
    }

    let income = wanted;
    let capped = false;
    let floored = false;
    if (income > maxIncome) { income = maxIncome; capped = true; if (firstCappedYear === null) firstCappedYear = y; }
    if (income < minIncome) { income = minIncome; floored = true; if (firstFlooredYear === null) firstFlooredYear = y; }

    // Income in advance is the living-annuity norm; the fund grows on what is
    // left after the draw. In arrear the whole balance grows and the draw comes
    // out at the anniversary.
    const afterDraw = timing === ADVANCE ? balance - income : balance;
    const growth = roundCents(afterDraw * annualRate);
    const closing = timing === ADVANCE ? afterDraw + growth : afterDraw + growth - income;

    // Reaching zero contradicts the structural claim this function is built on,
    // so it is refused rather than projected. The test sits on the CLOSING
    // balance of every row, not the opening of the next: checked at the top of
    // a year it never ran after the final one, so an arrear draw taken out of a
    // fund that had just lost 90% was returned overdrawn — a negative
    // finalBalanceCents beside a note saying the pot never hits zero. Rows past
    // a zero used to carry an appliedRate of NaN and a requestedRate of
    // Infinity, which no screen can render and no reader can challenge.
    if (closing <= 0) {
      throw new DrawdownError(
        `the fund closed policy year ${y} at ${(closing / 100).toFixed(2)}. A living annuity draws a ` +
        'PERCENTAGE of what is left, so it cannot reach zero, let alone go below it; if this projection ' +
        'did, the return assumed is outside what the product can survive and any schedule from here ' +
        'would be arithmetic on an empty or overdrawn fund.',
        { year: y, openingCents: balance, incomeCents: income, growthCents: growth, closingCents: closing }
      );
    }

    rows.push(Object.freeze({
      year: y,
      openingCents: balance,
      wantedAnnualIncomeCents: wanted,
      requestedRate,
      appliedRate: income / balance,
      annualIncomeCents: income,
      perMonthIncomeCents: roundCents(income / 12),
      capped,
      floored,
      growthCents: growth,
      closingCents: closing,
    }));

    balance = closing;
  }

  return Object.freeze({
    kind: 'living-annuity-projection',
    rows: Object.freeze(rows),
    startingCapitalCents,
    finalBalanceCents: balance,
    firstCappedYear,
    firstFlooredYear,
    // DERIVED from the rows that were actually computed, never asserted from
    // minRate > 0. That was a property of the continuous model, and the
    // integer-cent loop does not obey it: with a floor of zero the balance can
    // stall, and the band's own rounding can drive a tiny fund to nothing.
    // "Never depletes" has to mean "no row closed at or below zero".
    neverDepletes: rows.every((r) => r.closingCents > 0),
    band: checked,
    convention: Object.freeze({
      frequency: FREQUENCY.ANNUAL,
      periodsPerYear: 1,
      timing,
      moneyBasis,
      cashflowShape: incomeEscalationAnnual === 0
        ? (moneyBasis === 'real' ? 'level_real' : 'level_nominal')
        : `escalating_at_${incomeEscalationAnnual}_annual`,
      incomeEscalationAnnual,
      preTax: true,
    }),
    note:
      'The pot never hits zero; the income collapses instead. The year the cap first binds is the ' +
      'failure point, not a depletion year. Compliance with the band is assumed throughout by ' +
      'construction — that is a legal fact, not a sustainability one. Pre-tax.',
  });
}

// ---------------------------------------------------------------------------
// Sequence-of-returns risk.
// ---------------------------------------------------------------------------

const ORDERINGS = Object.freeze(['as_entered', 'reversed', 'worst_first', 'best_first']);

function orderSeries(series, ordering) {
  switch (ordering) {
    case 'as_entered': return [...series];
    case 'reversed': return [...series].reverse();
    // Stable ascending / descending: equal returns keep their entered order, so
    // the result does not depend on the sort implementation.
    case 'worst_first': return [...series].map((r, k) => [r, k])
      .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1])).map(([r]) => r);
    case 'best_first': return [...series].map((r, k) => [r, k])
      .sort((a, b) => (b[0] - a[0]) || (a[1] - b[1])).map(([r]) => r);
    default:
      throw new DrawdownError(
        `ordering must be one of ${ORDERINGS.join(', ')}; got ${JSON.stringify(ordering)}`,
        { ordering }
      );
  }
}

// `quantisePerPeriod` is what a real schedule does — a fund is worth a whole
// number of cents at every valuation point — and it is exactly why the
// zero-cashflow control below cannot be run through this path and still be
// called a proof: rounding to cents does NOT commute, so two orderings of the
// same returns land a cent or two apart with no cashflow at all. The control
// therefore runs unrounded, because the claim it is testing is about a product.
function runSequence(startCents, series, cashflowCents, cashflowTiming, quantisePerPeriod = true) {
  const quantise = quantisePerPeriod ? roundCents : (x) => x;
  let balance = startCents;
  const path = [];
  let ruinedInPeriod = null;
  for (let k = 0; k < series.length; k++) {
    const r = series[k];
    const opening = balance;
    let flowApplied = cashflowCents;
    if (cashflowTiming === 'start_of_period') {
      if (balance + cashflowCents < 0) { flowApplied = -balance; }
      balance = quantise((balance + flowApplied) * (1 + r));
    } else {
      balance = quantise(balance * (1 + r));
      if (balance + cashflowCents < 0) { flowApplied = -balance; }
      balance += flowApplied;
    }
    if (balance < 0) balance = 0;
    path.push(Object.freeze({
      period: k + 1,
      returnRate: r,
      openingCents: opening,
      cashflowCents: flowApplied,
      closingCents: balance,
    }));
    if (balance <= 0 && ruinedInPeriod === null) { ruinedInPeriod = k + 1; }
  }
  // A no-op when the path was quantised every period; the single rounding that
  // makes the unrounded control comparable in cents otherwise.
  return { terminalValueCents: roundCents(balance), path: Object.freeze(path), ruinedInPeriod };
}

/**
 * The same average return, in a different order.
 *
 * With NO cashflow the terminal value is a product, multiplication commutes,
 * and every ordering gives the identical answer — that control is the whole
 * proof that the effect is about cashflows, not about returns. The proof is
 * about the product, so the control is computed as one: quantising to whole
 * cents at every period is not commutative and would put a cent of ordering
 * "effect" into a case that has none. Add a cashflow
 * and ordering dominates, and the direction REVERSES between the two phases:
 * bad returns early are good for a saver (units bought cheap for longer) and
 * close to fatal for a retiree (units sold cheap, permanently shrinking the
 * base).
 *
 * Deterministic and seed-free by construction: it takes an explicit return
 * series and enumerates orderings. No sampling, no distribution assumption, and
 * therefore nothing here is a probability. These are illustrations of a
 * mechanism and must never be presented as odds.
 */
export function sequenceOfReturns({
  startingValueCents,
  annualReturns,
  annualCashflowCents = 0,
  cashflowTiming,
  orderings = ORDERINGS,
}) {
  requireCents(startingValueCents, 'startingValueCents');
  requireCents(annualCashflowCents, 'annualCashflowCents');
  if (startingValueCents <= 0) throw new DrawdownError('startingValueCents must be positive', { startingValueCents });
  if (!Array.isArray(annualReturns) || annualReturns.length === 0) {
    throw new DrawdownError(
      'annualReturns must be a non-empty array of decimal returns, e.g. [0.30, 0.10, 0.05, -0.20, -0.10]. ' +
      'It is supplied explicitly and never sampled: this function is deterministic on purpose.',
      { annualReturns }
    );
  }
  for (const r of annualReturns) requireRate(r, 'annualReturns entry');
  if (cashflowTiming !== 'start_of_period' && cashflowTiming !== 'end_of_period') {
    throw new DrawdownError(
      "cashflowTiming must be 'start_of_period' or 'end_of_period'; got " + JSON.stringify(cashflowTiming),
      { cashflowTiming }
    );
  }

  const results = {};
  const noFlowResults = {};
  for (const ordering of orderings) {
    const series = orderSeries(annualReturns, ordering);
    const run = runSequence(startingValueCents, series, annualCashflowCents, cashflowTiming);
    results[ordering] = Object.freeze({ ordering, series: Object.freeze(series), ...run });
    noFlowResults[ordering] = runSequence(startingValueCents, series, 0, cashflowTiming, false).terminalValueCents;
  }

  const names = Object.keys(results);
  const terminals = names.map((k) => results[k].terminalValueCents);
  const best = Math.max(...terminals);
  const worst = Math.min(...terminals);
  const noFlowValues = names.map((k) => noFlowResults[k]);
  const noFlowSpread = noFlowValues.length === 0 ? 0 : Math.max(...noFlowValues) - Math.min(...noFlowValues);
  const noFlowAgree = noFlowSpread === 0;

  const product = annualReturns.reduce((acc, r) => acc * (1 + r), 1);
  const geometricMeanReturn = Math.pow(product, 1 / annualReturns.length) - 1;

  return Object.freeze({
    kind: 'sequence-of-returns',
    orderings: Object.freeze(results),
    bestOrdering: names[terminals.indexOf(best)],
    worstOrdering: names[terminals.indexOf(worst)],
    spreadCents: best - worst,
    spreadAsFractionOfBest: best === 0 ? null : (best - worst) / best,
    geometricMeanReturn,
    // The control. Order-independent in exact arithmetic, so it is computed as
    // the product it is — unrounded, rounded once at the end — rather than
    // through the per-period integer-cent path, which does not commute.
    terminalValueWithNoCashflowCents: Object.freeze({ ...noFlowResults }),
    noCashflowOrderIndependent: noFlowAgree,
    // Reported rather than assumed away: whatever the orderings of the control
    // still disagree by, in cents. Zero is the expected value, not a promise.
    noCashflowSpreadCents: noFlowSpread,
    convention: Object.freeze({
      cashflowTiming,
      annualCashflowCents,
      periods: annualReturns.length,
      preTax: true,
    }),
    note:
      'Deterministic enumeration of orderings of ONE supplied return series. Not a simulation, not a ' +
      'sample, and emphatically not a probability: nothing here says how likely any ordering is. With ' +
      'zero cashflow the terminal value is a product, so ordering cannot change it — that control is ' +
      'what shows the effect belongs to the cashflows. It is computed unrounded and rounded once, ' +
      'because rounding to whole cents every period does NOT commute: the same zero-cashflow case run ' +
      'through the per-period schedule can differ by a cent or two between orderings, from rounding ' +
      'alone. noCashflowSpreadCents reports whatever is left rather than asserting zero.',
  });
}
