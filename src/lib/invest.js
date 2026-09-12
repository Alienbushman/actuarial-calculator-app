// The wrapper engine: the same money put through a retirement annuity, a
// tax-free savings account, a discretionary portfolio, an insurance endowment,
// a cash deposit and a bond prepayment, taxed the way each wrapper is taxed,
// and reported in today's money with the basis stamped on every answer.
//
// ONE LOOP, SIX TAX HOOKS. Every wrapper is the same monthly integer-cent loop:
// contributions land, the balance grows at the net-of-fee rate, the growth is
// split into interest / dividends / capital by the return mix, and the wrapper
// decides what is taxed and when. The wrappers differ ONLY in their hooks, so a
// difference between two legs is a difference in tax and fees and nothing else
// - which is the whole point of the comparison and the reason the gross return
// is shared by default (see compareWrappers: sameGrossReturn is stamped).
//
// NOT ONE STATUTORY FIGURE LIVES IN THIS FILE. Everything arrives in two
// bundles: `taxData` (satax.taxDataFromAssumptions - the income table, the
// lump-sum tables, the s11F legs) and `investTaxData`
// (investTaxDataFromAssumptions below - CGT, dividends, exemptions, TFSA
// limits, the policyholder-fund rates, the two-pot split). A missing figure is
// refused, never defaulted. The registry itself is never imported here:
// src/lib is pure and the calculator layer builds the bundles.
//
// WHAT THIS MODULE REFUSES TO DO, by design:
//   - value an RA whose horizon ends before the member may retire;
//   - value a fund with a pre-1-September-2024 vested component (the one-third
//     rule and the two-pot rule give different answers inside one fund);
//   - report an RA exit as a single "value": the retirement component is a
//     COMPULSORY income stream, so the exit is a BRACKET - after-tax cash only
//     (lower) and cash plus the PV of the income (upper, labelled "if the
//     income were worth its PV to you");
//   - model the TFSA 40% penalty as the wrapper's tax inside a like-for-like
//     comparison (the excess is refused or diverted; the penalty path is a
//     separate, standalone question);
//   - tax every dividend at 20%: local dividends bear DWT at source, REIT
//     distributions are ordinary income at the marginal rate, foreign dividends
//     are included at the s10B(3) fraction - three buckets, three rules;
//   - use rate x amount where a table is given: every marginal computation is
//     satax.taxDelta, the two-computation difference;
//   - credit the interest exemption or the CGT exclusion by default: both are
//     per taxpayer per year and shared with everything else the person owns,
//     so the credited share is a REQUIRED input (the calculator ships 0);
//   - index the TFSA LIFETIME cap: it has been R500 000 nominal since 2015 and
//     stays nominal under the brackets-indexed flag unless a switch of its own
//     says otherwise;
//   - offshore direct holdings, preservation funds, second-hand endowments,
//     and any other question the comparison cannot answer honestly (see the
//     refuse* helpers at the bottom).
//
// MONEY. Balances are integer cents; growth is rounded to a cent each month
// and the three return buckets sum EXACTLY to the month's growth (capital takes
// the residue). Every row reconciles on integers: opening + contributions +
// lumps - withdrawals + growth - withheld - settled === closing, and the loop
// asserts it. Today's money is division by (1+CPI)^years - the exact Fisher
// relation for rates, never subtraction.
//
// TAX YEARS. The loop runs in PLAN months from today; the tax year ends on the
// last day of February. `plan.monthsToTaxYearEnd` (1..12) says how many plan
// months are left in the current year of assessment; when it is omitted the
// convention "plan year = tax year" is stamped on the result as
// `basis.yearConvention` so nobody mistakes twelve plan months for a year of
// assessment. Annual events - the s11F cap, the interest exemption, the CGT
// exclusion, the TFSA annual limit - fire once per year of assessment, whole
// or partial, because that is what the law does.
//
// BRACKETS OVER THIRTY YEARS. Under investTaxData.indexing.bracketsIndexedToCpi
// = 1 every rand figure in the tables holds its real value: a nominal amount is
// deflated to today's money, taxed on the supplied tables, and the tax is
// reinflated. Under 0 the tables are nominal and bracket creep bites. The
// taxpayer's income is stated in today's money under both settings and keeps
// its real value. The setting is stamped on every basis block.

import { toCents, fromCents, roundCents, requireFinite, requireRate } from './money.js';
import { annualEffective, toEffectiveAnnual, perPeriod, netOfFee, realFromNominal, effectiveFromNominal } from './rates.js';
import { ARREAR, ADVANCE, annuityPvFactor, cagr } from './tvm.js';
import { LEVEL_NOMINAL, ESCALATING, ANNUAL_STEPS, PERIODIC_STEPS } from './contributions.js';
import { taxDelta, incomeTax, section11FRelief, retirementLumpSumTax, assertBracketChain, ASSUMPTION_IDS } from './satax.js';
import { bisect, NoSolutionError } from './solve.js';

/**
 * A refusal the UI renders verbatim. `reason` is for the person using the
 * calculator; `detail` carries the machine-readable specifics.
 */
export class InvestRefusal extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'InvestRefusal';
    this.reason = reason;
    this.detail = detail;
  }
}

function refuse(reason, detail = {}) {
  throw new InvestRefusal(reason, detail);
}

// ---------------------------------------------------------------------------
// Enums. Every fork that changes the answer is a token from one of these, and
// every fork argument is compared against its enum: anything else is refused
// with the enum in the reason. There are no defaults for forks.
// ---------------------------------------------------------------------------

export const WRAPPER = Object.freeze({
  RA: 'retirement_annuity',
  TFSA: 'tfsa',
  DISCRETIONARY: 'discretionary',
  ENDOWMENT: 'endowment',
  CASH: 'cash',
  BOND_PREPAYMENT: 'bond_prepayment',
});

export const REFUND = Object.freeze({
  SPENT: 'spent',
  REINVEST_RA: 'reinvest_ra',
  REINVEST_DISCRETIONARY: 'reinvest_discretionary',
});

export const RELIEF_TIMING = Object.freeze({
  ANNUAL_REFUND: 'annual_refund',
  MONTHLY_PAYE: 'monthly_paye',
});

export const CGT_REALISATION = Object.freeze({
  HOLD_TO_END: 'hold_to_end',
  ANNUAL: 'annual',
});

export const TAX_BASIS = Object.freeze({ TABLES: 'tables', FLAT: 'flat' });

export const SETTLEMENT = Object.freeze({ IN_YEAR: 'in_year', LAGGED: 'lagged' });

/** What happens to RA contributions above the s11F limit. */
export const EXCESS_TREATMENT = Object.freeze({
  CARRY_FORWARD: 'carry_forward',
  DIVERT_TO_DISCRETIONARY: 'divert_to_discretionary',
});

/**
 * What happens to TFSA contributions above the annual or lifetime limit.
 * REFUSE is the only like-for-like answer (the leg is not comparable);
 * DIVERT keeps the cash flows identical by sending the excess to a side
 * discretionary account; PENALTY models the 40% charge and exists ONLY for the
 * standalone "what does over-contributing cost me" question.
 */
export const TFSA_EXCESS = Object.freeze({
  REFUSE: 'refuse',
  DIVERT_TO_DISCRETIONARY: 'divert_to_discretionary',
  PENALTY: 'penalty',
});

/** The bond-prepayment fork: a primary residence saves non-deductible interest; a let property gives up a deduction. */
export const PROPERTY_USE = Object.freeze({
  PRIMARY_RESIDENCE: 'primary_residence',
  LET_PROPERTY: 'let_property',
});

/** The cashflow, escalation and timing tokens, under this module's names so nothing here is a re-export. */
export const CASHFLOW = Object.freeze({ LEVEL_NOMINAL, ESCALATING });
export const ESCALATION_FREQUENCY = Object.freeze({ ANNUAL_STEPS, PERIODIC_STEPS });
export const TIMING = Object.freeze({ ARREAR, ADVANCE });

export const YEAR_CONVENTION = Object.freeze({
  PLAN_YEAR_EQUALS_TAX_YEAR: 'plan_year_equals_tax_year',
  ALIGNED_TO_TAX_YEAR: 'aligned_to_tax_year_end',
});

const MONTHS = 12;
const NEAR_ZERO = 1e-9;

function enumValues(e) {
  return Object.values(e);
}

function requireEnum(value, e, name) {
  if (!enumValues(e).includes(value)) {
    refuse(
      `${name} must be one of ${enumValues(e).map((v) => `'${v}'`).join(', ')}; got ${JSON.stringify(value)}. ` +
        'It changes the answer, so there is no default.',
      { [name]: value, allowed: enumValues(e) },
    );
  }
  return value;
}

function requireInt(v, name, { min = -Infinity, max = Infinity } = {}) {
  if (!Number.isInteger(v) || v < min || v > max) {
    refuse(`${name} must be a whole number${min > -Infinity ? ` from ${min}` : ''}${max < Infinity ? ` to ${max}` : ''}; got ${JSON.stringify(v)}.`, { [name]: v });
  }
  return v;
}

function requireCents(v, name, { min = 0 } = {}) {
  if (!Number.isSafeInteger(v) || v < min) {
    refuse(`${name} must be an integer number of cents${min === 0 ? ', zero or more' : ''}; got ${JSON.stringify(v)}. Rands are converted with toCents at the boundary, not here.`, { [name]: v });
  }
  return v;
}

function requireFraction(v, name) {
  requireFinite(v, name);
  if (v < 0 || v > 1) refuse(`${name} must be a fraction from 0 to 1; got ${v}.`, { [name]: v });
  return v;
}

function requireTagged(rate, name) {
  if (!rate || typeof rate !== 'object' || typeof rate.value !== 'number' || !rate.basis) {
    refuse(
      `${name} must be a tagged annual rate from rates.annualEffective() or rates.annualNominal(); a bare number is ` +
        'ambiguous between 9% effective and 9% nominal-monthly, and that ambiguity is worth 38 basis points a year.',
      { [name]: rate },
    );
  }
  return rate;
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepFreeze(node) {
  if (isObject(node) || Array.isArray(node)) {
    Object.freeze(node);
    for (const v of Object.values(node)) deepFreeze(v);
  }
  return node;
}

// ---------------------------------------------------------------------------
// The assumptions seam
// ---------------------------------------------------------------------------

/**
 * Every registry id this module reads that satax.ASSUMPTION_IDS does not
 * already cover. The calculator layer builds `values` from this list and the
 * registry test asserts every id exists. A missing one fails loudly here.
 */
export const INVEST_ASSUMPTION_IDS = Object.freeze([
  'cgt.inclusionRateIndividual',
  'cgt.annualExclusion',
  'cgt.primaryResidenceGainExclusion',
  'cgt.primaryResidenceProceedsThreshold',
  'cgt.retirementBenefitsExcluded',
  'cgt.longTermPolicyPaymentsExcluded',
  'dividends.withholdingRate',
  'dividends.localExemptFromIncomeTax',
  'dividends.reitTaxedAsIncome',
  'dividends.reitWithholdingRateResident',
  'dividends.foreign.includedFraction',
  'interest.exemptionUnder65',
  'interest.exemption65plus',
  'tfsa.annualLimit',
  'tfsa.lifetimeLimit',
  'tfsa.penaltyRate',
  'endowment.policyholderFundIncomeTaxRate',
  'endowment.cgtInclusionRate',
  'endowment.restrictionPeriodYears',
  'endowment.excessPremiumTrigger',
  'endowment.feePerYear',
  'twoPot.savingsShareOfContributions',
  'twoPot.retirementShareOfContributions',
  'retirement.raMinimumRetirementAge',
  'retirement.annuityIncomeTaxedAsIncome',
  'portfolio.foreignDividendShare',
  'portfolio.reitDividendShare',
  's10c.exemptNonDeductedContributions',
  'assumption.tax.refundLagMonths',
  'assumption.tax.bracketsIndexedToCpi',
  'vat.standardRate',
  // The NCA ceiling on a mortgage rate (Reg 42(1) Table A: repo + 12 points).
  // bondPrepayment takes a bond rate as an input, so it is the function that
  // must refuse one no lender may charge; both ids live in the registry.
  'rates.repo',
  'nca.mortgageMaxSpreadOverRepo',
]);

/**
 * Ids the bundle reads IF PRESENT, refusing the leg that needs them when they
 * are absent rather than guessing. `endowment.dividendsTaxApplies` shipped
 * without a record until ITA s64I was read in SARS's Comprehensive Guide to
 * Dividends Tax (Issue 5, section 5.5.1): a cash dividend allocated to the
 * individual policyholder fund is deemed paid to a resident natural person and
 * the insurer withholds dividends tax on it. The record now exists (value 1);
 * the seam still refuses if a caller's bundle omits it.
 */
export const INVEST_OPTIONAL_ASSUMPTION_IDS = Object.freeze(['endowment.dividendsTaxApplies']);

function numOf(values, id) {
  const raw = values[id];
  const v = isObject(raw) && 'value' in raw ? raw.value : raw;
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    refuse(`The figure "${id}" is missing or not a number in the assumptions supplied. Every statutory figure arrives with a source and an as-of date; none is defaulted here.`, { id, got: raw });
  }
  return v;
}

function flagOf(values, id) {
  const v = numOf(values, id);
  if (v !== 0 && v !== 1) refuse(`The switch "${id}" is set to ${v}, which is neither of its two settings (0 or 1).`, { id, got: v });
  return v;
}

/**
 * Build the investTaxData bundle from one year's tax table and the flat
 * registry figures keyed by INVEST_ASSUMPTION_IDS. Deep-frozen, plain data.
 */
export function investTaxDataFromAssumptions({ taxTable, values }) {
  if (!isObject(taxTable)) refuse('No tax table was supplied for the year being calculated. Tables are keyed by tax year and never extrapolated.', {});
  if (!isObject(values)) refuse('The investment figures (CGT, dividends, exemptions, TFSA limits, policyholder-fund rates) were not supplied.', { needed: INVEST_ASSUMPTION_IDS });
  const missing = INVEST_ASSUMPTION_IDS.filter((id) => values[id] === undefined);
  if (missing.length > 0) {
    refuse(`These figures are missing from the assumptions: ${missing.join(', ')}. Each is a published figure with a date on it and belongs in the registry, not in a formula.`, { missing });
  }
  const overlap = INVEST_ASSUMPTION_IDS.filter((id) => ASSUMPTION_IDS.includes(id));
  if (overlap.length > 0) refuse(`INVEST_ASSUMPTION_IDS re-lists ids satax already owns: ${overlap.join(', ')}.`, { overlap });

  const rebates = taxTable.rebates;
  const seniorRaw = isObject(rebates) ? rebates.secondaryFromAge : undefined;
  const seniorFromAge = isObject(seniorRaw) && 'value' in seniorRaw ? seniorRaw.value : seniorRaw;
  if (typeof seniorFromAge !== 'number') refuse('The tax table has no rebates.secondaryFromAge, so the age at which the larger interest exemption starts cannot be read. It is read from the table, never assumed to be 65.', {});
  if (typeof taxTable.taxYear !== 'string' || taxTable.taxYear.trim() === '') refuse('The tax table carries no taxYear label to stamp on the answer.', {});

  const savingsShare = numOf(values, 'twoPot.savingsShareOfContributions');
  const retirementShare = numOf(values, 'twoPot.retirementShareOfContributions');
  if (Math.abs(savingsShare + retirementShare - 1) > 1e-12) {
    refuse(`The two-pot shares do not sum to 1: savings ${savingsShare} + retirement ${retirementShare}. Every contribution is split between exactly those two components.`, { savingsShare, retirementShare });
  }
  const refundLag = numOf(values, 'assumption.tax.refundLagMonths');
  if (!Number.isInteger(refundLag) || refundLag < 0 || refundLag > 24) {
    refuse(`assumption.tax.refundLagMonths must be a whole number of months from 0 to 24; got ${refundLag}.`, { refundLag });
  }
  const restriction = numOf(values, 'endowment.restrictionPeriodYears');
  if (!Number.isInteger(restriction) || restriction < 0) refuse(`endowment.restrictionPeriodYears must be a whole number of years; got ${restriction}.`, { restriction });

  let transferDuty = null;
  if (Array.isArray(taxTable.transferDuty)) {
    assertBracketChain(taxTable.transferDuty, { label: 'transfer duty table' });
    transferDuty = { brackets: taxTable.transferDuty, period: taxTable.transferDutyPeriod ?? null };
  }

  const dividendsTaxApplies = values['endowment.dividendsTaxApplies'] === undefined
    ? null
    : flagOf(values, 'endowment.dividendsTaxApplies');

  return deepFreeze({
    taxYear: taxTable.taxYear,
    cgt: {
      inclusionRateIndividual: requireFraction(numOf(values, 'cgt.inclusionRateIndividual'), 'cgt.inclusionRateIndividual'),
      annualExclusion: numOf(values, 'cgt.annualExclusion'),
      primaryResidenceGainExclusion: numOf(values, 'cgt.primaryResidenceGainExclusion'),
      primaryResidenceProceedsThreshold: numOf(values, 'cgt.primaryResidenceProceedsThreshold'),
      retirementBenefitsExcluded: flagOf(values, 'cgt.retirementBenefitsExcluded'),
      longTermPolicyPaymentsExcluded: flagOf(values, 'cgt.longTermPolicyPaymentsExcluded'),
    },
    dividends: {
      withholdingRate: requireFraction(numOf(values, 'dividends.withholdingRate'), 'dividends.withholdingRate'),
      localExemptFromIncomeTax: flagOf(values, 'dividends.localExemptFromIncomeTax'),
      reitTaxedAsIncome: flagOf(values, 'dividends.reitTaxedAsIncome'),
      reitWithholdingRateResident: requireFraction(numOf(values, 'dividends.reitWithholdingRateResident'), 'dividends.reitWithholdingRateResident'),
      foreignIncludedFraction: requireFraction(numOf(values, 'dividends.foreign.includedFraction'), 'dividends.foreign.includedFraction'),
    },
    interest: {
      exemptionUnder65: numOf(values, 'interest.exemptionUnder65'),
      exemption65plus: numOf(values, 'interest.exemption65plus'),
      seniorFromAge,
    },
    tfsa: {
      annualLimit: numOf(values, 'tfsa.annualLimit'),
      lifetimeLimit: numOf(values, 'tfsa.lifetimeLimit'),
      penaltyRate: requireFraction(numOf(values, 'tfsa.penaltyRate'), 'tfsa.penaltyRate'),
    },
    endowment: {
      policyholderFundIncomeTaxRate: requireFraction(numOf(values, 'endowment.policyholderFundIncomeTaxRate'), 'endowment.policyholderFundIncomeTaxRate'),
      cgtInclusionRate: requireFraction(numOf(values, 'endowment.cgtInclusionRate'), 'endowment.cgtInclusionRate'),
      dividendsTaxApplies,
      restrictionPeriodYears: restriction,
      excessPremiumTrigger: numOf(values, 'endowment.excessPremiumTrigger'),
      feePerYear: numOf(values, 'endowment.feePerYear'),
    },
    twoPot: { savingsShare, retirementShare },
    retirement: {
      raMinimumRetirementAge: numOf(values, 'retirement.raMinimumRetirementAge'),
      annuityIncomeTaxedAsIncome: flagOf(values, 'retirement.annuityIncomeTaxedAsIncome'),
    },
    portfolio: {
      foreignDividendShare: requireFraction(numOf(values, 'portfolio.foreignDividendShare'), 'portfolio.foreignDividendShare'),
      reitDividendShare: requireFraction(numOf(values, 'portfolio.reitDividendShare'), 'portfolio.reitDividendShare'),
    },
    s10c: { exemptNonDeductedContributions: flagOf(values, 's10c.exemptNonDeductedContributions') },
    indexing: { bracketsIndexedToCpi: flagOf(values, 'assumption.tax.bracketsIndexedToCpi') },
    settlement: { refundLagMonths: refundLag },
    vat: { standardRate: requireFraction(numOf(values, 'vat.standardRate'), 'vat.standardRate') },
    // The mortgage-rate ceiling: repo plus the NCA spread, both nominal annual
    // compounded monthly (the research record says to tag the sum
    // annualNominal(., 12)). Read here so bondPrepayment can refuse above it.
    rates: { repo: requireRate(numOf(values, 'rates.repo'), 'rates.repo') },
    nca: { mortgageMaxSpreadOverRepo: requireFraction(numOf(values, 'nca.mortgageMaxSpreadOverRepo'), 'nca.mortgageMaxSpreadOverRepo') },
    transferDuty,
  });
}

function requireInvestTaxData(itd) {
  if (!isObject(itd) || !isObject(itd.cgt) || !isObject(itd.indexing) || !isObject(itd.settlement)) {
    refuse('No investTaxData bundle was supplied. Build it with investTaxDataFromAssumptions so every figure arrives with its provenance.', {});
  }
  return itd;
}

