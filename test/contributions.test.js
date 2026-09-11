// Tests for src/lib/contributions.js — the accumulation engine.
//
// Three kinds of test, in descending order of how much they are worth:
//
//   1. GOLDENS from test/golden/contributions.json, every one of them anchored
//      to a worked example in the spec files or to arithmetic written out in
//      the `source` field. A golden produced by running the module under test
//      is a snapshot of whatever it does today, bug included, so the metadata
//      test below rejects any source that describes itself.
//   2. IDENTITIES — the closed forms against a brute-force summation, the two
//      independent routes to today's money, the exact integer reconciliation of
//      the path and the decomposition. These catch the errors a golden cannot,
//      because they hold for every input rather than for one.
//   3. REFUSALS — the inputs the module declines to answer. Each of these is a
//      question the module could give a plausible number for, which is exactly
//      why it must not.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import * as C from '../src/lib/contributions.js';
import { annualEffective, annualNominal, perPeriod, netOfFee } from '../src/lib/rates.js';
import { annuityFvFactor, accumulationFactor } from '../src/lib/tvm.js';

const MODULE_PATH = fileURLToPath(new URL('../src/lib/contributions.js', import.meta.url));
const GOLDEN = JSON.parse(readFileSync(new URL('./golden/contributions.json', import.meta.url), 'utf8'));

// The nine-percent, five-and-a-half-percent, twenty-year, R20,000-a-month case
// the whole app exists to answer.
const HEADLINE = {
  contribution: 20000,
  termYears: 20,
  periodsPerYear: 12,
  grossReturn: annualEffective(0.09),
  inflation: 0.055,
  timing: C.ARREAR,
};

// ---------------------------------------------------------------------------
// Golden harness
// ---------------------------------------------------------------------------

/** Tagged rates cannot be literals in JSON, so the golden names the constructor. */
function rehydrate(value) {
  if (Array.isArray(value)) return value.map(rehydrate);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === 'annualEffective') return annualEffective(value.annualEffective);
    if (keys.length === 1 && keys[0] === 'annualNominal') return annualNominal(...value.annualNominal);
    const out = {};
    for (const k of keys) out[k] = rehydrate(value[k]);
    return out;
  }
  return value;
}

function at(obj, path) {
  return path.split('.').reduce((acc, key) => (acc === undefined || acc === null ? acc : acc[key]), obj);
}

test('golden metadata is honest and complete', () => {
  // A source that points at the thing being tested proves nothing. The rule is
  // worth enforcing mechanically because it is so easy to break under deadline.
  const selfReferential = /our output|this code|the app|observed/i;
  const seenIds = new Set();
  for (const g of GOLDEN) {
    for (const field of ['id', 'fn', 'args', 'expect', 'tol', 'unit', 'source', 'note']) {
      assert.ok(field in g, `golden ${g.id}: missing '${field}'`);
    }
    assert.ok(!seenIds.has(g.id), `duplicate golden id ${g.id}`);
    seenIds.add(g.id);
    assert.ok(typeof C[g.fn] === 'function', `golden ${g.id}: ${g.fn} is not an exported function`);
    assert.ok(!selfReferential.test(g.source), `golden ${g.id}: source is self-referential`);
    assert.ok(g.source.length > 60, `golden ${g.id}: source is too thin to check`);
  }

  // Every public function carries at least one worked example.
  const publicFns = Object.keys(C).filter((k) => typeof C[k] === 'function' && !/Error$/.test(k));
  const covered = new Set(GOLDEN.map((g) => g.fn));
  for (const fn of publicFns) {
    assert.ok(covered.has(fn), `no golden covers the exported function ${fn}`);
  }
});

for (const g of GOLDEN) {
  test(`golden: ${g.id}`, () => {
    const args = rehydrate(g.args);
    if (g.expect.throws) {
      assert.throws(() => C[g.fn](args), (err) => {
        assert.equal(err.name, g.expect.throws, `expected ${g.expect.throws}, got ${err.name}`);
        // The message is rendered to a person, so it has to read like one.
        assert.ok(err.message.length > 40, 'a refusal must carry a plain-English reason');
        return true;
      });
      return;
    }
    const got = C[g.fn](args);
    for (const [path, expected] of Object.entries(g.expect)) {
      const actual = at(got, path);
      if (typeof expected === 'number') {
        assert.ok(
          Number.isFinite(actual),
          `${g.id}: ${path} is ${actual}, expected a finite number near ${expected}`
        );
        assert.ok(
          Math.abs(actual - expected) <= g.tol,
          `${g.id}: ${path} = ${actual}, expected ${expected} +/- ${g.tol} ${g.unit}`
        );
      } else {
        assert.equal(actual, expected, `${g.id}: ${path}`);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Purity — src/lib may not touch the outside world
// ---------------------------------------------------------------------------

test('the module is pure: no browser, no clock, no randomness', () => {
  const src = readFileSync(MODULE_PATH, 'utf8');
  const forbidden = [
    /\bdocument\b/,
    /\bwindow\b/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bfetch\s*\(/,
    /\bnew Date\b/,
    /\bDate\.now\b/,
    /Math\.random/,
    /\bprocess\./,
    /\brequire\s*\(/,
  ];
  for (const pattern of forbidden) {
    assert.ok(!pattern.test(src), `src/lib/contributions.js matches ${pattern} — src/lib must stay pure`);
  }
  // Same inputs, same cents, twice. Trivially true given the above, and it is
  // the property the purity rule exists to protect.
  const a = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL });
  const b = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL });
  assert.equal(a.todaysMoneyCents, b.todaysMoneyCents);
});

test('every money field crossing the boundary is an integer number of cents', () => {
  const results = [
    C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, openingBalance: 500000, annualFee: 0.015 }),
    C.contributionFork({ ...HEADLINE, escalationFrequency: C.ANNUAL_STEPS }),
    C.accumulationPath({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL }),
    C.decomposeOutcome({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, annualFee: 0.015 }),
    C.requiredContribution({
      ...HEADLINE,
      contribution: undefined, // it is the answer; supplying one is refused
      cashflow: C.LEVEL_NOMINAL,
      target: 5000000,
      targetBasis: C.TARGET_TODAYS_MONEY,
    }),
  ];
  const walk = (node, path) => {
    if (Array.isArray(node)) return node.forEach((v, k) => walk(v, `${path}[${k}]`));
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (/Cents$/.test(k)) {
          const values = Array.isArray(v) ? v : [v];
          values.forEach((x, idx) => assert.ok(
            Number.isInteger(x),
            `${path}.${k}${Array.isArray(v) ? `[${idx}]` : ''} = ${x} is not an integer number of cents`
          ));
        }
        walk(v, `${path}.${k}`);
      }
    }
  };
  results.forEach((r, k) => walk(r, `result[${k}]`));
});

// ---------------------------------------------------------------------------
// The closed forms, against a brute-force summation
// ---------------------------------------------------------------------------

/**
 * Independent implementation: add up every payment, one at a time, with its own
 * accumulation factor. Slow, obviously correct, and it shares no algebra with
 * the closed forms it is checking.
 */
function bruteForce({ openingBalance = 0, first, escalation = 0, frequency, n, periodsPerYear, i, timing }) {
  let total = openingBalance * Math.pow(1 + i, n);
  for (let t = 1; t <= n; t++) {
    const steps = escalation === 0
      ? 0
      : (frequency === C.PERIODIC_STEPS ? t - 1 : Math.floor((t - 1) / periodsPerYear));
    const payment = first * Math.pow(1 + escalation, steps);
    const growthPeriods = timing === C.ADVANCE ? n - t + 1 : n - t;
    total += payment * Math.pow(1 + i, growthPeriods);
  }
  return total;
}

