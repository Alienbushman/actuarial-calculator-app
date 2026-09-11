// Tests for src/lib/payout.js.
//
// Three layers, in order of how much they are worth:
//   1. the golden worked examples, every one of them traceable to the
//      specification or to an independently re-derived closed form;
//   2. the invariants — round-trips, convention agreement with tvm.js, and the
//      cents/rands identity — which hold for every input and are the real
//      regression guard;
//   3. the refusals, because "it throws with a readable reason" is a feature of
//      this module and therefore has to be tested like one.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as payout from '../src/lib/payout.js';
import { annualEffective, perPeriod, netOfFee, nominalFromReal, realFromNominal } from '../src/lib/rates.js';
import { pvGrowingAnnuity, annuityPvFactor, ARREAR, ADVANCE } from '../src/lib/tvm.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'payout.json'), 'utf8'));

const REGISTRY = {
  projectRetirementPayout: payout.projectRetirementPayout,
  monthlyPayoutFromPot: payout.monthlyPayoutFromPot,
  requiredPotForIncome: payout.requiredPotForIncome,
  replacementRatio: payout.replacementRatio,
  livingVsGuaranteed: payout.livingVsGuaranteed,
  accumulate: payout.accumulate,
};

function at(obj, path) {
  return path.split('.').reduce((o, k) => {
    assert.ok(o != null, `path ${path} broke at ${k}`);
    return o[k];
  }, obj);
}

// ---------------------------------------------------------------------------
// 1. Golden worked examples
// ---------------------------------------------------------------------------

