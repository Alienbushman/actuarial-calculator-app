// Uncertainty, handled honestly and without a dependency.
//
// ─────────────────────────────────────────────────────────────────────────────
// PRECISION IS NOT ACCURACY. Read this before trusting anything below.
// ─────────────────────────────────────────────────────────────────────────────
//
// A Monte Carlo returns numbers with as many digits as you ask for. Every one
// of those digits is an exact statement about the ASSUMED DISTRIBUTION and
// says nothing whatever about whether that distribution resembles the future.
// Running 200,000 paths instead of 10,000 buys you a tighter estimate OF THE
// MODEL. It does not buy you a better model.
//
// The model here is: independent lognormal returns, i.i.d. in log space, with
// one normal inflation draw per year. Real markets are not that. They have fat
// tails, volatility clustering (bad years arrive in clumps, which is precisely
// the thing that ruins a retiree), and some mean reversion. The i.i.d.
// assumption understates crashes.
//
// And the parameter the whole module is a function of — VOLATILITY — is the
// least knowable input on the page. A mean return can be argued from a century
// of data and still be wrong by 2pp. Volatility sets the WIDTH of every band
// and the level of every ruin probability here, and nobody's estimate of the
// next forty years' volatility is worth more than one significant figure. Move
// it from 14% to 18% and the ruin numbers move by more than any of the careful
// arithmetic elsewhere in this library. Treat the spread as an illustration of
// what uncertainty does, not as a measurement of how much there is.
//
// Which is why volatility is the one argument here that cannot be a bare
// number. "14%" is two different assumptions — the standard deviation of annual
// returns, or of their logarithms — and at a 10% mean the gap between them is
// 14% against 15.5%, worth four percentage points on the headline ruin figure.
// The caller declares the scale with simpleAnnualSd() or logAnnualSd() and this
// module converts; it does not substitute. See the volatility section below.
//
// One further hard limit: the generator's uniform is 32-bit, so it cannot
// express probabilities below 2^-32, which bounds |z| near 6. Over 2,000,000
// draws the largest magnitude seen was 5.13. THIS MODEL CONTAINS NO SCENARIO
// WORSE THAN ABOUT SIX SIGMA. The extreme percentiles (p5, p95) are the least
// trustworthy numbers this module produces and should be shown fainter than
// the interquartile range, not louder.
//
// That is also why the deterministic parts of this file exist. A scenario band
// and a sequence-of-returns demonstration make no probabilistic claim at all,
// and for questions where the inputs do not deserve a distribution they are the
// more honest instrument.
//
// ─────────────────────────────────────────────────────────────────────────────
// HOW MANY PATHS IS HONEST
// ─────────────────────────────────────────────────────────────────────────────
//
// Measured on Node: 10,000 paths x 40 years at monthly steps runs in about
// 160ms (2,000 paths 31ms; 5,000 81ms; 20,000 301ms; 50,000 744ms).
//
//   below 1,000   the sampling error swamps the answer. This module REFUSES
//                 rather than reporting a probability it cannot support.
//   1,000-2,000   a probability is reportable only to the nearest 5%.
//   10,000        the honest working default: the ruin probability's standard
//                 error is about half a percentage point, so a whole percent is
//                 the finest defensible rounding.
//   above 50,000  you are buying decimal places the assumptions cannot carry.
//                 The estimate of the model gets sharper; the model does not.
//
// 160ms is ten frames, so this cannot run in one go on a UI thread. Every run
// here is CHUNKED: createAccumulationRun()/createDrawdownRun() return an object
// whose .step(n) advances n paths and returns, so the caller schedules the
// chunks (about 500 paths each) however its host allows and renders progress in
// between. The generator and the output array live in the run's closure, so
// chunk boundaries are invisible to the result — a run split into 20 chunks
// returns exactly what the same run in one call returns.
//
// ─────────────────────────────────────────────────────────────────────────────
// PURITY
// ─────────────────────────────────────────────────────────────────────────────
//
// No clock, no globals, no platform randomness. Randomness comes from a seed
// the caller supplies and the UI displays; time comes in as a number of years.
// That is what makes a permalink reproduce the same percentiles: two runs at
// the same seed and the same path count are identical to the last bit.
//
// Note "and the same path count": changing paths changes which draws each path
// consumes, so it changes the answer at a fixed seed. Both must be echoed in
// any result block, and both are, in every result this module returns.

import { requireFinite, requireRate, roundMoney } from './money.js';
import { annualEffective, perPeriod, netOfFee } from './rates.js';
import { ARREAR, ADVANCE } from './tvm.js';
import { bisect, NoSolutionError } from './solve.js';

// ── Refusals ────────────────────────────────────────────────────────────────

/**
 * Thrown where the data or the sample cannot support an answer.
 *
 * Carries a plain-English `reason` the UI can render verbatim. A refusal is a
 * fact about our inputs; a fabricated number is a fact about nothing.
 */
export class RiskRefusalError extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'RiskRefusalError';
    this.reason = reason;
    this.detail = detail;
  }
}

// ── Constants that are conventions, not assumptions about the world ─────────
//
// Nothing in this file hardcodes a mean return, a volatility or an inflation
// rate. Those are claims about the future, they belong in assumptions.js with
// an as-of marker, and every entry point below REQUIRES them rather than
// defaulting them. The constants here are properties of the METHOD.

/** Below this the sampling error is larger than the thing being measured. */
export const MIN_PATHS_FOR_PROBABILITY = 1000;

/** The working default: fast enough to chunk, precise enough to round to 1%. */
export const HONEST_PATHS = 10000;

/** Paths per chunk. Roughly a frame's worth of work at monthly steps. */
export const SUGGESTED_CHUNK_PATHS = 500;

/**
 * The generator's state is 32 bits, so its period is 2^32 uniforms. Marsaglia
 * polar consumes about 1.27 uniforms per normal (2 per pair attempt, 2 normals
 * per accepted pair, 21.5% of pairs rejected). We refuse a run whose estimated
 * consumption approaches the period rather than letting the sequence wrap in
 * silence, which would correlate late paths with early ones and quietly break
 * the independence every percentile here assumes.
 */
export const PRNG_PERIOD = 2 ** 32;
const UNIFORMS_PER_NORMAL = 4 / Math.PI; // 1.2732; the polar acceptance rate is pi/4

/**
 * The magnitude beyond which this generator cannot produce a shock. Measured
 * max |z| over 2,000,000 draws was 5.13. Reported alongside every run so a
 * reader can see the model has no crash worse than this.
 */
export const NORMAL_TAIL_BOUND = 6;

// THERE IS NO DEFAULT INFLATION FLOOR, and there was one here until it was
// removed. Inflation is drawn normal, which is unbounded below, and a draw
// below -100% makes the cumulative price index negative and every real figure
// downstream nonsense — so a floor is needed. But the LEVEL of that floor is a
// claim about the world (the worst annual deflation considered possible; US CPI
// fell about 10% in 1932 is the usual anchor), and this file's whole discipline
// is that world-claims carry an as-of date and a provenance paragraph and live
// in assumptions.js, where a reader can argue with them. A -0.20 sitting in the
// constants block of a methods file was a forecast nobody sourced and nobody
// could edit, and it was applied silently as a default, which is the one thing
// this module refuses to do with meanReturn, volatility or meanInflation.
//
// So `inflationFloor` is REQUIRED at every entry point that clamps, exactly as
// meanInflation is. The clamp is still counted and reported
// (diagnostics.clampedInflationDraws), because a silent clamp is a model change
// disguised as a guard — but the count reports that the constant bound, not
// that the constant was right.
//
// The matching record belongs in assumptions.js as `assumption.inflationFloor`;
// that file is not this module's to edit.

export const ORDER_AS_GIVEN = 'as_given';
export const ORDER_WORST_FIRST = 'worst_first';
export const ORDER_BEST_FIRST = 'best_first';
export const ORDER_REVERSED = 'reversed';
export const ORDER_SHUFFLED = 'shuffled_seeded';

// ── Seeded PRNG ─────────────────────────────────────────────────────────────

/**
 * mulberry32 — the whole random-number generator, in six lines.
 *
 * Every step is integer arithmetic or Math.imul, which is exactly specified in
 * the language, so the sequence is bit-identical on every engine. That is the
 * property that matters: a permalink carrying a seed reproduces the same
 * percentiles on someone else's machine, or the seed was pointless.
 *
 * Not cryptographic and not trying to be. It is a statistical generator for a
 * projection, with a 2^32 period — see PRNG_PERIOD for why that is checked.
 */