test('closed forms match a payment-by-payment summation, every shape and timing', () => {
  const i = perPeriod(annualEffective(0.09), 12);
  const monthlyStep = perPeriod(annualEffective(0.055), 12);
  const cases = [
    {
      name: 'level, arrear, with an opening balance, part-year term',
      input: { contribution: 1000, cashflow: C.LEVEL_NOMINAL, openingBalance: 5000, termYears: 2.5 },
      brute: { first: 1000, openingBalance: 5000, n: 30, timing: C.ARREAR },
    },
    {
      name: 'annual steps, arrear, part-year term (the last stub year does NOT step)',
      input: {
        contribution: 1000,
        cashflow: C.ESCALATING,
        escalation: 0.1,
        escalationFrequency: C.ANNUAL_STEPS,
        termYears: 2.5,
      },
      brute: { first: 1000, escalation: 0.1, frequency: C.ANNUAL_STEPS, n: 30, timing: C.ARREAR },
    },
    {
      name: 'annual steps, advance',
      input: {
        contribution: 1000,
        cashflow: C.ESCALATING,
        escalation: 0.1,
        escalationFrequency: C.ANNUAL_STEPS,
        termYears: 2.5,
        timing: C.ADVANCE,
      },
      brute: { first: 1000, escalation: 0.1, frequency: C.ANNUAL_STEPS, n: 30, timing: C.ADVANCE },
    },
    {
      name: 'periodic steps, advance, 20 years with an opening balance',
      input: {
        contribution: 20000,
        cashflow: C.ESCALATING,
        escalation: 0.055,
        escalationFrequency: C.PERIODIC_STEPS,
        termYears: 20,
        timing: C.ADVANCE,
        openingBalance: 250000,
      },
      brute: {
        first: 20000,
        openingBalance: 250000,
        escalation: monthlyStep,
        frequency: C.PERIODIC_STEPS,
        n: 240,
        timing: C.ADVANCE,
      },
    },
  ];

  for (const c of cases) {
    const got = C.accumulate({ ...HEADLINE, ...c.input });
    const want = bruteForce({ periodsPerYear: 12, i, timing: C.ARREAR, ...c.brute });
    assert.ok(
      Math.abs(got.exact.nominal - want) / want < 1e-12,
      `${c.name}: closed form ${got.exact.nominal} vs summation ${want}`
    );
  }
});

// ---------------------------------------------------------------------------
// Correction (e): the escalation index convention
// ---------------------------------------------------------------------------

test('the first payment is exactly P, whatever the timing or the step frequency', () => {
  for (const timing of [C.ARREAR, C.ADVANCE]) {
    for (const frequency of [C.ANNUAL_STEPS, C.PERIODIC_STEPS]) {
      const r = C.accumulate({
        ...HEADLINE,
        timing,
        cashflow: C.ESCALATING,
        escalation: 0.1,
        escalationFrequency: frequency,
      });
      assert.equal(r.contributions.firstCents, 2000000, `${timing}/${frequency}: first payment moved`);
    }
  }
});

test('timing moves WHEN a payment lands, never WHICH escalation step it carries', () => {
  const shared = {
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.055,
    escalationFrequency: C.ANNUAL_STEPS,
  };
  const arrear = C.accumulate({ ...shared, timing: C.ARREAR });
  const advance = C.accumulate({ ...shared, timing: C.ADVANCE });
  // Identical payment amounts; only the growth differs, by one period.
  assert.equal(arrear.contributions.firstCents, advance.contributions.firstCents);
  assert.equal(arrear.contributions.finalCents, advance.contributions.finalCents);
  assert.equal(arrear.contributions.totalNominalCents, advance.contributions.totalNominalCents);
  const i = arrear.rates.netPeriodRate;
  assert.ok(Math.abs(advance.exact.nominal / arrear.exact.nominal - (1 + i)) < 1e-12);
});

test('under annual steps the 20th policy year pays P*(1+g)^19, not ^20 and not ^239', () => {
  const r = C.accumulate({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.055,
    escalationFrequency: C.ANNUAL_STEPS,
  });
  assert.equal(r.contributions.finalCents, Math.round(20000 * Math.pow(1.055, 19) * 100));
  assert.notEqual(r.contributions.finalCents, Math.round(20000 * Math.pow(1.055, 20) * 100));
});

test('escalating at exactly CPI, per period, is a level stream in today\'s money', () => {
  // The whole point of the index convention: payment t deflated to its own date
  // is P/(1+pi_m) for every t under arrear timing, and exactly P under advance,
  // because an advance payment in period 1 lands at time zero.
  const inflation = 0.055;
  const monthly = perPeriod(annualEffective(inflation), 12);
  const arrear = C.accumulate({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: inflation,
    escalationFrequency: C.PERIODIC_STEPS,
  });
  assert.ok(Math.abs(arrear.exact.realValueOfFinal - 20000 / (1 + monthly)) < 1e-6);

  const advance = C.accumulate({
    ...HEADLINE,
    timing: C.ADVANCE,
    cashflow: C.ESCALATING,
    escalation: inflation,
    escalationFrequency: C.PERIODIC_STEPS,
  });
  assert.ok(Math.abs(advance.exact.realValueOfFinal - 20000) < 1e-6);
});

test('the two routes to today\'s money agree — and only with the (1+g) divisor', () => {
  // Route 1: accumulate nominally, deflate the whole pot at the end.
  // Route 2: the spec's real-rate route — P/(1+g_m) accumulated at the exact
  // real rate. They agree ONLY when the escalation is per-period and exactly
  // CPI, which is why the test states that condition rather than assuming it.
  const inflation = 0.055;
  const n = 240;
  const monthlyCpi = perPeriod(annualEffective(inflation), 12);
  const i = perPeriod(annualEffective(0.09), 12);
  const realRate = (1 + i) / (1 + monthlyCpi) - 1;

  const route1 = C.accumulate({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: inflation,
    escalationFrequency: C.PERIODIC_STEPS,
  }).exact.todaysMoney;
  const route2 = (20000 / (1 + monthlyCpi)) * annuityFvFactor(realRate, n, C.ARREAR);
  assert.ok(
    Math.abs(route1 - route2) / route2 < 1e-9,
    `deflated route ${route1} vs real-rate route ${route2}`
  );

  // Drop the divisor and the two routes disagree by exactly one month of CPI —
  // 0.447%, small enough to be argued away and large enough to be wrong.
  const withoutDivisor = 20000 * annuityFvFactor(realRate, n, C.ARREAR);
  const relativeGap = withoutDivisor / route2 - 1;
  assert.ok(Math.abs(relativeGap - monthlyCpi) < 1e-12);

  // Under ADVANCE the divisor genuinely is not there: the first payment lands
  // at time zero and is worth its full face value today.
  const advance1 = C.accumulate({
    ...HEADLINE,
    timing: C.ADVANCE,
    cashflow: C.ESCALATING,
    escalation: inflation,
    escalationFrequency: C.PERIODIC_STEPS,
  }).exact.todaysMoney;
  const advance2 = 20000 * annuityFvFactor(realRate, n, C.ADVANCE);
  assert.ok(Math.abs(advance1 - advance2) / advance2 < 1e-9);
});

test('annual steps land 2.457% below periodic steps at the same annual escalation', () => {
  const shared = { ...HEADLINE, cashflow: C.ESCALATING, escalation: 0.055 };
  const annual = C.accumulate({ ...shared, escalationFrequency: C.ANNUAL_STEPS });
  const periodic = C.accumulate({ ...shared, escalationFrequency: C.PERIODIC_STEPS });
  const gapPct = (periodic.exact.nominal / annual.exact.nominal - 1) * 100;
  assert.ok(Math.abs(gapPct - 2.457) < 0.001, `gap was ${gapPct}%`);
  assert.equal(periodic.nominalCents - annual.nominalCents, 47109348); // R471,093.48
});