describe('golden worked examples', () => {
  test('the golden file declares provenance for every case, and none of it is self-referential', () => {
    // A golden derived from running the module under test is a snapshot of its
    // bugs. This is the check that keeps the rule true rather than aspirational.
    const selfReferential = /our output|this code|the app|observed/i;
    assert.ok(golden.cases.length >= 15, 'expected the full set of worked examples');
    for (const c of golden.cases) {
      assert.ok(c.id && c.fn && c.args && c.expect, `case ${c.id} is missing a required field`);
      assert.ok(typeof c.tol === 'number' && c.tol > 0, `case ${c.id} needs a tolerance`);
      assert.ok(c.unit, `case ${c.id} needs a unit`);
      assert.ok(c.source && c.source.length > 40, `case ${c.id} needs a real source`);
      assert.ok(!selfReferential.test(c.source), `case ${c.id} has a self-referential source`);
      assert.ok(REGISTRY[c.fn], `case ${c.id} names an unknown function ${c.fn}`);
    }
  });

  for (const c of golden.cases) {
    test(`${c.id} (${c.fn})`, () => {
      const result = REGISTRY[c.fn](c.args);
      for (const [path, expected] of Object.entries(c.expect)) {
        const actual = at(result, path);
        assert.ok(
          Number.isFinite(actual),
          `${c.id}: ${path} is not a finite number (${actual})`
        );
        assert.ok(
          Math.abs(actual - expected) <= c.tol,
          `${c.id}: ${path} expected ${expected} +/- ${c.tol}, got ${actual} ` +
          `(off by ${(actual - expected).toPrecision(4)}) [${c.unit}] — source: ${c.source}`
        );
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 2. Invariants
// ---------------------------------------------------------------------------

const HEADLINE = Object.freeze({
  lumpSum: 500000,
  monthlyContribution: 20000,
  accumulationYears: 20,
  preRetirementReturn: annualEffective(0.09),
  preRetirementReturnBasis: 'nominal',
  postRetirementReturn: annualEffective(0.02),
  postRetirementReturnBasis: 'real',
  inflation: 0.055,
  accumulationTiming: ARREAR,
  drawdownTiming: ADVANCE,
  basis: payout.PAYOUT_BASIS.FIXED_TERM,
  retirementYears: 30,
  incomeEscalation: 0.055,
  incomeEscalationFrequency: 'monthly',
});

/** Every {cents, rands} pair anywhere in a result must be integer cents and agree. */
function walkMoney(node, path, seen) {
  if (node == null || typeof node !== 'object') return;
  if (Object.prototype.hasOwnProperty.call(node, 'cents')
    && Object.prototype.hasOwnProperty.call(node, 'rands')) {
    seen.push(path);
    assert.ok(Number.isInteger(node.cents), `${path}.cents is not an integer: ${node.cents}`);
    assert.strictEqual(node.rands, node.cents / 100 + 0, `${path}: rands disagrees with cents`);
    return;
  }
  for (const [k, v] of Object.entries(node)) walkMoney(v, `${path}.${k}`, seen);
}

describe('invariants', () => {
  test('money crossing the boundary is integer cents, and rands is derived from it', () => {
    const seen = [];
    walkMoney(payout.projectRetirementPayout(HEADLINE), 'result', seen);
    assert.ok(seen.length >= 10, `expected many money fields, found ${seen.length}`);
  });

  test('the escalating factor agrees with tvm.pvGrowingAnnuity in BOTH timings', () => {
    // tvm.js owns the "payment t is pmt1*(1+g)^(t-1), first payment exactly
    // pmt1" convention. If these two ever disagree, one of them has silently
    // changed which end of the rising stream pmt1 names.
    const inflation = 0.055;
    const nominalAnnual = nominalFromReal(0.02, inflation);
    const iM = perPeriod(annualEffective(nominalAnnual), 12);
    const gM = perPeriod(annualEffective(inflation), 12);
    for (const timing of [ARREAR, ADVANCE]) {
      const mine = payout.escalatingAnnuityPvFactor({
        nominalAnnual, realAnnual: 0.02, inflation,
        escalation: inflation, escalationFrequency: 'monthly', months: 360, timing,
      });
      const theirs = pvGrowingAnnuity(1, gM, iM, 360, timing);
      assert.ok(
        Math.abs(mine - theirs) / theirs < 1e-12,
        `${timing}: factor ${mine} disagrees with tvm ${theirs}`
      );
    }
  });

  test('arrear and advance differ by exactly one period of the modified rate', () => {
    const inflation = 0.055;
    const nominalAnnual = nominalFromReal(0.02, inflation);
    const common = {
      nominalAnnual, realAnnual: 0.02, inflation,
      escalation: inflation, escalationFrequency: 'monthly', months: 360,
    };
    const a = payout.escalatingAnnuityPvFactor({ ...common, timing: ARREAR });
    const d = payout.escalatingAnnuityPvFactor({ ...common, timing: ADVANCE });
    const iM = perPeriod(annualEffective(nominalAnnual), 12);
    assert.ok(Math.abs(d / a - (1 + iM)) < 1e-12, `ratio ${d / a} is not (1+i) = ${1 + iM}`);
  });

  test('required pot and the payout it supports round-trip to the cent', () => {
    const income = 40000;
    const shared = {
      termYears: 30,
      returnRate: annualEffective(0.02),
      returnBasis: 'real',
      inflation: 0.055,
      escalation: 0.055,
      escalationFrequency: 'monthly',
    };
    for (const timing of [ARREAR, ADVANCE]) {
      const need = payout.requiredPotForIncome({
        ...shared, monthlyIncome: income, incomeBasis: 'today', timing, yearsToRetirement: 0,
      });
      const back = payout.monthlyPayoutFromPot({
        ...shared,
        pot: need.requiredPot.today.rands,
        potBasis: 'today',
        basis: payout.PAYOUT_BASIS.FIXED_TERM,
        timing,
      });
      assert.strictEqual(
        back.income.firstPayment.today.cents,
        Math.round(income * 100),
        `${timing}: round-trip lost the income`
      );
    }
  });

  test('a level real income has the same value in today\'s money at the first and last payment', () => {
    for (const timing of [ARREAR, ADVANCE]) {
      const r = payout.monthlyPayoutFromPot({
        pot: 5339456.58, potBasis: 'today', basis: payout.PAYOUT_BASIS.FIXED_TERM,
        termYears: 30, returnRate: annualEffective(0.02), returnBasis: 'real',
        inflation: 0.055, timing, escalation: 0.055, escalationFrequency: 'monthly',
      });
      assert.strictEqual(r.income.levelInRealTerms, true);
      assert.strictEqual(
        r.income.firstPayment.today.cents,
        r.income.finalPayment.today.cents,
        `${timing}: a level real income drifted between the first and last payment`
      );
    }
  });

  test('correction (h): escalation at 75% of CPI is neither the nominal nor the real route', () => {
    const inflation = 0.055;
    const nominalAnnual = 0.09;
    const realAnnual = realFromNominal(nominalAnnual, inflation);
    const e = 0.75 * inflation;
    const common = {
      nominalAnnual, realAnnual, inflation, escalationFrequency: 'monthly',
      months: 360, timing: ADVANCE,
    };
    const partial = payout.escalatingAnnuityPvFactor({ ...common, escalation: e });
    const levelNominal = payout.escalatingAnnuityPvFactor({ ...common, escalation: 0 });
    const levelReal = payout.escalatingAnnuityPvFactor({ ...common, escalation: inflation });
    assert.ok(partial > levelNominal && partial < levelReal, 'the partial-CPI factor is not between the two');

    // It must be the factor at j = (1+i)/(1+e)-1 with the ACTUAL escalation,
    // not at i - e, which is a materially different rate.
    const j = (1 + nominalAnnual) / (1 + e) - 1;
    const jM = perPeriod(annualEffective(j), 12);
    const eM = perPeriod(annualEffective(e), 12);
    const iM = perPeriod(annualEffective(nominalAnnual), 12);
    const expected = (annuityPvFactor(jM, 360, ARREAR) / (1 + eM)) * (1 + iM);
    assert.ok(Math.abs(partial - expected) / expected < 1e-12);

    const subtracted = perPeriod(annualEffective(nominalAnnual - e), 12);
    const wrong = annuityPvFactor(subtracted, 360, ADVANCE);
    assert.ok(Math.abs(partial - wrong) / partial > 1e-4, 'i minus e is not being distinguished from the exact form');
  });

  test('correction (a): the fee is netted on the ANNUAL rate, never a twelfth against a full year', () => {
    const r = payout.projectRetirementPayout({ ...HEADLINE, preRetirementFee: 0.015 });
    const rightAnnual = netOfFee(0.09, 0.015);
    const rightMonthly = perPeriod(annualEffective(rightAnnual), 12);
    const wrongMonthly = perPeriod(annualEffective((1 + 0.09) * (1 - 0.015 / 12) - 1), 12);
    const right = 500000 * Math.pow(1 + rightMonthly, 240)
      + 20000 * (Math.pow(1 + rightMonthly, 240) - 1) / rightMonthly;
    const wrong = 500000 * Math.pow(1 + wrongMonthly, 240)
      + 20000 * (Math.pow(1 + wrongMonthly, 240) - 1) / wrongMonthly;
    const actual = r.accumulation.potNominalAtRetirement.rands;
    assert.ok(Math.abs(actual - right) < 0.02, `expected ${right}, got ${actual}`);
    assert.ok(Math.abs(wrong - right) > 1000000, 'the two fee conventions should be far apart');
    assert.ok(Math.abs(actual - wrong) > 1000000, 'the f/12 convention is not being ruled out');
  });

  test('monthly and annual escalation are materially different and neither is a default', () => {
    const base = {
      pot: 5339456.58, potBasis: 'today', basis: payout.PAYOUT_BASIS.FIXED_TERM,
      termYears: 30, returnRate: annualEffective(0.02), returnBasis: 'real',
      inflation: 0.055, timing: ADVANCE, escalation: 0.055,
    };
    const monthly = payout.monthlyPayoutFromPot({ ...base, escalationFrequency: 'monthly' });
    const annual = payout.monthlyPayoutFromPot({ ...base, escalationFrequency: 'annual' });
    const gap = annual.income.firstPayment.nominal.rands / monthly.income.firstPayment.nominal.rands - 1;
    assert.ok(gap > 0.02 && gap < 0.04, `expected a ~2.5% gap, got ${(gap * 100).toFixed(3)}%`);
    assert.throws(
      () => payout.monthlyPayoutFromPot({ ...base }),
      (e) => e instanceof payout.PayoutRefusal && /steps monthly or on the policy anniversary/.test(e.message)
    );
  });

  test('with no escalation the annual and monthly routes agree exactly', () => {
    const base = {
      pot: 5339456.58, potBasis: 'today', basis: payout.PAYOUT_BASIS.FIXED_TERM,
      termYears: 30, returnRate: annualEffective(0.075), returnBasis: 'nominal',
      inflation: 0.055, timing: ADVANCE, escalation: 0,
    };
    const a = payout.monthlyPayoutFromPot({ ...base, escalationFrequency: 'monthly' });
    const b = payout.monthlyPayoutFromPot({ ...base, escalationFrequency: 'annual' });
    assert.strictEqual(a.income.firstPayment.nominal.cents, b.income.firstPayment.nominal.cents);
  });

  test('the basis and its term travel inside the result, never beside it', () => {
    const fixed = payout.projectRetirementPayout(HEADLINE);
    assert.strictEqual(fixed.payout.basis, 'fixed-term');
    assert.match(fixed.payout.termDescription, /exactly 30 years \(360 monthly payments\)/);
    assert.strictEqual(fixed.payout.preTax, true);
    assert.match(
      fixed.payout.income.firstPayment.label,
      /FIRST monthly payment of a rising stream — true for exactly one month/
    );
    assert.strictEqual(fixed.payout.income.firstPayment.trueForMonths, 1);
  });

  test('the three bases give three materially different answers on the same pot', () => {
    const common = {
      pot: 5339456.58, potBasis: 'today', returnRate: annualEffective(0.02),
      returnBasis: 'real', inflation: 0.055, timing: ADVANCE,
    };
    const term = payout.monthlyPayoutFromPot({
      ...common, basis: payout.PAYOUT_BASIS.FIXED_TERM, termYears: 30,
      escalation: 0.055, escalationFrequency: 'monthly',
    }).income.firstPayment.today.rands;
    const preserve = payout.monthlyPayoutFromPot({
      ...common, basis: payout.PAYOUT_BASIS.PRESERVE,
    }).income.firstPayment.today.rands;
    const shortTerm = payout.monthlyPayoutFromPot({
      ...common, basis: payout.PAYOUT_BASIS.FIXED_TERM, termYears: 20,
      escalation: 0.055, escalationFrequency: 'monthly',
    }).income.firstPayment.today.rands;
    // This ratio is the entire argument for making the term part of the answer.
    assert.ok(shortTerm / term > 1.3, `20-year vs 30-year is only ${(shortTerm / term).toFixed(3)}x`);
    assert.ok(term / preserve > 2.0, `depleting vs preserving is only ${(term / preserve).toFixed(3)}x`);
  });

  test('a life-contingent number cannot be separated from its mortality basis', () => {
    const r = payout.monthlyPayoutFromPot({
      pot: 6000000, potBasis: 'nominal-at-retirement', basis: payout.PAYOUT_BASIS.LIFE,
      returnRate: annualEffective(0.04), returnBasis: 'nominal', inflation: 0.055, timing: ADVANCE,
      lifeAnnuity: {
        factorPerAnnualRate: 12.0, paymentsPerYear: 12, timing: ADVANCE,
        interestAnnual: 0.04, expenseLoading: 0, method: 'woolhouse_three_term',
        mortalityBasis: {
          kind: 'parametric', sourceName: 'Makeham illustration', asOfYear: 2026,
          populationDescribed: 'illustrative insured lives', isIllustration: true,
        },
      },
    });
    assert.strictEqual(r.mortalityBasis.sourceName, 'Makeham illustration');
    assert.match(r.termDescription, /for life, priced on parametric \/ Makeham illustration/);
    assert.ok(r.caveats.some((c) => /^ILLUSTRATION/.test(c)), 'the illustration badge is missing');
    assert.strictEqual(r.lifeAnnuityFactorUsed.factorPerAnnualRate, 12.0);
    assert.strictEqual(r.lifeAnnuityFactorUsed.annualIncomeRate, 500000);
  });

  test('the living-vs-guaranteed answer is an inversion, and never a recommendation', () => {
    const r = payout.livingVsGuaranteed({
      capital: 5339456.58, guaranteedMonthlyIncome: 42270.7, guaranteedEscalationAnnual: 0,
      guaranteedQuoteSource: 'illustrative level-nominal quote at 9.5% of capital',
      inflation: 0.055, livingReturnRate: annualEffective(0.02), livingReturnBasis: 'real',
      horizonYears: 30, timing: ADVANCE,
    });
    const blob = JSON.stringify(r);
    assert.ok(!/you should|we recommend|buy the annuity|best option/i.test(blob), 'a verdict leaked in');
    // Break-even in years from purchase, never as an age.
    assert.ok(!/break-?even age|at age \d/i.test(blob), 'a break-even age leaked in');
    assert.match(
      r.livingAnnuityWinsIf.orDeathWithinYearsOfPurchase.statement,
      /Years from purchase, not an age/
    );
    assert.match(r.livingAnnuityWinsIf.netRealReturnForLife.statement, /nets more than .* in REAL terms/);
    // A level-nominal quote is always bigger on day one and behind later on.
    assert.ok(r.crossoverYears > 10 && r.crossoverYears < 20, `crossover ${r.crossoverYears}`);
    // The mortality cross-subsidy: matching for life needs a higher return than
    // matching for a fixed horizon with nothing left at the end.
    assert.ok(
      r.livingAnnuityWinsIf.netRealReturnForLife.annualEffective
      > r.livingAnnuityWinsIf.netRealReturnForHorizon.annualEffective
    );
  });

  test('a withdrawal rate carries the convention that makes it readable', () => {
    const r = payout.projectRetirementPayout(HEADLINE);
    const d = r.payout.initialDrawdownRate;
    assert.strictEqual(d.frequency, 'monthly');
    assert.strictEqual(d.timing, ADVANCE);
    assert.match(d.convention, /12 x the first monthly payment/);
  });

  test('the drawdown band is only tested when one is supplied, and on the right schedule', () => {
    const without = payout.projectRetirementPayout(HEADLINE);
    assert.strictEqual(without.payout.drawdownBandCheck, null);
    assert.ok(without.payout.caveats.some((c) => /No drawdown band was supplied/.test(c)));

    const withBand = payout.projectRetirementPayout({
      ...HEADLINE,
      drawdownBand: { minRate: 0.025, maxRate: 0.175, provenance: 'supplied by the caller for this test' },
    });
    const check = withBand.payout.drawdownBandCheck;
    assert.strictEqual(check.withinBand, true);
    assert.match(check.testedAt, /inception, on the amount net of costs/);
    assert.match(check.testedAt, /This is not a monthly test/);
    assert.strictEqual(check.provenance, 'supplied by the caller for this test');
  });

  test('replacement ratio returns both bases and withholds the verdict without a target', () => {
    const r = payout.replacementRatio({
      currentMonthlySalary: 45000, salaryGrowthAnnual: 0.055, yearsToRetirement: 20,
      monthlyRetirementContribution: 20000, firstRetirementIncomeNominal: 57348.26,
    });
    assert.ok(r.ratioNetOfContributions - r.ratioGross > 0.3, 'the two bases should be ~35pp apart');
    assert.strictEqual(r.target, null);
    assert.match(r.targetRefusal, /no authoritative source/);
    assert.match(r.comparedAt, /the retirement point, both sides in the rands of that month/);
  });
});

// ---------------------------------------------------------------------------
// 3. Refusals
// ---------------------------------------------------------------------------

function refuses(fn, pattern) {
  assert.throws(fn, (e) => {
    assert.ok(e instanceof payout.PayoutRefusal, `expected a PayoutRefusal, got ${e.name}: ${e.message}`);
    assert.ok(pattern.test(e.message), `message did not match ${pattern}: ${e.message}`);
    assert.ok(typeof e.reason === 'string' && e.reason.length > 20, 'the reason must be readable');
    return true;
  });
}

const POT_ARGS = {
  pot: 5000000, potBasis: 'today', returnRate: annualEffective(0.02), returnBasis: 'real',
  inflation: 0.055, timing: ADVANCE, escalation: 0.055, escalationFrequency: 'monthly',
};

describe('refusals', () => {
  test('a payout with no basis is refused, because an income with no term is not an answer', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, termYears: 30 }),
      /An income with no term is not an answer/
    );
  });

  test('the fixed-term basis without a term is refused', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, basis: 'fixed-term' }),
      /needs a term.*differ by roughly 1\.6x/s
    );
  });

  test('timing is never defaulted', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, basis: 'fixed-term', termYears: 30, timing: undefined }),
      /must be stated explicitly/
    );
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, basis: 'fixed-term', termYears: 30, timing: 'begin' }),
      /must be stated explicitly/
    );
  });

  test('the money basis of a pot is never guessed', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, potBasis: undefined, basis: 'fixed-term', termYears: 30 }),
      /differ by a factor of 2\.92/
    );
  });

  test('a bare number is not accepted as an annual rate', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, returnRate: 0.02, basis: 'fixed-term', termYears: 30 }),
      /tagged annual rate|ambiguous/
    );
  });

  test('a term that is not a whole number of months is refused, not truncated', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, basis: 'fixed-term', termYears: 20.05 }),
      /not a whole number of monthly payments/
    );
  });

  test('capital cannot be preserved at a non-positive real return', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({
        pot: 5000000, potBasis: 'today', basis: 'preserve',
        returnRate: annualEffective(0.06), returnBasis: 'nominal', inflation: 0.07, timing: ARREAR,
      }),
      /no real return to live on/
    );
  });

  test('preserving with an escalation other than inflation is a contradiction', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({
        pot: 5000000, potBasis: 'today', basis: 'preserve', escalation: 0.03,
        returnRate: annualEffective(0.02), returnBasis: 'real', inflation: 0.055, timing: ARREAR,
      }),
      /preserving PURCHASING POWER/
    );
  });

  test('a life-contingent income is refused without a mortality basis', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({ ...POT_ARGS, basis: 'life' }),
      /needs a life-annuity factor together with the mortality basis/
    );
    refuses(
      () => payout.declareLifeAnnuityFactor({
        factorPerAnnualRate: 12, timing: ADVANCE, method: 'woolhouse_three_term',
        mortalityBasis: { kind: 'none' },
      }),
      /will not fall back to one silently/
    );
  });

  test('correction (g): a monthly-payable factor must say how it was produced', () => {
    refuses(
      () => payout.declareLifeAnnuityFactor({
        factorPerAnnualRate: 12, paymentsPerYear: 12, timing: ADVANCE,
        mortalityBasis: { kind: 'parametric', sourceName: 'illustration' },
      }),
      /always-negative correction/
    );
    // An annual factor needs no adjustment method, so it is accepted.
    const annual = payout.declareLifeAnnuityFactor({
      factorPerAnnualRate: 12, paymentsPerYear: 1, timing: ADVANCE,
      mortalityBasis: { kind: 'parametric', sourceName: 'illustration' },
    });
    assert.strictEqual(annual.method, null);
  });

  test('a guaranteed income with no attribution has no standing to be compared', () => {
    refuses(
      () => payout.livingVsGuaranteed({
        capital: 5000000, guaranteedMonthlyIncome: 40000, inflation: 0.055,
        livingReturnRate: annualEffective(0.02), horizonYears: 30, timing: ADVANCE,
      }),
      /We do not price guaranteed annuities here/
    );
  });

  test('correction (f): the reachability guard is gated on timing', () => {
    const args = {
      capital: 100000, guaranteedMonthlyIncome: 150000, guaranteedEscalationAnnual: 0,
      guaranteedQuoteSource: 'a deliberately absurd figure, for the guard', inflation: 0.055,
      livingReturnRate: annualEffective(0.02), livingReturnBasis: 'real', horizonYears: 30,
    };
    // Paid in advance, the annuity factor tends to 1 as the rate rises, so an
    // income at or above the capital is unreachable at any rate.
    refuses(
      () => payout.livingVsGuaranteed({ ...args, timing: ADVANCE }),
      /can never support a first payment of .* at any rate of return/
    );
    // Paid in arrear the factor tends to zero, so the same guard would reject
    // valid input. It must not fire here.
    let err = null;
    try { payout.livingVsGuaranteed({ ...args, timing: ARREAR }); } catch (e) { err = e; }
    if (err) {
      assert.ok(
        !(err instanceof payout.PayoutRefusal && /at any rate of return/.test(err.message)),
        'the advance-only guard fired under arrear timing'
      );
    }
  });

  test('a replacement ratio is refused rather than computed across mixed money bases', () => {
    refuses(
      () => payout.replacementRatio({ firstRetirementIncomeNominal: 57348.26, currentMonthlySalary: 45000 }),
      /overstates the ratio by the whole inflation factor/
    );
    refuses(
      () => payout.replacementRatio({ firstRetirementIncomeNominal: 57348.26, finalMonthlySalary: 0 }),
      /undefined against a salary of zero/
    );
  });

  test('terminal capital worth more than the pot is refused', () => {
    refuses(
      () => payout.monthlyPayoutFromPot({
        ...POT_ARGS, basis: 'fixed-term', termYears: 30, terminalValueToday: 99000000,
      }),
      /worth more than the pot itself/
    );
  });
});

