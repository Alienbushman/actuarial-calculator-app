// South African income tax, retirement fund tax and the two-pot rules.
//
// NOT ONE NUMBER IN THIS FILE IS A TAX FIGURE. Every bracket, rebate, cap,
// threshold and age tier arrives as `taxData`, which the app sources from
// assumptions.js where each figure carries {value, unit, asOf, sourceUrl,
// confidence, note} and is editable. A statutory number compiled into a
// formula module is a number nobody can check, correct, or date — and these
// change every March. If a figure is missing, this module REFUSES; it never
// falls back to a remembered default, because a remembered default is exactly
// the failure this design exists to prevent.
//
// THE THREE TAX TREATMENTS ARE DIFFERENT AND ARE CONSTANTLY CONFLATED.
// They live here as three separately-named functions reading three separately-
// named tables. There is deliberately no single function with a `mode` flag,
// because a flag is one typo away from paying a two-pot withdrawal the
// R550,000 retirement exemption it is not entitled to:
//
//   1. withdrawalLumpSumTax()   pre-retirement cash-out. First slice tax free
//                               at the withdrawal table's own (small) figure.
//   2. retirementLumpSumTax()   retirement / severance. A much larger tax-free
//                               slice, different brackets, same lifetime
//                               aggregate as (1).
//   3. twoPotSavingsWithdrawal() savings-component withdrawal. NO tax-free
//                               slice at all, NO retirement rates, NO
//                               deductions or exemptions — SARS taxes it by
//                               the annual-payment (bonus) directive method,
//                               which is the two-computation difference in
//                               taxDelta() below.
//
// THE MARGINAL-RATE SHORTCUT IS WRONG, and it is wrong in the direction that
// flatters the user. "Taxed at your marginal rate" is a description of the
// answer, not a method for getting it. SARS computes tax twice and subtracts:
// T(income + extra) - T(income). A big retirement contribution walks the
// taxpayer DOWN through brackets, so the relief is a blend of several rates;
// a two-pot withdrawal that straddles a bracket is taxed at a blend too.
// taxDelta() is the single implementation of that difference and every
// marginal question in this module routes through it.
//
// AGGREGATION IS THE LUMP SUM CALCULATION, NOT A FOOTNOTE. Both lump sum
// tables are applied to a lifetime running total: tax = T(aggregate including
// this benefit) - T(aggregate excluding it). A forgotten resignation cash-out
// from a decade ago can cost six figures at retirement. T(thisLumpSum) alone
// is correct only for someone who has never taken a cent, and every calculator
// that gets this wrong gets it wrong in the user's favour.
//
// Money crosses every boundary here as integer cents, and every difference is
// taken between two already-rounded cent figures, so tax + net === gross
// exactly, with no residue to explain away.

import { toCents, fromCents, requireFinite } from './money.js';

/**
 * A refusal the UI can render verbatim.
 *
 * `reason` is plain English aimed at the person using the calculator, not at
 * the developer. `detail` carries the machine-readable specifics.
 */
export class TaxRefusal extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'TaxRefusal';
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * The statutory data we were handed cannot support an answer — a table is
 * missing, a figure is absent, or an edited bracket no longer chains.
 *
 * Separate from TaxRefusal only so the UI can route it differently: this one
 * is fixed by editing an assumption, not by changing the question.
 */
export class TaxDataError extends TaxRefusal {
  constructor(reason, detail = {}) {
    super(reason, detail);
    this.name = 'TaxDataError';
  }
}

// ---------------------------------------------------------------------------
// Reading the assumptions bundle
// ---------------------------------------------------------------------------

/**
 * Unwrap a figure that may be a bare number or an assumption record.
 *
 * assumptions.js stores {value, unit, asOf, sourceUrl, confidence, note} so the
 * UI can show a figure beside its provenance. This module does not care which
 * shape it gets, but it does care that a figure is actually present: an absent
 * cap must not read as zero, which would silently disallow every deduction.
 */
function num(v, path) {
  const raw =
    v !== null && typeof v === 'object' && !Array.isArray(v) && 'value' in v ? v.value : v;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new TaxDataError(
      `This calculation needs the figure at "${path}" and the tax data does not supply a usable one. ` +
        `Set it in the assumptions, with its source and as-of date.`,
      { path, got: v },
    );
  }
  return raw;
}

/** A string figure (the tax year label) from either shape. */
function str(v, path) {
  const raw =
    v !== null && typeof v === 'object' && !Array.isArray(v) && 'value' in v ? v.value : v;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new TaxDataError(
      `This calculation needs the text at "${path}" and the tax data does not supply it.`,
      { path, got: v },
    );
  }
  return raw;
}

function section(taxData, key) {
  if (taxData === null || typeof taxData !== 'object') {
    throw new TaxDataError(
      'No tax data was supplied. Every figure in this calculator comes from the editable ' +
        'assumptions, so there is nothing to calculate with.',
      { got: taxData },
    );
  }
  const s = taxData[key];
  if (s === null || typeof s !== 'object') {
    throw new TaxDataError(
      `The tax data has no "${key}" section, so this calculation cannot be done. ` +
        `Add it to the assumptions.`,
      { key },
    );
  }
  return s;
}

/**
 * The tax year every returned object is stamped with.
 *
 * Brackets are keyed by tax year, never assumed to creep annually — the 2026
 * tax year was left unadjusted while 2027 was adjusted for inflation, so an
 * unstamped answer cannot be checked against anything.
 */
function taxYearOf(taxData) {
  if (taxData === null || typeof taxData !== 'object') {
    throw new TaxDataError('No tax data was supplied, so no tax year can be stamped on the answer.', {});
  }
  return str(taxData.taxYear, 'taxYear');
}

// ---------------------------------------------------------------------------
// Wiring to the assumptions store
// ---------------------------------------------------------------------------

/**
 * The assumption identifiers this module needs that do not live in a tax table.
 *
 * Exported so the wiring layer and the tests read from ONE list. A missing
 * identifier then fails loudly at the seam rather than arriving here as an
 * undefined that some branch quietly treats as zero.
 */
export const ASSUMPTION_IDS = Object.freeze([
  's11f.percentageLimit',
  's11f.annualCap',
  's11f.thirdLegExcludesCapitalGain',
  'twoPot.minimumWithdrawal',
  'twoPot.withdrawalsPerTaxYear',
  'retirement.deMinimisThreshold',
  'retirement.maxCashFraction',
  'livingAnnuity.commutationThreshold',
]);

/**
 * Build the taxData bundle this module reads from the shapes the assumptions
 * store publishes: one tax year's table, plus the flat statutory figures.
 *
 * This exists so that neither module has to know the other's internals and
 * nothing has to be duplicated: the store owns the figures and their
 * provenance, this module owns the arithmetic, and the mapping between the two
 * is a single tested function rather than a scatter of property accesses
 * through the interface layer.
 *
 * @param taxTable  one year's table: {taxYear, income, rebates,
 *                  retirementLumpSum, withdrawalLumpSum}
 * @param values    plain object keyed by the identifiers in ASSUMPTION_IDS
 */