test('an annual escalation converts to a monthly step geometrically, not by dividing by twelve', () => {
  const r = C.accumulate({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.055,
    escalationFrequency: C.PERIODIC_STEPS,
  });
  assert.ok(Math.abs(r.reading.escalationPerStep - (Math.pow(1.055, 1 / 12) - 1)) < 1e-15);
  assert.ok(Math.abs(r.reading.escalationPerStep - 0.055 / 12) > 1e-4);
});

// ---------------------------------------------------------------------------
// Correction (d): the fork is named by cashflow, and both legs are returned
// ---------------------------------------------------------------------------

test('the fork returns both readings, named by cashflow, differing by more than 50%', () => {
  const fork = C.contributionFork({ ...HEADLINE, escalationFrequency: C.ANNUAL_STEPS });
  assert.equal(fork.levelNominal.reading.shape, C.LEVEL_NOMINAL);
  assert.equal(fork.inflationLinked.reading.shape, C.ESCALATING);
  assert.equal(fork.inflationLinked.reading.tracksInflation, true);
  assert.ok(fork.difference.todaysMoneyPct > 50);

  // Each leg is the same thing an explicit call produces — the fork composes,
  // it does not re-derive.
  const explicitLevel = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL });
  const explicitLinked = C.accumulate({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.055,
    escalationFrequency: C.ANNUAL_STEPS,
  });
  assert.equal(fork.levelNominal.todaysMoneyCents, explicitLevel.todaysMoneyCents);
  assert.equal(fork.inflationLinked.todaysMoneyCents, explicitLinked.todaysMoneyCents);
  assert.equal(
    fork.difference.todaysMoneyCents,
    explicitLinked.todaysMoneyCents - explicitLevel.todaysMoneyCents
  );
});

test('the level-nominal reading exposes what the last contribution actually buys', () => {
  const r = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL });
  // R20,000 in month 240 is R6,854.58 of today's money at 5.5% CPI. This is the
  // number that makes a person turn escalation on, so it is a first-class field.
  assert.equal(r.contributions.realValueOfFinalCents, 685458);
  assert.equal(r.contributions.finalCents, 2000000);
});

// ---------------------------------------------------------------------------
// Correction (a): fees are netted annually, then converted
// ---------------------------------------------------------------------------

test('the fee is netted off the annual rate, and the wrong order is visibly different', () => {
  const fee = 0.015;
  const r = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, annualFee: fee });
  assert.ok(Math.abs(r.rates.netAnnualEffective - netOfFee(0.09, fee)) < 1e-15);
  assert.ok(Math.abs(r.rates.netAnnualEffective - (1.09 * 0.985 - 1)) < 1e-15);
  assert.equal(r.rates.feeLevyBasis, 'annual_on_assets');

  // The other convention — f/12 levied against each monthly rate — flatters the
  // outcome by R13,525.11 over 20 years.
  const iGross = perPeriod(annualEffective(0.09), 12);
  const monthlyAccrual = (1 + iGross) * (1 - fee / 12) - 1;
  const monthlyAccrualFv = 20000 * annuityFvFactor(monthlyAccrual, 240, C.ARREAR);
  assert.ok(monthlyAccrualFv > r.exact.nominal, 'monthly accrual should flatter, not penalise');
  assert.ok(
    Math.abs(monthlyAccrualFv - r.exact.nominal - 13525.11) < 0.02,
    `gap was ${monthlyAccrualFv - r.exact.nominal}`
  );
});

test('the monthly fee accrual is a convention, not a units error, and the size says so', () => {
  // REGRESSION (defect: the justification was arithmetically false). The module
  // and the golden both said (1+i)(1-f/12)-1 "charges a twelfth of the annual
  // fee against a full year of growth: the units do not match". It does not: it
  // charges a twelfth of the fee against one MONTH of growth, twelve times a
  // year. The stated reason implied a 12.5bp annual levy against 150bp — a
  // factor of twelve. The truth is two orders of magnitude smaller, and it is
  // the compounding of the fee itself.
  const fee = 0.015;
  const monthlyAccrualAnnualFactor = Math.pow(1 - fee / 12, 12);
  assert.ok(Math.abs(monthlyAccrualAnnualFactor - 0.985102696518583) < 1e-15);
  assert.ok(Math.abs((1 - fee) - 0.985) < 1e-15);

  // What the discredited explanation implied, and how far off it is.
  const impliedByTheOldComment = 1 - fee / 12; // 0.99875, a 12.5bp levy
  assert.ok(Math.abs(impliedByTheOldComment - 0.99875) < 1e-15);
  assert.ok(
    monthlyAccrualAnnualFactor < impliedByTheOldComment - 0.013,
    'the monthly form charges nearly the whole fee, not a twelfth of it'
  );

  // The real gap: 0.0104% a year in the saver's favour, 1.4897% charged against
  // 1.5% quoted. Nothing near a factor of twelve.
  const ratio = monthlyAccrualAnnualFactor / (1 - fee);
  assert.ok(Math.abs(ratio - 1.0001042604249573) < 1e-12, `ratio ${ratio}`);
  assert.ok(Math.abs((1 - monthlyAccrualAnnualFactor) - 0.014897303481417) < 1e-12);

  // And the claim is not restated anywhere the user or the next maintainer can
  // read it back: not in the source, and not in the note shipped in the result.
  const src = readFileSync(MODULE_PATH, 'utf8');
  const note = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, annualFee: fee })
    .rates.feeLevyNote;
  for (const claim of [/dimensionally wrong/, /the units do not match/, /against a full year of growth/]) {
    assert.ok(!claim.test(note), `the shipped fee note still says ${claim}`);
    // The module may name the retired wording in the note explaining why it is
    // retired; it may not assert it. Only the assertion form is checked here.
    const asAssertion = new RegExp(`charges [^.]*${claim.source}`);
    assert.ok(!asAssertion.test(src), `src still asserts ${claim}`);
  }
  const golden = GOLDEN.find((g) => g.id === 'accum-fee-netted-annually');
  for (const claim of [/dimensionally wrong/, /the units do not match/]) {
    assert.ok(!claim.test(golden.source), `golden source still says ${claim}`);
  }
  // The golden's source must instead carry the real, checkable comparison.
  assert.match(golden.source, /0\.985102696518583/);
});

test('the fee drag number is a ratio of accumulation factors and says so', () => {
  const d = C.decomposeOutcome({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, annualFee: 0.015 });
  const n = 240;
  const gross = accumulationFactor(perPeriod(annualEffective(0.09), 12), n);
  const net = accumulationFactor(perPeriod(annualEffective(netOfFee(0.09, 0.015)), 12), n);
  assert.ok(Math.abs(d.fee.dragFactor - gross / net) < 1e-12);
  // The same figure computed annually, because that equivalence is the claim.
  assert.ok(Math.abs(d.fee.dragFactor - Math.pow(1.09 / (1 + netOfFee(0.09, 0.015)), 20)) < 1e-12);
  assert.match(d.fee.dragFactorFormula, /\(1\+r\)\^n \/ \(1\+r_net\)\^n/);
  // It must not be dressed up as a statement about markets or products.
  assert.match(d.fee.note, /not a claim about what any fund charges/);
});

test('a zero fee leaves the gross and net answers identical', () => {
  const a = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, annualFee: 0 });
  const d = C.decomposeOutcome({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, annualFee: 0 });
  assert.equal(d.parts.feeDragCents, 0);
  assert.equal(d.grossOfFeeOutcomeCents, a.nominalCents);
  assert.equal(d.fee.dragFactor, 1);
});