// ---------------------------------------------------------------------------
// 4. Regressions from the adversarial review
//
// Every test below fails against the code as it stood before that review. They
// are grouped by the shape of the defect rather than by function, because the
// shapes recur: an argument accepted and then discarded, a breakdown that does
// not add up, and a guess wearing a refusal's clothes.
// ---------------------------------------------------------------------------

describe('regression: an argument that is accepted must be used', () => {
  const QUOTE = Object.freeze({
    capital: 5339456.58,
    guaranteedMonthlyIncome: 42270.7,
    guaranteedQuoteSource: 'illustrative quote at 9.5% of capital, for this test',
    inflation: 0.055,
    livingReturnRate: annualEffective(0.02),
    livingReturnBasis: 'real',
    horizonYears: 30,
    timing: ADVANCE,
  });

  test('both real-return thresholds move with the guaranteed escalation', () => {
    // The whole defect in one assertion: these four quotes are four different
    // products and used to return byte-identical thresholds, because
    // guaranteedEscalationAnnual was validated, stamped onto the result and
    // then never read by either threshold.
    const forLife = new Set();
    const forHorizon = new Set();
    for (const e of [0, 0.03, 0.055, 0.08]) {
      const r = payout.livingVsGuaranteed({
        ...QUOTE,
        guaranteedEscalationAnnual: e,
        guaranteedEscalationFrequency: e === 0 ? null : 'monthly',
      });
      forLife.add(r.livingAnnuityWinsIf.netRealReturnForLife.annualEffective);
      forHorizon.add(r.livingAnnuityWinsIf.netRealReturnForHorizon.annualEffective);
    }
    assert.strictEqual(forLife.size, 4, 'the for-life threshold ignores the escalation');
    assert.strictEqual(forHorizon.size, 4, 'the horizon threshold ignores the escalation');
  });

  test('a level-nominal quote is priced in REAL terms, as its label claims', () => {
    // Derived here without using the module: a level-nominal perpetuity-due
    // needs i = G/(capital-G) a month in NOMINAL terms, and the real bar is
    // that converted by exact Fisher. The old code reported the nominal figure
    // under an "in REAL terms" label — 10.01% where the true bar is 4.27%.
    const { capital, guaranteedMonthlyIncome: g, inflation } = QUOTE;
    const nominalMonthly = g / (capital - g);
    const nominalAnnual = Math.pow(1 + nominalMonthly, 12) - 1;
    const trueReal = (1 + nominalAnnual) / (1 + inflation) - 1;

    const r = payout.livingVsGuaranteed({ ...QUOTE, guaranteedEscalationAnnual: 0 });
    const reported = r.livingAnnuityWinsIf.netRealReturnForLife.annualEffective;
    assert.ok(
      Math.abs(reported - trueReal) < 1e-12,
      `expected the REAL bar ${trueReal}, got ${reported}`
    );
    // And the nominal figure it used to report is nowhere near it.
    assert.ok(Math.abs(nominalAnnual - trueReal) > 0.05, 'the two labels should be far apart');
    assert.match(r.livingAnnuityWinsIf.netRealReturnForLife.statement, /in REAL terms/);
  });

  test('a CPI-linked quote is unaffected, because escalation equals inflation there', () => {
    // The one case the old code got right, kept as a guard that the fix did not
    // move it: at e = inflation the stream IS level in real terms.
    // R26,697.28 a month in purchase-date rands, paid at each month-end: the
    // first CASH payment is that plus one month of inflation.
    const firstCash = 26697.28 * Math.pow(1.055, 1 / 12);
    const r = payout.livingVsGuaranteed({
      capital: 5339456.58,
      guaranteedMonthlyIncome: firstCash,
      guaranteedEscalationAnnual: 0.055,
      guaranteedEscalationFrequency: 'monthly',
      guaranteedQuoteSource: 'illustrative CPI-linked quote at 6.0% of capital, for this test',
      inflation: 0.055,
      livingReturnRate: annualEffective(0.02),
      livingReturnBasis: 'real',
      horizonYears: 30,
      timing: ARREAR,
    });
    // At e = inflation the real escalation is exactly zero, so the arrear form
    // is the level real perpetuity: real income / capital = 12 x 26,697.28 /
    // 5,339,456.58, i.e. 6.00% nominal convertible monthly to five decimals.
    // Asserted against the identity rather than against 0.06, because 0.5% of
    // the capital is 26,697.2829, not 26,697.28.
    const perMonth = 26697.28 / 5339456.58;
    assert.ok(
      Math.abs(r.livingAnnuityWinsIf.netRealReturnForLife.annualEffective
        - (Math.pow(1 + perMonth, 12) - 1)) < 1e-14,
      'the CPI-linked for-life threshold is no longer the level real perpetuity rate'
    );
    assert.ok(
      Math.abs(r.livingAnnuityWinsIf.netRealReturnForLife.annualNominalConvertibleMonthly - 0.06)
      < 1e-6
    );
  });

  test('an escalating quote must say whether it steps monthly or annually', () => {
    refuses(
      () => payout.livingVsGuaranteed({ ...QUOTE, guaranteedEscalationAnnual: 0.03 }),
      /steps monthly or on the policy anniversary/
    );
    const monthly = payout.livingVsGuaranteed({
      ...QUOTE, guaranteedEscalationAnnual: 0.03, guaranteedEscalationFrequency: 'monthly',
    });
    const annual = payout.livingVsGuaranteed({
      ...QUOTE, guaranteedEscalationAnnual: 0.03, guaranteedEscalationFrequency: 'annual',
    });
    assert.notStrictEqual(
      monthly.livingAnnuityWinsIf.netRealReturnForLife.annualEffective,
      annual.livingAnnuityWinsIf.netRealReturnForLife.annualEffective
    );
    assert.strictEqual(monthly.guaranteed.escalationFrequency, 'monthly');
    // A level quote does not step, so the question is not asked of it.
    assert.strictEqual(
      payout.livingVsGuaranteed({ ...QUOTE, guaranteedEscalationAnnual: 0 })
        .guaranteed.escalationFrequency,
      null
    );
  });

  test('the life-annuity factor timing cannot contradict the payout timing', () => {
    const lifeAnnuity = (t) => ({
      factorPerAnnualRate: 12.0, paymentsPerYear: 12, timing: t,
      interestAnnual: 0.04, expenseLoading: 0, method: 'woolhouse_three_term',
      mortalityBasis: { kind: 'parametric', sourceName: 'illustration', isIllustration: true },
    });
    const call = (t) => payout.monthlyPayoutFromPot({
      pot: 6000000, potBasis: 'nominal-at-retirement', basis: payout.PAYOUT_BASIS.LIFE,
      returnRate: annualEffective(0.04), returnBasis: 'nominal', inflation: 0.055,
      timing: ADVANCE, lifeAnnuity: lifeAnnuity(t),
    });
    // Matching timings still work.
    assert.strictEqual(call(ADVANCE).lifeAnnuityFactorUsed.timing, ADVANCE);
    // A mismatch used to produce a result whose income.timing and
    // lifeAnnuityFactorUsed.timing disagreed in print, with the first payment
    // deflated on the wrong offset and no refusal anywhere.
    refuses(
      () => call(ARREAR),
      /built on 'arrear' timing but this payout was asked for on 'advance'/
    );
  });
});

