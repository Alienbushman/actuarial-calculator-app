// Buy-to-let as an investment, and the like-for-like comparison against an
// ungeared portfolio funded with the same rands on the same dates.
//
// WHAT THIS FILE IS, AND IS NOT. It answers "if I buy this unit with this
// deposit and bond, let it, pay the costs and the tax, and sell after N years,
// what is the after-tax return on the cash I actually put in, and what is left
// in today's money" — and it puts that beside a portfolio that received every
// rand the property needed and paid out every rand the property returned. It
// is arithmetic on stated assumptions. It is not a valuation (the sale price is
// growth arithmetic on an UNVERIFIED assumption), not a forecast, and not the
// owner-occupied buy-vs-rent question, which a sibling project owns and which
// this file refuses by name wherever it could be smuggled in.
//
// NOT ONE STATUTORY NUMBER LIVES HERE. Transfer duty brackets, the CGT
// inclusion rate and annual exclusion, VAT, the NCA fee caps and rate ceiling,
// the deeds office schedules, the section 20A counts — every one arrives in
// `propertyTaxData`, built by propertyTaxDataFromAssumptions() from the
// registry so each figure carries its as-of stamp and its confidence. A figure
// that is missing is refused, never defaulted (house rule 2).
//
// SECTION 20A IS NOT A SWITCH, IT IS A COUNT. An arm's-length residential let
// is not a "suspect trade": its losses are ring-fenced only once the trade has
// shown an assessed loss in at least s20a.lossYearsRequired of the
// s20a.lossWindowYears ending with the current year (s20A(2)(a)), so the
// earliest trigger is the third loss year and earlier offsets are not clawed
// back. Letting to relatives (less than s20a.residentialLettingUnrelatedUseThreshold
// of the accommodation used by non-relatives) IS a suspect trade and is
// ring-fenceable from the first loss year (s20A(2)(b)(iii)). And under the
// s20A(2) opening words — read only in a 2010 SARS guide, hence the
// s20a.topBracketIncomeGate flag ships UNVERIFIED — nothing is ring-fenced at
// all unless taxable income before the loss reaches the top marginal bracket,
// whose threshold is read from the income-tax table and never hardcoded. The
// three LOSS_TREATMENT modes encode exactly that, and the s20A(3) "reasonable
// prospect of profit" escape is NOT modelled: it is a facts-and-circumstances
// judgement, so the ring-fenced modes are the conservative reading.
//
// MONEY. Every amount at a boundary is integer cents. The monthly loop
// accumulates integers; the one float per line (a fraction of an integer) is
// collapsed with roundCents at once. The annual schedule reconciles exactly
// (house rule 4) and the tests assert it with strictEqual and no tolerance.
//
// TODAY'S MONEY. Every "today's money" figure is nominal / (1 + inflation)^t,
// and the real IRR is the exact Fisher relation on the nominal one — never a
// subtraction (house rule 5).
//
// PURITY. No registry import, no clock, no randomness. The mirrored portfolio
// is reached ONLY through an injected `portfolioLeg` function: invest.js is a
// sibling written in parallel and this file must not bind to its internals.

import { fromCents, roundCents, sumCents, requireFinite } from './money.js';
import { BASIS_NOMINAL, BASIS_EFFECTIVE, annualEffective, toEffectiveAnnual, nominalFromEffective, perPeriod, realFromNominal } from './rates.js';
import { ARREAR, npv, irr, NoSolutionError } from './tvm.js';
import { DAY_COUNT, amortisationSchedule, ncaStyleInitiationFee } from './amortise.js';
import { TaxRefusal, assertBracketChain, bracketFor, bracketTaxCents, taxDelta } from './satax.js';

/**
 * The typed refusal for this file. `reason` is plain English for the person
 * using the calculator; `detail` carries the numbers a UI needs next.
 */
export class PropertyRefusal extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'PropertyRefusal';
    this.reason = reason;
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// The forks. Each one changes the answer, so none has a default inside the
// lib: a calculator that forgets to ask gets a refusal naming the enum.
// ---------------------------------------------------------------------------

/** How the seller charges: the two are different prices and neither can be assumed. */
export const PURCHASE = Object.freeze({
  /** Transfer duty on the bracket table; the price carries no VAT. */
  TRANSFER_DUTY: 'transfer_duty',
  /** A VAT vendor's sale (developer stock): 15% VAT is inside the price and no duty is due. */
  VAT_INCLUSIVE: 'vat_inclusive',
});

/** What happens to a rental LOSS in a year — the section 20A model. */
export const LOSS_TREATMENT = Object.freeze({
  /** Every loss reduces the year's other taxable income and the tax saved comes back as a refund. */
  OFFSET: 'offset',
  /**
   * Arm's-length letting: losses are offset until the trade has shown a loss
   * in `lossYearsRequired` of the `lossWindowYears` ending with the current
   * year; from that year on the loss is carried forward against future rental
   * profit from this property only (s20A(2)(a)).
   */
  RING_FENCED_WHEN_TRIGGERED: 'ring_fenced_when_triggered',
  /**
   * A suspect trade (relatives occupy more than the law's share): every loss
   * is ring-fenced from the first loss year (s20A(2)(b)(iii)).
   */
  RING_FENCED_FROM_START: 'ring_fenced_from_start',
});

/** How the taxpayer is described. Mirrors the token invest.js uses. */
export const TAX_BASIS = Object.freeze({ TABLES: 'tables', FLAT: 'flat' });

/**
 * When a year's tax lands in the cash flows. IN_YEAR settles at the last month
 * of the year it was assessed for; LAGGED settles `refundLagMonths` after
 * year-end (the filing-season convention), clamped to the sale month so the
 * comparison ends on one date. Same tokens as invest.js so a calculator can
 * pass one value to both legs.
 */
export const SETTLEMENT = Object.freeze({ IN_YEAR: 'in_year', LAGGED: 'lagged' });

// ---------------------------------------------------------------------------
// Argument discipline
// ---------------------------------------------------------------------------

function requireIntCents(v, name, { min = 0 } = {}) {
  if (!Number.isSafeInteger(v)) {
    throw new PropertyRefusal(
      `${name} must be a whole number of cents; got ${JSON.stringify(v)}. Rands are converted with money.toCents() ` +
      'before they reach this module, so a fractional cent here is a unit error upstream.',
      { name, got: v }
    );
  }
  if (v < min) {
    throw new PropertyRefusal(`${name} cannot be below ${min} cents; got ${v}.`, { name, got: v, min });
  }
  return v;
}

function requireFraction(v, name, { maxExclusive = false } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new PropertyRefusal(
      `${name} must be given as a fraction between 0 and 1; got ${JSON.stringify(v)}. It changes the answer, so it is not assumed.`,
      { name, got: v }
    );
  }
  requireFinite(v, name);
  const tooHigh = maxExclusive ? v >= 1 : v > 1;
  if (v < 0 || tooHigh) {
    throw new PropertyRefusal(
      `${name} must be a fraction between 0 and 1${maxExclusive ? ' (below 1)' : ''}; got ${v}. ` +
      'Percentages are stored as decimals here: 10% is 0.10.',
      { name, got: v }
    );
  }
  return v;
}

function requireBoolean(v, name) {
  if (v !== true && v !== false) {
    throw new PropertyRefusal(
      `${name} must be stated as true or false; got ${JSON.stringify(v)}. It changes the answer, so it is not assumed.`,
      { name, got: v }
    );
  }
  return v;
}

function requireEnum(v, name, tokens) {
  const allowed = Object.values(tokens);
  if (!allowed.includes(v)) {
    throw new PropertyRefusal(
      `${name} must be one of ${allowed.map((t) => `'${t}'`).join(', ')}; got ${JSON.stringify(v)}. ` +
      'Each option changes the answer, so there is no default.',
      { name, got: v, allowed }
    );
  }
  return v;
}

function requireWholeYears(v, name, max) {
  if (!Number.isInteger(v) || v < 1 || v > max) {
    throw new PropertyRefusal(
      `${name} must be a whole number of years from 1 to ${max}; got ${JSON.stringify(v)}.`,
      { name, got: v, max }
    );
  }
  return v;
}

function requireTagged(rate, name) {
  if (!rate || typeof rate !== 'object' || typeof rate.value !== 'number'
    || (rate.basis !== BASIS_NOMINAL && rate.basis !== BASIS_EFFECTIVE)) {
    throw new PropertyRefusal(
      `${name} must be a tagged annual rate from rates.annualEffective() or rates.annualNominal(); a bare number is ` +
      'ambiguous between the two, and on a bond the difference is real money.',
      { name, got: rate }
    );
  }
  return rate;
}

/** Unwrap a figure that may be a bare number or a registry-style {value} record; refuse an absent one. */
function num(v, path) {
  const raw = v !== null && typeof v === 'object' && !Array.isArray(v) && 'value' in v ? v.value : v;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new PropertyRefusal(
      `This calculation needs the figure at "${path}" and the property tax data does not supply a usable one. ` +
      'Set it in the assumptions, with its source and as-of date.',
      { path, got: v }
    );
  }
  return raw;
}

function flag(v, path) {
  const f = num(v, path);
  if (f !== 0 && f !== 1) {
    throw new PropertyRefusal(`The switch at "${path}" is ${f}, which is neither of its two settings (0 or 1).`, { path, got: f });
  }
  return f;
}

function section(bundle, key, bundleName) {
  if (bundle === null || typeof bundle !== 'object') {
    throw new PropertyRefusal(
      `No ${bundleName} was supplied. Every statutory figure this calculator uses comes from the editable assumptions, ` +
      'so there is nothing to calculate with.',
      { got: bundle }
    );
  }
  const s = bundle[key];
  if (s === null || typeof s !== 'object') {
    throw new PropertyRefusal(`The ${bundleName} has no "${key}" section, so this calculation cannot be done.`, { key });
  }
  return s;
}

/** The one kind of taxpayer this module models; anything else is refused by name (see taxpayerOf). */
export const TAXPAYER_ENTITY = Object.freeze({ NATURAL_PERSON: 'natural_person' });

/**
 * The note every answer carries about who the taxpayer is. The individual
 * inclusion rate, the annual exclusion and every section 20A rule applied here
 * presuppose a natural person; a company or trust is out of scope, not
 * approximated — its inclusion rate and lack of an exclusion are not in the
 * registry, and a flat rate here is an individual's stated marginal rate.
 */
const NATURAL_PERSON_NOTE = 'The taxpayer is modelled as a natural person: the individual CGT inclusion rate, the annual ' +
  'exclusion and section 20A all presuppose one. A property held through a company or trust is out of scope — its inclusion ' +
  'rate and its lack of an annual exclusion are not in the registry — and a flat rate here is an individual\'s stated ' +
  'marginal rate, never a company or trust rate.';

function taxpayerOf(taxpayer) {
  if (taxpayer === null || typeof taxpayer !== 'object') {
    throw new PropertyRefusal(
      "taxpayer must be given: { basis: 'tables', taxableIncome, age } to run the two-computation difference on the " +
      "income-tax table, or { basis: 'flat', rate } for a stated flat rate.",
      { got: taxpayer }
    );
  }
  // An optional declaration of who holds the property. Absent, a natural
  // person is assumed and every answer says so; present and anything else,
  // the run is refused by name rather than taxed with the wrong inclusion rate.
  if (taxpayer.entity !== undefined && taxpayer.entity !== TAXPAYER_ENTITY.NATURAL_PERSON) {
    throw new PropertyRefusal(
      `A taxpayer entity of ${JSON.stringify(taxpayer.entity)} is out of scope: this model is for a natural person only. ` +
      'A property held through a company or trust has a different CGT inclusion rate, no annual exclusion and a different ' +
      'rate of tax, none of which is in the registry, and section 20A does not apply to it. Model it elsewhere rather than ' +
      'at an individual\'s figures.',
      { entity: taxpayer.entity, allowed: Object.values(TAXPAYER_ENTITY) }
    );
  }
  requireEnum(taxpayer.basis, 'taxpayer.basis', TAX_BASIS);
  if (taxpayer.basis === TAX_BASIS.TABLES) {
    requireFinite(taxpayer.taxableIncome, 'taxpayer.taxableIncome');
    if (taxpayer.taxableIncome < 0) {
      throw new PropertyRefusal('taxpayer.taxableIncome cannot be negative; an assessed loss is outside this tool.', { got: taxpayer.taxableIncome });
    }
    requireFinite(taxpayer.age, 'taxpayer.age');
    if (taxpayer.age < 0 || taxpayer.age > 120) {
      throw new PropertyRefusal(`An age of ${taxpayer.age} is not a person. Enter an age between 0 and 120.`, { got: taxpayer.age });
    }
  } else {
    requireFraction(taxpayer.rate, 'taxpayer.rate', { maxExclusive: true });
  }
  return taxpayer;
}