export function mulberry32(seed) {
  requireFinite(seed, 'seed');
  if (!Number.isInteger(seed) || seed < 0 || seed >= PRNG_PERIOD) {
    throw new RangeError(`seed must be an integer in [0, ${PRNG_PERIOD}), got ${seed}`);
  }
  let a = seed;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Standard normal variates by the MARSAGLIA POLAR form of Box-Muller.
 *
 * The polar form, not the trigonometric one, for two reasons. It needs no
 * sin/cos. And the trig form evaluates log(u1), which is -Infinity when u1 is
 * exactly 0 — a value a 32-bit uniform CAN return, roughly once in 4.3 billion
 * draws, i.e. about once per few hundred large runs. The polar form's rejection
 * loop excludes q === 0 explicitly and cannot hit that singularity at all.
 *
 * Two variates come out of each accepted pair, so one is held in `spare`. That
 * carried state is exactly why the generator must be threaded through a whole
 * run and never rebuilt per path or per chunk: rebuilding it discards the spare
 * and restarts the uniform stream, which correlates paths through the seed
 * sequence and destroys the independence the percentiles assume.
 *
 * The loop rejects about 21.5% of pairs (1 - pi/4). It always terminates, but
 * not in constant time — one more reason the callers chunk rather than promise
 * a per-frame budget.
 */
export function makeNormalSampler(rng) {
  if (typeof rng !== 'function') throw new TypeError('makeNormalSampler needs a uniform generator function');
  let spare = null;
  return function normal() {
    if (spare !== null) {
      const s = spare;
      spare = null;
      return s;
    }
    let u, v, q;
    do {
      u = rng() * 2 - 1;
      v = rng() * 2 - 1;
      q = u * u + v * v;
    } while (q >= 1 || q === 0);
    const f = Math.sqrt(-2 * Math.log(q) / q);
    spare = v * f;
    return u * f;
  };
}

// ── Volatility, on a scale the caller has to declare ────────────────────────
//
// A BARE NUMBER IS NOT AN ANNUAL VOLATILITY, for the same reason rates.js
// refuses a bare number as an annual rate. "14% volatility" has two readings:
//
//   SIMPLE  the standard deviation of the ANNUAL EFFECTIVE return R — the
//           thing a fund factsheet reports, and the scale assumptions.js
//           declares for its volatility record.
//   LOG     the standard deviation of ln(1+R), which is the parameter a
//           lognormal process actually consumes.
//
// Substituting one for the other is not a rounding detail. At a 10% mean a 14%
// SIMPLE sd is a 12.6762% LOG sd, and feeding 0.14 straight into the log
// process runs the simulation at a 15.48% simple sd — a 10.6% overstatement of
// the single input every percentile and every ruin probability in this module
// is a pure function of. Measured on the 5% drawdown case, it is the difference
// between reporting 44% and reporting 48%. It widens the bands and lifts the
// ruin numbers, which is the direction that looks like prudence and is in fact
// a different model, asserted in the caller's name.
//
// The conversion, both ways, for 1+R lognormal with E[R] = m:
//
//     sd(R)     = (1+m) * sqrt(exp(sigma_log^2) - 1)
//     sigma_log = sqrt(ln(1 + (sd(R)/(1+m))^2))
//
// A deterministic fee cancels out of it: netting multiplies sd(R) and (1+m) by
// the same (1-f), so the ratio, and therefore sigma_log, does not move. The
// conversion is therefore done against the GROSS mean, which is the return the
// declared standard deviation describes.

export const SD_SIMPLE_ANNUAL = 'simple-annual-effective';
export const SD_LOG_ANNUAL = 'log-annual';

/** The standard deviation of the annual effective return — what a factsheet quotes. */
export function simpleAnnualSd(value) {
  requireFinite(value, 'simple annual standard deviation');
  if (value < 0) throw new RangeError('volatility must not be negative');
  return { value, scale: SD_SIMPLE_ANNUAL };
}

/** The standard deviation of ln(1+R) — what the lognormal process consumes. */
export function logAnnualSd(value) {
  requireFinite(value, 'log annual standard deviation');
  if (value < 0) throw new RangeError('volatility must not be negative');
  return { value, scale: SD_LOG_ANNUAL };
}

function assertTaggedSd(volatility) {
  if (
    !volatility || typeof volatility !== 'object' ||
    typeof volatility.value !== 'number' ||
    (volatility.scale !== SD_SIMPLE_ANNUAL && volatility.scale !== SD_LOG_ANNUAL)
  ) {
    throw new TypeError(
      'volatility must be tagged with its scale, by simpleAnnualSd() (the standard deviation of annual ' +
      'effective returns, which is what assumptions.js declares and what a factsheet quotes) or by ' +
      'logAnnualSd() (the standard deviation of log returns). A bare number is ambiguous between the two, ' +
      'and at a 10% mean the same 0.14 means either a 14% or a 15.5% spread of outcomes.'
    );
  }
  // The constructors check the value, but a tag is a plain object and does not
  // have to come from them: a permalink or a saved scenario deserialises one,
  // and JSON cannot tell a tag simpleAnnualSd() built from one typed by hand.
  // So the value is re-checked here, at the single door every consumer passes
  // through. A negative sd has to be refused rather than tolerated because it
  // is squared on the way in — the simple-scale conversion would silently
  // report -0.14 as a 12.7% log sd, and the log scale would hand a negative
  // number to a process that multiplies it by a normal draw.
  requireFinite(volatility.value, 'volatility.value');
  if (volatility.value < 0) {
    throw new RangeError(`volatility must not be negative, got ${volatility.value} on the ${volatility.scale} scale`);
  }
  return volatility;
}

/**
 * The LOG standard deviation implied by a tagged volatility, given the
 * arithmetic mean return the spread is quoted around.
 *
 * This is the only exit from the tagged world into the plain number the
 * process consumes, and it is the function that makes the two readings of "14%
 * volatility" produce visibly different simulations instead of silently the
 * same one.
 */
export function toLogAnnualSd(volatility, meanReturn) {
  assertTaggedSd(volatility);
  if (volatility.scale === SD_LOG_ANNUAL) return volatility.value;
  requireRate(meanReturn, 'meanReturn');
  const cv = volatility.value / (1 + meanReturn);
  return Math.sqrt(Math.log1p(cv * cv));
}

/**
 * The inverse: the standard deviation of the annual effective return implied by
 * a tagged volatility. Reported beside every run so a reader can check the
 * spread being simulated against the one they typed.
 */
export function toSimpleAnnualSd(volatility, meanReturn) {
  assertTaggedSd(volatility);
  if (volatility.scale === SD_SIMPLE_ANNUAL) return volatility.value;
  requireRate(meanReturn, 'meanReturn');
  return (1 + meanReturn) * Math.sqrt(Math.expm1(volatility.value * volatility.value));
}

// ── Lognormal returns ───────────────────────────────────────────────────────

/**
 * The log drift that makes exp(mu + sigma*z) have ARITHMETIC mean 1 + m.
 *
 *     mu_log = ln(1+m) - sigma^2/2
 *
 * THE MISSING TERM IS THE MOST EXPENSIVE ONE-LINE BUG IN THIS FILE. Using
 * mu_log = ln(1+m) makes the sampled mean gross return 1.11095 instead of
 * 1.10001 at sigma = 0.14 — an extra 1.1 percentage points a year, compounded
 * for the whole horizon, which is roughly a fifth of an equity risk premium
 * conjured out of a dropped half-variance.
 *
 * The other half of the same fact, which the UI must not hide: with the term
 * present the MEDIAN gross return is exp(mu_log) = 1.08927, below the 1.10 the
 * user typed. That is not an error. A lognormal's median sits below its mean,
 * and it is why compounding a constant mean return lands you near the mean of
 * the wealth distribution rather than the middle of it.
 */
export function lognormalLogDrift(meanReturn, volatility) {
  requireRate(meanReturn, 'meanReturn');
  // The half-variance term is defined on the LOG scale and on no other, so a
  // simple-scale tag is converted before it is squared, never substituted.
  const logSd = toLogAnnualSd(volatility, meanReturn);
  return Math.log1p(meanReturn) - (logSd * logSd) / 2;
}

/**
 * Per-step log drift and log standard deviation for a lognormal return process.
 *
 * FEES ARE NETTED ANNUALLY, THEN CONVERTED. An asset-based fee f multiplies
 * each year's gross return by (1-f), so the net arithmetic mean is
 * (1+m)(1-f)-1 — that is rates.netOfFee(), and it is applied to the ANNUAL
 * figure before any per-step conversion happens. Charging f/12 against a full
 * month of growth, or f against a monthly rate, is dimensionally wrong; the
 * first understates the fee's compounding and the second overstates it twelve-
 * fold. Since ln((1+m)(1-f)) = ln(1+m) + ln(1-f), spreading the resulting drift
 * evenly over the steps is exactly a geometric (1-f)^(1/steps) monthly charge,
 * which is what an asset fee actually is.
 *
 * Volatility scales as sigma/sqrt(steps): variance is additive over independent
 * steps, standard deviation is not. It is sigma_LOG that scales that way, which
 * is the second reason the scale has to be resolved before anything is divided
 * by a square root — a simple-scale sd has no such rule.
 *
 * THE SCALE IS RESOLVED AGAINST THE GROSS MEAN. A fee is a deterministic
 * multiplier: it scales sd(R) and (1+m) by the same (1-f), so it cancels out of
 * sigma_log entirely. Converting against the net mean instead would make a
 * fund's volatility depend on what its platform charges.
 */
export function returnProcess({ meanReturn, volatility, stepsPerYear, annualFeeRate = 0 }) {
  requireRate(meanReturn, 'meanReturn');
  assertTaggedSd(volatility);
  requireStepsPerYear(stepsPerYear);
  const netMeanReturn = annualFeeRate === 0 ? meanReturn : netOfFee(meanReturn, annualFeeRate);
  const logSd = toLogAnnualSd(volatility, meanReturn);
  const logDrift = lognormalLogDrift(netMeanReturn, logAnnualSd(logSd));
  return {
    grossMeanReturn: meanReturn,
    annualFeeRate,
    netMeanReturn,
    medianGrossReturn: Math.exp(logDrift),
    logDrift,
    logDriftPerStep: logDrift / stepsPerYear,
    // The declared volatility, on both scales, so the number that set the width
    // of every band below can be read off the result rather than inferred.
    volatility: { value: volatility.value, scale: volatility.scale },
    logAnnualSd: logSd,
    simpleAnnualSd: toSimpleAnnualSd(logAnnualSd(logSd), meanReturn),
    logSdPerStep: logSd / Math.sqrt(stepsPerYear),
    stepsPerYear,
  };
}

// ── Small shared helpers ────────────────────────────────────────────────────

function requireStepsPerYear(stepsPerYear) {
  requireFinite(stepsPerYear, 'stepsPerYear');
  if (!Number.isInteger(stepsPerYear) || stepsPerYear < 1) {
    throw new RangeError(`stepsPerYear must be a positive integer, got ${stepsPerYear}`);
  }
  return stepsPerYear;
}

function requireWholeYears(years) {
  requireFinite(years, 'years');
  if (!Number.isInteger(years) || years < 1 || years > 120) {
    throw new RangeError(`years must be a whole number between 1 and 120, got ${years}`);
  }
  return years;
}

function requireTiming(timing) {
  // House rule: timing is never defaulted. "R20,000 on the 1st" and "R20,000 on
  // the 31st" differ by a full period's growth, compounded for the horizon, and
  // a library that guesses picks the smaller number about half the time.
  if (timing !== ARREAR && timing !== ADVANCE) {
    throw new RangeError(
      `timing must be given explicitly as '${ARREAR}' (end of period) or '${ADVANCE}' (start of period), got ${JSON.stringify(timing)}`
    );
  }
  return timing;
}

function requireInflationFloor(inflationFloor) {
  // House rule: a claim about the world is never defaulted here. The floor is
  // the worst annual deflation the model is allowed to draw, and there is no
  // methodological value for it — only a judgement, which belongs in
  // assumptions.js with an as-of date beside meanInflation.
  if (inflationFloor === undefined || inflationFloor === null) {
    throw new RangeError(
      'inflationFloor must be given explicitly. It is the worst annual deflation this model may draw, which ' +
      'is a claim about the world and not a property of the method, so this module will not pick one for you. ' +
      'Pass it from assumptions.js alongside meanInflation.'
    );
  }
  requireRate(inflationFloor, 'inflationFloor');
  if (inflationFloor > 0) {
    throw new RangeError(`inflationFloor is a lower bound on inflation, so it cannot be positive, got ${inflationFloor}`);
  }
  return inflationFloor;
}

function requirePaths(paths) {
  requireFinite(paths, 'paths');
  if (!Number.isInteger(paths) || paths < 1) {
    throw new RangeError(`paths must be a positive integer, got ${paths}`);
  }
  if (paths < MIN_PATHS_FOR_PROBABILITY) {
    throw new RiskRefusalError(
      `${paths} paths is too few to report anything from. Below ${MIN_PATHS_FOR_PROBABILITY} paths the ` +
      'sampling error is larger than the differences you would be reading, so the answer would be noise ' +
      'wearing a percentage sign.',
      { paths, minimum: MIN_PATHS_FOR_PROBABILITY }
    );
  }
  return paths;
}

function checkPrngBudget({ paths, years, stepsPerYear }) {
  // Normals per path: one inflation draw per year plus one per step.
  const normals = paths * years * (stepsPerYear + 1);
  const uniforms = normals * UNIFORMS_PER_NORMAL;
  if (uniforms >= PRNG_PERIOD) {
    throw new RiskRefusalError(
      'this run would consume more random numbers than the generator has, so the sequence would wrap and ' +
      'later paths would repeat earlier ones — which looks like an answer and is not one. Reduce the path ' +
      'count, the horizon, or the steps per year.',
      { estimatedUniforms: Math.round(uniforms), period: PRNG_PERIOD, paths, years, stepsPerYear }
    );
  }
  return { estimatedNormals: normals, estimatedUniforms: Math.round(uniforms), period: PRNG_PERIOD };
}

// ── Percentiles and sampling error ──────────────────────────────────────────

/**
 * The percentile convention, in ONE place.
 *
 * index = min(n-1, floor(f*n)) on an ascending sort. Written down and shared
 * because the alternative — each calculator picking floor, ceil or an
 * interpolation on the fly — is how two panels on the same page disagree about
 * p95 forever over an off-by-one nobody can find.
 */
export function percentileFromSorted(sorted, fraction) {
  requireFinite(fraction, 'fraction');
  if (fraction < 0 || fraction > 1) throw new RangeError(`fraction must be in [0,1], got ${fraction}`);
  const n = sorted.length;
  if (n === 0) throw new RiskRefusalError('there are no samples to take a percentile of, so there is no answer to give', { n });
  return sorted[Math.min(n - 1, Math.floor(fraction * n))];
}

/**
 * Where a given value sits in a sorted sample, as a percentage of paths below
 * it. This is what turns an unfalsifiable adjective ("pessimistic") into a
 * measured statement ("the 15.8th percentile of the modelled distribution").
 */
export function empiricalPercentileOf(sorted, value) {
  requireFinite(value, 'value');
  const n = sorted.length;
  if (n === 0) throw new RiskRefusalError('there are no samples to take a percentile of, so there is no answer to give', { n });
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return (lo / n) * 100;
}

/**
 * Non-parametric standard error of a sample quantile, from order statistics.
 *
 * The count of samples below the f-quantile is Binomial(n, f), so its standard
 * deviation is sqrt(f(1-f)n) ORDER STATISTICS. Stepping that many places either
 * side of the quantile's index and halving the gap gives a standard error in
 * rand without assuming the wealth distribution is anything in particular —
 * which matters, because it very much is not normal.
 */
export function quantileStandardError(sorted, fraction) {
  const n = sorted.length;
  if (n === 0) throw new RiskRefusalError('there are no samples, so there is nothing to put an error bar around', { n });
  const spread = Math.sqrt(fraction * (1 - fraction) * n);
  const centre = fraction * n;
  const lo = Math.max(0, Math.min(n - 1, Math.floor(centre - spread)));
  const hi = Math.max(0, Math.min(n - 1, Math.ceil(centre + spread)));
  return (sorted[hi] - sorted[lo]) / 2;
}

/** Binomial standard error of a proportion. Zero at p = 0 or 1, which is why it is not the whole story. */
export function binomialStandardError(p, paths) {
  requireFinite(p, 'p');
  requirePaths(paths);
  if (p < 0 || p > 1) throw new RangeError(`p must be in [0,1], got ${p}`);
  return Math.sqrt((p * (1 - p)) / paths);
}

/**
 * The rule of three: having seen zero events in n independent trials, the 95%
 * upper bound on the true rate is about 3/n.
 *
 * This exists so that "0 out of 10,000 paths ran out" is never printed as "a 0%
 * chance of running out". The binomial standard error at p = 0 is exactly zero,
 * which reads as certainty and is the opposite of what a zero count means.
 */
export function ruleOfThreeUpperBound(paths) {
  requirePaths(paths);
  return 3 / paths;
}

/** The grids a probability may be reported on, finest first. */
const PROBABILITY_GRIDS = [0.01, 0.05];

/**
 * Report an already-computed probability estimate at the precision its own
 * standard error supports.
 *
 * THE ONE ROUNDING RULE, so that a second estimator cannot quietly grow a
 * second one. `probabilityReport` (a count out of n) and `ruinWhileAlive` (a
 * survival-weighted sample mean) both land here, which is the whole point: the
 * weighted estimator used to carry its own inline copy of the grid loop, and
 * the copy had lost both the rule-of-three floor and the refusal.
 *
 * The rule: take the FINEST grid whose step is at least two standard errors —
 * 1% when the standard error is under half a point, 5% when it is under 2.5 —
 * and refuse beyond that. Then one more step, which is the part an inline copy
 * always drops: if the estimate ROUNDS TO ZERO (or to one) on that grid, there
 * is no point estimate to print, because "0%" is a claim of impossibility and
 * a sample cannot make one. Those fall back to a bound, exactly as a zero count
 * does.
 *
 * @param {object} p
 * @param {number} p.value           the point estimate, in [0,1]
 * @param {number} p.standardError   its standard error, in probability units
 * @param {number} p.paths           the sample size, for the rule-of-three bound
 * @param {string} p.basis           what kind of estimator produced `value`
 */
export function probabilityReportFromEstimate({ value, standardError, paths, basis }) {
  requirePaths(paths);
  requireFinite(value, 'value');
  requireFinite(standardError, 'standardError');
  if (value < 0 || value > 1) throw new RangeError(`value must be in [0,1], got ${value}`);
  if (standardError < 0) throw new RangeError(`standardError must not be negative, got ${standardError}`);
  if (typeof basis !== 'string' || basis.length === 0) {
    throw new TypeError('basis must name the estimator that produced this figure');
  }

  let granularity = null;
  for (const g of PROBABILITY_GRIDS) {
    if (g >= 2 * standardError) {
      granularity = g;
      break;
    }
  }
  if (granularity === null) {
    return {
      value,
      standardError,
      bound: null,
      rounded: null,
      granularity: null,
      reportable: false,
      basis: 'refused',
      note:
        `the sampling error is ${(standardError * 100).toFixed(1)} percentage points, which is wider than any ` +
        'rounding that would still mean something. Run more paths or report no probability.',
    };
  }

  const rounded = Math.round(value / granularity) * granularity;

  // A figure that rounds to 0% or to 100% cannot be printed as a point
  // estimate: those two numbers read as impossibility and certainty, and a
  // finite sample supports neither. Fall back to the bound, which is the rule
  // of three widened by whatever the estimate itself already shows.
  if (rounded <= 0 || rounded >= 1) {
    const ruleOfThree = ruleOfThreeUpperBound(paths);
    const atZero = rounded <= 0;
    const bound = atZero
      ? Math.max(value + 2 * standardError, ruleOfThree)
      : Math.min(value - 2 * standardError, 1 - ruleOfThree);
    return {
      value,
      standardError,
      bound,
      rounded: null,
      granularity,
      reportable: true,
      basis: 'rule-of-three',
      note: atZero
        ? `this rounds to zero on the finest grid ${paths} paths support, and zero is a claim of ` +
          `impossibility that no sample can make. The most this supports is "below ` +
          `${(bound * 100).toFixed(2)}% in this model".`
        : `this rounds to one hundred percent, which no sample can claim. The most this supports is "above ` +
          `${(bound * 100).toFixed(2)}% in this model".`,
    };
  }

  return {
    value,
    standardError,
    bound: null,
    rounded,
    granularity,
    reportable: true,
    basis,
    note:
      `sampling error ${(standardError * 100).toFixed(2)} percentage points at ${paths} paths, so this is ` +
      `meaningful only to the nearest ${granularity * 100}%.`,
  };
}

/**
 * Round a probability to the precision its own sampling error can support, and
 * refuse when no sensible precision can.
 *
 * A count out of n, routed through the one rounding rule above. The two ends —
 * no events and every event — are handled here rather than there because a
 * count of exactly zero carries a binomial standard error of exactly zero,
 * which reads as certainty and means the opposite; the rule of three is the
 * honest reading of it and needs no standard error at all.
 *
 * Route every probability through this or through
 * probabilityReportFromEstimate() and the app cannot fabricate precision even
 * when a later edit tries to.
 */
export function probabilityReport(count, paths) {
  requirePaths(paths);
  requireFinite(count, 'count');
  if (!Number.isInteger(count) || count < 0 || count > paths) {
    throw new RangeError(`count must be an integer in [0, ${paths}], got ${count}`);
  }
  const value = count / paths;
  const bound = ruleOfThreeUpperBound(paths);

  if (count === 0) {
    return {
      value,
      standardError: null,
      bound,
      rounded: null,
      granularity: null,
      reportable: true,
      basis: 'rule-of-three',
      note:
        `no path ran out, which is not the same as no chance of running out. With ${paths} paths the most ` +
        `this supports is "below ${(bound * 100).toFixed(2)}% in this model".`,
    };
  }
  if (count === paths) {
    return {
      value,
      standardError: null,
      bound,
      rounded: null,
      granularity: null,
      reportable: true,
      basis: 'rule-of-three',
      note:
        `every path ran out. With ${paths} paths the most this supports is "above ` +
        `${((1 - bound) * 100).toFixed(2)}% in this model".`,
    };
  }

  const standardError = Math.sqrt((value * (1 - value)) / paths);
  return probabilityReportFromEstimate({ value, standardError, paths, basis: 'binomial' });
}

// ── The chunked run harness ─────────────────────────────────────────────────

/**
 * Wraps a per-path body so the caller controls the schedule.
 *
 * The generator, the output arrays and the loop counter all live here, so
 * stopping between any two paths and resuming later changes nothing about the
 * result. That is the whole trick: no worker, no transferable buffers, no
 * requirement that the host support either — just a loop the caller is allowed
 * to interrupt. A worker is cleaner when the page is served over http, but a
 * blob-URL worker is blocked when a single file is opened directly, so chunked
 * work on the calling thread has to remain the fallback anyway.
 */
function makeChunkedRun({ paths, runOnePath, finalise, describe }) {
  let next = 0;
  let cached = null;
  const run = {
    paths,
    describe,
    get completedPaths() { return next; },
    get done() { return next >= paths; },
    get progress() { return paths === 0 ? 1 : next / paths; },
    /** Advance up to `chunk` more paths. Returns the number completed so far. */
    step(chunk = SUGGESTED_CHUNK_PATHS) {
      requireFinite(chunk, 'chunk');
      const stop = Math.min(paths, next + Math.max(1, Math.floor(chunk)));
      while (next < stop) {
        runOnePath(next);
        next += 1;
      }
      return next;
    },
    /** Convenience for tests and for hosts that do not care about blocking. */
    runToCompletion() {
      while (next < paths) run.step();
      return run.result();
    },
    result() {
      if (next < paths) {
        throw new RiskRefusalError(
          `only ${next} of ${paths} paths have run; a partial sample has no percentiles worth reading`,
          { completedPaths: next, paths }
        );
      }
      if (cached === null) cached = finalise();
      return cached;
    },
  };
  return run;
}

// ── Monte Carlo: accumulation ───────────────────────────────────────────────

/**
 * Accumulation with random returns and random inflation, reported in TODAY'S
 * MONEY.
 *
 * THE CASHFLOW FORK, WHICH IS NOT A RATE FORK. `escalateContributions` decides
 * whether "R20,000 a month" means R20,000 forever or R20,000 of today's buying
 * power. Those are DIFFERENT CASHFLOWS, and in real terms they differ by more
 * than half again over twenty years. There is no default here and there must
 * not be one in the UI either: the caller states which sentence the user meant.
 * Applying a "real rate" to a flat contribution is the same mistake wearing a
 * different hat — it silently answers the escalating question.
 *
 * EACH PATH IS DEFLATED BY ITS OWN REALISED PRICE INDEX, never by the mean.
 * Deflating by mean inflation removes all inflation uncertainty from the
 * reported real percentiles while appearing to model it, which is worse than
 * not modelling it, because the output still carries the word "real".
 *
 * And contributions escalate at the PATH'S realised inflation, not the mean, so
 * that the numerator and the denominator move together the way a debit order
 * indexed to CPI actually would.
 *
 * INDEX CONVENTION, stated so no implementer has to infer it: within year y,
 * every step contributes the SAME amount c_y, and c_{y+1} = c_y * (1 + realised
 * inflation in year y). So the first year's contributions are unescalated —
 * contribution in year y is C * prod of (1+infl) over years 0..y-1, an
 * exponent of y and not y+1. The other convention is defensible and gives an
 * answer one year of inflation larger; it is not the one implemented here.
 *
 * @param {object} p
 * @param {number} p.startingLumpSum          opening balance, rand
 * @param {number} p.contributionPerPeriod    rand per step (per month when stepsPerYear is 12)
 * @param {boolean} p.escalateContributions   the cashflow fork; no default
 * @param {number} p.years                    whole years
 * @param {number} p.stepsPerYear             12 for monthly
 * @param {string} p.timing                   ARREAR or ADVANCE; no default
 * @param {number} p.meanReturn               ARITHMETIC mean, annual effective
 * @param {object} p.volatility               TAGGED: simpleAnnualSd(x) or logAnnualSd(x); no bare number
 * @param {number} p.meanInflation
 * @param {number} p.inflationVolatility
 * @param {number} p.paths
 * @param {number} p.seed
 * @param {number} [p.annualFeeRate=0]
 * @param {number} p.inflationFloor      worst annual inflation draw allowed; no default
 * @param {boolean} [p.retainYearly=false]    keep per-year values for a fan chart
 */
export function createAccumulationRun(params) {
  const {
    startingLumpSum,
    contributionPerPeriod,
    escalateContributions,
    years,
    stepsPerYear,
    timing,
    meanReturn,
    volatility,
    meanInflation,
    inflationVolatility,
    paths,
    seed,
    annualFeeRate = 0,
    inflationFloor,
    retainYearly = false,
  } = params;

  requireFinite(startingLumpSum, 'startingLumpSum');
  requireFinite(contributionPerPeriod, 'contributionPerPeriod');
  if (typeof escalateContributions !== 'boolean') {
    throw new RangeError(
      'escalateContributions must be given as true or false. "R20,000 a month" has two readings that differ ' +
      'by more than half again in real terms; this library will not pick one for you.'
    );
  }
  requireWholeYears(years);
  requireStepsPerYear(stepsPerYear);
  requireTiming(timing);
  requireRate(meanInflation, 'meanInflation');
  requireFinite(inflationVolatility, 'inflationVolatility');
  if (inflationVolatility < 0) throw new RangeError('inflationVolatility must not be negative');
  requireInflationFloor(inflationFloor);
  requirePaths(paths);

  const proc = returnProcess({ meanReturn, volatility, stepsPerYear, annualFeeRate });
  const budget = checkPrngBudget({ paths, years, stepsPerYear });

  const rng = mulberry32(seed);
  const z = makeNormalSampler(rng);
  const terminalReal = new Float64Array(paths);
  const terminalNominal = new Float64Array(paths);
  const yearly = retainYearly
    ? Array.from({ length: years }, () => new Float64Array(paths))
    : null;
  let clampedInflationDraws = 0;

  function runOnePath(p) {
    let bal = startingLumpSum;
    let cpi = 1;
    let c = contributionPerPeriod;
    for (let y = 0; y < years; y++) {
      let infl = meanInflation + inflationVolatility * z();
      if (infl < inflationFloor) {
        infl = inflationFloor;
        clampedInflationDraws += 1;
      }
      for (let s = 0; s < stepsPerYear; s++) {
        const gross = Math.exp(proc.logDriftPerStep + proc.logSdPerStep * z());
        bal = timing === ADVANCE ? (bal + c) * gross : bal * gross + c;
      }
      cpi *= 1 + infl;
      if (escalateContributions) c *= 1 + infl;
      if (yearly) yearly[y][p] = bal / cpi;
    }
    terminalNominal[p] = bal;
    terminalReal[p] = bal / cpi;
  }

  function finalise() {
    const sorted = terminalReal.slice();
    sorted.sort();
    const nominalSorted = terminalNominal.slice();
    nominalSorted.sort();

    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < paths; i++) {
      sum += sorted[i];
      sumSq += sorted[i] * sorted[i];
    }
    const mean = sum / paths;
    const variance = Math.max(0, sumSq / paths - mean * mean);
    const meanStandardError = Math.sqrt(variance / paths);

    const wanted = [0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95];
    const percentiles = {};
    const percentileStandardError = {};
    for (const f of wanted) {
      const key = `p${Math.round(f * 100)}`;
      percentiles[key] = percentileFromSorted(sorted, f);
      percentileStandardError[key] = quantileStandardError(sorted, f);
    }

    return {
      kind: 'accumulation',
      basis: 'real',
      percentiles,
      percentileStandardError,
      mean,
      meanStandardError,
      meanIsAboveMedian: mean > percentiles.p50,
      terminalRealSorted: sorted,
      terminalNominalSorted: nominalSorted,
      fanChart: yearly
        ? Array.from({ length: years }, (_, y) => {
            const s = yearly[y].slice();
            s.sort();
            return {
              year: y + 1,
              p5: percentileFromSorted(s, 0.05),
              p25: percentileFromSorted(s, 0.25),
              p50: percentileFromSorted(s, 0.50),
              p75: percentileFromSorted(s, 0.75),
              p95: percentileFromSorted(s, 0.95),
            };
          })
        : null,
      // Everything needed to reproduce this block from a screenshot.
      reproduction: { seed, paths, years, stepsPerYear, timing, escalateContributions },
      assumptionsUsed: {
        meanReturn: proc.grossMeanReturn,
        annualFeeRate: proc.annualFeeRate,
        netMeanReturn: proc.netMeanReturn,
        medianAnnualGrossReturn: proc.medianGrossReturn,
        // Stamped on BOTH scales. The declared tag is what the caller said; the
        // other two lines are what the simulation actually ran at, so a reader
        // can check the spread against the one they typed.
        volatility: proc.volatility,
        volatilityLogAnnualSd: proc.logAnnualSd,
        volatilitySimpleAnnualSd: proc.simpleAnnualSd,
        meanInflation,
        inflationVolatility,
        inflationFloor,
      },
      diagnostics: { clampedInflationDraws, ...budget, normalTailBound: NORMAL_TAIL_BOUND },
      modelCaveat:
        'These percentiles describe the model, not the market. Returns are independent lognormal draws, ' +
        'which understates crashes and ignores that bad years cluster; inflation is one normal draw per year ' +
        'around a mean you chose; the generator has no shock beyond about six standard deviations, so p5 and ' +
        'p95 are the least reliable numbers here.',
    };
  }

  return makeChunkedRun({
    paths,
    runOnePath,
    finalise,
    describe: `accumulation, ${paths} paths x ${years}y x ${stepsPerYear} steps, seed ${seed}`,
  });
}

