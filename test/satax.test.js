// Tests for src/lib/satax.js.
//
// Three kinds of test, in order of how much they are worth:
//
//   1. GOLDEN cases replayed from test/golden/satax.json, every expected value
//      derived by hand from a published table, never from running this module.
//   2. INVARIANTS that hold for any table, including one a user has edited in
//      the interface — the base-amount chain above all, which is the cheapest
//      possible defence against a mistyped bracket and the one thing that can
//      be checked without knowing which of two disagreeing tables is right.
//   3. REFUSALS. Every place the module declines to answer is asserted to
//      decline, with a reason a person can read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { toCents } from '../src/lib/money.js';
import * as satax from '../src/lib/satax.js';

const {
  TaxRefusal,
  TaxDataError,
  assertBracketChain,
  bracketFor,
  bracketTaxCents,
  bracketDeltaCents,
  taxThreshold,
  incomeTax,
  taxDelta,
  section11FRelief,
  retirementLumpSumTax,
  withdrawalLumpSumTax,
  twoPotSavingsWithdrawal,
  deMinimisAnnuitisationCheck,
} = satax;

const HERE = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'satax.json'), 'utf8'));
const TAX = golden.taxData;

// A convenience alias so the invariant tests read like the goldens.
const INCOME_BRACKETS = TAX.incomeTax.brackets;
const RETIREMENT_BRACKETS = TAX.retirementLumpSum.brackets;
const WITHDRAWAL_BRACKETS = TAX.withdrawalLumpSum.brackets;

// ---------------------------------------------------------------------------
// Golden harness
// ---------------------------------------------------------------------------

// Positional signatures. Everything not listed here takes one options object,
// which is the house style for anything with more than two inputs.
const POSITIONAL = {
  assertBracketChain: ['brackets', 'options'],
  bracketFor: ['brackets', 'amount'],
  bracketTaxCents: ['brackets', 'amount'],
  bracketDeltaCents: ['brackets', 'base', 'extra'],
};

/** "$" is the whole tax data bundle; "$a.b" is a path into it. */
function resolve(value) {
  if (typeof value === 'string' && value.startsWith('$')) {
    const path = value.slice(1);
    if (path === '') return TAX;
    return path.split('.').reduce((acc, key) => acc[key], TAX);
  }
  if (Array.isArray(value)) return value.map(resolve);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v)]));
  }
  return value;
}

function tolFor(tol, field) {
  if (typeof tol === 'number') return tol;
  if (tol !== null && typeof tol === 'object') {
    return tol[field] ?? tol.default ?? 0;
  }
  return 0;
}

function compare(actual, expected, tol, label) {
  if (typeof expected === 'number' && typeof actual === 'number') {
    assert.ok(
      Math.abs(actual - expected) <= tol,
      `${label}: expected ${expected} +/- ${tol}, got ${actual} (out by ${actual - expected})`,
    );
    return;
  }
  assert.deepStrictEqual(actual, expected, `${label}: expected ${JSON.stringify(expected)}`);
}

test('golden cases replay exactly', async (t) => {
  assert.ok(golden.cases.length > 0, 'the golden file has no cases');
  for (const c of golden.cases) {
    await t.test(`${c.id} (${c.fn})`, () => {
      const fn = satax[c.fn];
      assert.equal(typeof fn, 'function', `satax exports no function named ${c.fn}`);
      const args = resolve(c.args);
      const order = POSITIONAL[c.fn];
      const result = order ? fn(...order.map((k) => args[k])) : fn(args);

      if (c.expect !== null && typeof c.expect === 'object' && !Array.isArray(c.expect)) {
        for (const [field, want] of Object.entries(c.expect)) {
          assert.ok(field in result, `${c.id}: the result has no field "${field}"`);
          compare(result[field], want, tolFor(c.tol, field), `${c.id}.${field}`);
        }
      } else {
        compare(result, c.expect, tolFor(c.tol, 'value'), c.id);
      }
    });
  }
});

test('the golden file is well formed and not self-referential', () => {
  // A golden whose expected value came from running the code under test is a
  // snapshot of whatever that code did, bug included.
  const selfReferential = /our output|this code|the app|observed/i;
  const seen = new Set();
  for (const c of golden.cases) {
    for (const key of ['id', 'fn', 'args', 'expect', 'tol', 'unit', 'source', 'note']) {
      assert.ok(key in c, `golden case ${c.id ?? '(unnamed)'} is missing "${key}"`);
    }
    assert.ok(!seen.has(c.id), `duplicate golden id: ${c.id}`);
    seen.add(c.id);
    assert.ok(
      !selfReferential.test(c.source),
      `golden ${c.id} cites itself rather than a source: ${c.source}`,
    );
    assert.ok(c.source.length > 40, `golden ${c.id} has a source too short to be checkable`);
  }
});