// ---------------------------------------------------------------------------
// The seam to the registry
// ---------------------------------------------------------------------------

/**
 * Every registry id this module reads. The calculator layer builds `values`
 * from this list; a missing id fails at the seam with all the missing names,
 * not inside a formula as an undefined that some branch treats as zero.
 *
 * Deliberately NOT here: rates.prime and property.* (calculator defaults for
 * user inputs — the lib takes the resulting rands and tagged rates), and the
 * satax.ASSUMPTION_IDS that build `taxData`.
 */
export const PROPERTY_ASSUMPTION_IDS = Object.freeze([
  'cgt.inclusionRateIndividual',
  'cgt.annualExclusion',
  'cgt.primaryResidenceGainExclusion',
  'vat.standardRate',
  'transferDuty.vatTransactionsExempt',
  's20a.lossYearsRequired',
  's20a.lossWindowYears',
  's20a.automaticLossYears',
  's20a.automaticWindowYears',
  's20a.residentialLettingUnrelatedUseThreshold',
  's20a.residentialLettingMinShareOfYear',
  's20a.topBracketIncomeGate',
  'nca.bondInitiationFeeBase',
  'nca.bondInitiationFeeRate',
  'nca.bondInitiationFeeThreshold',
  'nca.bondInitiationFeeCap',
  'nca.monthlyServiceFeeCap',
  'nca.mortgageMaxSpreadOverRepo',
  'rates.repo',
  'deeds.lodgementFee',
  'conveyancing.feesAreGuidelineOnly',
  'assumption.tax.bracketsIndexedToCpi',
  'assumption.tax.refundLagMonths',
]);

/** The banded fee schedules this module reads, by registry id. */
export const PROPERTY_FEE_SCHEDULE_IDS = Object.freeze([
  'deeds.transferFee',
  'deeds.bondFee',
  'conveyancing.lssa2026',
]);

function deepFreeze(node) {
  if (node === null || typeof node !== 'object' || Object.isFrozen(node)) return node;
  Object.freeze(node);
  for (const key of Object.getOwnPropertyNames(node)) deepFreeze(node[key]);
  return node;
}

/**
 * Build the bundle this module reads from the shapes the registry publishes:
 * one tax year's table (for the transfer-duty brackets, their own duty-year
 * period, and the income table's top bracket), the flat figures keyed by
 * PROPERTY_ASSUMPTION_IDS, and the three banded fee schedules keyed by
 * PROPERTY_FEE_SCHEDULE_IDS (each {kind, rows}).
 *
 * The top-bracket threshold for the s20A gate is read HERE from the income
 * table — the `from` of the row whose `to` is null — so a moved top bracket
 * moves the gate, and nothing downstream can type 1 878 600.
 */
export function propertyTaxDataFromAssumptions({ taxTable, values, feeSchedules }) {
  if (taxTable === null || typeof taxTable !== 'object') {
    throw new PropertyRefusal(
      'No tax table was supplied for the year being calculated. Tables are keyed by tax year and never extrapolated.',
      {}
    );
  }
  if (values === null || typeof values !== 'object') {
    throw new PropertyRefusal('The statutory figures outside the tax table were not supplied.', { needed: PROPERTY_ASSUMPTION_IDS });
  }
  const missing = PROPERTY_ASSUMPTION_IDS.filter((id) => values[id] === undefined);
  if (missing.length > 0) {
    throw new PropertyRefusal(
      `These figures are missing from the assumptions: ${missing.join(', ')}. Each one is a published figure with a ` +
      'date on it, so it belongs in the assumptions rather than in a formula.',
      { missing }
    );
  }
  if (feeSchedules === null || typeof feeSchedules !== 'object') {
    throw new PropertyRefusal('The banded fee schedules (deeds office and conveyancing guideline) were not supplied.', { needed: PROPERTY_FEE_SCHEDULE_IDS });
  }
  const missingSchedules = PROPERTY_FEE_SCHEDULE_IDS.filter((id) => !feeSchedules[id] || !Array.isArray(feeSchedules[id].rows));
  if (missingSchedules.length > 0) {
    throw new PropertyRefusal(`These fee schedules are missing or have no rows: ${missingSchedules.join(', ')}.`, { missing: missingSchedules });
  }
  if (!Array.isArray(taxTable.transferDuty)) {
    throw new PropertyRefusal('The tax table has no transferDuty bracket table. Add it to the assumptions for this year.', { taxYear: taxTable.taxYear });
  }
  assertBracketChain(taxTable.transferDuty, { label: 'transfer duty table' });
  if (!Array.isArray(taxTable.income) || taxTable.income.length === 0) {
    throw new PropertyRefusal('The tax table has no income-tax brackets, so the section 20A top-bracket gate cannot be read.', {});
  }
  const top = taxTable.income[taxTable.income.length - 1];
  if (top.to !== null && top.to !== undefined) {
    throw new PropertyRefusal('The income-tax table\'s last bracket has an upper limit, so there is no top marginal bracket to read the section 20A gate from.', { top });
  }
  const v = (id) => num(values[id], id);
  const lag = v('assumption.tax.refundLagMonths');
  if (!Number.isInteger(lag) || lag < 0 || lag > 24) {
    throw new PropertyRefusal(`assumption.tax.refundLagMonths must be a whole number of months from 0 to 24; got ${lag}.`, { got: lag });
  }
  for (const id of ['s20a.lossYearsRequired', 's20a.lossWindowYears', 's20a.automaticLossYears', 's20a.automaticWindowYears']) {
    if (!Number.isInteger(v(id)) || v(id) < 1) {
      throw new PropertyRefusal(`${id} must be a positive whole number of years; got ${v(id)}.`, { id, got: v(id) });
    }
  }
  if (v('s20a.lossYearsRequired') > v('s20a.lossWindowYears')) {
    throw new PropertyRefusal('s20a.lossYearsRequired cannot exceed s20a.lossWindowYears: the trigger could never fire.', {});
  }

  return deepFreeze({
    taxYear: taxTable.taxYear,
    transferDuty: {
      brackets: taxTable.transferDuty.map((r) => ({ ...r })),
      period: taxTable.transferDutyPeriod ? { ...taxTable.transferDutyPeriod } : null,
      vatTransactionsExempt: flag(values['transferDuty.vatTransactionsExempt'], 'transferDuty.vatTransactionsExempt'),
    },
    cgt: {
      inclusionRateIndividual: requireFraction(v('cgt.inclusionRateIndividual'), 'cgt.inclusionRateIndividual'),
      annualExclusion: v('cgt.annualExclusion'),
      // Exists ONLY so saleCgt can name it in the refusal of a primary residence.
      primaryResidenceGainExclusion: v('cgt.primaryResidenceGainExclusion'),
    },
    vat: { standardRate: requireFraction(v('vat.standardRate'), 'vat.standardRate') },
    s20a: {
      lossYearsRequired: v('s20a.lossYearsRequired'),
      lossWindowYears: v('s20a.lossWindowYears'),
      automaticLossYears: v('s20a.automaticLossYears'),
      automaticWindowYears: v('s20a.automaticWindowYears'),
      residentialLettingUnrelatedUseThreshold: requireFraction(v('s20a.residentialLettingUnrelatedUseThreshold'), 's20a.residentialLettingUnrelatedUseThreshold'),
      residentialLettingMinShareOfYear: requireFraction(v('s20a.residentialLettingMinShareOfYear'), 's20a.residentialLettingMinShareOfYear'),
      topBracketIncomeGate: flag(values['s20a.topBracketIncomeGate'], 's20a.topBracketIncomeGate'),
      topBracketFrom: num(top.from, 'income table top bracket from'),
    },
    nca: {
      bondInitiationFeeBase: v('nca.bondInitiationFeeBase'),
      bondInitiationFeeRate: v('nca.bondInitiationFeeRate'),
      bondInitiationFeeThreshold: v('nca.bondInitiationFeeThreshold'),
      bondInitiationFeeCap: v('nca.bondInitiationFeeCap'),
      monthlyServiceFeeCap: v('nca.monthlyServiceFeeCap'),
      mortgageMaxSpreadOverRepo: v('nca.mortgageMaxSpreadOverRepo'),
    },
    rates: { repo: v('rates.repo') },
    deeds: {
      lodgementFee: v('deeds.lodgementFee'),
      transferFeeRows: feeSchedules['deeds.transferFee'].rows.map((r) => ({ ...r })),
      bondFeeRows: feeSchedules['deeds.bondFee'].rows.map((r) => ({ ...r })),
    },
    conveyancing: {
      guidelineRows: feeSchedules['conveyancing.lssa2026'].rows.map((r) => ({ ...r })),
      feesAreGuidelineOnly: flag(values['conveyancing.feesAreGuidelineOnly'], 'conveyancing.feesAreGuidelineOnly'),
    },
    indexing: { bracketsIndexedToCpi: flag(values['assumption.tax.bracketsIndexedToCpi'], 'assumption.tax.bracketsIndexedToCpi') },
    settlement: { refundLagMonths: lag },
  });
}

// ---------------------------------------------------------------------------
// Transfer duty
// ---------------------------------------------------------------------------

/**
 * Transfer duty on a purchase, from the bracket table.
 *
 * `purchaseType` is REQUIRED because the two are different prices: a
 * VAT-inclusive price already carries 15% VAT and attracts no duty, so
 * neither reading can be assumed. The zero-duty branch is not a rule typed
 * here: it is the registry flag transferDuty.vatTransactionsExempt, which is
 * REQUIRED on a VAT purchase and must read 1 — a year in which the registry
 * says duty IS payable on a VAT transaction is refused, not answered with the
 * old exemption. The table is re-chained on every call through satax's
 * bracket helpers — a user-edited table that does not add up is refused, not
 * trusted.
 */
export function transferDuty({ priceCents, purchaseType, brackets, vatTransactionsExempt }) {
  requireIntCents(priceCents, 'priceCents', { min: 1 });
  requireEnum(purchaseType, 'purchaseType', PURCHASE);
  if (purchaseType === PURCHASE.VAT_INCLUSIVE) {
    if (flag(vatTransactionsExempt, 'transferDuty.vatTransactionsExempt') !== 1) {
      throw new PropertyRefusal(
        'The registry says transfer duty IS payable on a VAT transaction this year (transferDuty.vatTransactionsExempt is 0), ' +
        'so a VAT-inclusive purchase cannot be given zero duty. Check the record against the Budget tax guide for the year; ' +
        'if it is right, this purchase pays both VAT and duty and the model does not price that.',
        { purchaseType, vatTransactionsExempt, registryRecord: 'transferDuty.vatTransactionsExempt' }
      );
    }
    return {
      dutyCents: 0,
      effectiveRate: 0,
      bandIndex: null,
      purchaseType,
      note: 'No transfer duty: the seller is a VAT vendor, VAT is inside the price, and a purchase pays one or the other, never both (transferDuty.vatTransactionsExempt = 1).',
    };
  }
  const price = fromCents(priceCents);
  const dutyCents = bracketTaxCents(brackets, price);
  const { index } = bracketFor(brackets, price);
  return {
    dutyCents,
    effectiveRate: dutyCents / priceCents,
    bandIndex: index,
    purchaseType,
    note: 'Transfer duty = base + rate x (price - band start) on the bracket the price falls in; a price exactly on a boundary falls in the lower band.',
  };
}

// ---------------------------------------------------------------------------
// The banded fees: deeds office (step) and conveyancing guideline (block)
// ---------------------------------------------------------------------------

function bandIndexFor(rows, value, label) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new PropertyRefusal(`The ${label} is empty, so there is nothing to look up.`, { label });
  }
  // (from, to]: "exceeds X but does not exceed Y", so a value exactly on a
  // boundary falls in the LOWER band. A value of 0 exceeds nothing.
  for (let i = 0; i < rows.length; i++) {
    const from = num(rows[i].from, `${label}[${i}].from`);
    const isLast = i === rows.length - 1;
    const to = isLast && (rows[i].to === null || rows[i].to === undefined) ? Infinity : num(rows[i].to, `${label}[${i}].to`);
    if (value > from && value <= to) return i;
  }
  throw new PropertyRefusal(`A value of ${value.toFixed(2)} falls in no band of the ${label}.`, { label, value });
}