/** Non-chunked convenience. Blocks; fine off a UI thread and in tests. */
export function runAccumulation(params) {
  return createAccumulationRun(params).runToCompletion();
}

// ── Monte Carlo: drawdown and ruin ──────────────────────────────────────────

/**
 * Drawing an income from a pot, with random returns and random inflation.
 *
 * THE DRAW COMES FIRST, at the START of each month, before that month's return.
 * That is what a living annuity actually does, and it is the conservative
 * ordering: money taken out before the market moves cannot participate in a
 * good month. Any safe-withdrawal figure this produces is therefore MONTHLY and
 * IN ADVANCE, and the returned object stamps that convention onto the number.
 * The same "4% rule" gives four defensible answers across annual/monthly and
 * advance/arrear, so a rate quoted without its convention is unusable.
 *
 * RUIN IS ABSORBING. Once the balance reaches zero the path is finished and a
 * later good year cannot revive it. A simulation that lets a zero balance grow
 * back reports a ruin probability for a person who has, in fact, already run
 * out of money.
 *
 * WHAT THIS MODELS, AND WHAT IT DOES NOT. This is a FIXED RAND draw escalating
 * with realised inflation. It is not the living-annuity regime, where the draw
 * is reset each contract anniversary as a percentage of the CURRENT value of
 * the assets. Under that regime the pot cannot mathematically reach zero — the
 * income collapses instead — and reporting "0% chance of ruin" about a pension
 * that has lost 80% of its real value would be the worst number this app could
 * print. The two regimes are different questions and this function answers only
 * the first one.
 */
