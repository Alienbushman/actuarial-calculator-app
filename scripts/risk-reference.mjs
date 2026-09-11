// A standalone reference for the goldens in test/golden/risk.json.
//
// WHY THIS FILE EXISTS. A golden whose expected value came from running the
// module under test is a snapshot of that module's current bugs wearing the
// costume of a test. test/golden/risk.json therefore cites, for each case,
// where its number came from — and for the simulated cases that citation used
// to name scratchpad scripts that were never committed, so nobody could check
// them. This is that reference, in the tree, runnable.
//
// It imports NOTHING from src/lib. It is written from the conventions stated in
// prose in src/lib/risk.js (inflation drawn once a year before that year's
// return draws; the contribution held flat within a year and stepped at the
// year boundary; the draw taken at the start of each period, before that
// period's return; each path deflated by its own realised price index) and it
// reproduces every pre-existing simulated golden in that file exactly — which
// is what qualifies it to have produced the ones that changed.
//
//     node scripts/risk-reference.mjs
//
// mulberry32 is Tommy Ettinger's public-domain generator and the Marsaglia
// polar form is a published algorithm; reproducing both from their published
// definitions is the point, not a shortcut.

export function prng(seed) {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normals(u) {
  let held = null;
  return () => {
    if (held !== null) { const h = held; held = null; return h; }
    for (;;) {
      const x = 2 * u() - 1;
      const y = 2 * u() - 1;
      const q = x * x + y * y;
      if (q >= 1 || q === 0) continue;
      const f = Math.sqrt((-2 * Math.log(q)) / q);
      held = y * f;
      return x * f;
    }
  };
}

// sigma on the LOG scale is what the process consumes.
export function logSdFromSimple(simpleSd, meanReturn) {
  return Math.sqrt(Math.log1p((simpleSd * simpleSd) / ((1 + meanReturn) * (1 + meanReturn))));
}

// One accumulation path, per the stated conventions:
//   one inflation draw per year, then stepsPerYear return draws;
//   contribution held flat within a year and escalated at year end;
//   each path deflated by its own realised CPI.
export function accumulation({
  lump = 0, contribution, escalate, years, steps, timing,
  mean, logSd, meanInfl, inflSd, paths, seed, feeRate = 0, floor = -0.20,
}) {
  const net = feeRate === 0 ? mean : (1 + mean) * (1 - feeRate) - 1;
  const drift = (Math.log1p(net) - (logSd * logSd) / 2) / steps;
  const sd = logSd / Math.sqrt(steps);
  const g = normals(prng(seed));
  const real = [];
  for (let p = 0; p < paths; p++) {
    let bal = lump, cpi = 1, c = contribution;
    for (let y = 0; y < years; y++) {
      let infl = meanInfl + inflSd * g();
      if (infl < floor) infl = floor;
      for (let s = 0; s < steps; s++) {
        const gr = Math.exp(drift + sd * g());
        bal = timing === 'advance' ? (bal + c) * gr : bal * gr + c;
      }
      cpi *= 1 + infl;
      if (escalate) c *= 1 + infl;
    }
    real.push(bal / cpi);
  }
  real.sort((a, b) => a - b);
  return real;
}

export function drawdown({
  pot, drawPct, years, steps, mean, logSd, meanInfl, inflSd, paths, seed,
  feeRate = 0, drawEsc = null, floor = -0.20,
}) {
  const net = feeRate === 0 ? mean : (1 + mean) * (1 - feeRate) - 1;
  const drift = (Math.log1p(net) - (logSd * logSd) / 2) / steps;
  const sd = logSd / Math.sqrt(steps);
  const g = normals(prng(seed));
  let ruins = 0;
  const ruinTimes = [];
  const real = [];
  for (let p = 0; p < paths; p++) {
    let bal = pot, per = (pot * drawPct) / steps, cpi = 1, ruinedAt = null;
    for (let y = 0; y < years && ruinedAt === null; y++) {
      let infl = meanInfl + inflSd * g();
      if (infl < floor) infl = floor;
      for (let s = 0; s < steps; s++) {
        bal -= per;
        if (bal <= 0) { bal = 0; ruinedAt = y + (s + 1) / steps; break; }
        bal *= Math.exp(drift + sd * g());
      }
      cpi *= 1 + infl;
      per *= 1 + (drawEsc === null ? infl : drawEsc);
    }
    if (ruinedAt !== null) { ruins++; ruinTimes.push(ruinedAt); real.push(0); }
    else real.push(bal / cpi);
  }
  real.sort((a, b) => a - b);
  ruinTimes.sort((a, b) => a - b);
  return { ruins, paths, real, ruinTimes, ruinProbability: ruins / paths };
}

export const pct = (sorted, f) => sorted[Math.min(sorted.length - 1, Math.floor(f * sorted.length))];
export const locate = (sorted, v) => {
  let n = 0;
  for (const x of sorted) if (x < v) n++; else break;
  return (n / sorted.length) * 100;
};

// Deterministic accumulation, term by term. `escFreq` is 'per_period' or 'annual'.
export function deterministic({
  lump = 0, contribution, years, steps, timing, r, infl, g, escFreq, offset = 0,
}) {
  const rp = Math.pow(1 + r, 1 / steps) - 1;
  const gp = Math.pow(1 + g, 1 / steps) - 1;
  const m = years * steps;
  let bal = lump, last = 0, total = 0;
  for (let k = 0; k < m; k++) {
    const factor = escFreq === 'per_period'
      ? Math.pow(1 + gp, k + offset)
      : Math.pow(1 + g, Math.floor(k / steps) + offset);
    const c = contribution * factor;
    bal = timing === 'advance' ? (bal + c) * (1 + rp) : bal * (1 + rp) + c;
    total += c;
    last = c;
  }
  const cpiFactor = Math.pow(1 + infl, years);
  return { nominal: bal, real: bal / cpiFactor, last, lastReal: last / cpiFactor, total };
}

// ── The figures the goldens cite ────────────────────────────────────────────

const ILLUSTRATIVE = { mean: 0.10, meanInfl: 0.055, inflSd: 0.02 };

{
  const log = (label, v) => console.log(label.padEnd(46), v);

  log('sigma_log for a 14% SIMPLE sd at m=0.10', logSdFromSimple(0.14, 0.10));
  log('simple sd of a 14% LOG sd at m=0.10', 1.1 * Math.sqrt(Math.expm1(0.14 * 0.14)));

  const accLog = accumulation({
    contribution: 20000, escalate: true, years: 20, steps: 12, timing: 'arrear',
    ...ILLUSTRATIVE, logSd: 0.14, paths: 20000, seed: 20260910,
  });
  log('accumulation p50, log sd 0.14, 20k paths', pct(accLog, 0.5));

  const ddLog = drawdown({
    pot: 5000000, drawPct: 0.05, years: 30, steps: 12, ...ILLUSTRATIVE,
    logSd: 0.14, paths: 10000, seed: 20260910,
  });
  log('ruin at 5%, log sd 0.14', ddLog.ruinProbability);

  const ddSimple = drawdown({
    pot: 5000000, drawPct: 0.05, years: 30, steps: 12, ...ILLUSTRATIVE,
    logSd: logSdFromSimple(0.14, 0.10), paths: 10000, seed: 20260910,
  });
  log('ruin at 5%, SIMPLE sd 0.14', ddSimple.ruinProbability);

  // The scenario band, on the Monte Carlo's own cashflow: escalation held flat
  // within a year and stepped at the year boundary.
  const band = [[0.07, 0.075], [0.10, 0.055], [0.12, 0.045]].map(([r, i]) =>
    deterministic({ contribution: 20000, years: 20, steps: 12, timing: 'arrear', r, infl: i, g: i, escFreq: 'annual' }).real);
  log('band endpoints, annual escalation', band.map((x) => x.toFixed(2)).join('  '));

  const mc200k = accumulation({
    contribution: 20000, escalate: true, years: 20, steps: 12, timing: 'arrear',
    ...ILLUSTRATIVE, logSd: 0.14, paths: 200000, seed: 20260910,
  });
  log('those endpoints located in 200k paths', band.map((x) => locate(mc200k, x).toFixed(4)).join('  '));
}