export function taxDataFromAssumptions({ taxTable, values }) {
  if (taxTable === null || typeof taxTable !== 'object') {
    throw new TaxDataError(
      'No tax table was supplied for the year being calculated. Tables are keyed by tax year and ' +
        'are never extrapolated from another year, so there is nothing to fall back on.',
      {},
    );
  }
  if (values === null || typeof values !== 'object') {
    throw new TaxDataError(
      'The statutory figures outside the tax table (the contribution cap, the two-pot minimum, the ' +
        'de minimis thresholds) were not supplied.',
      { needed: ASSUMPTION_IDS },
    );
  }
  const missing = ASSUMPTION_IDS.filter((id) => values[id] === undefined);
  if (missing.length > 0) {
    throw new TaxDataError(
      `These statutory figures are missing from the assumptions: ${missing.join(', ')}. Each one is a ` +
        `published figure with a date on it, so it belongs in the assumptions rather than in a formula.`,
      { missing },
    );
  }

  // The Act and the Budget tax guide word the third section 11F limit
  // differently; the store carries the choice as a flag, and this is the one
  // place that flag is translated. Anything but the two known settings is
  // refused rather than defaulted.
  const flag = num(values['s11f.thirdLegExcludesCapitalGain'], 's11f.thirdLegExcludesCapitalGain');
  if (flag !== 0 && flag !== 1) {
    throw new TaxDataError(
      `The section 11F third-limit switch is set to ${flag}, which is neither of its two settings ` +
        `(1 for the Act's reading, 0 for the Budget tax guide's).`,
      { flag },
    );
  }

  return {
    taxYear: taxTable.taxYear,
    incomeTax: { brackets: taxTable.income, rebates: taxTable.rebates },
    retirementLumpSum: { brackets: taxTable.retirementLumpSum },
    withdrawalLumpSum: { brackets: taxTable.withdrawalLumpSum },
    section11F: {
      percentageLimit: values['s11f.percentageLimit'],
      annualCap: values['s11f.annualCap'],
      thirdLegBasis: flag === 1 ? 'act' : 'taxGuide',
    },
    twoPot: {
      minimumWithdrawal: values['twoPot.minimumWithdrawal'],
      withdrawalsPerTaxYear: values['twoPot.withdrawalsPerTaxYear'],
    },
    deMinimis: {
      annuitisationThreshold: values['retirement.deMinimisThreshold'],
      maxCashFraction: values['retirement.maxCashFraction'],
      livingAnnuityCommutationThreshold: values['livingAnnuity.commutationThreshold'],
    },
  };
}

// ---------------------------------------------------------------------------
// Bracket tables
// ---------------------------------------------------------------------------

// BRACKET CONVENTION, stated once so nothing has to guess it.
//
// A bracket is {from, to, base, rate}. `from` is the amount ABOVE which `rate`
// applies, and `base` is the cumulative tax at exactly `from`:
//
//     tax(x) = base + rate * (x - from)     for   from < x <= to
//
// Published tables print the band as "245 101 – 383 100" while the formula
// beside it says "44 118 + 26% of the amount above 245 100". Those are the
// same bracket; this module stores the number the FORMULA uses. So a taxable
// income of exactly 245 100 falls in the LOWER bracket — which is the classic
// off-by-one, and which matters not for the tax (the chain makes both formulas
// agree at the boundary) but for the marginal rate reported beside it.
//
// The top bracket has `to: null`.

/**
 * Assert that a table's stated base amounts chain exactly to the cumulative
 * tax at each bracket start, and that the bands are contiguous.
 *
 * This is the cheapest possible defence against a mistyped bracket, and it is
 * run on EVERY call that reaches a table — through validTable() for the
 * calculators, and at the top of the three exported bracket helpers for anyone
 * who calls those directly. That last part is the whole point of saying "every"
 * out loud: the helpers take a raw array, so without it a table this module
 * refuses through incomeTax() came back as a confident number through
 * bracketTaxCents(). Bracket tables copied from aggregator sites disagree with
 * each other and with SARS; a table whose base amounts do not chain is provably
 * wrong without needing to know which figure is right, and a table a user has
 * edited in the UI is precisely when that earns its keep.
 *
 * The chain is anchored at BOTH ends: the links below check the n-1 differences
 * between consecutive base amounts, which alone would accept a table with a
 * constant added to every base, so the first base is separately required to be
 * zero.
 *
 * Comparison is in whole cents, because 0.18 * 245100 is 44118.000000000004 in
 * binary floating point and an exact-equality test on rands would reject a
 * correct table.
 *
 * @returns {{ok: true, label: string, brackets: number, linksChecked: number, chain: object[]}}
 */
export function assertBracketChain(brackets, options = {}) {
  const label = options.label ?? 'tax table';
  if (!Array.isArray(brackets) || brackets.length === 0) {
    throw new TaxDataError(`The ${label} is empty, so there is nothing to calculate with.`, { label });
  }

  const chain = [];
  for (let i = 0; i < brackets.length; i++) {
    const b = brackets[i];
    if (b === null || typeof b !== 'object') {
      throw new TaxDataError(`Bracket ${i + 1} of the ${label} is not a bracket.`, { label, index: i });
    }
    const from = num(b.from, `${label}[${i}].from`);
    const base = num(b.base, `${label}[${i}].base`);
    const rate = num(b.rate, `${label}[${i}].rate`);
    const isLast = i === brackets.length - 1;
    const to = isLast && (b.to === null || b.to === undefined) ? null : num(b.to, `${label}[${i}].to`);

    if (rate < 0 || rate >= 1) {
      throw new TaxDataError(
        `Bracket ${i + 1} of the ${label} has a rate of ${(rate * 100).toFixed(3)}%, which is not a ` +
          `usable tax rate. Rates must be at least 0% and below 100%.`,
        { label, index: i, rate },
      );
    }
    if (base < 0 || from < 0) {
      throw new TaxDataError(
        `Bracket ${i + 1} of the ${label} has a negative amount in it.`,
        { label, index: i, from, base },
      );
    }
    if (i === 0 && from !== 0) {
      throw new TaxDataError(
        `The ${label} starts above zero (at ${from.toFixed(2)}), so amounts below that would fall ` +
          `through no bracket at all. The first bracket must start at 0.`,
        { label, from },
      );
    }
    // ANCHOR THE CHAIN AT ZERO. The link check below compares each base against
    // the one before it, so it is invariant to a constant offset added to every
    // base: a table with 5000 added throughout chains perfectly and then charges
    // R5 000 on the first cent of income. base[0] is the i === 0 case of the very
    // invariant this checker exists to enforce — the cumulative tax at from = 0
    // is 0 — and it is the one case no link can reach.
    if (i === 0 && toCents(base) !== 0) {
      throw new TaxDataError(
        `The first bracket of the ${label} states a base amount of ${base.toFixed(2)}, but the ` +
          `cumulative tax at an income of 0.00 is 0.00. Every amount in the table would be out by ` +
          `that much. Check the table against the published one before trusting any answer from it.`,
        { label, index: i, statedBase: base, expectedBase: 0 },
      );
    }
    if (to !== null && to <= from) {
      throw new TaxDataError(
        `Bracket ${i + 1} of the ${label} ends at or below where it starts.`,
        { label, index: i, from, to },
      );
    }
    if (!isLast) {
      const nextFrom = num(brackets[i + 1].from, `${label}[${i + 1}].from`);
      if (to !== nextFrom) {
        throw new TaxDataError(
          `The ${label} has a gap or an overlap: bracket ${i + 1} ends at ${to.toFixed(2)} but ` +
            `bracket ${i + 2} starts at ${nextFrom.toFixed(2)}. Income in between would be taxed twice ` +
            `or not at all.`,
          { label, index: i, to, nextFrom },
        );
      }
    } else if (to !== null) {
      throw new TaxDataError(
        `The top bracket of the ${label} has an upper limit, so the highest incomes fall through ` +
          `no bracket. The last bracket's "to" must be null.`,
        { label, index: i, to },
      );
    }

    if (i > 0) {
      const prev = brackets[i - 1];
      const prevFrom = num(prev.from, `${label}[${i - 1}].from`);
      const prevBase = num(prev.base, `${label}[${i - 1}].base`);
      const prevRate = num(prev.rate, `${label}[${i - 1}].rate`);
      const expected = prevBase + prevRate * (from - prevFrom);
      const expectedCents = toCents(expected);
      const statedCents = toCents(base);
      if (expectedCents !== statedCents) {
        throw new TaxDataError(
          `The ${label} does not add up. Bracket ${i + 1} (above ${from.toFixed(2)}) states a base ` +
            `amount of ${base.toFixed(2)}, but the brackets below it accumulate to ` +
            `${fromCents(expectedCents).toFixed(2)} — a difference of ` +
            `${fromCents(statedCents - expectedCents).toFixed(2)}. One of the two figures is a typo; ` +
            `check the table against the published one before trusting any answer from it.`,
          {
            label,
            index: i,
            statedBase: base,
            expectedBase: fromCents(expectedCents),
            differenceCents: statedCents - expectedCents,
          },
        );
      }
      chain.push({ index: i, from, statedBase: base, expectedBase: fromCents(expectedCents) });
    }
  }

  return { ok: true, label, brackets: brackets.length, linksChecked: chain.length, chain };
}