export function createDrawdownRun(params) {
  const {
    startingPot,
    initialAnnualDrawPct,
    years,
    stepsPerYear,
    meanReturn,
    volatility,
    meanInflation,
    inflationVolatility,
    paths,
    seed,
    annualFeeRate = 0,
    drawEscalationRate = null, // null means "escalate at the path's realised inflation"
    inflationFloor,
  } = params;

  requireFinite(startingPot, 'startingPot');
  if (startingPot <= 0) throw new RangeError('startingPot must be positive');
  requireFinite(initialAnnualDrawPct, 'initialAnnualDrawPct');
  if (initialAnnualDrawPct < 0) throw new RangeError('initialAnnualDrawPct must not be negative');
  requireWholeYears(years);
  requireStepsPerYear(stepsPerYear);
  requireRate(meanInflation, 'meanInflation');
  requireFinite(inflationVolatility, 'inflationVolatility');
  if (inflationVolatility < 0) throw new RangeError('inflationVolatility must not be negative');
  requireInflationFloor(inflationFloor);
  if (drawEscalationRate !== null) requireRate(drawEscalationRate, 'drawEscalationRate');
  requirePaths(paths);

  const proc = returnProcess({ meanReturn, volatility, stepsPerYear, annualFeeRate });
  const budget = checkPrngBudget({ paths, years, stepsPerYear });

  const rng = mulberry32(seed);
  const z = makeNormalSampler(rng);
  const terminalReal = new Float64Array(paths);
  // NaN marks "never ruined", which is different from "ruined at time 0" and
  // must stay different: a zero here would be counted as a ruin by anything
  // that later reads the array.
  const ruinTime = new Float64Array(paths).fill(Number.NaN);
  let ruinCount = 0;
  let clampedInflationDraws = 0;

  function runOnePath(p) {
    let bal = startingPot;
    let drawPerStep = (startingPot * initialAnnualDrawPct) / stepsPerYear;
    let cpi = 1;
    let ruinedAt = Number.NaN;

    for (let y = 0; y < years && Number.isNaN(ruinedAt); y++) {
      let infl = meanInflation + inflationVolatility * z();
      if (infl < inflationFloor) {
        infl = inflationFloor;
        clampedInflationDraws += 1;
      }
      for (let s = 0; s < stepsPerYear; s++) {
        bal -= drawPerStep;
        if (bal <= 0) {
          bal = 0;
          ruinedAt = y + (s + 1) / stepsPerYear;
          break;
        }
        bal *= Math.exp(proc.logDriftPerStep + proc.logSdPerStep * z());
      }
      cpi *= 1 + infl;
      drawPerStep *= 1 + (drawEscalationRate === null ? infl : drawEscalationRate);
    }

    if (!Number.isNaN(ruinedAt)) {
      ruinCount += 1;
      ruinTime[p] = ruinedAt;
      terminalReal[p] = 0;
    } else {
      terminalReal[p] = bal / cpi;
    }
  }

  function finalise() {
    const sorted = terminalReal.slice();
    sorted.sort();

    const ruinTimes = [];
    for (let i = 0; i < paths; i++) if (!Number.isNaN(ruinTime[i])) ruinTimes.push(ruinTime[i]);
    ruinTimes.sort((a, b) => a - b);

    const wanted = [0.05, 0.10, 0.25, 0.50, 0.75, 0.90, 0.95];
    const percentiles = {};
    const percentileStandardError = {};
    for (const f of wanted) {
      const key = `p${Math.round(f * 100)}`;
      percentiles[key] = percentileFromSorted(sorted, f);
      percentileStandardError[key] = quantileStandardError(sorted, f);
    }

    // Share still solvent at the end of each year. Built from ruin times, so a
    // path that ruined in month 7 of year 3 leaves the curve at 3, not at 4.
    const survivalCurve = [];
    for (let y = 1; y <= years; y++) {
      let ruinedBy = 0;
      for (const t of ruinTimes) {
        if (t <= y) ruinedBy += 1;
        else break;
      }
      survivalCurve.push({ year: y, shareSolvent: (paths - ruinedBy) / paths });
    }

    // Read off the resolved LOG sd, not the tagged input: a zero is a zero on
    // either scale, but only one of the two is what the process consumed.
    const deterministic = proc.logAnnualSd === 0 && inflationVolatility === 0;

    return {
      kind: 'drawdown',
      basis: 'real',
      probabilityOfRuin: deterministic
        ? {
            value: ruinCount / paths,
            standardError: null,
            bound: null,
            rounded: null,
            granularity: null,
            reportable: false,
            basis: 'deterministic',
            note:
              'with zero volatility every path is identical, so this is a step function and not a ' +
              'probability. Report the depletion year instead: ' +
              (ruinTimes.length ? `year ${ruinTimes[0].toFixed(2)}.` : 'the pot never depletes over this horizon.'),
          }
        : probabilityReport(ruinCount, paths),
      ruinCount,
      ruinTimes,
      medianYearOfRuin: ruinTimes.length ? ruinTimes[Math.floor(ruinTimes.length / 2)] : null,
      percentiles,
      percentileStandardError,
      terminalRealSorted: sorted,
      survivalCurve,
      drawConvention: {
        // Correction (c): a withdrawal rate without its convention is unusable.
        frequency: stepsPerYear === 12 ? 'monthly' : `${stepsPerYear} per year`,
        timing: ADVANCE,
        initialAnnualDrawPct,
        initialDrawPerStep: (startingPot * initialAnnualDrawPct) / stepsPerYear,
        escalation: drawEscalationRate === null ? 'realised path inflation' : `fixed ${drawEscalationRate}`,
        note:
          'the draw is taken at the start of each period, before that period\'s return. Quoting this rate ' +
          'without the frequency and the timing makes it four different numbers.',
      },
      reproduction: { seed, paths, years, stepsPerYear },
      assumptionsUsed: {
        startingPot,
        meanReturn: proc.grossMeanReturn,
        annualFeeRate: proc.annualFeeRate,
        netMeanReturn: proc.netMeanReturn,
        medianAnnualGrossReturn: proc.medianGrossReturn,
        // Stamped on BOTH scales. The declared tag is what the caller said; the
        // other two lines are what the simulation actually ran at, so a reader
        // can check the spread against the one they typed.
        volatility: proc.volatility,
        volatilityLogAnnualSd: proc.logAnnualSd,
        volatilitySimpleAnnualSd: proc.simpleAnnualSd,
        meanInflation,
        inflationVolatility,
        inflationFloor,
      },
      diagnostics: { clampedInflationDraws, ...budget, normalTailBound: NORMAL_TAIL_BOUND },
      modelCaveat:
        'A ruin probability is a statement about this model. Returns are independent lognormal draws, so bad ' +
        'years never cluster, which is exactly the pattern that ruins retirees. The figure also assumes you ' +
        'live the whole horizon — see ruinWhileAlive() for what that overstates.',
    };
  }

  return makeChunkedRun({
    paths,
    runOnePath,
    finalise,
    describe: `drawdown, ${paths} paths x ${years}y x ${stepsPerYear} steps, seed ${seed}`,
  });
}

