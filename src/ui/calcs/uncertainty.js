// Risk & uncertainty (g-risk): five calculators over src/lib/risk.js.
//
// Three of them simulate, and every simulated figure is an exact statement
// about the ASSUMED distribution and nothing more. The copy says so on every
// card, because a percentile printed to the rand looks like a measurement of
// the future and is nothing of the kind. Randomness comes from a seed that is
// an input, so a permalink reproduces the same percentiles bit for bit; the
// path count is an input too, because changing it changes the answer.
//
// The other two are deterministic on purpose. A scenario band and a
// sequence-of-returns demonstration make no probabilistic claim, and for a
// reader who distrusts Monte Carlo they are the more honest instrument.
//
// Two simulation inputs have no registry record: the volatility of inflation
// and the inflation floor (the worst annual deflation the model may draw).
// risk.js requires both and defaults neither, and assumptions.js carries
// neither. So they are visible, editable inputs on every simulated card and
// are echoed in its basis line, rather than constants buried in this file.

import { runAccumulation, runDrawdown, ruinWhileAlive, scenarioBand, locateBandInDistribution, deterministicRealAccumulation, compareOrderings, percentileFromSorted, quantileStandardError } from '../../lib/risk.js';
import { illustrativeBasis, survivalProbability } from '../../lib/life.js';
import { netOfFee } from '../../lib/rates.js';
import { ARREAR, ADVANCE } from '../../lib/tvm.js';
import { value } from '../../lib/assumptions.js';
import { formatNumber } from '../../lib/format.js';
import { R, P, yearsText, simpleSd, refuse, sensitivity, basisOf } from './common.js';

const GROUP = 'g-risk';
const STEPS = 12;

// 2 000 paths: one run of 20-30 years at monthly steps takes about 30 ms, so
// the headline plus four sensitivity reruns stays well inside a keystroke.
// The registry's working figure (assumption.monteCarloPaths) is higher and is
// quoted beside every simulated answer, so the trade is visible, not hidden.
//
// The ceiling follows from the same arithmetic. Every card runs its simulation
// five times per keystroke (the headline and four sensitivity cells), and the
// old ceiling of 100 000 paths measured 5-6 seconds a keystroke. 20 000 is
// about a second, already twice the registry's working figure, and past it the
// extra paths buy decimal places the assumptions cannot carry.
const PATHS_DEFAULT = 2000;
const PATHS_MAX = 20000;
const SEED_MAX = 4294967295;
const SEED_DEFAULT = value('assumption.monteCarloSeed');

const PCTS = [
  ['p5', 0.05, '5th'],
  ['p25', 0.25, '25th'],
  ['p50', 0.5, '50th (median)'],
  ['p75', 0.75, '75th'],
  ['p95', 0.95, '95th'],
];

// ─── Small helpers ─────────────────────────────────────────────────────────

/** Refuse with a reason written for a person. Caught by guarded() below. */
function bad(reason, detail) {
  const err = new Error(reason);
  err.reason = reason;
  err.detail = detail || null;
  throw err;
}

/**
 * Wrap a compute body so a lib refusal becomes a refusal card with this
 * calculator's own title. A TypeError or ReferenceError is a binding bug in
 * this file rather than an answer, so it is rethrown for the tests to catch.
 */
function guarded(title, body) {
  return function compute(vals, globals, ctx) {
    try {
      return body(vals || {}, globals || {}, ctx || { view: 'real' });
    } catch (err) {
      if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) throw err;
      const reason = (err && (err.reason || err.message)) || 'The inputs did not describe a calculation this can do.';
      return refuse(title, reason, err && err.detail ? JSON.stringify(err.detail) : null);
    }
  };
}

function cap(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** A whole number, grouped the house way. */
function num(n) {
  return formatNumber(Math.round(n));
}

/** A plain decimal the house way ("4,4"), so it matches every percentage beside it. */
function dec(x, decimals) {
  return formatNumber(x, { decimals });
}

function ordinal(n) {
  const k = Math.round(n);
  const t = k % 100;
  const suffix = t >= 11 && t <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[k % 10] || 'th');
  return `${k}${suffix}`;
}

/** Signed percentage points, for a scenario delta. */
function pts(d) {
  return `${d >= 0 ? '+' : '−'}${dec(Math.abs(d) * 100, 1)} pts`;
}

// ─── Simulated amounts, at the precision the sample supports ───────────────

/**
 * The rounding step for a simulated amount: the power of ten at or below its
 * own sampling error. At the defaults the median is R1 598 806 with a standard
 * error of R18 359, and seeds 1 to 5 give medians from R1 575 473 to
 * R1 605 280 — its last four digits are the seed talking, and printing them
 * claims a precision the sample does not have. A zero error (every path the
 * same future) leaves the figure to the rand.
 */
function stepFor(se) {
  return Number.isFinite(se) && se >= 10 ? Math.pow(10, Math.floor(Math.log10(se))) : 1;
}

/** A simulated amount, rounded to `step`. */
function Rsim(v, step) {
  if (typeof v !== 'number' || !Number.isFinite(v) || !(step > 1)) return R(v);
  return R(Math.round(v / step) * step);
}

/** Two significant figures, so the error bar carries no false precision of its own. */
function twoSig(x) {
  if (!(x > 0)) return 0;
  const p = Math.pow(10, Math.floor(Math.log10(x)) - 1);
  return Math.round(x / p) * p;
}

function precisionNote(step, se, paths, tail) {
  if (!(step > 1)) return null;
  return {
    tone: 'info',
    text: `Simulated amounts here are rounded to the nearest ${R(step)}: at ${num(paths)} paths the median's own sampling error is about ${R(twoSig(se))}, so finer digits would change with the seed.${tail ? ` ${tail}` : ''}`,
  };
}

// ─── Drawdown: when every path is the same future ──────────────────────────

/**
 * True when every simulated path runs out at the same moment, or none does.
 * The lib flags only the case where inflation is certain too. But a FLAT
 * income at zero investment volatility depletes identically on every path
 * whatever inflation does, and the lib's count-out-of-n report then prints
 * that certainty as "above 99.85%".
 */
function sameEveryPath(dd, g, ret) {
  return dd.probabilityOfRuin.basis === 'deterministic' || (g.vol === 0 && !ret.escalate);
}

function firstRuin(dd) {
  return dd.ruinTimes.length ? dd.ruinTimes[0] : null;
}

function deterministicNote(rep) {
  if (rep.basis === 'deterministic') return cap(rep.note);
  return 'With no investment volatility and an income that never increases, every simulated future runs out at the same moment, or none does — so this is a date, not a probability. Inflation still varies from path to path, which moves only what is left in today\'s money.';
}

/**
 * The sensitivity strip for a depletion date. Each cell names the age the
 * money runs out at (or that it lasts), and the arrow is the shift in time.
 */
function depletionSensitivity(globals, depletionFor, ret) {
  const shown = [];
  let lastText = '—';
  const fn = (gl) => {
    const i = shown.length;
    shown.push(undefined);
    lastText = '—';
    const t = depletionFor(gl);
    shown[i] = t;
    lastText = t === null ? `Lasts to ${ret.page}` : `Runs out at ${Math.floor(ret.rage + t)}`;
    return t === null ? ret.years : t;
  };
  const s = sensitivity(globals, fn, [
    { key: 'ret2', label: 'Return', step: 0.01 },
    { key: 'inf', label: 'Inflation', step: 0.01 },
  ], () => lastText);
  if (!s) return null;
  const base = shown[0];
  s.cells.forEach((c, i) => {
    if (i === 0) return;
    const here = shown[i];
    if (typeof base === 'number' && typeof here === 'number') {
      const d = here - base;
      c.delta = Math.abs(d) < 1 / 24 ? '± 0' : `${d > 0 ? '▲' : '▼'} ${yearsText(Math.round(Math.abs(d) * 12) / 12)}`;
    } else {
      c.delta = '';
    }
  });
  s.caption = 'When the money runs out, one point either way on the return after retirement and on inflation (which sets how fast a rising income grows). With no volatility this is a date, not a probability.';
  return s;
}