/** Validate a table once per public call, then hand back the array. */
function validTable(container, key, label) {
  const raw = container?.[key];
  if (!Array.isArray(raw)) {
    throw new TaxDataError(
      `The ${label} is missing from the tax data. Add it to the assumptions, with its source ` +
        `and as-of date.`,
      { key, label },
    );
  }
  assertBracketChain(raw, { label });
  return raw;
}

// The unchecked cores. Private, and reached only after assertBracketChain has
// run — either through validTable() on the way in from a public calculator, or
// through the exported wrappers below. Split out so that validating on every
// public call does not mean walking the table four times for one answer.

function bracketForUnchecked(brackets, amount) {
  let index = 0;
  for (let i = 0; i < brackets.length; i++) {
    if (amount > num(brackets[i].from, `bracket[${i}].from`)) index = i;
  }
  return { index, bracket: brackets[index] };
}

function bracketTaxCentsUnchecked(brackets, amount) {
  if (amount <= 0) return 0;
  const { bracket } = bracketForUnchecked(brackets, amount);
  const base = num(bracket.base, 'bracket.base');
  const from = num(bracket.from, 'bracket.from');
  const rate = num(bracket.rate, 'bracket.rate');
  return toCents(base + rate * (amount - from));
}

/**
 * The bracket an amount falls in, under the "boundary belongs to the lower
 * bracket" rule. Exported because the marginal rate shown beside a figure is
 * a bracket lookup, not a division.
 *
 * The table is checked here for the same reason the calculators check it: these
 * three exported functions take a RAW array, they are the natural things for an
 * interface to call to show "tax before rebates", and a table this module would
 * refuse anywhere else must not become a confident number just because it came
 * in through a lower door.
 */
export function bracketFor(brackets, amount) {
  requireFinite(amount, 'amount');
  assertBracketChain(brackets);
  return bracketForUnchecked(brackets, amount);
}

/**
 * Tax from a bracket table, in integer cents, before any rebate.
 *
 * Rounded to cents HERE rather than at the end of a chain of subtractions, so
 * that every difference taken between two of these is itself an exact whole
 * number of cents.
 */
export function bracketTaxCents(brackets, amount) {
  requireFinite(amount, 'amount');
  assertBracketChain(brackets);
  return bracketTaxCentsUnchecked(brackets, amount);
}

/**
 * The two-computation difference over a bare table: T(base + extra) - T(base).
 *
 * This is the shape of BOTH lump sum calculations (where `base` is the
 * lifetime aggregate) and of the income tax difference in taxDelta() (where it
 * additionally has to survive rebates). Written once.
 */
export function bracketDeltaCents(brackets, base, extra) {
  requireFinite(base, 'base');
  requireFinite(extra, 'extra');
  assertBracketChain(brackets);
  return (
    bracketTaxCentsUnchecked(brackets, base + extra) - bracketTaxCentsUnchecked(brackets, base)
  );
}

// ---------------------------------------------------------------------------
// Income tax
// ---------------------------------------------------------------------------

function requireAge(age) {
  requireFinite(age, 'age');
  if (age < 0 || age > 120) {
    throw new TaxRefusal(
      `An age of ${age} is not a person. Enter an age between 0 and 120.`,
      { age },
    );
  }
  return age;
}

function requireNonNegativeAmount(v, name, label) {
  requireFinite(v, name);
  if (v < 0) {
    throw new TaxRefusal(
      `${label} cannot be negative (got ${v.toFixed(2)}). If you mean an assessed loss, that is a ` +
        `different calculation this tool does not do.`,
      { field: name, value: v },
    );
  }
  return v;
}

/**
 * Total rebates for an age, in rands.
 *
 * The age tiers are statutory and therefore data, not constants: they arrive as
 * `secondaryFromAge` / `tertiaryFromAge` and the comparison is inclusive
 * ("65 and older", "75 and above"), which is where an exclusive `>` silently
 * overtaxes everyone on their birthday.
 */
function rebatesFor(incomeTax, age) {
  const r = incomeTax.rebates;
  if (r === null || typeof r !== 'object') {
    throw new TaxDataError('The tax data has no rebates, so tax payable cannot be worked out.', {});
  }
  const primary = num(r.primary, 'incomeTax.rebates.primary');
  const secondary = num(r.secondary, 'incomeTax.rebates.secondary');
  const tertiary = num(r.tertiary, 'incomeTax.rebates.tertiary');
  const secondaryFromAge = num(r.secondaryFromAge, 'incomeTax.rebates.secondaryFromAge');
  const tertiaryFromAge = num(r.tertiaryFromAge, 'incomeTax.rebates.tertiaryFromAge');

  let total = primary;
  const tiers = ['primary'];
  if (age >= secondaryFromAge) {
    total += secondary;
    tiers.push('secondary');
  }
  if (age >= tertiaryFromAge) {
    total += tertiary;
    tiers.push('tertiary');
  }
  return { total, tiers, primary, secondary, tertiary, secondaryFromAge, tertiaryFromAge };
}