describe('regression: a breakdown must add up to its total in integer cents', () => {
  test('the accumulation columns reconcile exactly', () => {
    // These are the inputs the review found: the two parts rounded to
    // R587,822.27 and R12,819,741.28 against a total printed as R13,407,563.54.
    const r = payout.accumulate({
      lumpSum: 104885.65,
      monthlyContribution: 20066.85,
      years: 20,
      returnRate: annualEffective(0.09),
      returnBasis: 'nominal',
      inflation: 0.055,
      timing: ARREAR,
    });
    assert.strictEqual(
      r.summary.fromLumpSum.cents + r.summary.fromContributions.cents,
      r.summary.potNominalAtRetirement.cents,
      'the accumulation columns do not sum to the pot'
    );
  });

  test('the salary columns reconcile exactly', () => {
    const r = payout.replacementRatio({
      currentMonthlySalary: 30003.77,
      salaryGrowthAnnual: 0.055,
      yearsToRetirement: 20,
      monthlyRetirementContribution: 10007.13,
      firstRetirementIncomeNominal: 57348.26,
    });
    assert.strictEqual(
      r.finalSalary.netOfRetirementContributions.cents
      + r.finalSalary.contributionAtRetirement.cents,
      r.finalSalary.gross.cents,
      'net-of-contributions plus the contribution does not equal the gross salary'
    );
  });

  test('and they reconcile across a sweep, not just on the case that found them', () => {
    // A quarter of these used to fail. Independent rounding is not a rare
    // coincidence; it is a coin flip on the third cent.
    let checked = 0;
    for (let a = 0; a < 40; a++) {
      for (let b = 0; b < 40; b++) {
        const lumpSum = 100000 + a * 1234.57;
        const monthlyContribution = 20000 + b * 17.11;
        const acc = payout.accumulate({
          lumpSum, monthlyContribution, years: 20, returnRate: annualEffective(0.09),
          returnBasis: 'nominal', inflation: 0.055, timing: ARREAR,
        });
        assert.strictEqual(
          acc.summary.fromLumpSum.cents + acc.summary.fromContributions.cents,
          acc.summary.potNominalAtRetirement.cents,
          `accumulate did not reconcile at lumpSum ${lumpSum}, contribution ${monthlyContribution}`
        );
        const rr = payout.replacementRatio({
          currentMonthlySalary: 30000 + a * 3.77,
          salaryGrowthAnnual: 0.055,
          yearsToRetirement: 20,
          monthlyRetirementContribution: 10000 + b * 7.13,
          firstRetirementIncomeNominal: 57348.26,
        });
        assert.strictEqual(
          rr.finalSalary.netOfRetirementContributions.cents
          + rr.finalSalary.contributionAtRetirement.cents,
          rr.finalSalary.gross.cents,
          `replacementRatio did not reconcile at a=${a}, b=${b}`
        );
        checked += 2;
      }
    }
    assert.strictEqual(checked, 3200);
  });
});