/** An exact probability from a basis (not a sample), never printed as a bare zero. */
function exactPct(v) {
  if (!(v > 0)) return 'nil on this basis';
  return v < 0.01 ? P(v, 2) : P(v, 0);
}

/** A typed return, with only as many decimals as it was typed with (up to two). */
function pctTyped(r) {
  const tenths = Math.round(r * 1e5) / 1e2; // the percentage x 10, to 2 dp
  return P(r, Number.isInteger(tenths / 10) ? 0 : Number.isInteger(tenths) ? 1 : 2);
}

function copyInputs(list) {
  return list.map((i) => ({ ...i }));
}

function money(v, what, opts) {
  const o = opts || {};
  if (typeof v !== 'number' || !Number.isFinite(v)) bad(`${what} needs to be a number of rands.`);
  if (o.positive && v <= 0) bad(`${what} has to be more than zero.`);
  if (!o.positive && !o.allowNegative && v < 0) bad(`${what} cannot be negative here.`);
  return v;
}

function whole(v, what, lo, hi) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) {
    bad(`${what} has to be a whole number from ${lo} to ${hi}; got ${v}.`);
  }
  return v;
}

function finitePct(v, what) {
  if (typeof v !== 'number' || !Number.isFinite(v)) bad(`${what} needs to be a number of percentage points.`);
  return v;
}

function timingOf(v) {
  if (v === 'arrear') return ARREAR;
  if (v === 'advance') return ADVANCE;
  return bad(`Payments must be at the start or the end of each month; "${v}" is neither, and the two differ by a month of growth on every payment.`);
}

function escalationOf(v) {
  if (v === 'cpi') return true;
  if (v === 'flat') return false;
  return bad(`"${v}" is not a way for the amount to change. Choose "rises with inflation" or "stays the same rand amount" — the two differ by more than half again over twenty years.`);
}

function readSim(vals) {
  const paths = vals.paths;
  if (typeof paths !== 'number' || !Number.isInteger(paths) || paths < 1) {
    bad('The number of simulated futures has to be a whole number of paths.');
  }
  if (paths > PATHS_MAX) {
    bad(`${num(paths)} paths would take seconds on every keystroke, and past about 10 000 paths the extra ones buy decimal places the assumptions cannot carry. Use ${num(PATHS_MAX)} or fewer.`);
  }
  // Below the lib's minimum it refuses with its own reason, which is better
  // than anything this file would write.
  const seed = vals.seed;
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > SEED_MAX) {
    bad(`The seed has to be a whole number from 0 to ${SEED_MAX}; got ${seed}.`);
  }
  const infVol = vals.infVol;
  if (typeof infVol !== 'number' || !Number.isFinite(infVol) || infVol < 0 || infVol > 1) {
    bad('Inflation volatility has to be between 0% and 100% — it is the standard deviation of each year\'s CPI draw.');
  }
  const infFloor = vals.infFloor;
  if (typeof infFloor !== 'number' || !Number.isFinite(infFloor) || infFloor > 0 || infFloor <= -1) {
    bad('The inflation floor is the worst annual deflation the model may draw, so it has to sit between 0% and -100%.');
  }
  return { paths, seed, infVol, infFloor };
}

function simBasis(sim) {
  return [
    ['inflation sd', P(sim.infVol, 1)],
    ['inflation floor', P(sim.infFloor, 0)],
    ['paths', num(sim.paths)],
    ['seed', String(sim.seed)],
  ];
}

function simLedger(sim) {
  return [
    { label: 'Inflation volatility (sd of annual CPI draws)', value: P(sim.infVol, 2), tier: 'assumption' },
    { label: 'Inflation floor (worst deflation the model may draw)', value: P(sim.infFloor, 0), tier: 'assumption' },
    { label: 'Paths and seed', value: `${num(sim.paths)} paths, seed ${sim.seed}`, tier: 'assumption' },
  ];
}

function simulationNotes(run, sim, set, what) {
  const honest = value('assumption.monteCarloPaths', set);
  const notes = [
    {
      tone: 'info',
      text: `${what} exact statements about the ASSUMED distribution and nothing more: independent lognormal returns with the mean and volatility shown, and one normal inflation draw a year. They are not a forecast of markets, and a different volatility would give different numbers with the same precise-looking digits.`,
    },
    // The lib's drawdown caveat names one of its own functions; a reader needs
    // the idea, not the API.
    { tone: 'warn', text: run.modelCaveat.replace(/\s*—\s*see ruinWhileAlive\(\) for what that overstates\./, '. Weighting each failure by the chance you are alive to see it shows how much that overstates.') },
  ];
  if (run.diagnostics && run.diagnostics.clampedInflationDraws > 0) {
    notes.push({
      tone: 'warn',
      text: `${num(run.diagnostics.clampedInflationDraws)} inflation draws fell below the ${P(sim.infFloor, 0)} floor and were held at it. That floor is a limit the model puts on its own draws; its level is a judgement, not a measurement.`,
    });
  }
  notes.push({
    tone: 'info',
    text: `Seed ${sim.seed}, ${num(sim.paths)} paths: the same pair reproduces these figures exactly, and changing either changes them.` +
      (sim.paths < honest ? ` The registry's working figure is ${num(honest)} paths; this page starts lower so it can recompute as you type.` : ''),
  });
  return notes;
}

// ─── Probabilities, at the precision the sample supports ───────────────────

/**
 * A probability report from risk.js as a phrase. Never a bare "0%": a report
 * that rounds to zero (or to one) arrives as a rule-of-three bound instead.
 */
function probPhrase(rep) {
  if (!rep) return null;
  if (rep.rounded !== null && rep.rounded !== undefined) return P(rep.rounded, 0);
  if (rep.bound === null || rep.bound === undefined) return null;
  if (rep.value < 0.5) return `below ${P(rep.bound, 2)}`;
  // A count out of n carries the rule-of-three WIDTH in `bound`; a weighted
  // estimate carries the lower bound itself. Both read as "above".
  const lower = rep.standardError === null ? 1 - rep.bound : rep.bound;
  return `above ${P(lower, 2)}`;
}

/** "about 55% of", "fewer than 0.15% of" — for use in a sentence. */
function shareOf(rep) {
  if (rep.rounded !== null && rep.rounded !== undefined) return `about ${P(rep.rounded, 0)} of`;
  const phrase = probPhrase(rep) || '';
  if (phrase.startsWith('below ')) return `fewer than ${phrase.slice(6)} of`;
  if (phrase.startsWith('above ')) return `more than ${phrase.slice(6)} of`;
  return 'an unreportable share of';
}

function ppDelta(d) {
  if (Math.abs(d) < 0.0005) return '± 0 pts';
  return `${d > 0 ? '▲' : '▼'} ${Math.round(Math.abs(d) * 100)} pts`;
}

/**
 * The sensitivity strip for a probability headline. Each cell shows the
 * report's own phrase, and the arrows are percentage points between ROUNDED
 * figures — a relative change on an unrounded one would claim precision the
 * sample does not have.
 */