// ---------------------------------------------------------------------------
// Rule 4: schedules reconcile exactly, on integers, with no tolerance
// ---------------------------------------------------------------------------

test('the path reconciles to the cent, row by row and in total', () => {
  const path = C.accumulationPath({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.055,
    escalationFrequency: C.ANNUAL_STEPS,
    openingBalance: 500000,
    annualFee: 0.0125,
  });

  let previousClosing = path.reconciliation.openingCents;
  let contributions = 0;
  let growth = 0;
  for (const row of path.rows) {
    assert.strictEqual(row.openingCents, previousClosing, `year ${row.year}: rows are not chained`);
    assert.strictEqual(
      row.openingCents + row.contributionsCents + row.growthNetOfFeeCents,
      row.closingCents,
      `year ${row.year}: row does not balance`
    );
    contributions += row.contributionsCents;
    growth += row.growthNetOfFeeCents;
    previousClosing = row.closingCents;
  }
  assert.strictEqual(contributions, path.reconciliation.totalContributionsCents);
  assert.strictEqual(growth, path.reconciliation.totalGrowthNetOfFeeCents);
  assert.strictEqual(
    path.reconciliation.openingCents + contributions + growth,
    path.reconciliation.closingCents
  );
  // The path's closing balance IS the headline, not something near it.
  assert.strictEqual(path.reconciliation.closingCents, path.summary.nominalCents);
  assert.strictEqual(contributions, path.summary.contributions.totalNominalCents);

  // No row is labelled as absorbing a rounding residue, because there is none
  // to absorb: the contribution column telescopes to the total exactly. The
  // fields that used to say otherwise are gone rather than left reading true.
  const last = path.rows[path.rows.length - 1];
  assert.equal('absorbsResidue' in last, false);
  assert.equal('residueCents' in last, false);
});