test('every public function has at least one worked example', () => {
  const covered = new Set(golden.cases.map((c) => c.fn));
  const publicFns = Object.entries(satax)
    .filter(([, v]) => typeof v === 'function' && !/^[A-Z]/.test(v.name))
    .map(([name]) => name);
  for (const name of publicFns) {
    assert.ok(covered.has(name), `no golden case exercises ${name}()`);
  }
});

// ---------------------------------------------------------------------------
// The chain invariant — including on a table a user has edited
// ---------------------------------------------------------------------------

test('every shipped table chains exactly', () => {
  // Stated as an explicit requirement in the source material: each base amount
  // must equal the cumulative tax at its own bracket start.
  for (const [label, brackets] of [
    ['income tax table', INCOME_BRACKETS],
    ['retirement lump sum tax table', RETIREMENT_BRACKETS],
    ['withdrawal lump sum tax table', WITHDRAWAL_BRACKETS],
  ]) {
    const result = assertBracketChain(brackets, { label });
    assert.equal(result.ok, true);
    assert.equal(result.linksChecked, brackets.length - 1);
    // And spelled out link by link, so a silently-empty chain cannot pass.
    for (const link of result.chain) {
      assert.equal(
        toCents(link.statedBase),
        toCents(link.expectedBase),
        `${label} bracket ${link.index + 1} does not chain`,
      );
    }
  }
});

test('a mistyped base amount in a user-edited table is refused, not absorbed', () => {
  // The realistic failure: someone pastes a bracket table off an aggregator
  // site and one base amount is a year out of date.
  const edited = INCOME_BRACKETS.map((b) => ({ ...b }));
  edited[4].base = 185000; // should be 185215

  assert.throws(
    () => assertBracketChain(edited, { label: 'income tax table' }),
    (err) => {
      assert.ok(err instanceof TaxDataError, 'wrong error type');
      assert.match(err.reason, /does not add up/);
      assert.match(err.reason, /185215\.00|185 215/); // names the figure it expected
      assert.equal(err.detail.index, 4);
      assert.equal(err.detail.differenceCents, -21500);
      return true;
    },
  );

  // And the refusal reaches the calculators, not just the checker: nothing
  // computes a number off a table that provably does not add up.
  assert.throws(
    () => incomeTax({ taxableIncome: 800000, age: 40, taxData: { ...TAX, incomeTax: { ...TAX.incomeTax, brackets: edited } } }),
    TaxDataError,
  );
});

test('a table whose base amounts are all offset by a constant is refused', () => {
  // The link check compares each base against the one before it, so it is blind
  // to a constant added to every base: the differences still reconcile. The
  // chain has to be ANCHORED at zero as well, because the cumulative tax at the
  // first bracket's from = 0 is 0, and that is the one case no link reaches.
  const offset = INCOME_BRACKETS.map((b) => ({ ...b, base: b.base + 5000 }));
  assert.throws(
    () => assertBracketChain(offset, { label: 'income tax table' }),
    (err) => {
      assert.ok(err instanceof TaxDataError, 'wrong error type');
      assert.match(err.reason, /first bracket/);
      assert.match(err.reason, /5000\.00/);
      assert.equal(err.detail.index, 0);
      assert.equal(err.detail.expectedBase, 0);
      return true;
    },
  );

  // What the offset table computes if it is not refused: a R5 000 poll tax on
  // the first cent of income, and a threshold R27 777.78 below the published
  // one. Both are silent — every link in the table reconciles.
  const offsetData = { ...TAX, incomeTax: { ...TAX.incomeTax, brackets: offset } };
  assert.throws(() => incomeTax({ taxableIncome: 0.01, age: 40, taxData: offsetData }), TaxDataError);
  assert.throws(() => taxThreshold({ age: 40, taxData: offsetData }), TaxDataError);

  // The shipped tables all state a first base of 0, so nothing legitimate moves.
  for (const brackets of [INCOME_BRACKETS, RETIREMENT_BRACKETS, WITHDRAWAL_BRACKETS]) {
    assert.equal(toCents(brackets[0].base), 0);
    assert.equal(assertBracketChain(brackets, {}).ok, true);
  }
});

test('the three exported bracket helpers refuse a table that does not add up', () => {
  // These are not private helpers: they are exported, they are the natural
  // things for an interface to call to show "tax before rebates", and the
  // golden harness itself invokes them. A table this module refuses through
  // incomeTax() must not become a confident number through a lower door.
  const broken = INCOME_BRACKETS.map((b) => ({ ...b }));
  broken[4].base = 185000; // should be 185215

  // What each returned before the check was added, off that same broken table.
  assert.throws(() => bracketTaxCents(broken, 800000), TaxDataError); // returned 22563800
  assert.throws(() => bracketDeltaCents(broken, 700000, 100000), TaxDataError); // returned 3900000
  assert.throws(() => bracketFor(broken, 800000), TaxDataError); // returned index 4

  // The R215.00 the silent answer was out by, against the shipped table.
  assert.equal(bracketTaxCents(INCOME_BRACKETS, 800000), 22585300);
  assert.equal(22585300 - 22563800, 21500);

  // An empty or absent table is refused here too, rather than read as index 0.
  assert.throws(() => bracketTaxCents([], 1000), TaxDataError);
  assert.throws(() => bracketFor(undefined, 1000), TaxDataError);
});