function requireTaxData(taxData) {
  if (!isObject(taxData) || !isObject(taxData.incomeTax)) {
    refuse('No taxData bundle was supplied. Build it with satax.taxDataFromAssumptions; the income table and the section 11F legs come from there.', {});
  }
  return taxData;
}

// ---------------------------------------------------------------------------
// Plan, market and taxpayer parsing
// ---------------------------------------------------------------------------

function requireTiming(timing) {
  if (timing !== ARREAR && timing !== ADVANCE) {
    refuse(`timing must be stated explicitly as '${ARREAR}' (paid at the end of each month) or '${ADVANCE}' (paid at the start) - a debit order on the 1st is '${ADVANCE}', and the two differ by one month of growth.`, { timing });
  }
  return timing;
}

function requireCashflow(cashflow, escalation, escalationFrequency) {
  if (cashflow !== LEVEL_NOMINAL && cashflow !== ESCALATING) {
    refuse(`cashflow must be stated explicitly as '${LEVEL_NOMINAL}' (the same rand amount every month) or '${ESCALATING}' (the amount steps up). These are different plans and over 20 years they differ by more than half the answer.`, { cashflow });
  }
  if (cashflow === LEVEL_NOMINAL) {
    if (escalation !== undefined && escalation !== 0) refuse(`cashflow '${LEVEL_NOMINAL}' means the contribution never changes, so an escalation of ${escalation} contradicts it.`, { cashflow, escalation });
    if (escalationFrequency !== undefined && escalationFrequency !== null) refuse(`cashflow '${LEVEL_NOMINAL}' never steps up, so a step frequency of '${escalationFrequency}' contradicts it.`, { cashflow, escalationFrequency });
    return { escalation: 0, escalationFrequency: null, stepRate: 0 };
  }
  requireRate(escalation, 'escalation');
  if (escalationFrequency !== ANNUAL_STEPS && escalationFrequency !== PERIODIC_STEPS) {
    refuse(`escalationFrequency must be stated explicitly as '${ANNUAL_STEPS}' or '${PERIODIC_STEPS}'; at CPI over 20 years the two differ by 2.457%.`, { escalationFrequency });
  }
  // Annual escalation converted to a per-step rate GEOMETRICALLY, never /12.
  const stepRate = escalationFrequency === PERIODIC_STEPS ? perPeriod(annualEffective(escalation), MONTHS) : escalation;
  return { escalation, escalationFrequency, stepRate };
}

/**
 * Parse a plan into a monthly contribution schedule and the tax-year layout.
 *
 * `plan.contributionSchedule` (integer cents for months 1..N) is the channel a
 * diverted stream arrives through - the TFSA's excess or the RA's non-deductible
 * slice - so the side account receives it with the SAME timing as the original
 * contribution rather than as an end-of-month lump.
 */
function parsePlan(plan, { allowLumps = true, allowWithdrawals = false, allowSchedule = false, wrapper } = {}) {
  if (!isObject(plan)) refuse('plan must be an object: { openingCents, contributionCents, cashflow, timing, termYears, ... }.', { plan });
  const termYears = requireInt(plan.termYears, 'plan.termYears', { min: 1, max: 100 });
  const n = termYears * MONTHS;
  const openingCents = requireCents(plan.openingCents ?? 0, 'plan.openingCents');
  const timing = requireTiming(plan.timing);

  let contributionAt;
  let contributionCents = 0;
  let shape;
  if (plan.contributionSchedule !== undefined) {
    if (!allowSchedule) refuse('plan.contributionSchedule is the internal diversion channel and is not accepted from outside; use contributionCents with a cashflow shape.', { wrapper });
    const s = plan.contributionSchedule;
    if (!Array.isArray(s) || s.length !== n) refuse(`plan.contributionSchedule must have exactly ${n} monthly entries.`, { got: Array.isArray(s) ? s.length : s });
    s.forEach((c, i) => requireCents(c, `plan.contributionSchedule[${i}]`));
    contributionAt = (t) => s[t - 1];
    shape = { cashflow: 'schedule', escalation: 0, escalationFrequency: null, stepRate: 0 };
  } else {
    contributionCents = requireCents(plan.contributionCents ?? 0, 'plan.contributionCents');
    const esc = requireCashflow(plan.cashflow, plan.escalation, plan.escalationFrequency);
    shape = { cashflow: plan.cashflow, ...esc };
    const first = fromCents(contributionCents);
    // Payment t (t = 1..n) is P(1+g)^e(t): e = t-1 per step, floor((t-1)/12) annual.
    // The first payment is exactly P under both frequencies and both timings.
    contributionAt = (t) => {
      if (plan.cashflow === LEVEL_NOMINAL) return contributionCents;
      const e = esc.escalationFrequency === PERIODIC_STEPS ? t - 1 : Math.floor((t - 1) / MONTHS);
      return toCents(first * Math.pow(1 + esc.stepRate, e));
    };
  }

  const lumps = new Map();
  if (plan.extraLumps !== undefined) {
    if (!allowLumps) refuse(`${wrapper}: extraLumps are not accepted here.`, { wrapper });
    if (!Array.isArray(plan.extraLumps)) refuse('plan.extraLumps must be an array of { month, cents }.', {});
    for (const l of plan.extraLumps) {
      const m = requireInt(l?.month, 'extraLumps[].month', { min: 1, max: n });
      const c = requireCents(l?.cents, 'extraLumps[].cents');
      lumps.set(m, (lumps.get(m) ?? 0) + c);
    }
  }
  const withdrawals = new Map();
  if (plan.withdrawals !== undefined) {
    if (!allowWithdrawals) {
      refuse(
        wrapper === WRAPPER.TFSA
          ? 'A TFSA withdrawal does not restore contribution room and would make the cash flows differ from the other wrappers, so withdrawals are refused here by design.'
          : wrapper === WRAPPER.RA
            ? 'An RA cannot be drawn before retirement, and a two-pot savings withdrawal is a different calculation (satax.twoPotSavingsWithdrawal); withdrawals are refused here.'
            : `${wrapper}: withdrawals would make the cash flows differ between wrappers and are refused here.`,
        { wrapper },
      );
    }
    if (!Array.isArray(plan.withdrawals)) refuse('plan.withdrawals must be an array of { month, cents }.', {});
    for (const w of plan.withdrawals) {
      const m = requireInt(w?.month, 'withdrawals[].month', { min: 1, max: n });
      const c = requireCents(w?.cents, 'withdrawals[].cents');
      withdrawals.set(m, (withdrawals.get(m) ?? 0) + c);
    }
  }

  const monthsToTaxYearEnd = plan.monthsToTaxYearEnd === undefined ? MONTHS : requireInt(plan.monthsToTaxYearEnd, 'plan.monthsToTaxYearEnd', { min: 1, max: 12 });
  const yearConvention = plan.monthsToTaxYearEnd === undefined ? YEAR_CONVENTION.PLAN_YEAR_EQUALS_TAX_YEAR : YEAR_CONVENTION.ALIGNED_TO_TAX_YEAR;

  // Year-of-assessment boundaries in plan months: the first (possibly partial)
  // year ends at monthsToTaxYearEnd, then every twelve months, and the horizon
  // closes whatever year is open.
  const years = [];
  let from = 1;
  for (let end = monthsToTaxYearEnd; from <= n; end += MONTHS) {
    const to = Math.min(end, n);
    years.push({ index: years.length, fromMonth: from, toMonth: to, months: to - from + 1 });
    from = to + 1;
  }

  return { n, termYears, openingCents, contributionCents, contributionAt, timing, shape, lumps, withdrawals, years, monthsToTaxYearEnd, yearConvention };
}

function parseMarket(market, { wrapper, feeDefault = undefined, requireMix = true } = {}) {
  if (!isObject(market)) refuse('market must be an object: { grossReturn (tagged), annualFee, inflation, returnMix }.', { market });
  requireTagged(market.grossReturn, 'market.grossReturn');
  const grossAnnualEffective = toEffectiveAnnual(market.grossReturn);
  const inflation = market.inflation;
  if (inflation === undefined || inflation === null) refuse("The headline is in today's money and that cannot be computed without an inflation rate - supply market.inflation explicitly.", {});
  requireRate(inflation, 'market.inflation');
  let annualFee = market.annualFee;
  let feeOverridden = false;
  if (annualFee === undefined) {
    if (feeDefault === undefined) refuse('market.annualFee must be supplied (0 for none). Fees are netted annually and dominate long horizons.', {});
    annualFee = feeDefault;
  } else if (feeDefault !== undefined && annualFee !== feeDefault) {
    feeOverridden = true;
  }
  requireFinite(annualFee, 'market.annualFee');
  if (annualFee < 0 || annualFee >= 1) refuse(`market.annualFee must be from 0 up to (not including) 100%; got ${annualFee}.`, { annualFee });
  const netAnnualEffective = netOfFee(grossAnnualEffective, annualFee);
  const netMonthlyRate = perPeriod(annualEffective(netAnnualEffective), MONTHS);
  const grossMonthlyRate = perPeriod(annualEffective(grossAnnualEffective), MONTHS);

  let returnMix = null;
  if (requireMix) {
    const mix = market.returnMix;
    if (!isObject(mix)) refuse('market.returnMix must be given as { interest, dividend, capitalGrowth } fractions summing to 1; the same 9% is taxed three ways in a taxable account.', {});
    const interest = requireFraction(mix.interest, 'returnMix.interest');
    const dividend = requireFraction(mix.dividend, 'returnMix.dividend');
    const capitalGrowth = requireFraction(mix.capitalGrowth, 'returnMix.capitalGrowth');
    if (Math.abs(interest + dividend + capitalGrowth - 1) > NEAR_ZERO) {
      refuse(`returnMix must sum to 1: ${interest} + ${dividend} + ${capitalGrowth} = ${interest + dividend + capitalGrowth}.`, { mix });
    }
    returnMix = { interest, dividend, capitalGrowth };
  } else if (market.returnMix !== undefined) {
    refuse(`${wrapper}: a returnMix is not accepted - the wrapper is 100% interest by construction, and accepting a mix would let a caller believe it was applied.`, { wrapper });
  }

  return {
    grossReturn: market.grossReturn,
    grossAnnualEffective,
    netAnnualEffective,
    netMonthlyRate,
    grossMonthlyRate,
    realAnnualEffective: realFromNominal(netAnnualEffective, inflation),
    annualFee,
    feeOverridden,
    inflation,
    returnMix,
  };
}

function parseTaxpayer(taxpayer, { required = true } = {}) {
  if (taxpayer === undefined || taxpayer === null) {
    if (required) refuse("taxpayer must be supplied: { basis: 'tables', taxableIncome, age } or { basis: 'flat', rate }.", {});
    return null;
  }
  if (!isObject(taxpayer)) refuse('taxpayer must be an object.', { taxpayer });
  requireEnum(taxpayer.basis, TAX_BASIS, 'taxpayer.basis');
  if (taxpayer.basis === TAX_BASIS.FLAT) {
    requireFinite(taxpayer.rate, 'taxpayer.rate');
    if (taxpayer.rate < 0 || taxpayer.rate >= 1) refuse(`A flat tax rate must be from 0 up to (not including) 100%; got ${taxpayer.rate}.`, { rate: taxpayer.rate });
    const out = { basis: TAX_BASIS.FLAT, rate: taxpayer.rate };
    if (taxpayer.taxableIncome !== undefined) {
      requireFinite(taxpayer.taxableIncome, 'taxpayer.taxableIncome');
      if (taxpayer.taxableIncome < 0) refuse('taxpayer.taxableIncome cannot be negative.', {});
      out.taxableIncome = taxpayer.taxableIncome;
    }
    if (taxpayer.age !== undefined) out.age = requireInt(taxpayer.age, 'taxpayer.age', { min: 0, max: 120 });
    if (taxpayer.remuneration !== undefined) { requireFinite(taxpayer.remuneration, 'taxpayer.remuneration'); out.remuneration = taxpayer.remuneration; }
    return out;
  }
  requireFinite(taxpayer.taxableIncome, 'taxpayer.taxableIncome');
  if (taxpayer.taxableIncome < 0) refuse('taxpayer.taxableIncome cannot be negative; an assessed loss is outside this tool.', { taxableIncome: taxpayer.taxableIncome });
  const age = requireInt(taxpayer.age, 'taxpayer.age', { min: 0, max: 120 });
  const out = { basis: TAX_BASIS.TABLES, taxableIncome: taxpayer.taxableIncome, age };
  if (taxpayer.remuneration !== undefined) { requireFinite(taxpayer.remuneration, 'taxpayer.remuneration'); out.remuneration = taxpayer.remuneration; }
  return out;
}

function parseAllowances(allowances, { needCgt = true, wrapper } = {}) {
  if (!isObject(allowances)) {
    refuse(
      `${wrapper}: allowances must be supplied as { interestExemptionShare${needCgt ? ', cgtExclusionShare' : ''} } in [0, 1]. ` +
        'The interest exemption and the CGT exclusion are per taxpayer per year and shared with everything else you own; ' +
        'the lib will not guess how much of them is free (the calculator ships 0, which errs against the taxable account).',
      { wrapper },
    );
  }
  const interestExemptionShare = requireFraction(allowances.interestExemptionShare, 'allowances.interestExemptionShare');
  if (!needCgt) {
    if (allowances.cgtExclusionShare !== undefined) refuse(`${wrapper}: allowances.cgtExclusionShare is refused - there are no capital gains in this wrapper, so nothing could be credited.`, { wrapper });
    return { interestExemptionShare, cgtExclusionShare: 0 };
  }
  const cgtExclusionShare = requireFraction(allowances.cgtExclusionShare, 'allowances.cgtExclusionShare');
  return { interestExemptionShare, cgtExclusionShare };
}

// ---------------------------------------------------------------------------
// Tax in the right money: today's-money tables under indexing, nominal otherwise
// ---------------------------------------------------------------------------

function cpiAt(inflation, months) {
  return Math.pow(1 + inflation, months / MONTHS);
}

function deflateCents(cents, inflation, months) {
  return roundCents(cents / cpiAt(inflation, months));
}

/**
 * Tax on a STACK of taxable additions to the taxpayer's income for one year of
 * assessment, each item taxed on top of the ones before it, so the total is
 * exactly T(income + all) - T(income) and the split is a stated stacking
 * order, not five separate marginal computations that would each start from
 * the same base and between them over- or under-count a bracket edge.
 *
 * Every item is INTEGER CENTS, nominal, for the year that ends `monthsFromNow`
 * months from today. Under indexing the items are deflated, taxed on today's
 * tables and the tax reinflated; under nominal tables the income is inflated
 * instead so it keeps its real value while the brackets do not.
 *
 * An item at or below zero is taxed at NOTHING on both bases. A negative
 * growth year splits into negative "interest" and "dividend" buckets by the
 * mix - an artefact of the split, not a loss the Act refunds - and the flat
 * basis used to hand back rate x that artefact as a credit while the tables
 * basis skipped it, so the two bases disagreed on the same inputs. Losses are
 * carried, never refunded (the capital loss is carried by the hooks).
 */
function taxOnStack({ taxpayer, itemsCents, monthsFromNow, ageAtYear, inflation, indexed, taxData }) {
  const out = itemsCents.map(() => 0);
  if (taxpayer.basis === TAX_BASIS.FLAT) {
    for (let k = 0; k < itemsCents.length; k++) {
      if (itemsCents[k] <= 0) continue;
      out[k] = roundCents(itemsCents[k] * taxpayer.rate);
    }
    return { taxCents: out, totalCents: out.reduce((a, b) => a + b, 0), effectiveRates: null };
  }
  requireTaxData(taxData);
  const cpi = cpiAt(inflation, monthsFromNow);
  let running = indexed ? taxpayer.taxableIncome : taxpayer.taxableIncome * cpi;
  for (let k = 0; k < itemsCents.length; k++) {
    const cents = itemsCents[k];
    if (cents <= 0) continue;
    const extra = indexed ? fromCents(cents) / cpi : fromCents(cents);
    const d = taxDelta({ income: running, extra, age: ageAtYear, taxData });
    out[k] = indexed ? roundCents(d.deltaCents * cpi) : d.deltaCents;
    running += extra;
  }
  return { taxCents: out, totalCents: out.reduce((a, b) => a + b, 0) };
}

/** A statutory rand amount for a given year: held real under indexing, nominal otherwise. */
function statutoryCentsAt(rands, inflation, monthsFromNow, indexed) {
  return indexed ? roundCents(toCents(rands) * cpiAt(inflation, monthsFromNow)) : toCents(rands);
}

// ---------------------------------------------------------------------------
// THE LOOP
// ---------------------------------------------------------------------------

/**
 * Split a month's integer-cent growth by the return mix so the three buckets
 * sum EXACTLY: capital takes the rounding residue.
 */
function splitGrowth(growthCents, mix) {
  const interest = roundCents(growthCents * mix.interest);
  const dividend = roundCents(growthCents * mix.dividend);
  return { interest, dividend, capital: growthCents - interest - dividend };
}

function splitDividend(dividendCents, split) {
  const foreign = roundCents(dividendCents * split.foreign);
  const reit = roundCents(dividendCents * split.reit);
  return { foreign, reit, local: dividendCents - foreign - reit };
}

/**
 * Run one account. `hooks` are the wrapper:
 *   yearStart(ctx)                 - may schedule lumps (RA relief) or set room (TFSA / RA divert)
 *   contribution(ctx, cents)       - returns { toAccount, diverted } (room-limited wrappers)
 *   atSource(ctx, buckets)         - returns cents withheld immediately (DWT)
 *   yearEnd(ctx, accrued)          - returns { items: [{ kind, cents }], credited: {...}, deferredCgtCents? }
 *   atHorizon(ctx, state)          - returns { deferredCgtCents, note }
 * Every hook receives a ctx with the year, the month, the CPI factor and the
 * taxpayer's age in that year. The engine owns the settlement queue, the rows
 * and the reconciliation; hooks only decide what is taxed.
 */