/**
 * The income at which tax first becomes payable for this age.
 *
 * Derived by inverting the table against the rebates rather than by dividing
 * the rebates by the first bracket's rate. The division is a good invariant
 * test on the published table (and the test file asserts it), but it stops
 * being true the moment a user edits the first bracket — and the whole point
 * of an editable table is that they can.
 */
export function taxThreshold({ age, taxData }) {
  requireAge(age);
  const incomeTax = section(taxData, 'incomeTax');
  const brackets = validTable(incomeTax, 'brackets', 'income tax table');
  const { total: rebates } = rebatesFor(incomeTax, age);
  return { taxYear: taxYearOf(taxData), threshold: thresholdFrom(brackets, rebates), rebates };
}

function thresholdFrom(brackets, rebates) {
  if (rebates <= 0) return 0;
  for (let i = 0; i < brackets.length; i++) {
    const from = num(brackets[i].from, `bracket[${i}].from`);
    const base = num(brackets[i].base, `bracket[${i}].base`);
    const rate = num(brackets[i].rate, `bracket[${i}].rate`);
    const isLast = i === brackets.length - 1;
    const to = isLast ? Infinity : num(brackets[i + 1].from, `bracket[${i + 1}].from`);
    const taxAtTop = isLast ? Infinity : num(brackets[i + 1].base, `bracket[${i + 1}].base`);
    if (rate === 0) continue; // a 0% band can never accumulate to the rebate
    if (rebates <= taxAtTop) {
      const x = from + (rebates - base) / rate;
      return x <= to ? x : to;
    }
  }
  // Rebates exceed the tax on any income the table describes. Not possible with
  // a real table, but an edited one can do it, and Infinity is the honest answer.
  return Infinity;
}

/**
 * Income tax payable for a taxable income and an age.
 *
 * Rebates are subtracted and the result CLAMPED AT ZERO — SARS does not refund
 * an unused rebate, and a negative "tax payable" rendered as a refund is a lie
 * with a number attached.
 */
export function incomeTax({ taxableIncome, age, taxData }) {
  requireNonNegativeAmount(taxableIncome, 'taxableIncome', 'Taxable income');
  requireAge(age);
  const taxYear = taxYearOf(taxData);
  const incomeTaxData = section(taxData, 'incomeTax');
  const brackets = validTable(incomeTaxData, 'brackets', 'income tax table');
  const rebates = rebatesFor(incomeTaxData, age);

  const beforeCents = bracketTaxCentsUnchecked(brackets, taxableIncome);
  const rebateCents = toCents(rebates.total);
  const appliedCents = Math.min(beforeCents, rebateCents);
  const payableCents = beforeCents - appliedCents;

  const { bracket, index } = bracketForUnchecked(brackets, taxableIncome);
  const statutoryMarginal = num(bracket.rate, 'bracket.rate');
  const threshold = thresholdFrom(brackets, rebates.total);

  // The rate on the NEXT rand actually payable, which below the threshold is
  // zero however high the bracket rate is. Computed the same way SARS does it,
  // through the two-computation difference, so it is a blend where the next
  // rand straddles the threshold.
  const nextRandCents =
    Math.max(0, bracketTaxCentsUnchecked(brackets, taxableIncome + 1) - rebateCents) - payableCents;

  const notes = [];
  if (payableCents === 0 && taxableIncome > 0) {
    notes.push(
      `No tax is payable: a taxable income of ${taxableIncome.toFixed(2)} is at or below the ` +
        `${threshold.toFixed(2)} threshold for this age, where the rebates cover the tax in full.`,
    );
  }
  if (statutoryMarginal > 0 && nextRandCents === 0 && taxableIncome > 0) {
    notes.push(
      `The bracket rate shown is ${(statutoryMarginal * 100).toFixed(0)}%, but the next rand of ` +
        `income is not taxed at all, because the rebates have not yet been used up.`,
    );
  }

  return {
    taxYear,
    taxableIncome,
    age,
    bracketIndex: index,
    taxBeforeRebatesCents: beforeCents,
    taxBeforeRebates: fromCents(beforeCents),
    rebatesAvailable: rebates.total,
    rebateTiers: rebates.tiers,
    rebatesAppliedCents: appliedCents,
    rebatesApplied: fromCents(appliedCents),
    taxPayableCents: payableCents,
    taxPayable: fromCents(payableCents),
    // Decimal fractions, not percentages. format.js decides how to show them.
    effectiveRate: taxableIncome > 0 ? fromCents(payableCents) / taxableIncome : null,
    marginalRate: statutoryMarginal,
    marginalRateOnNextRand: fromCents(nextRandCents),
    taxThreshold: threshold,
    notes,
  };
}

/**
 * THE marginal calculation. Every "what does this extra amount cost me in tax"
 * question in this app routes through here.
 *
 * tax(income + extra) - tax(income), both computed in full, both after rebates,
 * both clamped at zero. This is SARS's annual-payment / bonus directive method
 * and it is the correct answer for a two-pot savings withdrawal, for the relief
 * on a retirement contribution, and for anything else described loosely as
 * "taxed at your marginal rate".
 *
 * Why not marginalRate * extra: an amount large enough to cross a bracket is
 * taxed at a blend of two or more rates, and a deduction large enough to cross
 * one downwards relieves at a blend too. On a single worked case the flat-rate
 * shortcut overstates the relief on a large retirement contribution by
 * thousands of rand, always in the direction that flatters the saver.
 *
 * The difference is taken between two integer-cent figures, so tax plus net
 * equals the gross amount exactly.
 */
export function taxDelta({ income, extra, age, taxData }) {
  requireNonNegativeAmount(income, 'income', 'Income');
  requireFinite(extra, 'extra');
  const before = incomeTax({ taxableIncome: income, age, taxData });
  const afterIncome = income + extra;
  if (afterIncome < 0) {
    throw new TaxRefusal(
      `Removing ${Math.abs(extra).toFixed(2)} from an income of ${income.toFixed(2)} leaves a ` +
        `negative taxable income. That is an assessed loss, which this tool does not model.`,
      { income, extra },
    );
  }
  const after = incomeTax({ taxableIncome: afterIncome, age, taxData });
  const deltaCents = after.taxPayableCents - before.taxPayableCents;

  return {
    taxYear: before.taxYear,
    method: 'two-computation difference: tax(income + extra) - tax(income), both after rebates',
    income,
    extra,
    age,
    taxOnIncomeCents: before.taxPayableCents,
    taxOnIncome: before.taxPayable,
    taxOnIncomePlusExtraCents: after.taxPayableCents,
    taxOnIncomePlusExtra: after.taxPayable,
    deltaCents,
    delta: fromCents(deltaCents),
    // The blend. Neither of the two bracket rates when the amount straddles one.
    effectiveRateOnExtra: extra !== 0 ? fromCents(deltaCents) / extra : null,
    statutoryMarginalRateBefore: before.marginalRate,
    statutoryMarginalRateAfter: after.marginalRate,
    crossesBracket: before.bracketIndex !== after.bracketIndex,
  };
}