/** Non-chunked convenience. */
export function runDrawdown(params) {
  return createDrawdownRun(params).runToCompletion();
}

// ── Mortality x ruin: the number that actually answers the question ─────────

/**
 * P(the pot runs out WHILE YOU ARE STILL ALIVE).
 *
 * This is the most valuable thing in this module, and it is the number almost
 * no retirement calculator prints.
 *
 * The usual headline — "a 27% chance of ruin over 30 years" — counts a path
 * that depletes in year 28 as a failure for a 65-year-old who, on any mortality
 * basis at all, is more likely than not to have died before then. It is a
 * probability about a horizon, not about a person, and it massively overstates
 * the risk anyone actually faces. On plausible South African bases the
 * unconditional figure is commonly one and a half to three times the figure
 * that conditions on being alive to experience it.
 *
 * The arithmetic, which is simpler than the sentence: a path that depletes at
 * time T only depletes ON YOU with probability S(T), the chance you survive
 * from the start of the drawdown to T. So
 *
 *     P(ruin while alive) = (1/paths) * sum over paths of S(T_p)
 *
 * with S(T_p) = 0 for paths that never deplete. Because S is deterministic,
 * that is a plain sample mean and its standard error is the sample standard
 * deviation over sqrt(paths) — no extra simulation needed.
 *
 * WHAT THIS ASSUMES, stated because it is doing real work: mortality is
 * INDEPENDENT of investment returns. Over a single life that is close enough to
 * true. It would not be for a pooled portfolio of lives, where a pandemic and a
 * market crash arrive together.
 *
 * WHAT IT IS NOT: it is not a reason to relax. Roughly half of the surviving
 * half will be the ones alive at the bad tail, and the figure says nothing
 * about how POOR you are at the moment of depletion — a pot that lasts to 94
 * and then stops is still a catastrophe for the person it happens to. Report it
 * beside the unconditional number, never instead of it.
 *
 * @param {object} drawdownResult   the result of createDrawdownRun(...).result()
 * @param {(t:number)=>number} survivalProbability
 *        S(t): probability of surviving t years from the start of the drawdown.
 *        Injected so this module stays pure and testable — life.js supplies the
 *        real one, and a test can supply an exponential or a step function.
 */