function runLoop({ plan, market, mix, dividendSplit, hooks, ageNow, settlement, refundLagMonths, shadow = false }) {
  const n = plan.n;
  const i = market.netMonthlyRate;
  const iGross = market.grossMonthlyRate;
  const inflation = market.inflation;

  const state = {
    // The opening lump is the first contribution, landed at the start of
    // year 1, so the row identity counts it once and the balance seeds from 0.
    balanceCents: 0,
    month: 0,
    scheduled: new Map(), // month -> [{ cents, tag, assessYear }]
    pending: [], // { month, kind, cents }
    diverted: [], // { month, cents }
    divertedSchedule: new Array(n).fill(0),
    divertedOpeningCents: 0,
    unrealisedGainCents: 0,
    capitalLossCarriedCents: 0,
    totals: {
      contributionsCents: 0,
      lumpsCents: 0,
      withdrawalsCents: 0,
      growthInterestCents: 0,
      growthDividendCents: 0,
      growthCapitalCents: 0,
      feeDragCents: 0,
      withheldCents: 0,
      taxes: {},
      contributionsTodaysMoneyCents: 0,
      // The investor's OWN cash as requested - before any room split, match
      // or recycled refund - deflated at its own month. Every leg computes this
      // identically, which is what the comparison's equal-cash-flow assertion
      // rests on.
      ownNominalCents: 0,
      ownTodaysMoneyCents: 0,
    },
    rows: [],
    notes: [],
  };
  state.scheduleLump = (month, cents, tag, assessYear = null) => {
    const m = Math.min(Math.max(1, month), n);
    if (!state.scheduled.has(m)) state.scheduled.set(m, []);
    state.scheduled.get(m).push({ cents, tag, assessYear, requestedMonth: month });
  };
  // Lumps assessed in a given year of assessment. Matched by the assessment
  // year the scheduler stamped, not by landing month: a refund landing on the
  // last day of year 1 is assessed in year 2.
  state.lumpsAssessedIn = (assessYear) => {
    let sum = 0;
    for (const [, list] of state.scheduled) {
      for (const l of list) if (l.assessYear === assessYear) sum += l.cents;
    }
    return sum;
  };

  const addTax = (kind, cents) => {
    state.totals.taxes[kind] = (state.totals.taxes[kind] ?? 0) + cents;
  };

  const ctxFor = (year, month) => ({
    year,
    month,
    ageAtYear: ageNow === null ? null : ageNow + Math.floor((year.toMonth - 1) / MONTHS),
    cpiFactor: cpiAt(inflation, year.toMonth),
    monthsFromNow: year.toMonth,
    inflation,
    n,
    state,
  });

  for (const year of plan.years) {
    const yctx = ctxFor(year, year.fromMonth);
    const accrued = { interest: 0, localDividend: 0, reit: 0, foreign: 0, capital: 0, realisedGain: 0, contributions: 0 };
    const row = {
      year: year.index + 1,
      fromMonth: year.fromMonth,
      toMonth: year.toMonth,
      openingCents: state.balanceCents,
      contributionsCents: 0,
      lumpsCents: 0,
      divertedCents: 0,
      withdrawalsCents: 0,
      growthInterestCents: 0,
      growthDividendCents: 0,
      growthCapitalCents: 0,
      withheldCents: 0,
      taxSettledCents: 0,
      taxSettled: {},
      taxAccrued: {},
      exemptionCreditedCents: 0,
      exclusionCreditedCents: 0,
      closingCents: 0,
      closingTodaysMoneyCents: 0,
      deferredCgtCents: 0,
      cpiFactor: yctx.cpiFactor,
      ageAtYear: yctx.ageAtYear,
    };
    if (hooks.yearStart) hooks.yearStart(yctx, accrued);
    if (year.index === 0 && plan.openingCents > 0) {
      // The opening lump goes through the same room check as every other
      // contribution (after yearStart has set the year's room); what it cannot
      // place is diverted as an OPENING lump of the side account (time 0, not
      // the end of month 1).
      let toAccount = plan.openingCents;
      state.totals.ownNominalCents += plan.openingCents;
      state.totals.ownTodaysMoneyCents += plan.openingCents;
      if (hooks.contribution) {
        const r = hooks.contribution(yctx, plan.openingCents, { kind: 'opening', months: 0 });
        toAccount = r.toAccount;
        if (r.diverted > 0) {
          state.diverted.push({ month: 0, cents: r.diverted });
          state.divertedOpeningCents += r.diverted;
          row.divertedCents += r.diverted;
        }
      }
      state.balanceCents += toAccount;
      row.contributionsCents += toAccount;
      accrued.contributions += toAccount;
      state.totals.contributionsCents += toAccount;
      state.totals.contributionsTodaysMoneyCents += toAccount;
    }

    for (let m = year.fromMonth; m <= year.toMonth; m++) {
      state.month = m;
      const ctx = ctxFor(year, m);
      const planned = plan.contributionAt(m);
      let toAccount = planned;
      state.totals.ownNominalCents += planned;
      state.totals.ownTodaysMoneyCents += deflateCents(planned, inflation, plan.timing === ADVANCE ? m - 1 : m);
      if (planned > 0 && hooks.contribution) {
        const r = hooks.contribution(ctx, planned, { kind: 'own', months: plan.timing === ADVANCE ? m - 1 : m });
        toAccount = r.toAccount;
        if (r.diverted > 0) {
          state.diverted.push({ month: m, cents: r.diverted });
          state.divertedSchedule[m - 1] += r.diverted;
          row.divertedCents += r.diverted;
        }
      }
      const addContribution = () => {
        state.balanceCents += toAccount;
        row.contributionsCents += toAccount;
        accrued.contributions += toAccount;
        state.totals.contributionsCents += toAccount;
        state.totals.contributionsTodaysMoneyCents += deflateCents(toAccount, inflation, plan.timing === ADVANCE ? m - 1 : m);
      };
      if (plan.timing === ADVANCE) addContribution();

      // Growth, rounded to a cent once, split exactly.
      const growth = roundCents(state.balanceCents * i);
      const grossGrowth = roundCents(state.balanceCents * iGross);
      state.totals.feeDragCents += grossGrowth - growth;
      const b = splitGrowth(growth, mix);
      const d = splitDividend(b.dividend, dividendSplit);
      state.balanceCents += growth;
      row.growthInterestCents += b.interest;
      row.growthDividendCents += b.dividend;
      row.growthCapitalCents += b.capital;
      state.totals.growthInterestCents += b.interest;
      state.totals.growthDividendCents += b.dividend;
      state.totals.growthCapitalCents += b.capital;
      accrued.interest += b.interest;
      accrued.localDividend += d.local;
      accrued.reit += d.reit;
      accrued.foreign += d.foreign;
      accrued.capital += b.capital;
      state.unrealisedGainCents += b.capital;

      // Withheld at source, this month, so the reinvestment base is smaller.
      if (hooks.atSource) {
        const withheld = hooks.atSource(ctx, { ...b, ...d });
        if (withheld > 0 && !shadow) {
          state.balanceCents -= withheld;
          row.withheldCents += withheld;
          state.totals.withheldCents += withheld;
        }
        if (withheld > 0) addTax('withheldAtSource', withheld);
      }

      if (plan.timing === ARREAR) addContribution();

      // Lumps land at the END of the month, after growth: a refund that lands
      // at month 12 has earned nothing yet.
      const fixedLump = plan.lumps.get(m) ?? 0;
      state.totals.ownNominalCents += fixedLump;
      state.totals.ownTodaysMoneyCents += deflateCents(fixedLump, inflation, m);
      let lumpTotal = fixedLump;
      const scheduledHere = state.scheduled.get(m) ?? [];
      for (const l of scheduledHere) {
        let land = l.cents;
        if (hooks.contribution && l.roomLimited) {
          const r = hooks.contribution(ctx, l.cents, { kind: 'scheduled', months: m });
          land = r.toAccount;
          if (r.diverted > 0) {
            state.diverted.push({ month: m, cents: r.diverted, tag: l.tag });
            state.divertedSchedule[m - 1] += r.diverted;
            row.divertedCents += r.diverted;
          }
        }
        l.landed = land;
        lumpTotal += land;
      }
      if (fixedLump > 0 && hooks.contribution) {
        const r = hooks.contribution(ctx, fixedLump, { kind: 'lump', months: m });
        lumpTotal += r.toAccount - fixedLump;
        if (r.diverted > 0) {
          state.diverted.push({ month: m, cents: r.diverted });
          state.divertedSchedule[m - 1] += r.diverted;
          row.divertedCents += r.diverted;
        }
      }
      if (lumpTotal > 0) {
        state.balanceCents += lumpTotal;
        row.lumpsCents += lumpTotal;
        accrued.contributions += lumpTotal;
        state.totals.lumpsCents += lumpTotal;
        state.totals.contributionsTodaysMoneyCents += deflateCents(lumpTotal, inflation, m);
      }

      const w = plan.withdrawals.get(m) ?? 0;
      if (w > 0) {
        if (w > state.balanceCents) {
          refuse(
            `The withdrawal of ${fromCents(w).toFixed(2)} at month ${m} exceeds the balance of ${fromCents(state.balanceCents).toFixed(2)} ` +
              `by ${fromCents(w - state.balanceCents).toFixed(2)}. The account cannot pay out more than it holds; nothing is clamped to zero silently.`,
            { month: m, withdrawalCents: w, balanceCents: state.balanceCents, shortfallCents: w - state.balanceCents },
          );
        }
        // A partial disposal realises a pro-rata slice of the unrealised gain.
        if (state.unrealisedGainCents > 0) {
          const realised = roundCents(state.unrealisedGainCents * (w / state.balanceCents));
          state.unrealisedGainCents -= realised;
          accrued.realisedGain += realised;
        }
        state.balanceCents -= w;
        row.withdrawalsCents += w;
        state.totals.withdrawalsCents += w;
      }

      // Settlements due this month (and, at the horizon, everything still open).
      const due = state.pending.filter((p) => p.month === m || (m === n && p.month > n));
      state.pending = state.pending.filter((p) => !due.includes(p));
      for (const p of due) {
        if (!shadow) state.balanceCents -= p.cents;
        row.taxSettledCents += p.cents;
        row.taxSettled[p.kind] = (row.taxSettled[p.kind] ?? 0) + p.cents;
      }

      if (state.balanceCents < 0) {
        refuse(
          `The balance would fall below zero at month ${m} (${fromCents(state.balanceCents).toFixed(2)}): the growth is negative enough, or the tax settled that month large enough, that the account cannot carry it.`,
          { month: m, balanceCents: state.balanceCents },
        );
      }

      if (m === year.toMonth) {
        // Year of assessment closes: the wrapper decides what is taxed.
        const ye = hooks.yearEnd ? hooks.yearEnd(ctx, accrued) : { items: [], credited: {} };
        row.exemptionCreditedCents = ye.credited?.exemptionCents ?? 0;
        row.exclusionCreditedCents = ye.credited?.exclusionCents ?? 0;
        const settleAt = settlement === SETTLEMENT.LAGGED ? m + refundLagMonths : m;
        for (const item of ye.items) {
          if (item.cents === 0) continue;
          row.taxAccrued[item.kind] = (row.taxAccrued[item.kind] ?? 0) + item.cents;
          addTax(item.kind, item.cents);
          if (settleAt <= m || m === n) {
            if (!shadow) state.balanceCents -= item.cents;
            row.taxSettledCents += item.cents;
            row.taxSettled[item.kind] = (row.taxSettled[item.kind] ?? 0) + item.cents;
          } else {
            state.pending.push({ month: settleAt, kind: item.kind, cents: item.cents });
          }
        }
        if (state.balanceCents < 0) {
          refuse(`The tax settled at month ${m} exceeds the balance; the account cannot carry it.`, { month: m, balanceCents: state.balanceCents });
        }
        if (ye.notes) for (const note of ye.notes) state.notes.push(note);
      }
    }

    row.closingCents = state.balanceCents;
    row.closingTodaysMoneyCents = deflateCents(state.balanceCents, inflation, year.toMonth);
    // THE RECONCILIATION, on integers, every row. A failure here is a bug in
    // this file, not in the user's inputs, so it is thrown as an Error.
    const identity =
      row.openingCents + row.contributionsCents + row.lumpsCents - row.withdrawalsCents +
      row.growthInterestCents + row.growthDividendCents + row.growthCapitalCents -
      (shadow ? 0 : row.withheldCents) - (shadow ? 0 : row.taxSettledCents);
    if (identity !== row.closingCents) {
      throw new Error(`invest.js: row ${row.year} does not reconcile (${identity} vs ${row.closingCents}); this is a defect in the loop`);
    }
    state.rows.push(row);
  }

  const horizon = hooks.atHorizon ? hooks.atHorizon(ctxFor(plan.years[plan.years.length - 1], n), state) : { deferredCgtCents: 0 };
  const deferredCgtCents = horizon.deferredCgtCents ?? 0;
  if (deferredCgtCents > 0) {
    addTax('deferredCgt', deferredCgtCents);
    state.rows[state.rows.length - 1].deferredCgtCents = deferredCgtCents;
  }
  if (horizon.notes) for (const note of horizon.notes) state.notes.push(note);

  return {
    closingCents: state.balanceCents,
    closingTodaysMoneyCents: deflateCents(state.balanceCents, inflation, n),
    deferredCgtCents,
    rows: state.rows,
    totals: state.totals,
    diverted: state.diverted,
    divertedSchedule: state.divertedSchedule,
    divertedOpeningCents: state.divertedOpeningCents,
    scheduled: state.scheduled,
    unrealisedGainCents: state.unrealisedGainCents,
    notes: state.notes,
    reconciliation: {
      identity: 'openingCents + contributionsCents + lumpsCents - withdrawalsCents + growth (three buckets) - withheldCents - taxSettledCents === closingCents on every row, on integers',
      exact: true,
    },
  };
}

function sharedBasis(plan, market, investTaxData, extra = {}) {
  return {
    grossAnnualEffective: market.grossAnnualEffective,
    netAnnualEffective: market.netAnnualEffective,
    netMonthlyRate: market.netMonthlyRate,
    realAnnualEffective: market.realAnnualEffective,
    inflation: market.inflation,
    annualFee: market.annualFee,
    feeOverridden: market.feeOverridden,
    feeLevyBasis: 'annual_on_assets',
    returnMix: market.returnMix,
    timing: plan.timing,
    cashflow: plan.shape.cashflow,
    escalation: plan.shape.escalation,
    escalationFrequency: plan.shape.escalationFrequency,
    termYears: plan.termYears,
    yearConvention: plan.yearConvention,
    monthsToTaxYearEnd: plan.monthsToTaxYearEnd,
    bracketsIndexedToCpi: investTaxData.indexing.bracketsIndexedToCpi,
    taxYear: investTaxData.taxYear,
    ...extra,
  };
}

function contributionsSummary(loop, plan) {
  return {
    totalNominalCents: loop.totals.contributionsCents + loop.totals.lumpsCents,
    totalTodaysMoneyCents: loop.totals.contributionsTodaysMoneyCents,
    count: plan.n,
    openingCents: plan.openingCents,
    lumpsCents: loop.totals.lumpsCents,
    withdrawalsCents: loop.totals.withdrawalsCents,
    divertedCents: loop.diverted.reduce((a, d) => a + d.cents, 0),
    // The investor's own cash as requested, wherever it landed (account, side
    // account, or refused room): identical across legs by construction.
    ownNominalCents: loop.totals.ownNominalCents,
    ownTodaysMoneyCents: loop.totals.ownTodaysMoneyCents,
  };
}

function sumTodaysMoney(rows, key, inflation) {
  let total = 0;
  for (const r of rows) total += deflateCents(r[key], inflation, r.toMonth);
  return total;
}

function dividendSplitFor(market, investTaxData) {
  const override = market.dividendSplit;
  const foreign = override?.foreign ?? investTaxData.portfolio.foreignDividendShare;
  const reit = override?.reit ?? investTaxData.portfolio.reitDividendShare;
  requireFraction(foreign, 'dividendSplit.foreign');
  requireFraction(reit, 'dividendSplit.reit');
  if (foreign + reit > 1 + NEAR_ZERO) refuse(`The foreign (${foreign}) and REIT (${reit}) shares of dividends exceed 1 together.`, { foreign, reit });
  return { foreign, reit, local: 1 - foreign - reit };
}

// ---------------------------------------------------------------------------
// The taxable-account hooks, shared by the discretionary account and by the
// "what would have been taxed" shadow inside the TFSA and the RA
// ---------------------------------------------------------------------------

function exemptionRandsAt(investTaxData, ageAtYear) {
  const senior = ageAtYear !== null && ageAtYear >= investTaxData.interest.seniorFromAge;
  return { rands: senior ? investTaxData.interest.exemption65plus : investTaxData.interest.exemptionUnder65, senior };
}

function taxableHooks({ taxpayer, allowances, cgtRealisation, investTaxData, taxData, indexed }) {
  const itd = investTaxData;
  const dwt = itd.dividends.withholdingRate;
  const inclusion = itd.cgt.inclusionRateIndividual;
  const foreignFraction = itd.dividends.foreignIncludedFraction;
  const reitAsIncome = itd.dividends.reitTaxedAsIncome === 1;
  const reitWht = itd.dividends.reitWithholdingRateResident;

  const yearTax = (ctx, accrued, gainCents) => {
    const { ageAtYear, monthsFromNow, inflation } = ctx;
    // Interest exemption: age-stepped from the table's senior age, per year of
    // assessment, credited only to the share the caller says is free, and only
    // against INTEREST - never a REIT distribution, a dividend or a gain.
    const ex = exemptionRandsAt(itd, ageAtYear);
    // Clamped at zero: a negative interest bucket (a losing year split by the
    // mix) must not credit a negative exemption and turn into a refund.
    const exemptionCents = Math.max(0, Math.min(accrued.interest, roundCents(statutoryCentsAt(ex.rands, inflation, monthsFromNow, indexed) * allowances.interestExemptionShare)));
    const interestTaxable = accrued.interest - exemptionCents;
    const reitTaxable = reitAsIncome ? accrued.reit : 0;
    const reitWithheld = reitAsIncome ? 0 : Math.max(0, roundCents(accrued.reit * reitWht));
    const foreignIncluded = roundCents(accrued.foreign * foreignFraction);
    const exclusionCents = gainCents > 0 ? Math.min(gainCents, roundCents(statutoryCentsAt(itd.cgt.annualExclusion, inflation, monthsFromNow, indexed) * allowances.cgtExclusionShare)) : 0;
    const includedGain = gainCents > 0 ? roundCents((gainCents - exclusionCents) * inclusion) : 0;
    const stack = taxOnStack({
      taxpayer,
      itemsCents: [interestTaxable, reitTaxable, foreignIncluded, includedGain],
      monthsFromNow,
      ageAtYear,
      inflation,
      indexed,
      taxData,
    });
    return {
      items: [
        { kind: 'interest', cents: stack.taxCents[0] },
        { kind: 'reit', cents: stack.taxCents[1] + reitWithheld },
        { kind: 'foreignDividends', cents: stack.taxCents[2] },
        { kind: 'cgt', cents: stack.taxCents[3] },
      ],
      credited: { exemptionCents, exclusionCents },
      includedGain,
    };
  };

  return {
    atSource(ctx, b) {
      // Local dividends lose DWT at source, monthly, as earned.
      return roundCents(b.local * dwt);
    },
    yearEnd(ctx, accrued) {
      let gain = accrued.realisedGain;
      if (cgtRealisation === CGT_REALISATION.ANNUAL) {
        // Everything still unrealised at year end is realised now. A mid-year
        // withdrawal already moved its pro-rata slice out of unrealisedGain
        // and into realisedGain, so adding the whole year's capital bucket on
        // top would tax that slice twice; the two parts sum to the year's
        // capital growth exactly, and a losing year arrives here negative.
        gain += ctx.state.unrealisedGainCents;
        ctx.state.unrealisedGainCents = 0;
      }
      // An assessed capital loss carries forward and is never refunded.
      gain -= ctx.state.capitalLossCarriedCents;
      if (gain < 0) {
        ctx.state.capitalLossCarriedCents = -gain;
        gain = 0;
      } else {
        ctx.state.capitalLossCarriedCents = 0;
      }
      const t = yearTax(ctx, accrued, gain);
      // Kept for the horizon: the deferred gain is stacked ON TOP of this
      // year's income items, not beside them.
      ctx.state.taxableLastYear = { accrued: { ...accrued }, gainTaxed: gain, result: t };
      return t;
    },
    atHorizon(ctx, state) {
      if (cgtRealisation !== CGT_REALISATION.HOLD_TO_END) return { deferredCgtCents: 0 };
      // One disposal at the horizon: the liability if sold today.
      const gain = state.unrealisedGainCents - state.capitalLossCarriedCents;
      if (gain <= 0) {
        return { deferredCgtCents: 0, notes: gain < 0 ? ['The portfolio carries an assessed capital loss at the horizon; it is never refunded and is not credited here.'] : [] };
      }
      // The disposal falls in the final year of assessment, so its gain sits
      // above that year's interest, REIT and foreign items (and any gain a
      // withdrawal already realised) in the stacking order the basis note
      // states. Two computations: the year re-taxed with the deferred gain
      // added to what it already taxed, less what it already taxed - the same
      // difference method as every other marginal figure here. The annual
      // exclusion is credited ONCE for that year across both gains.
      const empty = { interest: 0, localDividend: 0, reit: 0, foreign: 0, capital: 0, realisedGain: 0 };
      const last = state.taxableLastYear ?? { accrued: empty, gainTaxed: 0, result: { items: [{ cents: 0 }, { cents: 0 }, { cents: 0 }, { cents: 0 }], credited: { exclusionCents: 0 } } };
      const t = yearTax(ctx, last.accrued, last.gainTaxed + gain);
      state.rows[state.rows.length - 1].exclusionCreditedCents += t.credited.exclusionCents - last.result.credited.exclusionCents;
      return { deferredCgtCents: t.items[3].cents - last.result.items[3].cents };
    },
  };
}

function taxesFromLoop(loop, inflation) {
  const t = loop.totals.taxes;
  const settled = Object.entries(t).filter(([k]) => k !== 'deferredCgt').reduce((a, [, v]) => a + v, 0);
  return {
    interestCents: t.interest ?? 0,
    reitCents: t.reit ?? 0,
    foreignDividendsCents: t.foreignDividends ?? 0,
    dividendsWithholdingCents: t.withheldAtSource ?? 0,
    cgtRealisedCents: t.cgt ?? 0,
    deferredCgtCents: t.deferredCgt ?? 0,
    totalSettledCents: settled,
    totalTodaysMoneyCents: sumTodaysMoney(loop.rows, 'taxSettledCents', inflation) + sumTodaysMoney(loop.rows, 'withheldCents', inflation) + deflateCents(t.deferredCgt ?? 0, inflation, loop.rows[loop.rows.length - 1].toMonth),
  };
}

// ---------------------------------------------------------------------------
// discretionaryAccount
// ---------------------------------------------------------------------------

/**
 * A taxable portfolio. Interest at the marginal rate above the credited
 * exemption; local dividends net of DWT at source; REIT distributions as
 * ordinary income (no exemption); foreign dividends included at the s10B(3)
 * fraction; capital growth taxed on realisation, held to the end or annually.
 */
