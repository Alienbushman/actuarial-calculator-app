// Money: rounding and exact-cent arithmetic.
//
// The dishonest version of this module is "we use a decimal library so
// everything is exact". We have no dependencies, and it would be a lie anyway:
// compound interest is (1+i)^n, irrational for almost every input. Nothing
// makes that exact.
//
// What IS guaranteed, and what actually matters:
//
//   Every figure the user sees is a whole number of cents, every schedule
//   reconciles to the cent by construction, and the same inputs produce the
//   same output on every machine.
//
// Schedules (amortisation, drawdown) carry balances as integer cents and never
// re-derive a balance from a formula, so there is no accumulated error to
// accumulate. Closed forms compute in full precision and round once, at the
// end. Rounding an intermediate and then compounding it is how a rounding
// policy turns into a drift policy.

/** Largest amount representable as exact integer cents in a double. */
export const MAX_SAFE_CENTS = Number.MAX_SAFE_INTEGER; // 2^53-1 cents ~ R90.07tn

/**
 * Round half away from zero.
 *
 * Math.round is half-towards-+Infinity, so Math.round(-0.5) === -0. That is
 * asymmetric and wrong for a refund or a negative cashflow. Banks round half
 * away from zero, and doing the same makes roundMoney(-x) === -roundMoney(x)
 * a testable invariant rather than an aspiration.
 *
 * The toPrecision(15) pre-round is load-bearing, not decoration. 1.005 is
 * actually stored as 1.00499999999999989, so a naive scale-and-round sends it
 * DOWN to 1.00 and the half-up rule the user expects quietly fails on roughly
 * one value in a thousand. Rounding twice is the price of a binary float
 * pretending to hold a decimal.
 */
export function roundMoney(x, dp = 2) {
  if (!Number.isFinite(x)) throw new RangeError(`roundMoney: not finite: ${x}`);
  const f = 10 ** dp;
  const scaled = Number((x * f).toPrecision(15));
  const rounded = scaled < 0 ? -Math.round(-scaled) : Math.round(scaled);
  // `+ 0` normalises -0 to 0 so formatted output never reads "-R 0.00".
  return rounded / f + 0;
}

/** Rands (Number) -> integer cents. Throws rather than silently losing precision. */
export function toCents(rands) {
  if (!Number.isFinite(rands)) throw new RangeError(`toCents: not finite: ${rands}`);
  const cents = roundMoney(rands, 2) * 100;
  // roundMoney already fixed the decimal; this Math.round only clears the
  // residual binary dust from the *100 (e.g. 123.45*100 = 12344.999999999998).
  const n = Math.round(cents);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`toCents: ${rands} exceeds exact-cent range`);
  }
  return n;
}

/** Integer cents -> rands. */
export function fromCents(cents) {
  if (!Number.isInteger(cents)) {
    throw new RangeError(`fromCents: not an integer: ${cents}`);
  }
  return cents / 100 + 0;
}

/**
 * Round a float number of cents to an integer, half away from zero.
 * This is the ONLY float in a schedule loop — balanceCents * rate — and it is
 * collapsed to an integer immediately so the balance stays exact.
 */
export function roundCents(cents) {
  if (!Number.isFinite(cents)) throw new RangeError(`roundCents: not finite: ${cents}`);
  return cents < 0 ? -Math.round(-cents) : Math.round(cents);
}

/** Ceiling in cents. A loan instalment rounds UP: rounding down leaves a residue that never amortises. */
export function ceilCents(cents) {
  if (!Number.isFinite(cents)) throw new RangeError(`ceilCents: not finite: ${cents}`);
  return Math.ceil(cents - 1e-9);
}

/** Floor in cents. */
export function floorCents(cents) {
  if (!Number.isFinite(cents)) throw new RangeError(`floorCents: not finite: ${cents}`);
  return Math.floor(cents + 1e-9);
}

/**
 * Parse user input into a Number of rands.
 *
 * Deliberately explicit rather than leaning on parseFloat's tolerance: strips
 * the ZA thousands separators people actually type or paste — ordinary spaces,
 * non-breaking and narrow non-breaking spaces (which is what Intl emits, so a
 * value copied out of this very app pastes back in), commas, and an "R" prefix.
 *
 * Returns null for anything it cannot read, so callers must decide what an
 * unreadable field means rather than receiving a silent NaN or 0.
 */
export function parseAmount(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? input : null;
  if (typeof input !== 'string') return null;
  const cleaned = input
    .replace(/[   ]/g, '')  // nbsp, narrow nbsp, thin space
    .replace(/[\s,]/g, '')
    .replace(/^R/i, '')
    .trim();
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
  if (!/^-?\d*\.?\d*$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a percentage the way people type it: "9", "9%", "9.5 %" -> 0.09, 0.095.
 * Returns a decimal rate, or null.
 */
export function parsePercent(input) {
  if (typeof input === 'number') return Number.isFinite(input) ? input / 100 : null;
  if (typeof input !== 'string') return null;
  const cleaned = input.replace(/[   \s]/g, '').replace(/%$/, '');
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
  if (!/^-?\d*\.?\d*$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n / 100 : null;
}

/** Sum integer cents, asserting they stay integers. */
export function sumCents(list) {
  let total = 0;
  for (const c of list) {
    if (!Number.isInteger(c)) throw new RangeError(`sumCents: non-integer entry ${c}`);
    total += c;
  }
  if (!Number.isSafeInteger(total)) throw new RangeError('sumCents: overflow');
  return total;
}

/** Clamp with an explicit name so range errors say which field was wrong. */
export function requireFinite(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${name}: expected a finite number, got ${value}`);
  }
  return value;
}

/** Guard a rate against the (1+i) <= 0 singularity that breaks every formula here. */
export function requireRate(i, name = 'rate') {
  requireFinite(i, name);
  if (i <= -1) throw new RangeError(`${name}: must be greater than -100% (got ${i})`);
  return i;
}

/** Guard a period count. Non-integer n is legal in the factor functions; negative is not. */
export function requirePeriods(n, name = 'n') {
  requireFinite(n, name);
  if (n < 0) throw new RangeError(`${name}: must be zero or more (got ${n})`);
  if (n > 12000) throw new RangeError(`${name}: ${n} periods is beyond any sane horizon`);
  return n;
}