describe('regression: the refusals must be reachable from the entry points', () => {
  test('no return basis is silently filled in on the way to netAnnualRates', () => {
    // Each of these used to be defaulted by the caller before netAnnualRates
    // could ever see `undefined`, which made its own refusal — "guessing this
    // wrong moves the answer by the whole inflation rate" — dead code from the
    // headline entry point. Omitting postRetirementReturnBasis returned
    // R8,582.99 a month against the correct R19,654.91.
    const noPre = { ...HEADLINE };
    delete noPre.preRetirementReturnBasis;
    refuses(() => payout.projectRetirementPayout(noPre), /returnBasis must be 'nominal'/);

    const noPost = { ...HEADLINE };
    delete noPost.postRetirementReturnBasis;
    refuses(() => payout.projectRetirementPayout(noPost), /returnBasis must be 'nominal'/);

    refuses(
      () => payout.accumulate({
        monthlyContribution: 20000, years: 20, returnRate: annualEffective(0.09),
        inflation: 0.055, timing: ARREAR,
      }),
      /returnBasis must be 'nominal'/
    );
    refuses(
      () => payout.livingVsGuaranteed({
        capital: 5339456.58, guaranteedMonthlyIncome: 42270.7, guaranteedEscalationAnnual: 0,
        guaranteedQuoteSource: 'illustrative quote, for this test', inflation: 0.055,
        livingReturnRate: annualEffective(0.02), horizonYears: 30, timing: ADVANCE,
      }),
      /returnBasis must be 'nominal'/
    );
  });

  test('the income escalation is never guessed to be inflation', () => {
    // The module refused escalationFrequency, worth about 2.5%, while guessing
    // escalation, worth 1.86x on the first payment.
    refuses(
      () => payout.monthlyPayoutFromPot({
        pot: 5000000, potBasis: 'today', basis: 'fixed-term', termYears: 30,
        returnRate: annualEffective(0.02), returnBasis: 'real', inflation: 0.055,
        timing: ADVANCE, escalationFrequency: 'monthly',
      }),
      /state the income escalation explicitly/
    );
    refuses(
      () => payout.requiredPotForIncome({
        monthlyIncome: 40000, incomeBasis: 'today', termYears: 30,
        returnRate: annualEffective(0.02), returnBasis: 'real', inflation: 0.055,
        timing: ADVANCE, escalationFrequency: 'monthly',
      }),
      /state the income escalation explicitly/
    );
    // The two readings it was choosing between, to show the size of the guess.
    const shared = {
      pot: 5000000, potBasis: 'today', basis: 'fixed-term', termYears: 30,
      returnRate: annualEffective(0.02), returnBasis: 'real', inflation: 0.055,
      timing: ADVANCE, escalationFrequency: 'monthly',
    };
    const level = payout.monthlyPayoutFromPot({ ...shared, escalation: 0 });
    const cpi = payout.monthlyPayoutFromPot({ ...shared, escalation: 0.055 });
    const ratio = level.income.firstPayment.nominal.rands / cpi.income.firstPayment.nominal.rands;
    assert.ok(ratio > 1.8 && ratio < 1.95, `expected a ~1.86x gap, got ${ratio.toFixed(4)}x`);
  });

  test('requiredPotForIncome applies the same guards as fixedTermPayout', () => {
    const base = {
      monthlyIncome: 40000, incomeBasis: 'today', returnRate: annualEffective(0.02),
      returnBasis: 'real', inflation: 0.055, timing: ADVANCE,
      escalation: 0.055, escalationFrequency: 'monthly',
    };
    // A zero term used to return a required pot of R0 with an implied drawdown
    // rate of Infinity, which serialises to `null` and reads as "withheld".
    refuses(() => payout.requiredPotForIncome({ ...base, termYears: 0 }), /term of zero months/);
    refuses(
      () => payout.requiredPotForIncome({ ...base, termYears: 30, terminalValueToday: -5000000 }),
      /terminalValueToday cannot be negative/
    );
    // And the legitimate call still works, so the guards are not over-broad.
    const ok = payout.requiredPotForIncome({ ...base, termYears: 30, terminalValueToday: 0 });
    assert.ok(Number.isFinite(ok.impliedInitialDrawdownRate.value));
  });

  test('a target replacement ratio that is not a rate is refused, not silently NaN', () => {
    // '80%' made every comparison false, so the shortfall branch was skipped
    // and the result read "on target, R0.00 short".
    assert.throws(
      () => payout.replacementRatio({
        finalMonthlySalary: 100000, firstRetirementIncomeNominal: 50000, targetRatio: '80%',
      }),
      /targetRatio/
    );
    const r = payout.replacementRatio({
      finalMonthlySalary: 100000, firstRetirementIncomeNominal: 50000, targetRatio: 0.8,
    });
    assert.strictEqual(r.target.shortfallIncomeMonthly.cents, 3000000);
  });

  test('a life-annuity factor states a whole number of instalments a year', () => {
    const build = (m) => () => payout.declareLifeAnnuityFactor({
      factorPerAnnualRate: 12.0, paymentsPerYear: m, timing: ADVANCE,
      method: 'woolhouse_three_term',
      mortalityBasis: { kind: 'parametric', sourceName: 'illustration' },
    });
    // 0.5 is a plausible slip for "semi-annual" and used to quote R1,000,000 a
    // payment where the answer is R41,666.67 — twenty-four times too much.
    for (const m of [0.5, 0, -12, 12.7, Number.NaN]) {
      refuses(build(m), /whole number of instalments a year/);
    }
    assert.strictEqual(build(12)().paymentsPerYear, 12);
    assert.strictEqual(build(1)().paymentsPerYear, 1);
  });

  test('a malformed drawdown band is refused, never turned into a breach verdict', () => {
    // 0.05 >= NaN is false, so a NaN minimum produced withinBand: false — a
    // breach against a limit that does not exist, from the one function whose
    // job is to withhold the verdict rather than invent the limit.
    refuses(
      () => payout.checkDrawdownBand(0.05, { minRate: Number.NaN, maxRate: 0.175, provenance: 'x' }),
      /finite decimals/
    );
    refuses(
      () => payout.checkDrawdownBand(0.05, { minRate: 0.025, maxRate: Number.NaN, provenance: 'x' }),
      /finite decimals/
    );
    refuses(
      () => payout.checkDrawdownBand(0.05, { minRate: 0.175, maxRate: 0.025, provenance: 'x' }),
      /below its minimum/
    );
    // The limits are statutory, so they arrive with a source or not at all.
    refuses(
      () => payout.checkDrawdownBand(0.05, { minRate: 0.025, maxRate: 0.175 }),
      /must carry its own provenance/
    );
    const ok = payout.checkDrawdownBand(0.05, {
      minRate: 0.025, maxRate: 0.175, sourceUrl: 'supplied by the caller for this test',
    });
    assert.strictEqual(ok.withinBand, true);
  });

  test('the escalating factor refuses an inconsistent Fisher triple', () => {
    const good = {
      nominalAnnual: 0.09,
      realAnnual: realFromNominal(0.09, 0.055),
      inflation: 0.055,
      escalation: 0.055,
      escalationFrequency: 'monthly',
      months: 360,
      timing: ADVANCE,
    };
    const ok = payout.escalatingAnnuityPvFactor(good);
    assert.ok(ok > 100 && ok < 400, `sanity: factor ${ok}`);
    // realAnnual: -0.5 against a 9% nominal used to return a factor eighty
    // million times too large, silently.
    refuses(
      () => payout.escalatingAnnuityPvFactor({ ...good, realAnnual: -0.5 }),
      /must satisfy Fisher exactly/
    );
  });
});

