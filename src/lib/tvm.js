// Time value of money — the shared kernel every other calculator composes from.
//
// Every rate `i` here is an EFFECTIVE RATE PER PERIOD, a plain number. Getting
// one is the job of rates.js: perPeriod(annualEffective(0.09), 12). Nothing in
// this file divides an annual rate by twelve.
//
// TIMING. Two conventions, and the difference is exactly one period's interest:
//   'arrear'  — payment at the END of each period (ordinary annuity, immediate)
//   'advance' — payment at the START of each period (annuity-due)
// A debit order on the 1st of the month is 'advance'. Most calculators quietly
// assume 'arrear' and understate a savings plan by a factor of (1+i). Every
// function here takes the timing explicitly; there is no global default hidden
// in a config somewhere.

import { requireFinite, requireRate, requirePeriods } from './money.js';
import { solveRate, solvePeriods, NoSolutionError } from './solve.js';

export const ARREAR = 'arrear';
export const ADVANCE = 'advance';

/** Below this the closed forms lose all precision to cancellation; use the limit instead. */
const ZERO_RATE_EPS = 1e-12;

function requireTiming(timing) {
  if (timing !== ARREAR && timing !== ADVANCE) {
    throw new RangeError(`timing must be '${ARREAR}' or '${ADVANCE}', got ${JSON.stringify(timing)}`);
  }
  return timing;
}

/** (1+i)^n. */
export function accumulationFactor(i, n) {
  requireRate(i, 'i');
  requireFinite(n, 'n');
  return Math.exp(n * Math.log1p(i));
}

/** (1+i)^-n. */
export function discountFactor(i, n) {
  requireRate(i, 'i');
  requireFinite(n, 'n');
  return Math.exp(-n * Math.log1p(i));
}

/** Future value of a single amount. */
export function fvLump(pv, i, n) {
  requireFinite(pv, 'pv');
  return pv * accumulationFactor(i, n);
}

/** Present value of a single amount. */
export function pvLump(fv, i, n) {
  requireFinite(fv, 'fv');
  return fv * discountFactor(i, n);
}

/**
 * PV of R1 per period for n periods — the annuity factor, a(n,i) or ä(n,i).
 *
 * The i = 0 branch is a real branch, not an accident of floating point: the
 * closed form is 0/0 there, and a guard that returns the wrong limit is
 * invisible to every test that uses a non-zero rate.
 */
export function annuityPvFactor(i, n, timing = ARREAR) {
  requireRate(i, 'i');
  requirePeriods(n, 'n');
  requireTiming(timing);
  if (n === 0) return 0;
  const base = Math.abs(i) < ZERO_RATE_EPS
    ? n
    : -Math.expm1(-n * Math.log1p(i)) / i;
  return timing === ADVANCE ? base * (1 + i) : base;
}

/** FV of R1 per period for n periods — s(n,i) or s̈(n,i). */
export function annuityFvFactor(i, n, timing = ARREAR) {
  requireRate(i, 'i');
  requirePeriods(n, 'n');
  requireTiming(timing);
  if (n === 0) return 0;
  const base = Math.abs(i) < ZERO_RATE_EPS
    ? n
    : Math.expm1(n * Math.log1p(i)) / i;
  return timing === ADVANCE ? base * (1 + i) : base;
}

/** PV of a level annuity. */
export function pvAnnuity(pmt, i, n, timing = ARREAR) {
  requireFinite(pmt, 'pmt');
  return pmt * annuityPvFactor(i, n, timing);
}

/** FV of a level annuity. */
export function fvAnnuity(pmt, i, n, timing = ARREAR) {
  requireFinite(pmt, 'pmt');
  return pmt * annuityFvFactor(i, n, timing);
}

/**
 * FV of an opening balance plus a level annuity — the savings-plan primitive.
 * "I have R500,000 and I add R20,000 a month for 20 years."
 */
export function fvSavings({ pv0 = 0, pmt = 0, i, n, timing = ARREAR }) {
  requireFinite(pv0, 'pv0');
  return fvLump(pv0, i, n) + fvAnnuity(pmt, i, n, timing);
}