export function discretionaryAccount(input = {}) {
  const { taxData, investTaxData, cgtRealisation, settlement } = input;
  const itd = requireInvestTaxData(investTaxData);
  const plan = parsePlan(input.plan, { allowLumps: true, allowWithdrawals: true, allowSchedule: true, wrapper: WRAPPER.DISCRETIONARY });
  const market = parseMarket(input.market, { wrapper: WRAPPER.DISCRETIONARY });
  const taxpayer = parseTaxpayer(input.taxpayer);
  if (taxpayer.basis === TAX_BASIS.TABLES) requireTaxData(taxData);
  const allowances = parseAllowances(input.allowances, { wrapper: WRAPPER.DISCRETIONARY });
  requireEnum(cgtRealisation, CGT_REALISATION, 'cgtRealisation');
  requireEnum(settlement, SETTLEMENT, 'settlement');
  const indexed = itd.indexing.bracketsIndexedToCpi === 1;
  const ageNow = taxpayer.basis === TAX_BASIS.TABLES ? taxpayer.age : (taxpayer.age ?? null);
  const dividendSplit = dividendSplitFor(input.market, itd);

  const loop = runLoop({
    plan,
    market,
    mix: market.returnMix,
    dividendSplit,
    hooks: taxableHooks({ taxpayer, allowances, cgtRealisation, investTaxData: itd, taxData, indexed }),
    ageNow,
    settlement,
    refundLagMonths: itd.settlement.refundLagMonths,
  });

  const afterTaxValueCents = loop.closingCents - loop.deferredCgtCents;
  const taxes = taxesFromLoop(loop, market.inflation);
  const notes = [
    'Local dividends lose withholding tax at source in the month they are paid, so the reinvestment base is the net dividend; REIT distributions are ordinary income at the marginal rate with no exemption (IN97); foreign dividends are included at the s10B(3) fraction and taxed at the marginal rate. Foreign withholding at source is not modelled.',
    `The interest exemption and the CGT annual exclusion are credited at the shares supplied (${allowances.interestExemptionShare} and ${allowances.cgtExclusionShare}); both are per taxpayer per year and shared with everything else you own.`,
    cgtRealisation === CGT_REALISATION.HOLD_TO_END
      ? 'CGT is deferred to a single disposal at the horizon; deferredCgtCents is the liability if sold then, and the exclusion is credited once, in that year. A partial withdrawal realises a pro-rata slice of the unrealised gain in its year.'
      : 'CGT is charged every year on that year\'s capital growth - the worst case of a churned portfolio; the exclusion is credited every year.',
    'Tax is computed on the income buckets of the net-of-fee return: a fund\'s TER reduces the distribution before it reaches you, while platform and advice fees outside the fund are not deductible, so this slightly understates tax where fees are external.',
    'A year of negative growth splits into negative interest and dividend buckets by the mix; those are taxed at nothing on both bases (nothing in the Act refunds tax on them) and are not carried. Only a capital loss is carried, as an assessed capital loss, never refunded.',
    taxpayer.basis === TAX_BASIS.TABLES
      ? `Every marginal figure is the two-computation difference on the ${itd.taxYear} table (tax with and without the amount), stacked in the order interest, REIT, foreign dividends, capital gain; ${indexed ? 'rand figures in the tables hold their real value' : 'the tables are held nominal, so bracket creep bites'}.`
      : `A flat rate of ${taxpayer.rate} was applied to every taxable bucket (goldens and the break-even solve only).`,
    ...loop.notes,
  ];

  return {
    wrapper: WRAPPER.DISCRETIONARY,
    headline: 'afterTaxValueTodaysMoneyCents',
    closingCents: loop.closingCents,
    closingTodaysMoneyCents: loop.closingTodaysMoneyCents,
    deferredCgtCents: loop.deferredCgtCents,
    afterTaxValueCents,
    afterTaxValueTodaysMoneyCents: deflateCents(afterTaxValueCents, market.inflation, plan.n),
    contributions: contributionsSummary(loop, plan),
    taxes,
    feeDragCents: loop.totals.feeDragCents,
    growth: { interestCents: loop.totals.growthInterestCents, dividendCents: loop.totals.growthDividendCents, capitalCents: loop.totals.growthCapitalCents },
    rows: loop.rows,
    reconciliation: loop.reconciliation,
    basis: sharedBasis(plan, market, itd, {
      cgtRealisation,
      settlement,
      taxBasis: taxpayer.basis,
      flatRate: taxpayer.basis === TAX_BASIS.FLAT ? taxpayer.rate : null,
      effectiveCgtRate: taxpayer.basis === TAX_BASIS.FLAT ? taxpayer.rate * itd.cgt.inclusionRateIndividual : null,
      dividendSplit,
      allowances,
      dividendsWithholdingRate: itd.dividends.withholdingRate,
      cgtInclusionRate: itd.cgt.inclusionRateIndividual,
      foreignDividendIncludedFraction: itd.dividends.foreignIncludedFraction,
    }),
    notes,
  };
}

// ---------------------------------------------------------------------------
// tfsaAccount
// ---------------------------------------------------------------------------

/**
 * A tax-free savings account. Nothing is taxed inside and nothing on the way
 * out; the only thing the law does to it is cap what goes in. Excess is
 * refused, diverted to a side discretionary account, or - standalone only -
 * penalised at tfsa.penaltyRate.
 */
export function tfsaAccount(input = {}) {
  const { investTaxData, settlement, excessTreatment, priorContributions } = input;
  const itd = requireInvestTaxData(investTaxData);
  const plan = parsePlan(input.plan, { allowLumps: true, allowWithdrawals: false, wrapper: WRAPPER.TFSA });
  const market = parseMarket(input.market, { wrapper: WRAPPER.TFSA });
  requireEnum(settlement, SETTLEMENT, 'settlement');
  requireEnum(excessTreatment, TFSA_EXCESS, 'excessTreatment');
  if (input.allowances !== undefined) refuse('A TFSA has nothing to exempt or exclude, so allowances are refused rather than accepted and ignored.', {});
  if (!isObject(priorContributions)) refuse('priorContributions must be supplied as { lifetimeCents, thisTaxYearCents } - lifetime room is never restored, so what has gone in before decides what may go in now.', {});
  const priorLifetime = requireCents(priorContributions.lifetimeCents, 'priorContributions.lifetimeCents');
  const priorThisYear = requireCents(priorContributions.thisTaxYearCents, 'priorContributions.thisTaxYearCents');
  if (priorThisYear > priorLifetime) refuse('priorContributions.thisTaxYearCents cannot exceed lifetimeCents: this year\'s contributions are part of the lifetime total.', { priorLifetime, priorThisYear });
  const taxpayer = parseTaxpayer(input.taxpayer, { required: false });
  const indexed = itd.indexing.bracketsIndexedToCpi === 1;
  const lifetimeIndexed = input.lifetimeCapIndexed === true;
  const inflation = market.inflation;
  const dividendSplit = dividendSplitFor(input.market, itd);

  if (excessTreatment === TFSA_EXCESS.DIVERT_TO_DISCRETIONARY && !isObject(input.sideAccount)) {
    refuse("excessTreatment 'divert_to_discretionary' needs sideAccount: { taxpayer, allowances, cgtRealisation } so the diverted excess can be taxed as the discretionary money it is.", {});
  }

  // Room, per year of assessment, and the lifetime cap held NOMINAL by default.
  const limits = {
    annualLimitTodaysMoneyCents: toCents(itd.tfsa.annualLimit),
    lifetimeLimitCents: toCents(itd.tfsa.lifetimeLimit),
    lifetimeCapIndexed: lifetimeIndexed,
    annualLimitIndexed: indexed,
  };
  let lifetimeUsed = priorLifetime;
  let yearUsed = 0;
  let yearLimit = 0;
  let lifetimeLimitThisYear = 0;
  let yearLifetimeCapReached = null;
  const penaltyByYear = [];
  const yearExcess = { annual: 0, lifetime: 0 };
  // What the account actually placed, month by month, so the informational
  // shadow below can be fed the placed amounts instead of re-running the room
  // check on state the real run has already consumed.
  const placed = { openingCents: 0, schedule: new Array(plan.n).fill(0), lumps: new Map() };

  const hooks = {
    yearStart(ctx) {
      yearUsed = ctx.year.index === 0 ? priorThisYear : 0;
      yearLimit = statutoryCentsAt(itd.tfsa.annualLimit, inflation, ctx.monthsFromNow, indexed);
      lifetimeLimitThisYear = statutoryCentsAt(itd.tfsa.lifetimeLimit, inflation, ctx.monthsFromNow, lifetimeIndexed);
      yearExcess.annual = 0;
      yearExcess.lifetime = 0;
    },
    contribution(ctx, cents, meta = { kind: 'own', months: ctx.month }) {
      const annualRoom = Math.max(0, yearLimit - yearUsed);
      const lifetimeRoom = Math.max(0, lifetimeLimitThisYear - lifetimeUsed);
      const room = Math.min(annualRoom, lifetimeRoom);
      const excess = Math.max(0, cents - room);
      if (excess > 0) {
        const cause = lifetimeRoom < annualRoom ? 'lifetime' : 'annual';
        if (excessTreatment === TFSA_EXCESS.REFUSE) {
          refuse(
            `TFSA contributions exceed the ${cause} limit in year ${ctx.year.index + 1} (month ${ctx.month}) by ${fromCents(excess).toFixed(2)}: ` +
              `the ${cause === 'annual' ? `annual limit of ${fromCents(yearLimit).toFixed(2)}` : `lifetime limit of ${fromCents(lifetimeLimitThisYear).toFixed(2)}`} is reached. ` +
              'The leg is not like-for-like with the others; divert the excess to a discretionary account, or lower the contribution.',
            { year: ctx.year.index + 1, month: ctx.month, excessCents: excess, cause },
          );
        }
        if (cause === 'lifetime' && yearLifetimeCapReached === null) yearLifetimeCapReached = ctx.year.index + 1;
        yearExcess[cause] += excess;
      }
      const toAccount = excessTreatment === TFSA_EXCESS.PENALTY ? cents : cents - excess;
      yearUsed += toAccount;
      lifetimeUsed += toAccount;
      if (meta.kind === 'opening') placed.openingCents += toAccount;
      else if (meta.kind === 'own') placed.schedule[ctx.month - 1] += toAccount;
      else placed.lumps.set(ctx.month, (placed.lumps.get(ctx.month) ?? 0) + toAccount);
      return { toAccount, diverted: excessTreatment === TFSA_EXCESS.DIVERT_TO_DISCRETIONARY ? excess : 0 };
    },
    yearEnd(ctx) {
      if (excessTreatment === TFSA_EXCESS.PENALTY) {
        const excessCents = yearExcess.annual + yearExcess.lifetime;
        if (excessCents > 0) {
          penaltyByYear.push({
            year: ctx.year.index + 1,
            excessCents,
            penaltyCents: roundCents(excessCents * itd.tfsa.penaltyRate),
            cause: yearExcess.lifetime > 0 ? 'lifetime' : 'annual',
            month: ctx.month,
          });
        }
      }
      return { items: [], credited: {} };
    },
  };

  const loop = runLoop({ plan, market, mix: market.returnMix, dividendSplit, hooks, ageNow: taxpayer?.age ?? null, settlement, refundLagMonths: itd.settlement.refundLagMonths });

  // What a taxable account with the same rows would have paid - informational.
  let wouldHaveBeenTaxed = null;
  if (taxpayer) {
    const shadowPlan = parsePlan(
      { openingCents: placed.openingCents, contributionSchedule: placed.schedule, timing: plan.timing, termYears: plan.termYears, monthsToTaxYearEnd: input.plan.monthsToTaxYearEnd, extraLumps: [...placed.lumps].map(([month, cents]) => ({ month, cents })) },
      { allowLumps: true, allowSchedule: true, wrapper: WRAPPER.TFSA },
    );
    const shadow = runLoop({
      plan: shadowPlan, market, mix: market.returnMix, dividendSplit,
      hooks: taxableHooks({ taxpayer, allowances: { interestExemptionShare: 0, cgtExclusionShare: 0 }, cgtRealisation: CGT_REALISATION.ANNUAL, investTaxData: itd, taxData: input.taxData, indexed }),
      ageNow: taxpayer.age ?? null, settlement, refundLagMonths: itd.settlement.refundLagMonths, shadow: true,
    });
    const t = shadow.totals.taxes;
    wouldHaveBeenTaxed = { interestCents: t.interest ?? 0, dividendsCents: (t.withheldAtSource ?? 0) + (t.reit ?? 0) + (t.foreignDividends ?? 0), cgtCents: t.cgt ?? 0, basis: 'the same rows taxed as a discretionary account with no allowances credited, CGT annual' };
  }

  let sideAccount = null;
  if (excessTreatment === TFSA_EXCESS.DIVERT_TO_DISCRETIONARY && loop.diverted.length > 0) {
    sideAccount = discretionaryAccount({
      plan: { openingCents: loop.divertedOpeningCents, contributionSchedule: loop.divertedSchedule, timing: plan.timing, termYears: plan.termYears, monthsToTaxYearEnd: input.plan.monthsToTaxYearEnd },
      market: input.market,
      taxpayer: input.sideAccount.taxpayer,
      allowances: input.sideAccount.allowances,
      cgtRealisation: input.sideAccount.cgtRealisation,
      settlement,
      taxData: input.taxData,
      investTaxData: itd,
    });
  }

  const penaltyTotal = penaltyByYear.reduce((a, p) => a + p.penaltyCents, 0);
  const penaltyTodaysMoney = penaltyByYear.reduce((a, p) => a + deflateCents(p.penaltyCents, inflation, p.month), 0);
  const afterTaxValueCents = loop.closingCents;
  const notes = [
    'Nothing inside a TFSA is taxed and nothing on withdrawal; local dividends are received gross. Foreign dividends inside a TFSA still bear foreign withholding at source, which is not modelled here and is a cost against the TFSA.',
    `The annual limit ${indexed ? 'holds its real value under the indexing assumption' : 'is held nominal'}; the LIFETIME cap is held ${lifetimeIndexed ? 'indexed because lifetimeCapIndexed was set' : 'NOMINAL - it has been R500 000 since 2015 while the annual limit moved from R30 000 to R46 000, and indexing it would multiply the room roughly 3.7 times over 30 years'}.`,
    'A withdrawal never restores room, so none is modelled.',
    excessTreatment === TFSA_EXCESS.PENALTY
      ? 'The 40% penalty is a tax on you, not on the account: it is reported separately and deducted in afterTaxValueNetOfPenaltyCents, never from the balance. This path exists for the standalone over-contribution question and is not a like-for-like leg.'
      : excessTreatment === TFSA_EXCESS.DIVERT_TO_DISCRETIONARY
        ? 'Contributions above the annual or lifetime limit were diverted to a side discretionary account with identical timing, so the cash flows match the other wrappers to the cent.'
        : 'Contributions were checked against the annual and lifetime limits and none exceeded them.',
    ...loop.notes,
  ];

  return {
    wrapper: WRAPPER.TFSA,
    headline: excessTreatment === TFSA_EXCESS.PENALTY ? 'afterTaxValueNetOfPenaltyTodaysMoneyCents' : 'afterTaxValueTodaysMoneyCents',
    closingCents: loop.closingCents,
    closingTodaysMoneyCents: loop.closingTodaysMoneyCents,
    afterTaxValueCents,
    afterTaxValueTodaysMoneyCents: loop.closingTodaysMoneyCents,
    penalty: { totalCents: penaltyTotal, totalTodaysMoneyCents: penaltyTodaysMoney, byYear: penaltyByYear },
    afterTaxValueNetOfPenaltyCents: afterTaxValueCents - penaltyTotal,
    afterTaxValueNetOfPenaltyTodaysMoneyCents: loop.closingTodaysMoneyCents - penaltyTodaysMoney,
    limits: {
      ...limits,
      lifetimeUsedAtEndCents: lifetimeUsed,
      roomLeftAtEndCents: Math.max(0, lifetimeLimitThisYear - lifetimeUsed),
      yearLifetimeCapReached,
    },
    excessTreatment,
    diverted: { totalCents: loop.diverted.reduce((a, d) => a + d.cents, 0), byMonth: loop.diverted },
    sideAccount,
    combinedAfterTaxValueTodaysMoneyCents: loop.closingTodaysMoneyCents + (sideAccount ? sideAccount.afterTaxValueTodaysMoneyCents : 0),
    wouldHaveBeenTaxed,
    contributions: contributionsSummary(loop, plan),
    taxes: { interestCents: 0, dividendsWithholdingCents: 0, cgtCents: 0, totalSettledCents: 0, totalTodaysMoneyCents: 0 },
    feeDragCents: loop.totals.feeDragCents,
    growth: { interestCents: loop.totals.growthInterestCents, dividendCents: loop.totals.growthDividendCents, capitalCents: loop.totals.growthCapitalCents },
    rows: loop.rows,
    reconciliation: loop.reconciliation,
    basis: sharedBasis(plan, market, itd, { settlement, excessTreatment, lifetimeCapIndexed: lifetimeIndexed, penaltyRate: itd.tfsa.penaltyRate }),
    notes,
  };
}

// ---------------------------------------------------------------------------
// retirementAnnuity
// ---------------------------------------------------------------------------

/**
 * The s11F relief for one year of assessment, attributed to the RA by the
 * two-computation method: tax with everything (other retirement contributions,
 * the employer match as a fringe benefit, this year's RA contributions and the
 * carry-forward) less tax with only the other contributions. Never marginal x
 * contribution. All figures in the money the tables are in.
 */
function yearRelief({ taxpayer, taxData, contributionsCents, matchCents, otherCents, carryInCents, ageAtYear, monthsFromNow, inflation, indexed }) {
  const cpi = cpiAt(inflation, monthsFromNow);
  // Contributions are nominal; convert to the tables' money.
  const toTables = (cents) => (indexed ? fromCents(cents) / cpi : fromCents(cents));
  const fromTables = (rands) => (indexed ? roundCents(toCents(rands) * cpi) : toCents(rands));
  const income = taxpayer.taxableIncome * (indexed ? 1 : cpi);
  const remuneration = (taxpayer.remuneration ?? taxpayer.taxableIncome) * (indexed ? 1 : cpi);
  const other = toTables(otherCents);
  const match = toTables(matchCents);
  const own = toTables(contributionsCents);
  const carryIn = toTables(carryInCents);
  const age = ageAtYear;

  const all = section11FRelief({
    remuneration: remuneration + match,
    taxableIncomeBeforeDeduction: income + match,
    contributions: own + match + other,
    carryForwardFromPriorYear: carryIn,
    age,
    taxData,
  });
  const otherOnly = section11FRelief({
    remuneration,
    taxableIncomeBeforeDeduction: income,
    contributions: other,
    carryForwardFromPriorYear: 0,
    age,
    taxData,
  });
  let savingCents;
  if (taxpayer.basis === TAX_BASIS.FLAT) {
    // Flat basis: relief = rate x (deduction attributable to the RA less the
    // fringe benefit the match added to income). Goldens only.
    savingCents = fromTables(taxpayer.rate * (all.allowableDeduction - otherOnly.allowableDeduction - match));
  } else {
    const withRa = incomeTax({ taxableIncome: Math.max(0, income + match - all.allowableDeduction), age, taxData }).taxPayableCents;
    const withoutRa = incomeTax({ taxableIncome: Math.max(0, income - otherOnly.allowableDeduction), age, taxData }).taxPayableCents;
    savingCents = fromTables(fromCents(withoutRa - withRa));
  }
  const allowableRaCents = fromTables(Math.max(0, all.allowableDeduction - otherOnly.allowableDeduction));
  const carryOutCents = fromTables(all.disallowedCarriedForward);
  return { savingCents, allowableRaCents, carryOutCents, bindingLimit: all.bindingLimit, limitAmount: all.limitAmount, thirdLegBasis: all.thirdLegBasis, legs: all.limits };
}

/**
 * A retirement annuity: gross contributions in, s11F relief out as a refund
 * fork, nothing taxed inside, and a fund split 1/3 : 2/3 by construction. The
 * exit is retirementExit(); this function's headline is the FUND, and says so.
 */