test('a gap or an overlap between bands is refused', () => {
  const gapped = INCOME_BRACKETS.map((b) => ({ ...b }));
  gapped[0].to = 245000; // bracket 2 still starts at 245100
  assert.throws(() => assertBracketChain(gapped, { label: 'income tax table' }), (err) => {
    assert.match(err.reason, /gap or an overlap/);
    return true;
  });

  const openTop = INCOME_BRACKETS.map((b) => ({ ...b }));
  openTop[openTop.length - 1].to = 5000000;
  assert.throws(() => assertBracketChain(openTop, {}), (err) => {
    assert.match(err.reason, /top bracket/);
    return true;
  });

  const floating = INCOME_BRACKETS.map((b) => ({ ...b }));
  floating[0].from = 1; // the printed band starts at 1; the formula's does not
  assert.throws(() => assertBracketChain(floating, {}), (err) => {
    assert.match(err.reason, /must start at 0/);
    return true;
  });
});

test('the published thresholds equal rebates divided by the first bracket rate', () => {
  // A second, independent derivation of a figure the tax guide also prints.
  // The module inverts the table instead, so this is a genuine cross-check
  // rather than a restatement of the same arithmetic.
  const firstRate = INCOME_BRACKETS[0].rate;
  for (const [age, published] of [[40, 99000], [65, 153250], [75, 171300]]) {
    const t = taxThreshold({ age, taxData: TAX });
    assert.equal(t.threshold, published, `threshold at age ${age}`);
    assert.equal(t.rebates / firstRate, published, `rebates/rate at age ${age}`);
    assert.equal(incomeTax({ taxableIncome: published, age, taxData: TAX }).taxPayable, 0);
    // One rand over the threshold and tax starts.
    assert.ok(incomeTax({ taxableIncome: published + 1, age, taxData: TAX }).taxPayableCents > 0);
  }
});

test('rebate age tiers are inclusive at exactly 65 and exactly 75', () => {
  const at = (age) => incomeTax({ taxableIncome: 500000, age, taxData: TAX }).rebatesAvailable;
  assert.equal(at(64), 17820);
  assert.equal(at(65), 27585);
  assert.equal(at(74), 27585);
  assert.equal(at(75), 30834);
  assert.equal(at(120), 30834);
});

// ---------------------------------------------------------------------------
// taxDelta is the one marginal calculation
// ---------------------------------------------------------------------------

test('the two-pot PAYE is literally taxDelta', () => {
  const args = { income: 870000, extra: 30000, age: 40, taxData: TAX };
  const delta = taxDelta(args);
  const twoPot = twoPotSavingsWithdrawal({
    withdrawalAmount: 30000,
    savingsComponentBalance: 30000,
    otherTaxableIncomeThisYear: 870000,
    age: 40,
    taxData: TAX,
  });
  assert.equal(twoPot.payeCents, delta.deltaCents);
});

test('the section 11F saving is literally taxDelta, and the flat-rate shortcut is not', () => {
  const relief = section11FRelief({
    remuneration: 1021000,
    taxableIncomeBeforeDeduction: 1021000,
    contributions: 280775,
    age: 40,
    taxData: TAX,
  });
  const delta = taxDelta({ income: 1021000 - 280775, extra: 280775, age: 40, taxData: TAX });
  assert.equal(relief.taxSavingCents, delta.deltaCents);

  // The shortcut everyone reaches for, and the size of the error it makes.
  const shortcut = 0.41 * 280775;
  assert.equal(relief.flatMarginalShortcut, shortcut);
  assert.equal(relief.flatMarginalShortcutOverstatement, 2935.5);
  assert.ok(relief.taxSaving < shortcut, 'the shortcut must overstate, not understate');
  assert.match(relief.notes.join(' '), /blend of rates/);
});

test('taxDelta below the tax threshold is zero, not the bracket rate', () => {
  // Differencing tax BEFORE rebates would invent a charge here. Both
  // computations are clamped at zero first, so they cancel to nothing.
  const d = taxDelta({ income: 60000, extra: 20000, age: 40, taxData: TAX });
  assert.equal(d.deltaCents, 0);
  assert.equal(d.taxOnIncomePlusExtraCents, 0);
  assert.equal(d.effectiveRateOnExtra, 0);
});

test('a straddling amount is taxed at neither bracket rate', () => {
  const d = taxDelta({ income: 870000, extra: 30000, age: 40, taxData: TAX });
  assert.equal(d.crossesBracket, true);
  assert.ok(d.effectiveRateOnExtra > 0.39 && d.effectiveRateOnExtra < 0.41);
  assert.notEqual(d.effectiveRateOnExtra, d.statutoryMarginalRateBefore);
  assert.notEqual(d.effectiveRateOnExtra, d.statutoryMarginalRateAfter);
});