/**
 * PV of an escalating (geometric) annuity.
 *
 * `pmt1` is the FIRST payment, explicitly. Payment t is pmt1*(1+g)^(t-1).
 * Naming it pmt1 rather than pmt is deliberate: "the payment" is ambiguous for
 * a rising stream, and picking the wrong end of it is an off-by-(1+g) error
 * that survives most testing because it looks nearly right.
 *
 * The g == i singularity is a genuine 0/0 and both timings have their own
 * limit — n*pmt1/(1+i) in arrear, n*pmt1 in advance. Getting only one of them
 * right is a documented trap.
 */
export function pvGrowingAnnuity(pmt1, g, i, n, timing = ARREAR) {
  requireFinite(pmt1, 'pmt1');
  requireRate(g, 'g');
  requireRate(i, 'i');
  requirePeriods(n, 'n');
  requireTiming(timing);
  if (n === 0) return 0;

  let base;
  if (Math.abs(i - g) < ZERO_RATE_EPS) {
    base = (n * pmt1) / (1 + i);
  } else {
    const k = Math.exp(n * (Math.log1p(g) - Math.log1p(i))); // ((1+g)/(1+i))^n
    base = (pmt1 * (1 - k)) / (i - g);
  }
  return timing === ADVANCE ? base * (1 + i) : base;
}

/** FV of an escalating annuity. */
export function fvGrowingAnnuity(pmt1, g, i, n, timing = ARREAR) {
  return pvGrowingAnnuity(pmt1, g, i, n, timing) * accumulationFactor(i, n);
}

/** PV of a level perpetuity. */
export function pvPerpetuity(pmt, i, timing = ARREAR) {
  requireFinite(pmt, 'pmt');
  requireRate(i, 'i');
  requireTiming(timing);
  if (i <= 0) {
    throw new NoSolutionError(
      'a perpetuity needs a positive rate — at zero or below, an income that never ends costs infinitely much',
      { i }
    );
  }
  const base = pmt / i;
  return timing === ADVANCE ? base * (1 + i) : base;
}

/** PV of a perpetuity growing at g forever. Requires i > g, or the sum diverges. */
export function pvGrowingPerpetuity(pmt1, g, i, timing = ARREAR) {
  requireFinite(pmt1, 'pmt1');
  requireRate(g, 'g');
  requireRate(i, 'i');
  requireTiming(timing);
  if (i <= g) {
    throw new NoSolutionError(
      'growth at or above the discount rate makes a never-ending income infinitely valuable',
      { i, g }
    );
  }
  const base = pmt1 / (i - g);
  return timing === ADVANCE ? base * (1 + i) : base;
}

/**
 * The level payment that amortises `pv` to zero over n periods — a loan
 * instalment. Also the level income a pot of `pv` supports for exactly n
 * periods before running out.
 */
export function pmtFromPv(pv, i, n, timing = ARREAR) {
  requireFinite(pv, 'pv');
  const f = annuityPvFactor(i, n, timing);
  if (f === 0) throw new NoSolutionError('zero periods cannot amortise anything', { n });
  return pv / f;
}

/** The level payment that accumulates to `fv`, given an opening balance. */
export function pmtToReachFv(fv, i, n, { pv0 = 0, timing = ARREAR } = {}) {
  requireFinite(fv, 'fv');
  requireFinite(pv0, 'pv0');
  const f = annuityFvFactor(i, n, timing);
  if (f === 0) throw new NoSolutionError('zero periods cannot accumulate anything', { n });
  return (fv - fvLump(pv0, i, n)) / f;
}

/**
 * How many whole periods until the balance runs out (or the target is reached).
 *
 * Integer periods only, by choice. "5.7 monthly payments" is not something a
 * person can act on, and a fractional answer invites the reader to treat a
 * part-payment as a whole one.
 */