export function ruinWhileAlive(drawdownResult, survivalProbability, options = {}) {
  if (!drawdownResult || drawdownResult.kind !== 'drawdown') {
    throw new TypeError('ruinWhileAlive expects the result of a drawdown run');
  }
  if (typeof survivalProbability !== 'function') {
    throw new TypeError(
      'survivalProbability must be a function t -> P(alive at t). Inject it from life.js; this module ' +
      'deliberately owns no mortality basis of its own.'
    );
  }
  const { years, stepsPerYear, paths } = drawdownResult.reproduction;
  const { ruinTimes } = drawdownResult;

  // Tabulate S once on the same grid the simulation ruins on, so every lookup
  // is exact rather than interpolated.
  const gridPoints = years * stepsPerYear;
  const S = new Float64Array(gridPoints + 1);
  for (let j = 0; j <= gridPoints; j++) {
    const s = survivalProbability(j / stepsPerYear);
    requireFinite(s, `survivalProbability(${j / stepsPerYear})`);
    if (s < 0 || s > 1) {
      throw new RiskRefusalError(
        `the survival function returned ${s} at t = ${j / stepsPerYear}, which is not a probability. ` +
        'Refusing rather than producing a mortality-weighted figure from a broken basis.',
        { t: j / stepsPerYear, value: s }
      );
    }
    if (j > 0 && s > S[j - 1] + 1e-12) {
      throw new RiskRefusalError(
        'the survival function increases with time, which no survival function does. Refusing rather than ' +
        'weighting ruin by a basis that is wrong in a direction that flatters the answer.',
        { t: j / stepsPerYear, previous: S[j - 1], value: s }
      );
    }
    S[j] = s;
  }
  if (Math.abs(S[0] - 1) > 1e-9) {
    throw new RiskRefusalError(
      `the survival function gives ${S[0]} at time zero; it must be 1 — everyone is alive at the moment the ` +
      'drawdown starts. A basis offset by a few years silently rescales every number below.',
      { atZero: S[0] }
    );
  }

  // Per-path weight: the chance the person is there to experience the ruin.
  let sum = 0;
  let sumSq = 0;
  let expectedYearsBroke = 0;
  const dt = 1 / stepsPerYear;
  for (const t of ruinTimes) {
    const j = Math.round(t * stepsPerYear);
    const w = S[Math.min(gridPoints, j)];
    sum += w;
    sumSq += w * w;
    // Expected time spent alive with an empty pot on this path: the integral of
    // S from the moment of depletion to the end of the horizon.
    //
    // TRAPEZOID, over gridPoints - j intervals and not gridPoints - j + 1
    // rectangles. The interval from j*dt to gridPoints*dt is (gridPoints - j)
    // steps long; counting both endpoints as full rectangles of width dt spans
    // one step more time than exists, and reports a path that depletes exactly
    // AT the horizon as spending S(T)*dt alive and broke when the true answer
    // is zero. The trapezoid is also exact on a linear S and removes the
    // systematic upward bias a left rectangle carries on a decreasing one.
    let tail = 0;
    for (let k = j; k < gridPoints; k++) tail += ((S[k] + S[k + 1]) / 2) * dt;
    expectedYearsBroke += tail;
  }
  // Paths that never ruin contribute a weight of exactly zero to both sums.
  const value = sum / paths;
  const variance = Math.max(0, sumSq / paths - value * value);
  const standardError = Math.sqrt(variance / paths);

  const unconditional = drawdownResult.probabilityOfRuin;
  const unconditionalValue = unconditional.value;

  // Routed through the one rounding rule rather than a copy of it. The copy
  // that used to sit here had lost the rule-of-three floor, so a survival basis
  // that is zero over the years this pot actually fails in — a table truncated
  // at a high age, or a very old annuitant — printed a flat "0%" for the
  // headline number of this module.
  const report = probabilityReportFromEstimate({
    value,
    standardError,
    paths,
    basis: 'survival-weighted sample mean',
  });

  return {
    kind: 'ruin-while-alive',
    probabilityRuinWhileAlive: {
      ...report,
      note:
        'the share of simulated futures in which the pot empties at a moment this person is still alive to ' +
        `experience it. ${report.note}`,
    },
    probabilityRuinUnconditional: {
      value: unconditionalValue,
      standardError: unconditional.standardError,
      rounded: unconditional.rounded,
      basis: unconditional.basis,
      note: 'the share of simulated futures in which the pot empties within the horizon, alive or not.',
    },
    /** How much the horizon-based headline overstates the risk to this person. */
    overstatementFactor: value > 0 ? unconditionalValue / value : null,
    /** Expected years spent alive with nothing left, averaged over ALL paths. */
    expectedYearsAliveAndBroke: expectedYearsBroke / paths,
    probabilityAliveAtHorizon: S[gridPoints],
    reproduction: { ...drawdownResult.reproduction },
    assumptions: {
      mortalityIndependentOfReturns: true,
      note:
        'Mortality is assumed independent of investment returns — fair for one life, not for a pool of them. ' +
        'The survival basis is injected, so this figure inherits whatever that basis assumes about longevity ' +
        'improvement, and longevity risk is precisely the thing a single mortality table understates.',
    },
    caveat:
      'A lower number here is not permission to draw more. It says the horizon-based figure counts failures ' +
      'that happen after death; it says nothing about how bad the failure is for the person it happens to.',
    ...(options.label ? { label: options.label } : {}),
  };
}

// ── The sustainable draw, with its convention attached ──────────────────────

/**
 * The initial annual draw percentage whose ruin probability equals a chosen
 * tolerance, found by bisection over repeated runs AT THE SAME SEED.
 *
 * Expensive: one full simulation per bisection step. Run it with a modest path
 * count, off the calling thread, or not at all.
 *
 * HONEST CAVEAT ABOUT THE SOLVER. Ruin probability is very nearly monotone in
 * the draw rate but is not strictly so at a fixed seed: a path that ruins
 * earlier consumes fewer random draws, which shifts every subsequent path's
 * numbers. The function is therefore a slightly noisy staircase, and bisection
 * on it lands within about one standard error of the tolerance rather than on
 * it. If no bracket exists the underlying solver throws rather than returning
 * an endpoint, which is the correct outcome.
 *
 * The returned rate carries its frequency and timing, because "4%" means four
 * different things without them.
 */
export function solveSustainableDrawPct({ ruinTolerance, loPct = 0.005, hiPct = 0.30, ...runParams }) {
  requireFinite(ruinTolerance, 'ruinTolerance');
  if (ruinTolerance <= 0 || ruinTolerance >= 1) {
    throw new RangeError(`ruinTolerance must be strictly between 0 and 1, got ${ruinTolerance}`);
  }
  const ruinAt = (pct) =>
    runDrawdown({ ...runParams, initialAnnualDrawPct: pct }).probabilityOfRuin.value - ruinTolerance;

  const pct = bisect(ruinAt, loPct, hiPct, { xTol: 1e-5, yTol: 1e-4, maxIter: 40 });
  const check = runDrawdown({ ...runParams, initialAnnualDrawPct: pct });
  const achieved = check.probabilityOfRuin.value;
  // Three binomial standard errors, as the yardstick for "close enough". The
  // staircase described above means the achieved frequency can sit a whole
  // percentage point away from the tolerance even after the bracket has been
  // squeezed to a hundredth of a basis point — that is a real property of a
  // fixed-seed estimator, not a solver bug, and the caller is told rather than
  // being handed a number that looks exact.
  const tolSe = Math.sqrt((ruinTolerance * (1 - ruinTolerance)) / runParams.paths);
  return {
    initialAnnualDrawPct: pct,
    achievedRuinProbability: check.probabilityOfRuin,
    ruinTolerance,
    withinSamplingError: Math.abs(achieved - ruinTolerance) <= 3 * tolSe,
    samplingErrorAtTolerance: tolSe,
    convention: check.drawConvention,
    reproduction: check.reproduction,
    caveat:
      'This is the draw rate at which THIS MODEL ruins as often as you said you could tolerate. It is not a ' +
      'safe withdrawal rate; it inherits every assumption above, most of all the volatility. At a fixed seed ' +
      'the ruin frequency is a noisy staircase in the draw rate — a path that ruins a month earlier consumes ' +
      'fewer draws and shifts every path after it — so the achieved frequency lands near the tolerance, not ' +
      'on it, and the rate itself is worth about two significant figures.',
  };
}