// ---------------------------------------------------------------------------
// Section 11F — retirement fund contribution deduction
// ---------------------------------------------------------------------------

/**
 * The deduction allowed for retirement fund contributions, and what SARS
 * actually gives back for it.
 *
 * Three limits, all of which bind:
 *   (a) a rand cap;
 *   (b) a percentage of the GREATER of remuneration or taxable income — so a
 *       taxpayer with no remuneration at all still gets the percentage off
 *       their taxable income;
 *   (c) a limit expressed against taxable income before the inclusion of a
 *       taxable capital gain.
 *
 * Leg (c) is worded two different ways by two SARS-published sources, and they
 * bind very differently for anyone with a large capital gain: the Act limits
 * the deduction to taxable income before the gain, while the Budget tax guide
 * compresses it to the percentage OF taxable income before the gain. This
 * module implements whichever the caller declares in `thirdLegBasis`
 * ('act' | 'taxGuide') and REFUSES if neither the caller nor the assumptions
 * declare one — the difference is real money and picking silently on the
 * user's behalf would hide an unresolved question behind a confident number.
 *
 * Contributions above the limit are NOT lost. They carry forward to the next
 * year of assessment and are deemed contributed then. A UI that calls them
 * "wasted" is factually wrong and will change behaviour.
 */