export function nPeriodsToDeplete({ balance, withdrawal, i, timing = ARREAR }) {
  requireFinite(balance, 'balance');
  requireFinite(withdrawal, 'withdrawal');
  requireRate(i, 'i');
  requireTiming(timing);
  if (withdrawal <= 0) throw new RangeError('withdrawal must be positive');
  if (balance <= 0) return 0;

  // Sustainable forever? Then it never depletes, and saying so beats scanning
  // to the cap and reporting a number that is really "more than 12000".
  const firstPeriodInterest = timing === ADVANCE ? (balance - withdrawal) * i : balance * i;
  if (firstPeriodInterest >= withdrawal - 1e-9 && i > 0) return Infinity;

  return solvePeriods((n) => withdrawal * annuityPvFactor(i, n, timing) - balance, { max: 12000 });
}

/** Net present value of cashflows at times 0, 1, 2, ... */
export function npv(i, cashflows) {
  requireRate(i, 'i');
  if (!Array.isArray(cashflows)) throw new TypeError('cashflows must be an array');
  let total = 0;
  for (let t = 0; t < cashflows.length; t++) {
    requireFinite(cashflows[t], `cashflows[${t}]`);
    total += cashflows[t] * discountFactor(i, t);
  }
  return total;
}

/**
 * Internal rate of return on cashflows at times 0, 1, 2, ...
 *
 * Refuses when the sign pattern permits multiple roots rather than returning
 * whichever one the search happened to reach first. Descartes' rule: one sign
 * change means at most one positive root, and that is the only case where "the"
 * IRR is well defined.
 */
export function irr(cashflows, options = {}) {
  if (!Array.isArray(cashflows) || cashflows.length < 2) {
    throw new RangeError('irr needs at least two cashflows');
  }
  let signChanges = 0;
  let last = 0;
  for (const cf of cashflows) {
    if (cf === 0) continue;
    const s = cf > 0 ? 1 : -1;
    if (last !== 0 && s !== last) signChanges++;
    last = s;
  }
  if (signChanges === 0) {
    throw new NoSolutionError(
      'these cashflows never change sign, so there is no rate at which they break even',
      { signChanges }
    );
  }
  if (signChanges > 1 && !options.allowMultipleRoots) {
    throw new NoSolutionError(
      `the cashflows change sign ${signChanges} times, so more than one IRR can exist — ` +
      'IRR is not a well-defined answer here; use NPV at a chosen rate instead',
      { signChanges }
    );
  }
  return solveRate((r) => npv(r, cashflows), options);
}

/**
 * NPV of dated cashflows. Dates are DAY OFFSETS from the first flow, as plain
 * numbers — src/lib/ never touches Date, so that the same permalink produces
 * the same cents in every timezone and on every machine.
 */
export function xnpv(annualEffectiveRate, flows) {
  requireRate(annualEffectiveRate, 'annualEffectiveRate');
  if (!Array.isArray(flows) || flows.length === 0) throw new TypeError('flows must be a non-empty array');
  const t0 = flows[0].day;
  let total = 0;
  for (const { day, amount } of flows) {
    requireFinite(day, 'day');
    requireFinite(amount, 'amount');
    total += amount / Math.pow(1 + annualEffectiveRate, (day - t0) / 365);
  }
  return total;
}

/** IRR of dated cashflows, as an effective annual rate. */
export function xirr(flows, options = {}) {
  return solveRate((r) => xnpv(r, flows), { guess: 0.1, ...options });
}

/**
 * The effective rate per period implied by a set of level cashflows.
 * Used by "what return do I need" and by the loan-rate solver.
 */
export function solveRateForAnnuity({ pv, pmt, n, timing = ARREAR, pv0 = 0 }) {
  requireFinite(pv, 'pv');
  requireFinite(pmt, 'pmt');
  requirePeriods(n, 'n');
  return solveRate((i) => pvAnnuity(pmt, i, n, timing) + pv0 - pv, { guess: 0.01 });
}

/** Compound annual growth rate from a start value, an end value and a term. */
export function cagr(startValue, endValue, years) {
  requireFinite(startValue, 'startValue');
  requireFinite(endValue, 'endValue');
  requireFinite(years, 'years');
  if (startValue <= 0) throw new RangeError('cagr: the starting value must be positive');
  if (endValue <= 0) throw new RangeError('cagr: the ending value must be positive');
  if (years <= 0) throw new RangeError('cagr: the term must be positive');
  return Math.exp(Math.log(endValue / startValue) / years) - 1;
}

export { NoSolutionError };