test('the contribution column telescopes to the total on every shape, with no residue to sweep', () => {
  // REGRESSION (defect: dead residue sweep). The old code carried
  // `absorbsResidue`/`residueCents` and a sweep that adjusted the final row —
  // machinery that could never fire, because each row is
  // toCents(contributedTo(k)) - toCents(contributedTo(k-1)) and the marks end
  // at n. It presented a reconciliation mechanism that had never run. The
  // identity is now asserted inside accumulationPath(); this sweeps the input
  // space to show it holds, and that the columns reconcile on integers.
  let checked = 0;
  for (const escalation of [0, 0.03, 0.055, 0.1234]) {
    for (const termYears of [0.5, 1, 2.5, 20]) {
      for (const escalationFrequency of [C.ANNUAL_STEPS, C.PERIODIC_STEPS]) {
        for (const contribution of [1234.567, 7777.77, 20000]) {
          for (const timing of [C.ARREAR, C.ADVANCE]) {
            const shape = escalation === 0
              ? { cashflow: C.LEVEL_NOMINAL }
              : { cashflow: C.ESCALATING, escalation, escalationFrequency };
            const path = C.accumulationPath({
              ...HEADLINE,
              ...shape,
              contribution,
              termYears,
              timing,
              openingBalance: 123456.78,
              annualFee: 0.0137,
            });
            checked++;
            const summed = path.rows.reduce((a, r) => a + r.contributionsCents, 0);
            assert.strictEqual(
              summed,
              path.summary.contributions.totalNominalCents,
              `${escalation}/${termYears}y/${escalationFrequency}/${contribution}/${timing}`
            );
            for (const row of path.rows) {
              assert.strictEqual('residueCents' in row, false);
              assert.strictEqual(
                row.openingCents + row.contributionsCents + row.growthNetOfFeeCents,
                row.closingCents
              );
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 192);
});

test('the path carries a nominal and a real series of the same length', () => {
  const path = C.accumulationPath({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL });
  assert.equal(path.series.years.length, path.rows.length + 1);
  assert.equal(path.series.nominalCents.length, path.series.todaysMoneyCents.length);
  assert.equal(path.series.years[0], 0);
  assert.equal(path.series.nominalCents[0], 0);
  // Real is below nominal everywhere except at time zero, where they coincide.
  assert.equal(path.series.todaysMoneyCents[0], path.series.nominalCents[0]);
  for (let k = 1; k < path.series.years.length; k++) {
    assert.ok(path.series.todaysMoneyCents[k] < path.series.nominalCents[k]);
  }
  assert.equal(path.series.todaysMoneyCents[20], path.summary.todaysMoneyCents);
});

test('the decomposition sums exactly, on integers', () => {
  const d = C.decomposeOutcome({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.06,
    escalationFrequency: C.PERIODIC_STEPS,
    openingBalance: 750000,
    annualFee: 0.0175,
  });
  const { openingBalanceCents, contributionsCents, growthNetOfFeeCents, feeDragCents } = d.parts;
  assert.strictEqual(
    openingBalanceCents + contributionsCents + growthNetOfFeeCents + feeDragCents,
    d.grossOfFeeOutcomeCents
  );
  assert.strictEqual(d.grossOfFeeOutcomeCents - feeDragCents, d.nominalCents);
  assert.strictEqual(d.nominalCents - d.inflationLossCents, d.todaysMoneyCents);
  assert.equal(d.headline, 'todaysMoneyCents');
});

// ---------------------------------------------------------------------------
// The inversions
// ---------------------------------------------------------------------------

test('the required contribution rounds up, and the rounded figure clears the target', () => {
  const target = 5000000;
  const r = C.requiredContribution({
    ...HEADLINE,
    contribution: undefined,
    cashflow: C.LEVEL_NOMINAL,
    target,
    targetBasis: C.TARGET_TODAYS_MONEY,
  });
  assert.ok(r.requiredFirstCents >= Math.floor(r.exact.firstPayment * 100));
  assert.ok(r.requiredFirstCents / 100 >= r.exact.firstPayment);
  assert.ok(r.requiredFirstWholeRandCents >= r.requiredFirstCents);
  assert.ok(r.achievedCents >= r.target.nominalCents, 'the rounded contribution must not undershoot');
  // A today's-money target is inflated to maturity before anything else happens.
  assert.equal(r.target.nominalCents, Math.round(target * Math.pow(1.055, 20) * 100));
});

test('the whole-rand ceiling never lands below the cent ceiling', () => {
  // REGRESSION (defect: two epsilons in the same units, a hundredfold apart).
  // requiredFirstCents used ceilCents, whose tolerance is 1e-9 CENTS;
  // requiredFirstWholeRandCents rounded the raw float with a tolerance of 1e-9
  // RANDS. Any exact figure between 1e-11 and 1e-9 rands above a whole rand
  // fell in the gap: the cent column ceiled up, the rand column did not, and
  // the "rounded up so it cannot miss" promise failed on the rand column.
  //
  // This target is one such figure. It is the ULP just above 20000 x
  // s(240, 1.09^(1/12)-1), the point where the exact answer crosses R20,000.
  const base = {
    ...HEADLINE,
    contribution: undefined,
    cashflow: C.LEVEL_NOMINAL,
    targetBasis: C.TARGET_NOMINAL,
  };
  const r = C.requiredContribution({ ...base, target: 12777034.041110268 });
  assert.ok(
    r.exact.firstPayment > 20000 && r.exact.firstPayment - 20000 < 1e-9,
    `the counterexample needs an exact figure a hair above a whole rand, got ${r.exact.firstPayment}`
  );
  assert.strictEqual(r.requiredFirstCents, 2000001);
  assert.strictEqual(r.requiredFirstWholeRandCents, 2000100); // was 2000000: BELOW the cent figure

  // The invariant, over the whole band where the two epsilons used to disagree.
  let ulp = 12777034.041110268;
  for (let k = 0; k < 200; k++) {
    const x = C.requiredContribution({ ...base, target: ulp });
    assert.ok(
      x.requiredFirstWholeRandCents >= x.requiredFirstCents,
      `whole-rand ${x.requiredFirstWholeRandCents} below cent ${x.requiredFirstCents} at ${ulp}`
    );
    assert.ok(
      x.requiredFirstWholeRandCents / 100 >= x.exact.firstPayment,
      'the whole-rand ceiling must clear the exact figure it is a ceiling of'
    );
    assert.strictEqual(x.requiredFirstWholeRandCents % 100, 0);
    ulp += Number.EPSILON * ulp; // walk by roughly one ULP
  }
});

test('required contribution and accumulate are inverses of each other', () => {
  const forward = C.accumulate({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.06,
    escalationFrequency: C.ANNUAL_STEPS,
    openingBalance: 300000,
    annualFee: 0.01,
  });
  const back = C.requiredContribution({
    ...HEADLINE,
    contribution: undefined,
    cashflow: C.ESCALATING,
    escalation: 0.06,
    escalationFrequency: C.ANNUAL_STEPS,
    openingBalance: 300000,
    annualFee: 0.01,
    target: forward.exact.nominal,
    targetBasis: C.TARGET_NOMINAL,
  });
  assert.ok(Math.abs(back.exact.firstPayment - 20000) < 1e-6, `got ${back.exact.firstPayment}`);
});

test('required return round-trips through the forward calculation', () => {
  const r = C.requiredReturn({
    ...HEADLINE,
    grossReturn: undefined,
    cashflow: C.LEVEL_NOMINAL,
    openingBalance: 400000,
    target: 4000000,
    targetBasis: C.TARGET_TODAYS_MONEY,
    annualFee: 0.012,
  });
  const forward = C.accumulate({
    ...HEADLINE,
    cashflow: C.LEVEL_NOMINAL,
    openingBalance: 400000,
    annualFee: 0.012,
    grossReturn: annualEffective(r.requiredGrossAnnualEffective),
  });
  assert.ok(Math.abs(forward.exact.nominal - 4000000 * Math.pow(1.055, 20)) < 1e-4);
  // The real figure is exact Fisher, never nominal minus inflation.
  const exactReal = (1 + r.requiredNetAnnualEffective) / 1.055 - 1;
  assert.ok(Math.abs(r.requiredRealAnnualEffective - exactReal) < 1e-15);
  assert.ok(Math.abs(r.requiredRealAnnualEffective - (r.requiredNetAnnualEffective - 0.055)) > 1e-5);
});

test('a negative required return is an answer, not an error', () => {
  const r = C.requiredReturn({
    ...HEADLINE,
    grossReturn: undefined,
    cashflow: C.LEVEL_NOMINAL,
    openingBalance: 0,
    target: 4000000,
    targetBasis: C.TARGET_NOMINAL,
  });
  // R20,000 a month for 240 months pays in R4.8m, so landing on R4.0m needs a
  // loss. Clamping that to zero would hide the only interesting fact about it.
  assert.ok(r.requiredNetAnnualEffective < 0, `got ${r.requiredNetAnnualEffective}`);
});

// ---------------------------------------------------------------------------
// Correction (f): the reachability floor is gated on TIMING
// ---------------------------------------------------------------------------

test('the unreachable-target guard is gated on timing, not asserted for both', () => {
  const shared = {
    ...HEADLINE,
    grossReturn: undefined,
    cashflow: C.LEVEL_NOMINAL,
    target: 18000,
    targetBasis: C.TARGET_NOMINAL,
  };
  // ARREAR: the last R20,000 lands at the end with no time to grow, so the pot
  // over the searched range cannot fall below R37,324.50. R18,000 is under it.
  assert.throws(
    () => C.requiredReturn({ ...shared, timing: C.ARREAR }),
    (err) => {
      assert.equal(err.name, 'UnreachableTargetError');
      assert.match(err.message, /end of each period/);
      return true;
    }
  );
  // ADVANCE: every payment earns at least one period, so the same target IS
  // reachable. A guard copied across from arrear would reject this valid input.
  const advance = C.requiredReturn({ ...shared, timing: C.ADVANCE });
  assert.ok(Number.isFinite(advance.requiredNetAnnualEffective));
  // The advance floor is the arrear floor times (1+i) at the worst rate
  // searched — R17,324.50, not zero. R18,000 clears it, which is the only
  // reason this call succeeds.
  assert.equal(advance.floorNominalCents, 1732450);
  assert.ok(advance.target.nominalCents > advance.floorNominalCents);
});

test('the floor is the value at the worst return searched, not the r -> -100% limit', () => {
  // REGRESSION (major defect). The floor was reported as one payment under
  // arrear and zero under advance — the limits as r -> -100%. Nothing searches
  // there: solveRate stops at -99.99% a year, which is -53.5841% a month, and
  // at that rate the pot is a geometric series, not a single payment.
  //
  // Derived independently of the module: i_m = (1 - 0.9999)^(1/12) - 1 =
  // 0.0001^(1/12) - 1, and the pot is 20000 * s(240, i_m).
  const iMonthly = Math.pow(1e-4, 1 / 12) - 1;
  let arrearFloor = 0;
  for (let t = 1; t <= 240; t++) arrearFloor += 20000 * Math.pow(1 + iMonthly, 240 - t);
  const advanceFloor = arrearFloor * (1 + iMonthly);
  assert.ok(Math.abs(arrearFloor - 37324.4967192) < 1e-6, `arrear floor ${arrearFloor}`);
  assert.ok(Math.abs(advanceFloor - 17324.4967192) < 1e-6, `advance floor ${advanceFloor}`);

  const shared = {
    ...HEADLINE,
    grossReturn: undefined,
    cashflow: C.LEVEL_NOMINAL,
    targetBasis: C.TARGET_NOMINAL,
  };
  // Reported, for both timings, as the figure the refusal is actually made on.
  const reported = C.requiredReturn({ ...shared, target: 5000000, timing: C.ARREAR });
  assert.equal(reported.floorNominalCents, Math.round(arrearFloor * 100));
  assert.equal(reported.advanceFloorNominalCents, Math.round(advanceFloor * 100));
  assert.equal(
    C.requiredReturn({ ...shared, target: 5000000, timing: C.ADVANCE }).floorNominalCents,
    Math.round(advanceFloor * 100)
  );

  // A target between the old floor (one payment, R20,000) and the real one used
  // to pass the guard and then die in the solver with the generic
  // "no return between..." message. It is now refused for the true reason.
  assert.throws(
    () => C.requiredReturn({ ...shared, target: 30000, timing: C.ARREAR }),
    (err) => {
      assert.equal(err.name, 'UnreachableTargetError');
      assert.match(err.message, /end of each period/);
      assert.ok(Math.abs(err.detail.floorNominal - arrearFloor) < 1e-6);
      return true;
    }
  );
  // And advance now refuses below its own floor rather than falling through.
  assert.throws(
    () => C.requiredReturn({ ...shared, target: 15000, timing: C.ADVANCE }),
    (err) => {
      assert.equal(err.name, 'UnreachableTargetError');
      assert.match(err.message, /start of each period/);
      return true;
    }
  );
});

test('the arrear refusal only recommends advance timing when advance actually reaches it', () => {
  // REGRESSION (major defect). Every arrear refusal used to end "(Paid at the
  // start of the period instead, the same target would be reachable.)" — true
  // only above the advance floor of R17,324.50, i.e. false across 87% of the
  // interval (0, R20,000) in which the refusal fires. This sweeps the claim and
  // checks it against a real ADVANCE call rather than against the sentence.
  const shared = {
    ...HEADLINE,
    grossReturn: undefined,
    cashflow: C.LEVEL_NOMINAL,
    targetBasis: C.TARGET_NOMINAL,
  };
  const advanceSolves = (target) => {
    try {
      C.requiredReturn({ ...shared, target, timing: C.ADVANCE });
      return true;
    } catch (err) {
      assert.equal(err.name, 'UnreachableTargetError');
      return false;
    }
  };

  let promised = 0;
  let withheld = 0;
  for (const target of [500, 1000, 5000, 10000, 15000, 17000, 17324, 17325, 17500, 18000, 25000, 35000]) {
    let message = null;
    assert.throws(
      () => C.requiredReturn({ ...shared, target, timing: C.ARREAR }),
      (err) => {
        assert.equal(err.name, 'UnreachableTargetError');
        message = err.message;
        return true;
      },
      `arrear should refuse a target of ${target}`
    );
    const claimsAdvanceWorks = /the same target would be reachable/.test(message);
    if (claimsAdvanceWorks) promised++; else withheld++;
    assert.equal(
      claimsAdvanceWorks,
      advanceSolves(target),
      `target ${target}: the message ${claimsAdvanceWorks ? 'promises' : 'denies'} advance timing, ` +
      `but an ADVANCE call ${advanceSolves(target) ? 'succeeds' : 'throws'}`
    );
  }
  // Both branches of the message are exercised, so neither is asserted vacuously.
  assert.ok(promised > 0 && withheld > 0, `promised ${promised}, withheld ${withheld}`);
});

test('the same sweep on an escalating plan, where the floor is higher still', () => {
  // The escalating case is where the old advice was worst: the arrear floor is
  // R55,312.94 and advance solves R50,000 but not R30,000 or R20,000 — all
  // three of which used to be told advance would work.
  const shared = {
    ...HEADLINE,
    grossReturn: undefined,
    cashflow: C.ESCALATING,
    escalation: 0.055,
    escalationFrequency: C.ANNUAL_STEPS,
    targetBasis: C.TARGET_NOMINAL,
  };
  for (const target of [20000, 30000, 50000]) {
    let message = null;
    assert.throws(
      () => C.requiredReturn({ ...shared, target, timing: C.ARREAR }),
      (err) => { message = err.message; return err.name === 'UnreachableTargetError'; }
    );
    let advanceWorks = true;
    try { C.requiredReturn({ ...shared, target, timing: C.ADVANCE }); } catch { advanceWorks = false; }
    assert.equal(/the same target would be reachable/.test(message), advanceWorks, `target ${target}`);
  }
});

// ---------------------------------------------------------------------------
// Mixed-sign plans: the floor argument does not apply
// ---------------------------------------------------------------------------

/** A plan R100,000 in debt, paying R1,000 a month for 20 years. */
const IN_DEBT = {
  contribution: 1000,
  openingBalance: -100000,
  cashflow: C.LEVEL_NOMINAL,
  termYears: 20,
  periodsPerYear: 12,
  inflation: 0.055,
  annualFee: 0,
  targetBasis: C.TARGET_NOMINAL,
};

/** The pot at an annual effective net rate, summed payment by payment. */
const potAt = (plan, netAnnual) => bruteForce({
  openingBalance: plan.openingBalance,
  first: plan.contribution,
  escalation: plan.escalation ?? 0,
  frequency: plan.escalationFrequency,
  n: plan.termYears * 12,
  periodsPerYear: 12,
  i: Math.pow(1 + netAnnual, 1 / 12) - 1,
  timing: plan.timing,
});

test('a plan that starts in debt is solved, not refused against a floor it does not have', () => {
  // REGRESSION (recheck, minor). The floor guard took the pot at the worst
  // return searched as the smallest pot — true only when no cashflow is
  // negative. Here the pot is R1,866.22 at -99.99% (arrear), peaks near R146,300
  // at about 3% and falls to about -R6.4e25 at +1000%, so every target below
  // R1,866.22 is reachable on the falling side. They were refused with "the pot
  // cannot come to less than R1,866.22" (R866.22 under advance).
  for (const [timing, target] of [[C.ARREAR, 1000], [C.ARREAR, 1500], [C.ARREAR, 1866], [C.ADVANCE, 500], [C.ADVANCE, 800]]) {
    const plan = { ...IN_DEBT, timing };
    const r = C.requiredReturn({ ...plan, target });
    // Checked against the payment-by-payment sum, which shares no algebra with the
    // module. To half a cent: bisection resolves the rate to 1e-12, and on this
    // falling side the pot moves about R1.5e7 per unit of rate.
    const landed = potAt(plan, r.requiredNetAnnualEffective);
    assert.ok(Math.abs(landed - target) < 0.005, `${timing} R${target}: the rate lands on ${landed}`);
    // The falling side, and the only root: below R1,866.22 the rising side
    // never gets down to the target.
    assert.ok(r.requiredNetAnnualEffective > 0.1 && r.requiredNetAnnualEffective < 0.12,
      `${timing} R${target}: ${r.requiredNetAnnualEffective}`);
    // There is no floor on this plan, so none is reported.
    assert.equal(r.floorNominalCents, null);
    assert.equal(r.advanceFloorNominalCents, null);
    assert.match(r.floorBasis, /not monotone/);
  }
  // The full-precision root reproduces the target to the cent through accumulate().
  const r = C.requiredReturn({ ...IN_DEBT, timing: C.ARREAR, target: 1000 });
  const back = C.accumulate({ ...IN_DEBT, timing: C.ARREAR, targetBasis: undefined,
    grossReturn: annualEffective(r.requiredGrossAnnualEffective) });
  assert.equal(back.nominalCents, 100000);
});

test('two returns that both hit the target are refused and named, not one picked', () => {
  // Between the -99.99% value (R1,866.22) and the peak, the target is crossed
  // twice — once on the way up, once on the way down. Reporting either as
  // "the" required return would be a guess.
  const plan = { ...IN_DEBT, timing: C.ARREAR };
  assert.throws(
    () => C.requiredReturn({ ...plan, target: 50000 }),
    (err) => {
      assert.equal(err.name, 'ContributionInputError');
      assert.match(err.message, /two different returns/);
      assert.equal(err.detail.roots.length, 2);
      const [low, high] = err.detail.roots;
      assert.ok(low < high);
      for (const root of err.detail.roots) {
        const landed = potAt(plan, root);
        assert.ok(Math.abs(landed - 50000) < 0.005, `root ${root} lands on ${landed}`);
      }
      return true;
    }
  );
});

test('a target above what a debt plan can ever reach is refused with the true ceiling', () => {
  // The independent ceiling: a coarse scan of the brute-force sum, refined
  // around its best point. Nothing here uses the module's search.
  const plan = { ...IN_DEBT, timing: C.ARREAR };
  let best = -Infinity;
  let bestR = null;
  for (let k = 0; k <= 11000; k++) {
    const r = -0.9999 + k * 0.001;
    const v = potAt(plan, r);
    if (v > best) { best = v; bestR = r; }
  }
  for (let k = -2000; k <= 2000; k++) {
    const v = potAt(plan, bestR + k * 1e-6);
    if (v > best) best = v;
  }
  // By hand at 3%: -100,000 x 1.03^20 + 1,000 x s(240) = -180,611 + 326,900.
  assert.ok(best > 140000 && best < 150000, `independent ceiling ${best}`);

  assert.throws(
    () => C.requiredReturn({ ...plan, target: 200000 }),
    (err) => {
      assert.equal(err.name, 'UnreachableTargetError');
      assert.ok(Math.abs(err.detail.mostNominal - best) / best < 1e-9,
        `reported ceiling ${err.detail.mostNominal}, independent ${best}`);
      assert.match(err.message, /at most/);
      // Not the floor sentence, which is false for this plan.
      assert.doesNotMatch(err.message, /cannot come to less than/);
      return true;
    }
  );
});

test('withdrawals from a balance, escalating, still solve to the one return that works', () => {
  // The mirror case: a positive balance and negative contributions. The pot
  // falls and then rises with the return; a positive target is crossed once.
  for (const timing of [C.ARREAR, C.ADVANCE]) {
    const plan = {
      ...IN_DEBT,
      openingBalance: 2000000,
      contribution: -15000,
      cashflow: C.ESCALATING,
      escalation: 0.055,
      escalationFrequency: C.ANNUAL_STEPS,
      timing,
    };
    const r = C.requiredReturn({ ...plan, target: 1000000 });
    const landed = potAt(plan, r.requiredNetAnnualEffective);
    assert.ok(Math.abs(landed - 1000000) < 0.005, `${timing}: lands on ${landed}`);
    assert.equal(r.floorNominalCents, null);
  }
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

const refusals = [
  {
    what: 'no inflation rate, when today\'s money is the headline',
    call: () => C.accumulate({ ...HEADLINE, inflation: undefined, cashflow: C.LEVEL_NOMINAL }),
    name: 'ContributionInputError',
    says: /inflation rate/,
  },
  {
    what: 'no cashflow shape — the fork must not be resolved silently',
    call: () => C.accumulate({ ...HEADLINE, cashflow: undefined }),
    name: 'ContributionInputError',
    says: /same rand amount every|steps up over time/,
  },
  {
    what: 'no timing',
    call: () => C.accumulate({ ...HEADLINE, timing: undefined, cashflow: C.LEVEL_NOMINAL }),
    name: 'ContributionInputError',
    says: /end of each period/,
  },
  {
    what: 'escalating without saying how often it steps',
    call: () => C.accumulate({ ...HEADLINE, cashflow: C.ESCALATING, escalation: 0.055 }),
    name: 'ContributionInputError',
    says: /2\.457%/,
  },
  {
    what: 'an escalation attached to a level cashflow',
    call: () => C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, escalation: 0.05 }),
    name: 'ContributionInputError',
    says: /contradicts/,
  },
  {
    what: 'a term that is not a whole number of contributions',
    call: () => C.accumulate({ ...HEADLINE, termYears: 20.05, cashflow: C.LEVEL_NOMINAL }),
    name: 'ContributionInputError',
    says: /whole number of contributions/,
  },
  {
    what: 'a fork asked for with an escalation that is not CPI',
    call: () => C.contributionFork({
      ...HEADLINE,
      escalationFrequency: C.ANNUAL_STEPS,
      escalation: 0.1,
    }),
    name: 'ContributionInputError',
    says: /inflation-linked by definition/,
  },
  {
    what: 'a fork asked for with the cashflow already chosen',
    call: () => C.contributionFork({
      ...HEADLINE,
      escalationFrequency: C.ANNUAL_STEPS,
      cashflow: C.LEVEL_NOMINAL,
    }),
    name: 'ContributionInputError',
    says: /does not take one/,
  },
  {
    what: 'a target with no stated basis',
    call: () => C.requiredContribution({
      ...HEADLINE,
      contribution: undefined,
      cashflow: C.LEVEL_NOMINAL,
      target: 5000000,
    }),
    name: 'ContributionInputError',
    says: /today's prices|at maturity/,
  },
  {
    what: 'a bare number where a tagged annual rate belongs',
    call: () => C.accumulate({ ...HEADLINE, grossReturn: 0.09, cashflow: C.LEVEL_NOMINAL }),
    name: 'TypeError',
    says: /ambiguous between effective and nominal/,
  },
  {
    what: 'a return asked for when there is nothing to earn it on',
    call: () => C.requiredReturn({
      ...HEADLINE,
      grossReturn: undefined,
      cashflow: C.LEVEL_NOMINAL,
      contribution: 0,
      openingBalance: 0,
      target: 1000000,
      targetBasis: C.TARGET_NOMINAL,
    }),
    name: 'UnreachableTargetError',
    says: /nothing for a return to act on/,
  },
  {
    what: 'a target no return in the searched range reaches',
    call: () => C.requiredReturn({
      ...HEADLINE,
      grossReturn: undefined,
      cashflow: C.LEVEL_NOMINAL,
      contribution: 1000,
      termYears: 1,
      target: 1e9,
      targetBasis: C.TARGET_NOMINAL,
    }),
    name: 'UnreachableTargetError',
    says: /bigger contribution, a longer term, or a smaller target/,
  },
];

for (const r of refusals) {
  test(`refuses: ${r.what}`, () => {
    assert.throws(r.call, (err) => {
      assert.equal(err.name, r.name, `expected ${r.name}, got ${err.name}: ${err.message}`);
      assert.match(err.message, r.says);
      return true;
    });
  });
}

// ---------------------------------------------------------------------------
// An argument that contradicts the answer is refused, never quietly dropped
// ---------------------------------------------------------------------------

test('an inversion refuses the argument it is solving for, rather than ignoring it', () => {
  // REGRESSION (defect: accepted, validated, and then never read). Both
  // inversions used to destructure around the contradicting argument and answer
  // anyway: requiredReturn with grossReturn = 25% returned 9%, requiredContribution
  // with contribution = R999,999 returned R20,000, and neither result mentioned
  // the input it had dropped. The caller most likely to hit this is the one who
  // reuses the object they passed to accumulate(), which carries both fields.
  // contributionFork already refuses the equivalent argument and says why;
  // these two now apply the same rule the module states.
  const forReturn = {
    ...HEADLINE,
    contribution: 20000,
    cashflow: C.LEVEL_NOMINAL,
    target: 12777034.04,
    targetBasis: C.TARGET_NOMINAL,
  };
  assert.throws(
    () => C.requiredReturn({ ...forReturn, grossReturn: annualEffective(0.25) }),
    (err) => {
      assert.equal(err.name, 'ContributionInputError');
      assert.match(err.message, /a return is not an input/);
      assert.equal(err.detail.grossReturn.value, 0.25);
      return true;
    }
  );
  // Explicitly-undefined still passes: it is how a spread object drops a field.
  assert.ok(Number.isFinite(
    C.requiredReturn({ ...forReturn, grossReturn: undefined }).requiredNetAnnualEffective
  ));

  const forContribution = {
    ...HEADLINE,
    contribution: undefined,
    cashflow: C.LEVEL_NOMINAL,
    target: 12777034.04,
    targetBasis: C.TARGET_NOMINAL,
  };
  assert.throws(
    () => C.requiredContribution({ ...forContribution, contribution: 999999 }),
    (err) => {
      assert.equal(err.name, 'ContributionInputError');
      assert.match(err.message, /a contribution is not an input/);
      assert.equal(err.detail.contribution, 999999);
      return true;
    }
  );
  assert.equal(C.requiredContribution(forContribution).requiredFirstCents, 2000000);
});

test('a step frequency attached to a level cashflow is refused, like an escalation', () => {
  // REGRESSION (defect: the mirror case was silent). An `escalation` alongside
  // LEVEL_NOMINAL threw; an `escalationFrequency` alongside it did not — the
  // level answer came back with reading.escalationFrequency = null and no word
  // about the argument that had been dropped.
  assert.throws(
    () => C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, escalationFrequency: C.ANNUAL_STEPS }),
    (err) => {
      assert.equal(err.name, 'ContributionInputError');
      assert.match(err.message, /never steps up/);
      assert.equal(err.detail.escalationFrequency, C.ANNUAL_STEPS);
      return true;
    }
  );
  // And through every entry point that resolves a cashflow shape.
  for (const call of [
    () => C.accumulationPath({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, escalationFrequency: C.PERIODIC_STEPS }),
    () => C.requiredContribution({
      ...HEADLINE,
      contribution: undefined,
      cashflow: C.LEVEL_NOMINAL,
      escalationFrequency: C.PERIODIC_STEPS,
      target: 5000000,
      targetBasis: C.TARGET_NOMINAL,
    }),
    () => C.requiredReturn({
      ...HEADLINE,
      cashflow: C.LEVEL_NOMINAL,
      escalationFrequency: C.PERIODIC_STEPS,
      target: 5000000,
      targetBasis: C.TARGET_NOMINAL,
    }),
  ]) {
    assert.throws(call, (err) => err.name === 'ContributionInputError');
  }
  // null is how "no frequency" is spelled in a result object, so it passes.
  assert.equal(
    C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, escalationFrequency: null }).nominalCents,
    1277703404
  );
});

test('the same bad input produces the same typed error from every entry point', () => {
  // REGRESSION (defect: taxonomy drift). requiredReturn never calls deriveRates,
  // so a missing inflation rate reached it as a bare RangeError from money.js
  // while the other three threw ContributionInputError with the plain-English
  // reason; and a fee of 100% or more came back as a RangeError from
  // rates.netOfFee() everywhere EXCEPT requiredReturn. A UI rendering
  // `err.detail` got nothing for either.
  const entryPoints = {
    accumulate: (extra) => C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, ...extra }),
    accumulationPath: (extra) => C.accumulationPath({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL, ...extra }),
    contributionFork: (extra) => C.contributionFork({
      ...HEADLINE,
      escalationFrequency: C.ANNUAL_STEPS,
      ...extra,
    }),
    requiredContribution: (extra) => C.requiredContribution({
      ...HEADLINE,
      contribution: undefined,
      cashflow: C.LEVEL_NOMINAL,
      target: 5000000,
      targetBasis: C.TARGET_NOMINAL,
      ...extra,
    }),
    requiredReturn: (extra) => C.requiredReturn({
      ...HEADLINE,
      cashflow: C.LEVEL_NOMINAL,
      target: 5000000,
      targetBasis: C.TARGET_NOMINAL,
      ...extra,
    }),
  };

  for (const [name, call] of Object.entries(entryPoints)) {
    const forThisOne = name === 'requiredReturn' ? { grossReturn: undefined } : {};
    assert.throws(
      () => call({ inflation: undefined, ...forThisOne }),
      (err) => {
        assert.equal(err.name, 'ContributionInputError', `${name} on a missing inflation rate`);
        assert.match(err.message, /without an inflation rate/, name);
        assert.ok('inflation' in err.detail, `${name}: detail must name the offending field`);
        return true;
      },
      `${name} must refuse a missing inflation rate in the module's own error type`
    );
    assert.throws(
      () => call({ annualFee: 1.5, ...forThisOne }),
      (err) => {
        assert.equal(err.name, 'ContributionInputError', `${name} on a fee of 150%`);
        assert.match(err.message, /less than 1 \(100%\)/, name);
        assert.equal(err.detail.annualFee, 1.5, name);
        return true;
      },
      `${name} must refuse a fee of 100% or more in the module's own error type`
    );
    assert.throws(
      () => call({ annualFee: -0.01, ...forThisOne }),
      (err) => {
        assert.equal(err.name, 'ContributionInputError', `${name} on a negative fee`);
        assert.equal(err.detail.annualFee, -0.01, name);
        return true;
      }
    );
  }
});