export function retirementAnnuity(input = {}) {
  const { taxData, investTaxData, refund, reliefTiming, excessTreatment, settlement } = input;
  const itd = requireInvestTaxData(investTaxData);
  requireTaxData(taxData);
  const plan = parsePlan(input.plan, { allowLumps: true, allowWithdrawals: false, wrapper: WRAPPER.RA });
  const market = parseMarket(input.market, { wrapper: WRAPPER.RA });
  const taxpayer = parseTaxpayer(input.taxpayer);
  if (taxpayer.basis === TAX_BASIS.FLAT && (taxpayer.taxableIncome === undefined || taxpayer.age === undefined)) {
    refuse("A flat-basis RA still needs taxpayer.taxableIncome and taxpayer.age: the section 11F limits are a percentage of income and the exemption age steps need the age.", {});
  }
  requireEnum(refund, REFUND, 'refund');
  requireEnum(reliefTiming, RELIEF_TIMING, 'reliefTiming');
  requireEnum(excessTreatment, EXCESS_TREATMENT, 'excessTreatment');
  requireEnum(settlement, SETTLEMENT, 'settlement');
  if (input.allowances !== undefined) refuse('An RA has nothing to exempt or exclude, so allowances are refused rather than accepted and ignored.', {});
  if (input.vestedCents !== undefined || input.plan?.vestedCents !== undefined) {
    refuse('A fund with a pre-1-September-2024 vested component is refused: the one-third rule and the two-pot rule give different answers inside one fund. Ask the fund for a per-component split.', {});
  }
  const otherCentsPerYear = requireCents(input.otherRetirementContributionsCents ?? 0, 'otherRetirementContributionsCents');
  const employerMatchFraction = input.employerMatchFraction === undefined ? 0 : requireFraction(input.employerMatchFraction, 'employerMatchFraction');
  const needsSide = refund === REFUND.REINVEST_DISCRETIONARY || excessTreatment === EXCESS_TREATMENT.DIVERT_TO_DISCRETIONARY;
  if (needsSide && !isObject(input.sideAccount)) {
    refuse('sideAccount: { allowances, cgtRealisation } is required when the refund is reinvested outside the RA or the excess is diverted - the side money is taxed as a discretionary account.', { refund, excessTreatment });
  }
  const indexed = itd.indexing.bracketsIndexedToCpi === 1;
  const inflation = market.inflation;
  const lag = itd.settlement.refundLagMonths;
  const dividendSplit = dividendSplitFor(input.market, itd);
  const ageNow = taxpayer.age;
  const lastYearIndex = plan.years.length - 1;

  const reliefByYear = [];
  const returned = []; // SPENT: { month, cents }
  const sideLumps = []; // REINVEST_DISCRETIONARY: { month, cents }
  let carry = 0;
  let room = Infinity;
  let totalSavingCents = 0;
  let totalMatchCents = 0;
  // Under DIVERT the member's non-deductible slice never enters the fund, but
  // the employer's match does whatever the room: the part of it the year
  // could not deduct is a contribution never deducted, tracked for s10C.
  let matchNonDeductedCents = 0;

  const hooks = {
    yearStart(ctx) {
      const year = ctx.year;
      const y = year.index;
      // Planned own contributions this year (monthly stream plus fixed lumps
      // plus the opening lump in year 1), the employer match on them, and any
      // relief already scheduled to land in this year from earlier years.
      let planned = y === 0 ? plan.openingCents : 0;
      // The match is rounded per contribution, exactly as it lands, so the
      // relief's match total and the landed match total are one figure.
      let match = y === 0 ? roundCents(plan.openingCents * employerMatchFraction) : 0;
      for (let m = year.fromMonth; m <= year.toMonth; m++) {
        const own = plan.contributionAt(m);
        const lump = plan.lumps.get(m) ?? 0;
        planned += own + lump;
        match += roundCents(own * employerMatchFraction) + roundCents(lump * employerMatchFraction);
      }
      const landing = ctx.state.lumpsAssessedIn(y);
      totalMatchCents += match;
      const otherCents = indexed ? roundCents(otherCentsPerYear * ctx.cpiFactor) : roundCents(otherCentsPerYear * ctx.cpiFactor);
      const r = yearRelief({
        taxpayer, taxData,
        contributionsCents: planned + landing,
        matchCents: match,
        otherCents,
        carryInCents: excessTreatment === EXCESS_TREATMENT.CARRY_FORWARD ? carry : 0,
        ageAtYear: ctx.ageAtYear,
        monthsFromNow: ctx.monthsFromNow,
        inflation, indexed,
      });
      const carriedIn = excessTreatment === EXCESS_TREATMENT.CARRY_FORWARD ? carry : 0;
      const contributionsForYear = planned + landing;
      // Under DIVERT the non-deductible slice of OWN contributions never enters
      // the fund: room is what the year may still deduct after the match and
      // the carry-in have taken their share.
      room = excessTreatment === EXCESS_TREATMENT.DIVERT_TO_DISCRETIONARY ? Math.max(0, r.allowableRaCents - match - carriedIn) : Infinity;
      if (excessTreatment === EXCESS_TREATMENT.DIVERT_TO_DISCRETIONARY) {
        carry = 0;
        matchNonDeductedCents += Math.max(0, match - r.allowableRaCents);
      } else {
        carry = r.carryOutCents;
      }
      totalSavingCents += r.savingCents;

      // Where and when the relief lands.
      const landsInMonth = reliefTiming === RELIEF_TIMING.ANNUAL_REFUND ? year.toMonth + lag : 'monthly';
      const land = (month, cents) => {
        if (cents <= 0) return;
        const capped = Math.min(month, plan.n);
        if (refund === REFUND.SPENT) {
          returned.push({ month: capped, cents });
        } else if (refund === REFUND.REINVEST_DISCRETIONARY) {
          sideLumps.push({ month: capped, cents });
        } else {
          // Reinvested into the fund: deductible in the year it is ASSESSED,
          // which is the year it lands unless that year is already assessed.
          let assessYear = plan.years.findIndex((yy) => capped >= yy.fromMonth && capped <= yy.toMonth);
          if (assessYear <= y) assessYear = y + 1;
          if (month > plan.n) assessYear = lastYearIndex + 1; // lands at the horizon, never deducted
          ctx.state.scheduleLump(capped, cents, 'relief', assessYear);
          const list = ctx.state.scheduled.get(capped);
          list[list.length - 1].roomLimited = excessTreatment === EXCESS_TREATMENT.DIVERT_TO_DISCRETIONARY;
        }
      };
      if (reliefTiming === RELIEF_TIMING.ANNUAL_REFUND) {
        land(year.toMonth + lag, r.savingCents);
      } else {
        // One twelfth (one k-th of a partial year) each month; the last month
        // absorbs the residue so the year's relief reconciles exactly.
        const per = Math.floor(r.savingCents / year.months);
        let left = r.savingCents;
        for (let m = year.fromMonth; m <= year.toMonth; m++) {
          const cents = m === year.toMonth ? left : per;
          left -= cents;
          // Under REINVEST_RA each monthly lump is scheduled by land() with
          // assessYear y + 1 (it was not in the pool this year's relief was
          // computed on), and next year's `landing` picks it up from there.
          // Nothing else may add it to next year's pool: an earlier version
          // also deferred the whole year's relief into next year's
          // contributions, so every reinvested rand was deducted twice and
          // the double count compounded every year.
          land(m, cents);
        }
      }
      reliefByYear.push({
        year: y + 1,
        contributionsCents: contributionsForYear,
        employerMatchCents: match,
        otherRetirementContributionsCents: otherCents,
        carriedInCents: carriedIn,
        allowableCents: r.allowableRaCents,
        carriedOutCents: excessTreatment === EXCESS_TREATMENT.DIVERT_TO_DISCRETIONARY ? 0 : r.carryOutCents,
        divertedCents: 0,
        savingCents: r.savingCents,
        landsInMonth,
        bindingLimit: r.bindingLimit,
      });
    },
    contribution(ctx, cents) {
      if (room === Infinity) return { toAccount: cents, diverted: 0 };
      const toAccount = Math.min(room, cents);
      room -= toAccount;
      const diverted = cents - toAccount;
      if (diverted > 0) reliefByYear[reliefByYear.length - 1].divertedCents += diverted;
      return { toAccount, diverted };
    },
  };
  let matchLandedCents = 0;
  if (employerMatchFraction > 0) {
    // The match lands beside each OWN contribution, with the same timing.
    // Never on a reinvested refund: an employer matches salary deductions,
    // not SARS's cheque. It is computed on the contribution the member
    // REQUESTED, not on what the s11F room let into the fund: the employer
    // pays it whatever the member's deduction room, and the year's relief was
    // computed with the match as a fringe benefit, so relief.employerMatchTotalCents
    // and contributions.employerMatchCents are one figure.
    const base = hooks.contribution;
    hooks.contribution = (ctx, cents, meta = { kind: 'own', months: ctx.month }) => {
      const r = base(ctx, cents, meta);
      if (meta.kind === 'scheduled') return r;
      const match = roundCents(cents * employerMatchFraction);
      matchLandedCents += match;
      return { toAccount: r.toAccount + match, diverted: r.diverted };
    };
  }

  const loop = runLoop({ plan, market, mix: market.returnMix, dividendSplit, hooks, ageNow, settlement, refundLagMonths: lag });

  // Fund split by construction: every contribution is 1/3 savings, 2/3 retirement, both grown at the same rate.
  const savingsComponentCents = roundCents(loop.closingCents * itd.twoPot.savingsShare);
  const retirementComponentCents = loop.closingCents - savingsComponentCents;

  // Contributions never deducted: the carry-forward still standing, plus any
  // reinvested relief that landed after its last possible assessment.
  let landedUnassessed = 0;
  for (const [, list] of loop.scheduled) for (const l of list) if (l.assessYear > lastYearIndex) landedUnassessed += l.landed ?? 0;
  const nonDeductedContributionsCents = (excessTreatment === EXCESS_TREATMENT.CARRY_FORWARD ? carry : 0) + landedUnassessed + matchNonDeductedCents;

  let sideAccount = null;
  const sideSchedule = loop.divertedSchedule;
  const hasSide = sideLumps.length > 0 || loop.diverted.length > 0;
  if (needsSide && hasSide) {
    sideAccount = discretionaryAccount({
      plan: { openingCents: loop.divertedOpeningCents, contributionSchedule: sideSchedule, timing: plan.timing, termYears: plan.termYears, monthsToTaxYearEnd: input.plan.monthsToTaxYearEnd, extraLumps: sideLumps },
      market: input.market,
      taxpayer: input.taxpayer,
      allowances: input.sideAccount.allowances,
      cgtRealisation: input.sideAccount.cgtRealisation,
      settlement,
      taxData,
      investTaxData: itd,
    });
  }

  const returnedCents = returned.reduce((a, r) => a + r.cents, 0);
  const returnedTodaysMoney = returned.reduce((a, r) => a + deflateCents(r.cents, inflation, r.month), 0);
  const reinvestedIntoRa = refund === REFUND.REINVEST_RA ? loop.totals.lumpsCents - [...plan.lumps.values()].reduce((a, b) => a + b, 0) : 0;
  const totalSavingTodaysMoney = reliefByYear.reduce((a, r) => a + deflateCents(r.savingCents, inflation, plan.years[r.year - 1].toMonth), 0);
  // The investor's OWN cash: everything that went in less the recycled refunds
  // and the employer's match. This is the figure the comparison holds equal.
  const contributions = contributionsSummary(loop, plan);
  contributions.reinvestedReliefCents = reinvestedIntoRa;
  contributions.employerMatchCents = matchLandedCents;
  const ownContributionsTodaysMoney = contributions.ownTodaysMoneyCents;

  const notes = [
    'Nothing inside a retirement fund is taxed: no income tax, no dividends tax (the fund is an exempt person) and no CGT (cgt.retirementBenefitsExcluded). The three growth buckets are still shown so the rows can say what was NOT taxed.',
    'The headline is the FUND, not an after-tax value: an RA is not worth its balance. retirementExit() turns it into a bracket - after-tax cash only, and cash plus the PV of the compulsory income.',
    `The section 11F relief is the two-computation difference each year of assessment (tax with and without the contributions, other retirement contributions deducted first), capped by the Act's three limits, with the excess ${excessTreatment === EXCESS_TREATMENT.CARRY_FORWARD ? 'carried forward - it is not lost, and what is still undeducted at exit is set off tax-free under s10C' : 'diverted to a side discretionary account'}.`,
    refund === REFUND.SPENT
      ? 'The refund is SPENT: it leaves the comparison and is listed as cash returned. The honest reading is that the RA COST less, not that it is worth more.'
      : refund === REFUND.REINVEST_RA
        ? 'The refund is reinvested in the RA the month it lands and is itself deductible in the year it is assessed, so the relief compounds until the cap binds.'
        : 'The refund is reinvested in a side discretionary account, taxed as discretionary money.',
    reliefTiming === RELIEF_TIMING.ANNUAL_REFUND
      ? `The relief lands as a refund ${lag} month(s) after each year of assessment ends; a refund due after the horizon lands at the horizon.`
      : 'The relief is credited monthly through PAYE, one twelfth of the year\'s relief each month.',
    employerMatchFraction > 0 ? `An employer match of ${employerMatchFraction} of each contribution is added to the fund; it is a taxable fringe benefit and deductible under s11F in the same breath, so it nets to zero while the cap does not bind - free money, which is why an RA with a match wins by construction.` : null,
    'Locked until the fund\'s minimum retirement age; the two-pot savings component is accessible once a tax year (taxed by the bonus method, no tax-free slice - see satax.twoPotSavingsWithdrawal). That is a liquidity note; it never changes these numbers.',
    'Reg 28 caps the fund\'s asset mix (75% equity, 45% offshore); the shared gross return is a modelling choice, not a claim that the asset mix is the same.',
    ...loop.notes,
  ].filter(Boolean);

  const s11f = taxData.section11F ?? {};
  return {
    wrapper: WRAPPER.RA,
    headline: 'fund.closingTodaysMoneyCents',
    fund: {
      closingCents: loop.closingCents,
      closingTodaysMoneyCents: loop.closingTodaysMoneyCents,
      savingsComponentCents,
      retirementComponentCents,
      rows: loop.rows,
    },
    relief: {
      byYear: reliefByYear,
      totalSavingCents,
      totalSavingTodaysMoneyCents: totalSavingTodaysMoney,
      carriedForwardAtEndCents: excessTreatment === EXCESS_TREATMENT.CARRY_FORWARD ? carry : 0,
      nonDeductedContributionsCents,
      employerMatchTotalCents: totalMatchCents,
    },
    refundFork: refund,
    reliefTiming,
    excessTreatment,
    refunds: {
      returnedToInvestorCents: returnedCents,
      returnedToInvestorTodaysMoneyCents: returnedTodaysMoney,
      reinvestedIntoRaCents: reinvestedIntoRa,
      reinvestedIntoSideAccountCents: sideLumps.reduce((a, l) => a + l.cents, 0),
      byMonth: refund === REFUND.SPENT ? returned : refund === REFUND.REINVEST_DISCRETIONARY ? sideLumps : [],
    },
    sideAccount,
    diverted: { totalCents: loop.diverted.reduce((a, d) => a + d.cents, 0), byMonth: loop.diverted },
    contributions,
    netCostOfContributionsTodaysMoneyCents: ownContributionsTodaysMoney - totalSavingTodaysMoney,
    taxesInsideFund: { interestCents: 0, dividendsCents: 0, cgtCents: 0 },
    feeDragCents: loop.totals.feeDragCents,
    growth: { interestCents: loop.totals.growthInterestCents, dividendCents: loop.totals.growthDividendCents, capitalCents: loop.totals.growthCapitalCents },
    rows: loop.rows,
    reconciliation: loop.reconciliation,
    basis: sharedBasis(plan, market, itd, {
      settlement,
      refund,
      reliefTiming,
      excessTreatment,
      employerMatchFraction,
      refundLagMonths: lag,
      taxBasis: taxpayer.basis,
      flatRate: taxpayer.basis === TAX_BASIS.FLAT ? taxpayer.rate : null,
      s11f: { percentageLimit: s11f.percentageLimit ?? null, annualCap: s11f.annualCap ?? null, thirdLegBasis: reliefByYear[0]?.thirdLegBasis ?? s11f.thirdLegBasis ?? null },
      twoPotSplit: { savingsShare: itd.twoPot.savingsShare, retirementShare: itd.twoPot.retirementShare },
      s10cExemptNonDeducted: itd.s10c.exemptNonDeductedContributions,
    }),
    notes,
  };
}

// ---------------------------------------------------------------------------
// endowmentPolicy
// ---------------------------------------------------------------------------

/**
 * An insurance endowment: taxed INSIDE the individual policyholder fund at the
 * fund's flat income rate and the fund's CGT inclusion x that rate (computed,
 * never a stored 12%), with no exemption and no exclusion; the maturity value
 * is tax-free in the original policyholder's hands.
 */
export function endowmentPolicy(input = {}) {
  const { investTaxData, settlement } = input;
  const itd = requireInvestTaxData(investTaxData);
  const plan = parsePlan(input.plan, { allowLumps: true, allowWithdrawals: false, wrapper: WRAPPER.ENDOWMENT });
  const market = parseMarket(input.market, { wrapper: WRAPPER.ENDOWMENT, feeDefault: itd.endowment.feePerYear });
  requireEnum(settlement, SETTLEMENT, 'settlement');
  if (input.taxpayer !== undefined) refuse("The policyholder fund's rate does not depend on the policyholder's, so a taxpayer is refused rather than accepted and ignored.", {});
  if (input.allowances !== undefined) refuse('There is no interest exemption and no annual CGT exclusion inside a policyholder fund; allowances are refused.', {});
  if (input.secondHand === true) refuse('A second-hand endowment (bought from the original policyholder) does not get the CGT exclusion on maturity, which is for the ORIGINAL policyholder only; refused.', {});
  const e = itd.endowment;
  if (e.dividendsTaxApplies === null) {
    refuse(
      'Whether local dividends inside the individual policyholder fund bear dividends tax has no research record (endowment.dividendsTaxApplies), so the endowment leg is refused rather than guessed. Add the record with its source to compare an endowment.',
      { missing: 'endowment.dividendsTaxApplies' },
    );
  }
  if (plan.termYears < e.restrictionPeriodYears) {
    refuse(
      `The endowment's ${e.restrictionPeriodYears}-year restriction period makes a surrender at ${plan.termYears} years a different, penalised contract (at most one loan and one surrender, capped at the restricted amount). Compare at ${e.restrictionPeriodYears} years or more.`,
      { termYears: plan.termYears, restrictionPeriodYears: e.restrictionPeriodYears },
    );
  }
  const escalationRestarts = plan.shape.escalation > e.excessPremiumTrigger + NEAR_ZERO;
  if (escalationRestarts && input.allowRestartedRestriction !== true) {
    refuse(
      `A contribution escalation of ${plan.shape.escalation} exceeds the ${e.excessPremiumTrigger} excess-premium trigger, so each step would start a new ${e.restrictionPeriodYears}-year restriction period on the excess. Lower the escalation, or pass allowRestartedRestriction: true to model it with that restriction stated.`,
      { escalation: plan.shape.escalation, trigger: e.excessPremiumTrigger },
    );
  }
  const dwt = e.dividendsTaxApplies === 1 ? itd.dividends.withholdingRate : 0;
  const fundRate = e.policyholderFundIncomeTaxRate;
  const effectiveCgtRate = e.cgtInclusionRate * fundRate;
  const dividendSplit = dividendSplitFor(input.market, itd);
  const foreignFraction = itd.dividends.foreignIncludedFraction;

  const hooks = {
    atSource(ctx, b) {
      return roundCents(b.local * dwt);
    },
    yearEnd(ctx, accrued) {
      // Interest and REIT at the fund's rate, foreign dividends at the fund's
      // rate on the included fraction (by analogy with s10B(3); unverified for a
      // policyholder fund and said so), capital growth ANNUALLY at inclusion x rate.
      // Income buckets clamped at zero: a losing year's negative "interest" is
      // an artefact of the mix split, and the fund is not credited rate x that
      // artefact. A policyholder fund's own assessed-loss carry is NOT
      // modelled (said in the notes); only the capital loss is carried.
      const income = Math.max(0, accrued.interest + accrued.reit);
      const foreignIncluded = Math.max(0, roundCents(accrued.foreign * foreignFraction));
      let gain = accrued.capital - ctx.state.capitalLossCarriedCents;
      if (gain < 0) { ctx.state.capitalLossCarriedCents = -gain; gain = 0; } else ctx.state.capitalLossCarriedCents = 0;
      ctx.state.unrealisedGainCents = 0;
      return {
        items: [
          { kind: 'fundIncome', cents: roundCents(income * fundRate) },
          { kind: 'foreignDividends', cents: roundCents(foreignIncluded * fundRate) },
          { kind: 'fundCgt', cents: roundCents(gain * effectiveCgtRate) },
        ],
        credited: {},
      };
    },
  };
  const loop = runLoop({ plan, market, mix: market.returnMix, dividendSplit, hooks, ageNow: null, settlement, refundLagMonths: itd.settlement.refundLagMonths });
  const t = loop.totals.taxes;
  const notes = [
    `Taxed inside the individual policyholder fund: interest and REIT income at ${fundRate}, capital gains annually at ${e.cgtInclusionRate} x ${fundRate} = ${effectiveCgtRate} (computed, never a stored figure), no exemption and no exclusion. Maturity proceeds are a capital receipt excluded from CGT for the original policyholder (cgt.longTermPolicyPaymentsExcluded).`,
    'The fund realises gains as it trades; annual realisation is used as the fund\'s convention.',
    'A year of negative growth is taxed at nothing inside the fund (no negative income tax, no refund); a capital loss is carried against later gains, and the policyholder fund\'s own assessed-loss rules for income are not modelled.',
    `Foreign dividends are taxed at the fund's rate on the s10B(3) included fraction by analogy; that treatment inside a policyholder fund was not verified.`,
    `Fee: ${market.annualFee} a year${market.feeOverridden ? ' (overridden by the caller)' : ' (the endowment default, endowment.feePerYear; the fee gap can exceed the tax gap)'}.`,
    escalationRestarts ? `Escalation above ${e.excessPremiumTrigger} restarts the restriction period on each excess premium; modelled at the caller's request with that restriction stated.` : null,
    ...loop.notes,
  ].filter(Boolean);

  return {
    wrapper: WRAPPER.ENDOWMENT,
    headline: 'afterTaxValueTodaysMoneyCents',
    closingCents: loop.closingCents,
    closingTodaysMoneyCents: loop.closingTodaysMoneyCents,
    afterTaxValueCents: loop.closingCents,
    afterTaxValueTodaysMoneyCents: loop.closingTodaysMoneyCents,
    taxes: {
      incomeCents: t.fundIncome ?? 0,
      dividendsCents: (t.withheldAtSource ?? 0) + (t.foreignDividends ?? 0),
      cgtCents: t.fundCgt ?? 0,
      totalCents: (t.fundIncome ?? 0) + (t.withheldAtSource ?? 0) + (t.foreignDividends ?? 0) + (t.fundCgt ?? 0),
      totalTodaysMoneyCents: sumTodaysMoney(loop.rows, 'taxSettledCents', market.inflation) + sumTodaysMoney(loop.rows, 'withheldCents', market.inflation),
    },
    restriction: { periodYears: e.restrictionPeriodYears, horizonClearsRestriction: true, escalationRestartsRestriction: escalationRestarts },
    contributions: contributionsSummary(loop, plan),
    feeDragCents: loop.totals.feeDragCents,
    growth: { interestCents: loop.totals.growthInterestCents, dividendCents: loop.totals.growthDividendCents, capitalCents: loop.totals.growthCapitalCents },
    rows: loop.rows,
    reconciliation: loop.reconciliation,
    basis: sharedBasis(plan, market, itd, { settlement, policyholderFundRate: fundRate, cgtInclusionRate: e.cgtInclusionRate, effectiveCgtRate, dividendsTaxApplies: e.dividendsTaxApplies, dividendSplit, feeDefault: e.feePerYear }),
    notes,
  };
}