export function section11FRelief({
  remuneration = 0,
  taxableIncomeBeforeDeduction,
  taxableCapitalGainIncluded = 0,
  contributions,
  carryForwardFromPriorYear = 0,
  age,
  thirdLegBasis,
  taxData,
}) {
  requireNonNegativeAmount(remuneration, 'remuneration', 'Remuneration');
  requireNonNegativeAmount(
    taxableIncomeBeforeDeduction,
    'taxableIncomeBeforeDeduction',
    'Taxable income before the deduction',
  );
  requireNonNegativeAmount(
    taxableCapitalGainIncluded,
    'taxableCapitalGainIncluded',
    'The included taxable capital gain',
  );
  requireNonNegativeAmount(contributions, 'contributions', 'Contributions');
  requireNonNegativeAmount(
    carryForwardFromPriorYear,
    'carryForwardFromPriorYear',
    'Contributions carried forward',
  );
  requireAge(age);

  if (taxableCapitalGainIncluded > taxableIncomeBeforeDeduction) {
    throw new TaxRefusal(
      `The included capital gain (${taxableCapitalGainIncluded.toFixed(2)}) is larger than taxable ` +
        `income (${taxableIncomeBeforeDeduction.toFixed(2)}). The gain is part of taxable income, so ` +
        `one of the two figures is wrong.`,
      { taxableIncomeBeforeDeduction, taxableCapitalGainIncluded },
    );
  }

  const taxYear = taxYearOf(taxData);
  const s11f = section(taxData, 'section11F');
  const annualCap = num(s11f.annualCap, 'section11F.annualCap');
  const percentageLimit = num(s11f.percentageLimit, 'section11F.percentageLimit');
  if (percentageLimit <= 0 || percentageLimit >= 1) {
    throw new TaxDataError(
      `The section 11F percentage limit is ${(percentageLimit * 100).toFixed(2)}%, which cannot be ` +
        `right. It is stored as a decimal fraction (0.275 for 27.5%).`,
      { percentageLimit },
    );
  }

  const basis = thirdLegBasis ?? (s11f.thirdLegBasis === undefined ? undefined : str(s11f.thirdLegBasis, 'section11F.thirdLegBasis'));
  if (basis !== 'act' && basis !== 'taxGuide') {
    throw new TaxDataError(
      'The third limit on the retirement contribution deduction is worded differently by the Act ' +
        'and by the Budget tax guide, and the two give different answers when there is a taxable ' +
        'capital gain. Choose which reading to apply ("act" or "taxGuide") — this calculator will ' +
        'not pick one for you.',
      { thirdLegBasis: basis },
    );
  }

  const incomeBeforeGain = taxableIncomeBeforeDeduction - taxableCapitalGainIncluded;
  const legs = {
    annualCap,
    percentageOfGreater: percentageLimit * Math.max(remuneration, taxableIncomeBeforeDeduction),
    incomeBeforeCapitalGain: basis === 'act' ? incomeBeforeGain : percentageLimit * incomeBeforeGain,
  };
  const limit = Math.min(legs.annualCap, legs.percentageOfGreater, legs.incomeBeforeCapitalGain);
  const bindingLeg = Object.keys(legs).find((k) => legs[k] === limit);

  const available = contributions + carryForwardFromPriorYear;
  const allowableCents = Math.min(toCents(available), toCents(Math.max(0, limit)));
  const allowable = fromCents(allowableCents);
  const carriedForwardCents = toCents(available) - allowableCents;

  // The relief is the two-computation difference, taken by dropping taxable
  // income by the deduction. Never marginalRate * deduction.
  const delta = taxDelta({
    income: taxableIncomeBeforeDeduction - allowable,
    extra: allowable,
    age,
    taxData,
  });
  const savingCents = delta.deltaCents;

  // The shortcut, computed only so the UI can show how wrong it is.
  const marginalBefore = delta.statutoryMarginalRateAfter;
  const shortcutCents = toCents(marginalBefore * allowable);

  // NET COST AND SUBSIDY ARE MEASURED AGAINST THE SAME POOL THE SAVING CAME
  // FROM. The deduction is drawn from this year's contributions PLUS anything
  // carried forward from a prior year, so dividing a saving earned on that
  // whole pool by this year's contributions alone mixes two different
  // denominators: with a carry-forward larger than the contribution the net
  // cost goes negative and the subsidy rate passes 100%, telling the saver that
  // contributing money pays them. Against `contributionsAvailable` neither can
  // happen — the saving is a difference of two tax figures across a drop of at
  // most the allowable deduction, so it cannot exceed the deduction, which
  // cannot exceed the pool.
  const netCostCents = toCents(available) - savingCents;

  const notes = [];
  if (carriedForwardCents > 0) {
    notes.push(
      `${fromCents(carriedForwardCents).toFixed(2)} of contributions exceeds this year's limit. It is ` +
        `NOT lost: it carries forward to the next year of assessment and is deemed contributed then.`,
    );
  }
  if (carryForwardFromPriorYear > 0) {
    notes.push(
      `The net cost and the subsidy rate are measured against all ` +
        `${available.toFixed(2)} of contributions in play — this year's ` +
        `${contributions.toFixed(2)} plus the ${carryForwardFromPriorYear.toFixed(2)} carried ` +
        `forward — because the deduction is drawn from both. Measured against this year's ` +
        `contribution alone they would credit it with relief the carried-forward amount earned.`,
    );
  }
  if (allowableCents > 0 && savingCents === 0) {
    notes.push(
      'The deduction is allowable but saves no tax this year, because taxable income is at or below ' +
        'the tax threshold. There is nothing to refund.',
    );
  }
  if (shortcutCents !== savingCents && allowableCents > 0) {
    notes.push(
      `Quoting the top marginal rate would give ${fromCents(shortcutCents).toFixed(2)}, which is out ` +
        `by ${fromCents(shortcutCents - savingCents).toFixed(2)}: the deduction moves taxable income ` +
        `down through brackets, so the relief is a blend of rates.`,
    );
  }

  return {
    taxYear,
    thirdLegBasis: basis,
    limits: legs,
    bindingLimit: bindingLeg,
    limitAmount: Math.max(0, limit),
    contributions,
    carryForwardFromPriorYear,
    contributionsAvailable: available,
    allowableDeductionCents: allowableCents,
    allowableDeduction: allowable,
    disallowedCarriedForwardCents: carriedForwardCents,
    disallowedCarriedForward: fromCents(carriedForwardCents),
    taxWithoutContributionCents: delta.taxOnIncomePlusExtraCents,
    taxWithoutContribution: delta.taxOnIncomePlusExtra,
    taxWithContributionCents: delta.taxOnIncomeCents,
    taxWithContribution: delta.taxOnIncome,
    taxSavingCents: savingCents,
    taxSaving: fromCents(savingCents),
    effectiveSubsidyRate: available > 0 ? fromCents(savingCents) / available : null,
    netCostOfContributionCents: netCostCents,
    netCostOfContribution: fromCents(netCostCents),
    flatMarginalShortcut: fromCents(shortcutCents),
    flatMarginalShortcutOverstatement: fromCents(shortcutCents - savingCents),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Lump sums
// ---------------------------------------------------------------------------

/**
 * The shared aggregation machinery behind both lump sum tables.
 *
 * The table is a PARAMETER, never a mode flag, and the only two callers are the
 * two public functions below, each of which reads its own separately-named
 * table out of the assumptions. That is the whole guard against the single most
 * expensive bug available in this app: applying the retirement table's large
 * tax-free slice to a pre-retirement withdrawal, or to a two-pot withdrawal
 * that gets no tax-free slice at all.
 */
function aggregatedLumpSum({ brackets, lumpSum, priors, label, tableName, taxYear }) {
  const aggregateBefore =
    requireNonNegativeAmount(
      priors.priorRetirementLumpSums,
      'priorRetirementLumpSums',
      'Prior retirement lump sums',
    ) +
    requireNonNegativeAmount(
      priors.priorWithdrawalLumpSums,
      'priorWithdrawalLumpSums',
      'Prior withdrawal lump sums',
    ) +
    requireNonNegativeAmount(
      priors.priorSeveranceBenefits,
      'priorSeveranceBenefits',
      'Prior severance benefits',
    );
  requireNonNegativeAmount(lumpSum, 'lumpSum', 'The lump sum');

  const aggregateAfter = aggregateBefore + lumpSum;
  const taxBeforeCents = bracketTaxCentsUnchecked(brackets, aggregateBefore);
  const taxAfterCents = bracketTaxCentsUnchecked(brackets, aggregateAfter);
  const payableCents = taxAfterCents - taxBeforeCents;
  const netCents = toCents(lumpSum) - payableCents;

  // THE RATE ON THE NEXT RAND IS A DIFFERENCE, NOT A LOOKUP. Under this
  // module's "boundary belongs to the lower band" rule the bracket containing
  // exactly 550 000 is the 0% one, so a lookup answers "your next rand is tax
  // free" to the very taxpayer whose next rand is the first one taxed at 18%.
  // Measure it the way incomeTax() does — T(x + 1) - T(x) — and report the
  // statutory band rate separately, under the name incomeTax() already uses for
  // it, so a caller that wants the band still has one and cannot mistake it for
  // the other.
  const { bracket } = bracketForUnchecked(brackets, aggregateAfter);
  const bandRate = num(bracket.rate, 'bracket.rate');
  const marginalOnNext = fromCents(
    bracketTaxCentsUnchecked(brackets, aggregateAfter + 1) - taxAfterCents,
  );

  // How much of the table's zero-rated first band is left. Reported rather than
  // assumed, because for anyone with priors the headline "first R X is tax free"
  // is simply false and the UI has to be able to say so.
  const firstRate = num(brackets[0].rate, 'bracket[0].rate');
  const zeroBandTop =
    firstRate === 0 && brackets.length > 1 ? num(brackets[1].from, 'bracket[1].from') : 0;
  const taxFreePortionRemaining = Math.max(0, zeroBandTop - aggregateBefore);

  const notes = [];
  if (aggregateBefore > 0) {
    notes.push(
      `This is taxed as the top slice of a lifetime running total of ${aggregateAfter.toFixed(2)}, ` +
        `not on its own. Earlier benefits of ${aggregateBefore.toFixed(2)} have already used up part ` +
        `of the lower-rated bands.`,
    );
  }
  if (zeroBandTop > 0 && taxFreePortionRemaining === 0) {
    notes.push(
      `None of the tax-free first band is left — earlier lump sums have used all ` +
        `${zeroBandTop.toFixed(2)} of it, so this benefit is taxed from the first rand.`,
    );
  }
  notes.push(
    'Aggregation reaches back many years across every fund you have ever belonged to. Only a SARS ' +
      'tax directive is authoritative; a forgotten resignation cash-out changes this answer.',
  );

  return {
    taxYear,
    benefitType: label,
    table: tableName,
    lumpSum,
    aggregateBefore,
    aggregateAfter,
    taxOnAggregateBeforeCents: taxBeforeCents,
    taxOnAggregateBefore: fromCents(taxBeforeCents),
    taxOnAggregateAfterCents: taxAfterCents,
    taxOnAggregateAfter: fromCents(taxAfterCents),
    taxPayableCents: payableCents,
    taxPayable: fromCents(payableCents),
    netCashCents: netCents,
    netCash: fromCents(netCents),
    effectiveRate: lumpSum > 0 ? fromCents(payableCents) / lumpSum : null,
    // Two different questions, the way incomeTax() reports them: `marginalRate`
    // is the statutory band the aggregate sits in, `marginalRateOnNextRand` is
    // what one more rand of benefit would actually cost. At a band boundary
    // they differ, and quoting the first as the second is the error.
    // Because the next rand's tax is a difference of two cent-rounded figures,
    // on a table edited to a rate that is not a whole percent it can read a
    // cent either side of the band rate from one rand to the next (18.5% shows
    // as 18c or 19c). `marginalRate` is always the exact band rate.
    marginalRate: bandRate,
    marginalRateOnNextRand: marginalOnNext,
    taxFreePortionRemaining,
    notes,
  };
}

/**
 * Tax on a RETIREMENT or severance lump sum.
 *
 * Its own table with its own large tax-free first band — which is a lifetime
 * allowance, not a per-event one. Not the withdrawal table. Not the two-pot
 * treatment.
 */
export function retirementLumpSumTax({
  lumpSum,
  priorRetirementLumpSums = 0,
  priorWithdrawalLumpSums = 0,
  priorSeveranceBenefits = 0,
  taxData,
}) {
  const taxYear = taxYearOf(taxData);
  const brackets = validTable(
    section(taxData, 'retirementLumpSum'),
    'brackets',
    'retirement lump sum tax table',
  );
  return aggregatedLumpSum({
    brackets,
    lumpSum,
    priors: { priorRetirementLumpSums, priorWithdrawalLumpSums, priorSeveranceBenefits },
    label: 'retirement or severance lump sum',
    tableName: 'retirementLumpSum',
    taxYear,
  });
}

/**
 * Tax on a PRE-RETIREMENT withdrawal lump sum — resignation cash-out, fund
 * withdrawal, or a divorce-order assignment, which is a withdrawal benefit too.
 *
 * A much smaller tax-free band than the retirement table, and the withdrawal
 * permanently consumes headroom on the RETIREMENT table decades later, because
 * both tables read the same lifetime aggregate. That cost is surfaced in the
 * returned notes rather than hidden.
 */
export function withdrawalLumpSumTax({
  lumpSum,
  priorRetirementLumpSums = 0,
  priorWithdrawalLumpSums = 0,
  priorSeveranceBenefits = 0,
  taxData,
}) {
  const taxYear = taxYearOf(taxData);
  const brackets = validTable(
    section(taxData, 'withdrawalLumpSum'),
    'brackets',
    'withdrawal lump sum tax table',
  );
  const result = aggregatedLumpSum({
    brackets,
    lumpSum,
    priors: { priorRetirementLumpSums, priorWithdrawalLumpSums, priorSeveranceBenefits },
    label: 'pre-retirement withdrawal lump sum',
    tableName: 'withdrawalLumpSum',
    taxYear,
  });
  if (lumpSum > 0) {
    result.notes.unshift(
      'Taking this now also uses up part of the lifetime aggregate that the retirement lump sum ' +
        'table reads, so it raises the tax on a retirement lump sum decades from now.',
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Two-pot savings withdrawal
// ---------------------------------------------------------------------------

/**
 * A two-pot savings component withdrawal, net of everything that comes off it.
 *
 * Taxed by the annual-payment (bonus) directive method on the NORMAL individual
 * tax table: tax(other income + withdrawal) - tax(other income). No retirement
 * rates. No tax-free amount — not the retirement table's large one, not the
 * withdrawal table's small one, none. No deductions or exemptions. Applying the
 * retirement lump sum table here overstates the payout by a large fraction of
 * the withdrawal.
 *
 * Rebates cancel in the difference for anyone above the threshold, which is why
 * the answer looks like a marginal rate — but for someone below the threshold
 * they do not cancel, and the correct answer is zero tax. That case only comes
 * out right because the difference is taken between two clamped figures.
 *
 * Ineligibility is RETURNED, not thrown: "you may not do this, and here is why"
 * is the answer to the question, not a failure to answer it. Bad data still
 * throws.
 */
export function twoPotSavingsWithdrawal({
  withdrawalAmount,
  savingsComponentBalance,
  otherTaxableIncomeThisYear = 0,
  age,
  outstandingSarsDebt = 0,
  fundAdministrationFee = 0,
  withdrawalsAlreadyTakenThisTaxYear = 0,
  taxData,
}) {
  requireNonNegativeAmount(withdrawalAmount, 'withdrawalAmount', 'The withdrawal');
  requireNonNegativeAmount(
    savingsComponentBalance,
    'savingsComponentBalance',
    'The savings component balance',
  );
  requireNonNegativeAmount(
    otherTaxableIncomeThisYear,
    'otherTaxableIncomeThisYear',
    'Other taxable income',
  );
  requireNonNegativeAmount(outstandingSarsDebt, 'outstandingSarsDebt', 'Outstanding SARS debt');
  requireNonNegativeAmount(
    fundAdministrationFee,
    'fundAdministrationFee',
    'The fund administration fee',
  );
  requireFinite(withdrawalsAlreadyTakenThisTaxYear, 'withdrawalsAlreadyTakenThisTaxYear');
  requireAge(age);

  const taxYear = taxYearOf(taxData);
  const twoPot = section(taxData, 'twoPot');
  const minimumWithdrawal = num(twoPot.minimumWithdrawal, 'twoPot.minimumWithdrawal');
  const withdrawalsPerTaxYear = num(twoPot.withdrawalsPerTaxYear, 'twoPot.withdrawalsPerTaxYear');

  const refused = (refusalReason) => ({
    taxYear,
    allowed: false,
    refusalReason,
    withdrawalAmount,
    payeCents: null,
    paye: null,
    effectiveTaxRate: null,
    sarsDebtDeducted: null,
    adminFeeDeducted: null,
    netInHandCents: null,
    netInHand: null,
    notes: [],
  });

  // Gate before taxing. A refused withdrawal has no tax consequence, and
  // showing a net payout beside "you may not do this" invites the user to plan
  // around a number the fund will not honour.
  if (withdrawalAmount < minimumWithdrawal) {
    return refused(
      `The smallest savings withdrawal allowed is ${minimumWithdrawal.toFixed(2)} and you asked for ` +
        `${withdrawalAmount.toFixed(2)}. The fund will refuse it — it is not rounded up.`,
    );
  }
  if (withdrawalAmount > savingsComponentBalance) {
    return refused(
      `You asked for ${withdrawalAmount.toFixed(2)} but the savings component holds ` +
        `${savingsComponentBalance.toFixed(2)}. Only the savings component may be drawn; the ` +
        `retirement component cannot be touched before retirement.`,
    );
  }
  if (withdrawalsAlreadyTakenThisTaxYear >= withdrawalsPerTaxYear) {
    return refused(
      `You have already taken ${withdrawalsAlreadyTakenThisTaxYear} savings withdrawal(s) this tax ` +
        `year, and only ${withdrawalsPerTaxYear} is allowed. The tax year runs 1 March to the end of ` +
        `February — not the calendar year.`,
    );
  }

  const delta = taxDelta({
    income: otherTaxableIncomeThisYear,
    extra: withdrawalAmount,
    age,
    taxData,
  });
  const payeCents = delta.deltaCents;

  // SARS takes any outstanding tax debt off the payout before the member sees
  // it, ahead of the member, unless a formal payment arrangement is in place.
  const afterTaxCents = toCents(withdrawalAmount) - payeCents;
  const sarsDebtCents = Math.min(toCents(outstandingSarsDebt), Math.max(0, afterTaxCents));
  const afterDebtCents = afterTaxCents - sarsDebtCents;
  // The fee is capped at what is actually left. A fund cannot take more than
  // the payout, and a negative "net in hand" would be arithmetic, not reality.
  const feeCents = Math.min(toCents(fundAdministrationFee), Math.max(0, afterDebtCents));
  const netCents = afterDebtCents - feeCents;

  const notes = [];
  if (payeCents === 0) {
    notes.push(
      'No PAYE is due on this withdrawal: with your other income it stays at or below the tax ' +
        'threshold. A zero-tax directive is a real outcome, not an error.',
    );
  }
  if (delta.crossesBracket) {
    notes.push(
      `The withdrawal straddles a tax bracket, so it is taxed at a blend of ` +
        `${(delta.statutoryMarginalRateBefore * 100).toFixed(0)}% and ` +
        `${(delta.statutoryMarginalRateAfter * 100).toFixed(0)}% — ` +
        `${(fromCents(payeCents) / withdrawalAmount * 100).toFixed(2)}% overall — not at either ` +
        `bracket rate on its own.`,
    );
  }
  if (sarsDebtCents > 0) {
    notes.push(
      `SARS deducts ${fromCents(sarsDebtCents).toFixed(2)} of outstanding tax debt from this payout ` +
        `before it reaches you, unless you have a formal payment arrangement in place.`,
    );
  }
  if (feeCents < toCents(fundAdministrationFee)) {
    notes.push(
      'The administration fee you entered is larger than what was left after tax and SARS debt, so ' +
        'it has been capped at the remaining balance. Check the fee with your fund.',
    );
  }
  notes.push(
    'No tax-free amount applies to a savings withdrawal — neither the retirement lump sum ' +
      'exemption nor the withdrawal one. At retirement the same money would instead be taxed on ' +
      'the retirement lump sum table, which is usually far cheaper.',
  );

  return {
    taxYear,
    allowed: true,
    refusalReason: null,
    withdrawalAmount,
    method: delta.method,
    payeCents,
    paye: fromCents(payeCents),
    effectiveTaxRate: fromCents(payeCents) / withdrawalAmount,
    sarsDebtDeductedCents: sarsDebtCents,
    sarsDebtDeducted: fromCents(sarsDebtCents),
    adminFeeDeductedCents: feeCents,
    adminFeeDeducted: fromCents(feeCents),
    netInHandCents: netCents,
    netInHand: fromCents(netCents),
    notes,
  };
}

// ---------------------------------------------------------------------------
// De minimis commutation at retirement
// ---------------------------------------------------------------------------

/**
 * How much of a retirement interest may be taken in cash, and whether a small
 * living annuity may be commuted in full.
 *
 * Both thresholds were raised with effect from 1 March 2026 and most
 * third-party calculators still show the old ones — which is exactly why they
 * are editable data here rather than constants, and why the answer is stamped
 * with the tax year it was computed under.
 *
 * "Fully commutable" and "tax free" are unrelated. A full cash commutation
 * still runs through the retirement lump sum table; it comes out at zero tax
 * only if the lifetime aggregate leaves enough of the tax-free band.
 *
 * VESTED PROVIDENT RIGHTS. Pre-reform provident fund vested rights remain fully
 * commutable, so the fraction applies only to the rest of the interest:
 * maxLumpSum = vested + fraction * (interest - vested). Reading the "plus"
 * additively instead would count the vested portion twice and overstate the
 * cash available. Flagged in the notes because the wording in the source
 * material is ambiguous and the money is real.
 */
export function deMinimisAnnuitisationCheck({
  retirementInterest,
  vestedProvidentRights = 0,
  livingAnnuityBalance = null,
  priorRetirementLumpSums = 0,
  priorWithdrawalLumpSums = 0,
  priorSeveranceBenefits = 0,
  components = undefined,
  taxData,
}) {
  requireNonNegativeAmount(retirementInterest, 'retirementInterest', 'The retirement interest');
  requireNonNegativeAmount(
    vestedProvidentRights,
    'vestedProvidentRights',
    'Vested provident fund rights',
  );
  if (components !== undefined) {
    throw new TaxRefusal(
      'This check does not model a fund split into vested, savings and retirement components. Those ' +
        'three get three different answers inside one fund — the retirement component must be ' +
        'annuitised in full and is not subject to the one-third rule at all — and guessing at the ' +
        'split would produce a confident wrong number. Ask your fund for a per-component breakdown.',
      { components },
    );
  }
  if (vestedProvidentRights > retirementInterest) {
    throw new TaxRefusal(
      `Vested provident fund rights (${vestedProvidentRights.toFixed(2)}) cannot exceed the whole ` +
        `retirement interest (${retirementInterest.toFixed(2)}); they are part of it.`,
      { retirementInterest, vestedProvidentRights },
    );
  }

  const taxYear = taxYearOf(taxData);
  const dm = section(taxData, 'deMinimis');
  const threshold = num(dm.annuitisationThreshold, 'deMinimis.annuitisationThreshold');
  const maxCashFraction = num(dm.maxCashFraction, 'deMinimis.maxCashFraction');
  if (maxCashFraction < 0 || maxCashFraction > 1) {
    throw new TaxDataError(
      `The maximum cash fraction is ${maxCashFraction}, which is not a fraction of the fund.`,
      { maxCashFraction },
    );
  }
  const laThreshold = num(
    dm.livingAnnuityCommutationThreshold,
    'deMinimis.livingAnnuityCommutationThreshold',
  );

  // "equal to or less than" — the boundary case takes full cash.
  const fullCashAllowed = retirementInterest <= threshold;
  const maxLumpSumCents = fullCashAllowed
    ? toCents(retirementInterest)
    : Math.min(
        toCents(retirementInterest),
        toCents(vestedProvidentRights + maxCashFraction * (retirementInterest - vestedProvidentRights)),
      );
  const minimumToAnnuitiseCents = toCents(retirementInterest) - maxLumpSumCents;

  const taxOnMax = retirementLumpSumTax({
    lumpSum: fromCents(maxLumpSumCents),
    priorRetirementLumpSums,
    priorWithdrawalLumpSums,
    priorSeveranceBenefits,
    taxData,
  });

  const notes = [];
  if (fullCashAllowed) {
    notes.push(
      `The whole retirement interest may be taken in cash because it is at or below the ` +
        `${threshold.toFixed(2)} de minimis threshold. "Fully commutable" is not the same as ` +
        `"tax free" — the cash still runs through the retirement lump sum table.`,
    );
  }
  if (vestedProvidentRights > 0) {
    notes.push(
      'Vested provident fund rights are treated as fully commutable, with the cash fraction applied ' +
        'only to the balance of the interest. The source wording is ambiguous on whether the vested ' +
        'amount sits inside or on top of the fraction; check the treatment with your fund before ' +
        'relying on this figure.',
    );
  }
  notes.push(
    'The two-pot retirement component must be annuitised in full and is not subject to the cash ' +
      'fraction. This check treats the whole interest under one rule, so it is an approximation for ' +
      'a fund with a component split.',
  );

  const laCommutable =
    livingAnnuityBalance === null || livingAnnuityBalance === undefined
      ? null
      : requireNonNegativeAmount(livingAnnuityBalance, 'livingAnnuityBalance', 'The living annuity balance') <=
        laThreshold;

  return {
    taxYear,
    retirementInterest,
    deMinimisThreshold: threshold,
    maxCashFraction,
    fullCashAllowed,
    maxLumpSumCents,
    maxLumpSum: fromCents(maxLumpSumCents),
    minimumToAnnuitiseCents,
    minimumToAnnuitise: fromCents(minimumToAnnuitiseCents),
    taxOnMaxLumpSumCents: taxOnMax.taxPayableCents,
    taxOnMaxLumpSum: taxOnMax.taxPayable,
    livingAnnuityBalance: livingAnnuityBalance ?? null,
    livingAnnuityCommutationThreshold: laThreshold,
    livingAnnuityFullyCommutable: laCommutable,
    notes,
  };
}