function probabilitySensitivity(globals, reportFor, axes) {
  const shown = [];
  let lastText = '—';
  const fn = (gl) => {
    const i = shown.length;
    shown.push(null);
    lastText = '—';
    const rep = reportFor(gl);
    if (!rep || !rep.reportable) return Number.NaN;
    lastText = probPhrase(rep) || '—';
    shown[i] = { rounded: rep.rounded === undefined ? null : rep.rounded };
    return rep.value;
  };
  const s = sensitivity(globals, fn, axes, () => lastText);
  if (!s) return null;
  const base = shown[0];
  s.cells.forEach((c, i) => {
    if (i === 0) return;
    const here = shown[i];
    c.delta = base && here && base.rounded !== null && here.rounded !== null ? ppDelta(here.rounded - base.rounded) : '';
  });
  s.caption = 'One step either way, at the same seed and path count. Arrows are percentage points between the rounded figures; a volatility you cannot know to better than a few points moves this more than any other input.';
  return s;
}

// ─── Shared plan readers and runners ───────────────────────────────────────

const PLAN_INPUTS = [
  { key: 'lump', label: 'Amount you start with', kind: 'money', dflt: 100000, step: 10000, min: 0 },
  { key: 'monthly', label: 'Monthly contribution', kind: 'money', dflt: 5000, step: 500, min: 0 },
  { key: 'years', label: 'Years of saving', kind: 'num', dflt: 20, step: 1, min: 1, max: 100, suffix: 'years' },
  { key: 'escalate', label: 'Each year the contribution', kind: 'enum', dflt: 'cpi', options: [['cpi', 'rises with inflation'], ['flat', 'stays the same rand amount']] },
  { key: 'timing', label: 'Paid at the', kind: 'enum', dflt: 'arrear', options: [['arrear', 'end of each month'], ['advance', 'start of each month']] },
];

const SIM_INPUTS = [
  { key: 'infVol', label: 'Inflation volatility (sd of annual CPI)', kind: 'pct', dflt: 0.02, step: 0.5, min: 0, max: 0.2 },
  { key: 'infFloor', label: 'Worst annual deflation the model may draw', kind: 'pct', dflt: value('assumption.inflationFloor'), dfltFrom: 'assumption.inflationFloor', step: 5, min: -0.9, max: 0 },
  { key: 'paths', label: 'Simulated futures (paths)', kind: 'num', dflt: PATHS_DEFAULT, step: 1000, min: 1000, max: PATHS_MAX },
  { key: 'seed', label: 'Random seed', kind: 'num', dflt: SEED_DEFAULT, dfltFrom: 'assumption.monteCarloSeed', step: 1, min: 0, max: SEED_MAX },
];

const RETIRE_INPUTS = [
  { key: 'pot', label: 'Pot at retirement, in today\'s money', kind: 'money', dflt: 5000000, step: 100000, min: 1 },
  { key: 'escalate', label: 'Each year the income', kind: 'enum', dflt: 'cpi', options: [['cpi', 'rises with inflation'], ['flat', 'stays the same rand amount']] },
];

function readPlan(vals) {
  return {
    lump: money(vals.lump, 'The amount you start with'),
    monthly: money(vals.monthly, 'The monthly contribution'),
    years: whole(vals.years, 'The term in years', 1, 100),
    timing: timingOf(vals.timing),
    escalate: escalationOf(vals.escalate),
  };
}

function planText(plan) {
  const parts = [];
  if (plan.lump > 0) parts.push(`${R(plan.lump)} now`);
  if (plan.monthly > 0) {
    parts.push(`${R(plan.monthly)} at the ${plan.timing === ADVANCE ? 'start' : 'end'} of every month` +
      (plan.escalate ? ', raised each year with inflation' : ', never increased'));
  }
  return parts.length ? parts.join(' and ') : 'nothing';
}

function planMethod(plan) {
  return `Monthly steps. Contributions ${plan.timing === ADVANCE ? 'in advance (start of month)' : 'in arrear (end of month)'}, ` +
    (plan.escalate
      ? 'raised once a year by inflation with the first year unescalated'
      : 'held at the same rand amount throughout') +
    ' — the contribution-escalation assumption is not used here. Fees are netted annually, (1 + return) × (1 − fee) − 1, then spread geometrically over the months.';
}

function simulateSaving(plan, sim, gl, retainYearly) {
  return runAccumulation({
    startingLumpSum: plan.lump,
    contributionPerPeriod: plan.monthly,
    escalateContributions: plan.escalate,
    years: plan.years,
    stepsPerYear: STEPS,
    timing: plan.timing,
    meanReturn: gl.ret,
    volatility: simpleSd(gl.vol),
    annualFeeRate: gl.fee,
    meanInflation: gl.inf,
    inflationVolatility: sim.infVol,
    inflationFloor: sim.infFloor,
    paths: sim.paths,
    seed: sim.seed,
    retainYearly,
  });
}

function readRetirement(vals, g) {
  const pot = money(vals.pot, 'The pot', { positive: true });
  const rage = g.rage;
  const page = g.page;
  if (!Number.isInteger(rage) || !Number.isInteger(page)) {
    bad('Retirement age and plan-until age need to be whole numbers of years.');
  }
  if (page <= rage) {
    bad(`The plan-until age (${page}) has to be later than the retirement age (${rage}), or there is no drawdown to simulate.`);
  }
  if (page - rage > 100) bad(`A drawdown of ${page - rage} years is beyond any horizon this model can speak to.`);
  return { pot, rage, page, years: page - rage, escalate: escalationOf(vals.escalate) };
}

function simulateDrawdown(ret, sim, gl) {
  return runDrawdown({
    startingPot: ret.pot,
    initialAnnualDrawPct: gl.draw,
    years: ret.years,
    stepsPerYear: STEPS,
    meanReturn: gl.ret2,
    volatility: simpleSd(gl.vol),
    annualFeeRate: gl.fee,
    meanInflation: gl.inf,
    inflationVolatility: sim.infVol,
    inflationFloor: sim.infFloor,
    drawEscalationRate: ret.escalate ? null : 0,
    paths: sim.paths,
    seed: sim.seed,
  });
}

function drawdownMethod(ret, g, sim) {
  return `Monthly steps. The income comes out at the start of each month, before that month's return, starting at ${P(g.draw)} of the pot a year ` +
    `(${R((ret.pot * g.draw) / STEPS)} a month) and ${ret.escalate ? 'raised once a year by that path\'s own realised inflation' : 'never increased'}. ` +
    'A pot that reaches zero stays at zero. Fees are netted annually, then spread geometrically over the months. Returns are lognormal, with ' +
    `volatility as the sd of simple annual returns converted to the log scale; inflation is one normal draw a year, floored at ${P(sim.infFloor, 0)}. ` +
    'Money left is deflated by each path\'s own price index.';
}

function survivalChart(dd, ret) {
  const xs = [ret.rage];
  const solvent = [1];
  for (const row of dd.survivalCurve) {
    xs.push(ret.rage + row.year);
    solvent.push(row.shareSolvent);
  }
  return { xs, solvent };
}

// ─── The calculators ───────────────────────────────────────────────────────