// ---------------------------------------------------------------------------
// The three treatments must not be interchangeable
// ---------------------------------------------------------------------------

test('the same R500 000 gets three different answers under the three rules', () => {
  const amount = 500000;
  const retirement = retirementLumpSumTax({ lumpSum: amount, taxData: TAX });
  const withdrawal = withdrawalLumpSumTax({ lumpSum: amount, taxData: TAX });
  const twoPot = twoPotSavingsWithdrawal({
    withdrawalAmount: amount,
    savingsComponentBalance: amount,
    otherTaxableIncomeThisYear: 1021000,
    age: 40,
    taxData: TAX,
  });

  assert.equal(retirement.taxPayableCents, 0); // inside the tax-free band
  assert.equal(withdrawal.taxPayableCents, 8505000); // R85 050.00
  assert.equal(twoPot.payeCents, 20500000); // R205 000.00 at 41%

  // If any two of these ever coincide, the tables have been conflated.
  const distinct = new Set([retirement.taxPayableCents, withdrawal.taxPayableCents, twoPot.payeCents]);
  assert.equal(distinct.size, 3);
  assert.equal(retirement.table, 'retirementLumpSum');
  assert.equal(withdrawal.table, 'withdrawalLumpSum');
});

test('a two-pot withdrawal gets no tax-free slice at all', () => {
  // Someone with no other income withdrawing R500 000 still pays income tax on
  // it. Neither the R550 000 retirement band nor the R27 500 withdrawal band
  // applies, and reaching for either would return this as tax free.
  const twoPot = twoPotSavingsWithdrawal({
    withdrawalAmount: 500000,
    savingsComponentBalance: 500000,
    otherTaxableIncomeThisYear: 0,
    age: 40,
    taxData: TAX,
  });
  const asRetirement = retirementLumpSumTax({ lumpSum: 500000, taxData: TAX });
  assert.equal(asRetirement.taxPayableCents, 0);
  assert.ok(twoPot.payeCents > 0, 'a two-pot withdrawal is never tax free by table');
  assert.match(twoPot.notes.join(' '), /No tax-free amount applies/);
});

test('a prior withdrawal permanently raises the tax on a later retirement lump sum', () => {
  const clean = retirementLumpSumTax({ lumpSum: 1000000, taxData: TAX });
  const bitten = retirementLumpSumTax({
    lumpSum: 1000000,
    priorWithdrawalLumpSums: 300000,
    taxData: TAX,
  });
  assert.equal(bitten.taxPayableCents - clean.taxPayableCents, 9405000); // R94 050.00
  assert.match(withdrawalLumpSumTax({ lumpSum: 300000, taxData: TAX }).notes.join(' '), /decades from now/);
});

test('priors past the top bracket leave no tax-free band, and the answer says so', () => {
  const r = retirementLumpSumTax({
    lumpSum: 100000,
    priorRetirementLumpSums: 1300000,
    taxData: TAX,
  });
  assert.equal(r.taxFreePortionRemaining, 0);
  assert.equal(r.taxPayableCents, toCents(0.36 * 100000));
  assert.match(r.notes.join(' '), /None of the tax-free first band is left/);
});

// ---------------------------------------------------------------------------
// Money reconciles exactly, in integer cents
// ---------------------------------------------------------------------------

test('a lump sum splits into tax and net cash with no residue', () => {
  for (const lumpSum of [0, 27500, 500000, 550000, 1000000, 1878600, 9999999.99]) {
    for (const fn of [retirementLumpSumTax, withdrawalLumpSumTax]) {
      const r = fn({ lumpSum, priorWithdrawalLumpSums: 123456.78, taxData: TAX });
      assert.strictEqual(
        r.taxPayableCents + r.netCashCents,
        toCents(lumpSum),
        `${fn.name} does not reconcile at ${lumpSum}`,
      );
      assert.ok(Number.isInteger(r.taxPayableCents) && Number.isInteger(r.netCashCents));
      assert.ok(r.taxPayableCents >= 0, 'tax on a lump sum can never be negative');
    }
  }
});

test('a two-pot payout splits into tax, debt, fee and cash with no residue', () => {
  const r = twoPotSavingsWithdrawal({
    withdrawalAmount: 30000,
    savingsComponentBalance: 100000,
    otherTaxableIncomeThisYear: 870000,
    age: 40,
    outstandingSarsDebt: 4321.99,
    fundAdministrationFee: 137.5,
    taxData: TAX,
  });
  assert.strictEqual(
    r.payeCents + r.sarsDebtDeductedCents + r.adminFeeDeductedCents + r.netInHandCents,
    toCents(30000),
  );
  assert.ok(Number.isInteger(r.netInHandCents));
});

