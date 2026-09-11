// Tests for src/lib/risk.js.
//
// Three layers, in descending order of how much they are worth:
//
//   1. GOLDENS. Every public function has a worked example in
//      test/golden/risk.json whose expected value came from somewhere else — a
//      closed form, a published rule, or one of the standalone reference
//      scripts named in each case's `source`. A golden produced by running the
//      module under test would only pin whatever it does today, bug included,
//      so `source` is itself checked against a regex that rejects self-reference.
//
//   2. IDENTITIES. Things that must hold for structural reasons and would still
//      hold if every parameter changed: chunked and unchunked runs agree bit for
//      bit; the same seed replays; ruin absorbs; reordering returns cannot move
//      a terminal value when no cashflow crosses the boundary; the mortality
//      overlay collapses to the unconditional figure under a survival function
//      that never kills anyone. These catch the class of error a golden catches
//      one instance of.
//
//   3. REFUSALS. The module is supposed to fail on inputs it cannot answer for.
//      A refusal that is never tested is a comment.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as risk from '../src/lib/risk.js';
import { ARREAR, ADVANCE } from '../src/lib/tvm.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'risk.json'), 'utf8'));

// ── Shared inputs ───────────────────────────────────────────────────────────
//
// Not defaults, and not this module's to assert: a mean return, a volatility
// and an inflation rate are claims about the future that belong in
// assumptions.js with an as-of marker. These are the spec's illustrative
// figures, used here only so the goldens have something to run against.
const ILLUSTRATIVE = {
  meanReturn: 0.10,
  // TAGGED, because 0.14 is two different assumptions. logAnnualSd is the
  // reading every pre-existing golden here was computed under, so tagging it
  // makes those goldens' sources true rather than moving their numbers; the
  // simple-scale reading — the one assumptions.js actually declares — has its
  // own goldens and its own 44%-against-48% ruin figure.
  volatility: risk.logAnnualSd(0.14),
  meanInflation: 0.055,
  inflationVolatility: 0.02,
  // A claim about the world, so it is passed rather than defaulted. It belongs
  // in assumptions.js as assumption.inflationFloor; risk.js used to carry it as
  // a constant with no source and no as-of date.
  inflationFloor: -0.20,
};

const TEN_YEARS_OF_RETURNS = [0.22, 0.15, 0.08, -0.03, -0.12, 0.19, 0.11, 0.04, -0.07, 0.14];

const accumulationParams = (over = {}) => ({
  startingLumpSum: 0,
  contributionPerPeriod: 20000,
  escalateContributions: true,
  years: 20,
  stepsPerYear: 12,
  timing: ARREAR,
  ...ILLUSTRATIVE,
  paths: 20000,
  seed: 20260910,
  ...over,
});

const drawdownParams = (over = {}) => ({
  startingPot: 5000000,
  initialAnnualDrawPct: 0.05,
  years: 30,
  stepsPerYear: 12,
  ...ILLUSTRATIVE,
  paths: 10000,
  seed: 20260910,
  ...over,
});

// Built once; several goldens and identities read the same runs.
const memo = new Map();
const once = (key, make) => {
  if (!memo.has(key)) memo.set(key, make());
  return memo.get(key);
};

// THE SAME PLAN AS THE SIMULATION, stated rather than defaulted. `null` says
// "escalate at inflation" deliberately, and 'annual' is the Monte Carlo's own
// cashflow — the contribution held flat within a year and stepped at the year
// boundary. Both used to be defaults, and the frequency defaulted to the OTHER
// reading, so every band endpoint located in the simulated distribution was a
// 2.45% richer plan than the one being simulated.
const projectRealAccumulation = ({ returnRate, inflationRate }) =>
  risk.deterministicRealAccumulation({
    contributionPerPeriod: 20000,
    years: 20,
    stepsPerYear: 12,
    timing: ARREAR,
    returnRate,
    inflationRate,
    escalationRate: null,
    escalationFrequency: 'annual',
  }).realTerminal;

// Zero volatility, zero return: a R1,200,000 pot drawing (pot x pct / 12) at the
// start of each month empties on a schedule anyone can work out on paper.
const degenerateDrawdown = (initialAnnualDrawPct) =>
  risk.runDrawdown({
    startingPot: 1200000,
    initialAnnualDrawPct,
    years: 1,
    stepsPerYear: 12,
    meanReturn: 0,
    volatility: risk.logAnnualSd(0),
    meanInflation: 0.05,
    inflationVolatility: 0,
    inflationFloor: -0.20,
    paths: 1000,
    seed: 20260910,
  });

const FIXTURE_FN = {
  rng42: () => risk.mulberry32(42),
  survivalCertain: () => () => 1,
  survivalLinearHalf: () => (t) => 1 - t / 2,
  survivalRising: () => (t) => Math.min(1, 0.5 + t / 10),
  projectRealAccumulation: () => projectRealAccumulation,
};

const FIXTURE_REF = {
  drawdown4pct: () => once('dd4', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.04 }))),
  drawdown5pct: () => once('dd5', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.05 }))),
  drawdown6pct: () => once('dd6', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.06 }))),
  drawdownDegenerate: () => once('ddToy', () => degenerateDrawdown(1.0)),
  // Depletes at exactly t = 0.5, half a year before the horizon, so the tail
  // integral is a non-zero area a reader can check by hand.
  drawdownHalfYear: () => once('ddHalf', () => degenerateDrawdown(2.0)),
  band: () =>
    once('band', () =>
      risk.scenarioBand({
        central: { returnRate: 0.10, inflationRate: 0.055 },
        pessimistic: { returnDelta: -0.03, inflationDelta: 0.02 },
        optimistic: { returnDelta: 0.02, inflationDelta: -0.01 },
        project: projectRealAccumulation,
      })
    ),
  mc200kSorted: () => once('mc200k', () => risk.runAccumulation(accumulationParams({ paths: 200000 }))).terminalRealSorted,
};

// Resolves the fixture markers a JSON golden cannot express: a function to
// inject, a previously computed run, a long numeric range. Recursive, because
// the marker is usually a field of an options object rather than a whole
// argument — scenarioBand's `project` being the case that proves it.
function resolveArg(a) {
  if (Array.isArray(a)) return a.map(resolveArg);
  if (a && typeof a === 'object') {
    if ('$fn' in a) return FIXTURE_FN[a.$fn]();
    // A volatility cannot be written as a bare number in a golden either: the
    // marker is what scale it is on.
    if ('$logSd' in a) return risk.logAnnualSd(a.$logSd);
    if ('$simpleSd' in a) return risk.simpleAnnualSd(a.$simpleSd);
    if ('$ref' in a) return FIXTURE_REF[a.$ref]();
    // {"$range": [lo, hi]} -> a Float64Array of lo..hi-1, for the order-statistic golden
    if ('$range' in a) {
      const [lo, hi] = a.$range;
      return Float64Array.from({ length: hi - lo }, (_, i) => lo + i);
    }
    return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, resolveArg(v)]));
  }
  return a;
}

function pick(obj, path) {
  return path.split('.').reduce((o, k) => (o === undefined || o === null ? o : o[k]), obj);
}