export const CALCULATORS = [
  // ── 1. Monte Carlo: a savings plan ──────────────────────────────────────
  {
    id: 'monte-carlo-saving',
    group: GROUP,
    title: 'What range of outcomes could my savings plan have?',
    question: 'If returns are random rather than steady, what do the bad, middling and good outcomes of my savings plan look like in today\'s money?',
    synonyms: ['monte carlo', 'savings simulation', 'percentiles', 'range of outcomes', 'best case worst case', 'investment risk', 'stochastic projection', 'fan chart', 'volatility'],
    uses: ['ret', 'fee', 'inf', 'vol'],
    inputs: copyInputs([...PLAN_INPUTS, ...SIM_INPUTS]),
    compute: guarded('This savings simulation needs something more', (vals, g, ctx) => {
      const plan = readPlan(vals);
      const sim = readSim(vals);
      const nomView = ctx.view === 'nom';

      const r = simulateSaving(plan, sim, g, true);
      const real = r.percentiles;
      const nominal = {};
      for (const [k, f] of PCTS) nominal[k] = percentileFromSorted(r.terminalNominalSorted, f);

      const after = `after ${yearsText(plan.years)}`;
      const headOf = (run) => (nomView ? percentileFromSorted(run.terminalNominalSorted, 0.5) : run.percentiles.p50);
      const head = headOf(r);

      // Every simulated amount at the precision its own sampling error supports.
      const se = r.percentileStandardError;
      const nomSe = quantileStandardError(r.terminalNominalSorted, 0.5);
      const realStep = stepFor(se.p50);
      const nomStep = stepFor(nomSe);
      const headStep = nomView ? nomStep : realStep;
      const pc = (k) => Rsim(real[k], stepFor(se[k]));

      const realLine = `${Rsim(real.p50, realStep)} in today's money (the median of the real outcomes)`;
      const nomLine = `${Rsim(nominal.p50, nomStep)} nominal ${after} (the median of the nominal outcomes)`;

      const xs = [0];
      const p5 = [plan.lump];
      const p25 = [plan.lump];
      const p50 = [plan.lump];
      const p75 = [plan.lump];
      const p95 = [plan.lump];
      for (const f of r.fanChart) {
        xs.push(f.year);
        p5.push(f.p5);
        p25.push(f.p25);
        p50.push(f.p50);
        p75.push(f.p75);
        p95.push(f.p95);
      }

      const sens = sensitivity(g, (gl) => (gl === g ? head : headOf(simulateSaving(plan, sim, gl, false))), [
        { key: 'ret', label: 'Return', step: 0.01 },
        { key: 'vol', label: 'Volatility', step: 0.02, decimals: 0 },
      ], (v) => Rsim(v, headStep));
      if (sens) {
        sens.caption = 'The median, one step either way on return and volatility, at the same seed and path count, rounded as the headline is. Volatility is the least knowable input here, and it sets the width of everything above.';
      }

      const notes = simulationNotes(r, sim, ctx.set, 'These percentiles are');
      if (r.meanIsAboveMedian) {
        notes.push({
          tone: 'info',
          text: `The average simulated outcome, ${Rsim(r.mean, stepFor(r.meanStandardError))} in today's money, sits above the median: a few very good futures pull the average up, so most futures come in below it. Do not read the average as the expected result.`,
        });
      }
      const exactness = precisionNote(headStep, nomView ? nomSe : se.p50, sim.paths, 'The percentile table keeps every rand, with its sampling error beside it.');
      if (exactness) notes.push(exactness);

      const cols = nomView
        ? ['Percentile', 'Nominal', 'Today\'s money', '± sampling error (today\'s money)']
        : ['Percentile', 'Today\'s money', 'Nominal', '± sampling error (today\'s money)'];
      const rows = PCTS.map(([k, , label]) => (nomView
        ? [label, R(nominal[k]), R(real[k]), R(r.percentileStandardError[k])]
        : [label, R(real[k]), R(nominal[k]), R(r.percentileStandardError[k])]));

      return {
        label: `Median outcome ${after}`,
        headline: Rsim(head, headStep),
        unit: nomView ? `nominal, ${after} — the median of the simulated nominal outcomes` : 'in today\'s money',
        secondary: nomView ? realLine : nomLine,
        sentence:
          `Over ${yearsText(plan.years)} you invest ${planText(plan)}, at an average return of ${P(g.ret)} before fees of ${P(g.fee)}, ` +
          `with ${P(g.vol, 0)} volatility and ${P(g.inf)} average inflation. Across ${num(sim.paths)} simulated futures, half end above ` +
          `${pc('p50')} in today's money; the middle half land between ${pc('p25')} and ${pc('p75')}, and one in twenty below ${pc('p5')}.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'Simulated balance in today\'s money, by year',
          desc: 'The line is the median simulated balance in today\'s money at the end of each year. The inner band holds the middle half of simulated futures and the outer band ninety percent of them; it widens with time because returns compound.',
          x: { values: xs, label: 'Year', format: 'year' },
          series: [{ key: 'p50', label: 'Median', values: p50, className: 'serie--real' }],
          bands: [
            { lower: p5, upper: p95, className: 'band' },
            { lower: p25, upper: p75, className: 'band' },
          ],
          yFormat: 'R',
        }],
        table: { caption: 'Percentiles of the simulated outcomes', columns: cols, rows },
        sensitivity: sens,
        basis: basisOf(g, ['ret', 'fee', 'inf', 'vol'], [
          ['contributions', plan.timing === ADVANCE ? 'monthly in advance' : 'monthly in arrear'],
          ...simBasis(sim),
        ]),
        assumptions: simLedger(sim),
        method: `${planMethod(plan)} Returns are lognormal; volatility is the sd of simple annual returns, converted to the log scale rather than substituted. ` +
          `Inflation is one normal draw a year, floored at ${P(sim.infFloor, 0)}, and each path is deflated by its own price index${plan.escalate ? ' (and escalates its contributions by that same inflation)' : ''}.`,
      };
    }),
  },

  // ── 2. Monte Carlo: will the pot run out? ───────────────────────────────
  {
    id: 'monte-carlo-drawdown',
    group: GROUP,
    title: 'How likely is my retirement pot to run out?',
    question: 'If I draw an income from my pot and returns are random, what is the chance the money runs out before the end of my plan?',
    synonyms: ['ruin probability', 'run out of money', 'drawdown risk', 'monte carlo retirement', 'safe withdrawal rate', 'sustainable income', 'how long will my money last', 'probability of ruin'],
    uses: ['ret2', 'fee', 'inf', 'vol', 'draw', 'rage', 'page'],
    inputs: copyInputs([...RETIRE_INPUTS, ...SIM_INPUTS]),
    compute: guarded('This drawdown simulation needs something more', (vals, g, ctx) => {
      const ret = readRetirement(vals, g);
      const sim = readSim(vals);
      const nomView = ctx.view === 'nom';

      const dd = simulateDrawdown(ret, sim, g);
      const rep = dd.probabilityOfRuin;
      const deterministic = sameEveryPath(dd, g, ret);
      if (!deterministic && !rep.reportable) bad(cap(rep.note));

      const firstMonth = (ret.pot * g.draw) / STEPS;
      let headline;
      let unit;
      let verdict;
      if (deterministic) {
        const t = dd.ruinTimes.length ? dd.ruinTimes[0] : null;
        headline = t === null ? 'Never runs out' : `Runs out after ${yearsText(t)}`;
        unit = t === null
          ? `over ${yearsText(ret.years)} — with no investment volatility no simulated future runs out, so this is certain inside the model, not a probability`
          : `at about age ${Math.floor(ret.rage + t)} — with no investment volatility every simulated future runs out then, so this is a date, not a probability`;
        verdict = { tone: t === null ? 'ok' : 'danger', text: t === null ? `With steady returns the money lasts to ${ret.page}.` : `With steady returns the money runs out before ${ret.page}.` };
      } else {
        headline = probPhrase(rep);
        unit = `chance of running out before age ${ret.page}, in this model`;
        verdict = {
          tone: rep.value < 0.1 ? 'ok' : rep.value < 0.3 ? 'warn' : 'danger',
          text: `${cap(shareOf(rep))} the simulated futures run out before age ${ret.page}.`,
        };
      }

      const leftReal = dd.percentiles.p50;
      const leftSe = dd.percentileStandardError.p50;
      const cpiN = Math.pow(1 + g.inf, ret.years);
      const leftRealText = `${Rsim(leftReal, stepFor(leftSe))} in today's money`;
      const leftNomText = `about ${Rsim(leftReal * cpiN, stepFor(leftSe * cpiN))} nominal if CPI averages ${P(g.inf)}`;

      const notes = [];
      notes.push({ tone: deterministic ? 'warn' : 'info', text: deterministic ? deterministicNote(rep) : cap(rep.note) });
      notes.push({
        tone: 'warn',
        text: `This counts a future as a failure even when it runs out after you have died: it assumes you live to ${ret.page}. The "run out while alive" calculator weights each failure by the chance you are alive to see it, and the gap is usually large.`,
      });
      notes.push({
        tone: 'info',
        text: `This is a set rand income, ${ret.escalate ? 'raised each year with inflation' : 'never increased'}, not a living annuity that resets its draw each year as a percentage of what is left. Under that regime the pot cannot reach zero; the income shrinks instead, which is a different failure this does not measure.`,
      });
      if (!deterministic && dd.medianYearOfRuin !== null) {
        notes.push({
          tone: 'info',
          text: `Among the futures that run out, half have run out within ${yearsText(dd.medianYearOfRuin)} — by about age ${Math.floor(ret.rage + dd.medianYearOfRuin)}.`,
        });
      }
      const bandLo = value('livingAnnuity.minPct', ctx.set);
      const bandHi = value('livingAnnuity.maxPct', ctx.set);
      if (g.draw < bandLo || g.draw > bandHi) {
        notes.push({
          tone: 'warn',
          text: `A ${P(g.draw)} draw is outside the regulated living-annuity band of ${P(bandLo, 1)} to ${P(bandHi, 1)} a year. This model runs it anyway because it models a fixed income, but a living annuity could not pay it.`,
        });
      }
      for (const n of simulationNotes(dd, sim, ctx.set, 'This probability and these percentiles are')) notes.push(n);
      const exactness = leftReal > 0 ? precisionNote(stepFor(leftSe), leftSe, sim.paths, 'The percentile table keeps every rand.') : null;
      if (exactness) notes.push(exactness);

      const chart = survivalChart(dd, ret);
      const sens = deterministic
        ? depletionSensitivity(g, (gl) => firstRuin(gl === g ? dd : simulateDrawdown(ret, sim, gl)), ret)
        : probabilitySensitivity(g,
        (gl) => (gl === g ? rep : simulateDrawdown(ret, sim, gl).probabilityOfRuin),
        [
          { key: 'ret2', label: 'Return', step: 0.01 },
          { key: 'vol', label: 'Volatility', step: 0.02, decimals: 0 },
        ]);

      return {
        label: `Chance the money runs out before age ${ret.page}`,
        headline,
        unit,
        secondary: (leftReal > 0
          ? `Median pot left at ${ret.page}: ${nomView ? `${leftNomText} (${leftRealText})` : `${leftRealText} (${leftNomText})`}.`
          : `Median pot left at ${ret.page}: nothing — more than half the simulated futures have run out by then.`) +
          ` First month's income ${R(firstMonth)} in today's money.`,
        verdict,
        sentence:
          `You retire at ${ret.rage} with ${R(ret.pot)} and draw ${P(g.draw)} of it in the first year — ${R(firstMonth)} a month at the start of each month, ` +
          `${ret.escalate ? 'rising with inflation' : 'never increased'} — until ${ret.page}, at an average return of ${P(g.ret2)} before fees of ${P(g.fee)}, ` +
          `with ${P(g.vol, 0)} volatility and ${P(g.inf)} average inflation, across ${num(sim.paths)} simulated futures.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'Share of simulated futures with money left, by age',
          desc: `Every simulated future starts with money at ${ret.rage}; the line falls as futures run out, and where it ends at ${ret.page} is one minus the headline chance.`,
          x: { values: chart.xs, label: 'Age', format: 'age' },
          series: [{ key: 'solvent', label: 'Money left', values: chart.solvent, className: 'serie--real' }],
          zeroLine: true,
          yFormat: 'pct',
        }],
        table: {
          caption: `Pot left at ${ret.page}, by percentile (today's money)`,
          columns: ['Percentile', 'Today\'s money', '± sampling error'],
          rows: PCTS.map(([k, , label]) => [label, R(dd.percentiles[k]), R(dd.percentileStandardError[k])]),
        },
        sensitivity: sens,
        basis: basisOf(g, ['ret2', 'fee', 'inf', 'vol', 'draw'], [
          ['income', `monthly in advance, ${ret.escalate ? 'rising with path inflation' : 'flat'}`],
          ['horizon', `${ret.rage} to ${ret.page}`],
          ...simBasis(sim),
        ]),
        assumptions: simLedger(sim),
        method: drawdownMethod(ret, g, sim),
      };
    }),
  },

  // ── 3. Ruin while alive: the number that answers the question ───────────
  {
    id: 'ruin-while-alive',
    group: GROUP,
    title: 'Will my money run out while I am still alive?',
    question: 'Counting only the futures where I am alive to see it, what is the chance my retirement pot runs dry — and how does that compare with the usual figure?',
    synonyms: ['longevity risk', 'outlive my savings', 'ruin while alive', 'mortality weighted ruin', 'life expectancy and drawdown', 'run out of money before I die', 'probability of ruin'],
    uses: ['ret2', 'fee', 'inf', 'vol', 'draw', 'rage', 'page'],
    inputs: copyInputs([...RETIRE_INPUTS, ...SIM_INPUTS]),
    compute: guarded('This mortality-weighted simulation needs something more', (vals, g, ctx) => {
      const ret = readRetirement(vals, g);
      const sim = readSim(vals);
      const nomView = ctx.view === 'nom';

      // The shipped illustrative basis, asked for by name as life.js requires.
      const basis = illustrativeBasis();
      const S = (t) => survivalProbability(basis, ret.rage, t).value;

      const dd = simulateDrawdown(ret, sim, g);
      const w = ruinWhileAlive(dd, S);
      const alive = w.probabilityRuinWhileAlive;
      if (!alive.reportable) bad(cap(alive.note));

      const uncond = dd.probabilityOfRuin;
      const deterministic = sameEveryPath(dd, g, ret);
      const uncondPhrase = deterministic
        ? (dd.ruinTimes.length ? `certain — every simulated future runs out after ${yearsText(dd.ruinTimes[0])}` : 'nil — no simulated future runs out')
        : probPhrase(uncond);
      const factor = w.overstatementFactor;
      const factorText = !deterministic && Number.isFinite(factor) && factor > 1.05
        ? ` — the usual horizon figure overstates the risk to you about ${dec(factor, 1)} times`
        : '';

      const verdict = deterministic
        ? { tone: dd.ruinTimes.length ? 'warn' : 'ok', text: `With no volatility every future is the same: running out before ${ret.page} is ${uncondPhrase}, and the chance you are alive to see it is the headline.` }
        : {
            tone: alive.value < 0.05 ? 'ok' : alive.value < 0.15 ? 'warn' : 'danger',
            text: `${cap(shareOf(uncond))} the simulated futures run out before ${ret.page}; in ${shareOf(alive)} all of them it happens while you are still alive. The difference is money that runs out after death on this basis.`,
          };

      const leftReal = dd.percentiles.p50;
      const leftSe = dd.percentileStandardError.p50;
      const cpiN = Math.pow(1 + g.inf, ret.years);
      const leftRealText = Rsim(leftReal, stepFor(leftSe));
      const leftNomText = Rsim(leftReal * cpiN, stepFor(leftSe * cpiN));
      const leftText = nomView
        ? `about ${leftNomText} nominal if CPI averages ${P(g.inf)} (${leftRealText} in today's money)`
        : `${leftRealText} in today's money (about ${leftNomText} nominal if CPI averages ${P(g.inf)})`;
      const broke = w.expectedYearsAliveAndBroke;

      const notes = [
        { tone: 'info', text: cap(alive.note) },
        { tone: 'warn', text: w.caveat },
        {
          tone: 'warn',
          text: `Mortality: ${basis.label}. Every figure here inherits it, and a single table understates longevity risk — if you expect to outlive the average, this number is too low.`,
        },
        { tone: 'info', text: w.assumptions.note },
        {
          tone: 'info',
          text: `Averaged over every simulated future, you spend ${broke < 1 / 24 ? 'less than a month' : `about ${yearsText(Math.round(broke * 12) / 12)}`} alive with an empty pot. On this basis the chance of being alive at ${ret.page} is ${exactPct(w.probabilityAliveAtHorizon)}.`,
        },
        {
          tone: 'info',
          text: leftReal > 0
            ? `Median pot left at ${ret.page}: ${leftText}.`
            : `Median pot left at ${ret.page}: nothing — more than half the simulated futures have run out by then.`,
        },
      ];
      for (const n of simulationNotes(dd, sim, ctx.set, 'Both probabilities are')) notes.push(n);
      const exactness = leftReal > 0 ? precisionNote(stepFor(leftSe), leftSe, sim.paths) : null;
      if (exactness) notes.push(exactness);

      const chart = survivalChart(dd, ret);
      const aliveCurve = chart.xs.map((age) => S(age - ret.rage));
      const segments = [
        { label: 'Runs out while you are alive', value: alive.value, tone: 'warn' },
        { label: 'Runs out after death', value: Math.max(0, uncond.value - alive.value), tone: 'muted' },
        { label: 'Never runs out', value: Math.max(0, 1 - uncond.value), tone: 'ok' },
      ].filter((s) => s.value > 0);

      const sens = probabilitySensitivity(g,
        (gl) => (gl === g ? alive : ruinWhileAlive(simulateDrawdown(ret, sim, gl), S).probabilityRuinWhileAlive),
        [
          { key: 'ret2', label: 'Return', step: 0.01 },
          { key: 'vol', label: 'Volatility', step: 0.02, decimals: 0 },
        ]);

      return {
        label: 'Chance the money runs out while you are still alive',
        headline: probPhrase(alive),
        unit: `between ${ret.rage} and ${ret.page}, in this model, on an illustrative mortality basis`,
        secondary: `If you are simply assumed to live to ${ret.page}, the chance of running out is ${uncondPhrase}${factorText}.`,
        verdict,
        sentence:
          `You retire at ${ret.rage} with ${R(ret.pot)} and draw ${P(g.draw)} of it in the first year, monthly in advance and ` +
          `${ret.escalate ? 'rising with inflation' : 'never increased'}, at an average return of ${P(g.ret2)} before fees of ${P(g.fee)}, ` +
          `with ${P(g.vol, 0)} volatility and ${P(g.inf)} average inflation. Each of ${num(sim.paths)} simulated futures that runs out before ${ret.page} ` +
          'counts only as much as the chance you are alive when it happens.',
        notes,
        charts: [
          { type: 'split', caption: 'Every simulated future, split three ways', segments },
          {
            type: 'line',
            caption: 'Still alive, and still with money, by age',
            desc: `One line is the chance you are alive at each age on the illustrative basis; the other is the share of simulated futures with money left. Ruin only hurts you where the money line has fallen while the alive line is still high.`,
            x: { values: chart.xs, label: 'Age', format: 'age' },
            series: [
              { key: 'alive', label: 'You are alive', values: aliveCurve, className: 'serie--baseline' },
              { key: 'solvent', label: 'Money left', values: chart.solvent, className: 'serie--real' },
            ],
            zeroLine: true,
            yFormat: 'pct',
          },
        ],
        sensitivity: sens,
        basis: basisOf(g, ['ret2', 'fee', 'inf', 'vol', 'draw'], [
          ['income', `monthly in advance, ${ret.escalate ? 'rising with path inflation' : 'flat'}`],
          ['horizon', `${ret.rage} to ${ret.page}`],
          ['mortality', 'illustrative Makeham'],
          ...simBasis(sim),
        ]),
        assumptions: [{ label: 'Mortality basis', value: basis.label, tier: 'assumption' }, ...simLedger(sim)],
        method: `${drawdownMethod(ret, g, sim)} Each future that runs out at time T is weighted by the chance of being alive at T, from age ${ret.rage}, on the mortality basis; mortality is assumed independent of returns.`,
      };
    }),
  },

  // ── 4. Deterministic scenario band ──────────────────────────────────────
  {
    id: 'scenario-band',
    group: GROUP,
    title: 'See your savings under pessimistic and optimistic assumptions',
    question: 'What does my savings plan come to if returns and inflation turn out worse, or better, than I assumed — and how unusual would those cases be?',
    synonyms: ['best case worst case', 'scenarios', 'pessimistic optimistic', 'central case', 'stress test', 'what if returns are lower', 'range of outcomes', 'sensitivity'],
    uses: ['ret', 'fee', 'inf', 'vol'],
    inputs: copyInputs([
      ...PLAN_INPUTS,
      { key: 'pessRet', label: 'Pessimistic: change to the return', kind: 'pct', dflt: -0.03, step: 0.5, min: -0.5, max: 0.5 },
      { key: 'pessInf', label: 'Pessimistic: change to inflation', kind: 'pct', dflt: 0.02, step: 0.5, min: -0.5, max: 0.5 },
      { key: 'optRet', label: 'Optimistic: change to the return', kind: 'pct', dflt: 0.02, step: 0.5, min: -0.5, max: 0.5 },
      { key: 'optInf', label: 'Optimistic: change to inflation', kind: 'pct', dflt: -0.01, step: 0.5, min: -0.5, max: 0.5 },
      ...SIM_INPUTS,
    ]),
    compute: guarded('This scenario band needs something more', (vals, g, ctx) => {
      const plan = readPlan(vals);
      const sim = readSim(vals);
      const nomView = ctx.view === 'nom';
      const pessimistic = {
        returnDelta: finitePct(vals.pessRet, 'The pessimistic change to the return'),
        inflationDelta: finitePct(vals.pessInf, 'The pessimistic change to inflation'),
      };
      const optimistic = {
        returnDelta: finitePct(vals.optRet, 'The optimistic change to the return'),
        inflationDelta: finitePct(vals.optInf, 'The optimistic change to inflation'),
      };

      // The SAME plan as the simulation: escalation stated (null = at the
      // case's inflation, 0 = flat) and stepped annually, as the Monte Carlo does.
      const detAt = (returnRate, inflationRate, years) => deterministicRealAccumulation({
        startingLumpSum: plan.lump,
        contributionPerPeriod: plan.monthly,
        years,
        stepsPerYear: STEPS,
        timing: plan.timing,
        returnRate,
        inflationRate,
        escalationRate: plan.escalate ? null : 0,
        escalationFrequency: 'annual',
      });
      const bandAt = (gl) => scenarioBand({
        central: { returnRate: netOfFee(gl.ret, gl.fee), inflationRate: gl.inf },
        pessimistic,
        optimistic,
        project: ({ returnRate, inflationRate }) => detAt(returnRate, inflationRate, plan.years).realTerminal,
      });

      const band = bandAt(g);
      const [pc, cc, oc] = band.cases;
      const nomOf = (c) => detAt(c.returnRate, c.inflationRate, plan.years).nominalTerminal;

      // Turn the adjectives into measured percentiles of a simulation of the
      // same plan at the central assumptions.
      const mc = simulateSaving(plan, sim, g, false);
      const loc = locateBandInDistribution(band, mc.terminalRealSorted);
      const pctOf = (name) => loc.cases.find((c) => c.name === name).empiricalPercentile;
      // Reads after "sits": "sits at the 10th percentile", "sits below the 1st".
      const where = (p) => (p < 0.5 ? 'below the 1st percentile' : p >= 99.5 ? 'above the 99th percentile' : `at the ${ordinal(p)} percentile`);
      const pp = pctOf('pessimistic');
      const po = pctOf('optimistic');
      const pm = pctOf('constant-return');

      const realRange = `${R(pc.endpointReal)} – ${R(oc.endpointReal)}`;
      const nomRange = `${R(nomOf(pc))} – ${R(nomOf(oc))}`;
      const after = `after ${yearsText(plan.years)}`;

      const xs = [];
      const lo = [];
      const hi = [];
      const mid = [];
      for (let y = 0; y <= plan.years; y++) {
        xs.push(y);
        if (y === 0) {
          lo.push(plan.lump);
          hi.push(plan.lump);
          mid.push(plan.lump);
          continue;
        }
        const a = detAt(pc.returnRate, pc.inflationRate, y).realTerminal;
        const b = detAt(oc.returnRate, oc.inflationRate, y).realTerminal;
        lo.push(Math.min(a, b));
        hi.push(Math.max(a, b));
        mid.push(detAt(cc.returnRate, cc.inflationRate, y).realTerminal);
      }

      const midOf = (b) => (nomView ? nomOf(b.cases[1]) : b.cases[1].endpointReal);
      const headMid = midOf(band);
      const sens = sensitivity(g, (gl) => (gl === g ? headMid : midOf(bandAt(gl))), [
        { key: 'ret', label: 'Return', step: 0.01 },
        { key: 'inf', label: 'Inflation', step: 0.01 },
      ]);
      if (sens) {
        sens.caption = 'The constant-return case, one point either way on the central return and inflation. The pessimistic and optimistic cases move with it.';
      }

      const notes = [
        {
          tone: 'warn',
          text: 'These three cases carry no probability. They are the arithmetic consequences of three sets of assumptions, not a 90% range — which is how three lines are usually read.',
        },
        {
          tone: 'info',
          text: `Measured against ${num(sim.paths)} simulated futures on your central assumptions and ${P(g.vol, 0)} volatility, the pessimistic case sits ${where(pp)} and the optimistic case ${where(po)}, so the band spans about ${Math.round(Math.abs(po - pp))}% of modelled futures. ${loc.note}`,
        },
        {
          tone: 'info',
          text: `The middle case is the constant-return case, not the expected one: it sits ${where(pm)} of simulated futures, because compounding one fixed return lands near the average outcome and most futures come in below the average.`,
        },
        {
          tone: 'info',
          text: 'The band is lopsided even when the changes are symmetric, because compounding is not linear — so it is not an error bar around the middle line.',
        },
      ];
      if (band.collapsed) notes.push({ tone: 'warn', text: 'All four changes are zero, so the band is a single line. Widen a change to see a range.' });
      if (pc.endpointReal > oc.endpointReal) {
        notes.push({ tone: 'warn', text: 'Your pessimistic case ends above your optimistic one, so the range above reads from high to low. Swap the changes if that is not what you meant.' });
      }
      for (const n of simulationNotes(mc, sim, ctx.set, 'The percentiles quoted are')) notes.push(n);

      const caseLabel = { pessimistic: 'Pessimistic', 'constant-return': 'Constant-return (not "expected")', optimistic: 'Optimistic' };

      return {
        label: `Pessimistic to optimistic, ${after}`,
        headline: nomView ? nomRange : realRange,
        unit: nomView
          ? `nominal, ${after} — three deterministic cases, not a confidence interval`
          : 'in today\'s money — three deterministic cases, not a confidence interval',
        secondary: nomView
          ? `In today's money: ${realRange}. Constant-return case ${R(cc.endpointReal)} in today's money, ${where(pm)} of simulated futures.`
          : `Constant-return case ${R(cc.endpointReal)} in today's money — not the expected case: it sits ${where(pm)} of simulated futures. Nominal: ${nomRange}.`,
        sentence:
          `Over ${yearsText(plan.years)} you invest ${planText(plan)}. On your central assumptions — a return of ${P(g.ret)} less fees of ${P(g.fee)}, ` +
          `and ${P(g.inf)} inflation — that comes to ${R(cc.endpointReal)} in today's money. The pessimistic case moves the return ${pts(pessimistic.returnDelta)} ` +
          `and inflation ${pts(pessimistic.inflationDelta)}; the optimistic case moves them ${pts(optimistic.returnDelta)} and ${pts(optimistic.inflationDelta)}.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'The three cases in today\'s money, by year',
          desc: 'The shaded area runs from the pessimistic to the optimistic case in today\'s money, and the line is the constant-return case. It is lopsided because compounding is not linear, and it carries no probability.',
          x: { values: xs, label: 'Year', format: 'year' },
          series: [{ key: 'constant', label: 'Constant-return case', values: mid, className: 'serie--real' }],
          bands: [{ lower: lo, upper: hi, className: 'band' }],
          yFormat: 'R',
        }],
        table: {
          caption: 'The three cases',
          columns: ['Case', 'Return after fees', 'Inflation', 'Today\'s money', 'Nominal', 'Where it sits among simulated futures'],
          rows: band.cases.map((c) => [
            caseLabel[c.name] || c.name,
            P(c.returnRate),
            P(c.inflationRate),
            R(c.endpointReal),
            R(nomOf(c)),
            where(pctOf(c.name)),
          ]),
        },
        sensitivity: sens,
        basis: basisOf(g, ['ret', 'fee', 'inf', 'vol'], [
          ['pessimistic', `${pts(pessimistic.returnDelta)} return, ${pts(pessimistic.inflationDelta)} CPI`],
          ['optimistic', `${pts(optimistic.returnDelta)} return, ${pts(optimistic.inflationDelta)} CPI`],
          ...simBasis(sim),
        ]),
        assumptions: simLedger(sim),
        method: `${planMethod(plan)} Each case compounds one fixed return — the return after fees plus the case's change — converted to a monthly rate geometrically, ` +
          'and deflates at the case\'s own inflation. The "where it sits" column locates each endpoint in a simulation of the same plan, with the same escalation stepped once a year, at your central assumptions.',
      };
    }),
  },

  // ── 5. Sequence of returns ──────────────────────────────────────────────
  {
    id: 'sequence-risk',
    group: GROUP,
    title: 'Why does the order of returns matter when I draw an income?',
    question: 'If I take an income from my pot, how much does it matter whether the bad years come first or last — with exactly the same returns and the same average?',
    synonyms: ['sequence of returns', 'sequence risk', 'order of returns', 'bad years first', 'retirement timing risk', 'market crash at retirement', 'same average different outcome'],
    uses: ['inf', 'iesc'],
    inputs: [
      { key: 'pot', label: 'Pot at the start', kind: 'money', dflt: 5000000, step: 100000, min: 1 },
      { key: 'withdrawal', label: 'Withdrawal in year 1 (negative for a contribution)', kind: 'money', dflt: 350000, step: 10000 },
      { key: 'returns', label: 'Yearly returns in %, after fees, in the order they happen', kind: 'text', dflt: '22, 15, 8, -3, -12, 19, 11, 4, -7, 14' },
    ],
    compute: guarded('This sequence needs something more', (vals, g, ctx) => {
      const pot = money(vals.pot, 'The starting pot', { positive: true });
      const withdrawal = money(vals.withdrawal, 'The first year\'s withdrawal', { allowNegative: true });
      const returns = parseReturns(vals.returns);
      const nomView = ctx.view === 'nom';
      const inf = g.inf;
      if (typeof inf !== 'number' || !Number.isFinite(inf) || inf <= -1) bad('Inflation has to be above −100% to turn rands into today\'s money.');
      const n = returns.length;

      const compare = (gl) => compareOrderings({
        startingPot: pot,
        annualReturns: returns,
        initialAnnualFlow: withdrawal,
        flowEscalation: gl.iesc,
      });
      const c = compare(g);
      const [worst, asGiven, reversed, best] = c.results;
      const defl = (gl, years) => Math.pow(1 + gl.inf, years);
      const realOf = (x) => x / defl(g, n);

      const headOf = (cmp, gl) => (nomView ? cmp.results[0].terminalBalance : cmp.results[0].terminalBalance / defl(gl, n));
      const head = headOf(c, g);
      const sens = sensitivity(g, (gl) => (gl === g ? head : headOf(compare(gl), gl)), [
        { key: 'iesc', label: 'Income escalation', step: 0.01 },
        { key: 'inf', label: 'Inflation', step: 0.01 },
      ]);
      if (sens) {
        sens.caption = 'What the worst order leaves, one point either way on income escalation and inflation. The order effect itself does not depend on either.';
      }

      const basisWord = nomView ? 'nominal' : 'in today\'s money';
      const fig = (x) => R(nomView ? x : realOf(x));
      const other = (x) => (nomView ? `${R(realOf(x))} in today's money` : `${R(x)} nominal`);
      const after = `after ${yearsText(n)}`;

      let headline;
      let unit;
      if (worst.ruinYear !== null) {
        headline = `Runs out in year ${worst.ruinYear}`;
        unit = best.ruinYear !== null
          ? `with the worst years first — and in year ${best.ruinYear} even with the best years first`
          : `with the worst years first; the same returns best-first leave ${fig(best.terminalBalance)} ${basisWord}`;
      } else {
        headline = fig(worst.terminalBalance);
        unit = nomView ? `nominal, ${after}, with the worst years first` : `in today's money, ${after}, with the worst years first`;
      }

      const multiple = worst.terminalBalance > 0 ? best.terminalBalance / worst.terminalBalance : null;
      const secondary = `Best years first: ${fig(best.terminalBalance)} ${basisWord}` +
        (multiple !== null && Number.isFinite(multiple) ? ` — ${dec(multiple, 1)}× as much` : '') +
        `, from the same ${n} returns with the same ${P(c.arithmeticMean, 1)} average. ` +
        `Worst first ${other(worst.terminalBalance)}; best first ${other(best.terminalBalance)}.`;

      const control = c.terminalNoFlowCentsByOrdering;
      const agree = control.every((x) => x === control[0]);
      const notes = [
        agree
          ? { tone: 'info', text: `The control: with no withdrawals every one of the four orders ends at ${R(control[0] / 100)} nominal, identical to the cent — multiplication does not care about order. The withdrawal is what makes order matter.` }
          : { tone: 'danger', text: 'The four orders disagree even with no withdrawals, which is arithmetically impossible. Treat this result as a fault, not an answer.' },
        { tone: 'info', text: `Average return ${P(c.arithmeticMean, 2)} a year, compound ${P(c.geometricMean, 2)} — the same in every order.` },
        { tone: 'info', text: `In the order you typed the pot ends at ${fig(asGiven.terminalBalance)} ${basisWord}; reversed, ${fig(reversed.terminalBalance)}.` },
        { tone: 'info', text: 'This is arithmetic, not a simulation: no randomness and no seed. It shows how much order can matter, not how likely any order is.' },
      ];

      const xs = [0];
      const worstLine = [nomView ? pot : pot];
      const bestLine = [pot];
      const rows = [];
      for (let t = 0; t < n; t++) {
        const year = t + 1;
        const d = nomView ? 1 : defl(g, year);
        const wClose = worst.table[t].closingCents / 100;
        const bClose = best.table[t].closingCents / 100;
        xs.push(year);
        worstLine.push(wClose / d);
        bestLine.push(bClose / d);
        rows.push([String(year), pctTyped(worst.table[t].returnRate), R(wClose / d), pctTyped(best.table[t].returnRate), R(bClose / d)]);
      }

      return {
        // The ORDERING, not the outcome: for a saver the worst years first is
        // the better result, and "the worst order" would say the opposite.
        label: 'Same returns, same average — with the worst years first',
        headline,
        unit,
        secondary,
        verdict: { tone: withdrawal > 0 ? 'warn' : 'ok', text: worst.lesson },
        sentence:
          `You start with ${R(pot)} and ${withdrawal > 0 ? `take out ${R(withdrawal)}` : withdrawal < 0 ? `add ${R(-withdrawal)}` : 'take out nothing'} at the start of year 1, ` +
          `${withdrawal !== 0 ? `rising by ${P(g.iesc)} a year, ` : ''}over ${yearsText(n)} of returns you typed: ${returns.map(pctTyped).join('; ')}. ` +
          `The same returns are run worst-first, as typed, reversed and best-first; today's money deflates at ${P(g.inf)} inflation.`,
        notes,
        charts: [{
          type: 'line',
          caption: `The pot year by year, ${basisWord}`,
          desc: `Two lines from the same ${n} returns: one with the worst years first and one with the best years first. They start together and part as soon as a withdrawal meets a bad year early.`,
          x: { values: xs, label: 'Year', format: 'year' },
          series: [
            { key: 'best', label: 'Best years first', values: bestLine, className: 'serie--scenario' },
            { key: 'worst', label: 'Worst years first', values: worstLine, className: 'serie--baseline' },
          ],
          zeroLine: true,
          yFormat: 'R',
        }],
        table: {
          caption: `Year by year, ${basisWord}`,
          columns: ['Year', 'Worst-first return', `Worst-first pot (${nomView ? 'nominal' : 'today\'s money'})`, 'Best-first return', `Best-first pot (${nomView ? 'nominal' : 'today\'s money'})`],
          rows,
        },
        sensitivity: sens,
        basis: basisOf(g, ['inf', 'iesc'], [
          ['returns', `${n} years, as typed`],
          ['withdrawals', 'annual, at the start of each year'],
        ]),
        method:
          `Each withdrawal comes out at the start of the year, before that year's return, and rises by ${P(g.iesc)} a year from the second year. ` +
          'Returns apply exactly as typed, so type them after fees. A pot that reaches zero stays at zero. ' +
          `Today's money deflates at the assumed ${P(g.inf)} inflation — one steady path, not a simulation.`,
      };
    }),
  },
];

/** Read "22, 15, -3" (percent) into decimals, or refuse with a reason. */
function parseReturns(text) {
  if (typeof text !== 'string') bad('Type the yearly returns as percentages separated by commas — for example 12, -8, 15.');
  const parts = text.replace(/−/g, '-').split(/[,;\s]+/).filter(Boolean);
  if (parts.length < 2) bad('Type at least two yearly returns, as percentages separated by commas — for example 12, -8, 15. Order only matters when there is more than one year.');
  if (parts.length > 100) bad(`${parts.length} years of returns is more than this page will lay out; use 100 or fewer.`);
  return parts.map((p) => {
    const x = Number(p.replace(/%$/, ''));
    if (!Number.isFinite(x)) bad(`"${p}" is not a number. Type the yearly returns as percentages separated by commas — for example 12, -8, 15.`);
    if (x <= -100) bad(`A return of ${p}% wipes the pot out entirely, and every later year compounds nothing.`);
    return x / 100;
  });
}
