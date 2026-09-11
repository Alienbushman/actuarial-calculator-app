// Rate algebra, and the type discipline that keeps it honest.
//
// THE i/12 TRAP. Three independent reviewers named this as the single most
// common way a calculator like this goes wrong, so it is designed out rather
// than commented against.
//
// "9% a year" is ambiguous. It can mean:
//   - 9% EFFECTIVE annual: one rand becomes 1.09 after a year. The monthly
//     equivalent is 1.09^(1/12) - 1 = 0.7207% per month.
//   - 9% NOMINAL annual compounded monthly: the monthly rate is 9%/12 =
//     0.75% per month, and one rand becomes 1.0075^12 = 1.0938 after a year.
//
// Those differ by 38 basis points a year, which is R580,000 over 20 years on
// R20k/month. Neither reading is wrong; using one where the other was meant is.
// So a bare Number is never accepted as an annual rate anywhere in this
// library. Annual rates are tagged values built by annualEffective() or
// annualNominal(); perPeriod() is the only way to get a plain per-period
// number out, and it cannot be called without having declared the basis.
//
// Per-PERIOD rates are plain numbers, because at that point the ambiguity is
// gone: a per-period effective rate means exactly one thing.

import { requireFinite, requireRate } from './money.js';

export const BASIS_EFFECTIVE = 'effective';
export const BASIS_NOMINAL = 'nominal';

/**
 * An annual EFFECTIVE rate: the actual proportional growth over one year,
 * compounding included. 9% effective means R1 -> R1.09 after a year, full stop.
 */
export function annualEffective(value) {
  requireRate(value, 'annual effective rate');
  return { value, basis: BASIS_EFFECTIVE, compoundsPerYear: 1 };
}

/**
 * An annual NOMINAL rate compounded m times a year — how banks and bond
 * quotes are stated. "11.75% nominal annual compounded monthly" means
 * 11.75%/12 per month.
 */
export function annualNominal(value, compoundsPerYear) {
  requireFinite(value, 'annual nominal rate');
  requireFinite(compoundsPerYear, 'compoundsPerYear');
  if (!Number.isInteger(compoundsPerYear) || compoundsPerYear < 1) {
    throw new RangeError(`compoundsPerYear must be a positive integer, got ${compoundsPerYear}`);
  }
  if (value / compoundsPerYear <= -1) {
    throw new RangeError('annual nominal rate: implies a periodic rate of -100% or worse');
  }
  return { value, basis: BASIS_NOMINAL, compoundsPerYear };
}

function assertTagged(rate) {
  if (!rate || typeof rate !== 'object' || typeof rate.value !== 'number') {
    throw new TypeError(
      'expected a tagged rate from annualEffective() or annualNominal(); ' +
      'a bare number is ambiguous between effective and nominal'
    );
  }
  return rate;
}

/** The annual EFFECTIVE equivalent of any tagged rate. This is the canonical form. */
export function toEffectiveAnnual(rate) {
  assertTagged(rate);
  if (rate.basis === BASIS_EFFECTIVE) return rate.value;
  const m = rate.compoundsPerYear;
  return Math.pow(1 + rate.value / m, m) - 1;
}

/**
 * The rate per period, for a year split into `periodsPerYear` periods.
 *
 * This is the ONLY exit from the tagged world into plain numbers, and it is
 * the function that makes the two readings of "9% a year" produce visibly
 * different results instead of silently the same one.
 */
export function perPeriod(rate, periodsPerYear) {
  assertTagged(rate);
  requireFinite(periodsPerYear, 'periodsPerYear');
  if (!Number.isInteger(periodsPerYear) || periodsPerYear < 1) {
    throw new RangeError(`periodsPerYear must be a positive integer, got ${periodsPerYear}`);
  }
  // A nominal rate quoted at exactly this frequency divides. That is the
  // definition of nominal, not an approximation.
  if (rate.basis === BASIS_NOMINAL && rate.compoundsPerYear === periodsPerYear) {
    return rate.value / periodsPerYear;
  }
  const eff = toEffectiveAnnual(rate);
  return Math.pow(1 + eff, 1 / periodsPerYear) - 1;
}

/** Annual nominal rate compounded m times a year, equivalent to a given effective annual rate. */
export function nominalFromEffective(effectiveAnnual, compoundsPerYear) {
  requireRate(effectiveAnnual, 'effectiveAnnual');
  const m = compoundsPerYear;
  return m * (Math.pow(1 + effectiveAnnual, 1 / m) - 1);
}

/** Effective annual rate from a nominal annual rate compounded m times a year. */
export function effectiveFromNominal(nominalAnnual, compoundsPerYear) {
  const m = compoundsPerYear;
  return Math.pow(1 + nominalAnnual / m, m) - 1;
}