function assertClose(actual, expected, tol, label) {
  if (expected === null || typeof expected === 'string' || typeof expected === 'boolean') {
    assert.deepStrictEqual(actual, expected, label);
    return;
  }
  assert.equal(typeof actual, 'number', `${label}: expected a number, got ${typeof actual} (${actual})`);
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: ${actual} is not within ${tol} of ${expected} (off by ${Math.abs(actual - expected)})`
  );
}

// ── Layer 1: the goldens ────────────────────────────────────────────────────

describe('golden file hygiene', () => {
  test('every case is completely specified', () => {
    assert.ok(golden.cases.length >= 30, 'the goldens should cover every export, not a sample of them');
    for (const c of golden.cases) {
      for (const field of ['id', 'fn', 'args', 'expect', 'tol', 'unit', 'source', 'note']) {
        assert.ok(field in c, `golden ${c.id ?? '(unnamed)'} is missing "${field}"`);
      }
      assert.equal(typeof risk[c.fn], 'function', `golden ${c.id} names ${c.fn}, which this module does not export`);
    }
  });

  test('ids are unique', () => {
    const ids = golden.cases.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate golden ids');
  });

  test('no expected value is sourced from the code it tests', () => {
    // A golden derived by running this module is a snapshot of its current
    // bugs wearing the costume of a test. The regex is the enforcement.
    const selfReferential = /our output|this code|the app|observed/i;
    for (const c of golden.cases) {
      assert.ok(
        !selfReferential.test(c.source),
        `golden ${c.id} cites itself as its own authority: "${c.source}"`
      );
      assert.ok(c.source.length > 40, `golden ${c.id} has a source too short to say where the number came from`);
    }
  });

  test('every exported function has at least one golden', () => {
    // The rule that keeps this file honest as the module grows: a new export
    // without a worked example fails the build rather than shipping untested.
    const exempt = new Set([
      'RiskRefusalError', 'NoSolutionError',            // error classes
      'MIN_PATHS_FOR_PROBABILITY', 'HONEST_PATHS', 'SUGGESTED_CHUNK_PATHS',
      'PRNG_PERIOD', 'NORMAL_TAIL_BOUND',
      'ORDER_AS_GIVEN', 'ORDER_WORST_FIRST', 'ORDER_BEST_FIRST',
      'ORDER_REVERSED', 'ORDER_SHUFFLED',
      'SD_SIMPLE_ANNUAL', 'SD_LOG_ANNUAL',
      'createAccumulationRun', 'createDrawdownRun',      // chunked forms of runAccumulation / runDrawdown,
                                                          // covered by the equivalence identity below
    ]);
    const covered = new Set(golden.cases.map((c) => c.fn));
    const missing = Object.entries(risk)
      .filter(([name, v]) => typeof v === 'function' && !exempt.has(name) && !covered.has(name))
      .map(([name]) => name);
    assert.deepStrictEqual(missing, [], `exported without a golden: ${missing.join(', ')}`);
  });

  test('every documented fixture is one the harness can build, and every built one is documented', () => {
    // The fixtures block is the only place a reader can see what a "$ref" run
    // or a "$fn" basis actually was. An entry the harness cannot resolve
    // documents nothing (one described a survival fixture no case used and no
    // table held), and a harness fixture with no entry is a run nobody can check.
    for (const [marker, table] of [['$fn', FIXTURE_FN], ['$ref', FIXTURE_REF]]) {
      assert.deepStrictEqual(
        Object.keys(table).sort(),
        Object.keys(golden.fixtures[marker]).sort(),
        `the golden's ${marker} fixtures and the harness's disagree`
      );
    }
    const used = { $fn: new Set(), $ref: new Set() };
    const walk = (a) => {
      if (Array.isArray(a)) return a.forEach(walk);
      if (!a || typeof a !== 'object') return;
      for (const m of ['$fn', '$ref']) if (m in a) used[m].add(a[m]);
      Object.values(a).forEach(walk);
    };
    for (const c of golden.cases) walk(c.args);
    for (const m of ['$fn', '$ref']) {
      for (const key of used[m]) assert.ok(key in golden.fixtures[m], `a case uses ${m} "${key}", which is not documented`);
    }
  });

  test('a run spelled out in the fixtures is a call the module would accept', () => {
    // A reader checks a Monte Carlo golden by re-typing the documented call. The
    // 200k-path one still read `volatility: 0.14` with no inflation floor after
    // both became refusals, so the call as written threw before simulating
    // anything. REACH: only descriptions that spell out a run are checked here;
    // an "as above with ..." entry inherits from the one it names.
    for (const [key, text] of Object.entries(golden.fixtures.$ref)) {
      if (!/run(Accumulation|Drawdown)\(/.test(text)) continue;
      assert.match(text, /volatility: (logAnnualSd|simpleAnnualSd)\(/, `${key} documents an untagged volatility`);
      assert.doesNotMatch(text, /volatility: -?[0-9]/, `${key} documents a bare volatility`);
      assert.match(text, /inflationFloor: -?[0-9]/, `${key} documents a run with no inflation floor`);
    }
  });
});

describe('goldens', () => {
  for (const c of golden.cases) {
    test(`${c.id} [${c.unit}]`, () => {
      const fn = risk[c.fn];
      const args = c.args.map(resolveArg);

      if (c.expect && typeof c.expect === 'object' && '$throws' in c.expect) {
        assert.throws(() => fn(...args), (err) => {
          assert.equal(err.name, c.expect.$throws, `expected ${c.expect.$throws}, got ${err.name}`);
          assert.ok(
            typeof err.message === 'string' && err.message.length > 30,
            'a refusal must carry a plain-English reason the UI can render, not a code'
          );
          return true;
        });
        return;
      }

      let actual = fn(...args);
      if (c.callResult) {
        const g = actual;
        actual = Array.from({ length: c.callResult }, () => g());
      }

      if (Array.isArray(c.expect)) {
        assert.equal(actual.length, c.expect.length, `${c.id}: wrong length`);
        c.expect.forEach((e, i) => assertClose(actual[i], e, c.tol, `${c.id}[${i}]`));
      } else if (c.expect !== null && typeof c.expect === 'object') {
        for (const [path, e] of Object.entries(c.expect)) {
          assertClose(pick(actual, path), e, c.tol, `${c.id}.${path}`);
        }
      } else {
        assertClose(actual, c.expect, c.tol, c.id);
      }
    });
  }
});

// ── Layer 2: identities ─────────────────────────────────────────────────────

describe('the generator is reproducible, which is the point of seeding it', () => {
  test('two generators on the same seed give the same sequence', () => {
    const a = risk.mulberry32(20260910);
    const b = risk.mulberry32(20260910);
    for (let i = 0; i < 5000; i++) assert.equal(a(), b(), `diverged at draw ${i}`);
  });

  test('different seeds give different sequences', () => {
    const a = risk.mulberry32(1);
    const b = risk.mulberry32(2);
    assert.notEqual(a(), b());
  });

  test('uniforms stay inside [0, 1)', () => {
    const u = risk.mulberry32(7);
    for (let i = 0; i < 200000; i++) {
      const x = u();
      assert.ok(x >= 0 && x < 1, `uniform out of range: ${x}`);
    }
  });

  test('the normal sampler has the moments it claims, and a bounded tail', () => {
    // Not a precise distributional test — a cheap one that would catch a
    // missing sqrt, a dropped factor of two, or a spare variate returned twice.
    const z = risk.makeNormalSampler(risk.mulberry32(20260910));
    const n = 500000;
    let s = 0;
    let s2 = 0;
    let maxAbs = 0;
    for (let i = 0; i < n; i++) {
      const x = z();
      s += x;
      s2 += x * x;
      if (Math.abs(x) > maxAbs) maxAbs = Math.abs(x);
    }
    const mean = s / n;
    const variance = s2 / n - mean * mean;
    assert.ok(Math.abs(mean) < 0.01, `mean ${mean} is too far from zero`);
    assert.ok(Math.abs(variance - 1) < 0.01, `variance ${variance} is too far from one`);
    // The stated limitation, asserted rather than merely written down: a 32-bit
    // uniform cannot express a probability below 2^-32, so this model contains
    // no shock beyond about six standard deviations.
    assert.ok(maxAbs < risk.NORMAL_TAIL_BOUND, `|z| reached ${maxAbs}, past the claimed bound`);
  });

  test('the lognormal drift delivers the arithmetic mean it was given', () => {
    // The half-variance term, checked empirically rather than trusted.
    const z = risk.makeNormalSampler(risk.mulberry32(3));
    const drift = risk.lognormalLogDrift(0.10, risk.logAnnualSd(0.14));
    let s = 0;
    const n = 400000;
    for (let i = 0; i < n; i++) s += Math.exp(drift + 0.14 * z());
    assert.ok(Math.abs(s / n - 1.10) < 0.002, `sampled mean gross return ${s / n}, wanted 1.10`);
    // And the median sits BELOW it, which is the fact the UI must not hide.
    assert.ok(Math.exp(drift) < 1.10);
  });
});

describe('volatility has a scale, and this module will not guess which one', () => {
  // Measure the standard deviation of the ANNUAL SIMPLE return the process
  // actually produces, the way the test above measures its mean against 1.10.
  // The mean was checked and the spread was not, which is how a 14% input came
  // to be simulated as a 15.5% one for as long as it was.
  const sampledAnnual = (volatility, meanReturn, years = 200000) => {
    const proc = risk.returnProcess({ meanReturn, volatility, stepsPerYear: 12 });
    const z = risk.makeNormalSampler(risk.mulberry32(20260910));
    let s = 0;
    let s2 = 0;
    for (let i = 0; i < years; i++) {
      let gross = 1;
      for (let k = 0; k < 12; k++) gross *= Math.exp(proc.logDriftPerStep + proc.logSdPerStep * z());
      const r = gross - 1;
      s += r;
      s2 += r * r;
    }
    const mean = s / years;
    return { mean, sd: Math.sqrt(s2 / years - mean * mean) };
  };

  test('a bare number is refused, and the refusal names both readings', () => {
    for (const call of [
      () => risk.returnProcess({ meanReturn: 0.10, volatility: 0.14, stepsPerYear: 12 }),
      () => risk.lognormalLogDrift(0.10, 0.14),
      () => risk.runAccumulation(accumulationParams({ volatility: 0.14 })),
      () => risk.runDrawdown(drawdownParams({ volatility: 0.14 })),
    ]) {
      assert.throws(call, (e) => {
        assert.ok(e instanceof TypeError, `expected a TypeError, got ${e.name}`);
        assert.match(e.message, /simpleAnnualSd/);
        assert.match(e.message, /logAnnualSd/);
        return true;
      });
    }
  });

  test('a simple-scale volatility is CONVERTED, and the simulation runs at the width it was given', () => {
    const measured = sampledAnnual(risk.simpleAnnualSd(0.14), 0.10);
    assert.ok(Math.abs(measured.mean - 0.10) < 0.002, `sampled mean ${measured.mean}, wanted 0.10`);
    assert.ok(Math.abs(measured.sd - 0.14) < 0.002, `sampled annual sd ${measured.sd}, wanted the 0.14 declared`);
  });

  test('a log-scale volatility is substituted, and that is a WIDER process', () => {
    // The same 0.14, read the other way. 1.10 * sqrt(exp(0.0196) - 1) = 0.15476,
    // which is the spread the module used to simulate whatever the caller meant.
    const measured = sampledAnnual(risk.logAnnualSd(0.14), 0.10);
    assert.ok(Math.abs(measured.sd - 0.15476) < 0.002, `sampled annual sd ${measured.sd}, wanted 0.15476`);
    assert.ok(measured.sd > 0.14 * 1.10, 'the log reading must be visibly wider, or the two tags mean nothing');
  });

  test('the two readings of "14% volatility" are four percentage points of ruin apart', () => {
    // The whole reason the scale is not a detail: this is the headline figure.
    const ruin = (volatility) => risk.runDrawdown(drawdownParams({ volatility })).probabilityOfRuin;
    const asLog = ruin(risk.logAnnualSd(0.14));
    const asSimple = ruin(risk.simpleAnnualSd(0.14));
    assert.strictEqual(asLog.rounded, 0.48);
    assert.strictEqual(asSimple.rounded, 0.44);
    // And converting is exactly equivalent to passing the converted figure —
    // the conversion is a change of units, not a second model.
    const converted = ruin(risk.logAnnualSd(risk.toLogAnnualSd(risk.simpleAnnualSd(0.14), 0.10)));
    assert.strictEqual(converted.value, asSimple.value);
  });

  test('the conversion round-trips on both scales', () => {
    for (const m of [0, 0.05, 0.10, 0.18]) {
      for (const x of [0, 0.02, 0.14, 0.35]) {
        const backToSimple = risk.toSimpleAnnualSd(risk.logAnnualSd(risk.toLogAnnualSd(risk.simpleAnnualSd(x), m)), m);
        assert.ok(Math.abs(backToSimple - x) < 1e-12, `simple ${x} at mean ${m} came back as ${backToSimple}`);
        const backToLog = risk.toLogAnnualSd(risk.simpleAnnualSd(risk.toSimpleAnnualSd(risk.logAnnualSd(x), m)), m);
        assert.ok(Math.abs(backToLog - x) < 1e-12, `log ${x} at mean ${m} came back as ${backToLog}`);
      }
    }
  });

  test('a fee does not change the volatility, because it cancels out of the conversion', () => {
    // An asset fee is a deterministic multiplier: it scales sd(R) and (1+m) by
    // the same (1-f). Converting against the NET mean instead would make a
    // fund's volatility a function of what its platform charges.
    const free = risk.returnProcess({ meanReturn: 0.10, volatility: risk.simpleAnnualSd(0.14), stepsPerYear: 12 });
    const fee = risk.returnProcess({ meanReturn: 0.10, volatility: risk.simpleAnnualSd(0.14), stepsPerYear: 12, annualFeeRate: 0.015 });
    assert.strictEqual(fee.logAnnualSd, free.logAnnualSd);
    assert.ok(fee.netMeanReturn < free.netMeanReturn, 'the fee must still bite on the mean');
  });

  test('a hand-built or deserialised tag is checked as hard as a constructed one', () => {
    // A tag is a plain object, so it need not come from simpleAnnualSd() or
    // logAnnualSd() — a permalink deserialises one. The value used to be checked
    // only in those constructors, so a forged -0.14 on the simple scale came out
    // of returnProcess as a POSITIVE 12.7% log sd (the conversion squares it),
    // and the exported converters handed a negative, NaN or infinite value
    // straight back.
    const forged = [
      { value: -0.14, scale: risk.SD_SIMPLE_ANNUAL },
      { value: -0.14, scale: risk.SD_LOG_ANNUAL },
      { value: Number.NaN, scale: risk.SD_SIMPLE_ANNUAL },
      { value: Number.NaN, scale: risk.SD_LOG_ANNUAL },
      { value: Infinity, scale: risk.SD_SIMPLE_ANNUAL },
      { value: Infinity, scale: risk.SD_LOG_ANNUAL },
    ];
    for (const volatility of forged) {
      const label = `${volatility.value} on the ${volatility.scale} scale`;
      for (const [name, call] of [
        ['returnProcess', () => risk.returnProcess({ meanReturn: 0.10, volatility, stepsPerYear: 12 })],
        ['toLogAnnualSd', () => risk.toLogAnnualSd(volatility, 0.10)],
        ['toSimpleAnnualSd', () => risk.toSimpleAnnualSd(volatility, 0.10)],
        ['lognormalLogDrift', () => risk.lognormalLogDrift(0.10, volatility)],
        ['runAccumulation', () => risk.runAccumulation(accumulationParams({ volatility, paths: 1000 }))],
        ['runDrawdown', () => risk.runDrawdown(drawdownParams({ volatility, paths: 1000 }))],
      ]) {
        assert.throws(call, RangeError, `${name} accepted a forged ${label}`);
      }
    }
    // The check is on the value, not on where the object came from: a genuine
    // tag that has been through JSON, as a permalink carries it, still runs and
    // runs identically.
    const roundTripped = JSON.parse(JSON.stringify(risk.simpleAnnualSd(0.14)));
    assert.strictEqual(
      risk.returnProcess({ meanReturn: 0.10, volatility: roundTripped, stepsPerYear: 12 }).logAnnualSd,
      risk.returnProcess({ meanReturn: 0.10, volatility: risk.simpleAnnualSd(0.14), stepsPerYear: 12 }).logAnnualSd
    );
  });

  test('every run stamps the scale it ran at, on both scales', () => {
    const r = risk.runAccumulation(accumulationParams({ volatility: risk.simpleAnnualSd(0.14), paths: 1000 }));
    assert.deepStrictEqual(r.assumptionsUsed.volatility, { value: 0.14, scale: risk.SD_SIMPLE_ANNUAL });
    assert.ok(Math.abs(r.assumptionsUsed.volatilityLogAnnualSd - 0.12676179879442911) < 1e-15);
    assert.ok(Math.abs(r.assumptionsUsed.volatilitySimpleAnnualSd - 0.14) < 1e-15);
  });
});

describe('a chunked run is the same run', () => {
  test('accumulation: 40 chunks of 500 equal one call, to the last bit', () => {
    const whole = risk.runAccumulation(accumulationParams());
    const run = risk.createAccumulationRun(accumulationParams());
    let guard = 0;
    while (!run.done) {
      run.step(risk.SUGGESTED_CHUNK_PATHS);
      assert.ok(guard++ < 1000, 'chunking failed to make progress');
      assert.ok(run.progress > 0 && run.progress <= 1);
    }
    const chunked = run.result();
    for (const k of Object.keys(whole.percentiles)) {
      assert.strictEqual(chunked.percentiles[k], whole.percentiles[k], `${k} moved across chunk boundaries`);
    }
    assert.strictEqual(chunked.mean, whole.mean);
  });

  test('drawdown: an irregular chunk schedule changes nothing', () => {
    const whole = risk.runDrawdown(drawdownParams({ paths: 2000 }));
    const run = risk.createDrawdownRun(drawdownParams({ paths: 2000 }));
    for (const c of [1, 7, 333, 900, 2, 5000]) if (!run.done) run.step(c);
    const chunked = run.result();
    assert.strictEqual(chunked.ruinCount, whole.ruinCount);
    assert.strictEqual(chunked.percentiles.p50, whole.percentiles.p50);
  });

  test('a partial run refuses to report', () => {
    const run = risk.createDrawdownRun(drawdownParams({ paths: 2000 }));
    run.step(100);
    assert.throws(() => run.result(), /only 100 of 2000/);
  });
});

describe('the Monte Carlo says what it claims to say', () => {
  test('the mean of terminal wealth sits above the median, and is labelled so', () => {
    // Compounding is multiplicative, so wealth is lognormal-ish and its mean is
    // dragged above its median by the right tail. A UI that prints the mean as
    // "expected" is telling most users something better than their own odds.
    const r = once('acc20k', () => risk.runAccumulation(accumulationParams()));
    assert.ok(r.mean > r.percentiles.p50);
    assert.equal(r.meanIsAboveMedian, true);
  });

  test('the constant-return projection beats most simulated futures', () => {
    // The finding that makes the word "central" a lie: the deterministic case
    // approximates the MEAN of the wealth distribution, not its middle.
    const r = once('mc200k', () => risk.runAccumulation(accumulationParams({ paths: 200000 })));
    const constant = projectRealAccumulation({ returnRate: 0.10, inflationRate: 0.055 });
    const pct = risk.empiricalPercentileOf(r.terminalRealSorted, constant);
    assert.ok(pct > 55 && pct < 65, `constant-return case sits at percentile ${pct}`);
    assert.ok(constant > r.percentiles.p50);
  });

  test('every result block carries the seed and the path count', () => {
    // Change either and the answer changes, so a screenshot missing one cannot
    // be reproduced and two runs disagree for no visible reason.
    const r = once('acc20k', () => risk.runAccumulation(accumulationParams()));
    assert.equal(r.reproduction.seed, 20260910);
    assert.equal(r.reproduction.paths, 20000);
    assert.ok(r.modelCaveat.includes('describe the model'));
  });

  test('changing the path count changes the answer at the same seed', () => {
    const a = risk.runAccumulation(accumulationParams({ paths: 5000 }));
    const b = risk.runAccumulation(accumulationParams({ paths: 5001 }));
    assert.notStrictEqual(a.percentiles.p50, b.percentiles.p50);
  });

  test('inflation clamping is counted, and at credible parameters never fires', () => {
    const r = once('acc20k', () => risk.runAccumulation(accumulationParams()));
    assert.equal(r.diagnostics.clampedInflationDraws, 0);
    // Force it: a 40pp inflation standard deviation puts the floor within reach.
    const wild = risk.runAccumulation(accumulationParams({ inflationVolatility: 0.40, paths: 2000 }));
    assert.ok(wild.diagnostics.clampedInflationDraws > 0, 'a clamp that fires must be reported, not silent');
  });

  test('zero volatility collapses the distribution to a single number', () => {
    const r = risk.runAccumulation(accumulationParams({ volatility: risk.logAnnualSd(0), inflationVolatility: 0, paths: 1000 }));
    assert.strictEqual(r.percentiles.p5, r.percentiles.p95);
  });

  test('a fan chart is per-year percentiles, not stored paths', () => {
    const r = risk.runAccumulation(accumulationParams({ paths: 2000, retainYearly: true }));
    assert.equal(r.fanChart.length, 20);
    assert.ok(r.fanChart[19].p95 > r.fanChart[19].p5);
    assert.ok(r.fanChart[0].p50 < r.fanChart[19].p50);
  });
});

describe('drawdown and ruin', () => {
  test('ruin is absorbing: a ruined path ends at exactly zero', () => {
    const r = once('dd6', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.06 })));
    // Every ruined path must contribute a terminal real value of exactly 0, so
    // the count of zeros is at least the ruin count. A later good year reviving
    // a dead path would show up here as a shortfall.
    let zeros = 0;
    for (const v of r.terminalRealSorted) if (v === 0) zeros++;
    assert.ok(zeros >= r.ruinCount, `${r.ruinCount} ruins but only ${zeros} zero terminal values`);
  });

  test('more draw is never less ruin', () => {
    const four = once('dd4', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.04 })));
    const six = once('dd6', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.06 })));
    assert.ok(six.probabilityOfRuin.value > four.probabilityOfRuin.value);
    assert.ok(six.medianYearOfRuin < four.medianYearOfRuin);
  });

  test('the survival curve only ever falls', () => {
    const r = once('dd6', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.06 })));
    assert.equal(r.survivalCurve.length, 30);
    for (let i = 1; i < r.survivalCurve.length; i++) {
      assert.ok(r.survivalCurve[i].shareSolvent <= r.survivalCurve[i - 1].shareSolvent);
    }
  });

  test('the withdrawal rate is stamped with its frequency and timing', () => {
    // Correction (c): "4%" is four different numbers across annual-vs-monthly
    // and advance-vs-arrear. A rate without its convention is unusable.
    const r = once('dd4', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.04 })));
    assert.equal(r.drawConvention.timing, ADVANCE);
    assert.equal(r.drawConvention.frequency, 'monthly');
    assert.equal(r.drawConvention.initialDrawPerStep, (5000000 * 0.04) / 12);
  });

  test('a zero ruin count is never reported as a zero probability', () => {
    const r = risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.005, paths: 1000 }));
    assert.equal(r.ruinCount, 0);
    assert.equal(r.probabilityOfRuin.basis, 'rule-of-three');
    assert.equal(r.probabilityOfRuin.rounded, null);
    assert.ok(r.probabilityOfRuin.bound > 0);
    assert.ok(r.probabilityOfRuin.note.includes('in this model'));
  });

  test('zero volatility reports a depletion year rather than a probability', () => {
    const r = risk.runDrawdown(drawdownParams({
      volatility: risk.logAnnualSd(0), inflationVolatility: 0, initialAnnualDrawPct: 0.12, paths: 1000,
    }));
    assert.equal(r.probabilityOfRuin.basis, 'deterministic');
    assert.equal(r.probabilityOfRuin.reportable, false);
    assert.ok(r.probabilityOfRuin.note.includes('depletion year'));
  });

  test('fees bite through the annual netting, not a monthly twelfth', () => {
    // Correction (a). The fee is netted off the ANNUAL mean via rates.netOfFee
    // and only then converted, so a 1% fee costs (1.10 x 0.99) and not 0.09.
    const free = risk.runDrawdown(drawdownParams({ paths: 2000 }));
    const fee = risk.runDrawdown(drawdownParams({ paths: 2000, annualFeeRate: 0.01 }));
    assert.ok(fee.probabilityOfRuin.value > free.probabilityOfRuin.value);
    assert.ok(Math.abs(fee.assumptionsUsed.netMeanReturn - 0.089) < 1e-12);
    assert.equal(free.assumptionsUsed.netMeanReturn, 0.10);
  });
});

describe('mortality x ruin — the number the horizon figure overstates', () => {
  test('a real survival basis cuts the ruin figure by a large factor', () => {
    // An illustrative Gompertz for a 65-year-old. The BASIS is not this
    // module's to own — life.js supplies it, and it is injected — but the shape
    // of the result is: conditioning on being alive removes the failures that
    // happen after death, and there are a great many of those in year 25+.
    const gompertz = (t) => Math.exp(-(3.5e-5 / Math.log(1.098)) * Math.pow(1.098, 65) * (Math.pow(1.098, t) - 1));
    const dd = once('dd5', () => risk.runDrawdown(drawdownParams()));
    const w = risk.ruinWhileAlive(dd, gompertz);
    assert.ok(w.probabilityRuinWhileAlive.value < dd.probabilityOfRuin.value / 2,
      'conditioning on survival should more than halve a 30-year ruin figure at this age');
    assert.ok(w.overstatementFactor > 2);
    assert.ok(w.probabilityRuinWhileAlive.standardError > 0);
    assert.ok(w.probabilityRuinWhileAlive.reportable);
    // The caveat travels with the number: a smaller figure is not permission.
    assert.ok(w.caveat.includes('not permission'));
    assert.equal(w.assumptions.mortalityIndependentOfReturns, true);
  });

test('a path that depletes exactly at the horizon spends no time alive and broke', () => {
    // The degenerate fixture ruins every path at t = 1.00, which IS the horizon.
    // The expected time alive with an empty pot is the integral of S over an
    // interval of zero length. The sum used to run over one rectangle too many
    // and reported 0.0417 years, and the golden's "hand arithmetic" was that
    // same off-by-one written out in prose.
    const dd = FIXTURE_REF.drawdownDegenerate();
    const w = risk.ruinWhileAlive(dd, (t) => 1 - t / 2);
    assert.strictEqual(w.expectedYearsAliveAndBroke, 0);
  });

  test('the tail integral is the area under S, exactly, on a linear basis', () => {
    // Depletion at t = 0.5 on a one-year horizon: the integral of 1 - t/2 from
    // 0.5 to 1 is 0.3125. The trapezoid is exact on a linear S, so this is not
    // a tolerance, it is the answer. The old rule returned 0.3645833.
    const dd = FIXTURE_REF.drawdownHalfYear();
    const w = risk.ruinWhileAlive(dd, (t) => 1 - t / 2);
    assert.ok(Math.abs(w.expectedYearsAliveAndBroke - 0.3125) < 1e-12,
      `expected 0.3125 years alive and broke, got ${w.expectedYearsAliveAndBroke}`);
  });

  test('the time alive and broke can never exceed the horizon left after the first ruin', () => {
    // A structural bound rather than a value: on a real basis the integral must
    // sit inside (0, (years - earliest ruin) * ruin share], and the off-by-one
    // could push it past the top of that range as the survival curve flattens.
    const gompertz = (t) => Math.exp(-(3.5e-5 / Math.log(1.098)) * Math.pow(1.098, 65) * (Math.pow(1.098, t) - 1));
    const dd = once('dd5', () => risk.runDrawdown(drawdownParams()));
    const w = risk.ruinWhileAlive(dd, gompertz);
    const earliest = dd.ruinTimes[0];
    const ceiling = ((30 - earliest) * dd.ruinCount) / dd.reproduction.paths;
    assert.ok(w.expectedYearsAliveAndBroke > 0);
    assert.ok(w.expectedYearsAliveAndBroke < ceiling,
      `${w.expectedYearsAliveAndBroke} years is more than the ${ceiling} the horizon can hold`);
  });

  test('a survival basis that ends before the pot does never prints a flat 0%', () => {
    // THE FAILURE THE INLINE COPY OF THE ROUNDING RULE ALLOWED. With a basis
    // truncated at ten years the mortality-weighted figure is 0.03% — small,
    // real, and rounded to exactly 0 on the 1% grid with reportable: true, so a
    // UI rendering `rounded` printed "0%" for the headline number of the module
    // that exists to stop exactly that.
    const dd = once('dd6', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.06 })));
    const w = risk.ruinWhileAlive(dd, (t) => (t <= 10 ? 1 - t / 10 : 0));
    const rep = w.probabilityRuinWhileAlive;
    assert.ok(rep.value > 0, 'this basis should leave a small positive weight');
    assert.strictEqual(rep.rounded, null);
    assert.equal(rep.basis, 'rule-of-three');
    assert.ok(rep.bound > rep.value);
    assert.ok(rep.note.includes('in this model'));

    // And when the weighted estimate is exactly zero, the same thing: a bound,
    // never a zero. This is the rule-of-three case, reached from a weighted
    // mean rather than from a count.
    const dead = risk.ruinWhileAlive(dd, (t) => (t < 8 ? 1 - t / 8 : 0));
    assert.strictEqual(dead.probabilityRuinWhileAlive.value, 0);
    assert.strictEqual(dead.probabilityRuinWhileAlive.rounded, null);
    assert.ok(dead.probabilityRuinWhileAlive.bound > 0);
  });

  test('the conditioned figure is rounded by the same rule as the unconditional one', () => {
    // Under a survival function that never kills anyone the two estimators are
    // computing the same quantity, so their reports must agree — not merely
    // their values. A second copy of the rounding rule is how they drift apart.
    const dd = once('dd6', () => risk.runDrawdown(drawdownParams({ initialAnnualDrawPct: 0.06 })));
    const w = risk.ruinWhileAlive(dd, () => 1);
    assert.strictEqual(w.probabilityRuinWhileAlive.value, dd.probabilityOfRuin.value);
    assert.strictEqual(w.probabilityRuinWhileAlive.rounded, dd.probabilityOfRuin.rounded);
    assert.strictEqual(w.probabilityRuinWhileAlive.granularity, dd.probabilityOfRuin.granularity);
  });

  test('it refuses a survival function that does not start at one', () => {
    const dd = once('ddToy', () => FIXTURE_REF.drawdownDegenerate());
    assert.throws(
      () => risk.ruinWhileAlive(dd, (t) => 0.9 - t / 100),
      (e) => e.name === 'RiskRefusalError' && /time zero/.test(e.message)
    );
  });

  test('it refuses a survival function outside [0, 1]', () => {
    const dd = once('ddToy', () => FIXTURE_REF.drawdownDegenerate());
    assert.throws(
      () => risk.ruinWhileAlive(dd, (t) => 1 - 2 * t),
      (e) => e.name === 'RiskRefusalError'
    );
  });

  test('it refuses anything that is not a function, rather than assuming immortality', () => {
    const dd = once('ddToy', () => FIXTURE_REF.drawdownDegenerate());
    assert.throws(() => risk.ruinWhileAlive(dd, 0.9), /life\.js/);
  });
});

describe('deterministic scenario band', () => {
  test('the percentiles the prose quotes are the ones the golden measures', () => {
    // The scenarioBand JSDoc says where the default band sits in the simulated
    // distribution, because that is the whole case against captioning three
    // lines "90%". It went on quoting 16th-86th, measured on the old per-period
    // cashflow, after the golden moved to 13.7 / 58.8 / 84.7 — the figure a
    // reader meets first was the one nothing checked.
    const located = golden.cases.find((c) => c.id === 'band-endpoints-located-in-the-simulated-distribution').expect;
    const [lo, mid, hi] = [0, 1, 2].map((i) => located[`cases.${i}.empiricalPercentile`]);
    const source = readFileSync(join(HERE, '..', 'src', 'lib', 'risk.js'), 'utf8');
    const between = (a, b) => source.slice(source.indexOf(a), source.indexOf(b)).replace(/\s*\n\s*\*\s*/g, ' ');
    const bandDoc = between('Three deterministic trajectories', 'export function scenarioBand');
    const span = bandDoc.match(/the (\d+)th to the (\d+)th percentile, with the constant-return line at the (\d+)th: near (\d+)%/);
    assert.ok(span, 'the scenarioBand JSDoc no longer states where the band sits in the distribution');
    assert.deepStrictEqual(
      span.slice(1).map(Number),
      [Math.round(lo), Math.round(hi), Math.round(mid), Math.round(hi - lo)],
      'the scenarioBand JSDoc quotes percentiles the golden does not measure'
    );
    const locateDoc = between('export function scenarioBand', 'export function locateBandInDistribution');
    const example = locateDoc.match(/"the (\d+)th percentile of the modelled distribution"/);
    assert.ok(example, 'the locateBandInDistribution JSDoc no longer gives its worked percentile');
    assert.equal(Number(example[1]), Math.round(lo));
  });

  test('it carries no probability caption, by construction', () => {
    const b = FIXTURE_REF.band();
    assert.equal(b.probabilityCaption, null);
    assert.ok(b.probabilityCaptionNote.includes('no probability'));
    assert.ok(b.symmetryNote.includes('error bar'));
  });

  test('the middle case is never called expected', () => {
    const b = FIXTURE_REF.band();
    assert.equal(b.cases[1].name, 'constant-return');
    const names = JSON.stringify(b.cases.map((c) => c.name));
    assert.ok(!/expected|central/i.test(names), `a case is named misleadingly: ${names}`);
  });

  test('symmetric deltas do not give a symmetric band', () => {
    // Compounding is not linear, so an error bar is the wrong picture.
    const b = risk.scenarioBand({
      central: { returnRate: 0.10, inflationRate: 0.055 },
      pessimistic: { returnDelta: -0.02, inflationDelta: 0 },
      optimistic: { returnDelta: +0.02, inflationDelta: 0 },
      project: projectRealAccumulation,
    });
    const mid = b.cases[1].endpointReal;
    const down = mid - b.cases[0].endpointReal;
    const up = b.cases[2].endpointReal - mid;
    assert.ok(Math.abs(up - down) / mid > 0.02, 'the band should be visibly asymmetric in outcome space');
  });

  test('zero deltas collapse to a line and say so', () => {
    const b = risk.scenarioBand({
      central: { returnRate: 0.10, inflationRate: 0.055 },
      pessimistic: { returnDelta: 0, inflationDelta: 0 },
      optimistic: { returnDelta: 0, inflationDelta: 0 },
      project: projectRealAccumulation,
    });
    assert.equal(b.collapsed, true);
    assert.ok(b.hint.includes('single line'));
  });

  test('a pessimistic case that declines in real terms is allowed, not clamped', () => {
    const b = risk.scenarioBand({
      central: { returnRate: 0.04, inflationRate: 0.08 },
      pessimistic: { returnDelta: -0.03, inflationDelta: 0.04 },
      optimistic: { returnDelta: 0.02, inflationDelta: -0.01 },
      project: ({ returnRate, inflationRate }) =>
        risk.deterministicRealAccumulation({
          startingLumpSum: 1000000, contributionPerPeriod: 0, years: 20,
          stepsPerYear: 12, timing: ARREAR, returnRate, inflationRate,
          // Stated even though the contribution is zero: the fork is not
          // defaultable just because this particular case cannot feel it.
          escalationRate: 0, escalationFrequency: 'per_period',
        }).realTerminal,
    });
    assert.ok(b.cases[0].endpointReal < 1000000, 'a real decline must be representable');
  });

  test('inflation pushed to -100% is refused', () => {
    assert.throws(
      () => risk.scenarioBand({
        central: { returnRate: 0.10, inflationRate: 0.055 },
        pessimistic: { returnDelta: 0, inflationDelta: -1.1 },
        optimistic: { returnDelta: 0, inflationDelta: 0 },
        project: projectRealAccumulation,
      }),
      (e) => e.name === 'RiskRefusalError'
    );
  });
});

describe('the deterministic twin answers the same question as the simulation', () => {
  const detParams = (over = {}) => ({
    contributionPerPeriod: 20000,
    years: 20,
    stepsPerYear: 12,
    timing: ARREAR,
    returnRate: 0.10,
    inflationRate: 0.055,
    escalationRate: null,
    escalationFrequency: 'annual',
    ...over,
  });

  test('the escalation fork must be stated here too, never inferred', () => {
    // The Monte Carlo refuses this fork and the deterministic twin silently
    // defaulted it — to the escalating reading, which is the LARGER of the two
    // answers to the same English sentence by 57.8% in real terms.
    const p = detParams();
    delete p.escalationRate;
    assert.throws(() => risk.deterministicRealAccumulation(p), /two readings/);
    // null is not a default: it is the caller saying "at inflation", and the
    // output says which fork it was given.
    const atInflation = risk.deterministicRealAccumulation(detParams({ escalationRate: null }));
    assert.strictEqual(atInflation.convention.escalationRate, 0.055);
    assert.match(atInflation.convention.escalationBasis, /null/);
    const flat = risk.deterministicRealAccumulation(detParams({ escalationRate: 0 }));
    assert.match(flat.convention.escalationBasis, /explicitly/);
    assert.ok(atInflation.realTerminal > flat.realTerminal * 1.4, 'the fork is worth about half again');
  });

  test('the escalation frequency must be stated, because it is a different cashflow', () => {
    const p = detParams();
    delete p.escalationFrequency;
    assert.throws(() => risk.deterministicRealAccumulation(p), /escalationFrequency must be given explicitly/);
  });

  test('the two escalation frequencies differ by more than a rounding', () => {
    // Proof that the identity below is not vacuous: if these agreed, comparing
    // one against a distribution built on the other would cost nothing.
    const annual = risk.deterministicRealAccumulation(detParams({ escalationFrequency: 'annual' })).realTerminal;
    const perPeriod = risk.deterministicRealAccumulation(detParams({ escalationFrequency: 'per_period' })).realTerminal;
    assert.ok(perPeriod / annual > 1.02, `per-period is only ${perPeriod / annual} of annual`);
  });

  test('at zero volatility the two engines agree to the cent, on the stated cashflow', () => {
    // THE IDENTITY THAT HOLDS THE TWO CONVENTIONS TOGETHER. With no randomness
    // every simulated path is the deterministic projection, so any disagreement
    // is a disagreement about the plan rather than about the arithmetic — which
    // is exactly what a per-period projection compared against an annually
    // escalating simulation was, invisibly, for every band endpoint.
    const mc = risk.runAccumulation(accumulationParams({
      startingLumpSum: 250000,
      volatility: risk.logAnnualSd(0),
      inflationVolatility: 0,
      meanReturn: 0.10,
      meanInflation: 0.055,
      paths: 1000,
      seed: 7,
    }));
    const det = risk.deterministicRealAccumulation(detParams({ startingLumpSum: 250000 }));
    const gap = Math.abs(mc.percentiles.p50 - det.realTerminal);
    assert.ok(gap < 0.01, `the two engines disagree by R${gap} on identical stated inputs`);
    assert.strictEqual(Math.round(mc.percentiles.p50 * 100), Math.round(det.realTerminal * 100));
    // And the same identity for the other timing, so this is not an accident of
    // arrear cashflows.
    const mcAdv = risk.runAccumulation(accumulationParams({
      startingLumpSum: 250000, timing: ADVANCE, volatility: risk.logAnnualSd(0),
      inflationVolatility: 0, meanReturn: 0.10, meanInflation: 0.055, paths: 1000, seed: 7,
    }));
    const detAdv = risk.deterministicRealAccumulation(detParams({ startingLumpSum: 250000, timing: ADVANCE }));
    assert.strictEqual(Math.round(mcAdv.percentiles.p50 * 100), Math.round(detAdv.realTerminal * 100));
  });
});

describe('sequence of returns', () => {
  const base = {
    startingPot: 5000000,
    annualReturns: TEN_YEARS_OF_RETURNS,
    initialAnnualFlow: 350000,
    flowEscalation: 0.06,
  };

  test('with no cashflow every ordering agrees to the cent', () => {
    // The claim the whole demonstration rests on, asserted on integers with no
    // tolerance. Multiplication is commutative; a withdrawal is what breaks it.
    const cents = [risk.ORDER_AS_GIVEN, risk.ORDER_WORST_FIRST, risk.ORDER_BEST_FIRST, risk.ORDER_REVERSED, risk.ORDER_SHUFFLED]
      .map((ordering) => risk.sequenceOfReturns({ ...base, initialAnnualFlow: 0, ordering, seed: 42 }).terminalBalanceCents);
    for (const c of cents) assert.strictEqual(c, cents[0]);
    assert.strictEqual(cents[0], 941882909);
  });

  test('both means are identical across orderings', () => {
    const a = risk.sequenceOfReturns({ ...base, ordering: risk.ORDER_WORST_FIRST });
    const b = risk.sequenceOfReturns({ ...base, ordering: risk.ORDER_BEST_FIRST });
    assert.strictEqual(a.arithmeticMean, b.arithmeticMean);
    // The geometric mean is a function of the multiset and cannot move with the
    // order — as mathematics. In float it moves in the last two bits, because
    // prod(1+r) is evaluated in a different sequence and each multiply rounds.
    // Asserting bit equality here would be asserting something untrue about
    // doubles, so the claim is made at a scale that means something: 1e-15 of a
    // 6.5% rate is a hundred-thousandth of a basis point.
    assert.ok(Math.abs(a.geometricMean - b.geometricMean) < 1e-15);
    // The identity that IS exact is the one the demonstration rests on, and it
    // is asserted on integer cents in the test above, not on a rate.
  });

  test('with a withdrawal the ordering moves the answer by six times', () => {
    const c = risk.compareOrderings(base);
    assert.ok(c.spreadMultiple > 6);
  });

  test('every row reconciles exactly in integer cents', () => {
    // House rule 4, on integers, with no tolerance: opening - flow + growth
    // must equal closing on every row, and growth is derived as the residue so
    // the rounding lands somewhere a reader can see it.
    for (const ordering of [risk.ORDER_AS_GIVEN, risk.ORDER_WORST_FIRST, risk.ORDER_BEST_FIRST]) {
      const r = risk.sequenceOfReturns({ ...base, ordering });
      let opening = 500000000;
      for (const row of r.table) {
        assert.strictEqual(row.openingCents, opening, `${ordering}: row ${row.year} does not open where the last closed`);
        assert.strictEqual(row.openingCents - row.flowCents + row.growthCents, row.closingCents,
          `${ordering}: row ${row.year} does not reconcile`);
        assert.ok(Number.isInteger(row.growthCents));
        opening = row.closingCents;
      }
      assert.strictEqual(r.table.at(-1).closingCents, r.terminalBalanceCents);
    }
  });

  test('a pot that empties stays empty', () => {
    const r = risk.sequenceOfReturns({
      startingPot: 1000000,
      annualReturns: [-0.30, 0.50, 0.50, 0.50],
      initialAnnualFlow: 800000,
      flowEscalation: 0,
      ordering: risk.ORDER_AS_GIVEN,
    });
    assert.equal(r.ruinYear, 2);
    assert.equal(r.terminalBalance, 0);
    assert.equal(r.table.at(-1).closingCents, 0);
  });

  test('for a contributor the lesson runs backwards, and the copy says so', () => {
    const r = risk.sequenceOfReturns({
      ...base, initialAnnualFlow: -350000, ordering: risk.ORDER_WORST_FIRST,
    });
    const best = risk.sequenceOfReturns({
      ...base, initialAnnualFlow: -350000, ordering: risk.ORDER_BEST_FIRST,
    });
    assert.ok(r.terminalBalance > best.terminalBalance, 'bad returns early are GOOD for someone still saving');
    assert.ok(r.lesson.includes('Do not generalise'));
  });

  test('a seeded shuffle reproduces', () => {
    const a = risk.orderReturns(TEN_YEARS_OF_RETURNS, risk.ORDER_SHUFFLED, 20260910);
    const b = risk.orderReturns(TEN_YEARS_OF_RETURNS, risk.ORDER_SHUFFLED, 20260910);
    assert.deepStrictEqual(a, b);
    assert.deepStrictEqual([...a].sort((x, y) => x - y), [...TEN_YEARS_OF_RETURNS].sort((x, y) => x - y));
  });
});

describe('one rounding rule, and no second copy of it', () => {
  test('a count that rounds to zero is a bound, not a zero', () => {
    // One ruin in 10,000 paths is not "0%". The count entry point used to round
    // it onto the 1% grid and hand back exactly that.
    const r = risk.probabilityReport(1, 10000);
    assert.strictEqual(r.rounded, null);
    assert.equal(r.basis, 'rule-of-three');
    assert.ok(r.bound >= r.value);
    assert.ok(r.note.includes('in this model'));
  });

  test('a count that rounds to one is a bound too', () => {
    const r = risk.probabilityReport(9999, 10000);
    assert.strictEqual(r.rounded, null);
    assert.equal(r.basis, 'rule-of-three');
    assert.ok(r.bound <= r.value);
  });

  test('the refusal branch is reachable, and refuses', () => {
    // It was not. probabilityReport computes its own binomial standard error,
    // and requirePaths rejects everything under 1,000 paths, where twice that
    // error cannot exceed 5% — so the third part of the documented three-part
    // rule could never fire. An injected standard error reaches it.
    const r = risk.probabilityReportFromEstimate({
      value: 0.5, standardError: 0.03, paths: 10000, basis: 'survival-weighted sample mean',
    });
    assert.equal(r.reportable, false);
    assert.equal(r.basis, 'refused');
    assert.strictEqual(r.rounded, null);
    assert.strictEqual(r.granularity, null);
  });

  test('the injected rule agrees with the counted one on the same numbers', () => {
    // If these two ever disagree, one of them has grown its own rounding rule.
    for (const [count, paths] of [[6500, 10000], [650, 1000], [2700, 10000], [4784, 10000]]) {
      const counted = risk.probabilityReport(count, paths);
      const injected = risk.probabilityReportFromEstimate({
        value: count / paths,
        standardError: risk.binomialStandardError(count / paths, paths),
        paths,
        basis: 'binomial',
      });
      assert.deepStrictEqual(injected, counted, `${count}/${paths} rounds two different ways`);
    }
  });

  test('it refuses a basis it cannot name', () => {
    assert.throws(
      () => risk.probabilityReportFromEstimate({ value: 0.5, standardError: 0.001, paths: 10000 }),
      TypeError
    );
  });
});

// ── Layer 3: refusals ───────────────────────────────────────────────────────

describe('it refuses rather than guessing', () => {
  test('fewer than 1000 paths is refused, with no override', () => {
    assert.throws(
      () => risk.runAccumulation(accumulationParams({ paths: 999 })),
      (e) => e.name === 'RiskRefusalError' && /too few/.test(e.message)
    );
  });

  test('the escalation fork must be stated, never inferred', () => {
    // The single most expensive misreading in this area: "R20,000 a month" has
    // two meanings that differ by 57.8% in real terms.
    const p = accumulationParams();
    delete p.escalateContributions;
    assert.throws(() => risk.runAccumulation(p), /two readings/);
  });

  test('timing must be stated, never defaulted', () => {
    const p = accumulationParams();
    delete p.timing;
    assert.throws(() => risk.runAccumulation(p), /timing must be given explicitly/);
    assert.throws(
      () => risk.deterministicRealAccumulation({
        contributionPerPeriod: 1000, years: 10, stepsPerYear: 12, returnRate: 0.1, inflationRate: 0.05,
      }),
      /timing must be given explicitly/
    );
  });

test('the inflation floor must be stated, never defaulted', () => {
    // It is a claim about the world — the worst annual deflation this model may
    // draw — and it used to be a -0.20 constant in a file whose own header says
    // nothing here hardcodes an assumption about the future.
    const p = accumulationParams();
    delete p.inflationFloor;
    assert.throws(() => risk.runAccumulation(p), /inflationFloor must be given explicitly/);
    const d = drawdownParams();
    delete d.inflationFloor;
    assert.throws(() => risk.runDrawdown(d), /inflationFloor must be given explicitly/);
    // And it is a LOWER bound, so it cannot be a positive number.
    assert.throws(() => risk.runAccumulation(accumulationParams({ inflationFloor: 0.02 })), RangeError);
  });

  test('a run that would exhaust the generator is refused, not wrapped', () => {
    assert.throws(
      () => risk.createAccumulationRun(accumulationParams({ paths: 50000000, years: 60 })),
      (e) => e.name === 'RiskRefusalError' && /wrap/.test(e.message)
    );
  });

  test('a seed outside uint32 is rejected', () => {
    assert.throws(() => risk.mulberry32(-1), RangeError);
    assert.throws(() => risk.mulberry32(2 ** 32), RangeError);
    assert.throws(() => risk.mulberry32(1.5), RangeError);
  });

  test('a negative volatility is rejected', () => {
    assert.throws(() => risk.logAnnualSd(-0.01), RangeError);
    assert.throws(() => risk.simpleAnnualSd(-0.01), RangeError);
  });

  test('a percentile of an empty sample is refused', () => {
    assert.throws(() => risk.percentileFromSorted([], 0.5), (e) => e.name === 'RiskRefusalError');
  });

  test('every refusal reason is a sentence, not a code', () => {
    // A typed error the UI cannot render is a stack trace with extra steps.
    const thrown = [];
    const tryIt = (f) => { try { f(); } catch (e) { thrown.push(e); } };
    tryIt(() => risk.runAccumulation(accumulationParams({ paths: 10 })));
    tryIt(() => risk.percentileFromSorted([], 0.5));
    tryIt(() => risk.probabilityReport(1, 10));
    assert.equal(thrown.length, 3);
    for (const e of thrown) {
      assert.equal(e.name, 'RiskRefusalError');
      assert.ok(e.reason.length > 40, `terse refusal: ${e.reason}`);
      assert.ok(/[a-z] [a-z]/.test(e.reason), 'a refusal should read as prose');
      assert.equal(typeof e.detail, 'object');
    }
  });
});

// ── Purity ──────────────────────────────────────────────────────────────────

describe('the module is pure', () => {
  const source = readFileSync(join(HERE, '..', 'src', 'lib', 'risk.js'), 'utf8');

  test('it touches no host, no clock and no platform randomness', () => {
    // Randomness comes from a seed the caller supplies and the UI shows; time
    // comes in as a number of years. That is what makes a permalink reproduce
    // its own percentiles.
    for (const forbidden of [
      'Math.random', 'Date.now', 'new Date', 'performance.now',
      'localStorage', 'sessionStorage', 'window.', 'globalThis',
      'fetch(', 'XMLHttpRequest', 'require(', 'document.',
    ]) {
      assert.ok(!source.includes(forbidden), `src/lib/risk.js contains "${forbidden}"`);
    }
    // Matched as code rather than as a substring: the prose in this module
    // contains the phrase "return process", and a naive search for "process."
    // flagged a comment. A purity check that cries wolf gets weakened.
    assert.ok(!/process\.(env|argv|exit|hrtime|stdout|stderr|cwd)/.test(source), 'risk.js reaches into the host process');
  });

  test('it hardcodes no assumption about the future', () => {
    // A mean return, a volatility or an inflation rate baked into a formula
    // module is a number nobody can edit and nobody sourced. They belong in
    // assumptions.js with an as-of marker.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // `inflationFloor` is on this list because it was NOT, and a -0.20 lived in
    // the constants block for exactly that reason: the worst deflation the model
    // may draw is a claim about the world, not a property of the method.
    // The `-?` is load-bearing — the old pattern could not have caught it, since
    // the number it was guarding against starts with a minus sign.
    for (const name of ['meanReturn', 'volatility', 'meanInflation', 'inflationVolatility', 'inflationFloor']) {
      const defaulted = new RegExp(`${name}\\s*=\\s*-?[0-9]`);
      assert.ok(!defaulted.test(code), `${name} has a hardcoded default in risk.js`);
    }
  });

  test('the same inputs give the same outputs, twice', () => {
    const a = risk.runDrawdown(drawdownParams({ paths: 1000 }));
    const b = risk.runDrawdown(drawdownParams({ paths: 1000 }));
    assert.deepStrictEqual(a.percentiles, b.percentiles);
    assert.strictEqual(a.ruinCount, b.ruinCount);
  });
});