// ---------------------------------------------------------------------------
// cashDeposit
// ---------------------------------------------------------------------------

/** A bank deposit: 100% interest, no asset-based fee, taxed at the marginal rate above the credited exemption. */
export function cashDeposit(input = {}) {
  const { taxData, investTaxData, settlement } = input;
  const itd = requireInvestTaxData(investTaxData);
  const plan = parsePlan(input.plan, { allowLumps: false, allowWithdrawals: false, wrapper: WRAPPER.CASH });
  if (input.market !== undefined) refuse('cashDeposit takes depositRate and inflation, not a market block: cash has no fee and no return mix.', {});
  if (input.cgtRealisation !== undefined) refuse('A deposit has no capital gains; cgtRealisation is refused rather than accepted and ignored.', {});
  requireTagged(input.depositRate, 'depositRate');
  if (input.inflation === undefined) refuse("depositRate needs inflation beside it: today's money is the headline.", {});
  requireRate(input.inflation, 'inflation');
  requireEnum(settlement, SETTLEMENT, 'settlement');
  const taxpayer = parseTaxpayer(input.taxpayer);
  if (taxpayer.basis === TAX_BASIS.TABLES) requireTaxData(taxData);
  const allowances = parseAllowances(input.allowances, { needCgt: false, wrapper: WRAPPER.CASH });
  const indexed = itd.indexing.bracketsIndexedToCpi === 1;
  const depositAnnualEffective = toEffectiveAnnual(input.depositRate);
  const monthlyRate = perPeriod(input.depositRate, MONTHS);
  const market = {
    grossReturn: input.depositRate,
    grossAnnualEffective: depositAnnualEffective,
    netAnnualEffective: depositAnnualEffective,
    netMonthlyRate: monthlyRate,
    grossMonthlyRate: monthlyRate,
    realAnnualEffective: realFromNominal(depositAnnualEffective, input.inflation),
    annualFee: 0,
    feeOverridden: false,
    inflation: input.inflation,
    returnMix: { interest: 1, dividend: 0, capitalGrowth: 0 },
  };
  const hooks = {
    yearEnd(ctx, accrued) {
      const ex = exemptionRandsAt(itd, ctx.ageAtYear);
      // Clamped at zero so a negative deposit rate cannot credit a negative exemption.
      const exemptionCents = Math.max(0, Math.min(accrued.interest, roundCents(statutoryCentsAt(ex.rands, ctx.inflation, ctx.monthsFromNow, indexed) * allowances.interestExemptionShare)));
      const stack = taxOnStack({ taxpayer, itemsCents: [accrued.interest - exemptionCents], monthsFromNow: ctx.monthsFromNow, ageAtYear: ctx.ageAtYear, inflation: ctx.inflation, indexed, taxData });
      return { items: [{ kind: 'interest', cents: stack.taxCents[0] }], credited: { exemptionCents } };
    },
  };
  const loop = runLoop({ plan, market, mix: market.returnMix, dividendSplit: { foreign: 0, reit: 0, local: 1 }, hooks, ageNow: taxpayer.age ?? null, settlement, refundLagMonths: itd.settlement.refundLagMonths });
  return {
    wrapper: WRAPPER.CASH,
    headline: 'afterTaxValueTodaysMoneyCents',
    closingCents: loop.closingCents,
    closingTodaysMoneyCents: loop.closingTodaysMoneyCents,
    afterTaxValueCents: loop.closingCents,
    afterTaxValueTodaysMoneyCents: loop.closingTodaysMoneyCents,
    taxes: { interestCents: loop.totals.taxes.interest ?? 0, totalSettledCents: loop.totals.taxes.interest ?? 0, totalTodaysMoneyCents: sumTodaysMoney(loop.rows, 'taxSettledCents', input.inflation) },
    contributions: contributionsSummary(loop, plan),
    growth: { interestCents: loop.totals.growthInterestCents, dividendCents: 0, capitalCents: 0 },
    rows: loop.rows,
    reconciliation: loop.reconciliation,
    basis: {
      ...sharedBasis(plan, market, itd, { settlement, taxBasis: taxpayer.basis, flatRate: taxpayer.basis === TAX_BASIS.FLAT ? taxpayer.rate : null, allowances }),
      depositRateQuotedBasis: input.depositRate.basis,
      depositAnnualEffective,
      monthlyRate,
      feeLevyBasis: 'none',
    },
    notes: [
      'A deposit rate is quoted net of any fee; the bank\'s nominal-monthly quote divides by twelve at its own frequency (rates.perPeriod), an effective quote does not.',
      `Interest is taxed at the marginal rate above the credited share (${allowances.interestExemptionShare}) of the age-stepped exemption; the exemption is shared with every other SA-source interest you earn.`,
      ...loop.notes,
    ],
  };
}

// ---------------------------------------------------------------------------
// bondPrepayment
// ---------------------------------------------------------------------------

/**
 * Paying down a bond: a guaranteed return at the bond's own effective rate,
 * tax-free on a primary residence (the interest saved is neither income nor
 * deductible) and rate x (1 - marginal) on a let property (a deduction is
 * forgone; taxed here as extra income through taxDelta, never as a flat rate).
 */
export function bondPrepayment(input = {}) {
  const { taxData, investTaxData, settlement, propertyUse } = input;
  const itd = requireInvestTaxData(investTaxData);
  const plan = parsePlan(input.plan, { allowLumps: true, allowWithdrawals: false, wrapper: WRAPPER.BOND_PREPAYMENT });
  requireTagged(input.bondRate, 'bondRate');
  if (input.inflation === undefined) refuse("bondRate needs inflation beside it: today's money is the headline.", {});
  requireRate(input.inflation, 'inflation');
  requireEnum(settlement, SETTLEMENT, 'settlement');
  requireEnum(propertyUse, PROPERTY_USE, 'propertyUse');
  // The NCA ceiling on a mortgage rate: repo + nca.mortgageMaxSpreadOverRepo,
  // nominal annual compounded monthly. No lender may charge above it, so a
  // prepayment "return" above it describes a loan that cannot exist; compared
  // on the effective-annual basis so the quote's own basis does not matter.
  if (!isObject(itd.rates) || !isObject(itd.nca)) refuse('The investTaxData bundle carries no rates.repo / nca.mortgageMaxSpreadOverRepo, so the NCA ceiling on the bond rate cannot be checked; rebuild it with investTaxDataFromAssumptions.', {});
  const ncaCeilingNominalMonthly = itd.rates.repo + itd.nca.mortgageMaxSpreadOverRepo;
  const ncaCeilingAnnualEffective = effectiveFromNominal(ncaCeilingNominalMonthly, MONTHS);
  const bondAnnualEffective = toEffectiveAnnual(input.bondRate);
  if (bondAnnualEffective > ncaCeilingAnnualEffective + NEAR_ZERO) {
    refuse(
      `A bond rate of ${(bondAnnualEffective * 100).toFixed(3)}% effective is above the NCA ceiling for a mortgage of repo ` +
        `${(itd.rates.repo * 100).toFixed(2)}% + ${(itd.nca.mortgageMaxSpreadOverRepo * 100).toFixed(2)} points = ${(ncaCeilingNominalMonthly * 100).toFixed(2)}% nominal monthly ` +
        `(${(ncaCeilingAnnualEffective * 100).toFixed(3)}% effective). No lender may charge it, so a prepayment cannot earn it.`,
      { bondAnnualEffective, ncaCeilingNominalMonthly, ncaCeilingAnnualEffective },
    );
  }
  const outstanding = requireCents(input.outstandingBalanceCents, 'outstandingBalanceCents', { min: 1 });
  const remainingTermMonths = requireInt(input.remainingTermMonths, 'remainingTermMonths', { min: 1, max: 1200 });
  if (remainingTermMonths < plan.n) {
    refuse(`The bond has ${remainingTermMonths} months to run but the plan is ${plan.n} months: after the bond ends there is nothing to prepay.`, { remainingTermMonths, planMonths: plan.n });
  }
  const taxpayer = propertyUse === PROPERTY_USE.LET_PROPERTY ? parseTaxpayer(input.taxpayer) : parseTaxpayer(input.taxpayer, { required: false });
  if (taxpayer && taxpayer.basis === TAX_BASIS.TABLES) requireTaxData(taxData);
  const indexed = itd.indexing.bracketsIndexedToCpi === 1;
  const accessFacility = input.accessFacility === true;

  let totalContributions = plan.openingCents;
  for (let m = 1; m <= plan.n; m++) totalContributions += plan.contributionAt(m) + (plan.lumps.get(m) ?? 0);
  if (totalContributions > outstanding) {
    refuse(
      `The prepayments total ${fromCents(totalContributions).toFixed(2)} against an outstanding bond balance of ${fromCents(outstanding).toFixed(2)}: the bond would be settled before the horizon and the excess earns the bond rate on nothing. Lower the contributions or shorten the term.`,
      { totalContributionsCents: totalContributions, outstandingBalanceCents: outstanding },
    );
  }

  const monthlyRate = perPeriod(input.bondRate, MONTHS);
  const market = {
    grossReturn: input.bondRate,
    grossAnnualEffective: bondAnnualEffective,
    netAnnualEffective: bondAnnualEffective,
    netMonthlyRate: monthlyRate,
    grossMonthlyRate: monthlyRate,
    realAnnualEffective: realFromNominal(bondAnnualEffective, input.inflation),
    annualFee: 0,
    feeOverridden: false,
    inflation: input.inflation,
    returnMix: { interest: 1, dividend: 0, capitalGrowth: 0 },
  };
  const hooks = {
    yearEnd(ctx, accrued) {
      if (propertyUse === PROPERTY_USE.PRIMARY_RESIDENCE) return { items: [], credited: {} };
      // The interest saved on a let property is a deduction forgone: taxable
      // income rises by that amount, and the cost is the two-computation difference.
      const stack = taxOnStack({ taxpayer, itemsCents: [accrued.interest], monthsFromNow: ctx.monthsFromNow, ageAtYear: ctx.ageAtYear, inflation: ctx.inflation, indexed, taxData });
      return { items: [{ kind: 'deductionForgone', cents: stack.taxCents[0] }], credited: {} };
    },
  };
  const loop = runLoop({ plan, market, mix: market.returnMix, dividendSplit: { foreign: 0, reit: 0, local: 1 }, hooks, ageNow: taxpayer?.age ?? null, settlement, refundLagMonths: itd.settlement.refundLagMonths });
  // The bond's own balance path under a level instalment over its remaining
  // term (the amortisation identity, cents rounded each month). The prepayment
  // pot must stay below it at every year end, or the bond is settled before the
  // horizon and the excess earns the bond rate on nothing.
  const instalmentCents = Math.ceil(fromCents(outstanding) / annuityPvFactor(monthlyRate, remainingTermMonths, ARREAR) * 100);
  let bondBalance = outstanding;
  const balancePath = [];
  for (let m = 1; m <= plan.n; m++) {
    bondBalance = Math.max(0, bondBalance + roundCents(bondBalance * monthlyRate) - instalmentCents);
    balancePath.push(bondBalance);
  }
  for (const row of loop.rows) {
    const balanceAt = balancePath[row.toMonth - 1];
    if (row.closingCents > balanceAt) {
      refuse(
        `By month ${row.toMonth} the prepayments plus the interest they save (${fromCents(row.closingCents).toFixed(2)}) exceed what the bond would still owe (${fromCents(balanceAt).toFixed(2)} on a level instalment over ${remainingTermMonths} months): the bond would be settled before the horizon and the excess earns the bond rate on nothing. Shorten the plan or lower the contributions.`,
        { month: row.toMonth, potCents: row.closingCents, bondBalanceCents: balanceAt },
      );
    }
  }
  return {
    wrapper: WRAPPER.BOND_PREPAYMENT,
    headline: 'afterTaxValueTodaysMoneyCents',
    closingCents: loop.closingCents,
    closingTodaysMoneyCents: loop.closingTodaysMoneyCents,
    afterTaxValueCents: loop.closingCents,
    afterTaxValueTodaysMoneyCents: loop.closingTodaysMoneyCents,
    interestSavedCents: loop.totals.growthInterestCents,
    taxes: { deductionForgoneCents: loop.totals.taxes.deductionForgone ?? 0, totalSettledCents: loop.totals.taxes.deductionForgone ?? 0, totalTodaysMoneyCents: sumTodaysMoney(loop.rows, 'taxSettledCents', input.inflation) },
    contributions: contributionsSummary(loop, plan),
    rows: loop.rows,
    reconciliation: loop.reconciliation,
    liquidity: { accessFacility, note: accessFacility ? 'An access facility lets the prepaid amount be redrawn; the return is guaranteed but the money is only as liquid as the facility.' : 'Without an access facility the prepaid money is illiquid until the property is sold or refinanced; the return is guaranteed, the access is not.' },
    basis: {
      ...sharedBasis(plan, market, itd, { settlement, propertyUse, taxBasis: taxpayer ? taxpayer.basis : null, flatRate: taxpayer?.basis === TAX_BASIS.FLAT ? taxpayer.rate : null }),
      bondRateQuotedBasis: input.bondRate.basis,
      bondAnnualEffective,
      monthlyRate,
      feeLevyBasis: 'none',
      ncaCeiling: { repo: itd.rates.repo, spreadOverRepo: itd.nca.mortgageMaxSpreadOverRepo, nominalMonthly: ncaCeilingNominalMonthly, annualEffective: ncaCeilingAnnualEffective },
      outstandingBalanceCents: outstanding,
      remainingTermMonths,
      levelInstalmentCents: instalmentCents,
      bondBalanceAtHorizonCents: balancePath[plan.n - 1],
    },
    notes: [
      propertyUse === PROPERTY_USE.PRIMARY_RESIDENCE
        ? 'On a primary residence the interest saved is neither income nor deductible, so the whole bond rate is an after-tax return - guaranteed as long as the rate holds; on a prime-linked bond it floats.'
        : 'On a let property the bond interest IS deductible, so prepaying gives up a deduction: the interest saved is taxed as extra income through the two-computation difference, which is rate x (1 - marginal) only when it sits inside one bracket.',
      'The bond is assumed not to be settled before the horizon (checked: contributions never exceed the balance, and at every year end the pot stays below the balance a level instalment over the remaining term would leave).',
      ...loop.notes,
    ],
  };
}

// ---------------------------------------------------------------------------
// retirementExit
// ---------------------------------------------------------------------------

/**
 * What the RA is worth AT retirement, as a BRACKET. The savings component is
 * cash through the retirement lump-sum table (lifetime aggregate, priors
 * supplied); the retirement component must be annuitised unless it is at or
 * below the de minimis threshold. Lower bound: after-tax cash only. Upper
 * bound: cash plus the PV of the after-tax compulsory income - "if the income
 * were worth its PV to you". The RA can never be a lump sum, and no single
 * "value" is reported.
 */