// ── Deterministic projection and the scenario band ──────────────────────────

/**
 * A constant-return accumulation, reported in today's money.
 *
 * ESCALATION INDEX CONVENTION — the thing an implementer must not have to
 * guess. With escalationFrequency 'per_period' and escalationOffset 'k', the
 * contribution at step k (k counted from ZERO) is
 *
 *     C_k = baseContribution * (1 + g_p)^k
 *
 * so the FIRST contribution is the base amount, unescalated. Under the other
 * offset, 'k_plus_1', it is (1+g_p)^(k+1) and every answer is exactly one
 * period of escalation larger — 0.49% a month at 6%. Small, and it is the
 * difference between two implementations of the same spec disagreeing forever.
 * The choice matters twice over, because the deflated-stream identity (real FV
 * equals a level annuity at the exact real rate) holds under 'k_plus_1' and
 * picks up a (1+g_p) divisor under 'k'.
 *
 * With escalationFrequency 'annual' the multiplier is (1+g)^floor(k/steps) —
 * a sawtooth in real terms, decaying through each year and stepping back up.
 *
 * NEITHER `escalationRate` NOR `escalationFrequency` HAS A DEFAULT, and both
 * used to. The rate defaulted to inflation, which silently answered the
 * escalating reading of "R20,000 a month" — the same fork the Monte Carlo
 * refuses to guess at, and worth 57.8% in real terms over twenty years. The
 * frequency defaulted to 'per_period', which is NOT the cashflow the Monte
 * Carlo runs: runOnePath holds the contribution flat within a year and steps it
 * at the year boundary, i.e. 'annual' with offset 'k'. A deterministic endpoint
 * built on the per-period reading and then located in a simulated distribution
 * built on the annual one is comparing two different plans; it read 2.45%
 * richer, and moved the published percentile by 2.3 points. Pass `null` as the
 * rate to say "escalate at inflation" deliberately.
 *
 * `escalationOffset` DOES keep its default, and the difference is that 'k' is a
 * convention this app has already declared — assumptions.js states the index as
 * payment t = P*(1+g)^(t-1) with the first payment unescalated — rather than a
 * fork between two readings of what the user said.
 *
 * The per-period rate is always the GEOMETRIC conversion, via rates.perPeriod.
 * Dividing an effective annual rate by twelve adds about 5.7% to a twenty-year
 * monthly FV out of nothing but a convention.
 */
export function deterministicRealAccumulation({
  startingLumpSum = 0,
  contributionPerPeriod,
  years,
  stepsPerYear,
  timing,
  returnRate,
  inflationRate,
  escalationRate,
  escalationFrequency,
  escalationOffset = 'k',
}) {
  requireFinite(startingLumpSum, 'startingLumpSum');
  requireFinite(contributionPerPeriod, 'contributionPerPeriod');
  requireWholeYears(years);
  requireStepsPerYear(stepsPerYear);
  requireTiming(timing);
  requireRate(returnRate, 'returnRate');
  requireRate(inflationRate, 'inflationRate');
  if (escalationRate === undefined) {
    throw new RangeError(
      'escalationRate must be given explicitly. "R20,000 a month" has two readings — a flat R20,000 forever ' +
      '(escalationRate 0) and R20,000 of today\'s buying power (escalationRate at inflation) — and over ' +
      'twenty years they differ by more than half again in real terms. Pass null to mean "escalate at ' +
      'inflation"; this library will not pick one for you.'
    );
  }
  // null is the one thing that is not a guess: the caller has stated the
  // escalating reading and asked for inflation to supply the rate.
  const g = escalationRate === null ? inflationRate : escalationRate;
  requireRate(g, 'escalationRate');
  if (escalationFrequency !== 'per_period' && escalationFrequency !== 'annual') {
    throw new RangeError(
      "escalationFrequency must be given explicitly as 'per_period' (the contribution steps every period) or " +
      "'annual' (it holds flat within a year and steps at the year boundary, which is what the Monte Carlo " +
      `does), got ${escalationFrequency === undefined ? 'nothing' : JSON.stringify(escalationFrequency)}`
    );
  }
  if (escalationOffset !== 'k' && escalationOffset !== 'k_plus_1') {
    throw new RangeError(`escalationOffset must be 'k' or 'k_plus_1', got ${escalationOffset}`);
  }

  const rp = perPeriod(annualEffective(returnRate), stepsPerYear);
  const gp = perPeriod(annualEffective(g), stepsPerYear);
  const m = years * stepsPerYear;
  const offset = escalationOffset === 'k_plus_1' ? 1 : 0;

  let bal = startingLumpSum;
  let contributedNominal = 0;
  let lastContribution = 0;
  for (let k = 0; k < m; k++) {
    const factor =
      escalationFrequency === 'per_period'
        ? Math.pow(1 + gp, k + offset)
        : Math.pow(1 + g, Math.floor(k / stepsPerYear) + offset);
    const c = contributionPerPeriod * factor;
    bal = timing === ADVANCE ? (bal + c) * (1 + rp) : bal * (1 + rp) + c;
    contributedNominal += c;
    lastContribution = c;
  }

  const cpiFactor = Math.pow(1 + inflationRate, years);
  return {
    kind: 'constant-return',
    nominalTerminal: bal,
    realTerminal: bal / cpiFactor,
    cpiFactor,
    totalContributedNominal: contributedNominal,
    finalContributionNominal: lastContribution,
    // The number that exposes a flat-nominal plan: what the LAST contribution
    // is worth in today's money. At 6% inflation a flat R20,000 in year 20 is
    // buying about R6,235 of what R20,000 buys now.
    finalContributionReal: lastContribution / cpiFactor,
    convention: {
      timing,
      stepsPerYear,
      escalationFrequency,
      escalationOffset,
      escalationRate: g,
      // Which fork the caller stated, so the output cannot be read as though
      // the rate had been chosen for them.
      escalationBasis: escalationRate === null ? 'inflation (stated by passing null)' : 'stated explicitly',
    },
    label:
      'constant-return case — NOT the expected case. Compounding one fixed return lands near the MEAN of the ' +
      'wealth distribution, and a lognormal mean sits well above its median, so more simulated futures come ' +
      'in below this than above it.',
  };
}

/**
 * Three deterministic trajectories from explicit deltas on return and
 * inflation.
 *
 * A BAND IS A SENSITIVITY, NOT A CONFIDENCE INTERVAL, and this function will
 * not caption it with a probability — `probabilityCaption` is always null and
 * says why. A reader shown three lines assumes roughly a 90% interval. Measured
 * against 200,000 simulated paths on the same annually-stepped cashflow, the
 * conventional default deltas span about the 14th to the 85th percentile, with
 * the constant-return line at the 59th: near 71%, not 90%, and not centred
 * either. Either measure the percentiles with locateBandInDistribution() and
 * print those, or print no probability at all.
 *
 * Two further labelling rules the maths forces:
 *   - the middle case is the CONSTANT-RETURN case, never the "expected" one.
 *   - the band is not symmetric around it even when the deltas are symmetric in
 *     rate space. Compounding sees to that. Do not draw it as an error bar.
 *
 * `project` takes {returnRate, inflationRate} and returns a real endpoint, so
 * the same band works over accumulation, drawdown or anything else. It defaults
 * to nothing: the caller states what is being projected.
 */
export function scenarioBand({ central, pessimistic, optimistic, project }) {
  if (typeof project !== 'function') {
    throw new TypeError('scenarioBand needs a project({returnRate, inflationRate}) -> number function');
  }
  requireRate(central.returnRate, 'central.returnRate');
  requireRate(central.inflationRate, 'central.inflationRate');
  for (const [name, d] of [['pessimistic', pessimistic], ['optimistic', optimistic]]) {
    requireFinite(d.returnDelta, `${name}.returnDelta`);
    requireFinite(d.inflationDelta, `${name}.inflationDelta`);
    if (central.inflationRate + d.inflationDelta <= -1) {
      throw new RiskRefusalError(
        `${name}.inflationDelta pushes inflation to -100% or below, where every real figure divides by zero`,
        { name, delta: d.inflationDelta, central: central.inflationRate }
      );
    }
    if (central.returnRate + d.returnDelta <= -1) {
      throw new RiskRefusalError(
        `${name}.returnDelta pushes the return to -100% or below`,
        { name, delta: d.returnDelta, central: central.returnRate }
      );
    }
  }

  const at = (dr, di) => project({ returnRate: central.returnRate + dr, inflationRate: central.inflationRate + di });
  const constantReturn = at(0, 0);
  const pess = at(pessimistic.returnDelta, pessimistic.inflationDelta);
  const opt = at(optimistic.returnDelta, optimistic.inflationDelta);

  const collapsed =
    pessimistic.returnDelta === 0 && pessimistic.inflationDelta === 0 &&
    optimistic.returnDelta === 0 && optimistic.inflationDelta === 0;

  return {
    kind: 'scenario-band',
    cases: [
      { name: 'pessimistic', endpointReal: pess, returnRate: central.returnRate + pessimistic.returnDelta, inflationRate: central.inflationRate + pessimistic.inflationDelta },
      { name: 'constant-return', endpointReal: constantReturn, returnRate: central.returnRate, inflationRate: central.inflationRate },
      { name: 'optimistic', endpointReal: opt, returnRate: central.returnRate + optimistic.returnDelta, inflationRate: central.inflationRate + optimistic.inflationDelta },
    ],
    bandAsShareOfConstant: { pessimistic: pess / constantReturn, optimistic: opt / constantReturn },
    spreadMultiple: pess === 0 ? null : opt / pess,
    collapsed,
    probabilityCaption: null,
    probabilityCaptionNote:
      'A deterministic band carries no probability. These are three arithmetic consequences of three sets of ' +
      'assumptions, not a 90% interval. Use locateBandInDistribution() against a simulation on the same ' +
      'inputs if you want a measured percentile instead of an adjective.',
    symmetryNote:
      'Symmetric deltas in rate space do not give a symmetric band in outcome space — compounding is not ' +
      'linear. Do not render this as an error bar around the middle line.',
    ...(collapsed
      ? { hint: 'all four deltas are zero, so the band is a single line. Widen a delta or hide the chart.' }
      : {}),
  };
}

