// One root finder for the whole library.
//
// Five separate calculators need to solve for a rate — IRR, XIRR, the loan
// rate, the return required to hit a target, and the implied drawdown rate.
// Three different reviewers proposed three different algorithms for them.
// Having one is worth more than having the theoretically fastest one, because
// the failure mode that costs money is not slowness, it is a solver that
// returns a plausible wrong number.
//
// So: BISECTION, unconditionally convergent on a sign change, with automatic
// bracket expansion. Newton is not used. It converges faster and it diverges
// spectacularly on the flat regions these functions have near i = -1, and a
// safeguarded Newton is more code than bisection with none of the guarantees.
// At 200 iterations bisection has resolved the bracket to about 1e-60 of its
// original width; the cost is microseconds and it happens once per keystroke.
//
// TWO RULES, both about refusing rather than guessing:
//   - if no sign change can be bracketed, THROW. Do not return an endpoint.
//   - if the iteration cap is hit, THROW. Do not return the last guess.
// A root finder that silently returns a wrong number is worse than one that
// fails, because the wrong number is indistinguishable from an answer.

/** Thrown when a solver cannot answer. Carries enough detail for the UI to explain why. */
export class NoSolutionError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'NoSolutionError';
    this.detail = detail;
  }
}

/**
 * Find x in [lo, hi] with f(x) == 0, by bisection.
 * Requires f(lo) and f(hi) to have opposite signs.
 */
export function bisect(f, lo, hi, options = {}) {
  const { xTol = 1e-12, yTol = 1e-10, maxIter = 200 } = options;

  let a = lo;
  let b = hi;
  let fa = f(a);
  let fb = f(b);

  if (!Number.isFinite(fa) || !Number.isFinite(fb)) {
    throw new NoSolutionError('the function is not finite at the bracket ends', { lo, hi, fa, fb });
  }
  if (fa === 0) return a;
  if (fb === 0) return b;
  if (fa > 0 === fb > 0) {
    throw new NoSolutionError('no sign change over the bracket, so no root to find', { lo, hi, fa, fb });
  }

  for (let k = 0; k < maxIter; k++) {
    const mid = a + (b - a) / 2;
    const fm = f(mid);
    if (!Number.isFinite(fm)) {
      throw new NoSolutionError('the function went non-finite while searching', { mid });
    }
    if (fm === 0 || Math.abs(fm) <= yTol || (b - a) / 2 <= xTol) return mid;
    if (fa > 0 === fm > 0) {
      a = mid;
      fa = fm;
    } else {
      b = mid;
      fb = fm;
    }
  }
  throw new NoSolutionError(`did not converge in ${maxIter} iterations`, { lo, hi });
}

/**
 * Bracket a root by expanding outwards from a starting guess, then bisect.
 *
 * Used for every "solve for the rate" question. The lower bound stops just
 * above -100%, because at exactly -1 every discount factor divides by zero.
 */
export function solveRate(f, options = {}) {
  const {
    lo = -0.9999,
    hi = 10,
    guess = 0.08,
    steps = 240,
  } = options;

  const safe = (x) => {
    try {
      const y = f(x);
      return Number.isFinite(y) ? y : NaN;
    } catch {
      return NaN;
    }
  };

  const y0 = safe(guess);
  if (y0 === 0) return guess;

  // Scan outwards from the guess in both directions for a sign change. A scan
  // beats a doubling expansion here because these functions can be flat over
  // wide stretches, and a doubling step can jump clean over a root.
  let prevX = guess;
  let prevY = y0;
  const spanUp = hi - guess;
  const spanDown = guess - lo;

  for (let k = 1; k <= steps; k++) {
    const t = k / steps;
    // Geometric-ish spacing: fine near the guess, coarse far away.
    const up = guess + spanUp * t * t;
    const yUp = safe(up);
    if (Number.isFinite(prevY) && Number.isFinite(yUp) && prevY !== 0 && (prevY > 0) !== (yUp > 0)) {
      return bisect(f, Math.min(prevX, up), Math.max(prevX, up), options);
    }
    if (yUp === 0) return up;

    const down = guess - spanDown * t * t;
    const yDown = safe(down);
    if (Number.isFinite(y0) && Number.isFinite(yDown) && y0 !== 0 && (y0 > 0) !== (yDown > 0)) {
      return bisect(f, Math.min(down, guess), Math.max(down, guess), options);
    }
    if (yDown === 0) return down;

    prevX = up;
    prevY = yUp;
  }

  throw new NoSolutionError(
    'no rate in the searched range produces this result',
    { lo, hi, guess }
  );
}

/**
 * Solve a monotone increasing integer-valued question ("how many periods?")
 * by scanning. Returns the smallest integer n with f(n) >= 0, or throws.
 *
 * Deliberately integer-only: "5.7 monthly payments" is not a thing a user can
 * act on, and interpolating one invites the caller to believe a fractional
 * final payment behaves like a whole one.
 */
export function solvePeriods(f, options = {}) {
  const { max = 12000 } = options;
  if (f(0) >= 0) return 0;
  for (let n = 1; n <= max; n++) {
    const y = f(n);
    if (!Number.isFinite(y)) {
      throw new NoSolutionError('the function went non-finite while counting periods', { n });
    }
    if (y >= 0) return n;
  }
  throw new NoSolutionError(
    `never reaches the target within ${max} periods`,
    { max }
  );
}