export function retirementExit(input = {}) {
  const { taxData, investTaxData, postRetirement, priors = {}, cashElection } = input;
  const itd = requireInvestTaxData(investTaxData);
  requireTaxData(taxData);
  const fundCents = requireCents(input.fundCents, 'fundCents');
  const savingsCents = requireCents(input.savingsComponentCents, 'savingsComponentCents');
  const retirementCents = requireCents(input.retirementComponentCents, 'retirementComponentCents');
  if (savingsCents + retirementCents !== fundCents) {
    refuse(`The savings component (${fromCents(savingsCents).toFixed(2)}) and the retirement component (${fromCents(retirementCents).toFixed(2)}) do not add up to the fund (${fromCents(fundCents).toFixed(2)}) to the cent.`, { savingsCents, retirementCents, fundCents });
  }
  for (const key of ['vestedCents', 'vestedComponentCents', 'vestedProvidentRights']) {
    if (input[key] !== undefined) refuse('A fund with a pre-1-September-2024 vested component is refused: the one-third rule and the two-pot rule give different answers inside one fund, and deMinimisAnnuitisationCheck refuses components for the same reason. Ask the fund for a per-component split.', { key });
  }
  const nonDeducted = requireCents(input.nonDeductedContributionsCents ?? 0, 'nonDeductedContributionsCents');
  const yearsToRetirement = requireFinite(input.yearsToRetirement ?? 0, 'yearsToRetirement');
  if (yearsToRetirement < 0) refuse('yearsToRetirement cannot be negative.', { yearsToRetirement });
  // Optional, so a direct call cannot value locked money either: the member's
  // age at the exit must be at or past the fund's minimum retirement age.
  if (input.ageAtExit !== undefined) {
    const ageAtExit = requireInt(input.ageAtExit, 'ageAtExit', { min: 0, max: 120 });
    if (ageAtExit < itd.retirement.raMinimumRetirementAge) {
      refuse(`The exit is at age ${ageAtExit}, before the fund's minimum retirement age of ${itd.retirement.raMinimumRetirementAge}: RA money is inaccessible then, and valuing inaccessible money as if it were accessible is the dishonest comparison.`, { ageAtExit, minimumAge: itd.retirement.raMinimumRetirementAge });
    }
  }
  requireRate(input.inflation, 'inflation');
  const inflation = input.inflation;
  const indexed = itd.indexing.bracketsIndexedToCpi === 1;
  const monthsToRetirement = Math.round(yearsToRetirement * MONTHS);
  const cpi = cpiAt(inflation, monthsToRetirement);

  if (!isObject(postRetirement)) refuse("postRetirement must be supplied: { basis: 'tables', otherIncome, age, horizonYears, realRate } or { basis: 'flat', rate }.", {});
  requireEnum(postRetirement.basis, TAX_BASIS, 'postRetirement.basis');
  let flatRate = null;
  if (postRetirement.basis === TAX_BASIS.FLAT) {
    requireFinite(postRetirement.rate, 'postRetirement.rate');
    if (postRetirement.rate < 0 || postRetirement.rate >= 1) refuse(`postRetirement.rate must be from 0 up to (not including) 100%; got ${postRetirement.rate}.`, {});
    flatRate = postRetirement.rate;
  } else {
    requireFinite(postRetirement.otherIncome, 'postRetirement.otherIncome');
    if (postRetirement.otherIncome < 0) refuse('postRetirement.otherIncome cannot be negative.', {});
    requireInt(postRetirement.age, 'postRetirement.age', { min: 0, max: 120 });
    requireInt(postRetirement.horizonYears, 'postRetirement.horizonYears', { min: 1, max: 80 });
    requireRate(postRetirement.realRate, 'postRetirement.realRate');
  }
  const horizonYears = postRetirement.horizonYears ?? null;
  const realRate = postRetirement.realRate ?? null;
  if (horizonYears !== null) requireInt(horizonYears, 'postRetirement.horizonYears', { min: 1, max: 80 });
  if (realRate !== null) requireRate(realRate, 'postRetirement.realRate');

  // De minimis: compare the retirement component with the threshold in the tables' money.
  const dm = taxData.deMinimis;
  const thresholdRands = isObject(dm?.annuitisationThreshold) ? dm.annuitisationThreshold.value : dm?.annuitisationThreshold;
  if (typeof thresholdRands !== 'number') refuse('taxData.deMinimis.annuitisationThreshold is missing; the de minimis rule cannot be applied.', {});
  const thresholdCents = statutoryCentsAt(thresholdRands, inflation, monthsToRetirement, indexed);
  const deMinimisApplies = retirementCents <= thresholdCents;
  const availableCents = savingsCents + (deMinimisApplies ? retirementCents : 0);

  let takenCents;
  if (cashElection === 'max') takenCents = availableCents;
  else if (isObject(cashElection) && Number.isSafeInteger(cashElection.cashCents)) {
    takenCents = requireCents(cashElection.cashCents, 'cashElection.cashCents');
    if (takenCents > availableCents) refuse(`The cash election of ${fromCents(takenCents).toFixed(2)} exceeds the ${fromCents(availableCents).toFixed(2)} that may be taken in cash (the savings component${deMinimisApplies ? ' plus the retirement component, which is at or below the de minimis threshold' : '; the retirement component must be annuitised'}).`, { takenCents, availableCents });
  } else refuse("cashElection must be 'max' or { cashCents }.", { cashElection });

  // s10C: contributions never deducted come out tax-free, lump sum first.
  const s10cOn = itd.s10c.exemptNonDeductedContributions === 1;
  const s10cLump = s10cOn ? Math.min(nonDeducted, takenCents) : 0;
  let s10cLeft = s10cOn ? nonDeducted - s10cLump : 0;
  const taxableLumpCents = takenCents - s10cLump;

  // The lump-sum table in the tables' money.
  const toTables = (cents) => (indexed ? fromCents(cents) / cpi : fromCents(cents));
  const fromTables = (rands) => (indexed ? roundCents(toCents(rands) * cpi) : toCents(rands));
  const lumpSumTax = retirementLumpSumTax({
    lumpSum: toTables(taxableLumpCents),
    priorRetirementLumpSums: priors.priorRetirementLumpSums ?? 0,
    priorWithdrawalLumpSums: priors.priorWithdrawalLumpSums ?? 0,
    priorSeveranceBenefits: priors.priorSeveranceBenefits ?? 0,
    taxData,
  });
  const lumpTaxCents = fromTables(lumpSumTax.taxPayable);
  const cashNetCents = takenCents - lumpTaxCents;

  // The annuitised capital.
  const capitalCents = fundCents - takenCents;
  let annuity;
  if (postRetirement.basis === TAX_BASIS.FLAT) {
    // The identity: PV of level after-tax income at the rate the capital was
    // annuitised at = capital x (1 - rate), whatever the horizon.
    const s10cOnAnnuity = Math.min(s10cLeft, capitalCents);
    s10cLeft -= s10cOnAnnuity;
    const afterTax = capitalCents - roundCents((capitalCents - s10cOnAnnuity) * flatRate);
    annuity = {
      capitalCents,
      basis: TAX_BASIS.FLAT,
      grossIncomePerYearCents: null,
      taxPerYearCents: null,
      afterTaxIncomePerYearCents: null,
      effectiveTaxRate: capitalCents > 0 ? (capitalCents - afterTax) / capitalCents : 0,
      afterTaxValueCents: afterTax,
      annuityFactor: null,
      s10cSetOffCents: s10cOnAnnuity,
    };
  } else {
    const factor = annuityPvFactor(realRate, horizonYears, ADVANCE);
    const grossPerYear = roundCents(capitalCents / factor);
    // Year by year, age advancing, the annuity taxed as ordinary income on top
    // of the other retirement income; s10C shelters the non-deducted amount
    // until it is used up. PV at the post-retirement real rate, in advance.
    let pv = 0;
    let taxTotal = 0;
    const firstYear = { tax: 0, afterTax: 0 };
    for (let k = 0; k < horizonYears; k++) {
      const shelter = Math.min(s10cLeft, grossPerYear);
      s10cLeft -= shelter;
      // grossPerYear is a LEVEL REAL income in the money of the retirement
      // date; year k's nominal payment is that times k years of CPI. The stack
      // taxes nominal cents for that year, and the tax comes back to the
      // retirement date's money so the PV is in one currency.
      const yearCpi = cpiAt(inflation, k * MONTHS);
      const stack = taxOnStack({
        taxpayer: { basis: TAX_BASIS.TABLES, taxableIncome: postRetirement.otherIncome, age: postRetirement.age + k },
        itemsCents: [roundCents((grossPerYear - shelter) * yearCpi)],
        monthsFromNow: monthsToRetirement + k * MONTHS,
        ageAtYear: postRetirement.age + k,
        inflation,
        indexed,
        taxData,
      });
      const taxAtRetirementMoney = roundCents(stack.totalCents / yearCpi);
      const afterTax = grossPerYear - taxAtRetirementMoney;
      if (k === 0) { firstYear.tax = taxAtRetirementMoney; firstYear.afterTax = afterTax; }
      taxTotal += taxAtRetirementMoney;
      pv += afterTax / Math.pow(1 + realRate, k);
    }
    const afterTaxValueCents = roundCents(pv);
    annuity = {
      capitalCents,
      basis: TAX_BASIS.TABLES,
      grossIncomePerYearCents: grossPerYear,
      taxPerYearCents: firstYear.tax,
      afterTaxIncomePerYearCents: firstYear.afterTax,
      effectiveTaxRate: grossPerYear > 0 ? taxTotal / (grossPerYear * horizonYears) : 0,
      afterTaxValueCents,
      annuityFactor: factor,
      s10cSetOffCents: s10cOn ? Math.min(nonDeducted - s10cLump, capitalCents) - s10cLeft : 0,
    };
  }

  const wealthEquivalentCents = cashNetCents + annuity.afterTaxValueCents;
  const deflate = (c) => deflateCents(c, inflation, monthsToRetirement);
  let incomeEquivalent = null;
  if (horizonYears !== null && realRate !== null) {
    const monthlyReal = perPeriod(annualEffective(realRate), MONTHS);
    const f = annuityPvFactor(monthlyReal, horizonYears * MONTHS, ADVANCE);
    incomeEquivalent = {
      perMonthTodaysMoneyCents: roundCents(deflate(wealthEquivalentCents) / f),
      horizonYears,
      realRate,
      limitation: 'drawdown-phase tax on non-RA pots is not modelled here; the figure is the level real monthly income the UPPER bracket supports and flatters the RA against a liquid pot only if the income is worth its PV to you',
    };
  }

  return {
    headline: 'bracket',
    bracket: {
      lowerAfterTaxCashOnlyCents: cashNetCents,
      lowerAfterTaxCashOnlyTodaysMoneyCents: deflate(cashNetCents),
      upperWealthEquivalentCents: wealthEquivalentCents,
      upperWealthEquivalentTodaysMoneyCents: deflate(wealthEquivalentCents),
      upperLabel: 'if the compulsory income were worth its PV to you',
      lowerLabel: 'after-tax cash only; the annuitised capital counted at nothing',
    },
    components: { savingsCents, retirementCents, fundCents, deMinimisAppliesToRetirementComponent: deMinimisApplies, deMinimisThresholdCents: thresholdCents },
    cash: {
      availableCents,
      takenCents,
      lumpSumTax,
      lumpSumTaxCents: lumpTaxCents,
      s10cSetOffCents: s10cLump,
      netCents: cashNetCents,
    },
    annuity,
    wealthEquivalentCents,
    wealthEquivalentTodaysMoneyCents: deflate(wealthEquivalentCents),
    afterTaxCashOnlyCents: cashNetCents,
    afterTaxCashOnlyTodaysMoneyCents: deflate(cashNetCents),
    incomeEquivalent,
    basis: {
      postRetirementBasis: postRetirement.basis,
      flatRate,
      effectiveTaxRateOnAnnuity: annuity.effectiveTaxRate,
      lumpSumEffectiveRate: lumpSumTax.effectiveRate,
      yearsToRetirement,
      inflation,
      bracketsIndexedToCpi: itd.indexing.bracketsIndexedToCpi,
      s10cExemptNonDeducted: itd.s10c.exemptNonDeductedContributions,
      annuityIncomeTaxedAsIncome: itd.retirement.annuityIncomeTaxedAsIncome,
      taxYear: itd.taxYear,
    },
    notes: [
      'The RA can never be a lump sum: the savings component is cash through the RETIREMENT lump-sum table (a lifetime aggregate; earlier lump sums reduce the tax-free band), the retirement component must buy an annuity taxed as ordinary income (retirement.annuityIncomeTaxedAsIncome) unless it is at or below the de minimis threshold.',
      'Two figures bracket the honest answer. LOWER: after-tax cash only. UPPER: cash plus the PV of the after-tax income at the post-retirement real rate over the horizon - no mortality, no annuity-pricing loading, no liquidity cost - so it is an upper bound on what the annuitised capital is worth, not an equivalent.',
      s10cOn ? 'Contributions never deducted under s11F are set off tax-free, lump sum first and then the annuity (s10C).' : 's10C set-off is switched off: every rand out is taxed as though it had all been deducted.',
      'Living vs guaranteed annuity is a separate choice the payout calculators own; the capital is valued as a certain income here.',
      'Retirement fund benefits fall outside the estate (and enjoy s37B protection) where a discretionary portfolio does not; estate duty and executor\'s fees are stated, not modelled.',
    ],
  };
}

// ---------------------------------------------------------------------------
// compareWrappers
// ---------------------------------------------------------------------------

function legOverride(overrides, wrapper, market, itd) {
  const o = isObject(overrides) ? overrides[wrapper] : undefined;
  const m = { ...market };
  if (isObject(o)) {
    if (o.grossReturn !== undefined) { requireTagged(o.grossReturn, `overrides.${wrapper}.grossReturn`); m.grossReturn = o.grossReturn; }
    if (o.annualFee !== undefined) m.annualFee = o.annualFee;
  }
  if (wrapper === WRAPPER.ENDOWMENT && (!isObject(o) || o.annualFee === undefined)) m.annualFee = itd.endowment.feePerYear;
  return { market: m, grossOverridden: isObject(o) && o.grossReturn !== undefined, feeOverridden: isObject(o) && o.annualFee !== undefined };
}

function refusalReason(err) {
  if (err && typeof err.reason === 'string') return err.reason;
  if (err && (err.name === 'NoSolutionError' || err.name === 'ContributionInputError' || err.name === 'LoanRefusal' || err.name === 'AssumptionError' || err instanceof RangeError)) return err.message;
  throw err;
}

/**
 * The flagship comparison: the same lump and monthly amount through every
 * wrapper at one shared gross return, each leg's own refusal caught and
 * recorded so the rest still answer. The RA leg is a bracket; rankings are
 * given on both bounds and never on a single RA "value".
 */
export function compareWrappers(input = {}) {
  const { taxData, investTaxData, cgtRealisation, settlement, overrides } = input;
  const itd = requireInvestTaxData(investTaxData);
  requireTaxData(taxData);
  const plan = parsePlan(input.plan, { allowLumps: true, allowWithdrawals: false, wrapper: 'compareWrappers' });
  const market = parseMarket(input.market, { wrapper: 'compareWrappers' });
  const taxpayer = parseTaxpayer(input.taxpayer);
  if (taxpayer.basis !== TAX_BASIS.TABLES && input.allowFlatTaxpayer !== true) {
    refuse("compareWrappers needs taxpayer.basis 'tables': the RA relief and the age-stepped exemption need the income table.", {});
  }
  const allowances = parseAllowances(input.allowances, { wrapper: 'compareWrappers' });
  requireEnum(cgtRealisation, CGT_REALISATION, 'cgtRealisation');
  requireEnum(settlement, SETTLEMENT, 'settlement');
  const ageNow = requireInt(input.ageNow, 'ageNow', { min: 0, max: 120 });
  if (!isObject(input.ra)) refuse('ra: { refund, reliefTiming, excessTreatment, otherRetirementContributionsCents, exit } must be supplied (the forks have no defaults).', {});
  if (!isObject(input.tfsa)) refuse('tfsa: { priorContributions } must be supplied.', {});
  if (!isObject(input.cash)) refuse('cash: { depositRate } must be supplied.', {});
  const ageAtEnd = ageNow + plan.termYears;
  // legsWithOverrides names only legs whose GROSS RETURN the caller overrode.
  // Cash and a bond prepayment earn their own quoted rates by construction
  // and are listed separately as ownRateLegs, so the two stamps cannot
  // contradict each other (an earlier version listed 'cash' as overridden on
  // every run while sameGrossReturn read true).
  const legsWithOverrides = [];
  const ownRateLegs = [];
  const feeOverrides = {};
  const legs = {};
  const refusedLegs = [];

  const run = (wrapper, fn) => {
    try {
      const detail = fn();
      legs[wrapper] = { refused: null, ...detail };
    } catch (err) {
      const reason = refusalReason(err);
      legs[wrapper] = { refused: reason, value: null, detail: null };
      refusedLegs.push({ wrapper, reason });
    }
  };
  const bracketOf = (lower, upper) => ({ afterTaxValueTodaysMoneyCents: { lower, upper }, isBracket: lower !== upper });

  // RA: three refund forks, always; the chosen one is `value`.
  run(WRAPPER.RA, () => {
    if (ageAtEnd < itd.retirement.raMinimumRetirementAge) {
      refuse(`The horizon ends at age ${ageAtEnd}, before the fund's minimum retirement age of ${itd.retirement.raMinimumRetirementAge}: RA money is inaccessible then, and valuing inaccessible money as if it were accessible is the dishonest comparison. The other legs still answer.`, { ageAtEnd, minimumAge: itd.retirement.raMinimumRetirementAge });
    }
    const o = legOverride(overrides, WRAPPER.RA, input.market, itd);
    if (o.grossOverridden) legsWithOverrides.push(WRAPPER.RA);
    if (o.feeOverridden) feeOverrides[WRAPPER.RA] = o.market.annualFee;
    const ra = input.ra;
    if (!isObject(ra.exit)) refuse('ra.exit: { postRetirement, priors, cashElection } is required - an RA has no value without its exit.', {});
    const forks = {};
    for (const fork of enumValues(REFUND)) {
      const detail = retirementAnnuity({
        plan: input.plan, market: o.market, taxpayer: input.taxpayer,
        refund: fork, reliefTiming: ra.reliefTiming, excessTreatment: ra.excessTreatment,
        otherRetirementContributionsCents: ra.otherRetirementContributionsCents ?? 0,
        employerMatchFraction: ra.employerMatchFraction ?? 0,
        sideAccount: { allowances, cgtRealisation },
        settlement, taxData, investTaxData: itd,
      });
      const exit = retirementExit({
        fundCents: detail.fund.closingCents,
        savingsComponentCents: detail.fund.savingsComponentCents,
        retirementComponentCents: detail.fund.retirementComponentCents,
        nonDeductedContributionsCents: detail.relief.nonDeductedContributionsCents,
        priors: ra.exit.priors ?? {},
        cashElection: ra.exit.cashElection ?? 'max',
        postRetirement: ra.exit.postRetirement,
        yearsToRetirement: plan.termYears,
        ageAtExit: ageAtEnd,
        inflation: market.inflation,
        taxData, investTaxData: itd,
      });
      const side = detail.sideAccount ? detail.sideAccount.afterTaxValueTodaysMoneyCents : 0;
      forks[fork] = {
        value: bracketOf(exit.bracket.lowerAfterTaxCashOnlyTodaysMoneyCents + side, exit.bracket.upperWealthEquivalentTodaysMoneyCents + side),
        refundsReturnedTodaysMoneyCents: detail.refunds.returnedToInvestorTodaysMoneyCents,
        sideAccountTodaysMoneyCents: side,
        detail, exit,
      };
    }
    const chosen = forks[requireEnum(ra.refund, REFUND, 'ra.refund')];
    return { value: chosen.value, byRefundFork: forks, detail: chosen.detail, exit: chosen.exit, sharedAssumptions: { sameGrossReturn: !o.grossOverridden, feeOverride: o.feeOverridden ? o.market.annualFee : null } };
  });

  run(WRAPPER.TFSA, () => {
    const o = legOverride(overrides, WRAPPER.TFSA, input.market, itd);
    if (o.grossOverridden) legsWithOverrides.push(WRAPPER.TFSA);
    if (o.feeOverridden) feeOverrides[WRAPPER.TFSA] = o.market.annualFee;
    const excess = input.tfsa.excessTreatment ?? TFSA_EXCESS.REFUSE;
    if (excess === TFSA_EXCESS.PENALTY) refuse("The TFSA penalty path is not a like-for-like leg: the 40% charge is a tax on you for a strategy nobody runs. Use 'refuse' or 'divert_to_discretionary' here; the penalty is a standalone tfsaAccount() question.", {});
    const detail = tfsaAccount({
      plan: input.plan, market: o.market, priorContributions: input.tfsa.priorContributions,
      excessTreatment: excess, sideAccount: { taxpayer: input.taxpayer, allowances, cgtRealisation },
      taxpayer: input.taxpayer, settlement, taxData, investTaxData: itd,
    });
    const v = detail.combinedAfterTaxValueTodaysMoneyCents;
    return { value: bracketOf(v, v), detail, sharedAssumptions: { sameGrossReturn: !o.grossOverridden, feeOverride: o.feeOverridden ? o.market.annualFee : null } };
  });

  run(WRAPPER.DISCRETIONARY, () => {
    const o = legOverride(overrides, WRAPPER.DISCRETIONARY, input.market, itd);
    if (o.grossOverridden) legsWithOverrides.push(WRAPPER.DISCRETIONARY);
    if (o.feeOverridden) feeOverrides[WRAPPER.DISCRETIONARY] = o.market.annualFee;
    const detail = discretionaryAccount({ plan: input.plan, market: o.market, taxpayer: input.taxpayer, allowances, cgtRealisation, settlement, taxData, investTaxData: itd });
    return { value: bracketOf(detail.afterTaxValueTodaysMoneyCents, detail.afterTaxValueTodaysMoneyCents), detail, sharedAssumptions: { sameGrossReturn: !o.grossOverridden, feeOverride: o.feeOverridden ? o.market.annualFee : null } };
  });

  run(WRAPPER.ENDOWMENT, () => {
    if (input.endowment === null) refuse('The endowment leg was switched off by the caller.', {});
    const o = legOverride(overrides, WRAPPER.ENDOWMENT, input.market, itd);
    if (o.grossOverridden) legsWithOverrides.push(WRAPPER.ENDOWMENT);
    feeOverrides[WRAPPER.ENDOWMENT] = o.market.annualFee;
    const detail = endowmentPolicy({ plan: input.plan, market: o.market, settlement, investTaxData: itd, allowRestartedRestriction: input.endowment?.allowRestartedRestriction });
    return { value: bracketOf(detail.afterTaxValueTodaysMoneyCents, detail.afterTaxValueTodaysMoneyCents), detail, sharedAssumptions: { sameGrossReturn: !o.grossOverridden, feeOverride: o.market.annualFee } };
  });

  run(WRAPPER.CASH, () => {
    const detail = cashDeposit({ plan: input.plan, depositRate: input.cash.depositRate, inflation: market.inflation, taxpayer: input.taxpayer, allowances: { interestExemptionShare: allowances.interestExemptionShare }, settlement, taxData, investTaxData: itd });
    ownRateLegs.push(WRAPPER.CASH);
    return { value: bracketOf(detail.afterTaxValueTodaysMoneyCents, detail.afterTaxValueTodaysMoneyCents), detail, sharedAssumptions: { sameGrossReturn: false, feeOverride: 0, note: 'cash earns its own quoted deposit rate, not the shared gross return' } };
  });

  if (isObject(input.bond)) {
    run(WRAPPER.BOND_PREPAYMENT, () => {
      const detail = bondPrepayment({ plan: input.plan, bondRate: input.bond.bondRate, inflation: market.inflation, outstandingBalanceCents: input.bond.outstandingBalanceCents, remainingTermMonths: input.bond.remainingTermMonths, propertyUse: input.bond.propertyUse, accessFacility: input.bond.accessFacility, taxpayer: input.taxpayer, settlement, taxData, investTaxData: itd });
      ownRateLegs.push(WRAPPER.BOND_PREPAYMENT);
      return { value: bracketOf(detail.afterTaxValueTodaysMoneyCents, detail.afterTaxValueTodaysMoneyCents), detail, sharedAssumptions: { sameGrossReturn: false, feeOverride: 0, note: 'a prepayment earns the bond rate, not the shared gross return' } };
    });
  }

  const answered = Object.entries(legs).filter(([, l]) => l.refused === null);
  if (answered.length === 0) refuse(`Every leg refused. First reason: ${refusedLegs[0]?.reason ?? 'unknown'}`, { refusedLegs });

  // Contributions are identical across legs by construction; assert it.
    // The investor's OWN cash is identical across legs by construction; a
  // recycled refund or an employer match is not the investor's cash and is
  // excluded from the identity (the RA reports both figures).
  const ownOf = (l) => l.detail.contributions.ownTodaysMoneyCents ?? l.detail.contributions.totalTodaysMoneyCents;
  const contributed = new Set(answered.map(([, l]) => ownOf(l)));
  const contributedTodaysMoneyCents = answered.length > 0 ? ownOf(answered[0][1]) : 0;

  const rank = (bound) => answered
    .map(([wrapper, l]) => ({ wrapper, afterTaxValueTodaysMoneyCents: l.value.afterTaxValueTodaysMoneyCents[bound] }))
    .sort((a, b) => b.afterTaxValueTodaysMoneyCents - a.afterTaxValueTodaysMoneyCents);

  const sameGross = legsWithOverrides.length === 0;
  const sharedAssumptions = {
    sameGrossReturn: sameGross,
    legsWithOverrides,
    ownRateLegs,
    sameFee: Object.keys(feeOverrides).filter((w) => feeOverrides[w] !== market.annualFee).length === 0,
    feeOverrides,
    returnMix: market.returnMix,
    allowances,
    cgtRealisation,
    settlement,
    bracketsIndexedToCpi: itd.indexing.bracketsIndexedToCpi,
    yearConvention: plan.yearConvention,
  };
  for (const [, l] of answered) l.sharedAssumptions = { ...l.sharedAssumptions, sameGrossReturnAcrossLegs: sameGross, yearConvention: plan.yearConvention };

  return {
    horizon: { years: plan.termYears, ageAtEnd, ageNow },
    legs,
    refusedLegs,
    ranking: { byLowerBound: rank('lower'), byUpperBound: rank('upper'), note: 'The RA is a bracket: byLowerBound counts its annuitised capital at nothing, byUpperBound at the PV of the compulsory income. Every other leg has one value on both lists.' },
    contributedTodaysMoneyCents,
    contributionsIdenticalAcrossLegs: contributed.size === 1,
    sharedAssumptions,
    basis: sharedBasis(plan, market, itd, { settlement, cgtRealisation, taxBasis: taxpayer.basis }),
    notes: [
      sameGross
        ? 'Same gross return in every market wrapper: this isolates what the wrapper does to the money. Reg 28 binds the RA (75% equity, 45% offshore); the asset mix is a separate decision this comparison does not make.'
        : `The gross return was overridden for: ${legsWithOverrides.join(', ')} - the comparison no longer isolates the wrapper.`,
      'Cash and a bond prepayment earn their own quoted rates, not the shared gross return.',
      'The RA leg is a bracket and is never a single value; the refund fork is shown three ways and the chosen fork is the headline.',
      'Estate duty and executor\'s fees (retirement benefits fall outside the estate; a discretionary portfolio does not) are stated, not modelled.',
      'Liquidity is not priced: the RA is locked until the minimum retirement age and then annuitised; the endowment is restricted for its period; a TFSA withdrawal does not restore room; a prepaid bond is only as liquid as its access facility.',
      'This section compares wrappers on one shared gross return; it cannot rank assets or fund managers.',
      'Arithmetic on your assumptions and this year\'s law, not advice.',
    ],
  };
}