/**
 * A STEP fee: the whole fee is the `base` of the band the value falls in
 * (deeds office registration fees). `rate` is 0 on every row by construction
 * and is refused if it is not, because a stepped schedule with a rate is a
 * marginal table mis-filed.
 */
export function steppedFee({ valueCents, rows, label = 'stepped fee schedule' }) {
  requireIntCents(valueCents, 'valueCents', { min: 1 });
  const value = fromCents(valueCents);
  const index = bandIndexFor(rows, value, label);
  const row = rows[index];
  if (num(row.rate, `${label}[${index}].rate`) !== 0) {
    throw new PropertyRefusal(`Band ${index + 1} of the ${label} carries a rate, but a step fee has none — the schedule is the wrong kind.`, { label, index });
  }
  const feeCents = roundCents(num(row.base, `${label}[${index}].base`) * 100);
  return { feeCents, bandIndex: index, note: 'the whole fee is the band\'s figure; a value exactly on a boundary falls in the lower band' };
}

/**
 * A BLOCK fee: base + ceil((value - from) / blockSize) x increment — the LSSA
 * guideline charges per block OR PART THEREOF above the band's start, so the
 * ceiling is the fee and the linear `rate` column is only a reader's
 * approximation. Row 0 (below the first threshold) is the minimum fee.
 *
 * The result is EXCLUDING VAT, as the guideline is published; `vatRate` adds
 * it, because an individual cannot recover VAT on attorney fees.
 */
export function blockFee({ valueCents, rows, vatRate, label = 'block fee schedule' }) {
  requireIntCents(valueCents, 'valueCents', { min: 1 });
  requireFraction(vatRate, 'vatRate');
  const value = fromCents(valueCents);
  const index = bandIndexFor(rows, value, label);
  const row = rows[index];
  const base = num(row.base, `${label}[${index}].base`);
  const from = num(row.from, `${label}[${index}].from`);
  let blocks = 0;
  let increment = 0;
  if (row.blockSize !== null && row.blockSize !== undefined) {
    const blockSize = num(row.blockSize, `${label}[${index}].blockSize`);
    increment = num(row.increment, `${label}[${index}].increment`);
    if (blockSize <= 0) throw new PropertyRefusal(`Band ${index + 1} of the ${label} has a block size of ${blockSize}.`, { label, index });
    blocks = Math.ceil((value - from) / blockSize - 1e-9);
  }
  const exclVatCents = roundCents((base + blocks * increment) * 100);
  const vatCents = roundCents(exclVatCents * vatRate);
  return {
    exclVatCents,
    vatCents,
    inclVatCents: exclVatCents + vatCents,
    bandIndex: index,
    blocks,
    note: 'base + (blocks or part thereof above the band start) x increment, excluding VAT; VAT added on top because an individual cannot recover it',
  };
}

/**
 * The NCA-capped bond initiation fee, through amortise.ncaStyleInitiationFee
 * so the formula lives in one place. Whether VAT is charged on top of the cap
 * is UNVERIFIED in the regulation text read — banks add it in practice — so it
 * is a required switch, and the answer says which way it was set.
 */
export function bondInitiationFee({ bondPrincipalCents, nca, vatRate, vatOnFee }) {
  requireIntCents(bondPrincipalCents, 'bondPrincipalCents', { min: 1 });
  requireBoolean(vatOnFee, 'vatOnFee');
  requireFraction(vatRate, 'vatRate');
  const fee = ncaStyleInitiationFee({
    advance: fromCents(bondPrincipalCents),
    base: num(nca?.bondInitiationFeeBase, 'nca.bondInitiationFeeBase'),
    marginalRate: num(nca?.bondInitiationFeeRate, 'nca.bondInitiationFeeRate'),
    threshold: num(nca?.bondInitiationFeeThreshold, 'nca.bondInitiationFeeThreshold'),
    cap: num(nca?.bondInitiationFeeCap, 'nca.bondInitiationFeeCap'),
    vatRate: vatOnFee ? vatRate : 0,
  });
  const exclVatCents = roundCents(fee.exclVat * 100);
  const vatCents = vatOnFee ? roundCents(exclVatCents * vatRate) : 0;
  return {
    exclVatCents,
    vatCents,
    inclVatCents: exclVatCents + vatCents,
    cappedOut: fee.cappedOut,
    vatOnFee,
    note: (vatOnFee
      ? 'VAT added on top of the regulated cap: the regulation text read is silent on VAT and this is the unverified bank practice.'
      : 'No VAT added to the regulated cap: the regulation text read is silent on VAT, so this is the other unverified reading.'),
  };
}

/**
 * Compose the acquisition cost inputs from the regulated and guideline
 * schedules, so a calculator can default `transferCostsCents` and
 * `bondCostsCents` from the registry instead of from a bare rand figure.
 *
 * transferCostsCents = transfer attorney (guideline on price, plus VAT)
 *                    + deeds office transfer fee + lodgement fee + sundries
 * bondCostsCents     = bond attorney (guideline on the bond, plus VAT)
 *                    + deeds office bond fee + lodgement fee + initiation fee
 *
 * Duty is NOT in either — acquisitionCosts() adds it — and bond costs are
 * zero on a cash purchase by construction. The guideline fee is a
 * recommendation, not a tariff (conveyancing.feesAreGuidelineOnly), and the
 * note says so.
 */