// ---------------------------------------------------------------------------
// Edges that a naive closed form gets wrong
// ---------------------------------------------------------------------------

test('a zero return is a limit, not a division by zero', () => {
  const r = C.accumulate({
    contribution: 1000,
    cashflow: C.LEVEL_NOMINAL,
    termYears: 2,
    grossReturn: annualEffective(0),
    inflation: 0,
    timing: C.ARREAR,
  });
  assert.equal(r.nominalCents, 2400000);
  assert.equal(r.todaysMoneyCents, 2400000);
  assert.equal(r.cpiFactor, 1);
});

test('a zero-length term returns the opening balance, not NaN', () => {
  const r = C.accumulate({
    openingBalance: 1000,
    contribution: 1000,
    cashflow: C.LEVEL_NOMINAL,
    termYears: 0,
    grossReturn: annualEffective(0.09),
    inflation: 0.055,
    timing: C.ARREAR,
  });
  assert.equal(r.nominalCents, 100000);
  assert.equal(r.todaysMoneyCents, 100000);
  assert.equal(r.contributions.count, 0);
  const path = C.accumulationPath({
    openingBalance: 1000,
    contribution: 1000,
    cashflow: C.LEVEL_NOMINAL,
    termYears: 0,
    grossReturn: annualEffective(0.09),
    inflation: 0.055,
    timing: C.ARREAR,
  });
  assert.equal(path.rows.length, 0);
  assert.equal(path.reconciliation.closingCents, 100000);
});