/**
 * Force of interest (continuously compounded rate), delta = ln(1+i).
 * log1p is used rather than Math.log(1+i) because for |i| < 1e-8 the latter
 * loses most of its significant digits.
 */
export function forceOfInterest(effectiveAnnual) {
  requireRate(effectiveAnnual, 'effectiveAnnual');
  return Math.log1p(effectiveAnnual);
}

/** Effective annual rate from a force of interest. */
export function effectiveFromForce(delta) {
  requireFinite(delta, 'delta');
  return Math.expm1(delta);
}

/**
 * The EXACT Fisher relation. real = (1 + nominal)/(1 + inflation) - 1.
 *
 * Not `nominal - inflation`. At SA scale that approximation is materially
 * wrong: 10% nominal against 6% inflation is 3.7736% real, not 4%, and over
 * 20 years the difference compounds into hundreds of thousands of rand on the
 * headline "in today's money" answer. Since "what is that in today's money" is
 * one of this app's acceptance criteria, the approximation is not available
 * here — it exists only as fisherApproximationError(), to be shown as the size
 * of a mistake rather than used as a shortcut.
 */
export function realFromNominal(nominal, inflation) {
  requireRate(nominal, 'nominal');
  requireRate(inflation, 'inflation');
  return (1 + nominal) / (1 + inflation) - 1;
}

/** The inverse: the nominal rate that delivers a given real rate under given inflation. */
export function nominalFromReal(real, inflation) {
  requireRate(real, 'real');
  requireRate(inflation, 'inflation');
  return (1 + real) * (1 + inflation) - 1;
}

/**
 * How wrong the subtraction shortcut is, in absolute rate terms.
 * (nominal - inflation) - exactReal. Always >= 0 for positive inflation, and
 * always flatters the saver, which is why it is worth showing.
 */
export function fisherApproximationError(nominal, inflation) {
  return (nominal - inflation) - realFromNominal(nominal, inflation);
}

/**
 * Net a fee off a rate, correctly.
 *
 * A fee levied as a percentage of assets is charged on the whole balance, on
 * the same schedule the return compounds. The net accumulation factor is
 * therefore (1+i)(1-f) per year, NOT (1 + i - f): the fee is taken off the
 * grown balance, not off the rate.
 *
 * Both arguments are ANNUAL and the result is ANNUAL EFFECTIVE. Mixing an
 * annual fee into a monthly rate is a documented way to get this wrong by a
 * factor of twelve, so this function refuses to take a periodic rate.
 */
export function netOfFee(effectiveAnnual, annualFeeRate) {
  requireRate(effectiveAnnual, 'effectiveAnnual');
  requireFinite(annualFeeRate, 'annualFeeRate');
  if (annualFeeRate >= 1) throw new RangeError('annualFeeRate: a fee of 100% or more leaves nothing');
  if (annualFeeRate < 0) throw new RangeError('annualFeeRate: must not be negative');
  return (1 + effectiveAnnual) * (1 - annualFeeRate) - 1;
}

/**
 * Years for money to double at a given effective annual rate, exactly, plus
 * the rule-of-72 approximation beside it. The approximation is here to be
 * compared against, never to be used.
 */
export function doublingTime(effectiveAnnual) {
  requireRate(effectiveAnnual, 'effectiveAnnual');
  if (effectiveAnnual <= 0) return { exact: Infinity, ruleOf72: Infinity };
  return {
    exact: Math.log(2) / Math.log1p(effectiveAnnual),
    ruleOf72: 72 / (effectiveAnnual * 100),
  };
}

/**
 * Years for purchasing power to halve at a given inflation rate.
 * The mirror of doublingTime, and the number that makes inflation concrete.
 */
export function halvingTime(inflationRate) {
  requireRate(inflationRate, 'inflationRate');
  if (inflationRate <= 0) return Infinity;
  return Math.log(2) / Math.log1p(inflationRate);
}

/**
 * Deflate a future nominal amount to today's money.
 * This is the operation behind "what is that in today's money", and it is
 * division by (1+pi)^years — never multiplication by anything.
 */
export function deflate(nominalAmount, inflationRate, years) {
  requireFinite(nominalAmount, 'nominalAmount');
  requireRate(inflationRate, 'inflationRate');
  requireFinite(years, 'years');
  return nominalAmount / Math.pow(1 + inflationRate, years);
}

/** Inflate a present amount to its nominal equivalent at a future date. */
export function inflate(todayAmount, inflationRate, years) {
  requireFinite(todayAmount, 'todayAmount');
  requireRate(inflationRate, 'inflationRate');
  requireFinite(years, 'years');
  return todayAmount * Math.pow(1 + inflationRate, years);
}