export function transactionCosts({ priceCents, bondPrincipalCents, sundriesCents = 0, vatOnInitiationFee, propertyTaxData }) {
  requireIntCents(priceCents, 'priceCents', { min: 1 });
  requireIntCents(bondPrincipalCents, 'bondPrincipalCents');
  requireIntCents(sundriesCents, 'sundriesCents');
  const vat = section(propertyTaxData, 'vat', 'property tax data').standardRate;
  const deeds = section(propertyTaxData, 'deeds', 'property tax data');
  const conv = section(propertyTaxData, 'conveyancing', 'property tax data');
  const lodgementCents = roundCents(num(deeds.lodgementFee, 'deeds.lodgementFee') * 100);

  const transferAttorney = blockFee({ valueCents: priceCents, rows: conv.guidelineRows, vatRate: vat, label: 'conveyancing guideline' });
  const deedsTransfer = steppedFee({ valueCents: priceCents, rows: deeds.transferFeeRows, label: 'deeds office transfer fee' });
  const transferCostsCents = transferAttorney.inclVatCents + deedsTransfer.feeCents + lodgementCents + sundriesCents;

  let bond = null;
  let bondCostsCents = 0;
  if (bondPrincipalCents > 0) {
    requireBoolean(vatOnInitiationFee, 'vatOnInitiationFee');
    const bondAttorney = blockFee({ valueCents: bondPrincipalCents, rows: conv.guidelineRows, vatRate: vat, label: 'conveyancing guideline (bond)' });
    const deedsBond = steppedFee({ valueCents: bondPrincipalCents, rows: deeds.bondFeeRows, label: 'deeds office bond fee' });
    const initiation = bondInitiationFee({ bondPrincipalCents, nca: section(propertyTaxData, 'nca', 'property tax data'), vatRate: vat, vatOnFee: vatOnInitiationFee });
    bondCostsCents = bondAttorney.inclVatCents + deedsBond.feeCents + lodgementCents + initiation.inclVatCents;
    bond = { attorney: bondAttorney, deedsFee: deedsBond, lodgementCents, initiation };
  }

  return {
    transferCostsCents,
    bondCostsCents,
    breakdown: {
      transfer: { attorney: transferAttorney, deedsFee: deedsTransfer, lodgementCents, sundriesCents },
      bond,
    },
    notes: [
      'Transfer duty is not in these figures; acquisitionCosts() adds it from the bracket table.',
      'The attorney fees are the LSSA guideline (Column B), which is a recommendation and fully negotiable, not a tariff; the deeds office fees, the lodgement fee and the initiation-fee cap are regulated.',
      'Every attorney fee carries VAT that an individual cannot recover.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Acquisition
// ---------------------------------------------------------------------------

/**
 * What the purchase costs in cash, what is borrowed, and what the base cost
 * for CGT is. Bond costs are FINANCE costs: they are in the cash at purchase
 * and NOT in the base cost.
 */
export function acquisitionCosts({ priceCents, depositCents, purchaseType, transferCostsCents, bondCostsCents, improvementsCents = 0, brackets, vatTransactionsExempt }) {
  requireIntCents(priceCents, 'priceCents', { min: 1 });
  requireIntCents(depositCents, 'depositCents');
  requireIntCents(transferCostsCents, 'transferCostsCents');
  requireIntCents(bondCostsCents, 'bondCostsCents');
  requireIntCents(improvementsCents, 'improvementsCents');
  if (depositCents > priceCents) {
    throw new PropertyRefusal(`A deposit of ${fromCents(depositCents).toFixed(2)} exceeds the price of ${fromCents(priceCents).toFixed(2)}.`, { depositCents, priceCents });
  }
  if (depositCents === priceCents && bondCostsCents > 0) {
    throw new PropertyRefusal(
      'This is a cash purchase (deposit equals price), so there is no bond and no bond costs to pay. ' +
      'Set bondCostsCents to 0 rather than charging a cash buyer for a bond they do not have.',
      { depositCents, priceCents, bondCostsCents }
    );
  }
  const duty = transferDuty({ priceCents, purchaseType, brackets, vatTransactionsExempt });
  const cashAtPurchaseCents = depositCents + duty.dutyCents + transferCostsCents + bondCostsCents;
  const bondPrincipalCents = priceCents - depositCents;
  const baseCostCents = priceCents + duty.dutyCents + transferCostsCents + improvementsCents;
  return {
    priceCents,
    depositCents,
    purchaseType,
    dutyCents: duty.dutyCents,
    duty,
    transferCostsCents,
    bondCostsCents,
    improvementsCents,
    cashAtPurchaseCents,
    bondPrincipalCents,
    baseCostCents,
    loanToValue: bondPrincipalCents / priceCents,
    notes: [
      'Base cost for CGT = price + transfer duty + transfer costs + improvements. Bond registration and initiation are the cost of borrowing, not of the asset, so they are in the cash at purchase and excluded from the base cost.',
    ],
  };
}

// ---------------------------------------------------------------------------
// CGT on sale
// ---------------------------------------------------------------------------

/**
 * Capital gains tax on the disposal of a LET property.
 *
 * A primary residence is REFUSED, not answered: the owner-occupied question
 * belongs to the sibling project, and cgt.primaryResidenceGainExclusion is in
 * the registry only so this refusal can name it. The proceeds-threshold rule
 * (para 45(1)(b)) and the part-letting apportionment are likewise not here.
 *
 * `cpiFactor` says how far in the future the sale is relative to the table:
 * under the indexed-brackets convention the table and the exclusion are in
 * today's money, so the taxable amounts are deflated for the lookup and the
 * tax reinflated. Every cent figure returned is NOMINAL at the sale date.
 */
export function saleCgt({
  proceedsCents, sellingCostsCents, baseCostCents, improvementsCents = 0,
  exclusionShare, primaryResidence, taxpayer, cpiFactor = 1, taxData, propertyTaxData,
}) {
  requireBoolean(primaryResidence, 'primaryResidence');
  const cgt = section(propertyTaxData, 'cgt', 'property tax data');
  if (primaryResidence) {
    throw new PropertyRefusal(
      'This is an investment model and refuses a primary residence. The owner-occupied question — with the primary ' +
      `residence gain exclusion of ${num(cgt.primaryResidenceGainExclusion, 'cgt.primaryResidenceGainExclusion').toFixed(2)}, ` +
      'the proceeds-threshold rule, the two-hectare limit and the part-letting apportionment — belongs to the sibling ' +
      'buy-vs-rent project. A let property is not a primary residence and gets none of that relief.',
      { primaryResidence: true, registryRecord: 'cgt.primaryResidenceGainExclusion' }
    );
  }
  requireIntCents(proceedsCents, 'proceedsCents');
  requireIntCents(sellingCostsCents, 'sellingCostsCents');
  requireIntCents(baseCostCents, 'baseCostCents');
  requireIntCents(improvementsCents, 'improvementsCents');
  requireFraction(exclusionShare, 'exclusionShare');
  requireFinite(cpiFactor, 'cpiFactor');
  if (cpiFactor <= 0) throw new PropertyRefusal(`cpiFactor must be positive; got ${cpiFactor}.`, { cpiFactor });
  taxpayerOf(taxpayer);

  const inclusionRate = requireFraction(num(cgt.inclusionRateIndividual, 'cgt.inclusionRateIndividual'), 'cgt.inclusionRateIndividual');
  const annualExclusion = num(cgt.annualExclusion, 'cgt.annualExclusion');

  const proceedsNetCents = proceedsCents - sellingCostsCents;
  const baseCostTotalCents = baseCostCents + improvementsCents;
  const capitalGainCents = proceedsNetCents - baseCostTotalCents;

  // The exclusion is per person per year, in today's money; the share says
  // how much of it this disposal may use. It applies to a loss as well as a
  // gain (the Budget guide: "capital gain, or capital loss").
  const exclusionAvailableCents = roundCents(annualExclusion * 100 * exclusionShare * cpiFactor);
  const notes = [];
  if (capitalGainCents < 0) {
    const assessedLoss = Math.max(0, -capitalGainCents - exclusionAvailableCents);
    notes.push('The disposal is at a capital LOSS. An assessed capital loss is carried forward against future capital gains only; it is never refunded, so no tax credit appears here.');
    notes.push(NATURAL_PERSON_NOTE);
    return {
      proceedsNetCents,
      baseCostTotalCents,
      capitalGainCents,
      primaryResidenceExclusionAppliedCents: 0,
      annualExclusionAppliedCents: Math.min(-capitalGainCents, exclusionAvailableCents),
      netGainCents: 0,
      includedGainCents: 0,
      taxCents: 0,
      effectiveRateOnGain: null,
      assessedCapitalLossCents: assessedLoss,
      inclusionRate,
      cpiFactor,
      notes,
    };
  }

  const annualExclusionAppliedCents = Math.min(capitalGainCents, exclusionAvailableCents);
  const netGainCents = capitalGainCents - annualExclusionAppliedCents;
  const includedGainCents = roundCents(netGainCents * inclusionRate);

  let taxCents;
  let method;
  if (taxpayer.basis === TAX_BASIS.FLAT) {
    taxCents = roundCents(includedGainCents * taxpayer.rate);
    method = `flat: included gain x ${taxpayer.rate}`;
  } else {
    // Deflate for the lookup on today's table, reinflate the tax.
    const includedTodays = fromCents(includedGainCents) / cpiFactor;
    const delta = taxDelta({ income: taxpayer.taxableIncome, extra: includedTodays, age: taxpayer.age, taxData });
    taxCents = roundCents(delta.deltaCents * cpiFactor);
    method = 'tables: tax(income + included gain) - tax(income), both after rebates, on the table in today\'s money';
    if (delta.crossesBracket) notes.push('The included gain crosses a tax bracket, so it is taxed at a blend of rates; the flat marginal shortcut would be wrong here.');
  }
  notes.push('No primary-residence relief: a property that was let is not a primary residence.');
  notes.push(NATURAL_PERSON_NOTE);
  return {
    proceedsNetCents,
    baseCostTotalCents,
    capitalGainCents,
    primaryResidenceExclusionAppliedCents: 0,
    annualExclusionAppliedCents,
    netGainCents,
    includedGainCents,
    taxCents,
    effectiveRateOnGain: capitalGainCents > 0 ? taxCents / capitalGainCents : null,
    assessedCapitalLossCents: 0,
    inclusionRate,
    cpiFactor,
    method,
    notes,
  };
}

// ---------------------------------------------------------------------------
// Section 20A: the count
// ---------------------------------------------------------------------------

/**
 * Whether the three-of-five test (s20A(2)(a)) is met in the LAST year of
 * `lossYearFlags`, which lists every year of the trade so far with true for a
 * year that produced an assessed loss BEFORE any carried-forward balance.
 */
export function s20aTriggered({ lossYearFlags, lossYearsRequired, lossWindowYears }) {
  if (!Array.isArray(lossYearFlags) || lossYearFlags.length === 0) {
    throw new PropertyRefusal('lossYearFlags must list at least the current year.', { got: lossYearFlags });
  }
  for (const [i, f] of lossYearFlags.entries()) {
    if (f !== true && f !== false) throw new PropertyRefusal(`lossYearFlags[${i}] must be true or false.`, { index: i, got: f });
  }
  if (!Number.isInteger(lossYearsRequired) || lossYearsRequired < 1) throw new PropertyRefusal('lossYearsRequired must be a positive whole number.', { got: lossYearsRequired });
  if (!Number.isInteger(lossWindowYears) || lossWindowYears < lossYearsRequired) throw new PropertyRefusal('lossWindowYears must be a whole number at least lossYearsRequired.', { got: lossWindowYears });
  const trailing = lossYearFlags.slice(Math.max(0, lossYearFlags.length - lossWindowYears));
  const lossYearsInWindow = trailing.filter(Boolean).length;
  return { triggered: lossYearsInWindow >= lossYearsRequired, lossYearsInWindow, windowYears: trailing.length };
}

// ---------------------------------------------------------------------------
// The monthly model
// ---------------------------------------------------------------------------

const MAX_HOLD_YEARS = 50;
const MAX_BOND_YEARS = 40;

/** Descartes' count, the same rule tvm.irr applies, so a null IRR can be explained before irr() is called. */
function countSignChanges(flows) {
  let changes = 0;
  let last = 0;
  for (const cf of flows) {
    if (cf === 0) continue;
    const s = cf > 0 ? 1 : -1;
    if (last !== 0 && s !== last) changes++;
    last = s;
  }
  return changes;
}

/**
 * Norstrom's criterion (1972): if the CUMULATIVE cash flow starts negative,
 * changes sign exactly once, and ends positive, the flows have exactly one
 * IRR above zero. Descartes' rule on the raw flows is the wrong instrument for
 * a property: every year-end tax settlement flips the sign of one month, so a
 * perfectly ordinary geared purchase shows a dozen "sign changes" and yet has
 * one root, because the cumulative balance sits below zero from the purchase
 * until the sale. The criterion is only sufficient — when it fails, no root
 * is reported rather than the first one a search happens to find.
 *
 * It certifies the root only for r >= 0, which is why it says nothing about a
 * property that LOST money nominally (cumulative ends below zero): the honest
 * rate there is negative, and the mirror below is what vouches for it.
 */
function cumulativeSignChanges(flows) {
  let cumulative = 0;
  let changes = 0;
  let last = 0;
  for (const cf of flows) {
    cumulative += cf;
    if (cumulative === 0) continue;
    const s = cumulative > 0 ? 1 : -1;
    if (last !== 0 && s !== last) changes++;
    last = s;
  }
  return { changes, startsNegative: flows[0] < 0, endsPositive: cumulative > 0, sum: cumulative };
}

/**
 * The mirror of Norstrom's criterion, for the negative root. With
 * c_s = -a_{n-s} (the flows reversed in time and negated),
 * NPV_c(r') = -(1+r')^{-n} x NPV_a(1/(1+r') - 1), so a root of c at r' > 0 is
 * exactly a root of a at r = 1/(1+r') - 1 in (-1, 0). Norstrom on c therefore
 * proves: if a_n > 0, the reversed cumulative changes sign exactly once, and
 * the flows sum to less than zero, then a has exactly one IRR in (-1, 0). This
 * is rigorous, not a heuristic, and it is the case of a purchase that returned
 * less cash than it took in — the losing market gearing is supposed to expose.
 */
function reversedNorstrom(flows) {
  const reversed = [];
  for (let s = flows.length - 1; s >= 0; s--) reversed.push(-flows[s]);
  const c = cumulativeSignChanges(reversed);
  return { holds: c.startsNegative && c.changes === 1 && c.endsPositive, changes: c.changes };
}

/**
 * The IRR when — and only when — it is well defined: one sign change in the
 * raw flows (Descartes), one crossing of the cumulative balance from below
 * (Norstrom, root above zero), or one crossing of the time-reversed cumulative
 * (the mirror, root below zero). Otherwise `rate` is null and `refusalReason`
 * says why — and says only what is proven: a failed sufficiency test is not
 * evidence that several roots exist. Nothing throws, because the
 * terminal-equity comparison does not need an IRR.
 *
 * `guess` is the magnitude of the starting rate; its sign follows the basis,
 * because the search is confined to the half-line the criterion vouches for.
 */
function uniqueIrr(flows, guess, label) {
  const signChanges = countSignChanges(flows);
  const cumulative = cumulativeSignChanges(flows);
  const uniqueByNorstrom = cumulative.startsNegative && cumulative.changes === 1 && cumulative.endsPositive;
  const reversed = reversedNorstrom(flows);
  const uniqueByReversed = !uniqueByNorstrom && reversed.holds;
  const out = {
    rate: null,
    refusalReason: null,
    signChanges,
    cumulativeSignChanges: cumulative.changes,
    reversedCumulativeSignChanges: reversed.changes,
    sumOfFlowsCents: cumulative.sum,
    uniquenessBasis: signChanges === 1 ? 'descartes' : (uniqueByNorstrom ? 'norstrom' : (uniqueByReversed ? 'norstrom-reversed' : null)),
  };
  if (signChanges === 0) {
    out.refusalReason = `the ${label} cash flows never change sign, so there is no rate at which they break even and no IRR exists.`;
    return out;
  }
  if (out.uniquenessBasis === null) {
    const shape = `the ${label} cash flows change sign ${signChanges} times, the cumulative balance crosses zero ` +
      `${cumulative.changes} time(s) and the time-reversed balance ${reversed.changes} time(s)`;
    if (cumulative.sum < 0) {
      out.refusalReason = `${shape}. The investment returned less cash than it took in (the flows sum to ` +
        `${fromCents(cumulative.sum).toFixed(2)}), so any rate that fits is negative, but neither Norstrom's criterion nor its ` +
        'time-reversed mirror certifies that only one exists, so no uniqueness proof is available and no rate is reported; ' +
        'the terminal equity comparison stands on its own.';
    } else if (cumulative.sum === 0) {
      out.refusalReason = `${shape}. The flows sum to exactly zero, so 0% is a rate at which they break even, but no uniqueness ` +
        'proof is available and no rate is reported; the terminal equity comparison stands on its own.';
    } else {
      out.refusalReason = `${shape}, so no criterion certifies a single root and more than one IRR can exist; no single rate ` +
        'is the answer and the terminal equity comparison stands on its own.';
    }
    return out;
  }
  try {
    // Each criterion vouches for one half-line only, so the search is confined
    // to it: under Norstrom the unique root is positive and a negative root
    // found instead would be a second one; under the mirror the unique root is
    // in (-1, 0) and the search stops at zero for the same reason.
    if (signChanges === 1) out.rate = irr(flows, { guess });
    else if (uniqueByNorstrom) out.rate = irr(flows, { guess: Math.abs(guess), allowMultipleRoots: true, lo: 0 });
    else out.rate = irr(flows, { guess: -Math.abs(guess), allowMultipleRoots: true, lo: -0.9999, hi: 0 });
  } catch (err) {
    if (err instanceof NoSolutionError) out.refusalReason = err.message;
    else throw err;
  }
  return out;
}

function cpiFactorAt(inflation, years) {
  return Math.pow(1 + inflation, years);
}

/**
 * The taxpayer's age in plan year y: it advances one year per plan year, the
 * same convention invest.js uses, so the secondary and tertiary rebates step
 * in during the hold when the person turns 65 or 75. Year 1 is at today's
 * age; the sale, in year holdYears, is at age + holdYears - 1. A flat-rate
 * taxpayer has no age and none is needed.
 */
function ageInYear(taxpayer, y) {
  return taxpayer.basis === TAX_BASIS.TABLES ? taxpayer.age + (y - 1) : null;
}

/** The nominal-monthly quote a tagged bond rate implies, for the NCA ceiling test. */
function nominalMonthlyOf(rate) {
  if (rate.basis === BASIS_NOMINAL && rate.compoundsPerYear === 12) return rate.value;
  return nominalFromEffective(toEffectiveAnnual(rate), 12);
}

function validateBuyToLetInput(input) {
  const {
    priceCents, depositCents, purchaseType, transferCostsCents, bondCostsCents, improvementsCents = 0,
    bond, serviceFeeMonthlyCents = 0, rent, costs, growth, holdYears, sale, lossTreatment, letting,
    allowances, taxpayer, settlement, inflation, taxData, propertyTaxData,
  } = input;

  if ('primaryResidence' in input) {
    throw new PropertyRefusal(
      'primaryResidence is not an input here. This is an investment model; the owner-occupied buy-vs-rent question is a ' +
      'different engine (the sibling project) and a let property gets no primary-residence relief.',
      { primaryResidence: input.primaryResidence }
    );
  }
  requireWholeYears(holdYears, 'holdYears', MAX_HOLD_YEARS);
  requireFinite(inflation, 'inflation');
  if (inflation <= -1) throw new PropertyRefusal('inflation must be above -100%.', { inflation });
  requireEnum(settlement, 'settlement', SETTLEMENT);
  requireEnum(lossTreatment, 'lossTreatment', LOSS_TREATMENT);
  taxpayerOf(taxpayer);
  // Age advances one year per plan year (year y is assessed at age + y - 1,
  // the same convention invest.js uses), so the age at sale must still be a
  // person's age or satax would refuse it mid-run with a less useful reason.
  if (taxpayer.basis === TAX_BASIS.TABLES && taxpayer.age + holdYears - 1 > 120) {
    throw new PropertyRefusal(
      `An age of ${taxpayer.age} held for ${holdYears} years is assessed at ${taxpayer.age + holdYears - 1} in the sale year, ` +
      'which is not a person. Shorten the hold.',
      { age: taxpayer.age, holdYears }
    );
  }
  requireTagged(growth, 'growth');

  const dutySection = section(propertyTaxData, 'transferDuty', 'property tax data');
  const acquisition = acquisitionCosts({
    priceCents, depositCents, purchaseType, transferCostsCents, bondCostsCents, improvementsCents,
    brackets: dutySection.brackets,
    vatTransactionsExempt: dutySection.vatTransactionsExempt,
  });
  const geared = acquisition.bondPrincipalCents > 0;
  if (geared && (bond === null || bond === undefined)) {
    throw new PropertyRefusal(
      `The deposit of ${fromCents(depositCents).toFixed(2)} leaves ${fromCents(acquisition.bondPrincipalCents).toFixed(2)} to borrow, ` +
      'but no bond was given. Supply bond: { annualRate, termYears } or set the deposit equal to the price for a cash purchase.',
      { bondPrincipalCents: acquisition.bondPrincipalCents }
    );
  }
  if (!geared && bond !== null && bond !== undefined) {
    throw new PropertyRefusal('This is a cash purchase (deposit equals price); a bond was given but there is nothing to borrow. Pass bond: null.', {});
  }
  if (geared && input.serviceFeeMonthlyCents === undefined) {
    throw new PropertyRefusal(
      'serviceFeeMonthlyCents must be given on a bonded purchase: the monthly bond service fee is a real, regulated ' +
      'holding cost (nca.monthlyServiceFeeCap is the cap and the usual default). Pass 0 only if the lender waives it.',
      { bondPrincipalCents: acquisition.bondPrincipalCents }
    );
  }
  requireIntCents(serviceFeeMonthlyCents, 'serviceFeeMonthlyCents');
  if (!geared && serviceFeeMonthlyCents > 0) {
    throw new PropertyRefusal('A cash purchase has no bond and so no monthly bond service fee; set serviceFeeMonthlyCents to 0.', { serviceFeeMonthlyCents });
  }
  const nca = section(propertyTaxData, 'nca', 'property tax data');
  if (geared) {
    if (bond === null || typeof bond !== 'object') throw new PropertyRefusal('bond must be { annualRate, termYears }.', { got: bond });
    requireTagged(bond.annualRate, 'bond.annualRate');
    requireWholeYears(bond.termYears, 'bond.termYears', MAX_BOND_YEARS);
    const ceiling = num(section(propertyTaxData, 'rates', 'property tax data').repo, 'rates.repo') + num(nca.mortgageMaxSpreadOverRepo, 'nca.mortgageMaxSpreadOverRepo');
    const quoted = nominalMonthlyOf(bond.annualRate);
    if (quoted > ceiling + 1e-12) {
      throw new PropertyRefusal(
        `A bond rate of ${(quoted * 100).toFixed(2)}% (nominal, compounded monthly) is above the NCA ceiling for a mortgage ` +
        `of repo + ${(num(nca.mortgageMaxSpreadOverRepo, 'nca.mortgageMaxSpreadOverRepo') * 100).toFixed(2)} points = ${(ceiling * 100).toFixed(2)}%. ` +
        'No lender may charge it, so the answer would describe a loan that cannot exist.',
        { quoted, ceiling }
      );
    }
    if (quoted <= -1) throw new PropertyRefusal('The bond rate implies a periodic rate of -100% or worse.', { quoted });
  }

  if (rent === null || typeof rent !== 'object') throw new PropertyRefusal('rent must be { monthlyCents, escalation, vacancyFraction }.', { got: rent });
  requireIntCents(rent.monthlyCents, 'rent.monthlyCents');
  requireFinite(rent.escalation, 'rent.escalation');
  if (rent.escalation <= -1) throw new PropertyRefusal('rent.escalation must be above -100%.', { got: rent.escalation });
  requireFraction(rent.vacancyFraction, 'rent.vacancyFraction', { maxExclusive: true });

  if (costs === null || typeof costs !== 'object') throw new PropertyRefusal('costs must be given.', { got: costs });
  requireFraction(costs.maintenanceFractionOfRent, 'costs.maintenanceFractionOfRent');
  requireFraction(costs.managementFractionOfRent, 'costs.managementFractionOfRent');
  requireBoolean(costs.vatOnManagement, 'costs.vatOnManagement');
  requireIntCents(costs.leviesMonthlyCents, 'costs.leviesMonthlyCents');
  requireIntCents(costs.ratesMonthlyCents, 'costs.ratesMonthlyCents');
  requireIntCents(costs.insuranceMonthlyCents, 'costs.insuranceMonthlyCents');
  requireFinite(costs.escalation, 'costs.escalation');
  if (costs.escalation <= -1) throw new PropertyRefusal('costs.escalation must be above -100%.', { got: costs.escalation });

  if (sale === null || typeof sale !== 'object') throw new PropertyRefusal('sale must be { agentCommissionFraction, vatOnCommission, otherSellingCostsCents }.', { got: sale });
  requireFraction(sale.agentCommissionFraction, 'sale.agentCommissionFraction');
  requireBoolean(sale.vatOnCommission, 'sale.vatOnCommission');
  requireIntCents(sale.otherSellingCostsCents, 'sale.otherSellingCostsCents');

  if (allowances === null || typeof allowances !== 'object') throw new PropertyRefusal('allowances must be { cgtExclusionShare }.', { got: allowances });
  requireFraction(allowances.cgtExclusionShare, 'allowances.cgtExclusionShare');

  // Section 20A. The gate and the suspect-trade test are decided once, up
  // front, because both are facts about the taxpayer, not about a year.
  const s20a = section(propertyTaxData, 's20a', 'property tax data');
  const ringFencedMode = lossTreatment !== LOSS_TREATMENT.OFFSET;
  const gateOn = flag(s20a.topBracketIncomeGate, 's20a.topBracketIncomeGate') === 1;
  const topBracketFrom = num(s20a.topBracketFrom, 's20a.topBracketFrom');
  const gateNote = 'the section 20A(2) top-bracket gate is UNVERIFIED law: it was read only in a 2010 SARS guide and a 2025 proposal to tighten s20A was not checked. Set s20a.topBracketIncomeGate to 0 to run without it.';
  if (ringFencedMode && gateOn) {
    if (taxpayer.basis === TAX_BASIS.FLAT) {
      throw new PropertyRefusal(
        'Ring-fencing under section 20A applies only where taxable income reaches the top marginal bracket, and a flat-rate ' +
        `taxpayer has no taxable income to test. Use the tables basis, or choose '${LOSS_TREATMENT.OFFSET}'. Note ${gateNote}`,
        { lossTreatment, basis: taxpayer.basis }
      );
    }
    if (taxpayer.taxableIncome < topBracketFrom) {
      throw new PropertyRefusal(
        `A taxable income of ${taxpayer.taxableIncome.toFixed(2)} is below the top marginal bracket, which starts at ` +
        `${topBracketFrom.toFixed(2)}, so under the section 20A(2) opening words no rental loss can be ring-fenced: ` +
        `every loss is set off against other income. Run with '${LOSS_TREATMENT.OFFSET}'. Note ${gateNote}`,
        { taxableIncome: taxpayer.taxableIncome, topBracketFrom, lossTreatment }
      );
    }
  }
  // The suspect-trade test is the whole of s20A(2)(b)(iii): residential
  // letting is a suspect trade UNLESS at least residentialLettingUnrelatedUseThreshold
  // of the accommodation is used by non-relatives for at least
  // residentialLettingMinShareOfYear of the year. Both halves are inputs;
  // failing either makes the trade suspect.
  let unrelatedUseShare = null;
  let unrelatedUseShareOfYear = null;
  let suspectTrade = null;
  const threshold = num(s20a.residentialLettingUnrelatedUseThreshold, 's20a.residentialLettingUnrelatedUseThreshold');
  const minShareOfYear = num(s20a.residentialLettingMinShareOfYear, 's20a.residentialLettingMinShareOfYear');
  const readLetting = () => {
    unrelatedUseShare = requireFraction(letting.unrelatedUseShare, 'letting.unrelatedUseShare');
    unrelatedUseShareOfYear = requireFraction(letting.unrelatedUseShareOfYear, 'letting.unrelatedUseShareOfYear');
    suspectTrade = unrelatedUseShare < threshold || unrelatedUseShareOfYear < minShareOfYear;
  };
  const describeLetting = () => `${(unrelatedUseShare * 100).toFixed(0)}% of the accommodation used by non-relatives for ` +
    `${(unrelatedUseShareOfYear * 100).toFixed(0)}% of the year (the law asks at least ${(threshold * 100).toFixed(0)}% for at least ` +
    `${(minShareOfYear * 100).toFixed(0)}% of the year)`;
  if (!ringFencedMode && letting !== null && letting !== undefined) {
    // Optional under OFFSET: read only so a let to relatives can be warned about.
    if (typeof letting !== 'object') throw new PropertyRefusal('letting must be { unrelatedUseShare, unrelatedUseShareOfYear }.', { got: letting });
    readLetting();
  }
  if (ringFencedMode) {
    if (letting === null || typeof letting !== 'object') {
      throw new PropertyRefusal(
        'letting: { unrelatedUseShare, unrelatedUseShareOfYear } is needed for a ring-fenced mode: the share of the accommodation ' +
        'used by people who are not your relatives, and the share of the year that holds, decide whether the letting is a ' +
        'suspect trade (ring-fenced from the first loss year) or an arm\'s-length one (ring-fenced only after the loss-year count).',
        { got: letting }
      );
    }
    readLetting();
    if (suspectTrade && lossTreatment === LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED) {
      throw new PropertyRefusal(
        `With ${describeLetting()}, letting is a suspect trade under s20A(2)(b)(iii) and is ring-fenceable from the FIRST loss year. ` +
        `'${LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED}' would understate that; use '${LOSS_TREATMENT.RING_FENCED_FROM_START}'.`,
        { unrelatedUseShare, unrelatedUseShareOfYear, threshold, minShareOfYear }
      );
    }
    if (!suspectTrade && lossTreatment === LOSS_TREATMENT.RING_FENCED_FROM_START) {
      throw new PropertyRefusal(
        `With ${describeLetting()} an arm's-length let is NOT a suspect trade, so losses are not ring-fenced from the start; they are ` +
        `ring-fenced only once the loss-year count is met. Use '${LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED}'.`,
        { unrelatedUseShare, unrelatedUseShareOfYear, threshold, minShareOfYear }
      );
    }
  }

  return { acquisition, geared, unrelatedUseShare, unrelatedUseShareOfYear, suspectTrade, gateOn, topBracketFrom, gateNote };
}

/**
 * The buy-to-let model: a monthly integer-cent loop for `holdYears` years.
 *
 * Inputs (every one explicit; see validateBuyToLetInput for what is refused):
 *   priceCents, depositCents, purchaseType, transferCostsCents, bondCostsCents,
 *   improvementsCents = 0,
 *   bond: { annualRate: tagged, termYears } | null (null only on a cash purchase),
 *   serviceFeeMonthlyCents: the regulated monthly bond service fee, deductible,
 *       NOT escalated (it is a cap, not a price), 0 on a cash purchase,
 *   rent: { monthlyCents, escalation, vacancyFraction },
 *   costs: { maintenanceFractionOfRent, managementFractionOfRent, vatOnManagement,
 *            leviesMonthlyCents, ratesMonthlyCents, insuranceMonthlyCents, escalation },
 *   growth: tagged annualEffective, holdYears,
 *   sale: { agentCommissionFraction, vatOnCommission, otherSellingCostsCents },
 *   lossTreatment, letting: { unrelatedUseShare, unrelatedUseShareOfYear }
 *       (required in a ring-fenced mode, optional under OFFSET where it only
 *       drives a warning; both halves of the s20A(2)(b)(iii) test),
 *   allowances: { cgtExclusionShare },
 *   taxpayer: { basis: 'tables', taxableIncome, age } | { basis: 'flat', rate },
 *       a NATURAL PERSON always (an optional entity: 'natural_person' may say
 *       so; any other entity is refused by name),
 *   settlement, inflation, taxData (satax bundle), propertyTaxData (this
 *   module's bundle).
 *
 * Conventions that change the answer, stated:
 *  - Rent steps once a year at rent.escalation; vacancy is an expected-value
 *    haircut on every month (an average, not a modelled empty month).
 *  - Maintenance and management are fractions of rent COLLECTED; levies, rates
 *    and insurance step once a year at costs.escalation (CPI, not rent).
 *  - Only bond INTEREST is deductible, read from the same cent-exact schedule
 *    the debt calculators use, on the level monthly basis (the bank accrues
 *    daily, which costs slightly more: basis.isApproximationOfDailyAccrual).
 *  - Tax is assessed per plan year (plan year = tax year, a named convention)
 *    at the age the taxpayer has reached in that year (age + y - 1; the sale
 *    at age + holdYears - 1), and settled per `settlement`. Under the indexed-brackets convention the
 *    taxable amount is deflated to today's money, taxed on this year's table
 *    against `taxpayer.taxableIncome` (today's money), and the tax reinflated.
 *  - CGT at sale stacks on top of the sale year's assessed rental result.
 */
export function buyToLet(input) {
  const {
    bond, serviceFeeMonthlyCents = 0, rent, costs, growth, holdYears, sale, lossTreatment,
    allowances, taxpayer, settlement, inflation, taxData, propertyTaxData,
  } = input;
  const v = validateBuyToLetInput(input);
  const { acquisition, geared } = v;
  const s20a = section(propertyTaxData, 's20a', 'property tax data');
  const vatRate = num(section(propertyTaxData, 'vat', 'property tax data').standardRate, 'vat.standardRate');
  const indexed = flag(section(propertyTaxData, 'indexing', 'property tax data').bracketsIndexedToCpi, 'assumption.tax.bracketsIndexedToCpi') === 1;
  const lagMonths = num(section(propertyTaxData, 'settlement', 'property tax data').refundLagMonths, 'assumption.tax.refundLagMonths');
  const months = holdYears * 12;
  const growthEff = toEffectiveAnnual(growth);
  const warnings = [];
  const notes = [];

  // -- the bond ------------------------------------------------------------
  let schedule = null;
  let bondRows = [];
  if (geared) {
    schedule = amortisationSchedule({
      principal: fromCents(acquisition.bondPrincipalCents),
      annualRate: bond.annualRate,
      paymentsPerYear: 12,
      n: bond.termYears * 12,
      timing: ARREAR,
      dayCountBasis: DAY_COUNT.LEVEL_PERIODIC,
    });
    bondRows = schedule.rows;
  }
  const bondRow = (m) => (m <= bondRows.length ? bondRows[m - 1] : null);
  const bondBalanceAfter = (m) => {
    const r = bondRow(m);
    if (r) return r.closingCents;
    return 0;
  };

  // -- the loop ------------------------------------------------------------
  const flows = new Array(months + 1).fill(0);      // investor's monthly cash flows, sale included
  const runningFlows = new Array(months + 1).fill(0); // the same without the sale — the mirror
  flows[0] = -acquisition.cashAtPurchaseCents;
  runningFlows[0] = flows[0];

  const years = [];
  const lossYearFlags = [];
  let carriedLoss = 0; // ring-fenced balance, cents, always >= 0
  let totalInterest = 0;
  let totalServiceFees = 0;
  let totalRentalTax = 0;
  let taxSettledAtSaleCount = 0;

  const settleMonthFor = (y) => (settlement === SETTLEMENT.IN_YEAR ? 12 * y : Math.min(12 * y + lagMonths, months));

  for (let y = 1; y <= holdYears; y++) {
    const rentMonthly = roundCents(rent.monthlyCents * Math.pow(1 + rent.escalation, y - 1));
    const costFactor = Math.pow(1 + costs.escalation, y - 1);
    const leviesMonthly = roundCents(costs.leviesMonthlyCents * costFactor);
    const ratesMonthly = roundCents(costs.ratesMonthlyCents * costFactor);
    const insuranceMonthly = roundCents(costs.insuranceMonthlyCents * costFactor);

    const row = {
      year: y,
      rentGrossCents: 0, vacancyHaircutCents: 0, rentCollectedCents: 0,
      maintenanceCents: 0, managementCents: 0, managementVatCents: 0,
      leviesCents: 0, ratesCents: 0, insuranceCents: 0, serviceFeeCents: 0,
      interestCents: 0, capitalRepaidCents: 0, instalmentsCents: 0,
      cashBeforeTaxCents: 0,
    };

    for (let k = 1; k <= 12; k++) {
      const m = 12 * (y - 1) + k;
      const haircut = roundCents(rentMonthly * rent.vacancyFraction);
      const collected = rentMonthly - haircut;
      const maintenance = roundCents(collected * costs.maintenanceFractionOfRent);
      const management = roundCents(collected * costs.managementFractionOfRent);
      const managementVat = costs.vatOnManagement ? roundCents(management * vatRate) : 0;
      const br = bondRow(m);
      const interest = br ? br.interestCents : 0;
      const instalment = br ? br.paymentTotalCents : 0;
      const serviceFee = br ? serviceFeeMonthlyCents : 0;
      const cashBeforeTax = collected - maintenance - management - managementVat
        - leviesMonthly - ratesMonthly - insuranceMonthly - instalment - serviceFee;

      row.rentGrossCents += rentMonthly;
      row.vacancyHaircutCents += haircut;
      row.rentCollectedCents += collected;
      row.maintenanceCents += maintenance;
      row.managementCents += management;
      row.managementVatCents += managementVat;
      row.leviesCents += leviesMonthly;
      row.ratesCents += ratesMonthly;
      row.insuranceCents += insuranceMonthly;
      row.serviceFeeCents += serviceFee;
      row.interestCents += interest;
      row.capitalRepaidCents += instalment - interest;
      row.instalmentsCents += instalment;
      row.cashBeforeTaxCents += cashBeforeTax;
      flows[m] += cashBeforeTax;
      runningFlows[m] += cashBeforeTax;
    }

    // -- the year's tax ----------------------------------------------------
    const deductibleCents = row.maintenanceCents + row.managementCents + row.managementVatCents
      + row.leviesCents + row.ratesCents + row.insuranceCents + row.serviceFeeCents + row.interestCents;
    const taxableBeforeCarry = row.rentCollectedCents - deductibleCents;
    const isLossYear = taxableBeforeCarry < 0;
    lossYearFlags.push(isLossYear);

    let ringFenced = false;
    let lossYearsInWindow = null;
    let assessedCents; // what is added to (or, negative, set off against) the year's other income
    const lossCarriedInCents = carriedLoss;
    if (!isLossYear) {
      const used = Math.min(carriedLoss, taxableBeforeCarry);
      assessedCents = taxableBeforeCarry - used;
      carriedLoss -= used;
    } else if (lossTreatment === LOSS_TREATMENT.OFFSET) {
      assessedCents = taxableBeforeCarry;
    } else {
      if (lossTreatment === LOSS_TREATMENT.RING_FENCED_FROM_START) {
        ringFenced = true;
      } else {
        const t = s20aTriggered({
          lossYearFlags,
          lossYearsRequired: num(s20a.lossYearsRequired, 's20a.lossYearsRequired'),
          lossWindowYears: num(s20a.lossWindowYears, 's20a.lossWindowYears'),
        });
        ringFenced = t.triggered;
        lossYearsInWindow = t.lossYearsInWindow;
      }
      if (ringFenced) {
        carriedLoss += -taxableBeforeCarry;
        assessedCents = 0;
      } else {
        assessedCents = taxableBeforeCarry;
      }
    }

    const cpiFactor = cpiFactorAt(inflation, y);
    let taxCents;
    if (taxpayer.basis === TAX_BASIS.FLAT) {
      taxCents = roundCents(assessedCents * taxpayer.rate);
    } else {
      const extra = fromCents(assessedCents) / (indexed ? cpiFactor : 1);
      if (taxpayer.taxableIncome + extra < 0) {
        throw new PropertyRefusal(
          `In year ${y} the rental loss of ${fromCents(-assessedCents).toFixed(2)}` +
          `${indexed ? ` (${(-extra).toFixed(2)} in today's money)` : ''} exceeds the taxable income of ` +
          `${taxpayer.taxableIncome.toFixed(2)} it would be set off against, which leaves an assessed loss. This tool ` +
          'does not model an assessed loss; reduce the gearing, raise the rent, or choose a ring-fenced treatment.',
          { year: y, lossCents: -assessedCents, taxableIncome: taxpayer.taxableIncome }
        );
      }
      let delta;
      try {
        delta = taxDelta({ income: taxpayer.taxableIncome, extra, age: ageInYear(taxpayer, y), taxData });
      } catch (err) {
        if (err instanceof TaxRefusal) throw new PropertyRefusal(`Year ${y}: ${err.reason}`, { year: y, cause: err.detail });
        throw err;
      }
      taxCents = roundCents(delta.deltaCents * (indexed ? cpiFactor : 1));
    }
    totalRentalTax += taxCents;
    totalInterest += row.interestCents;
    totalServiceFees += row.serviceFeeCents;

    const settleMonth = settleMonthFor(y);
    if (settlement === SETTLEMENT.LAGGED && 12 * y + lagMonths > months) taxSettledAtSaleCount += 1;
    flows[settleMonth] -= taxCents;
    runningFlows[settleMonth] -= taxCents;

    const propertyValueCents = roundCents(acquisition.priceCents * Math.pow(1 + growthEff, y));
    const bondBalanceCents = bondBalanceAfter(12 * y);
    const equityCents = propertyValueCents - bondBalanceCents;

    years.push({
      ...row,
      deductibleExpensesCents: deductibleCents,
      taxableBeforeCarryCents: taxableBeforeCarry,
      lossYear: isLossYear,
      ringFenced,
      lossYearsInWindow,
      lossCarriedInCents,
      lossCarriedOutCents: carriedLoss,
      assessedRentalCents: assessedCents,
      taxAssessedCents: taxCents,
      taxSettledMonth: settleMonth,
      taxSettledCents: 0, // filled below once every year's settlement month is known
      cashAfterTaxCents: 0,
      propertyValueCents,
      bondBalanceCents,
      equityCents,
      equityTodaysMoneyCents: roundCents(equityCents / cpiFactor),
      cpiFactor,
    });
  }

  // Settlements can land in a later year than they were assessed for; book
  // each to the year it actually lands in so the cash identity holds per row.
  for (const yr of years) {
    const landsInYear = Math.ceil(yr.taxSettledMonth / 12);
    years[landsInYear - 1].taxSettledCents += yr.taxAssessedCents;
  }
  for (const yr of years) yr.cashAfterTaxCents = yr.cashBeforeTaxCents - yr.taxSettledCents;

  // -- the sale --------------------------------------------------------------
  const last = years[years.length - 1];
  const saleBlock = settleSale({
    salePriceCents: last.propertyValueCents,
    bondBalanceCents: last.bondBalanceCents,
    saleYearAssessedCents: last.assessedRentalCents,
    cpiFactor: last.cpiFactor,
    saleYear: holdYears,
    acquisition, sale, allowances, taxpayer, indexed, vatRate, taxData, propertyTaxData,
  });
  flows[months] += saleBlock.netProceedsCents;

  // -- investor cash flows, IRR --------------------------------------------
  const annualCents = [flows[0]];
  for (let y = 1; y <= holdYears; y++) {
    let s = 0;
    for (let k = 1; k <= 12; k++) s += flows[12 * (y - 1) + k];
    annualCents.push(s);
  }
  const irrBlock = uniqueIrr(flows, 0.005, 'monthly');
  if (irrBlock.rate !== null) {
    irrBlock.monthly = irrBlock.rate;
    irrBlock.nominalAnnualEffective = Math.pow(1 + irrBlock.rate, 12) - 1;
    irrBlock.realAnnualEffective = realFromNominal(irrBlock.nominalAnnualEffective, inflation);
  } else {
    irrBlock.monthly = null;
    irrBlock.nominalAnnualEffective = null;
    irrBlock.realAnnualEffective = null;
  }
  delete irrBlock.rate;
  const signChanges = irrBlock.signChanges;
  // The annual vector's own IRR, for display beside the monthly one: it
  // treats every month's shortfall as paid at year-end, which flatters.
  const annualIrr = uniqueIrr(annualCents, 0.05, 'annual');
  const irrOnAnnualFlows = annualIrr.rate === null ? null : {
    nominalAnnualEffective: annualIrr.rate,
    uniquenessBasis: annualIrr.uniquenessBasis,
    note: 'IRR of the year-end sums, for display only: it treats every month\'s shortfall as paid at year-end, which flatters a geared return.',
  };

  const fundedShortfallsCents = -runningFlows.slice(1).filter((c) => c < 0).reduce((a, b) => a + b, 0);
  const cashInCents = acquisition.cashAtPurchaseCents + fundedShortfallsCents;
  const cashOutCents = runningFlows.slice(1).filter((c) => c > 0).reduce((a, b) => a + b, 0) + saleBlock.netProceedsCents;
  const monthlyInflation = perPeriod(annualEffective(inflation), 12);

  // -- reconciliation ----------------------------------------------------------
  const exact = years.every((yr) =>
    yr.rentCollectedCents - (yr.maintenanceCents + yr.managementCents + yr.managementVatCents + yr.leviesCents + yr.ratesCents + yr.insuranceCents)
      - yr.instalmentsCents - yr.serviceFeeCents === yr.cashBeforeTaxCents
    && yr.cashBeforeTaxCents - yr.taxSettledCents === yr.cashAfterTaxCents
    && yr.propertyValueCents - yr.bondBalanceCents === yr.equityCents
    && yr.rentGrossCents - yr.vacancyHaircutCents === yr.rentCollectedCents
    && yr.instalmentsCents === yr.interestCents + yr.capitalRepaidCents)
    && years.reduce((s, yr) => s + yr.cashAfterTaxCents, 0) + flows[0] + saleBlock.netProceedsCents === flows.reduce((a, b) => a + b, 0)
    && sumCents(annualCents) === sumCents(flows);

  // -- the unlevered twin ------------------------------------------------------
  let unlevered = null;
  if (input.unleveredTwin !== false) {
    const twin = geared
      ? buyToLet({
        ...input,
        depositCents: acquisition.priceCents,
        bondCostsCents: 0,
        bond: null,
        serviceFeeMonthlyCents: 0,
        unleveredTwin: false,
      })
      : null;
    const src = twin ?? { irr: irrBlock, terminalEquity: { todaysMoneyCents: saleBlock.netProceedsTodaysMoneyCents, nominalCents: saleBlock.netProceedsCents } };
    unlevered = {
      irrNominalAnnualEffective: src.irr.nominalAnnualEffective,
      irrRealAnnualEffective: src.irr.realAnnualEffective,
      irrRefusalReason: src.irr.refusalReason,
      terminalEquityTodaysMoneyCents: src.terminalEquity.todaysMoneyCents,
      terminalEquityNominalCents: src.terminalEquity.nominalCents,
      sameAsGeared: !geared,
    };
  }

  if (carriedLoss > 0) {
    notes.push(`A ring-fenced loss of ${fromCents(carriedLoss).toFixed(2)} is still unused at sale. It is carried forward against future income from this property only, and there is none, so it is reported and not credited.`);
  }
  if (lossTreatment === LOSS_TREATMENT.OFFSET && v.suspectTrade === true) {
    warnings.push('Letting to relatives (or for less than the required share of the year) is a suspect trade under section 20A(2)(b)(iii); offsetting its losses relies on the s20A(3) "reasonable prospect of profit" escape, which is a judgement this tool does not make.');
  }
  // Under OFFSET the arm's-length count still runs in the background: where
  // the gate lets s20A(2)(a) reach this taxpayer and the count is met, the
  // refund credited from that year on rests on the s20A(3) escape this tool
  // does not judge. Say so; the ring-fenced mode is the conservative reading.
  if (lossTreatment === LOSS_TREATMENT.OFFSET && v.suspectTrade !== true) {
    const reachable = !v.gateOn || (taxpayer.basis === TAX_BASIS.TABLES && taxpayer.taxableIncome >= v.topBracketFrom);
    if (reachable) {
      const required = num(s20a.lossYearsRequired, 's20a.lossYearsRequired');
      const window = num(s20a.lossWindowYears, 's20a.lossWindowYears');
      let firstTriggerYear = null;
      for (let y = 1; y <= holdYears && firstTriggerYear === null; y++) {
        if (lossYearFlags[y - 1] && s20aTriggered({ lossYearFlags: lossYearFlags.slice(0, y), lossYearsRequired: required, lossWindowYears: window }).triggered) firstTriggerYear = y;
      }
      if (firstTriggerYear !== null) {
        warnings.push(
          `Section 20A(2)(a): the trade met the loss-year count in year ${firstTriggerYear} (${required} loss years in the ${window} ending with it)` +
          `${v.gateOn ? ' and your taxable income is at or above the top marginal bracket' : ' and the top-bracket gate is switched off'}, so from that year ` +
          `SARS could ring-fence the loss. Offsetting it, as this run does, relies on the s20A(3) "reasonable prospect of profit" escape, which is ` +
          `a judgement this tool does not make; '${LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED}' is the conservative reading.`
        );
      }
    }
  }
  if (lossTreatment !== LOSS_TREATMENT.OFFSET) {
    notes.push(`Section 20A(3)'s "reasonable prospect of profit" escape is not modelled, so a ring-fenced mode is the conservative reading; after ${num(s20a.automaticLossYears, 's20a.automaticLossYears')} loss years in ${num(s20a.automaticWindowYears, 's20a.automaticWindowYears')} the escape is unavailable in any case (s20A(4)).`);
    if (v.gateOn) notes.push(`The top-bracket gate was applied at ${v.topBracketFrom.toFixed(2)}; ${v.gateNote}`);
    else notes.push('The section 20A(2) top-bracket gate was switched off (s20a.topBracketIncomeGate = 0), so the loss-year count alone decides ring-fencing.');
  }
  if (taxSettledAtSaleCount > 0) {
    notes.push(`${taxSettledAtSaleCount} tax settlement(s) fall after the sale under the ${lagMonths}-month lag and are booked to the sale month so the comparison ends on one date.`);
  }
  if (geared && holdYears > bond.termYears) notes.push('The bond is repaid before the sale; later years carry no instalment, interest or service fee.');
  if (schedule) warnings.push(...schedule.warnings);
  notes.push('Vacancy is an expected-value haircut on every month\'s rent, not a modelled empty month; levies, rates and insurance continue through a vacancy.');
  notes.push('Only bond interest is deductible, never capital; the interest is the cent-exact level-monthly schedule\'s interest line. The bank accrues daily, which costs slightly more.');
  notes.push('The sale price is growth arithmetic on an assumption, not a valuation; nothing here knows what the property will sell for.');
  if (taxpayer.basis === TAX_BASIS.TABLES) {
    notes.push(`Age advances one year per plan year: year 1 is assessed at ${taxpayer.age} and the sale year at ${saleBlock.ageAtSale}, so the 65 and 75 rebates step in during the hold if the person reaches them.`);
  }
  notes.push(NATURAL_PERSON_NOTE);
  notes.push('Not modelled, each of which cuts the answer: a maintenance shock, a non-paying tenant, a special levy, a rate rise on a prime-linked bond (see the bond-rate stress), and the time spent managing it. Estate duty and executor\'s fees on the property in a deceased estate are not modelled either.');
  notes.push('Arithmetic on your assumptions, not a valuation, not a forecast, not advice.');

  return {
    headline: 'irr.realAnnualEffective',
    acquisition,
    bond: geared ? {
      principalCents: acquisition.bondPrincipalCents,
      instalmentCents: schedule.instalmentCents,
      periodicRate: schedule.quote.periodicRate,
      termMonths: bond.termYears * 12,
      basis: schedule.basis,
      balanceAtSaleCents: last.bondBalanceCents,
      monthsPaid: Math.min(months, bondRows.length),
      serviceFeeMonthlyCents,
    } : null,
    years,
    sale: saleBlock,
    investorCashflows: { annualCents, monthlyCents: flows, runningMonthlyCents: runningFlows, signChanges },
    irr: irrBlock,
    irrOnAnnualFlows,
    npvAtInflationCents: roundCents(npv(monthlyInflation, flows)),
    terminalEquity: { nominalCents: saleBlock.netProceedsCents, todaysMoneyCents: saleBlock.netProceedsTodaysMoneyCents },
    totals: {
      cashInCents, cashOutCents, fundedShortfallsCents,
      rentalTaxCents: totalRentalTax, cgtCents: saleBlock.cgt.taxCents,
      interestCents: totalInterest, serviceFeesCents: totalServiceFees,
    },
    gearing: {
      loanToValue: acquisition.loanToValue,
      // Terminal equity over EVERYTHING the investor put in — the cash at
      // purchase and every month's funded shortfall — not the deposit alone.
      equityMultiple: cashInCents > 0 ? saleBlock.netProceedsCents / cashInCents : null,
      equityMultipleBasis: 'net proceeds after bond, selling costs and CGT / (cash at purchase + every funded monthly shortfall), both nominal',
    },
    unlevered,
    lossUnusedAtSaleCents: carriedLoss,
    reconciliation: {
      identity: 'rentCollected - expenses - instalments - service fee === cashBeforeTax; cashBeforeTax - taxSettled === cashAfterTax; value - bond balance === equity; every row, integers; sum(annual) === sum(monthly)',
      exact,
    },
    basis: {
      bondRateQuoted: geared ? bond.annualRate : null,
      bondEffective: geared ? toEffectiveAnnual(bond.annualRate) : null,
      isApproximationOfDailyAccrual: geared,
      growthAnnualEffective: growthEff,
      rentEscalation: rent.escalation,
      costEscalation: costs.escalation,
      vacancyConvention: 'expected-value haircut on every month',
      taxBasis: taxpayer.basis,
      taxpayerEntity: TAXPAYER_ENTITY.NATURAL_PERSON,
      ageConvention: taxpayer.basis === TAX_BASIS.TABLES ? 'advances one year per plan year: year y at age + y - 1, the sale at age + holdYears - 1' : null,
      ageAtSale: saleBlock.ageAtSale,
      lossTreatment,
      unrelatedUseShare: v.unrelatedUseShare,
      unrelatedUseShareOfYear: v.unrelatedUseShareOfYear,
      suspectTrade: v.suspectTrade,
      s20aGateApplied: lossTreatment !== LOSS_TREATMENT.OFFSET && v.gateOn,
      s20aGateConfidence: 'unverified',
      settlement,
      refundLagMonths: settlement === SETTLEMENT.LAGGED ? lagMonths : 0,
      cgtExclusionShare: allowances.cgtExclusionShare,
      bracketsIndexedToCpi: indexed ? 1 : 0,
      planYearIsTaxYear: true,
      vatOnManagement: costs.vatOnManagement,
      vatOnCommission: sale.vatOnCommission,
      inflation,
      taxYear: propertyTaxData.taxYear ?? null,
      transferDutyPeriod: section(propertyTaxData, 'transferDuty', 'property tax data').period ?? null,
    },
    warnings,
    notes,
  };
}

/** The sale: commission plus VAT, other costs, CGT stacked on the sale year's rental result, the bond settled. */
function settleSale({ salePriceCents, bondBalanceCents, saleYearAssessedCents, cpiFactor, saleYear, acquisition, sale, allowances, taxpayer, indexed, vatRate, taxData, propertyTaxData }) {
  const commissionCents = roundCents(salePriceCents * sale.agentCommissionFraction);
  const vatOnCommissionCents = sale.vatOnCommission ? roundCents(commissionCents * vatRate) : 0;
  const sellingCostsCents = commissionCents + vatOnCommissionCents + sale.otherSellingCostsCents;
  // The gain stacks on the sale year's assessed rental result (in the money
  // the table is in), so both land in the brackets they would actually reach,
  // and it is assessed at the age the taxpayer has reached in the sale year.
  const stackedTaxpayer = taxpayer.basis === TAX_BASIS.TABLES
    ? { ...taxpayer, taxableIncome: Math.max(0, taxpayer.taxableIncome + fromCents(saleYearAssessedCents) / (indexed ? cpiFactor : 1)), age: ageInYear(taxpayer, saleYear) }
    : taxpayer;
  const cgt = saleCgt({
    proceedsCents: salePriceCents,
    sellingCostsCents,
    baseCostCents: acquisition.baseCostCents,
    improvementsCents: 0, // already inside acquisition.baseCostCents
    exclusionShare: allowances.cgtExclusionShare,
    primaryResidence: false,
    taxpayer: stackedTaxpayer,
    cpiFactor: indexed ? cpiFactor : 1,
    taxData,
    propertyTaxData,
  });
  const proceedsAfterCostsAndCgtCents = salePriceCents - sellingCostsCents - cgt.taxCents;
  const netProceedsCents = proceedsAfterCostsAndCgtCents - bondBalanceCents;
  return {
    priceCents: salePriceCents,
    commissionCents,
    vatOnCommissionCents,
    otherSellingCostsCents: sale.otherSellingCostsCents,
    sellingCostsCents,
    cgt,
    bondSettledCents: bondBalanceCents,
    shortfallToSettleBondCents: Math.max(0, -netProceedsCents),
    netProceedsCents,
    netProceedsTodaysMoneyCents: roundCents(netProceedsCents / cpiFactor),
    depositLost: netProceedsCents < acquisition.depositCents,
    equityWipedOut: netProceedsCents <= 0,
    cpiFactor,
    ageAtSale: ageInYear(taxpayer, saleYear),
  };
}

// ---------------------------------------------------------------------------
// Property against the mirrored portfolio
// ---------------------------------------------------------------------------

function runLeg(portfolioLeg, runningFlows) {
  const out = portfolioLeg(runningFlows.slice());
  if (out === null || typeof out !== 'object' || !Number.isSafeInteger(out.terminalTodaysMoneyCents)) {
    throw new PropertyRefusal(
      'portfolioLeg must return { terminalTodaysMoneyCents: integer cents } for the mirrored portfolio; got ' +
      `${JSON.stringify(out)}.`,
      { got: out }
    );
  }
  // Index 0 is the opening balance (the cash at purchase); the monthly
  // contributions and withdrawals are months 1..N.
  const openingCents = -runningFlows[0];
  const contributionsCents = -runningFlows.slice(1).filter((c) => c < 0).reduce((a, b) => a + b, 0);
  const withdrawalsCents = runningFlows.slice(1).filter((c) => c > 0).reduce((a, b) => a + b, 0);
  for (const [k, mine] of [['openingCents', openingCents], ['contributionsCents', contributionsCents], ['withdrawalsCents', withdrawalsCents]]) {
    if (out[k] !== undefined && out[k] !== mine) {
      throw new PropertyRefusal(
        `The mirrored portfolio reports ${k} of ${out[k]} but the property's cash flows imply ${mine}. The two legs are ` +
        'not receiving the same rands on the same dates, so the comparison would not be like-for-like.',
        { key: k, portfolio: out[k], property: mine }
      );
    }
  }
  return { ...out, mirror: { openingCents, contributionsCents, withdrawalsCents, months: runningFlows.length - 1 } };
}

/**
 * Geared property against an UNGEARED portfolio funded with the identical
 * rands: every month the property needs cash the portfolio receives it, every
 * month the property pays cash the portfolio pays it out, and the two
 * terminal after-tax values in today's money are the whole difference.
 *
 * `portfolioLeg(cashflowsCents) -> { terminalTodaysMoneyCents, ... }` is an
 * INJECTED dependency: the calculator wires invest.js's discretionaryAccount
 * to it. cashflowsCents[0] is the (negative) cash at purchase — the
 * portfolio's opening balance — and cashflowsCents[m] for m = 1..12N is the
 * month-m running flow after tax settlements, negative meaning the property
 * needed that cash (a contribution) and positive meaning it paid it out (a
 * withdrawal). The sale proceeds are NOT in it; the property's terminal value
 * is its net proceeds in today's money.
 *
 * `stress`: { priceFallFractions: number[] (non-empty), bondRateShock: number }
 * — the price fall moves ONLY the property's sale price (the portfolio is not
 * shocked, and the card must say so); the rate shock reruns the whole thing
 * with the bond rate up by that many points, portfolio re-mirrored.
 * `sensitivity`: { yieldSteps, growthSteps } in absolute points, default +/- 1
 * point, a grid of reruns over the two unverified inputs that dominate the
 * answer.
 */
export function propertyVsPortfolio(input) {
  const { portfolioLeg, stress, sensitivity = {} } = input;
  if (typeof portfolioLeg !== 'function') {
    throw new PropertyRefusal('portfolioLeg must be a function (cashflowsCents) -> { terminalTodaysMoneyCents }; the mirrored portfolio is injected, not imported.', { got: typeof portfolioLeg });
  }
  if (stress === null || typeof stress !== 'object' || !Array.isArray(stress.priceFallFractions) || stress.priceFallFractions.length === 0) {
    throw new PropertyRefusal('stress.priceFallFractions must be a non-empty list of fractions, e.g. [0.10, 0.20]: a geared answer without its price-fall stress hides what gearing does.', { got: stress });
  }
  for (const f of stress.priceFallFractions) requireFraction(f, 'stress.priceFallFractions[]', { maxExclusive: true });
  requireFinite(stress.bondRateShock, 'stress.bondRateShock');
  if (stress.bondRateShock < 0) throw new PropertyRefusal('stress.bondRateShock must be zero or positive points.', { got: stress.bondRateShock });
  const yieldSteps = sensitivity.yieldSteps ?? [-0.01, 0, 0.01];
  const growthSteps = sensitivity.growthSteps ?? [-0.01, 0, 0.01];
  for (const s of [...yieldSteps, ...growthSteps]) requireFinite(s, 'sensitivity step');

  const { portfolioLeg: _leg, stress: _stress, sensitivity: _sens, ...btl } = input;
  const property = buyToLet(btl);
  const portfolio = runLeg(portfolioLeg, property.investorCashflows.runningMonthlyCents);

  const propertyTerminal = property.terminalEquity.todaysMoneyCents;
  const portfolioTerminal = portfolio.terminalTodaysMoneyCents;

  // -- price-fall stress: only the sale moves ---------------------------------
  const last = property.years[property.years.length - 1];
  const vatRate = num(section(btl.propertyTaxData, 'vat', 'property tax data').standardRate, 'vat.standardRate');
  const indexed = flag(section(btl.propertyTaxData, 'indexing', 'property tax data').bracketsIndexedToCpi, 'assumption.tax.bracketsIndexedToCpi') === 1;
  const priceFall = stress.priceFallFractions.map((fall) => {
    const stressed = settleSale({
      salePriceCents: roundCents(last.propertyValueCents * (1 - fall)),
      bondBalanceCents: last.bondBalanceCents,
      saleYearAssessedCents: last.assessedRentalCents,
      cpiFactor: last.cpiFactor,
      saleYear: btl.holdYears,
      acquisition: property.acquisition,
      sale: btl.sale, allowances: btl.allowances, taxpayer: btl.taxpayer, indexed, vatRate,
      taxData: btl.taxData, propertyTaxData: btl.propertyTaxData,
    });
    return {
      fall,
      salePriceCents: stressed.priceCents,
      sellingCostsCents: stressed.sellingCostsCents,
      cgtCents: stressed.cgt.taxCents,
      assessedCapitalLossCents: stressed.cgt.assessedCapitalLossCents,
      bondSettledCents: stressed.bondSettledCents,
      netProceedsCents: stressed.netProceedsCents,
      terminalEquityTodaysMoneyCents: stressed.netProceedsTodaysMoneyCents,
      shortfallToSettleBondCents: stressed.shortfallToSettleBondCents,
      depositLost: stressed.depositLost,
      equityWipedOut: stressed.equityWipedOut,
      differenceVsPortfolioTodaysMoneyCents: stressed.netProceedsTodaysMoneyCents - portfolioTerminal,
    };
  });

  // -- bond-rate stress: rerun everything ---------------------------------------
  let bondRate = null;
  if (btl.bond && stress.bondRateShock > 0) {
    const shocked = btl.bond.annualRate.basis === BASIS_NOMINAL
      ? { ...btl.bond.annualRate, value: btl.bond.annualRate.value + stress.bondRateShock }
      : annualEffective(btl.bond.annualRate.value + stress.bondRateShock);
    try {
      const run = buyToLet({ ...btl, bond: { ...btl.bond, annualRate: shocked } });
      const leg = runLeg(portfolioLeg, run.investorCashflows.runningMonthlyCents);
      bondRate = {
        shock: stress.bondRateShock,
        instalmentCents: run.bond.instalmentCents,
        irrRealAnnualEffective: run.irr.realAnnualEffective,
        irrRefusalReason: run.irr.refusalReason,
        propertyTerminalTodaysMoneyCents: run.terminalEquity.todaysMoneyCents,
        portfolioTerminalTodaysMoneyCents: leg.terminalTodaysMoneyCents,
        differenceTodaysMoneyCents: run.terminalEquity.todaysMoneyCents - leg.terminalTodaysMoneyCents,
        refused: null,
      };
    } catch (err) {
      if (err instanceof PropertyRefusal) bondRate = { shock: stress.bondRateShock, refused: err.reason };
      else throw err;
    }
  }

  // -- yield x growth grid --------------------------------------------------------
  const baseGrossYield = (btl.rent.monthlyCents * 12) / btl.priceCents;
  const baseGrowth = toEffectiveAnnual(btl.growth);
  const grid = [];
  for (const dy of yieldSteps) {
    for (const dg of growthSteps) {
      const grossYield = baseGrossYield + dy;
      const growthValue = baseGrowth + dg;
      const cell = { grossYield, growth: growthValue, rentMonthlyCents: null, propertyTerminalTodaysMoneyCents: null, portfolioTerminalTodaysMoneyCents: null, differenceTodaysMoneyCents: null, irrRealAnnualEffective: null, refused: null };
      if (grossYield < 0 || growthValue <= -1) {
        cell.refused = 'outside the range the model accepts';
        grid.push(cell);
        continue;
      }
      const rentMonthlyCents = roundCents((btl.priceCents * grossYield) / 12);
      cell.rentMonthlyCents = rentMonthlyCents;
      try {
        const run = buyToLet({ ...btl, rent: { ...btl.rent, monthlyCents: rentMonthlyCents }, growth: annualEffective(growthValue) });
        const leg = runLeg(portfolioLeg, run.investorCashflows.runningMonthlyCents);
        cell.propertyTerminalTodaysMoneyCents = run.terminalEquity.todaysMoneyCents;
        cell.portfolioTerminalTodaysMoneyCents = leg.terminalTodaysMoneyCents;
        cell.differenceTodaysMoneyCents = cell.propertyTerminalTodaysMoneyCents - cell.portfolioTerminalTodaysMoneyCents;
        cell.irrRealAnnualEffective = run.irr.realAnnualEffective;
      } catch (err) {
        if (err instanceof PropertyRefusal) cell.refused = err.reason;
        else throw err;
      }
      grid.push(cell);
    }
  }

  return {
    headline: 'comparison.differenceTodaysMoneyCents',
    property,
    portfolio,
    comparison: {
      propertyTerminalTodaysMoneyCents: propertyTerminal,
      portfolioTerminalTodaysMoneyCents: portfolioTerminal,
      differenceTodaysMoneyCents: propertyTerminal - portfolioTerminal,
      cashFlowsIdentical: true,
      cashFlowsIdenticalBasis: 'the portfolio received exactly the cash at purchase and every month\'s shortfall, and paid out exactly every month\'s surplus, to the cent (asserted against the leg\'s own sums where it reports them)',
      gearing: {
        loanToValue: property.acquisition.loanToValue,
        equityMultiple: property.gearing.equityMultiple,
        equityMultipleBasis: property.gearing.equityMultipleBasis,
        fundedShortfallsCents: property.totals.fundedShortfallsCents,
        unleveredIrrReal: property.unlevered ? property.unlevered.irrRealAnnualEffective : null,
        gearedIrrReal: property.irr.realAnnualEffective,
      },
    },
    stress: { priceFall, bondRate },
    sensitivity: { baseGrossYield, baseGrowth, yieldSteps, growthSteps, grid },
    basis: {
      ...property.basis,
      framing: 'geared property against an ungeared portfolio',
      terminalDateMonth: btl.holdYears * 12,
    },
    notes: [
      'The difference is dominated by two UNVERIFIED inputs — the gross rental yield and the price growth — and by the portfolio return; a one-point move in either property input moves the answer by more than every tax item combined. The grid shows that.',
      'This is GEARED property against an UNGEARED portfolio: leverage is why the property can win and why it can lose everything. A geared portfolio is a different, riskier question this page does not answer.',
      'The price-fall stress moves only the property\'s sale price; the portfolio is not shocked, so the stressed difference is one-sided by construction.',
      'The two legs\' tax events are on the same plan-year calendar and settle on the same convention; the sale\'s CGT and the portfolio\'s terminal CGT both land at the terminal month.',
      'Liquidity, concentration in one asset, a non-paying tenant, a special levy and management time are not priced; each counts against the property. Estate duty and executor\'s fees on either leg are not modelled.',
      'Arithmetic on your assumptions, not advice.',
    ],
  };
}