test('fees and debt can never drive a payout negative', () => {
  const r = twoPotSavingsWithdrawal({
    withdrawalAmount: 5000,
    savingsComponentBalance: 5000,
    otherTaxableIncomeThisYear: 1021000,
    age: 40,
    outstandingSarsDebt: 100000,
    fundAdministrationFee: 100000,
    taxData: TAX,
  });
  assert.equal(r.netInHandCents, 0);
  assert.ok(r.sarsDebtDeductedCents + r.payeCents <= toCents(5000));
  assert.match(r.notes.join(' '), /capped at the remaining balance/);
});

test('the lump sum marginal rate is the tax on the next rand, not the band it sits in', () => {
  // Under the "boundary belongs to the lower band" rule a lookup at exactly
  // R550 000 finds the 0% band and reports "your next rand is tax free" to the
  // one taxpayer whose next rand is the first one taxed. Walk every boundary of
  // both tables from both sides and compare the reported figure against the
  // measured cost of one more rand of benefit.
  for (const [fn, brackets, priors] of [
    [retirementLumpSumTax, RETIREMENT_BRACKETS, 0],
    [withdrawalLumpSumTax, WITHDRAWAL_BRACKETS, 0],
    // And with priors, so the boundary is reached through the aggregate rather
    // than through the lump sum itself.
    [retirementLumpSumTax, RETIREMENT_BRACKETS, 100000],
    [withdrawalLumpSumTax, WITHDRAWAL_BRACKETS, 10000],
  ]) {
    for (let i = 1; i < brackets.length; i++) {
      for (const at of [brackets[i].from - 1, brackets[i].from, brackets[i].from + 1]) {
        const lumpSum = at - priors;
        if (lumpSum < 0) continue;
        const here = fn({ lumpSum, priorWithdrawalLumpSums: priors, taxData: TAX });
        const oneMore = fn({ lumpSum: lumpSum + 1, priorWithdrawalLumpSums: priors, taxData: TAX });
        const measured = (oneMore.taxPayableCents - here.taxPayableCents) / 100;
        assert.equal(
          here.marginalRateOnNextRand,
          measured,
          `${fn.name} at an aggregate of ${at} reports ${here.marginalRateOnNextRand} on the next ` +
            `rand but one more rand actually costs ${measured}`,
        );
      }
    }
  }

  // The specific case the whole defect is about, pinned by hand: the headline
  // R550 000. The band rate there is 0 and the next rand costs 18c, and both
  // are reported, under names that say which is which.
  const atTheBand = retirementLumpSumTax({ lumpSum: 550000, taxData: TAX });
  assert.equal(atTheBand.taxPayableCents, 0);
  assert.equal(atTheBand.marginalRate, 0, 'the band containing exactly 550 000 is the 0% one');
  assert.equal(atTheBand.marginalRateOnNextRand, 0.18);
  assert.equal(withdrawalLumpSumTax({ lumpSum: 27500, taxData: TAX }).marginalRateOnNextRand, 0.18);

  // Away from a boundary the two agree, which is why the existing goldens never
  // caught this.
  const inside = retirementLumpSumTax({ lumpSum: 1000000, taxData: TAX });
  assert.equal(inside.marginalRate, 0.27);
  assert.equal(inside.marginalRateOnNextRand, 0.27);
});

test('the section 11F net cost never goes negative when contributions carry forward', () => {
  // The deduction is drawn from this year's contributions PLUS the carry-
  // forward, so measuring the saving it earns against this year's contributions
  // alone mixes two denominators. Here that reported a net cost of MINUS
  // R9 510.00 and a 109.51% subsidy on a R100 000 contribution.
  const r = section11FRelief({
    remuneration: 1000000,
    taxableIncomeBeforeDeduction: 1000000,
    contributions: 100000,
    carryForwardFromPriorYear: 250000,
    age: 40,
    taxData: TAX,
  });
  assert.equal(r.contributionsAvailable, 350000);
  assert.equal(r.allowableDeduction, 275000);
  assert.equal(r.taxSaving, 109510);
  assert.equal(r.netCostOfContribution, 240490);
  assert.ok(Math.abs(r.effectiveSubsidyRate - 109510 / 350000) < 1e-12);
  // The columns reconcile against the pool they are measured on, exactly.
  assert.strictEqual(r.netCostOfContributionCents + r.taxSavingCents, toCents(350000));
  // And the answer says which pool, rather than asserting a basis it did not use.
  assert.match(r.notes.join(' '), /contributions in play/);

  // Neither figure can be violated by any correct table: the saving is a
  // difference across a drop of at most the allowable deduction, so it can
  // never exceed the pool the deduction came out of.
  for (const contributions of [0, 1, 2000, 50000, 100000, 430000]) {
    for (const carry of [0, 1, 12345.67, 250000, 900000]) {
      for (const age of [25, 40, 65, 75]) {
        for (const ti of [0, 99000, 400000, 1000000, 3000000]) {
          const f = section11FRelief({
            remuneration: ti,
            taxableIncomeBeforeDeduction: ti,
            contributions,
            carryForwardFromPriorYear: carry,
            age,
            taxData: TAX,
          });
          const label = `c=${contributions} cf=${carry} age=${age} ti=${ti}`;
          assert.ok(f.netCostOfContributionCents >= 0, `net cost went negative at ${label}`);
          assert.ok(
            f.effectiveSubsidyRate === null || f.effectiveSubsidyRate <= 1,
            `subsidy rate passed 100% at ${label}`,
          );
          assert.ok(f.taxSavingCents <= f.allowableDeductionCents, `saving exceeded the deduction at ${label}`);
          assert.strictEqual(
            f.netCostOfContributionCents + f.taxSavingCents,
            toCents(f.contributionsAvailable),
            `the columns do not reconcile at ${label}`,
          );
        }
      }
    }
  }
});