describe('regression: the drawdown band is attached to the products it governs', () => {
  const LIVING = {
    pot: 5000000, potBasis: 'today', returnRate: annualEffective(0.02),
    returnBasis: 'real', inflation: 0.055, timing: ADVANCE,
  };
  const BAND = {
    minRate: 0.025, maxRate: 0.175, provenance: 'supplied by the caller for this test',
  };

  test('the preserve basis is a living annuity, so it gets the caveat and the check', () => {
    // 'preserve' is the basis most likely to sit UNDER a statutory minimum —
    // this one draws 1.98% — and it used to get neither a check nor a caveat,
    // because the gate was written against 'fixed-term' alone.
    const without = payout.monthlyPayoutFromPot({ ...LIVING, basis: payout.PAYOUT_BASIS.PRESERVE });
    assert.ok(without.initialDrawdownRate.value < 0.025, 'expected a rate below a 2.5% floor');
    assert.strictEqual(without.drawdownBandCheck, null);
    assert.ok(
      without.caveats.some((c) => /drawdown band/i.test(c)),
      'a living annuity with no band supplied must say so'
    );

    const withBand = payout.monthlyPayoutFromPot({
      ...LIVING, basis: payout.PAYOUT_BASIS.PRESERVE, drawdownBand: BAND,
    });
    assert.strictEqual(withBand.drawdownBandCheck.withinBand, false);
  });

  test('a guaranteed life annuity has no drawdown rate and refuses a band', () => {
    const lifeArgs = {
      pot: 6000000, potBasis: 'nominal-at-retirement', basis: payout.PAYOUT_BASIS.LIFE,
      returnRate: annualEffective(0.04), returnBasis: 'nominal', inflation: 0.055, timing: ADVANCE,
      lifeAnnuity: {
        factorPerAnnualRate: 4.0, paymentsPerYear: 12, timing: ADVANCE,
        interestAnnual: 0.04, expenseLoading: 0, method: 'woolhouse_three_term',
        mortalityBasis: { kind: 'parametric', sourceName: 'illustration', isIllustration: true },
      },
    };
    const r = payout.monthlyPayoutFromPot(lifeArgs);
    // A factor of 4.0 gives a 25% "drawdown rate" — which used to be reported,
    // and judged against a living-annuity band, on a product that has no
    // drawdown at all.
    assert.strictEqual(r.initialDrawdownRate, null);
    assert.strictEqual(r.drawdownBandCheck, null);
    assert.ok(r.caveats.some((c) => /no drawdown rate/i.test(c)), 'the reason must be stated');
    refuses(
      () => payout.monthlyPayoutFromPot({ ...lifeArgs, drawdownBand: BAND }),
      /does not govern the 'life' basis/
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Regressions from the independent recheck of the first fix pass
// ---------------------------------------------------------------------------

describe('regression: the guaranteed quote is read as the cash it pays', () => {
  const LEVEL = Object.freeze({
    capital: 5339456.58,
    guaranteedMonthlyIncome: 42270.7,
    guaranteedQuoteSource: 'illustrative quote at 9.5% of capital, for this test',
    inflation: 0.055,
    livingReturnRate: annualEffective(0.02),
    livingReturnBasis: 'real',
    horizonYears: 30,
  });

  // Independent of the module: the quote pays G in cash at month t (month-end
  // under arrear, month-start under advance), stepping as stated; capital is
  // spent at month 0. The break-even NOMINAL return is found by bisection on an
  // explicit summation, then converted by exact Fisher.
  function pvOfQuote({ g, e, freq, timing, months, nominalAnnual }) {
    const v = Math.pow(1 + nominalAnnual, -1 / 12);
    let pv = 0;
    let disc = timing === ADVANCE ? 1 : v;
    for (let t = 1; t <= months; t++) {
      const step = e === 0 ? 1
        : freq === 'annual' ? Math.pow(1 + e, Math.floor((t - 1) / 12))
          : Math.pow(1 + e, (t - 1) / 12);
      pv += g * step * disc;
      disc *= v;
    }
    return pv;
  }
  function breakEvenReal({ capital, g, e, freq, timing, months, inflation }) {
    // A long enough sum stands in for the perpetuity; the bracket's floor sits
    // just above e, where a perpetuity growing as fast as money diverges.
    let lo = months > 5000 ? e + 1e-7 : -0.5;
    let hi = 3;
    for (let k = 0; k < 200; k++) {
      const mid = (lo + hi) / 2;
      if (pvOfQuote({ g, e, freq, timing, months, nominalAnnual: mid }) > capital) lo = mid;
      else hi = mid;
    }
    return (1 + (lo + hi) / 2) / (1 + inflation) - 1;
  }

  test('omitting the guaranteed escalation is refused, not read as a level quote', () => {
    // Defaulting it to 0 priced a CPI-linked quote as level-nominal: on the
    // CPI-linked worked example the for-life bar fell from 6.17% real to 0.66%
    // real, with no refusal and no caveat.
    const cpi = {
      capital: 5339456.58, guaranteedMonthlyIncome: 26697.28,
      guaranteedQuoteSource: 'illustrative CPI-linked quote, for this test', inflation: 0.055,
      livingReturnRate: annualEffective(0.02), livingReturnBasis: 'real',
      horizonYears: 30, timing: ARREAR,
    };
    refuses(() => payout.livingVsGuaranteed(cpi), /state how the guaranteed income escalates/);
    refuses(
      () => payout.livingVsGuaranteed({ ...cpi, guaranteedEscalationFrequency: 'monthly' }),
      /state how the guaranteed income escalates/
    );
    refuses(
      () => payout.livingVsGuaranteed({ ...cpi, guaranteedEscalationAnnual: null }),
      /state how the guaranteed income escalates/
    );
    // Stated, both readings still work, and they are far apart — the size of
    // the guess the default was making.
    const level = payout.livingVsGuaranteed({ ...cpi, guaranteedEscalationAnnual: 0 });
    const linked = payout.livingVsGuaranteed({
      ...cpi, guaranteedEscalationAnnual: 0.055, guaranteedEscalationFrequency: 'monthly',
    });
    assert.ok(
      linked.livingAnnuityWinsIf.netRealReturnForLife.annualEffective
      - level.livingAnnuityWinsIf.netRealReturnForLife.annualEffective > 0.05
    );
  });

  for (const timing of [ARREAR, ADVANCE]) {
    for (const [e, freq] of [[0, null], [0.03, 'monthly'], [0.03, 'annual'], [0.055, 'monthly'],
      [0.055, 'annual'], [0.08, 'annual']]) {
      test(`both bars are the Fisher conversion of the cash break-even (${timing}, e=${e}${freq ? ` ${freq}` : ''})`, () => {
        // Under arrear the bars used to treat G as the month-0 REAL value of the
        // first payment, i.e. a first cash payment of G x 1.055^(1/12). The
        // result prints G as firstMonthlyPayment and the capital-return clock
        // pays G in cash, so the bars were 4-5bp too high at every escalation.
        const r = payout.livingVsGuaranteed({
          ...LEVEL, guaranteedEscalationAnnual: e, guaranteedEscalationFrequency: freq, timing,
        });
        const common = { capital: LEVEL.capital, g: LEVEL.guaranteedMonthlyIncome, e, freq, timing, inflation: LEVEL.inflation };
        const life = breakEvenReal({ ...common, months: 18000 });
        const horizon = breakEvenReal({ ...common, months: 360 });
        const w = r.livingAnnuityWinsIf;
        assert.ok(
          Math.abs(w.netRealReturnForLife.annualEffective - life) < 1e-9,
          `for life: expected ${life}, got ${w.netRealReturnForLife.annualEffective}`
        );
        assert.ok(
          Math.abs(w.netRealReturnForHorizon.annualEffective - horizon) < 1e-9,
          `horizon: expected ${horizon}, got ${w.netRealReturnForHorizon.annualEffective}`
        );
      });
    }
  }

  test('the arrear for-life bar is a true "only if", checked in cash', () => {
    // A fund that pays R42,270.70 at every month-end and nets 2bp LESS than
    // the stated bar must run dry; 2bp MORE must never dip below the capital.
    // The old bar (4.238%) failed the first half: at 4.218% the fund reached
    // R176m after a century.
    const r = payout.livingVsGuaranteed({ ...LEVEL, guaranteedEscalationAnnual: 0, timing: ARREAR });
    const bar = r.livingAnnuityWinsIf.netRealReturnForLife.annualEffective;
    const run = (realAnnual) => {
      const iMonthly = Math.pow((1 + realAnnual) * (1 + LEVEL.inflation), 1 / 12) - 1;
      let balance = LEVEL.capital;
      let lowest = balance;
      for (let t = 1; t <= 1200; t++) {
        balance = balance * (1 + iMonthly) - LEVEL.guaranteedMonthlyIncome;
        lowest = Math.min(lowest, balance);
      }
      return lowest;
    };
    assert.ok(run(bar - 0.0002) < 0, `2bp under the bar of ${bar} did not run dry`);
    assert.ok(run(bar + 0.0002) >= LEVEL.capital - 1e-6, `2bp over the bar of ${bar} dipped`);
  });

  test('the arrear horizon bar spends the capital to the cent over the horizon, in cash', () => {
    for (const [e, freq] of [[0, null], [0.055, 'monthly'], [0.03, 'annual']]) {
      const r = payout.livingVsGuaranteed({
        ...LEVEL, guaranteedEscalationAnnual: e, guaranteedEscalationFrequency: freq, timing: ARREAR,
      });
      const real = r.livingAnnuityWinsIf.netRealReturnForHorizon.annualEffective;
      const iMonthly = Math.pow((1 + real) * (1 + LEVEL.inflation), 1 / 12) - 1;
      let balance = LEVEL.capital;
      for (let t = 1; t <= 360; t++) {
        const step = e === 0 ? 1
          : freq === 'annual' ? Math.pow(1 + e, Math.floor((t - 1) / 12)) : Math.pow(1 + e, (t - 1) / 12);
        balance = balance * (1 + iMonthly) - LEVEL.guaranteedMonthlyIncome * step;
      }
      assert.ok(Math.abs(balance) < 0.01, `e=${e} ${freq}: R${balance.toFixed(2)} left after 30 years`);
    }
  });

  test('the capital-return clock pays the stated steps, monthly or on the anniversary', () => {
    // Not a defect, but a value no golden pins: it moved from 12.147842 to
    // 11.932382 when the CPI-linked goldens began stating monthly steps. Both
    // are right for their own schedule; this keeps each one honest.
    const cumulative = (g, e, freq, capital) => {
      let paid = 0;
      for (let t = 1; t < 100000; t++) {
        const pay = freq === 'annual' ? g * Math.pow(1 + e, Math.floor((t - 1) / 12)) : g * Math.pow(1 + e, (t - 1) / 12);
        if (paid + pay >= capital) return (t - 1 + (capital - paid) / pay) / 12;
        paid += pay;
      }
      throw new Error('never repaid');
    };
    for (const freq of ['monthly', 'annual']) {
      const r = payout.livingVsGuaranteed({
        ...LEVEL, guaranteedMonthlyIncome: 26697.28, guaranteedEscalationAnnual: 0.055,
        guaranteedEscalationFrequency: freq, timing: ADVANCE,
      });
      const expected = cumulative(26697.28, 0.055, freq, LEVEL.capital);
      assert.ok(
        Math.abs(r.livingAnnuityWinsIf.orDeathWithinYearsOfPurchase.years - expected) < 1e-9,
        `${freq}: expected ${expected}, got ${r.livingAnnuityWinsIf.orDeathWithinYearsOfPurchase.years}`
      );
    }
  });
});

describe('regression: a withheld column cannot absorb a rounding residue', () => {
  test('when the contribution exceeds the salary, the contribution is its own rounding', () => {
    // The net column is withheld (null) here, so there is nothing for the
    // contribution to reconcile with. Pushing the residue onto it anyway left
    // the one printed part a cent off: 29,451,232 against 29,451,231.
    const r = payout.replacementRatio({
      currentMonthlySalary: 83844.49, salaryGrowthAnnual: 0.055, yearsToRetirement: 20,
      monthlyRetirementContribution: 100937.90, firstRetirementIncomeNominal: 57348.26,
    });
    assert.strictEqual(r.finalSalary.netOfRetirementContributions, null);
    assert.strictEqual(r.finalSalary.contributionAtRetirement.cents, 29451231);
    assert.strictEqual(r.finalSalary.contributionAtRetirement.cents,
      Math.round(100937.90 * Math.pow(1.055, 20) * 100));
    assert.strictEqual(r.finalSalary.gross.cents, Math.round(83844.49 * Math.pow(1.055, 20) * 100));
  });

  test('and across a sweep of contributions between one and two salaries', () => {
    let moved = 0;
    for (let a = 0; a < 60; a++) {
      for (let b = 0; b < 60; b++) {
        const salary = 20000 + a * 1234.57;
        const contribution = salary * (1 + b / 60) + 0.37;
        const r = payout.replacementRatio({
          currentMonthlySalary: salary, salaryGrowthAnnual: 0.055, yearsToRetirement: 20,
          monthlyRetirementContribution: contribution, firstRetirementIncomeNominal: 57348.26,
        });
        assert.strictEqual(r.finalSalary.netOfRetirementContributions, null);
        const own = Math.round(contribution * Math.pow(1.055, 20) * 100);
        if (r.finalSalary.contributionAtRetirement.cents !== own) moved++;
      }
    }
    assert.strictEqual(moved, 0, `${moved} of 3,600 printed contributions were shifted off their own rounding`);
  });
});

// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------

test('src/lib/payout.js is pure — no host, no clock, no randomness', () => {
  const src = readFileSync(join(HERE, '..', 'src', 'lib', 'payout.js'), 'utf8');
  // Built by concatenation so this test file does not itself trip a repository
  // grep for the same names.
  const banned = ['doc' + 'ument', 'win' + 'dow', 'local' + 'Storage', 'fet' + 'ch(', 'Da' + 'te', 'Math.ran' + 'dom'];
  for (const word of banned) {
    assert.ok(!src.includes(word), `payout.js mentions ${word}, which src/lib must never touch`);
  }
});