test('a negative return is legitimate and is never clamped', () => {
  const r = C.accumulate({
    contribution: 1000,
    cashflow: C.LEVEL_NOMINAL,
    termYears: 5,
    grossReturn: annualEffective(-0.05),
    inflation: 0.05,
    timing: C.ARREAR,
  });
  assert.ok(r.nominalCents < r.contributions.totalNominalCents);
  assert.ok(r.todaysMoneyCents < r.contributions.totalTodaysMoneyCents);
  assert.ok(r.rates.realAnnualEffective < 0);
});

test('a return below inflation lands below the real value of what was paid in', () => {
  const r = C.accumulate({
    ...HEADLINE,
    cashflow: C.LEVEL_NOMINAL,
    grossReturn: annualEffective(0.03),
  });
  assert.ok(r.rates.realAnnualEffective < 0);
  assert.ok(r.todaysMoneyCents < r.contributions.totalTodaysMoneyCents);
  // And the nominal figure still looks like growth, which is the whole reason
  // today's money is the headline.
  assert.ok(r.nominalCents > r.contributions.totalNominalCents);
});

test('the i/12 trap: a nominal quote and an effective quote give different answers', () => {
  const effective = C.accumulate({ ...HEADLINE, cashflow: C.LEVEL_NOMINAL });
  const nominal = C.accumulate({
    ...HEADLINE,
    cashflow: C.LEVEL_NOMINAL,
    grossReturn: annualNominal(0.09, 12),
  });
  assert.equal(nominal.rates.grossPeriodRate, 0.0075);
  assert.ok(Math.abs(effective.rates.grossPeriodRate - (Math.pow(1.09, 1 / 12) - 1)) < 1e-15);
  // R580,703.36 apart on the same sentence, from nothing but the quoting basis.
  assert.equal(nominal.nominalCents - effective.nominalCents, 58070336);
});

test('the reading is restated in the result, so an answer cannot be read out of context', () => {
  const r = C.accumulate({
    ...HEADLINE,
    cashflow: C.ESCALATING,
    escalation: 0.05,
    escalationFrequency: C.ANNUAL_STEPS,
  });
  assert.equal(r.reading.shape, C.ESCALATING);
  assert.equal(r.reading.escalation, 0.05);
  assert.equal(r.reading.escalationFrequency, C.ANNUAL_STEPS);
  // 5% escalation against 5.5% CPI is NOT inflation-linked, and the flag says so.
  assert.equal(r.reading.tracksInflation, false);
  assert.match(r.reading.indexConvention, /P\*\(1\+g\)\^floor\(\(t-1\)\/periodsPerYear\)/);
  assert.equal(r.timing, C.ARREAR);
  assert.equal(r.term.periods, 240);
});