test('the section 11F figures reconcile', () => {
  const r = section11FRelief({
    remuneration: 1021000,
    taxableIncomeBeforeDeduction: 1021000,
    contributions: 280775,
    age: 40,
    taxData: TAX,
  });
  assert.strictEqual(r.taxWithContributionCents + r.taxSavingCents, r.taxWithoutContributionCents);
  assert.strictEqual(r.netCostOfContributionCents + r.taxSavingCents, toCents(280775));
  assert.strictEqual(
    r.allowableDeductionCents + r.disallowedCarriedForwardCents,
    toCents(r.contributionsAvailable),
  );
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

test('missing tax data is refused with a reason a person can read', () => {
  const cases = [
    [() => incomeTax({ taxableIncome: 1, age: 40, taxData: undefined }), /No tax data/],
    [() => incomeTax({ taxableIncome: 1, age: 40, taxData: { taxYear: '2026/27' } }), /no "incomeTax" section/],
    [
      () => incomeTax({ taxableIncome: 1, age: 40, taxData: { ...TAX, taxYear: undefined } }),
      /needs the text at "taxYear"/,
    ],
    [
      () =>
        incomeTax({
          taxableIncome: 1,
          age: 40,
          taxData: {
            ...TAX,
            incomeTax: { ...TAX.incomeTax, rebates: { ...TAX.incomeTax.rebates, secondaryFromAge: undefined } },
          },
        }),
      /secondaryFromAge/,
    ],
    [
      () => retirementLumpSumTax({ lumpSum: 1, taxData: { ...TAX, retirementLumpSum: {} } }),
      /retirement lump sum tax table is missing/,
    ],
  ];
  for (const [fn, pattern] of cases) {
    assert.throws(fn, (err) => {
      assert.ok(err instanceof TaxDataError, `expected a TaxDataError, got ${err.name}`);
      assert.match(err.reason, pattern);
      assert.equal(typeof err.reason, 'string');
      return true;
    });
  }
});

test('the unresolved section 11F third leg is refused rather than guessed', () => {
  // Two SARS-published sources word this limit differently and they bind
  // differently for anyone with a capital gain. Picking one silently would
  // hide an open question behind a confident number.
  const noBasis = { ...TAX, section11F: { ...TAX.section11F, thirdLegBasis: undefined } };
  assert.throws(
    () =>
      section11FRelief({
        remuneration: 1000000,
        taxableIncomeBeforeDeduction: 1000000,
        contributions: 100000,
        age: 40,
        taxData: noBasis,
      }),
    (err) => {
      assert.ok(err instanceof TaxDataError);
      assert.match(err.reason, /worded differently by the Act/);
      return true;
    },
  );

  // And the two readings really do differ, which is why the toggle exists.
  const args = {
    remuneration: 300000,
    taxableIncomeBeforeDeduction: 1000000,
    taxableCapitalGainIncluded: 800000,
    contributions: 250000,
    age: 40,
    taxData: TAX,
  };
  const act = section11FRelief({ ...args, thirdLegBasis: 'act' });
  const guide = section11FRelief({ ...args, thirdLegBasis: 'taxGuide' });
  // Act: limited to taxable income before the gain = 200 000.
  // Tax guide: limited to 27.5% of that = 55 000.
  assert.equal(act.allowableDeduction, 200000);
  assert.equal(guide.allowableDeduction, 55000);
  assert.equal(act.thirdLegBasis, 'act');
});

test('a fund split into components is refused rather than approximated', () => {
  assert.throws(
    () =>
      deMinimisAnnuitisationCheck({
        retirementInterest: 1200000,
        components: { vested: 400000, savings: 100000, retirement: 700000 },
        taxData: TAX,
      }),
    (err) => {
      assert.ok(err instanceof TaxRefusal);
      assert.match(err.reason, /three different answers inside one fund/);
      return true;
    },
  );
});

test('an unknown living annuity balance returns null, not a verdict', () => {
  const r = deMinimisAnnuitisationCheck({ retirementInterest: 1200000, taxData: TAX });
  assert.equal(r.livingAnnuityFullyCommutable, null);
  assert.equal(r.livingAnnuityBalance, null);
});

test('nonsense inputs are refused', () => {
  assert.throws(() => incomeTax({ taxableIncome: -1, age: 40, taxData: TAX }), TaxRefusal);
  assert.throws(() => incomeTax({ taxableIncome: 1000, age: 200, taxData: TAX }), TaxRefusal);
  assert.throws(() => taxDelta({ income: 1000, extra: -5000, age: 40, taxData: TAX }), (err) => {
    assert.match(err.reason, /assessed loss/);
    return true;
  });
  assert.throws(
    () =>
      section11FRelief({
        remuneration: 0,
        taxableIncomeBeforeDeduction: 100000,
        taxableCapitalGainIncluded: 200000,
        contributions: 1000,
        age: 40,
        taxData: TAX,
      }),
    (err) => {
      assert.match(err.reason, /larger than taxable income/);
      return true;
    },
  );
  assert.throws(
    () => deMinimisAnnuitisationCheck({ retirementInterest: 100000, vestedProvidentRights: 200000, taxData: TAX }),
    (err) => {
      assert.match(err.reason, /cannot exceed the whole/);
      return true;
    },
  );
});

test('two-pot ineligibility is answered, not thrown', () => {
  const tooSmall = twoPotSavingsWithdrawal({
    withdrawalAmount: 1999,
    savingsComponentBalance: 50000,
    age: 40,
    taxData: TAX,
  });
  assert.equal(tooSmall.allowed, false);
  assert.match(tooSmall.refusalReason, /not rounded up/);

  const tooBig = twoPotSavingsWithdrawal({
    withdrawalAmount: 60000,
    savingsComponentBalance: 50000,
    age: 40,
    taxData: TAX,
  });
  assert.equal(tooBig.allowed, false);
  assert.match(tooBig.refusalReason, /savings component holds/);

  const secondBite = twoPotSavingsWithdrawal({
    withdrawalAmount: 5000,
    savingsComponentBalance: 50000,
    withdrawalsAlreadyTakenThisTaxYear: 1,
    age: 40,
    taxData: TAX,
  });
  assert.equal(secondBite.allowed, false);
  assert.match(secondBite.refusalReason, /1 March to the end of February/);
  // No payout figure is offered beside a refusal.
  for (const r of [tooSmall, tooBig, secondBite]) {
    assert.equal(r.netInHand, null);
    assert.equal(r.paye, null);
  }
});

// ---------------------------------------------------------------------------
// Housekeeping the whole library depends on
// ---------------------------------------------------------------------------

test('every returned object is stamped with the tax year', () => {
  const results = [
    incomeTax({ taxableIncome: 500000, age: 40, taxData: TAX }),
    taxThreshold({ age: 40, taxData: TAX }),
    taxDelta({ income: 500000, extra: 1000, age: 40, taxData: TAX }),
    section11FRelief({
      remuneration: 500000,
      taxableIncomeBeforeDeduction: 500000,
      contributions: 10000,
      age: 40,
      taxData: TAX,
    }),
    retirementLumpSumTax({ lumpSum: 100000, taxData: TAX }),
    withdrawalLumpSumTax({ lumpSum: 100000, taxData: TAX }),
    twoPotSavingsWithdrawal({
      withdrawalAmount: 5000,
      savingsComponentBalance: 50000,
      age: 40,
      taxData: TAX,
    }),
    twoPotSavingsWithdrawal({
      withdrawalAmount: 1,
      savingsComponentBalance: 50000,
      age: 40,
      taxData: TAX,
    }),
    deMinimisAnnuitisationCheck({ retirementInterest: 400000, taxData: TAX }),
  ];
  for (const r of results) {
    assert.equal(r.taxYear, '2026/27', `unstamped result: ${JSON.stringify(Object.keys(r))}`);
  }
});

test('the module is pure', () => {
  // src/lib is a pure calculation layer: no ambient clock, no randomness, no
  // browser. Anything that reaches outside makes an answer irreproducible.
  const source = readFileSync(join(HERE, '..', 'src', 'lib', 'satax.js'), 'utf8');
  for (const forbidden of [
    /\bdocument\b/,
    /\bwindow\b/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bfetch\s*\(/,
    /new Date\b/,
    /\bDate\.now\b/,
    /\bMath\.random\b/,
    /\bprocess\./,
  ]) {
    assert.ok(!forbidden.test(source), `satax.js reaches outside itself: ${forbidden}`);
  }
});

test('bracket lookups are stable at every published boundary', () => {
  // Walk every boundary in every table from both sides. The tax is continuous
  // across a boundary (that is what the chain guarantees); the marginal rate
  // is not, and belongs to the lower band exactly at the boundary.
  for (const brackets of [INCOME_BRACKETS, RETIREMENT_BRACKETS, WITHDRAWAL_BRACKETS]) {
    for (let i = 1; i < brackets.length; i++) {
      const edge = brackets[i].from;
      assert.equal(bracketFor(brackets, edge).index, i - 1, `boundary ${edge} should sit in the lower band`);
      assert.equal(bracketFor(brackets, edge + 1).index, i);
      // Continuity: the two formulas agree at the boundary to the cent.
      const below = brackets[i - 1];
      const above = brackets[i];
      assert.strictEqual(
        toCents(below.base + below.rate * (edge - below.from)),
        toCents(above.base),
        `the table jumps at ${edge}`,
      );
      assert.strictEqual(bracketTaxCents(brackets, edge), toCents(above.base));
    }
  }
});

test('tax rises monotonically and never exceeds the income that produced it', () => {
  let previous = -1;
  for (let income = 0; income <= 3000000; income += 12345.67) {
    const r = incomeTax({ taxableIncome: income, age: 40, taxData: TAX });
    assert.ok(r.taxPayableCents >= previous, `tax fell as income rose at ${income}`);
    assert.ok(r.taxPayableCents <= toCents(income), `tax exceeded income at ${income}`);
    previous = r.taxPayableCents;
  }
});

test('the shipped assumptions wire up and reproduce the goldens', async (t) => {
  // The tables this app ships with live in assumptions.js, written alongside
  // this module. The check that matters is the one run against the REAL data,
  // so probe for it and say plainly when it is absent rather than passing
  // quietly on a fixture that only this file has ever seen.
  let store;
  try {
    store = await import('../src/lib/assumptions.js');
  } catch {
    t.skip('src/lib/assumptions.js is not present yet; the shipped figures cannot be checked from here');
    return;
  }
  if (typeof store.taxTable !== 'function' || typeof store.value !== 'function') {
    t.skip('assumptions.js does not expose taxTable() and value(); the wiring seam has moved');
    return;
  }

  const missing = satax.ASSUMPTION_IDS.filter((id) => {
    try {
      return store.value(id) === undefined;
    } catch {
      return true;
    }
  });
  if (missing.length > 0) {
    t.skip(`the assumptions store does not publish: ${missing.join(', ')}`);
    return;
  }

  const values = Object.fromEntries(satax.ASSUMPTION_IDS.map((id) => [id, store.value(id)]));
  const live = satax.taxDataFromAssumptions({ taxTable: store.taxTable('2026/27'), values });

  // 1. The shipped tables chain, which is the check this module exists to run
  //    on any table, shipped or edited.
  for (const [key, label] of [
    ['incomeTax', 'income tax table'],
    ['retirementLumpSum', 'retirement lump sum tax table'],
    ['withdrawalLumpSum', 'withdrawal lump sum tax table'],
  ]) {
    assert.equal(assertBracketChain(live[key].brackets, { label }).ok, true);
  }

  // 2. The shipped figures produce the same answers as the hand-derived
  //    fixture in the golden file. If the two ever diverge, one of them has
  //    picked up a figure from somewhere that cannot be sourced.
  assert.equal(incomeTax({ taxableIncome: 1021000, age: 40, taxData: live }).taxPayable, 296903);
  assert.equal(retirementLumpSumTax({ lumpSum: 1000000, taxData: live }).taxPayable, 101700);
  assert.equal(withdrawalLumpSumTax({ lumpSum: 500000, taxData: live }).taxPayable, 85050);
  assert.equal(
    twoPotSavingsWithdrawal({
      withdrawalAmount: 30000,
      savingsComponentBalance: 30000,
      otherTaxableIncomeThisYear: 870000,
      age: 40,
      taxData: live,
    }).paye,
    11960,
  );
  assert.equal(deMinimisAnnuitisationCheck({ retirementInterest: 1200000, taxData: live }).maxLumpSum, 400000);
  assert.equal(
    section11FRelief({
      remuneration: 1021000,
      taxableIncomeBeforeDeduction: 1021000,
      contributions: 280775,
      age: 40,
      taxData: live,
    }).taxSaving,
    112182.25,
  );
});

test('the wiring refuses a missing statutory figure instead of defaulting it', () => {
  const taxTable = {
    taxYear: '2026/27',
    income: INCOME_BRACKETS,
    rebates: { primary: 17820, secondary: 9765, tertiary: 3249, secondaryFromAge: 65, tertiaryFromAge: 75 },
    retirementLumpSum: RETIREMENT_BRACKETS,
    withdrawalLumpSum: WITHDRAWAL_BRACKETS,
  };
  const values = Object.fromEntries(
    satax.ASSUMPTION_IDS.map((id) => [id, id === 's11f.thirdLegExcludesCapitalGain' ? 1 : 1]),
  );
  delete values['s11f.annualCap'];
  assert.throws(() => satax.taxDataFromAssumptions({ taxTable, values }), (err) => {
    assert.ok(err instanceof TaxDataError);
    assert.match(err.reason, /s11f\.annualCap/);
    return true;
  });

  assert.throws(
    () =>
      satax.taxDataFromAssumptions({
        taxTable,
        values: { ...Object.fromEntries(satax.ASSUMPTION_IDS.map((id) => [id, 1])), 's11f.thirdLegExcludesCapitalGain': 2 },
      }),
    (err) => {
      assert.match(err.reason, /neither of its two settings/);
      return true;
    },
  );
});