/**
 * Convert the band's adjectives into measured percentiles of a simulated
 * distribution computed on the SAME inputs.
 *
 * This is the honesty move: "pessimistic" becomes "the 14th percentile of the
 * modelled distribution", which is a claim someone can check.
 *
 * THE TWO SIDES MUST BE THE SAME PLAN. A percentile is only meaningful if the
 * deterministic endpoint and the simulated distribution were built from the
 * same cashflow as well as the same rates — same timing, same escalation fork,
 * and same escalation FREQUENCY. Nothing here can verify that from a sorted
 * array of numbers, which is why deterministicRealAccumulation now refuses to
 * default the frequency: the mismatch it used to allow (a per-period stream
 * located in an annually-stepped distribution) is invisible in the output and
 * moved the published percentile by 2.3 points.
 */
export function locateBandInDistribution(band, sortedTerminals) {
  if (!band || band.kind !== 'scenario-band') throw new TypeError('expected a scenarioBand result');
  return {
    kind: 'band-in-distribution',
    cases: band.cases.map((c) => ({
      name: c.name,
      endpointReal: c.endpointReal,
      empiricalPercentile: empiricalPercentileOf(sortedTerminals, c.endpointReal),
    })),
    note:
      'Percentiles of the SIMULATED distribution, so they inherit its assumptions — most of all the ' +
      'volatility, which sets how wide it is. They are a measurement of the model, not of the future.',
  };
}

// ── Sequence of returns ─────────────────────────────────────────────────────

/** Deterministic reordering. `shuffled_seeded` uses the same PRNG so a screenshot reproduces. */
export function orderReturns(annualReturns, ordering, seed) {
  if (!Array.isArray(annualReturns) || annualReturns.length === 0) {
    throw new RangeError('annualReturns must be a non-empty array');
  }
  for (let i = 0; i < annualReturns.length; i++) requireRate(annualReturns[i], `annualReturns[${i}]`);
  const r = annualReturns.slice();
  switch (ordering) {
    case ORDER_AS_GIVEN:
      return r;
    case ORDER_REVERSED:
      return r.reverse();
    case ORDER_WORST_FIRST:
      return r.sort((a, b) => a - b);
    case ORDER_BEST_FIRST:
      return r.sort((a, b) => b - a);
    case ORDER_SHUFFLED: {
      const rng = mulberry32(seed);
      for (let i = r.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [r[i], r[j]] = [r[j], r[i]];
      }
      return r;
    }
    default:
      throw new RangeError(`unknown ordering ${JSON.stringify(ordering)}`);
  }
}

/**
 * Sequence-of-returns risk, demonstrated deterministically.
 *
 * The most convincing page in a retirement app, and it contains no randomness
 * at all. Take ten annual returns. With NO cashflows the terminal value is
 * pot * prod(1+r_k), and multiplication is commutative, so every ordering ends
 * at exactly the same rand — the arithmetic mean and the geometric mean are
 * identical across orderings too, because both are functions of the multiset.
 *
 * Introduce a withdrawal and it stops being a pure product. A bad year early
 * removes capital that the later good years never get to compound on, and the
 * fixed rand draw becomes a larger share of a smaller pot each time. On the ten
 * returns in the goldens, best-first leaves about six times what worst-first
 * leaves, from the same ten numbers with the same 7.1% average.
 *
 * This is not a probabilistic effect. It is arithmetic, which is why it belongs
 * on its own page rather than buried in a simulation: a reader who distrusts
 * Monte Carlo — reasonably — cannot argue with it, and it is what earns the
 * simulation its credibility.
 *
 * NOT A GENERAL LESSON, and the calculator must say so: for someone still
 * CONTRIBUTING, bad returns early are good. Pass a negative annualFlow to see
 * the effect run backwards. The risk is specific to drawing down.
 *
 * BALANCES ARE CARRIED IN FLOAT, ROUNDED TO CENTS FOR THE TABLE. Rounding to
 * cents inside the loop would make the answer depend on rounding order and
 * break the exact-agreement-across-orderings identity this whole demonstration
 * rests on. The table's cents still reconcile exactly — growth is derived as
 * the residual closing - (opening - flow) — so every row adds up and the
 * rounding lands where it can be seen.
 */
export function sequenceOfReturns({
  startingPot,
  annualReturns,
  initialAnnualFlow,
  flowEscalation,
  ordering = ORDER_AS_GIVEN,
  seed = 0,
}) {
  requireFinite(startingPot, 'startingPot');
  if (startingPot <= 0) throw new RangeError('startingPot must be positive');
  requireFinite(initialAnnualFlow, 'initialAnnualFlow');
  requireRate(flowEscalation, 'flowEscalation');

  const ordered = orderReturns(annualReturns, ordering, seed);
  const n = ordered.length;

  const arithmeticMean = ordered.reduce((a, b) => a + b, 0) / n;
  let product = 1;
  for (const r of ordered) product *= 1 + r;
  const geometricMean = Math.pow(product, 1 / n) - 1;

  let bal = startingPot;
  let flow = initialAnnualFlow;
  let ruinYear = null;
  const table = [];
  let openingCents = Math.round(startingPot * 100);

  for (let t = 0; t < n; t++) {
    const opening = bal;
    // Clamp only a WITHDRAWAL: a contribution (negative flow) has no floor, and
    // a path that has hit zero must not be revived by a later good year.
    let afterFlow = opening - flow;
    let ruinedHere = false;
    if (initialAnnualFlow > 0 && afterFlow <= 0) {
      afterFlow = 0;
      ruinedHere = true;
      if (ruinYear === null) ruinYear = t + 1;
    }
    const closing = ruinYear !== null ? 0 : afterFlow * (1 + ordered[t]);

    const flowCents = ruinedHere ? openingCents : Math.round(flow * 100);
    const afterFlowCents = openingCents - flowCents;
    const closingCents = Math.round(closing * 100);
    table.push({
      year: t + 1,
      returnRate: ordered[t],
      openingCents,
      flowCents,
      // Derived as the residue so opening - flow + growth === closing EXACTLY,
      // in integers, with no tolerance.
      growthCents: closingCents - afterFlowCents,
      closingCents,
      ruined: ruinYear !== null,
    });

    openingCents = closingCents;
    bal = closing;
    flow *= 1 + flowEscalation;
  }

  return {
    kind: 'sequence-of-returns',
    ordering,
    orderedReturns: ordered,
    arithmeticMean,
    geometricMean,
    terminalBalance: bal,
    terminalBalanceCents: Math.round(bal * 100),
    /**
     * The control. Same returns, no cashflow: pot * prod(1+r). Identical for
     * every ordering, to the cent, and that is the assertion the demonstration
     * turns on.
     */
    terminalBalanceNoFlow: startingPot * product,
    terminalBalanceNoFlowCents: Math.round(startingPot * product * 100),
    ruinYear,
    table,
    lesson:
      initialAnnualFlow > 0
        ? 'Same numbers, same average, different order, different outcome — because a withdrawal turns a ' +
          'commutative product into a path-dependent one. Only true while drawing down.'
        : 'With money going IN rather than out, the effect runs the other way: bad returns early buy more ' +
          'units and are good for an accumulator. Do not generalise the drawdown lesson to a saver.',
  };
}

/** Run every ordering over one return set. The two extremes are the headline. */
export function compareOrderings(params) {
  const orderings = [ORDER_WORST_FIRST, ORDER_AS_GIVEN, ORDER_REVERSED, ORDER_BEST_FIRST];
  const results = orderings.map((ordering) => sequenceOfReturns({ ...params, ordering }));
  const terminals = results.map((r) => r.terminalBalance);
  const worst = Math.min(...terminals);
  const best = Math.max(...terminals);
  return {
    kind: 'ordering-comparison',
    results,
    spreadMultiple: worst === 0 ? null : best / worst,
    // Every ordering must agree here to the cent, or the model is wrong.
    terminalNoFlowCentsByOrdering: results.map((r) => r.terminalBalanceNoFlowCents),
    arithmeticMean: results[0].arithmeticMean,
    geometricMean: results[0].geometricMean,
  };
}

// ── Rounding at the boundary ────────────────────────────────────────────────

/**
 * Round a percentile block to cents for display. Simulated balances are floats
 * all the way through — they are draws from a distribution, not a schedule that
 * has to reconcile — and they become money only here, at the boundary.
 */
export function percentilesToRand(percentiles) {
  const out = {};
  for (const [k, v] of Object.entries(percentiles)) out[k] = roundMoney(v, 2);
  return out;
}

export { NoSolutionError };