// ---------------------------------------------------------------------------
// afterTaxReturn
// ---------------------------------------------------------------------------

const UNIT_LUMP_CENTS = 100000000; // R1 000 000

/**
 * What a gross return becomes after fees and tax in one wrapper, solved as the
 * CAGR on a R1 000 000 lump with no contributions over `termYears`. For the RA
 * the answer is a bracket, like the exit it depends on.
 */
export function afterTaxReturn(input = {}) {
  const { wrapper, taxData, investTaxData } = input;
  requireEnum(wrapper, WRAPPER, 'wrapper');
  const itd = requireInvestTaxData(investTaxData);
  const termYears = requireInt(input.termYears, 'termYears', { min: 1, max: 100 });
  requireRate(input.inflation, 'inflation');
  // The TFSA's return is only defined inside its limits, so its unit lump is
  // the annual limit (or the R1m unit if that is smaller): the answer is the
  // net-of-fee return by construction and is returned, not refused. Every
  // other wrapper solves on the R1m unit; the lump used is stated in `method`.
  const lumpCents = wrapper === WRAPPER.TFSA ? Math.min(UNIT_LUMP_CENTS, toCents(itd.tfsa.annualLimit)) : UNIT_LUMP_CENTS;
  if (lumpCents <= 0) refuse('The TFSA annual limit is zero, so no lump can go in and no return is defined.', { annualLimit: itd.tfsa.annualLimit });
  const plan = { openingCents: lumpCents, contributionCents: 0, cashflow: LEVEL_NOMINAL, timing: ARREAR, termYears };
  const settlement = input.settlement ?? SETTLEMENT.IN_YEAR;
  let refused = null;
  let value = null;
  let grossAnnualEffective = null;
  let netOfFeeAnnualEffective = null;
  let detail = null;
  try {
    if (wrapper === WRAPPER.CASH) {
      requireTagged(input.depositRate, 'depositRate');
      detail = cashDeposit({ plan, depositRate: input.depositRate, inflation: input.inflation, taxpayer: input.taxpayer, allowances: { interestExemptionShare: input.allowances?.interestExemptionShare }, settlement, taxData, investTaxData: itd });
      grossAnnualEffective = detail.basis.depositAnnualEffective;
      netOfFeeAnnualEffective = grossAnnualEffective;
      value = detail.afterTaxValueCents;
    } else if (wrapper === WRAPPER.BOND_PREPAYMENT) {
      requireTagged(input.bondRate, 'bondRate');
      detail = bondPrepayment({ plan, bondRate: input.bondRate, inflation: input.inflation, outstandingBalanceCents: input.outstandingBalanceCents, remainingTermMonths: input.remainingTermMonths, propertyUse: input.propertyUse, taxpayer: input.taxpayer, settlement, taxData, investTaxData: itd });
      grossAnnualEffective = detail.basis.bondAnnualEffective;
      netOfFeeAnnualEffective = grossAnnualEffective;
      value = detail.afterTaxValueCents;
    } else {
      const market = { grossReturn: input.grossReturn, annualFee: input.annualFee, inflation: input.inflation, returnMix: input.returnMix, dividendSplit: input.dividendSplit };
      if (wrapper === WRAPPER.DISCRETIONARY) {
        if (input.cgtRealisation === undefined) refuse('cgtRealisation is required for the discretionary wrapper: deferred CGT is a smaller annual drag over 20 years than over 2.', {});
        detail = discretionaryAccount({ plan, market, taxpayer: input.taxpayer, allowances: input.allowances, cgtRealisation: input.cgtRealisation, settlement, taxData, investTaxData: itd });
        value = detail.afterTaxValueCents;
      } else if (wrapper === WRAPPER.TFSA) {
        // Inside the limits by construction (the lump is the annual limit);
        // REFUSE so any breach - a lifetime cap below the annual limit, say -
        // surfaces as a refusal rather than a penalty folded into the return.
        detail = tfsaAccount({ plan, market, priorContributions: { lifetimeCents: 0, thisTaxYearCents: 0 }, excessTreatment: TFSA_EXCESS.REFUSE, settlement, taxData, investTaxData: itd });
        value = detail.afterTaxValueCents;
      } else if (wrapper === WRAPPER.ENDOWMENT) {
        if (market.annualFee === undefined) market.annualFee = itd.endowment.feePerYear;
        detail = endowmentPolicy({ plan, market, settlement, investTaxData: itd });
        value = detail.afterTaxValueCents;
      } else {
        const ageNow = requireInt(input.ageNow, 'ageNow', { min: 0, max: 120 });
        if (ageNow + termYears < itd.retirement.raMinimumRetirementAge) refuse(`The horizon ends at age ${ageNow + termYears}, before the minimum retirement age of ${itd.retirement.raMinimumRetirementAge}: the RA is locked, and a return on inaccessible money is not a return.`, {});
        const ra = input.ra;
        if (!isObject(ra) || !isObject(ra.exit)) refuse('ra: { refund, reliefTiming, excessTreatment, otherRetirementContributionsCents, exit } is required for the RA wrapper - the column is not defined without an exit.', {});
        detail = retirementAnnuity({ plan, market, taxpayer: input.taxpayer, refund: ra.refund, reliefTiming: ra.reliefTiming, excessTreatment: ra.excessTreatment, otherRetirementContributionsCents: ra.otherRetirementContributionsCents ?? 0, sideAccount: { allowances: input.allowances, cgtRealisation: input.cgtRealisation ?? CGT_REALISATION.HOLD_TO_END }, settlement, taxData, investTaxData: itd });
        const exit = retirementExit({ fundCents: detail.fund.closingCents, savingsComponentCents: detail.fund.savingsComponentCents, retirementComponentCents: detail.fund.retirementComponentCents, nonDeductedContributionsCents: detail.relief.nonDeductedContributionsCents, priors: ra.exit.priors ?? {}, cashElection: ra.exit.cashElection ?? 'max', postRetirement: ra.exit.postRetirement, yearsToRetirement: termYears, ageAtExit: ageNow + termYears, inflation: input.inflation, taxData, investTaxData: itd });
        const side = detail.sideAccount ? detail.sideAccount.afterTaxValueCents : 0;
        value = { lower: exit.bracket.lowerAfterTaxCashOnlyCents + side, upper: exit.bracket.upperWealthEquivalentCents + side };
        detail = { ...detail, exit };
      }
      grossAnnualEffective = detail.basis.grossAnnualEffective;
      netOfFeeAnnualEffective = detail.basis.netAnnualEffective;
    }
    // A CAGR needs a positive ending value. An RA exit that elects no cash
    // (a legal election) puts the cash-only lower bracket at exactly zero, on
    // which no return is defined; refuse with the reason rather than let the
    // solver throw a bare RangeError past the typed refusal.
    const positive = (v) => typeof v === 'number' && v > 0;
    if (isObject(value) ? !(positive(value.lower) && positive(value.upper)) : !positive(value)) {
      refuse(
        isObject(value)
          ? `The ${wrapper} bracket has a ${positive(value.lower) ? 'upper' : 'cash-only (lower)'} bound of zero after tax - the exit takes no cash, so the cash-only bracket is worth nothing - and no annual return is defined on a zero ending value.`
          : `The ${wrapper} leg ends with an after-tax value of zero, and no annual return is defined on a zero ending value.`,
        { value },
      );
    }
  } catch (err) {
    refused = refusalReason(err);
  }
  if (refused !== null) {
    return { wrapper, termYears, refused, grossAnnualEffective, netOfFeeAnnualEffective, afterTaxAnnualEffectiveNominal: null, afterTaxAnnualEffectiveReal: null, taxDragAnnual: null, feeDragAnnual: null, isBracket: false, basis: null, method: 'refused' };
  }
  const solve = (v) => cagr(lumpCents, v, termYears);
  const isBracket = isObject(value);
  const nominal = isBracket ? { lower: solve(value.lower), upper: solve(value.upper) } : solve(value);
  const real = isBracket
    ? { lower: realFromNominal(nominal.lower, input.inflation), upper: realFromNominal(nominal.upper, input.inflation) }
    : realFromNominal(nominal, input.inflation);
  const taxDrag = isBracket ? { lower: netOfFeeAnnualEffective - nominal.lower, upper: netOfFeeAnnualEffective - nominal.upper } : netOfFeeAnnualEffective - nominal;
  return {
    wrapper,
    termYears,
    refused: null,
    grossAnnualEffective,
    netOfFeeAnnualEffective,
    afterTaxAnnualEffectiveNominal: nominal,
    afterTaxAnnualEffectiveReal: real,
    taxDragAnnual: taxDrag,
    feeDragAnnual: grossAnnualEffective - netOfFeeAnnualEffective,
    isBracket,
    basis: detail.basis,
    lumpCents,
    method: `CAGR of a R${fromCents(lumpCents).toFixed(2)} lump with no contributions over ${termYears} years, after fees and tax; real by the exact Fisher relation. ${wrapper === WRAPPER.TFSA ? 'The TFSA lump is its annual limit so the account stays inside its limits, where nothing is taxed and the answer is the net-of-fee return by construction.' : ''}${isBracket ? 'The RA answer is a bracket (cash-only, and cash plus PV of the compulsory income) like the exit it depends on.' : ''}`.trim(),
  };
}

// ---------------------------------------------------------------------------
// raBreakEven
// ---------------------------------------------------------------------------

/**
 * The flat rate at which the RA's UPPER bracket (cash plus the PV of the
 * compulsory income) equals the discretionary leg. Solved by bisection; when
 * the sign does not change over the search range the answer is found: false
 * with a reason, never an invented rate. The lower bracket does not move with
 * the post-retirement rate, so no break-even exists on it - said so.
 */
export function raBreakEven(input = {}) {
  const { solveFor, taxData, investTaxData } = input;
  if (solveFor !== 'postRetirementFlatRate' && solveFor !== 'workingFlatRate') refuse("solveFor must be 'postRetirementFlatRate' or 'workingFlatRate'.", { solveFor });
  const itd = requireInvestTaxData(investTaxData);
  requireTaxData(taxData);
  const [lo, hi] = Array.isArray(input.searchRange) ? input.searchRange : [0, 0.6];
  requireFinite(lo, 'searchRange[0]');
  requireFinite(hi, 'searchRange[1]');
  if (!(lo >= 0 && hi < 1 && hi > lo)) refuse('searchRange must be [lo, hi] with 0 <= lo < hi < 1.', { lo, hi });
  const ra = input.ra;
  if (!isObject(ra) || !isObject(ra.exit) || !isObject(ra.exit.postRetirement)) refuse('ra: { refund, reliefTiming, excessTreatment, otherRetirementContributionsCents, exit } is required.', {});
  if (ra.exit.postRetirement.basis !== TAX_BASIS.FLAT) refuse("The break-even needs a single rate to move: run the exit on the flat basis (postRetirement.basis 'flat').", {});
  const plan = parsePlan(input.plan, { wrapper: 'raBreakEven' });
  const market = parseMarket(input.market, { wrapper: 'raBreakEven' });
  const allowances = parseAllowances(input.allowances, { wrapper: 'raBreakEven' });
  requireEnum(input.cgtRealisation, CGT_REALISATION, 'cgtRealisation');
  requireEnum(input.settlement, SETTLEMENT, 'settlement');
  const taxpayer = parseTaxpayer(input.taxpayer);
  // The same age gate compareWrappers applies: a break-even on an RA whose
  // horizon ends before the member may retire values locked money.
  const ageNowRaw = input.ageNow !== undefined ? input.ageNow : taxpayer.age;
  if (ageNowRaw === undefined) refuse('ageNow (or taxpayer.age) is required: the RA leg is only defined when the horizon reaches the minimum retirement age.', {});
  const ageNow = requireInt(ageNowRaw, 'ageNow', { min: 0, max: 120 });
  const ageAtEnd = ageNow + plan.termYears;
  if (ageAtEnd < itd.retirement.raMinimumRetirementAge) {
    refuse(`The horizon ends at age ${ageAtEnd}, before the fund's minimum retirement age of ${itd.retirement.raMinimumRetirementAge}: RA money is inaccessible then, and valuing inaccessible money as if it were accessible is the dishonest comparison. There is no break-even to solve on it.`, { ageAtEnd, minimumAge: itd.retirement.raMinimumRetirementAge });
  }

  const raValue = (workingTaxpayer, postRate) => {
    const detail = retirementAnnuity({
      plan: input.plan, market: input.market, taxpayer: workingTaxpayer,
      refund: ra.refund, reliefTiming: ra.reliefTiming, excessTreatment: ra.excessTreatment,
      otherRetirementContributionsCents: ra.otherRetirementContributionsCents ?? 0,
      employerMatchFraction: ra.employerMatchFraction ?? 0,
      sideAccount: { allowances, cgtRealisation: input.cgtRealisation },
      settlement: input.settlement, taxData, investTaxData: itd,
    });
    const exit = retirementExit({
      fundCents: detail.fund.closingCents, savingsComponentCents: detail.fund.savingsComponentCents, retirementComponentCents: detail.fund.retirementComponentCents,
      nonDeductedContributionsCents: detail.relief.nonDeductedContributionsCents, priors: ra.exit.priors ?? {}, cashElection: ra.exit.cashElection ?? 'max',
      postRetirement: { basis: TAX_BASIS.FLAT, rate: postRate }, yearsToRetirement: plan.termYears, ageAtExit: ageAtEnd, inflation: market.inflation, taxData, investTaxData: itd,
    });
    const side = detail.sideAccount ? detail.sideAccount.afterTaxValueTodaysMoneyCents : 0;
    return exit.bracket.upperWealthEquivalentTodaysMoneyCents + side;
  };
  const discValue = (workingTaxpayer) => discretionaryAccount({
    plan: input.plan, market: input.market, taxpayer: workingTaxpayer, allowances, cgtRealisation: input.cgtRealisation, settlement: input.settlement, taxData, investTaxData: itd,
  }).afterTaxValueTodaysMoneyCents;

  let f;
  if (solveFor === 'postRetirementFlatRate') {
    const disc = discValue(taxpayer);
    f = (r) => raValue(taxpayer, r) - disc;
  } else {
    f = (r) => {
      const tp = { basis: TAX_BASIS.FLAT, rate: r, taxableIncome: taxpayer.taxableIncome, age: taxpayer.age, remuneration: taxpayer.remuneration };
      return raValue(tp, ra.exit.postRetirement.rate) - discValue(tp);
    };
  }
  const fLo = f(lo);
  const fHi = f(hi);
  const edges = { lo: { rate: lo, diffCents: fLo }, hi: { rate: hi, diffCents: fHi } };
  const method = 'bisection on afterTaxValueTodaysMoney(RA, upper bracket) - afterTaxValueTodaysMoney(discretionary) over a flat post-retirement (or working) tax rate; refuses rather than reports when the sign does not change over the search range';
  if (fLo === 0 || fHi === 0) {
    const r = fLo === 0 ? lo : hi;
    return { solveFor, rate: r, found: true, reason: null, valueAtRate: { raCents: raValue(taxpayer, r), discretionaryCents: raValue(taxpayer, r) - f(r) }, edges, method };
  }
  if (fLo > 0 === fHi > 0) {
    const ahead = fLo > 0;
    return {
      solveFor, rate: null, found: false,
      reason: `The RA (upper bracket) is ${ahead ? 'ahead' : 'behind'} at every ${solveFor === 'postRetirementFlatRate' ? 'post-retirement' : 'working'} rate from ${(lo * 100).toFixed(0)}% to ${(hi * 100).toFixed(0)}%; there is no break-even to report and none is invented.`,
      valueAtRate: null, edges, method,
    };
  }
  let rate;
  try {
    rate = bisect(f, lo, hi, { xTol: 1e-6, yTol: 50, maxIter: 200 });
  } catch (err) {
    if (err instanceof NoSolutionError) return { solveFor, rate: null, found: false, reason: err.message, valueAtRate: null, edges, method };
    throw err;
  }
  const raAt = solveFor === 'postRetirementFlatRate' ? raValue(taxpayer, rate) : raValue({ basis: TAX_BASIS.FLAT, rate, taxableIncome: taxpayer.taxableIncome, age: taxpayer.age }, ra.exit.postRetirement.rate);
  const discAt = raAt - f(rate);
  return { solveFor, rate, found: true, reason: null, valueAtRate: { raCents: raAt, discretionaryCents: discAt }, edges, method, note: 'The break-even is on the UPPER bracket; the cash-only lower bracket does not move with the post-retirement rate.' };
}

// ---------------------------------------------------------------------------
// Named refusals for the questions this section does not answer
// ---------------------------------------------------------------------------

/** Refuse, by name, the questions the comparison cannot answer honestly. */
export function refuseOutOfScope(question) {
  const reasons = {
    offshore_direct: 'Offshore direct holdings are out of scope: foreign interest carries no exemption, the para 43 currency rule and s6quat credits apply, and the R1m/R10m exchange-control allowances are not tax figures. A foreign-domiciled ETF inside a local wrapper is what the portfolio leg already approximates.',
    preservation_fund: 'A preservation fund is not a contribution wrapper: it receives transfers on leaving employment. Ask the fund; the RA leg models new contributions only.',
    employer_fund_without_match: 'An employer pension or provident fund without a stated match is an RA leg with employerMatchFraction 0 and otherRetirementContributionsCents set; state the match.',
    asset_ranking: 'This section compares wrappers on one shared gross return; it cannot rank assets, asset classes or fund managers.',
    second_hand_endowment: 'A second-hand endowment does not get the CGT exclusion on maturity, which is for the original policyholder only.',
    stt_on_units: 'Whether collective-investment-scheme units are outside securities transfer tax was not verified; STT is not applied and is noted only.',
  };
  const reason = reasons[question];
  if (!reason) refuse(`Unknown out-of-scope question '${question}'. Known: ${Object.keys(reasons).join(', ')}.`, { question });
  refuse(reason, { question });
}
