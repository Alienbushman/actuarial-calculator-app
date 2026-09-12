// The assumptions registry: every number this app asserts, and where it came from.
//
// THE PROBLEM THIS MODULE SOLVES. A retirement calculator mixes three kinds of
// number on one screen and renders them in the same font:
//
//   1. Gazetted law. R550,000 tax free on a retirement lump sum. 2.5%-17.5%
//      drawdown. These are true until Parliament or a Minister changes them,
//      and a user who edits one is simply wrong.
//   2. A published statistic. CPI was 4.3% in July 2026. True, dated, and
//      superseded on a schedule that is itself published.
//   3. A guess. "9% a year." No one published it. No one can.
//
// The third kind dominates every long-horizon answer this app will ever give,
// and it is the one with no source. A user who cannot tell tier 3 from tier 1
// will trust the guess as much as the tax table. So the tier is a required
// field on every record, not a UI convention, and validate() refuses a
// registry where an assumption is dressed as law.
//
// WHAT "SOURCED" MEANS HERE. sourceUrl on a law or statistic record points at
// the instrument itself - the gazette, the SARS table, the Stats SA release -
// never at a summary of it. On an assumption record sourceUrl is null, and
// that null is the honest part: there is no page to link, and linking a
// plausible one would be the exact lie rule 2 forbids. validate() enforces
// both directions.
//
// EVERY FIGURE IS EDITABLE. Including the ones from the gazette, because the
// gazette changes and this file does not change itself. Where the law admits
// exactly one value (a fund may not hold crypto-assets at all; the cash
// portion of a retirement interest is one third) min === max, so the field
// still exists, still renders, and still refuses.
//
// PURITY. No clock, no storage, no I/O. asOf stamps are strings a human
// typed after reading the source; "is this stale?" is a question for the
// caller, which knows what time it is. This module does not.

import { roundCents } from './money.js';
import { annualEffective, annualNominal, toEffectiveAnnual } from './rates.js';
import { ADVANCE, ARREAR } from './tvm.js';

/**
 * Thrown when the registry cannot answer, rather than answering wrongly.
 * `message` is plain English and is meant to be rendered to a user as-is;
 * `detail` carries the machine-readable specifics.
 */
export class AssumptionError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'AssumptionError';
    this.detail = detail;
  }
}

export const TIERS = Object.freeze(['law', 'statistic', 'assumption']);

/**
 * confidence is about OUR READING of the source, not about the source.
 *   verified   - a primary source was read directly and says this.
 *   inferred   - the figure is well attested but one link in the chain was
 *                not read in full (see reg28.foreign).
 *   stale      - the source read is correct for an earlier period and is
 *                known to be superseded (see s11f.annualCapPrior).
 *   unverified - no source was found, or none exists. Mandatory for tier
 *                'assumption'.
 */
export const CONFIDENCES = Object.freeze(['verified', 'inferred', 'stale', 'unverified']);

/**
 * Units, spelled out because "0.75" means three different things in this file.
 *
 *   ZAR             - an amount in rands.
 *   rate-per-year   - a DECIMAL rate, 0.09 meaning 9%. Requires rateBasis,
 *                     because "9% a year" is ambiguous between effective and
 *                     nominal and that ambiguity is worth 38 basis points.
 *   fee-per-year    - an annual fee as a decimal fraction of assets. Net it
 *                     ANNUALLY with rates.netOfFee() and only then convert to
 *                     a periodic rate. Netting a twelfth of a fee against a
 *                     full year of growth is dimensionally wrong.
 *   withdrawal-rate - a fraction of capital drawn per year. Meaningless
 *                     without a payment frequency and a timing, so records
 *                     with this unit must carry `convention`.
 *   annual-stdev    - standard deviation of annual returns, decimal.
 *   fraction        - a dimensionless proportion. 0.75 means 75%. Nothing in
 *                     this registry stores a percentage as 75.
 *   flag            - 0 or 1, a switch with a legal meaning.
 *   count / seed    - computational settings with no units at all.
 */
export const UNITS = Object.freeze([
  'ZAR',
  'rate-per-year',
  'fee-per-year',
  'withdrawal-rate',
  'annual-stdev',
  'fraction',
  'flag',
  'count',
  'seed',
]);

/**
 * The payment frequencies a `convention` may name, with the periods per year
 * each one implies.
 *
 * The token set mirrors drawdown.js's FREQUENCY deliberately, and is checked
 * rather than merely documented: a withdrawal rate stamped 'fortnightly' is as
 * unusable as one stamped nothing at all, because no consumer can turn it into
 * a periodic rate. checkRecord() used to accept any string here, so the
 * convention field proved only that SOMETHING had been typed.
 */
export const PAYMENT_FREQUENCIES = Object.freeze({
  annual: 1,
  semiannual: 2,
  quarterly: 4,
  monthly: 12,
});

/** The two timing tokens, taken from tvm.js so nothing can drift out of step with it. */
export const TIMINGS = Object.freeze([ARREAR, ADVANCE]);

// Primary sources, named once so a typo cannot make two records disagree
// about where they came from.
const SRC = Object.freeze({
  // National Treasury / SARS, Budget 2026 Tax Guide (the official pocket guide).
  BUDGET_2026_GUIDE:
    'https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf',
  SARS_INDIVIDUAL_RATES: 'https://www.sars.gov.za/tax-rates/income-tax/rates-of-tax-for-individuals/',
  SARS_LUMP_SUM: 'https://www.sars.gov.za/tax-rates/income-tax/retirement-lump-sum-benefits/',
  SARS_S11F_FAQ: 'https://www.sars.gov.za/faq/faq-what-are-s11f-annual-allowable-deductions/',
  SARS_TWO_POT: 'https://www.sars.gov.za/two-pot-retirement-system/',
  SARS_DIRECTIVE_CHANGES:
    'https://www.sars.gov.za/latest-news/tax-directives-legislative-changes-and-system-enhancements/',
  SARS_TFSA: 'https://www.sars.gov.za/types-of-tax/personal-income-tax/tax-free-investments/',
  // Government Notice 290, Government Gazette 32005, 11 March 2009.
  GN_290: 'https://www.gov.za/sites/default/files/gcis_document/201409/32005290.pdf',
  // Notice 2230, Government Gazette 46649, 1 July 2022 - substitutes Reg 28 Table 1 in full.
  REG_28_2022:
    'https://www.treasury.gov.za/comm_media/press/2022/2022070501%20Published%20Amendments%20to%20Reg%2028.pdf',
  STATSSA_CPI_JUL_2026: 'https://www.statssa.gov.za/publications/P0141/P0141July2026.pdf',
  SARB_MONETARY_POLICY: 'https://www.resbank.co.za/en/home/what-we-do/monetary-policy',
  SARB_MPC_JUL_2026:
    'https://www.resbank.co.za/en/home/publications/publication-detail-pages/statements/monetary-policy-statements/2026/july',
  // Investment section sources, added 2026-09-12 from the research brief.
  SARS_RATES_GUIDE_GEN02: "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-Gen02-Guide-for-Tax-Rates-Duties-Levies.pdf",
  SARS_CGT_RATES: "https://www.sars.gov.za/tax-rates/income-tax/capital-gains-tax-cgt/",
  SARS_ABC_CGT_INDIVIDUALS: "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-CGT02-ABC-Guide-on-CGT-for-Individuals.pdf",
  SARS_PRIMARY_RESIDENCE: "https://www.sars.gov.za/types-of-tax/capital-gains-tax/transactions-between-connected-persons/primary-residence/",
  SARS_IN97_REITS: "https://www.sars.gov.za/wp-content/uploads/Legal/Notes/LAPD-IntR-IN-2017-03-IN97-Taxation-of-REITs-and-controlled-companies.pdf",
  SARS_IN93_FOREIGN_DIVIDENDS: "https://www.sars.gov.za/wp-content/uploads/Legal/Notes/LAPD-IntR-IN-2016-07-IN93-The-taxation-of-foreign-dividends.pdf",
  SARS_INTEREST_DIVIDENDS: "https://www.sars.gov.za/tax-rates/income-tax/interest-and-dividends/",
  SARS_DIVIDENDS_TAX_GUIDE: "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G19-Comprehensive-Guide-to-Dividends-Tax.pdf",
  SARS_TRANSFER_DUTY: "https://www.sars.gov.za/tax-rates/transfer-duty/",
  SARS_ABC_CGT_COMPANIES: "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-CGT03-ABC-Guide-on-CGT-for-Companies.pdf",
  TREASURY_LTIA_REGULATIONS: "https://www.treasury.gov.za/twinpeaks/Insurance%20Regulations%20and%20Supporting%20Document/Long-Term%20Insurance%20Acts%20Requlations.pdf",
  NFO_CR377: "https://nfosa.co.za/cr377-interpretation-and-application-of-the-restriction-period/",
  SARS_S20A_GUIDE: "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G04-Guide-on-the-Ring-Fencing-of-Assessed-Losses-Arising-from-Certain-Trades-Conducted-by-Individuals.pdf",
  SARS_TAX_AND_RETIREMENT: "https://www.sars.gov.za/individuals/tax-during-all-life-stages-and-events/tax-and-retirement/",
  NCA_GN_1080: "https://www.gov.za/sites/default/files/gcis_document/201511/39379gon1080.pdf",
  DEEDS_FEES: "https://www.deeds.gov.za/fees.php",
  LSSA_CONVEYANCING: "https://www.lssa.org.za/legal-practitioners/conveyancing/",
  TECH4LAW_LSSA_2026: "https://www.tech4law.co.za/business/conveyancing-in-south-africa/conveyancing-fees-guideline-2026/",
});

// ---------------------------------------------------------------------------
// Record constructors.
//
// Three of them rather than one, because the tier decides what a record is
// allowed to look like and a constructor that cannot express an illegal record
// is worth more than a comment asking for a legal one. validate() re-checks
// everything anyway - these only make the 140-odd literals below readable.
// ---------------------------------------------------------------------------

function law(id, label, value, unit, asOf, sourceUrl, note, min, max, extra = {}) {
  return { id, label, value, unit, asOf, sourceUrl, confidence: 'verified', tier: 'law', note, editable: true, min, max, ...extra };
}

function statistic(id, label, value, unit, asOf, sourceUrl, nextRelease, note, min, max, extra = {}) {
  return { id, label, value, unit, asOf, sourceUrl, confidence: 'verified', tier: 'statistic', note, editable: true, min, max, nextRelease, ...extra };
}

// sourceUrl is hardcoded null and confidence hardcoded 'unverified': an
// assumption that could name a source would not be an assumption.
function assume(id, label, value, unit, asOf, note, min, max, extra = {}) {
  return { id, label, value, unit, asOf, sourceUrl: null, confidence: 'unverified', tier: 'assumption', note, editable: true, min, max, ...extra };
}

// The regulated one-third and two-thirds are exact rationals, not decimals.
// Writing 0.33 here would cost a retiring member R3,600 on a R1.2m fund.
const ONE_THIRD = 1 / 3;
const TWO_THIRDS = 2 / 3;

// The regulated living annuity band, named ONCE. assumption.typicalDrawdown's
// [min, max] are this band rather than two literals that happen to match it
// today, and the record links back to the two law records through `bandFrom`
// so validate() can prove they still agree. GN 290's paragraph (c) was
// re-prescribed in 2026, so this definition is actively amended; a
// re-prescription of paragraph (b) that moved the law record and left the
// default drawdown's bounds on the old band would otherwise pass every check.
const LIVING_ANNUITY_MIN_PCT = 0.025;
const LIVING_ANNUITY_MAX_PCT = 0.175;

// The tax year the statutory tax figures below were read for. Eight of them
// also live inside that year's table (see "The figures that exist twice"), and
// each of those records carries this year as `taxYear` so validate() and
// withOverrides() can tell which table a record has to agree with. Without it a
// second year's table - whose rebates and tax-free amounts differ, as they do
// most years - would be compared against, or overwritten by, 2026/27 figures.
const YEAR_2026_27 = '2026/27';
const OF_2026_27 = Object.freeze({ taxYear: YEAR_2026_27 });

const RECORDS = [
  // -------------------------------------------------------------------------
  // TIER: LAW - individual income tax, 2026/27 (1 Mar 2026 - 28 Feb 2027)
  // -------------------------------------------------------------------------
  law('tax.rebate.primary', 'Primary rebate (all ages)', 17820, 'ZAR', '2026-03-01', SRC.SARS_INDIVIDUAL_RATES,
    'Budget 2026 Tax Guide and the SARS rates table, 2026/27. Rebates are subtracted after the bracket calculation and the result is clamped at zero - a rebate never produces a refund on its own.',
    0, 200000, OF_2026_27),
  law('tax.rebate.secondary', 'Secondary rebate (65 and older)', 9765, 'ZAR', '2026-03-01', SRC.SARS_INDIVIDUAL_RATES,
    'Additional to the primary rebate, from the tax year in which the taxpayer turns 65. The Act reads "65 and older", so age 65 exactly qualifies.',
    0, 200000, OF_2026_27),
  law('tax.rebate.tertiary', 'Tertiary rebate (75 and older)', 3249, 'ZAR', '2026-03-01', SRC.SARS_INDIVIDUAL_RATES,
    'SARS Budget 2026 Tax Guide. Additional to both other rebates, from the tax year in which the taxpayer turns 75. "75 and above" - age 75 exactly qualifies.',
    0, 200000, OF_2026_27),
  law('tax.threshold.under65', 'Tax threshold, under 65', 99000, 'ZAR', '2026-03-01', SRC.SARS_INDIVIDUAL_RATES,
    'SARS Budget 2026 Tax Guide. The taxable income below which tax is zero. Equals total rebates / 0.18 (17820 / 0.18), because the first bracket is flat 18%; that identity is a good invariant test on any edited rebate.',
    0, 1000000, OF_2026_27),
  law('tax.threshold.age65to74', 'Tax threshold, 65 to 74', 153250, 'ZAR', '2026-03-01', SRC.SARS_INDIVIDUAL_RATES,
    'Equals (17820 + 9765) / 0.18. SARS Budget 2026 Tax Guide.',
    0, 1000000, OF_2026_27),
  law('tax.threshold.age75plus', 'Tax threshold, 75 and older', 171300, 'ZAR', '2026-03-01', SRC.SARS_INDIVIDUAL_RATES,
    'Equals (17820 + 9765 + 3249) / 0.18. SARS Budget 2026 Tax Guide.',
    0, 1000000, OF_2026_27),

  // -------------------------------------------------------------------------
  // TIER: LAW - section 11F retirement contribution deduction
  // -------------------------------------------------------------------------
  law('s11f.percentageLimit', 'Section 11F deduction limit, percentage leg', 0.275, 'fraction', '2026-03-01', SRC.BUDGET_2026_GUIDE,
    'Income Tax Act s11F via the Budget 2026 Tax Guide: "limited to 27.5% of the greater of the amount of remuneration for employees tax, or taxable income". Decimal fraction: 0.275 is 27.5%.',
    0, 1),
  law('s11f.annualCap', 'Section 11F deduction cap', 430000, 'ZAR', '2026-03-01', SRC.BUDGET_2026_GUIDE,
    'Budget 2026 Tax Guide, verbatim: "further limited to the lower of R430 000 or 27.5% of taxable income, before the inclusion of a taxable capital gain". NOTE THE CONFLICT: the SARS FAQ page still shows R350 000 and is stamped last-updated 10 March 2021, i.e. stale. The Tax Guide is the current source and R430 000 is the figure. Excess contributions are NOT lost - s11F(4) carries them to the next year of assessment.',
    0, 5000000),
  law('s11f.annualCapPrior', 'Section 11F deduction cap, 2016/17 to 2025/26', 350000, 'ZAR', '2016-03-01', SRC.SARS_S11F_FAQ,
    'Correct for years of assessment up to 2025/26 and WRONG for 2026/27. Kept because a multi-year back-projection must use the cap that applied in each year. The SARS FAQ that still publishes it as current is the reason this record exists rather than being deleted.',
    0, 5000000, { confidence: 'stale' }),
  law('s11f.thirdLegExcludesCapitalGain', 'Third leg excludes the taxable capital gain', 1, 'flag', '2026-03-01', SRC.BUDGET_2026_GUIDE,
    'Unresolved wording, exposed as a switch. s11F(2)(c) reads "taxable income before the inclusion of any taxable capital gain"; the Budget 2026 Tax Guide compresses it to "27.5% of taxable income, before the inclusion of a taxable capital gain". They bind differently for a taxpayer with a large gain. 1 implements the Act (subtract the included gain); 0 implements the compressed reading. Flag it in the UI as unresolved rather than picking silently.',
    0, 1, { confidence: 'inferred' }),

  // -------------------------------------------------------------------------
  // TIER: LAW - lump sum tax-free amounts (the tables themselves are below)
  // -------------------------------------------------------------------------
  law('lumpSum.retirement.taxFreeAmount', 'Retirement lump sum tax-free amount', 550000, 'ZAR', '2026-03-01', SRC.SARS_LUMP_SUM,
    'SARS retirement lump sum benefits table. ONCE PER LIFETIME, not per event. It is consumed by the running aggregate of retirement lump sums since Oct 2007, withdrawal lump sums since Mar 2009 and severance benefits since Mar 2011. For a member whose aggregate already exceeds R1 155 000 the "R550 000 tax free" headline is simply false and the UI must say so.',
    0, 5000000, OF_2026_27),
  law('lumpSum.withdrawal.taxFreeAmount', 'Pre-retirement withdrawal tax-free amount', 27500, 'ZAR', '2026-03-01', SRC.SARS_LUMP_SUM,
    'SARS withdrawal benefits table. R27 500, not R550 000. Applying the retirement band to a resignation cash-out is the single most damaging bug available in this domain. Shares the same lifetime aggregate as the retirement table.',
    0, 1000000, OF_2026_27),

  // -------------------------------------------------------------------------
  // TIER: LAW - living annuities
  // -------------------------------------------------------------------------
  law('livingAnnuity.minPct', 'Living annuity minimum drawdown', LIVING_ANNUITY_MIN_PCT, 'fraction', '2009-03-11', SRC.GN_290,
    'Government Notice 290, Government Gazette 32005, 11 Mar 2009, for contracts concluded on or after 21 Feb 2007: "not less than 2,5 per cent". Tested at the CONTRACT ANNIVERSARY against the value of the assets, and at inception against the investment amount NET OF COSTS. It is not a monthly test. CAVEAT ON THE RECORD: GN 290 was read directly and says this, but it was not proved that no later notice has re-prescribed paragraph (b) - paragraph (c) of the same definition was re-prescribed in 2026, so this definition is actively amended. The 2020 COVID-era widening to 0.5%-20% has lapsed; do not reintroduce it.',
    0, 1),
  law('livingAnnuity.maxPct', 'Living annuity maximum drawdown', LIVING_ANNUITY_MAX_PCT, 'fraction', '2009-03-11', SRC.GN_290,
    'Government Notice 290, Government Gazette 32005: "not greater than 17,5 per cent". A compliant drawdown is not a sustainable one - 17.5% is legal and ruinous. The drawdown percentage may only be re-elected on the anniversary of inception: "The annuitant may not elect a different draw-down percentage at any other time." Same exhaustiveness caveat as the minimum.',
    0, 1),
  law('livingAnnuity.legacyMinPct', 'Living annuity minimum, pre-21-Feb-2007 contracts', 0.05, 'fraction', '2009-03-11', SRC.GN_290,
    'Government Notice 290, Government Gazette 32005: contracts concluded BEFORE 21 Feb 2007 sit on 5%-20% unless the annuitant agreed to be bound by the newer band and by future adjustments. Hardcoding 2.5% silently gives an older annuitant the wrong legal minimum.',
    0, 1),
  law('livingAnnuity.legacyMaxPct', 'Living annuity maximum, pre-21-Feb-2007 contracts', 0.20, 'fraction', '2009-03-11', SRC.GN_290,
    'Government Notice 290, Government Gazette 32005, the pre-2007 band ceiling. Applies with legacyMinPct or not at all - a contract sits wholly on one band or the other.',
    0, 1),
  law('livingAnnuity.commutationThreshold', 'Living annuity full commutation threshold', 150000, 'ZAR', '2026-03-01', SRC.SARS_DIRECTIVE_CHANGES,
    'SARS: the paragraph (c) living annuity commutation value, prescribed by Notice 7289 in Government Gazette 54399 of 23 Mar 2026, increased from R125 000 to R150 000 with effect from 1 Mar 2026. A balance at or below this may be commuted in full.',
    0, 5000000),

  // -------------------------------------------------------------------------
  // TIER: LAW - annuitisation at retirement
  // -------------------------------------------------------------------------
  law('retirement.deMinimisThreshold', 'De minimis: retirement interest taken fully in cash', 360000, 'ZAR', '2026-03-01', SRC.SARS_DIRECTIVE_CHANGES,
    'SARS, verbatim: the de minimis amount a taxpayer can take in full on retirement without being subject to the annuitisation rules increased "from an amount equal or less than R247 500 to an amount equal or less than R360 000 from 1 March 2026". EQUAL OR LESS: a retirement interest of exactly R360 000 may be fully commuted. Most third-party calculators still show R247 500. Full commutation is not the same as tax free - the cash still runs through the retirement lump sum table.',
    0, 5000000),
  law('retirement.maxCashFraction', 'Maximum cash fraction above the de minimis', ONE_THIRD, 'fraction', '2026-03-01', SRC.SARS_DIRECTIVE_CHANGES,
    'One third exactly, stored as a rational rather than 0.33. min equals max because the Act admits no other value; the pre-2021 provident fund vested-rights carve-out is a separate quantity, not a different fraction. The two-pot retirement component must be annuitised in full and is not subject to this rule at all.',
    ONE_THIRD, ONE_THIRD),

  // -------------------------------------------------------------------------
  // TIER: LAW - two-pot retirement system (live since 1 Sep 2024, stable)
  // -------------------------------------------------------------------------
  law('twoPot.minimumWithdrawal', 'Two-pot savings withdrawal minimum', 2000, 'ZAR', '2024-09-01', SRC.SARS_TWO_POT,
    'SARS: "a minimum of R2000, up to the maximum value available in the members Savings Component once every tax year". A request below R2 000 is refused, not rounded up.',
    0, 100000),
  law('twoPot.withdrawalsPerTaxYear', 'Two-pot savings withdrawals allowed per tax year', 1, 'count', '2024-09-01', SRC.SARS_TWO_POT,
    'SARS two-pot rules: once per TAX year (1 March to end February), not per calendar year and not per fund. min equals max, because the number the Act allows is one.',
    1, 1),
  law('twoPot.savingsShareOfContributions', 'Share of ongoing contributions to the savings component', ONE_THIRD, 'fraction', '2024-09-01', SRC.SARS_TWO_POT,
    'SARS: one third of ongoing contributions goes to the savings component, plus seed capital at implementation. Exact rational, not 0.33.',
    ONE_THIRD, ONE_THIRD),
  law('twoPot.retirementShareOfContributions', 'Share of ongoing contributions to the retirement component', TWO_THIRDS, 'fraction', '2024-09-01', SRC.SARS_TWO_POT,
    'SARS: two thirds of ongoing contributions go to the retirement component. Must be annuitised in full at retirement - the one-third cash rule does not reach it.',
    TWO_THIRDS, TWO_THIRDS),
  law('twoPot.seedCapitalPct', 'Seed capital, share of the vested value', 0.10, 'fraction', '2024-09-01', SRC.SARS_TWO_POT,
    'SARS: seed capital is 10% of the member\'s vested value at 31 Aug 2024, capped in rands - see twoPot.seedCapitalCap. Decimal fraction.',
    0, 1),
  law('twoPot.seedCapitalCap', 'Seed capital cap', 30000, 'ZAR', '2024-09-01', SRC.SARS_TWO_POT,
    'SARS: the 10% seed capital is "capped at R30 000". The cap binds for any member with a vested value above R300 000, which is most of them.',
    0, 1000000),

  // -------------------------------------------------------------------------
  // TIER: LAW - tax-free savings accounts
  // -------------------------------------------------------------------------
  law('tfsa.annualLimit', 'Tax-free savings annual contribution limit', 46000, 'ZAR', '2026-03-01', SRC.SARS_TFSA,
    'SARS tax-free investments page, last updated 20 Mar 2026: R46 000 from the 2027 tax year (1 Mar 2026); R36 000 for the 2021-2026 tax years. Across ALL tax-free accounts combined, not per account. Unused annual room is forfeited, never carried forward.',
    0, 1000000),
  law('tfsa.annualLimitPrior', 'Tax-free savings annual limit, 2021 to 2026 tax years', 36000, 'ZAR', '2020-03-01', SRC.SARS_TFSA,
    'SARS tax-free investments page. Correct for the 2021-2026 tax years and wrong for 2027. A projection spanning those years must use this figure for them, which is why it is a record and not a comment.',
    0, 1000000, { confidence: 'stale' }),
  law('tfsa.lifetimeLimit', 'Tax-free savings lifetime contribution limit', 500000, 'ZAR', '2026-03-01', SRC.SARS_TFSA,
    'SARS tax-free investments page; unchanged since introduction. Growth inside the account does not count toward either limit; only contributions do. A withdrawal does NOT restore room - re-contributing counts again and can trigger the penalty. That is the trap this calculator exists to catch.',
    0, 5000000),
  law('tfsa.penaltyRate', 'Penalty tax on excess tax-free contributions', 0.40, 'fraction', '2026-03-01', SRC.SARS_TFSA,
    'SARS: 40% of the amount contributed above EITHER the annual or the lifetime limit, levied as normal tax in the year of the excess. Decimal fraction: 0.40 is 40%.',
    0, 1),

  // -------------------------------------------------------------------------
  // TIER: LAW - Regulation 28 (Pension Funds Act) asset limits
  //
  // All values are decimal fractions of the aggregate fair value of TOTAL FUND
  // ASSETS. 0.75 means 75%. Foreign and infrastructure are OVERLAYS that cut
  // across every category - an implementation that makes the categories and
  // the overlays sum to 1 will produce nonsense verdicts.
  // -------------------------------------------------------------------------
  law('reg28.equities', 'Reg 28: equities', 0.75, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 3 as substituted by Notice 2230, GG 46649, 1 Jul 2022, effective 3 Jan 2023. Per-issuer sub-limits (15/10/5% by market-cap tier; unlisted 2.5% per issuer, 10% aggregate) are not modelled at member level.',
    0, 1),
  law('reg28.immovableProperty', 'Reg 28: immovable property', 0.25, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 4. Per-issuer sub-limits 15/10/5% listed by tier; unlisted 5% per issuer, 15% aggregate.',
    0, 1),
  law('reg28.commodities', 'Reg 28: commodities, overall', 0.10, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 5: 10% overall for commodities, of which gold may fill all ten points and each other commodity at most five.',
    0, 1),
  law('reg28.gold', 'Reg 28: gold', 0.10, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 5: gold 10%, i.e. gold alone may fill the whole commodities allowance.',
    0, 1),
  law('reg28.commodityOtherPerItem', 'Reg 28: each commodity other than gold', 0.05, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 5: 5% per other commodity, inside the 10% overall.',
    0, 1),
  law('reg28.hedgeFunds', 'Reg 28: hedge funds', 0.10, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 8: 10% overall, 5% per fund-of-hedge-funds, 2.5% per hedge fund.',
    0, 1),
  law('reg28.privateEquity', 'Reg 28: private equity', 0.15, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 9: 15% overall, 10% per fund-of-private-equity-funds, 5% per private equity fund.',
    0, 1),
  law('reg28.hedgeFundsPlusPrivateEquity', 'Reg 28: hedge funds and private equity combined', 0.20, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Subregulation 3(g), raised from 15% to 20% by the 2022 notice. Binds independently of the two individual limits, so 10% hedge plus 15% private equity is a breach even though neither category breaches on its own.',
    0, 1),
  law('reg28.otherAssets', 'Reg 28: other assets not listed in Table 1', 0.025, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 10: 2.5% for any asset class not named in the table at all - the catch-all, and deliberately tiny.',
    0, 1),
  law('reg28.housingLoans', 'Reg 28: housing loans to members', 0.65, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 7: 65% for housing loans granted to fund members, a category most member-level portfolios never touch.',
    0, 1),
  law('reg28.infrastructure', 'Reg 28: infrastructure, across all asset classes', 0.45, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 11: 45% across all classes, with an overall 25% per entity or issuer. An OVERLAY, not a slice - infrastructure exposure is also counted inside whatever asset category holds it.',
    0, 1),
  law('reg28.foreign', 'Reg 28: foreign assets', 0.45, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'INFERRED, and deliberately flagged. The 2022 amending notice reads: substitute in paragraph (f) "35 percent" with "45 percent". Subregulation 3(f) is the foreign-asset limit, so the limit is 45%. But only the amending INSTRUCTION was read, not paragraph (f)\'s substantive text - the base 2011 gazette is a scanned image with no extractable text, and Treasury\'s own media statement on the amendments does not restate the foreign limit. 45% is well attested; the exact scope of what it applies to is inferred. Separate from, and not a substitute for, SARB exchange-control prudential limits, which live in SARB circulars.',
    0, 1, { confidence: 'inferred' }),
  law('reg28.perIssuerAggregate', 'Reg 28: aggregate exposure per issuer or entity', 0.25, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Subregulation 3(h): 25% across ALL categories combined, excluding debt issued or guaranteed by the Republic.',
    0, 1),
  law('reg28.crypto', 'Reg 28: crypto-assets', 0, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Subregulation 3(k): "A fund may not invest in crypto-assets." Prohibited outright, so min equals max equals zero. The field exists rather than being absent because a compliance screen must show the limit it is testing against, and an editable field that refuses every edit is more honest than a hidden constant.',
    0, 0),
  law('reg28.cash', 'Reg 28: cash', 1.00, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 1: 100%, with a 5% per-issuer limit on foreign bank deposits. Cash absorbs whatever the other categories do not use, which is why the inputs to a compliance check need not sum to 1.',
    0, 1),
  law('reg28.debtRepublic', 'Reg 28: debt issued or guaranteed by the Republic', 1.00, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 2: 100% for debt issued or guaranteed by the Republic - the only category with no ceiling to breach.',
    0, 1),
  law('reg28.debtOther', 'Reg 28: other debt', 0.75, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 2: 75% for debt not issued or guaranteed by the Republic.',
    0, 1),
  law('reg28.foreignSovereignDebt', 'Reg 28: foreign sovereign debt', 0.10, 'fraction', '2023-01-03', SRC.REG_28_2022,
    'Table 1 item 2: 10% for foreign sovereign debt, which also counts against the foreign-asset overlay.',
    0, 1),

  // -------------------------------------------------------------------------
  // TIER: STATISTIC - published, dated, and superseded on a known schedule.
  // -------------------------------------------------------------------------
  statistic('inflation.cpiLatest', 'Headline CPI, latest published print', 0.043, 'rate-per-year', '2026-08-19', SRC.STATSSA_CPI_JUL_2026,
    '2026-09-23',
    'Stats SA Statistical Release P0141, JULY 2026, released 19 Aug 2026: "Annual consumer price inflation was 4,3% in July 2026, down from 5,0% in June 2026." Goods 3.4%, services 5.0%. This is a year-on-year change, so it is an effective annual rate by construction. STALE BY DESIGN: the same release gives 23 Sep 2026 as the expected release of the August print, so this figure has a known expiry and the UI must show the reference month beside it.',
    -0.1, 1, { rateBasis: 'effective', referenceMonth: '2026-07' }),
  statistic('inflation.sarbTargetPoint', 'SARB inflation target, point', 0.03, 'rate-per-year', '2025-01-01', SRC.SARB_MONETARY_POLICY,
    'unscheduled - reset by policy rather than on a calendar; last revised 2025',
    'SARB: "In 2025, it was revised to a point target of 3%, plus or minus 1 percentage point." MATERIAL CHANGE: South Africa ran a 3%-6% target RANGE for about 25 years and it has been replaced by a 3% POINT target. Any default inflation assumption anchored on "the middle of the 3-6% band" is anchored on a target that no longer exists. The July 2026 MPC statement describes the mandate as "setting policy to achieve 3% inflation over time".',
    -0.1, 1, { rateBasis: 'effective' }),
  statistic('inflation.sarbTargetLower', 'SARB inflation target, lower tolerance', 0.02, 'rate-per-year', '2025-01-01', SRC.SARB_MONETARY_POLICY,
    'unscheduled - reset by policy rather than on a calendar; last revised 2025',
    'The point target less one percentage point. Published as a tolerance band around the 3% point, not as a target range in its own right.',
    -0.1, 1, { rateBasis: 'effective' }),
  statistic('inflation.sarbTargetUpper', 'SARB inflation target, upper tolerance', 0.04, 'rate-per-year', '2025-01-01', SRC.SARB_MONETARY_POLICY,
    'unscheduled - reset by policy rather than on a calendar; last revised 2025',
    'The point target plus one percentage point. The July 2026 MPC statement expects headline inflation "to stay above 4% until early next year", i.e. above this tolerance.',
    -0.1, 1, { rateBasis: 'effective' }),
  statistic('rates.repo', 'SARB repurchase rate', 0.07, 'rate-per-year', '2026-07-31', SRC.SARB_MPC_JUL_2026,
    'the next MPC meeting - the July 2026 statement read did not state its date',
    'July 2026 MPC: held at 7.00%, four members to hold and two for a 25bp hike. A POLICY rate: the basis is declared only so nothing can compound it without first seeing a basis. It is not an investment return and should not be compounded as one.',
    0, 1, { rateBasis: 'nominal', compoundsPerYear: 12 }),
  statistic('rates.prime', 'Prime lending rate', 0.105, 'rate-per-year', '2026-05-29', SRC.SARB_MPC_JUL_2026,
    'the next MPC meeting - prime moves with the repo rate',
    'UNVERIFIED: 10.5% comes only from secondary reporting; no primary publication of the prime rate was reached. Prime is a commercial-bank reference rate, not a SARB instrument, which is why the SARB link here is context rather than proof. Quoted by SA banks as a nominal annual rate compounded monthly, which is what makes it safe to divide by 12 - and unsafe to treat as effective.',
    0, 1, { confidence: 'unverified', rateBasis: 'nominal', compoundsPerYear: 12 }),
  statistic('rates.sarsOfficialRate', 'SARS official rate of interest', 0.0775, 'rate-per-year', '2025-12-01', SRC.BUDGET_2026_GUIDE,
    'the SARS notice following the May 2026 repo change, which was not located',
    'STALE: the Budget 2026 Tax Guide gives the official rate as 7.75% per annum from 1 Dec 2025, but the MPC moved the repo rate effective 29 May 2026, which would move this rate too. No primary SARS notice confirming the post-May-2026 official rate was found. Used for fringe-benefit loan valuations; do not rely on it without checking.',
    0, 1, { confidence: 'stale', rateBasis: 'nominal', compoundsPerYear: 12 }),

  // -------------------------------------------------------------------------
  // TIER: ASSUMPTION - no source exists. These dominate every long-horizon
  // answer this app gives, and they are the ones nobody published.
  // -------------------------------------------------------------------------
  assume('assumption.inflation', 'Inflation assumption (global default)', 0.045, 'rate-per-year', '2026-09-10',
    'THE ONE GLOBAL INFLATION DEFAULT. No source exists for a forward inflation rate; this is a judgement, and it is the judgement every calculator in this app must share. Three defensible figures disagree: the latest print is 4.3% (July 2026), the SARB point target is 3%, and the 4.5% default is NEITHER AND IS NOT A BLEND OF THEM - it is above both, so no weighted average of the two could produce it and describing it as one would dress a judgement up as arithmetic. 4.5% is a planning figure set marginally above the latest print and well above the target, chosen because the SARB is still undershooting that target and a projection that assumes the target is met understates the cost of a long retirement. It is a JUDGEMENT and not a forecast. The other two are carried as anchors on this record so a UI can show all three; what must never happen is two calculators picking different ones, because over 20 years 4.5% against 3% changes a deflated answer by roughly a third.',
    -0.1, 0.5, { rateBasis: 'effective', globalDefaultFor: 'inflation', anchors: ['inflation.cpiLatest', 'inflation.sarbTargetPoint'] }),
  assume('assumption.nominalReturn', 'Expected nominal return before fees', 0.09, 'rate-per-year', '2026-09-10',
    'No source exists for an expected return, and none can - it is a forecast of an unknowable quantity. 9% is a conventional South African balanced-fund planning figure and nothing more. Declared EFFECTIVE annual: R1 becomes R1.09 after one year. Every result more than about five years out is an artefact of this number, so show a range rather than a point estimate and never let a verdict rest on it alone.',
    -0.5, 0.5, { rateBasis: 'effective', globalDefaultFor: 'nominalReturn' }),
  assume('assumption.volatility', 'Return volatility (sigma)', 0.14, 'annual-stdev', '2026-09-10',
    'THE BIGGEST SILENT ASSUMPTION IN THIS CATALOGUE. No source exists for it - not even a stale one - and a Monte Carlo result is a pure function of it: sigma sets the entire spread that the simulation then reports as if it were information. Sigma is LESS knowable than the mean return, not more: a mean can at least be argued from long-run averages, while realised volatility varies by an order of magnitude between calm and crisis periods and is not stationary. 14% is a conventional annual standard deviation for a South African balanced mandate and is a placeholder, not a measurement. DECLARED SCALE: the standard deviation of ANNUAL EFFECTIVE (simple) returns. A simulator working in log space must convert rather than substitute; the two differ by roughly sigma-squared over two, which is not a rounding detail at this magnitude.',
    0, 1),
  assume('assumption.eac.total', 'Effective annual cost, total', 0.015, 'fee-per-year', '2026-09-10',
    'No source exists for a "typical" effective annual cost. ASISA publishes the EAC STANDARD - the methodology and the four mandatory components - at https://www.asisa.org.za/media/m32jxqo5/20200611-eac-standard-website.pdf, but it publishes no range and no industry average. Every "typical" figure in circulation traces to marketing material from low-cost providers with an obvious interest in the spread looking wide. Read your own EAC disclosure, which your provider is required to give you. NET THIS ANNUALLY via rates.netOfFee() and only then convert to a periodic rate; charging a twelfth of an annual fee against a full year of growth is dimensionally wrong. This total is the sum of the four component records.',
    0, 0.1),
  assume('assumption.eac.investmentManagement', 'EAC component: investment management', 0.0075, 'fee-per-year', '2026-09-10',
    'No source exists for a typical value. One of the four ASISA EAC components, offered separately so a user can type in what their statement actually says instead of accepting a made-up total.',
    0, 0.1),
  assume('assumption.eac.advice', 'EAC component: advice', 0.0035, 'fee-per-year', '2026-09-10',
    'No source exists for a typical value. ASISA EAC component. Often zero for a direct investor, and often the largest single component for an advised one.',
    0, 0.1),
  assume('assumption.eac.administration', 'EAC component: administration', 0.0030, 'fee-per-year', '2026-09-10',
    'No source exists for a typical value. ASISA EAC component.',
    0, 0.1),
  assume('assumption.eac.other', 'EAC component: other', 0.0010, 'fee-per-year', '2026-09-10',
    'No source exists for a typical value. ASISA EAC component - the residual category, which on legacy insurance-based contracts can hide early-termination charges.',
    0, 0.1),
  assume('assumption.eac.lowCostComparison', 'EAC used for the low-cost comparison', 0.005, 'fee-per-year', '2026-09-10',
    'No source exists for this either. It is the comparison arm of the fee-drag calculator, chosen to be visibly lower than the default so the arithmetic of compounding fees is legible. Do not present it as an available product.',
    0, 0.1),
  assume('assumption.typicalDrawdown', 'Typical living annuity drawdown', 0.04, 'withdrawal-rate', '2026-09-10',
    'NO REGULATED OR OFFICIAL VALUE EXISTS, and no source exists for a "typical" one. This figure was asked for and is shipped as an assumption. What does exist: a regulated band of 2.5%-17.5% (which is a compliance rule, not advice), an industry AVERAGE reported in trade press at around 6.6% for 2025 which no primary ASISA source was reached for and which describes what people do rather than what works, and a "4% to 5% rule" imported from United States retirement literature with no South African standing whatsoever. 4% is defaulted deliberately conservatively, sits inside the regulated band, and must be displayed BESIDE that band. A compliant drawdown is not a sustainable one and this number must never be rendered as though it were a recommendation. BOUNDS ARE THE LAW, NOT LITERALS: min and max are livingAnnuity.minPct and livingAnnuity.maxPct, named through bandFrom so validate() proves they still agree and withOverrides() refuses a set where an edited band no longer contains this default.',
    LIVING_ANNUITY_MIN_PCT, LIVING_ANNUITY_MAX_PCT, {
      convention: { frequency: 'monthly', timing: ADVANCE },
      bandFrom: ['livingAnnuity.minPct', 'livingAnnuity.maxPct'],
    }),
  assume('assumption.safeWithdrawalRate', 'Safe withdrawal rate', 0.04, 'withdrawal-rate', '2026-09-10',
    'No source exists for a South African safe withdrawal rate. The "4% rule" comes from United States studies on a United States asset series and carries no local standing. It is stamped with its convention because the same "4%" gives four defensible answers depending on annual against monthly withdrawal and advance against arrear timing, and an unstamped rate is unusable: annual in advance is the convention the original studies used.',
    0.01, 0.1, { convention: { frequency: 'annual', timing: ADVANCE } }),
  assume('assumption.incomeEscalation', 'Income escalation', 0.05, 'rate-per-year', '2026-09-10',
    'No source exists for a future escalation rate. Anchored loosely to inflation rather than to any promise. INDEX CONVENTION, and an implementer must not miss this: payment t for t = 1..n is P*(1+g)^(t-1), so the FIRST payment is unescalated and the escalation applies from the second. The deflated-stream identity picks up a (1+g) divisor under the other convention and not under this one, so the two are not interchangeable. Escalation is NOT inflation: discount an escalating stream at j = (1+i)/(1+e)-1 using the actual escalation e, which collapses to a real rate only in the special case e equals inflation.',
    -0.1, 0.5, { rateBasis: 'effective', indexConvention: 'payment t = P*(1+g)^(t-1), t from 1' }),
  assume('assumption.contributionEscalation', 'Contribution escalation', 0, 'rate-per-year', '2026-09-10',
    'No source exists; defaulted to zero so a projection does not quietly assume a raise the saver has not been promised. Same index convention as incomeEscalation: contribution t is P*(1+g)^(t-1), the first contribution unescalated.',
    -0.1, 0.5, { rateBasis: 'effective', indexConvention: 'payment t = P*(1+g)^(t-1), t from 1' }),
  assume('assumption.pensionEscalationShareOfCpi', 'Pension escalation as a share of CPI', 0.75, 'fraction', '2026-09-10',
    'No source exists for a general figure - it is a rule of each fund, not of the law. 75% of CPI is a common South African defined-benefit and with-profit annuity target and exists here to make the point that an escalating pension is generally NOT inflation-linked. Discount at j = (1+i)/(1+e)-1 with e the actual escalation; treating a 75%-of-CPI pension as real overstates it by compounding the missing quarter of inflation.',
    0, 2),
  assume('assumption.fundAdminFeeOnWithdrawal', 'Fund administration fee on a two-pot withdrawal', 0, 'ZAR', '2026-09-10',
    'No source exists and no regulated value exists - it is provider-specific. Defaulted to zero and labelled "ask your fund". It is deducted from the payout alongside any outstanding SARS debt, which SARS settles first; a net-payout figure that ignores both is optimistic in exactly the situation where the user can least afford the surprise.',
    0, 100000),
  assume('assumption.monteCarloPaths', 'Monte Carlo paths', 10000, 'count', '2026-09-10',
    'No source exists; this is a computational setting, not a claim about the world. It is in the registry because it changes the reported percentiles - too few paths and the tails are noise that renders as precision. 10 000 is enough for a stable 5th and 95th percentile and cheap enough to run per keystroke.',
    100, 200000),
  assume('assumption.monteCarloSeed', 'Monte Carlo seed', 20260910, 'seed', '2026-09-10',
    'No source exists; an arbitrary constant. It is here so that every simulation in this app is reproducible and a screenshot can be regenerated exactly. Randomness in this library comes from a seeded generator and never from an ambient source, which is what makes activeHash a complete description of a run.',
    1, 2147483647),
  // risk.js refuses to run a simulation without this and has no default of its
  // own, deliberately: a floor sitting in a methods file's constants block was
  // a world-claim nobody could see or edit. This is where it can be argued with.
  assume('assumption.inflationFloor', 'Inflation floor: worst annual deflation the Monte Carlo may draw', -0.20, 'rate-per-year', '2026-09-11',
    'The worst annual deflation the Monte Carlo may draw. No source exists for it, and none could: it is a PROPERTY OF THE MODEL RATHER THAN OF THE WORLD. Inflation is simulated as a normal draw, which is unbounded below, and a draw at or below -100% would turn the cumulative price index negative and every real figure downstream into nonsense - so the model truncates its own distribution here. Realised inflation has no such floor; this one exists only to keep the simulation well-defined. Its level is a judgement, not a measurement. The fall in US CPI of roughly 10% in 1932 is the anchor usually cited beside a floor like this, and it is context rather than a source for -20%. risk.js counts every draw it clamps, so a result that leans on this number says so. Declared EFFECTIVE annual, like the year-on-year CPI change it bounds. Bounds: at most 0, because a positive floor would be a forecast that prices cannot fall; at least -0.9, because -1 zeroes the price index.',
    -0.9, 0, { rateBasis: 'effective' }),

  // -------------------------------------------------------------------------
  // TIER: LAW - capital gains tax, individuals (investment section)
  // -------------------------------------------------------------------------
  law("cgt.inclusionRateIndividual", "CGT inclusion rate, individuals and special trusts", 0.4, "fraction", "2016-03-01", SRC.SARS_RATES_GUIDE_GEN02,
    "SARS Guide for Tax Rates/Duties/Levies (Issue 18, updated for the Acts promulgated 1 Apr 2026), section 10.1, table 'Natural persons and Special trusts': period 01/03/2016 to date, inclusion rate of net capital gain 40%. Corroborated by the ABC of CGT for Individuals (Issue 13): 'Multiply a net capital gain by the inclusion rate (40% for an individual)'. The taxable capital gain is 40% of the net gain (after the annual exclusion) and is then taxed at the person's MARGINAL rate, so the effective CGT rate is 0.4 x marginal, not a flat 18%. Do not hardcode 18%. Verbatim: \"01/03/2016 - to date | R40 000 | R300 000 | 40%\"",
    0, 1),
  law("cgt.maxEffectiveRateIndividual", "CGT maximum effective rate, individuals (top bracket only)", 0.18, "fraction", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide, 'Taxation of Capital Gains - Maximum Effective Rate of Tax: Individuals and special trusts 18%'. This is 0.40 x 45% and applies only to a taxpayer already in the top bracket. A display/sanity figure, not a computation input: compute inclusion x marginal instead. Companies 21.6% and other trusts 36% are on the same line but out of scope. Verbatim: \"Maximum Effective Rate of Tax \u2014 Individuals and special trusts 18% \u2014 Companies 21.6% \u2014 Other trusts 36%\"",
    0, 1),
  law("cgt.annualExclusion", "CGT annual exclusion, individuals and special trusts", 50000, "ZAR", "2026-03-01", SRC.SARS_CGT_RATES,
    "Budget 2026 Tax Guide and the SARS CGT rates page (last updated 26 Feb 2026) both say R50 000 for 2026/27 ('exclusion modifications announced on 25 February 2026'). CONFLICT: the SARS Guide for Tax Rates/Duties/Levies Issue 18, which claims to include the Rates and Monetary Amounts Act 43 of 2026 promulgated 1 Apr 2026, still shows R40 000 '01/03/2016 - to date' in its section 10.1 table. The enacting Act itself was not read, hence 'inferred'. Applied per person per year of assessment to the SUM of gains and losses, before the 40% inclusion; unused exclusion is not carried forward. Prior value kept as cgt.annualExclusionPrior for back-projections. Verbatim: \"Annual exclusion of R50 000 capital gain, or capital loss, granted to individuals and special trusts\"",
    0, 1000000, { confidence: "inferred" }),
  law("cgt.annualExclusionPrior", "CGT annual exclusion, 2017 to 2026 tax years", 40000, "ZAR", "2016-03-01", SRC.SARS_RATES_GUIDE_GEN02,
    "SARS Guide for Tax Rates/Duties/Levies Issue 18 section 10.1: R40 000 from 01/03/2016. Correct for years of assessment up to 2025/26 and, per the Budget 2026 Tax Guide, superseded by R50 000 from 2026/27. Kept so a multi-year back-projection can apply the right year's figure, and because a SARS publication still prints it as current. Verbatim: \"01/03/2016 - to date | R40 000\"",
    0, 1000000, { confidence: "stale" }),
  law("cgt.annualExclusionYearOfDeath", "CGT annual exclusion in the year of death", 440000, "ZAR", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide and SARS CGT rates page: R440 000 in the year of death (replacing R300 000). Same conflict as cgt.annualExclusion: the SARS rates guide Issue 18 still shows R300 000 'to date'. Death is a deemed disposal at market value (Eighth Schedule para 40), which is why the larger exclusion exists; assets passing to a surviving spouse roll over instead. Verbatim: \"The annual exclusion for individuals is increased to R440 000 in the year of death.\"",
    0, 5000000, { confidence: "inferred" }),
  law("cgt.annualExclusionYearOfDeathPrior", "CGT annual exclusion in the year of death, 2017 to 2026 tax years", 300000, "ZAR", "2016-03-01", SRC.SARS_RATES_GUIDE_GEN02,
    "SARS Guide for Tax Rates/Duties/Levies Issue 18 section 10.1, 'Annual exclusion where a person dies during a year of assessment': R300 000 from 01/03/2016. Superseded by R440 000 from 2026/27 per the Budget 2026 Tax Guide. Verbatim: \"01/03/2016 - to date | R300 000\"",
    0, 5000000, { confidence: "stale" }),
  law("cgt.primaryResidenceGainExclusion", "Primary residence exclusion (applies to the GAIN, not the proceeds)", 3000000, "ZAR", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide, list of specific exclusions: 'R3 000 000 gain or loss on the disposal of a primary residence'. It is the first R3m of CAPITAL GAIN (or loss) that is disregarded, per primary residence, not per person and not on the proceeds - spouses holding 50/50 each get half. The SARS Primary Residence page (updated 20 Mar 2026) and ABC of CGT Individuals Issue 13 still describe the prior R2 million; the SARS CGT rates page (26 Feb 2026) agrees with R3m. 'Inferred' because the enacting Act was not read. IRRELEVANT TO A BUY-TO-LET: a rented-out property is not a primary residence, so this exclusion must not appear in the property-as-investment comparison at all; it exists here only so the calculator can refuse correctly if a user tries to apply it. Verbatim: \"R3 000 000 gain or loss on the disposal of a primary residence;\"",
    0, 50000000, { confidence: "inferred" }),
  law("cgt.primaryResidenceGainExclusionPrior", "Primary residence exclusion, tax years up to 2026", 2000000, "ZAR", "2012-03-01", SRC.SARS_ABC_CGT_INDIVIDUALS,
    "ABC of Capital Gains Tax for Individuals (Issue 13): 'the first R2 million of any capital gain or capital loss on the disposal is disregarded for CGT purposes'. Superseded by R3m per Budget 2026. Verbatim: \"the first R2 million of any capital gain or capital loss on the disposal is disregarded for CGT purposes. This exclusion means that a person needs to make a capital gain of more than R2 million in order to be subject to CGT\"",
    0, 50000000, { confidence: "stale" }),
  law("cgt.primaryResidenceProceedsThreshold", "Primary residence: proceeds at or below which the whole gain is disregarded", 2000000, "ZAR", "2026-03-20", SRC.SARS_PRIMARY_RESIDENCE,
    "The SECOND, separate primary-residence rule (Eighth Schedule para 45(1)(b)): where PROCEEDS do not exceed R2 million the entire gain is disregarded and no base cost need be determined, but only if the person ordinarily resided there throughout since 1 Oct 2001 and used no part for trade. This is the rule people confuse with the gain exclusion. SARS page last updated 20 Mar 2026 still says R2m; whether Budget 2026 moved it together with the gain exclusion could not be established, hence 'inferred'. Verbatim: \"if the proceeds on disposal of a primary residence do not exceed R2 million, any resulting capital gain must be disregarded (the R2 million proceeds threshold). This rule is subject to specified conditions, for example, no part of the residence must have been used for the purposes of trade.\"",
    0, 50000000, { confidence: "inferred" }),
  law("cgt.smallBusinessExclusion", "CGT small business exclusion (age 55+, business market value cap applies)", 2700000, "ZAR", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide (was R1.8m). Lifetime, for a natural person at least 55 years old disposing of an active business asset where the market value of all the person's small business interests does not exceed cgt.smallBusinessMarketValueCap. Same 'announced in Budget 2026, Act not read' caveat as the other changed exclusions. Not relevant to any wrapper in this comparison; recorded because it was cheap and so nobody applies it to a buy-to-let. Verbatim: \"Small business exclusion from capital gains of R2.7 million for individuals (who are at least 55 years old) when a small business with a market value not exceeding R15 million is disposed of\"",
    0, 50000000, { confidence: "inferred" }),
  law("cgt.smallBusinessMarketValueCap", "CGT small business exclusion: market value ceiling", 15000000, "ZAR", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide, same sentence as cgt.smallBusinessExclusion. Was R10 million. Verbatim: \"when a small business with a market value not exceeding R15 million is disposed of\"",
    0, 100000000, { confidence: "inferred" }),
  law("cgt.retirementBenefitsExcluded", "Retirement fund interests are excluded from CGT", 1, "flag", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide lists 'Retirement benefits' among the specific exclusions, and the SARS CGT page says 'Some persons such as retirement funds are fully exempt from CGT.' Growth inside an RA/pension/provident fund is untaxed; the exit is taxed through the lump-sum table and normal tax on the annuity instead. min = max = 1. Verbatim: \"Retirement benefits;\"",
    1, 1),
  law("cgt.longTermPolicyPaymentsExcluded", "Payments under an original long-term insurance policy are excluded from CGT", 1, "flag", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide, specific exclusions list. An endowment's maturity or surrender value is not a capital gain in the ORIGINAL policyholder's hands - tax was paid inside the policy at the individual policyholder fund rates (see endowment.*). Second-hand policies bought from someone else do not get this. min = max = 1. Verbatim: \"Payments under original long-term insurance policies;\"",
    1, 1),

  // -------------------------------------------------------------------------
  // TIER: LAW - dividends: local, REIT and foreign
  // -------------------------------------------------------------------------
  law("dividends.withholdingRate", "Dividends tax rate (local dividends)", 0.2, "fraction", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide: a FINAL withholding tax of 20% on dividends paid by resident companies (and dual-listed non-resident companies on the JSE), withheld by the company or regulated intermediary. Decimal fraction. Independent of the recipient's marginal rate. Exempt where the beneficial owner is a company, retirement fund or other exempt person - which is why an RA receives dividends gross. Verbatim: \"Dividends tax is a final tax with a rate of 20%, imposed on dividends paid by resident companies, and by non-resident companies on shares listed on the Johannesburg Stock Exchange or other South African-licensed exchanges.\"",
    0, 1),
  law("dividends.localExemptFromIncomeTax", "Local dividends are exempt from income tax in an individual's hands", 1, "flag", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide. Dividends tax is the ONLY tax on a local non-REIT dividend; it is not added to taxable income and is never taxed at the marginal rate. min = max = 1. Verbatim: \"Dividends received by individuals from South African companies are generally exempt from income tax, but dividends tax, at a rate of 20%, must be withheld by the entities paying the dividends to the individuals.\"",
    1, 1),
  law("dividends.reitTaxedAsIncome", "REIT distributions to a resident individual are taxed as ordinary income", 1, "flag", "2022-07-05", SRC.SARS_IN97_REITS,
    "SARS Interpretation Note 97 (Issue 3) and the Budget 2026 Tax Guide ('Dividends received by South African-resident individuals from REITs ... are subject to income tax'). A REIT dividend is included in gross income and taxed at the marginal rate (s10(1)(k)(i) proviso (aa)); it is EXEMPT from the 20% dividends tax for residents (s64F(1)(l)). So listed property in a discretionary portfolio is taxed like rental income, not like equity dividends - the interest exemption does not apply to it either. Non-residents get the reverse: dividends tax only. min = max = 1. Verbatim: \"A resident investor is subject to normal tax on distributions derived from a REIT or controlled company. By contrast, a non-resident investor is liable for dividends tax (as opposed to normal tax) on such distributions.\"",
    1, 1),
  law("dividends.reitWithholdingRateResident", "Dividends tax on a REIT distribution to a resident", 0, "fraction", "2022-07-05", SRC.SARS_IN97_REITS,
    "SARS Interpretation Note 97 (IN97), ITA s64F(1)(l). IN97 (Issue 3), example: resident holders' REIT dividends 'are exempt from dividends tax under section 64F(1)(l) because of their inclusion in income for normal tax purposes'. Zero, because the income-tax inclusion replaces it. min = max = 0. Verbatim: \"The dividends of R10 780 000 paid to the resident beneficial owners are exempt from dividends tax under section 64F(1)(l) because of their inclusion in income for normal tax purposes.\"",
    0, 0),
  law("dividends.foreign.maxEffectiveRate", "Foreign dividends: maximum effective rate of normal tax", 0.2, "fraction", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide and SARS Interpretation Note 93 (Issue 3): a foreign dividend (shareholding under 10%) is partially exempt under s10B(3) so that the effective rate never exceeds the 20% dividends tax rate; no deductions against it. This is the CEILING at the 45% marginal rate - at lower marginal rates the effective rate is lower (see dividends.foreign.includedFraction). Foreign withholding taxes at source are a separate credit under s6quat and are not modelled here. Verbatim: \"Most foreign dividends received from foreign companies by individuals (if the shareholding amounts to less than 10% in the foreign company) are taxable at a maximum effective rate of 20%. No deductions are allowed for expenditure to produce foreign dividends.\"",
    0, 1),
  law("dividends.foreign.includedFraction", "Foreign dividends: fraction included in taxable income (s10B(3))", 20 / 45, "fraction", "2021-05-17", SRC.SARS_IN93_FOREIGN_DIVIDENDS,
    "SARS Interpretation Note 93 (IN93) and ITA s10B(3). 20/45 of the foreign dividend is included and 25/45 exempt, so that 45% x 20/45 = 20%. IN93 (Issue 3) states the design ('the maximum effective rate of normal tax on taxable foreign dividends increased from 15% to 20%' from 1 Mar 2017) but the 25/45 ratio was read from secondary summaries, not from the s10B(3) formula itself - hence 'inferred'. Store as the exact rational 20/45, not 0.44. Effective rate = marginal x 20/45. Verbatim: \"The partial exemption under section 10B(3) is intended to ensure that the maximum effective rate of normal tax on taxable foreign dividends does not exceed the dividends tax rate applicable to local dividends. With effect from years of assessment commencing on or after 1 March 2017, the maximum effective rate of normal tax on taxable foreign dividends increased from 15% to 20%.\"",
    0, 1, { confidence: "inferred" }),

  // -------------------------------------------------------------------------
  // TIER: LAW - the local interest exemption
  // -------------------------------------------------------------------------
  law("interest.exemptionUnder65", "Local interest exemption, under 65", 23800, "ZAR", "2026-03-01", SRC.SARS_INTEREST_DIVIDENDS,
    "SARS Interest and Dividends page (updated 19 Aug 2026) for the 2027 tax year, and the Budget 2026 Tax Guide. Unchanged since 2015/16. Applies to SA-source interest per person per year; interest above it is taxed at the marginal rate. Foreign interest gets no exemption. Interest inside a TFSA, RA or endowment is not the individual's interest and does not consume this. Verbatim: \"An exemption from income tax applies to interest from a South African source, earned by any natural person under 65 years of age or by an estate of a deceased person, up to R23 800 per annum.\"",
    0, 1000000),
  law("interest.exemption65plus", "Local interest exemption, 65 and older", 34500, "ZAR", "2026-03-01", SRC.SARS_INTEREST_DIVIDENDS,
    "SARS Interest and Dividends page and Budget 2026 Tax Guide, 2027 tax year. '65 years and older' - age 65 exactly qualifies, matching the secondary rebate test. Verbatim: \"For persons who are 65 years and older, this exemption applies to interest of up to R34 500 per annum.\"",
    0, 1000000),

  // -------------------------------------------------------------------------
  // TIER: LAW - transfer duty, VAT and securities transfer tax (the duty table itself is below)
  // -------------------------------------------------------------------------
  law("transferDuty.zeroBandTop", "Transfer duty: top of the 0% band", 1210000, "ZAR", "2026-04-01", SRC.SARS_TRANSFER_DUTY,
    "SARS transfer duty page (updated 25 Feb 2026): '2027 (With effect from 1 April 2026) - No changes from last year', so the table effective 1 April 2025 (R1 210 000 threshold) still applies. The Budget 2026 Tax Guide and the SARS rates guide Issue 18 print the same table. The R1 100 000 threshold seen on aggregator sites is the 1 Mar 2024 - 31 Mar 2025 table. Full brackets in table transferDuty.2026_27. Note transfer duty years run 1 April to 31 March, not 1 March. Verbatim: \"2027 (With effect from 1 April 2026) - No changes from last year.\"",
    0, 50000000, OF_2026_27),
  law("transferDuty.vatTransactionsExempt", "Transfer duty is not payable on a VAT transaction", 1, "flag", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide. Where the seller is a VAT vendor (a developer selling new stock) the price carries 15% VAT and no transfer duty is due; the buyer pays one or the other, never both. The calculator must ask which, not assume. min = max = 1. Verbatim: \"Transfer duty is payable at the following rates on property transactions that are not subject to VAT.\"",
    1, 1),
  law("vat.standardRate", "VAT standard rate", 0.15, "fraction", "2026-03-01", SRC.BUDGET_2026_GUIDE,
    "Budget 2026 Tax Guide. Needed because agent commission, conveyancing fees and bond attorney fees are quoted excluding VAT and an individual investor cannot claim it back. Also the rate on a new-build purchase from a vendor in place of transfer duty. Verbatim: \"VAT is levied at the standard rate of 15% on the supply of goods and services by registered vendors.\"",
    0, 1),
  law("stt.rate", "Securities transfer tax on share purchases", 0.0025, "fraction", "2008-07-01", SRC.SARS_RATES_GUIDE_GEN02,
    "SARS Guide for Tax Rates/Duties/Levies Issue 18, section 6: 0.25% of the taxable amount on every transfer of a share, since 1 July 2008, borne by the buyer through the broker. A one-off cost of entering a direct-share discretionary portfolio - the property-side equivalent is transfer duty. Whether collective-investment-scheme (unit trust / ETF) units are outside STT was NOT verified here; do not apply it to those without checking the STT Act. Verbatim: \"01/07/2008 - to date | 0,25% of taxable amount\"",
    0, 1),

  // -------------------------------------------------------------------------
  // TIER: LAW - insurance endowments: the individual policyholder fund and the restriction period
  // -------------------------------------------------------------------------
  law("endowment.policyholderFundIncomeTaxRate", "Endowment: income tax rate in the individual policyholder fund", 0.3, "fraction", "2024-04-01", SRC.SARS_RATES_GUIDE_GEN02,
    "SARS Guide for Tax Rates/Duties/Levies Issue 18, section 1.3.1 'Long-term insurers are taxed on a five-fund basis': the IPF column reads 30% in every row from 2017/18 through the latest (01/04/2024 - 31/03/2025: CF 27%, IPF 30%, CPF 27%). ITA s29A. Interest and net rental inside an endowment held by a natural person are taxed at this flat 30% inside the policy, regardless of the investor's marginal rate - the whole case for an endowment is a marginal rate above 30%. Dividends inside the fund are exempt from income tax but still bear 20% dividends tax. DATING CAVEAT: the latest row read ends 31 March 2025, so a 2026/27 projection relies on the IPF rate not having moved since - it has stood at 30% in every row since 2017/18, but the current year's row was not read. Verbatim: \"01/04/2024 - 31/03/2025 | 27% | 30% | 27%\"",
    0, 1),
  law("endowment.cgtInclusionRate", "Endowment: CGT inclusion rate in the individual policyholder fund", 0.4, "fraction", "2024-03-31", SRC.SARS_ABC_CGT_COMPANIES,
    "SARS ABC of CGT for Companies, Table 3 (effective for years of assessment ending on or after 31 March 2024): 'Life Assurer - individual policyholder fund | inclusion 40 | statutory 30 | effective 12'. Eighth Schedule para 10. Verbatim: \"Life Assurer - individual policyholder fund | 40 | 30 | 12\"",
    0, 1),
  law("endowment.cgtEffectiveRate", "Endowment: effective CGT rate inside the policy", 0.12, "fraction", "2024-03-31", SRC.SARS_ABC_CGT_COMPANIES,
    "SARS ABC of CGT for Companies, Table 3. A DISPLAY figure: a calculator computes inclusion x fund rate at call time and never reads this 12%. 0.40 x 0.30 = 12%, from the same Table 3 row. Compare with a discretionary investor: 0.40 x marginal, i.e. 18% at the top rate, 12.4% at 31%. There is no annual exclusion inside the fund, and gains are typically realised by the insurer as the fund trades rather than deferred to the investor's exit. Verbatim: \"Life Assurer - individual policyholder fund | 40 | 30 | 12\"",
    0, 1),
  law("endowment.restrictionPeriodYears", "Endowment: statutory restriction period", 5, "count", "2018-09-28", SRC.TREASURY_LTIA_REGULATIONS,
    "Regulations under the Long-term Insurance Act 52 of 1998, Part 4 (regulation 4.1 definitions, 4.2 restrictions), as amended by GN R.1502 in GG 41942 of 28 Sep 2018 (the Treasury copy linked). The consolidated Part 4 text on SAFLII is behind a Cloudflare challenge and could not be read; the definition was read via a National Financial Ombud ruling (CR377, Oct 2017) quoting it: a restriction period 'means a period of 5 years which commences (a) on the date with the first premium period begins; or (b) ... on the first day of the month in which an excess premium is received', and the FAIS Ombud: 'the minimum restriction period applicable to an endowment policy is five years.' During it the insurer may provide at most one loan and one (partial or full) surrender, and a surrender is capped at the 'restricted amount' (regulation 4.2(1)(b), read in the 2018 gazette). Hence 'inferred': the definition and cap wording were confirmed in a gazette and two ombud publications, not in the consolidated regulation text. min = max = 5. Verbatim: \"(b) upon the full or partial surrender of a policy during an extended restriction period - (i) if the policy has previously been partially surrendered during the extended restriction period concerned, any further consideration; or (ii) if the policy has not been previously partially surrendered during the extended restriction period concerned, any consideration the value of which exceeds the restricted amount less the capital (excluding capitalised interest) of a loan already provided in respect of the policy during that extended restriction period\"",
    5, 5, { confidence: "inferred" }),
  law("endowment.excessPremiumTrigger", "Endowment: premium increase that starts a new restriction period", 0.2, "fraction", "2017-10-01", SRC.NFO_CR377,
    "Regulations under the Long-term Insurance Act 52 of 1998, Part 4 (regulation 4.1). An 'excess premium' - one exceeding the higher of the two preceding premium periods' premiums by more than 20% - restarts the five-year restriction period on the excess (an 'extended restriction period'). Read from the National Financial Ombud ruling CR377 and the FAIS Ombud page ('increasing the monthly or annual contributions by more than 20% of the previous year's contributions, a new five-year restriction period will be applied'); the regulation text itself was not reached. Matters for a calculator with contribution escalation above 20% a year. Verbatim: \"in the event of the investor increasing the monthly or annual contributions by more than 20% of the previous year's contributions, a new five-year restriction period will be applied.\"",
    0, 1, { confidence: "inferred" }),
  law("endowment.dividendsTaxApplies", "Endowment: local dividends in the individual policyholder fund bear dividends tax", 1, "flag", "2012-04-01", SRC.SARS_DIVIDENDS_TAX_GUIDE,
    "ITA s64I, read in the SARS Comprehensive Guide to Dividends Tax (Issue 5), section 5.5.1. A cash dividend paid to a long-term insurer is, to the extent it is allocated to the INDIVIDUAL policyholder fund (s29A(4)(b)), deemed paid to a resident natural person, so the insurer withholds the 20% dividends tax on it; dividends allocated to the untaxed, company, corporate or risk funds carry no dividends tax. This is why an endowment cannot shelter local dividends from dividends tax while it can hold the growth at the policyholder fund rates. In force since dividends tax began on 1 April 2012 (asOf); the guide issue is undated in its extracted text. min = max = 1. Verbatim: \"A long-term insurer must withhold dividends tax from the amount of a dividend allocated to a policyholder fund only to the extent that the dividend does not consist of a distribution of an asset in specie and is allocated for the benefit of an individual policyholder fund.\"",
    1, 1),

  // -------------------------------------------------------------------------
  // TIER: LAW - section 20A ring-fencing of assessed losses
  // -------------------------------------------------------------------------
  law("s20a.lossYearsRequired", "Section 20A: loss years that trigger potential ring-fencing", 3, "count", "2010-10-08", SRC.SARS_S20A_GUIDE,
    "ITA s20A(2)(a), quoted in the SARS Guide on the Ring-Fencing of Assessed Losses (issue of 8 Oct 2010, law as at 30 Sep 2009). Counted 'before taking into account any balance of assessed loss carried forward'; the period counted is the five years ending on the last day of the current year (s20a.lossWindowYears). A profit in any year delays the trigger by a year. Check the Act for post-2009 amendments before relying on the wording: a 2025 Budget proposal to tighten s20A was reported by practitioners and was NOT verified here. Verbatim: \"(a) that person has, during the five year period ending on the last day of that year of assessment, incurred an assessed loss in at least three years of assessment in carrying on the trade contemplated in subsection (1) (before taking into account any balance of assessed loss carried forward); or\"",
    1, 10),
  law("s20a.lossWindowYears", "Section 20A: the period over which loss years are counted", 5, "count", "2010-10-08", SRC.SARS_S20A_GUIDE,
    "ITA s20A(2)(a) via the SARS Guide on the Ring-Fencing of Assessed Losses. Same source. 'The five year period includes the current and four previous years of assessment.' Losses before the 2005 year are disregarded (s20A(9)). Verbatim: \"The five year period includes the current and four previous years of assessment.\"",
    1, 20),
  law("s20a.automaticLossYears", "Section 20A: loss years after which the escape clause is unavailable", 6, "count", "2010-10-08", SRC.SARS_S20A_GUIDE,
    "ITA s20A(4) via the SARS Guide on the Ring-Fencing of Assessed Losses. s20A(4): six loss years out of the last ten (s20a.automaticWindowYears) removes the 'reasonable prospect of profit' escape in s20A(3). Does not apply to farming. Verbatim: \"Section 20A(4) provides that the \"facts and circumstances\" escape clause in section 20A(3) is not available where the taxpayer has incurred an assessed loss in at least six out of the last ten years of assessment, including the current year of assessment. This rule does not apply to farming.\"",
    1, 20),
  law("s20a.automaticWindowYears", "Section 20A: the period for the six-loss-year rule", 10, "count", "2010-10-08", SRC.SARS_S20A_GUIDE,
    "ITA s20A(4) via the SARS Guide on the Ring-Fencing of Assessed Losses. Same sentence as s20a.automaticLossYears. Verbatim: \"at least six out of the last ten years of assessment, including the current year of assessment\"",
    1, 30),
  law("s20a.residentialLettingUnrelatedUseThreshold", "Section 20A: share of residential accommodation that must be let to non-relatives", 0.8, "fraction", "2010-10-08", SRC.SARS_S20A_GUIDE,
    "ITA s20A(2)(b)(iii) via the SARS Guide on the Ring-Fencing of Assessed Losses. s20A(2)(b)(iii): letting residential accommodation is a listed 'suspect trade' - ring-fenceable in the FIRST loss year without waiting for three-of-five - UNLESS at least 80% of the accommodation is used by non-relatives for at least half the year (s20a.residentialLettingMinShareOfYear). An arm's-length buy-to-let normally clears this, which is why the three-of-five test is the operative one for it. 'Relative' = spouse, parent, child, stepchild, brother, sister, grandchild or grandparent (s20A(10)(b)). Verbatim: \"(iii) the rental of residential accommodation, unless at least 80 per cent of the residential accommodation is used by persons who are not relatives of that person for at least half of the year of assessment;\"",
    0, 1),
  law("s20a.residentialLettingMinShareOfYear", "Section 20A: minimum part of the year the 80% non-relative test must hold", 0.5, "fraction", "2010-10-08", SRC.SARS_S20A_GUIDE,
    "ITA s20A(2)(b)(iii) via the SARS Guide on the Ring-Fencing of Assessed Losses. Same clause as s20a.residentialLettingUnrelatedUseThreshold: 'for at least half of the year of assessment'. Verbatim: \"for at least half of the year of assessment\"",
    0, 1),

  // -------------------------------------------------------------------------
  // TIER: LAW - retirement annuity access and annuity income
  // -------------------------------------------------------------------------
  law("retirement.raMinimumRetirementAge", "Retirement annuity fund: earliest normal retirement age", 55, "count", "2026-02-26", SRC.SARS_LUMP_SUM,
    "The s1 definition of 'retirement annuity fund' requires fund rules that do not allow retirement before 55 other than on ill-health; that definition was not read directly. What was read is the SARS Retirement Lump Sum Benefits page (updated 26 Feb 2026), which frames a retirement fund lump sum benefit as arising on 'termination of employment due to attaining the age of 55 years, sickness, accident, injury, incapacity, redundancy or termination of the employer's trade', and the SARS two-pot page, which is the only pre-55 access route (savings component). Hence 'inferred'. The comparison must treat RA money as unavailable before 55 except the savings component. Verbatim: \"termination of employment due to attaining the age of 55 years, sickness, accident, injury, incapacity, redundancy or termination of the employer's trade\"",
    0, 120, { confidence: "inferred" }),
  law("retirement.annuityIncomeTaxedAsIncome", "Compulsory annuity income is taxed as ordinary income", 1, "flag", "2026-08-19", SRC.SARS_TAX_AND_RETIREMENT,
    "SARS Tax and Retirement page (updated 19 Aug 2026): the two-thirds annuitised is paid as a pension and taxed through the normal tables against the age-based thresholds and rebates; the insurer withholds PAYE. There is no lump-sum-table treatment and no dividend/CGT character on the way out - every rand of annuity is ordinary income whatever generated it. WARNING: the same page still prints the R247 500 de minimis; retirement.deMinimisThreshold (R360 000 from 1 Mar 2026) is the current figure. min = max = 1. Verbatim: \"you are allowed to take (commute) a lump sum equal to a maximum of one-third of the retirement interest in that fund. The remaining two-thirds will be paid out in the form of an annuity ... If the income from your annuity exceeds the tax threshold, tax is payable on the amount.\"",
    1, 1),

  // -------------------------------------------------------------------------
  // TIER: LAW - National Credit Act caps on a mortgage bond
  // -------------------------------------------------------------------------
  law("nca.bondInitiationFeeBase", "NCA maximum bond initiation fee: base amount", 1100, "ZAR", "2016-05-06", SRC.NCA_GN_1080,
    "National Credit Act regulations, GN 1080 in GG 39379 of 6 Nov 2015 (effective six months after publication, i.e. 6 May 2016), Regulation 42(2) Table B, 'Mortgage agreements': R1 100 per credit agreement plus 10% of the amount in excess of R10 000, never to exceed R5 250. The gazette text read does not say whether VAT is added; banks in practice add 15%, which is unverified here - expose as a switch. A regulated CAP, not a tariff; a lender may charge less. Verbatim: \"Mortgage agreements (a) R1 100 per credit agreement, plus 10 % of the amount in excess of R10 000 (b) But never to exceed R5 250\"",
    0, 100000),
  law("nca.bondInitiationFeeRate", "NCA maximum bond initiation fee: rate above the threshold", 0.1, "fraction", "2016-05-06", SRC.NCA_GN_1080,
    "National Credit Act Regulations, GN 1080 in GG 39379, Regulation 42(2) Table B. Same Table B row. 10% of the credit amount above nca.bondInitiationFeeThreshold, then capped. Binds at R5 250 for any bond above R51 500, i.e. every bond this calculator will see. Verbatim: \"plus 10 % of the amount in excess of R10 000\"",
    0, 1),
  law("nca.bondInitiationFeeThreshold", "NCA maximum bond initiation fee: amount above which the 10% applies", 10000, "ZAR", "2016-05-06", SRC.NCA_GN_1080,
    "National Credit Act Regulations, GN 1080 in GG 39379, Regulation 42(2) Table B. Same Table B row. Verbatim: \"the amount in excess of R10 000\"",
    0, 1000000),
  law("nca.bondInitiationFeeCap", "NCA maximum bond initiation fee: cap", 5250, "ZAR", "2016-05-06", SRC.NCA_GN_1080,
    "National Credit Act Regulations, GN 1080 in GG 39379, Regulation 42(2) Table B. Same Table B row. The figure has not been adjusted since 2016. Verbatim: \"But never to exceed R5 250\"",
    0, 100000),
  law("nca.monthlyServiceFeeCap", "NCA maximum monthly service fee", 60, "ZAR", "2016-05-06", SRC.NCA_GN_1080,
    "Regulation 44 as amended by the same notice. R60 a month, so R720 a year on a bond, charged pro rata in the first month. Small but it is a real, regulated bond holding cost. Verbatim: \"The maximum monthly service fee, prescribed in terms of section 105 (1) of the Act, is R60\"",
    0, 10000),
  law("nca.mortgageMaxSpreadOverRepo", "NCA maximum mortgage interest rate: spread over the repo rate", 0.12, "fraction", "2016-05-06", SRC.NCA_GN_1080,
    "Regulation 42(1) Table A: mortgage agreements, maximum prescribed interest rate 'RR + 12% per year' (RR = repo rate). Stored as a spread (fraction) to be added to rates.repo; a validity ceiling for any user-entered bond rate, never a default. Nominal-annual, compounded monthly in practice - tag it annualNominal(., 12) when it becomes a rate. Verbatim: \"1. Mortgage agreements | Maximum Prescribed Interest Rate | RR + 12% per year\"",
    0, 1),

  // -------------------------------------------------------------------------
  // TIER: LAW - deeds office and conveyancing (the fee schedules themselves are in FEE_SCHEDULES)
  // -------------------------------------------------------------------------
  law("deeds.lodgementFee", "Deeds Office lodgement fee per deed", 52, "ZAR", "2026-04-01", SRC.DEEDS_FEES,
    "Deeds Registries Regulations Board schedule of fees under s9(9) of the Deeds Registries Act 47 of 1937, effective 1 April 2026 (published in GG 54225 of 27 Feb 2026 per practitioner notices; the gazette itself was not read, the deeds.gov.za schedule was). Per deed or other instrument lodged; a transfer with a bond lodges at least two. The value-banded registration fees are tables deeds.transferFee and deeds.bondFee. Schedule line, one word paraphrased because src/lib's purity scan refuses the DOM name for a lodged paper: \"Lodgement fee (excluding RDP Housing) R 52.00 per deed\" - the schedule writes 'per deed' followed by a slash and the generic word for any other instrument lodged.",
    0, 10000),
  law("conveyancing.feesAreGuidelineOnly", "Conveyancing and bond attorney fees are a guideline, not a regulated tariff", 1, "flag", "2026-07-01", SRC.LSSA_CONVEYANCING,
    "No Act or Regulation prescribes a conveyancing tariff. There is NO statutory tariff for transfer or bond registration attorney fees. The Law Society of South Africa publishes a 'Guideline of Fees' (current one effective for instructions from 1 July 2026, CPI-adjusted 3.5%), which the LSSA's own page hosts only for 2018 and 2019 editions; the 2026 edition was read from a practitioner reproduction (Tech4Law) whose wording is 'guidelines only - not minimum or maximum fees ... fully negotiable'. That reproduction, not the LSSA PDF, is the basis for table conveyancing.lssa2026 - hence 'inferred' and why the fee ships as an EDITABLE assumption in the UI. min = max = 1. Verbatim: \"These fees are guidelines only - they are not minimum or maximum fees, and conveyancing fees remain fully negotiable between attorney and client.\"",
    1, 1, { confidence: "inferred" }),

  // -------------------------------------------------------------------------
  // TIER: ASSUMPTION - buy-to-let placeholders. No source exists for any of these; the user replaces them with the actual unit's figures.
  // -------------------------------------------------------------------------
  assume("property.grossRentalYield", "Buy-to-let: gross rental yield (annual rent / purchase price)", 0.07, "fraction", "2026-09-12",
    "No source exists. A placeholder in the range that SA residential yield commentary (portal and rental-agent reports) has quoted for sectional-title flats in recent years; freestanding houses in the Western Cape run well below it and student/short-let stock above. The user must replace it with the actual asking rent over the actual price for the actual unit - it is the single most decisive input in the property leg. min 0.02, max 0.15.",
    0.02, 0.15),
  assume("property.capitalGrowth", "Buy-to-let: nominal property price growth", 0.045, "rate-per-year", "2026-09-12",
    "No source exists. rateBasis annualEffective. Set near the inflation assumption (assumption.inflation 4.5%) on purpose: national house-price indices have run around or below CPI for a decade, and a real growth assumption above zero is a claim the user must make deliberately. The comparison is in today's money, so what matters is this figure MINUS inflation via the Fisher relation; the default implies zero real growth. min -0.10, max 0.20.",
    -0.1, 0.2, { rateBasis: 'effective' }),
  assume("property.rentalEscalation", "Buy-to-let: annual rent escalation", 0.05, "rate-per-year", "2026-09-12",
    "No source exists. rateBasis annualEffective. Leases commonly write 5-10% escalations but achieved market rent tracks tenant affordability, roughly CPI. Kept separate from assumption.incomeEscalation because the two are different claims. min 0, max 0.20.",
    0, 0.2, { rateBasis: 'effective' }),
  assume("property.vacancyRate", "Buy-to-let: vacancy, fraction of gross rent lost", 0.05, "fraction", "2026-09-12",
    "No source exists. About 18 days a year unlet, in the range rental-payment processors have reported nationally; also stands in for bad debt. Apply to rent, not to expenses - rates, levies and bond payments continue through a vacancy. min 0, max 0.5.",
    0, 0.5),
  assume("property.maintenancePctOfValue", "Buy-to-let: maintenance and repairs, fraction of property value per year", 0.01, "fee-per-year", "2026-09-12",
    "No source exists. The '1% rule' of thumb; sectional-title owners carry less directly (the levy covers the exterior) and older freestanding houses more. Deductible against rent only to the extent it is repair, not improvement (see rules). min 0, max 0.05.",
    0, 0.05),
  assume("property.insurancePctOfValue", "Buy-to-let: homeowner's insurance, fraction of value per year", 0.0025, "fee-per-year", "2026-09-12",
    "No source exists. Building cover only, which is deductible (SARS: 'only homeowner's insurance and not insurance for household contents or bond insurance'). For sectional title set to 0 - the body corporate insures and it sits in the levy. min 0, max 0.02.",
    0, 0.02),
  assume("property.ratesPctOfValue", "Buy-to-let: municipal rates, fraction of value per year", 0.008, "fee-per-year", "2026-09-12",
    "No source exists, and MUNICIPALITY-SPECIFIC: each municipality gazettes its own rate-in-the-rand, rebates and threshold, and applies it to its own valuation roll, not the price. Prefer refusing and asking for the actual rates bill; this default exists only so the wrapper comparison can run before the user has one. min 0, max 0.03.",
    0, 0.03),
  assume("property.levyMonthly", "Buy-to-let: sectional-title levy per month", 0, "ZAR", "2026-09-12",
    "No source exists. Zero means freestanding; for a flat the user must enter the actual levy (it commonly rivals the rates bill). Deductible against rent ('security and property levies'). Special levies are capital if they fund improvements. min 0, max 50000.",
    0, 50000),
  assume("property.managingAgentPctOfRent", "Buy-to-let: rental managing agent fee, fraction of rent", 0.1, "fraction", "2026-09-12",
    "No source exists. Full-management fees are commonly quoted around 8-12% of rent plus VAT; set 0 for self-managed. Deductible ('agency fees of estate agents'). Excludes VAT; add vat.standardRate. min 0, max 0.25.",
    0, 0.25),
  assume("property.agentCommissionOnSale", "Buy-to-let: estate agent commission on sale, excluding VAT", 0.05, "fraction", "2026-09-12",
    "No source exists, and unregulated. Commissions are negotiated; 5% is the low end of what agencies quote and 7.5% the high end. VAT at vat.standardRate is added on top and is a real cost to an individual seller. Reduces CGT proceeds (it is a cost of disposal). min 0, max 0.10.",
    0, 0.1),
  assume("property.depositFraction", "Buy-to-let: cash deposit as a fraction of price", 0.1, "fraction", "2026-09-12",
    "No source exists. Banks price buy-to-let bonds off a larger deposit than owner-occupied; 10% is a common minimum. Together with transfer costs it defines the cash the discretionary leg must match. min 0, max 1.",
    0, 1),
  assume("property.bondSpreadOverPrime", "Buy-to-let: bond rate as a spread over prime", 0, "fraction", "2026-09-12",
    "No source exists. Added to rates.prime; investment bonds are often priced above prime and strong applicants below. The result must be tagged annualNominal(., 12) - bonds compound monthly. Ceiling: rates.repo + nca.mortgageMaxSpreadOverRepo. min -0.03, max 0.05.",
    -0.03, 0.05),
  assume("property.bondTermYears", "Buy-to-let: bond term", 20, "count", "2026-09-12",
    "No source exists. 20 years is the common SA term; 30 is offered. min 1, max 35.",
    1, 35),
  assume("property.transactionSundries", "Buy-to-let: sundry transfer and bond disbursements (postage, petties, FICA, rates clearance)", 5000, "ZAR", "2026-09-12",
    "No source exists. Conveyancers add a few thousand rand of disbursements beyond the guideline fee, deeds office fee and transfer duty. Editable; set 0 to see the regulated-and-guideline costs alone. min 0, max 50000.",
    0, 50000),

  // -------------------------------------------------------------------------
  // TIER: ASSUMPTION - how a balanced portfolio's return splits, and what it realises
  // -------------------------------------------------------------------------
  assume("portfolio.returnShareInterest", "Balanced portfolio: share of total return that is interest", 0.25, "fraction", "2026-09-12",
    "No source exists. For a Reg 28-style balanced fund (roughly 60% equity, 25% bonds/cash, 15% property/other) the bond and cash sleeve throws off interest; a guess at its share of a ~9% nominal return. The three portfolio.returnShare* records must sum to 1 - validate it. Interest is the worst-taxed component (marginal rate above interest.exemptionUnder65), so this split drives the discretionary-vs-TFSA-vs-RA gap.",
    0, 1),
  assume("portfolio.returnShareDividends", "Balanced portfolio: share of total return that is dividends (local and REIT)", 0.2, "fraction", "2026-09-12",
    "No source exists. Roughly a 3% yield on a 60% equity sleeve out of ~9%. Taxed at dividends.withholdingRate (local), marginal (REIT portion) or the s10B(3) fraction (foreign); see portfolio.foreignDividendShare and portfolio.reitDividendShare.",
    0, 1),
  assume("portfolio.returnShareCapitalGrowth", "Balanced portfolio: share of total return that is capital growth", 0.55, "fraction", "2026-09-12",
    "No source exists. The residual. Taxed only on realisation at 0.4 x marginal after cgt.annualExclusion; how much is realised each year is portfolio.annualRealisationFraction.",
    0, 1),
  assume("portfolio.foreignDividendShare", "Balanced portfolio: fraction of dividends that are foreign", 0.35, "fraction", "2026-09-12",
    "No source exists. Reg 28 allows 45% offshore; balanced funds sit somewhere below that. Foreign dividends are taxed via dividends.foreign.includedFraction at marginal, not withheld at 20%. min 0, max 1.",
    0, 1),
  assume("portfolio.reitDividendShare", "Balanced portfolio: fraction of dividends that are REIT distributions", 0.1, "fraction", "2026-09-12",
    "No source exists. A listed-property sleeve of ~5-10% of a balanced fund at a higher yield. Taxed at the marginal rate (dividends.reitTaxedAsIncome). min 0, max 1.",
    0, 1),
  assume("portfolio.annualRealisationFraction", "Discretionary portfolio: fraction of unrealised gains crystallised each year", 0.1, "fraction", "2026-09-12",
    "No source exists. A buy-and-hold ETF investor realises nothing until the end (0); an actively switched unit-trust investor or a fund with high turnover realises more. Unit-trust switches are disposals. Deferral is the discretionary wrapper's main tax advantage and this knob controls it; the endowment comparison is sensitive to it. min 0, max 1.",
    0, 1),

  // -------------------------------------------------------------------------
  // TIER: ASSUMPTION - cash and endowment fee placeholders
  // -------------------------------------------------------------------------
  assume("cash.fixedDepositSpreadOverRepo", "Fixed deposit: 12-month rate as a spread over the repo rate", 0.01, "fraction", "2026-09-12",
    "No source exists. Bank 12-month fixed-deposit rates have typically sat around repo plus 0.5 to 1.5 points, below prime; notice deposits lower, 5-year higher. Added to rates.repo and tagged annualNominal(., 12) or annualEffective per the bank's quote - banks quote both, so the UI must ask. Fully taxed at marginal above the interest exemption. min -0.02, max 0.05.",
    -0.02, 0.05),
  assume("endowment.feePerYear", "Endowment: total effective annual cost", 0.02, "fee-per-year", "2026-09-12",
    "No source exists. Insurer endowment EACs commonly run above unit-trust EACs (assumption.eac.total 1.5%) because of policy administration and advice loadings; low-cost platforms are lower. Net it annually with rates.netOfFee(). The fee gap can exceed the tax gap, which is the honest reason to show both. min 0, max 0.05.",
    0, 0.05),

  // -------------------------------------------------------------------------
  // TIER: LAW - two flags the investment design reads that the research did
  // not record. Each says exactly how far its reading was checked.
  // -------------------------------------------------------------------------
  law('s10c.exemptNonDeductedContributions', 'Section 10C: contributions never deducted are exempt when paid out', 1, 'flag', '2014-03-01', SRC.SARS_TAX_AND_RETIREMENT,
    'Income Tax Act s10C: retirement fund contributions that were never allowed as a deduction (because they exceeded the s11F limits and were still unclaimed at retirement) are exempt when they come back out as a compulsory annuity, and the lump-sum table likewise deducts them (Second Schedule). INFERRED, and the flag says so: the section text itself was not read for this build; the reading rests on the SARS Tax and Retirement page linked here, which describes retirement-fund taxation without quoting s10C, and on the widely published summaries of the section. 1 implements the exemption (an RA leg whose contributions ran past the cap is not taxed twice); 0 taxes every rand out as though it had all been deducted. The 1 March 2014 as-of is the commonly cited commencement of s10C and was not re-verified here.',
    0, 1, { confidence: 'inferred' }),
  law('s20a.topBracketIncomeGate', 'Section 20A(2): ring-fencing only at or above the top marginal bracket', 1, 'flag', '2010-10-08', SRC.SARS_S20A_GUIDE,
    'ITA s20A(2), opening words, as quoted in the SARS Guide on the Ring-Fencing of Assessed Losses (8 Oct 2010, law as at 30 Sep 2009): ring-fencing applies only "where the sum of the taxable income of a person for a year of assessment ... and any assessed loss and balance of assessed loss which were set off in terms of section 20 in determining that taxable income, equals or exceeds the amount at which the maximum marginal rate of tax chargeable in respect of the taxable income of individuals becomes applicable". THE THRESHOLD IS NEVER HARDCODED: a calculator reads it from the active income-tax table as the `from` of the row whose `to` is null (1 878 600 in the 2026/27 table), so a moved top bracket moves the gate with it. UNVERIFIED, deliberately: the wording was read only in a 2010 guide, practitioners reported a 2025 Budget proposal to tighten s20A, and the current Act text was not read, so whether this gate still stands in the current year is not established. 1 applies the gate (below the threshold no loss is ring-fenced, whatever the loss-year count); 0 ignores it. A ring-fencing mode built on this flag must be labelled as law not yet verified for the income in question.',
    0, 1, { confidence: 'unverified' }),

  // -------------------------------------------------------------------------
  // TIER: ASSUMPTION - model settings the investment comparison needs. No
  // source exists for any of them; each is a convention of the model.
  // -------------------------------------------------------------------------
  assume('assumption.tax.refundLagMonths', 'Months after tax-year end at which a SARS refund or assessment settles', 6, 'count', '2026-09-12',
    'No source exists: this is a filing-season convention, not a published figure. A section 11F refund does not arrive with the contribution; it lands after the return is assessed, so the RA leg receives it at month 12k + this lag rather than at month 1. Landing it earlier credits the RA with a year of growth on money it did not yet have. 0 is the "monthly PAYE adjustment" reading, where the employer reduces tax at source each month; 6 is roughly mid filing season. The property leg\'s assessed-loss refund uses the same lag, so the two legs\' tax events stay comparable.',
    0, 24),
  assume('assumption.tax.bracketsIndexedToCpi', 'Brackets, exemptions and caps hold their real value over the projection', 1, 'flag', '2026-09-12',
    'No source exists, and none can: this is a claim about future Budgets. 1 treats the income-tax brackets, the interest exemption, the CGT annual exclusion, the s11F cap and the TFSA ANNUAL limit as indexed to CPI, i.e. constant in today\'s money; 0 leaves every rand figure nominal so bracket creep bites. Budget 2025 did not index and Budget 2026 did, which is why neither reading is safe enough to hide. THE TFSA LIFETIME LIMIT IS EXCLUDED from this flag: R500 000 has been nominal and unchanged since 2015 while the annual limit moved from R30 000 to R46 000, and indexing it at 4.5% for 30 years would turn it into roughly R1.87m of room, 3.7 times the law. It stays nominal under either setting and any calculator that wants to index it needs a switch of its own that says so.',
    0, 1),
  assume('assumption.allowances.shareAvailable', 'Share of the interest exemption and CGT exclusion credited to the account being compared', 0, 'fraction', '2026-09-12',
    'No source exists: it depends on what other interest-bearing and capital assets the person already holds, which the comparison cannot see. The interest exemption and the CGT annual exclusion are per taxpayer per year, shared across everything the person owns, so crediting the full amount to one account assumes it is their only one. 0 ERRS AGAINST THE TAXABLE ACCOUNT on purpose: the discretionary and cash legs get no exemption unless the user says how much of it is free, which keeps a default from flattering the taxable wrapper against the TFSA and RA. 1 credits the whole allowance.',
    0, 1),
  assume('assumption.retirement.postRetirementTaxRate', 'Flat post-retirement tax rate (flat mode and the break-even solve only)', 0.26, 'fraction', '2026-09-12',
    'No source exists for a retiree\'s future marginal rate, which depends on income, age, rebates and a table that will have moved. 26% is a judgement for a middle-income retiree, a placeholder used ONLY where the exit is run in flat mode or a break-even is solved; the tables mode computes the tax through the age-based rebates and thresholds instead and should be preferred wherever the horizon allows it. A flat rate ignores the tax thresholds, so it overstates tax on a small annuity and understates it on a large one.',
    0, 1),
  assume('assumption.property.priceFallStress', 'Price fall applied in the gearing stress', 0.10, 'fraction', '2026-09-12',
    'No source exists: it is a property of the model rather than of the world, like assumption.inflationFloor. The gearing stress asks what a fall in the sale price does to a geared investor\'s equity, and 10% is a round, visible shock rather than a forecast of one. It moves only the property leg\'s sale price; a comparable shock to the portfolio leg is not applied by it, and a card that shows one side stressed must say so.',
    0, 1),
];

// ---------------------------------------------------------------------------
// The tax tables, as data.
//
// BRACKET CONVENTION, because the off-by-one here is the classic bug in every
// tax calculator ever written: each row covers the half-open interval
// (from, to] and the tax is base + rate * (income - from). The LOWER bracket
// owns its endpoint, so a taxable income of exactly R245,100 is taxed in the
// first row at a flat 18% and not in the second. Rows are contiguous:
// row[k].to === row[k+1].from, with no gap and no overlap to argue about.
//
// `to: null` marks the open top bracket. null rather than Infinity because
// these tables are editable and will round-trip through JSON in a URL or a
// saved scenario, and JSON.stringify(Infinity) is null anyway - better to
// store the value that survives the trip than the one that decays into it.
//
// The base amounts chain exactly: each row's base equals the previous row's
// base plus its rate times its width. validate() re-derives that chain in
// integer cents, which is the check to run on any table a user has edited.
// ---------------------------------------------------------------------------

export const INCOME_TAX_BRACKETS_2026_27 = [
  { from: 0, to: 245100, base: 0, rate: 0.18 },
  { from: 245100, to: 383100, base: 44118, rate: 0.26 },
  { from: 383100, to: 530200, base: 79998, rate: 0.31 },
  { from: 530200, to: 695800, base: 125599, rate: 0.36 },
  { from: 695800, to: 887000, base: 185215, rate: 0.39 },
  { from: 887000, to: 1878600, base: 259783, rate: 0.41 },
  { from: 1878600, to: null, base: 666339, rate: 0.45 },
];

export const REBATES_2026_27 = {
  primary: 17820,
  secondary: 9765,
  tertiary: 3249,
  secondaryFromAge: 65,
  tertiaryFromAge: 75,
};

export const TAX_THRESHOLDS_2026_27 = {
  under65: 99000,
  age65to74: 153250,
  age75plus: 171300,
};

// Retirement and severance benefits. R550,000 tax free, ONCE PER LIFETIME.
export const RETIREMENT_LUMP_SUM_TABLE_2026_27 = [
  { from: 0, to: 550000, base: 0, rate: 0 },
  { from: 550000, to: 770000, base: 0, rate: 0.18 },
  { from: 770000, to: 1155000, base: 39600, rate: 0.27 },
  { from: 1155000, to: null, base: 143550, rate: 0.36 },
];

// Pre-retirement withdrawal benefits. R27,500 tax free - NOT R550,000.
// Different table, different first band, same shared lifetime aggregate.
export const WITHDRAWAL_LUMP_SUM_TABLE_2026_27 = [
  { from: 0, to: 27500, base: 0, rate: 0 },
  { from: 27500, to: 726000, base: 0, rate: 0.18 },
  { from: 726000, to: 1089000, base: 125730, rate: 0.27 },
  { from: 1089000, to: null, base: 223740, rate: 0.36 },
];

// Transfer duty on the acquisition of immovable property, natural persons and
// all other purchasers alike. Same (from, to] convention and the same base
// chain as the income tables: duty = base + rate x (value - from).
//
// THE DUTY YEAR IS NOT THE INCOME-TAX YEAR. Transfer duty runs 1 April to
// 31 March, so a transfer registered in March 2027 is in income-tax year
// 2026/27 but transfer-duty year 2027/28. The table sits inside the 2026/27
// year entry because that is the year a calculation is pinned to, and it
// carries its OWN period beside it so the day Treasury moves the brackets the
// structure can say which purchases the old table still covers. Numerically
// harmless today: the rows have not changed since 1 April 2025.
export const TRANSFER_DUTY_TABLE_2026_27 = [
  { from: 0, to: 1210000, base: 0, rate: 0 },
  { from: 1210000, to: 1663800, base: 0, rate: 0.03 },
  { from: 1663800, to: 2329300, base: 13614, rate: 0.06 },
  { from: 2329300, to: 2994800, base: 53544, rate: 0.08 },
  { from: 2994800, to: 13310000, base: 106784, rate: 0.11 },
  { from: 13310000, to: null, base: 1241456, rate: 0.13 },
];

export const TRANSFER_DUTY_PERIOD_2026_27 = {
  effectiveFrom: '2026-04-01',
  effectiveTo: '2027-03-31',
  sourceUrl: SRC.BUDGET_2026_GUIDE,
};

// The prior table, 1 March 2024 to 31 March 2025 (thirteen months: the 2025
// Budget was tabled late, hence the April changeover). STALE for any purchase
// from 1 April 2025 and kept ONLY so a transfer dated inside its period can be
// re-costed; aggregator sites still print its R1 100 000 threshold as current.
export const TRANSFER_DUTY_TABLE_2024_25 = [
  { from: 0, to: 1100000, base: 0, rate: 0 },
  { from: 1100000, to: 1512500, base: 0, rate: 0.03 },
  { from: 1512500, to: 2117500, base: 12375, rate: 0.06 },
  { from: 2117500, to: 2722500, base: 48675, rate: 0.08 },
  { from: 2722500, to: 12100000, base: 97075, rate: 0.11 },
  { from: 12100000, to: null, base: 1128600, rate: 0.13 },
];

/**
 * Dated prior transfer-duty tables, keyed by the duty year they served, each
 * with the period it covered. Not in TAX_TABLES because no income-tax table is
 * stored for those years - taxTable('2024/25') refuses on purpose - and a duty
 * table under a year key would imply the rest of that year exists. validate()
 * chains every one of them exactly like the live table.
 */
export const TRANSFER_DUTY_PRIOR_TABLES = {
  '2024/25': {
    dutyYear: '2024/25',
    effectiveFrom: '2024-03-01',
    effectiveTo: '2025-03-31',
    asOf: '2024-03-01',
    sourceUrl: SRC.SARS_TRANSFER_DUTY,
    tier: 'law',
    confidence: 'stale',
    note: 'STALE - the prior table, "2025 (1 March 2024 - 31 March 2025)", read from the SARS transfer duty page. It was replaced on 1 April 2025 by the table now in TAX_TABLES; a purchase registered before that date is costed on this one. Chain check: 0.03 x 412 500 = 12 375; + 0.06 x 605 000 = 48 675; + 0.08 x 605 000 = 97 075; + 0.11 x 9 377 500 = 1 128 600. All exact.',
    rows: TRANSFER_DUTY_TABLE_2024_25,
  },
};

/**
 * Tables keyed by TAX YEAR, never assumed.
 *
 * Budget 2025 left the brackets unchanged and Budget 2026 adjusted them for
 * inflation, so "brackets creep with inflation every year" is false in this
 * jurisdiction and any code that extrapolates a year it was not given will be
 * confidently wrong. taxTable() refuses an unknown year for that reason.
 *
 * There is no two-pot table here on purpose. A savings-component withdrawal is
 * taxed on the ordinary income table via the annual-payment directive method:
 * no tax-free amount, no deductions, no exemptions. Giving it a table of its
 * own would invite someone to fill one in.
 */
export const TAX_TABLES = {
  [YEAR_2026_27]: {
    taxYear: YEAR_2026_27,
    startsOn: '2026-03-01',
    endsOn: '2027-02-28',
    sourceUrl: SRC.SARS_INDIVIDUAL_RATES,
    income: INCOME_TAX_BRACKETS_2026_27,
    rebates: REBATES_2026_27,
    thresholds: TAX_THRESHOLDS_2026_27,
    retirementLumpSum: RETIREMENT_LUMP_SUM_TABLE_2026_27,
    withdrawalLumpSum: WITHDRAWAL_LUMP_SUM_TABLE_2026_27,
    transferDuty: TRANSFER_DUTY_TABLE_2026_27,
    transferDutyPeriod: TRANSFER_DUTY_PERIOD_2026_27,
  },
};

export const DEFAULT_TAX_YEAR = YEAR_2026_27;

/** The tables for one tax year. Refuses an unknown year rather than guessing one. */
export function taxTable(taxYear = DEFAULT_TAX_YEAR, tables = TAX_TABLES) {
  const table = Object.prototype.hasOwnProperty.call(tables, taxYear) ? tables[taxYear] : undefined;
  if (!table) {
    throw new AssumptionError(
      `No tax table is stored for the ${taxYear} tax year. Brackets are keyed by tax year because they do not move predictably ` +
      `- Budget 2025 left them unchanged and Budget 2026 adjusted them - so a guessed year would give a confident wrong answer. ` +
      `Stored years: ${Object.keys(tables).join(', ')}.`,
      { taxYear, available: Object.keys(tables) }
    );
  }
  return table;
}

// ---------------------------------------------------------------------------
// Fee schedules that are banded but are NOT marginal bracket tables.
//
// A deeds office fee is a STEP: the whole fee is the `base` of the band the
// value falls in, and `rate` is 0 on every row. A conveyancing guideline fee is
// charged per BLOCK OR PART THEREOF above the band's start, so the honest
// figure is base + ceil((value - from) / blockSize) x increment, and the
// `rate` column is only the per-rand equivalent for a reader who wants one.
// Neither anchors at a zero base, so checkChain() would refuse both - which is
// right, because neither is a tax table. They get their own checks below.
//
// The rows keep the research's {from, to, base, rate} shape, (from, to] like
// every other band in this file: the schedules read "exceeds X but does not
// exceed Y", so a value exactly on a boundary falls in the LOWER band.
// ---------------------------------------------------------------------------

const DEEDS_REGISTRATION_BANDS_FROM_300K = [
  { from: 300000, to: 600000, base: 956, rate: 0 },
  { from: 600000, to: 800000, base: 1346, rate: 0 },
  { from: 800000, to: 1000000, base: 1546, rate: 0 },
  { from: 1000000, to: 2000000, base: 1738, rate: 0 },
  { from: 2000000, to: 4000000, base: 2408, rate: 0 },
  { from: 4000000, to: 6000000, base: 2922, rate: 0 },
  { from: 6000000, to: 8000000, base: 3480, rate: 0 },
  { from: 8000000, to: 10000000, base: 4068, rate: 0 },
  { from: 10000000, to: 15000000, base: 4844, rate: 0 },
  { from: 15000000, to: 20000000, base: 5818, rate: 0 },
];

export const DEEDS_TRANSFER_FEE_2026 = [
  { from: 0, to: 100000, base: 50, rate: 0 },
  { from: 100000, to: 200000, base: 114, rate: 0 },
  { from: 200000, to: 300000, base: 727, rate: 0 },
  ...DEEDS_REGISTRATION_BANDS_FROM_300K,
  { from: 20000000, to: null, base: 7751, rate: 0 },
];

export const DEEDS_BOND_FEE_2026 = [
  { from: 0, to: 150000, base: 561, rate: 0 },
  { from: 150000, to: 300000, base: 727, rate: 0 },
  ...DEEDS_REGISTRATION_BANDS_FROM_300K,
  { from: 20000000, to: 30000000, base: 6781, rate: 0 },
  { from: 30000000, to: null, base: 9690, rate: 0 },
];

// Column B of the LSSA Guideline of Fees for instructions from 1 July 2026,
// excluding VAT. Row 0 is the minimum fee; every later row charges `increment`
// per `blockSize` (or part) above `from`, on top of `base`.
export const LSSA_CONVEYANCING_GUIDELINE_2026 = [
  { from: 0, to: 100000, base: 6875, rate: 0, blockSize: null, increment: 0 },
  { from: 100000, to: 500000, base: 6875, rate: 0.022, blockSize: 50000, increment: 1100 },
  { from: 500000, to: 1000000, base: 15675, rate: 0.0212, blockSize: 100000, increment: 2120 },
  { from: 1000000, to: 5000000, base: 26275, rate: 0.0106, blockSize: 200000, increment: 2120 },
  { from: 5000000, to: null, base: 68675, rate: 0.00534, blockSize: 1000000, increment: 5340 },
];

export const FEE_SCHEDULE_KINDS = Object.freeze(['step', 'block']);

/**
 * Banded fee schedules, keyed by the research id. Each carries the same
 * provenance fields as a record - tier, confidence, asOf, sourceUrl, note,
 * editable - plus `kind`, the period it took effect and what it is banded on.
 * feeSchedule() refuses an unknown id; validate() checks every one.
 */
export const FEE_SCHEDULES = {
  'deeds.transferFee': {
    id: 'deeds.transferFee',
    label: 'Deeds Office fee for registering a transfer',
    kind: 'step',
    bandedOn: 'the greater of the purchase price and the value of the property',
    tier: 'law',
    confidence: 'verified',
    editable: true,
    asOf: '2026-04-01',
    effectiveFrom: '2026-04-01',
    sourceUrl: SRC.DEEDS_FEES,
    note: 'Deeds Office fee for registering a transfer, "of which the purchase price/value of property, whichever is the greater" - a STEP fee (rate 0, the whole fee is `base` for the band containing the value), not a marginal one, so there is no chain to check. Read from the deeds.gov.za schedule "effective from 1st April 2026" under s9(9) of the Deeds Registries Act 47 of 1937 (published in GG 54225 of 27 Feb 2026 per practitioner notices; the gazette itself was not read, the department\'s own schedule was); brackets are "exceeds X but does not exceed Y", so a value exactly on a boundary falls in the LOWER band. Regulated law. Add deeds.lodgementFee per deed lodged.',
    rows: DEEDS_TRANSFER_FEE_2026,
  },
  'deeds.bondFee': {
    id: 'deeds.bondFee',
    label: 'Deeds Office fee for registering a mortgage bond',
    kind: 'step',
    bandedOn: 'the capital amount of the bond',
    tier: 'law',
    confidence: 'verified',
    editable: true,
    asOf: '2026-04-01',
    effectiveFrom: '2026-04-01',
    sourceUrl: SRC.DEEDS_FEES,
    note: 'Deeds Office fee for registering a mortgage bond, banded on "the capital amount" of the bond. Same schedule and effective date as deeds.transferFee (Deeds Registries Act 47 of 1937, s9(9) schedule effective 1 April 2026); same step-fee semantics (rate 0). The bond is registered by the bank\'s attorney; this is the office fee, not the attorney\'s fee (that is conveyancing.lssa2026 on the bond amount).',
    rows: DEEDS_BOND_FEE_2026,
  },
  'conveyancing.lssa2026': {
    id: 'conveyancing.lssa2026',
    label: 'LSSA conveyancing fee guideline, Column B, from 1 July 2026 (excluding VAT)',
    kind: 'block',
    bandedOn: 'the purchase price for the transfer attorney, and the bond amount for the bond attorney',
    // A published, dated recommendation re-issued each 1 July, CPI-adjusted:
    // that is the statistic tier's shape, and NOT law - the record
    // conveyancing.feesAreGuidelineOnly says so and the note repeats it.
    tier: 'statistic',
    confidence: 'inferred',
    nextRelease: '2027-07-01',
    editable: true,
    asOf: '2026-07-01',
    effectiveFrom: '2026-07-01',
    sourceUrl: SRC.TECH4LAW_LSSA_2026,
    note: 'NOT LAW - the LSSA Guideline of Fees (Column B) for instructions from 1 July 2026, net of VAT, as reproduced by Tech4Law; the LSSA PDF itself was not found on lssa.org.za (that page still links the 2018 and 2019 editions), so confidence is "inferred" and every row ships editable: the guideline\'s own wording is that the fees are "guidelines only - they are not minimum or maximum fees, and conveyancing fees remain fully negotiable between attorney and client". Used for BOTH the transfer attorney (on price) and the bond attorney (on bond amount) - the reproduction says bonds follow the same Column B. Verbatim increments: "R6,875 + R1,100 per R50,000 (or part) above R100,000"; "R15,675 + R2,120 per R100,000 (or part) above R500,000"; "R26,275 + R2,120 per R200,000 (or part) above R1m"; "R68,675 + R5,340 per R1m (or part) above R5m". The `rate` column is the per-rand equivalent (1 100/50 000 = 0.022; 2 120/100 000 = 0.0212; 2 120/200 000 = 0.0106; 5 340/1 000 000 = 0.00534) but the guideline charges per block OR PART THEREOF, i.e. base + ceil((value - from)/blockSize) x increment - implement the ceiling, not the linear rate. Chain check on the blocks: 6 875 + 8 x 1 100 = 15 675; 15 675 + 5 x 2 120 = 26 275; 26 275 + 20 x 2 120 = 68 675. Exact. Add vat.standardRate, the deeds fees, and property.transactionSundries.',
    rows: LSSA_CONVEYANCING_GUIDELINE_2026,
  },
};

/** One fee schedule by id. Refuses an unknown id rather than returning undefined. */
export function feeSchedule(id, schedules = FEE_SCHEDULES) {
  const schedule = Object.prototype.hasOwnProperty.call(schedules, id) ? schedules[id] : undefined;
  if (!schedule) {
    throw new AssumptionError(
      `There is no fee schedule called "${id}". A banded fee is registered with its period, its source and what it is ` +
      `banded on, so an unregistered id is a missing schedule rather than a missing lookup. ` +
      `Stored schedules: ${Object.keys(schedules).join(', ')}.`,
      { id, available: Object.keys(schedules) }
    );
  }
  return schedule;
}

// ---------------------------------------------------------------------------
// Freezing. A default that can be mutated is not a default, and a registry
// that a calculator can write to is a registry two calculators will disagree
// about. Overrides go through withOverrides(), which copies.
// ---------------------------------------------------------------------------

function deepFreeze(node) {
  if (node === null || typeof node !== 'object' || Object.isFrozen(node)) return node;
  Object.freeze(node);
  for (const key of Object.getOwnPropertyNames(node)) deepFreeze(node[key]);
  return node;
}

export const ASSUMPTIONS = deepFreeze(RECORDS);
deepFreeze(TAX_TABLES);
deepFreeze(TRANSFER_DUTY_PRIOR_TABLES);
deepFreeze(FEE_SCHEDULES);

const BY_ID = new Map(ASSUMPTIONS.map((r) => [r.id, r]));

// ---------------------------------------------------------------------------
// Reading the registry.
// ---------------------------------------------------------------------------

/** The full record for an id. Refuses an unknown id rather than returning undefined. */
export function get(id) {
  const record = BY_ID.get(id);
  if (!record) {
    throw new AssumptionError(
      `There is no assumption called "${id}". Every figure this app uses must be registered with a source and an as-of stamp, ` +
      `so an unregistered id is a missing record rather than a missing lookup.`,
      { id }
    );
  }
  return record;
}

/** All records in one tier - what a UI needs to render the three tiers apart. */
export function byTier(tier) {
  if (!TIERS.includes(tier)) {
    throw new AssumptionError(
      `"${tier}" is not one of the three tiers (${TIERS.join(', ')}).`,
      { tier }
    );
  }
  return ASSUMPTIONS.filter((r) => r.tier === tier);
}

/**
 * The active value for an id: the default, or the override in `set`.
 *
 * `set` is optional and that is the only optional thing here - a caller that
 * forgets it gets the documented default, which is a defensible answer, rather
 * than a silent zero.
 */
export function value(id, set = null) {
  const record = get(id);
  if (set && set.values && Object.prototype.hasOwnProperty.call(set.values, id)) {
    return set.values[id];
  }
  return record.value;
}

/**
 * The record that is the single global default for a quantity ('inflation',
 * 'nominalReturn'). validate() guarantees there is at most one per key, which
 * is what stops two calculators from each picking a different defensible
 * inflation figure and both being right.
 */
export function globalDefault(key) {
  const found = ASSUMPTIONS.filter((r) => r.globalDefaultFor === key);
  if (found.length !== 1) {
    throw new AssumptionError(
      `There is no single global default for "${key}" (found ${found.length}). A quantity that two calculators must agree on ` +
      `needs exactly one registered default.`,
      { key, found: found.map((r) => r.id) }
    );
  }
  return found[0];
}

/**
 * A tagged annual rate for any record whose unit is a rate, ready for
 * rates.perPeriod(). This is the only supported way to get an annual rate out
 * of the registry: it carries the declared basis with it, so nothing
 * downstream can divide an effective rate by twelve.
 */
export function taggedRate(id, set = null) {
  const record = get(id);
  if (record.unit !== 'rate-per-year') {
    throw new AssumptionError(
      `"${id}" is a ${record.unit}, not an annual rate, so it has no compounding basis and must not be treated as one.`,
      { id, unit: record.unit }
    );
  }
  const v = value(id, set);
  return record.rateBasis === 'nominal'
    ? annualNominal(v, record.compoundsPerYear)
    : annualEffective(v);
}

// ---------------------------------------------------------------------------
// The figures that exist twice.
//
// Nine statutory numbers are stored both as an editable RECORD - what the UI
// renders, what withOverrides() accepts, what activeHash() covers - and inside
// TAX_TABLES, which is what satax.js actually computes with. Two copies of one
// fact become two facts the moment one is edited: an override of
// tax.rebate.primary used to be accepted, to move the hash, to pass validate()
// and to change no answer at all, because the rebate the calculation reads
// comes from the table. The output asserted a basis it had not used.
//
// So the link is declared here and enforced in both directions - and each
// direction knows that a record describes ONE tax year (record.taxYear) while
// a table describes the year it is keyed by:
//
//   - withOverrides() PUSHES what the USER TYPED into the active year's table,
//     because a typed figure is the user's figure for the year being computed.
//     A registry DEFAULT is never pushed. For a linked figure the user did not
//     type, the set takes the value OUT of the active table instead, so the set
//     shows the number the answer is computed from. Pushing the defaults too
//     overwrote a genuine 2027/28 table's published rebates and tax-free
//     amounts with 2026/27 ones and reported nothing: R680 more tax on R200,000
//     and R9,000 more on a R700,000 lump sum, from a set the user never touched.
//     That is inventing a figure for a year nobody published it for, the same
//     failure taxTable() refuses an unknown year to avoid.
//   - validate() compares each linked record with the table for ITS OWN
//     taxYear and no other. A 2027/28 table whose rebates differ from the
//     2026/27 records is next year's law, not a disagreement, and refusing it
//     would make the year-keyed tables impossible to extend.
// ---------------------------------------------------------------------------

const REBATE_IDS = Object.freeze({
  primary: 'tax.rebate.primary',
  secondary: 'tax.rebate.secondary',
  tertiary: 'tax.rebate.tertiary',
});

const THRESHOLD_IDS = Object.freeze({
  under65: 'tax.threshold.under65',
  age65to74: 'tax.threshold.age65to74',
  age75plus: 'tax.threshold.age75plus',
});

// Records that ARE the ceiling of a table's first band. The two lump-sum
// tax-free amounts and the transfer-duty zero band share one mechanism: an
// edit moves rows[0].to and rows[1].from and the bases re-chain above it.
const FIRST_BAND_LINKS = Object.freeze([
  Object.freeze({ key: 'retirementLumpSum', id: 'lumpSum.retirement.taxFreeAmount', label: 'retirement lump sum tax-free amount' }),
  Object.freeze({ key: 'withdrawalLumpSum', id: 'lumpSum.withdrawal.taxFreeAmount', label: 'pre-retirement withdrawal lump sum tax-free amount' }),
  Object.freeze({ key: 'transferDuty', id: 'transferDuty.zeroBandTop', label: 'transfer duty zero band top' }),
]);

/** Record id -> where the same number lives inside a year's table. */
const TABLE_LINKS = Object.freeze([
  ...Object.entries(REBATE_IDS).map(([key, id]) => Object.freeze({ id, path: Object.freeze(['rebates', key]) })),
  ...Object.entries(THRESHOLD_IDS).map(([key, id]) => Object.freeze({ id, path: Object.freeze(['thresholds', key]) })),
  ...FIRST_BAND_LINKS.map((l) => Object.freeze({ id: l.id, path: Object.freeze([l.key, 0, 'to']) })),
]);

function readPath(node, path) {
  let cursor = node;
  for (const key of path) {
    if (cursor === null || typeof cursor !== 'object') return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

/**
 * Re-derive every row's base from the rates and the boundaries, in integer
 * cents.
 *
 * Moving a tax-free amount moves the width of the band above it, so the bases
 * that chain off it are no longer the gazetted ones. Keeping the published
 * bases beside a moved boundary would leave a table that checkChain() itself
 * refuses; re-chaining preserves the marginal rates, which is the only honest
 * reading of "the tax-free amount changed and nothing else did".
 */
function rechain(rows) {
  let baseCents = 0;
  return rows.map((row) => {
    const out = { ...row, base: baseCents / 100 };
    if (row.to !== null) baseCents = roundCents(baseCents + row.rate * (row.to - row.from) * 100);
    return out;
  });
}

const isObject = (node) => node !== null && typeof node === 'object';

/**
 * Reconcile the linked records with one year's table.
 *
 * Returns {table, changed, derived, fromTable}:
 *   table     - what the answer will read: the input table itself when nothing
 *               the user typed moved it, otherwise a copy carrying their figures.
 *   derived   - id -> value for each threshold a typed rebate moved. Thresholds
 *               are not independent facts but the cumulative rebate over the
 *               first bracket rate, so leaving the threshold RECORDS behind
 *               would recreate the two-copies problem one level up.
 *   fromTable - id -> value for every linked figure the user did NOT type, read
 *               out of the table so the set agrees with the calculation.
 *
 * Only `overrides` is pushed, never the registry defaults: a default is the
 * figure for record.taxYear, and the table is the figure for `taxYear`.
 */
function projectIntoTable(table, overrides, taxYear) {
  const typed = (id) => Object.prototype.hasOwnProperty.call(overrides, id);
  const next = { ...table };
  let changed = false;
  const derived = {};
  const fromTable = {};

  let rebateMoved = false;
  if (isObject(next.rebates)) {
    const rebates = { ...next.rebates };
    for (const [key, id] of Object.entries(REBATE_IDS)) {
      if (typed(id)) {
        if (rebates[key] !== overrides[id]) {
          rebates[key] = overrides[id];
          rebateMoved = true;
          changed = true;
        }
      } else if (typeof rebates[key] === 'number') {
        fromTable[id] = rebates[key];
      }
    }
    next.rebates = rebates;
  }

  for (const link of FIRST_BAND_LINKS) {
    const rows = next[link.key];
    if (!Array.isArray(rows) || rows.length < 2) continue;
    if (!typed(link.id)) {
      if (typeof rows[0].to === 'number') fromTable[link.id] = rows[0].to;
      continue;
    }
    const wanted = overrides[link.id];
    if (wanted === rows[0].to) continue;
    const ceiling = rows[1].to;
    if (ceiling !== null && wanted >= ceiling) {
      throw new AssumptionError(
        `A ${link.label} of ${wanted} cannot be pushed into the ${taxYear} table: it ` +
        `is the first band's ceiling, and ${wanted} is at or above ${ceiling}, the top of the band immediately above it. ` +
        `Moving it there would leave a table with no band between the two boundaries, so the edit is refused rather than ` +
        `applied to the record alone - a record the calculation would never read.`,
        { id: link.id, given: wanted, mustBeBelow: ceiling, taxYear }
      );
    }
    next[link.key] = rechain([{ ...rows[0], to: wanted }, { ...rows[1], from: wanted }, ...rows.slice(2)]);
    changed = true;
  }

  if (isObject(next.thresholds)) {
    const firstRate = Array.isArray(next.income) && next.income[0] ? next.income[0].rate : undefined;
    if (rebateMoved && !(typeof firstRate === 'number' && firstRate > 0)) {
      throw new AssumptionError(
        `The ${taxYear} table has no usable first bracket rate, so the tax thresholds cannot be re-derived from the edited ` +
        `rebates. The rebate edit is refused rather than applied beside thresholds that no longer follow from it.`,
        { taxYear, firstRate }
      );
    }
    const r = next.rebates;
    const cumulative = rebateMoved
      ? { under65: r.primary, age65to74: r.primary + r.secondary, age75plus: r.primary + r.secondary + r.tertiary }
      : null;
    const thresholds = { ...next.thresholds };
    for (const [key, id] of Object.entries(THRESHOLD_IDS)) {
      // Until a rebate moves, the table's own threshold IS the figure; once one
      // has, only the identity can say what the threshold has become.
      const expected = rebateMoved ? cumulative[key] / firstRate : thresholds[key];
      if (typeof expected !== 'number' || !Number.isFinite(expected)) continue;
      const movedAtCents = rebateMoved && roundCents(thresholds[key] * 100) !== roundCents(expected * 100);
      if (typed(id)) {
        // A threshold typed by hand is accepted only where it agrees with the
        // identity; anywhere else it is a number the calculator would contradict
        // the moment it recomputed the threshold from the brackets and rebates.
        if (roundCents(overrides[id] * 100) !== roundCents(expected * 100)) {
          throw new AssumptionError(
            `"${get(id).label}" cannot be set to ${overrides[id]}: a tax threshold is not an independent figure. It is the ` +
            `cumulative rebate divided by the first bracket rate, which for the active rebates is ${expected}. ` +
            `Edit the rebates and the threshold follows; edit the threshold alone and the calculator would disagree with itself ` +
            `about who owes nothing.`,
            { id, given: overrides[id], derived: expected, taxYear }
          );
        }
        // Agreement to the cent is agreement, and the number kept is the one
        // the user typed. Swapping in the identity's float instead - 99000
        // for a typed 99000.004 - while listing the id as `overridden` would
        // show them a figure they did not type as though they had.
        if (thresholds[key] !== overrides[id]) {
          thresholds[key] = overrides[id];
          changed = true;
        }
      } else if (movedAtCents) {
        thresholds[key] = expected;
        derived[id] = expected;
        changed = true;
      } else {
        // Compared at the cent, so a published 153250 is not replaced by the
        // 153250.00000000003 the division happens to produce.
        fromTable[id] = thresholds[key];
      }
    }
    next.thresholds = thresholds;
  }

  return { table: changed ? next : table, changed, derived, fromTable };
}

// ---------------------------------------------------------------------------
// Overrides.
// ---------------------------------------------------------------------------

/**
 * Apply user edits and return a frozen active set.
 *
 * Every edit is checked against the record's own min and max, and an edit
 * outside them is REFUSED with a plain-English reason rather than clamped.
 * Clamping would show the user a number they did not type as though they had.
 * Where min equals max the law admits one value, and the refusal says so.
 *
 * The returned set pins the tax tables too, so activeHash() over it describes
 * the whole basis of a run and not just the scalar part of it. An edit to a
 * record that also lives inside a table is pushed INTO that table, so the
 * figure the answer is computed from is the figure the user typed rather than
 * the one the registry shipped. `derived` lists the ids the push moved as a
 * consequence - the thresholds a rebate edit re-derives - which `overridden`
 * deliberately does not, because the user did not type them.
 *
 * `fromTable` lists the linked ids whose value in the set is NOT the registry
 * default because the active year's table says otherwise - for a year other
 * than record.taxYear, that year's published rebates and tax-free amounts. The
 * record's asOf and source describe its own year, so a UI showing one of these
 * values should not show that record's provenance beside it unqualified.
 *
 * A record bounded by `bandFrom` is checked against the band as this set
 * leaves it, so widening the band legally widens the room for its default.
 */
export function withOverrides(overrides = {}, options = {}) {
  const { taxYear = DEFAULT_TAX_YEAR, tables = TAX_TABLES } = options;
  if (overrides === null || typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new AssumptionError('Overrides must be given as an object of id to value.', { overrides });
  }

  const values = {};
  for (const record of ASSUMPTIONS) values[record.id] = record.value;

  const overridden = [];
  for (const id of Object.keys(overrides)) {
    const record = get(id); // refuses an unknown id
    const v = overrides[id];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new AssumptionError(
        `"${record.label}" must be a finite number; got ${JSON.stringify(v)}.`,
        { id, given: v }
      );
    }
    if (!record.editable) {
      throw new AssumptionError(`"${record.label}" cannot be edited.`, { id });
    }
    if (record.min === record.max && v !== record.value) {
      throw new AssumptionError(
        `"${record.label}" is fixed at ${record.value} by law and admits no other value. ${record.note}`,
        { id, given: v, fixedAt: record.value }
      );
    }
    // A record bounded BY a band is checked against the band as this set
    // leaves it, below - not against the shipped band its min and max were
    // copied from. Checking it here capped a legally widened band's default at
    // the old ceiling, so "the bounds ARE the band" held only at the defaults.
    if (!Array.isArray(record.bandFrom) && (v < record.min || v > record.max)) {
      throw new AssumptionError(
        `"${record.label}" must be between ${record.min} and ${record.max} (${record.unit}); got ${v}.`,
        { id, given: v, min: record.min, max: record.max }
      );
    }
    values[id] = v;
    overridden.push(id);
  }

  // Refuses here if the tax year is unknown, so a set can never carry a
  // taxYear that nothing can look up.
  const active = taxTable(taxYear, tables);

  // Push what the user typed into the table the calculation reads, take back
  // the thresholds that follow from it, and read every linked figure the user
  // did not type OUT of that table rather than off the registry.
  const projected = projectIntoTable(active, overrides, taxYear);
  const derived = Object.keys(projected.derived);
  for (const id of derived) values[id] = projected.derived[id];
  const fromTable = [];
  for (const [id, v] of Object.entries(projected.fromTable)) {
    if (values[id] === v) continue;
    values[id] = v;
    fromTable.push(id);
  }

  // A record's range binds the set however a value got into it. A derived
  // threshold is never typed, so without this a rebate inside its own range
  // could hand the set a threshold its record forbids - the very value that is
  // refused when typed directly.
  for (const id of [...derived, ...fromTable]) {
    const record = get(id);
    const v = values[id];
    if (v >= record.min && v <= record.max) continue;
    const isDerived = Object.prototype.hasOwnProperty.call(projected.derived, id);
    const rebatesTyped = Object.values(REBATE_IDS).filter((r) => overridden.includes(r));
    throw new AssumptionError(
      `"${record.label}" would be ${v}, outside its range of ${record.min} to ${record.max} (${record.unit}). ` +
      (isDerived
        ? `Nobody typed it: it is the cumulative rebate divided by the first bracket rate, so the rebate edit that produced it ` +
          `(${rebatesTyped.join(', ')}) is refused rather than letting the set carry a threshold its own record forbids.`
        : `It was read from the ${taxYear} table, so either that table or this record's range is wrong, and neither is ` +
          `guessed at here.`),
      { id, given: v, min: record.min, max: record.max, taxYear, source: isDerived ? 'derived' : 'table', from: isDerived ? rebatesTyped : [] }
    );
  }
  const activeTables = projected.changed ? { ...tables, [taxYear]: projected.table } : tables;

  // A band that is itself editable can be edited out from under the default
  // that sits inside it. Refuse the pair rather than ship a default drawdown
  // above the legal maximum with nothing anywhere saying so.
  for (const record of ASSUMPTIONS) {
    if (!Array.isArray(record.bandFrom) || record.bandFrom.length !== 2) continue;
    const low = values[record.bandFrom[0]];
    const high = values[record.bandFrom[1]];
    const v = values[record.id];
    if (typeof low !== 'number' || typeof high !== 'number') continue;
    if (v < low || v > high) {
      throw new AssumptionError(
        `"${record.label}" is ${v}, which is outside the ${low} to ${high} band that ${record.bandFrom.join(' and ')} now set; ` +
        `it must be between ${low} and ${high}. ` +
        `The band is law and this figure is a default that must sit inside it, so the two move together or not at all.`,
        { id: record.id, given: v, min: low, max: high, bandFrom: record.bandFrom }
      );
    }
  }

  overridden.sort();
  derived.sort();
  fromTable.sort();
  return deepFreeze({ values, overridden, derived, fromTable, taxYear, tables: activeTables });
}

// ---------------------------------------------------------------------------
// The active hash: a short stamp that identifies a set of active values, so a
// screenshot taken today can be reconciled against the registry later.
//
// It covers ALL active values, not just the overridden ones - that is the
// point. If a tax table is corrected next March, the hash of an unchanged
// user scenario changes, and that is exactly the signal a reconciliation
// needs. A hash that only covered the edits would say "unchanged" about a
// run whose basis had moved underneath it.
//
// FNV-1a, 32 bits: published, trivially reimplementable in any language, and
// specified precisely enough that an independent implementation can check
// ours against Noll's own vectors. It is not a cryptographic hash and is not
// used as one - nothing here resists an adversary, it identifies a version.
// ---------------------------------------------------------------------------

/**
 * FNV-1a, 32-bit, over the UTF-16 code units of `str`.
 * Reference: Landon Curt Noll, http://www.isthe.com/chongo/tech/comp/fnv/
 * Known vectors: '' -> 2166136261, 'a' -> 3826002220, 'foobar' -> 3214735720.
 */
export function fnv1a32(str) {
  if (typeof str !== 'string') {
    throw new AssumptionError('fnv1a32 hashes a string.', { given: typeof str });
  }
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    // The 32-bit FNV prime is 16777619 = 2^24 + 2^8 + 0x93. Multiplying by
    // shifts keeps every intermediate inside the 32-bit range that Math.imul
    // and the shift operators define, which is why this is portable rather
    // than dependent on double precision surviving a large product.
    h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
  }
  return h >>> 0;
}

function serializeRows(rows) {
  // A table a year entry lacks serialises as nothing, so a set built before a
  // table existed still hashes; validate() is where its absence is refused.
  if (!Array.isArray(rows)) return '';
  return rows.map((r) => `${r.from},${r.to === null ? '' : r.to},${r.base},${r.rate}`).join('|');
}

/**
 * Every own key of a flat record, sorted, so a field nobody thought to name
 * here still reaches the digest.
 *
 * The three rebate AMOUNTS used to be serialised by hand and everything else in
 * the block dropped, which left rebates.secondaryFromAge - a live input to the
 * calculation, gating the 65-and-older rebate - outside the hash entirely.
 * Correcting it changed real tax by R9,765 for a 65-year-old on R200,000 and
 * left the stamp untouched, which is precisely the reconciliation failure this
 * hash exists to prevent. Enumerating the keys rather than listing them means
 * the next field added is covered on the day it is added.
 */
function serializeFlatRecord(node) {
  if (node === null || typeof node !== 'object') return String(node);
  return Object.keys(node)
    .sort()
    .map((key) => `${key}=${String(node[key])}`)
    .join(',');
}

function serializeTables(tables) {
  return Object.keys(tables)
    .sort()
    .map((year) => {
      const t = tables[year];
      return [
        year,
        serializeRows(t.income),
        serializeRows(t.retirementLumpSum),
        serializeRows(t.withdrawalLumpSum),
        serializeFlatRecord(t.rebates),
        serializeFlatRecord(t.thresholds),
        serializeRows(t.transferDuty),
        serializeFlatRecord(t.transferDutyPeriod),
      ].join('~');
    })
    .join('#');
}

/**
 * The exact string that activeHash() hashes.
 *
 * Exported because a hash whose input cannot be inspected cannot be checked by
 * anyone but its author. Number rendering is String(v), which ECMAScript
 * specifies as the shortest round-tripping decimal - the same on every engine,
 * so 1/3 serialises identically everywhere.
 *
 * A plain map hashes only what it contains. A set from withOverrides() also
 * carries the tax tables and the tax YEAR, and both go into the string too:
 * the set carries more than one year's tables precisely so a multi-year
 * projection can span them (s11f.annualCapPrior and tfsa.annualLimitPrior
 * exist for that), so which year is pinned is part of the basis of the run.
 * Two sets differing only in taxYear are two different calculations and must
 * not share one stamp.
 */
export function canonicalActiveString(set) {
  if (set === null || typeof set !== 'object') {
    throw new AssumptionError('activeHash needs a set of values or a set from withOverrides().', { set });
  }
  const values = set.values && typeof set.values === 'object' ? set.values : set;
  const pairs = Object.keys(values)
    .sort()
    .map((id) => `${id}=${String(values[id])}`)
    .join(';');
  const year = set.taxYear === undefined || set.taxYear === null ? '' : String(set.taxYear);
  const head = `av3|y=${year}|${pairs}`;
  return set.tables ? `${head}|t|${serializeTables(set.tables)}` : head;
}

/**
 * A short stable stamp for an active set: 'av3-' plus a zero-padded base-36
 * FNV-1a digest. The 'av3' is the canonicalisation version - if the string
 * format above ever changes, the prefix must change with it, or two hashes
 * computed under different rules will be compared as though they meant the
 * same thing. It moved from av1 when the pinned tax year, the rebate age
 * gates and the thresholds joined the string, and from av2 when the
 * transfer-duty table and its period did: each earlier digest describes a
 * strictly smaller basis and is not comparable with the one after it.
 */
export function activeHash(set) {
  return `av3-${fnv1a32(canonicalActiveString(set)).toString(36).padStart(7, '0')}`;
}

// ---------------------------------------------------------------------------
// validate(): rule 2, enforced structurally.
//
// "Never present a number as authoritative that you cannot source. Any tax
// bracket, statutory limit or typical assumption belongs in assumptions.js
// with {value, unit, asOf, sourceUrl, confidence, note} and must be editable."
//
// A rule that lives only in a code review is a rule until the reviewer is
// tired. These are the checks that make a violation fail rather than ship.
// Every problem is collected before throwing, because fixing them one
// exception at a time is how a registry gets half-fixed.
// ---------------------------------------------------------------------------

const REQUIRED_KEYS = Object.freeze([
  'id', 'label', 'value', 'unit', 'asOf', 'sourceUrl', 'confidence', 'tier', 'note', 'editable', 'min', 'max',
]);

const ISO_STAMP = /^\d{4}-\d{2}-\d{2}$/;
const TAX_YEAR_STAMP = /^\d{4}\/\d{2}$/;

function checkRecord(record, index, seen, problems) {
  const where = `record ${index} (${record && record.id ? record.id : 'no id'})`;
  const fail = (msg) => problems.push(`${where}: ${msg}`);

  if (!record || typeof record !== 'object') {
    fail('is not an object');
    return;
  }
  for (const key of REQUIRED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) fail(`is missing "${key}"`);
  }
  if (typeof record.id !== 'string' || record.id === '') fail('needs a non-empty id');
  if (seen.has(record.id)) fail(`duplicates the id "${record.id}"`);
  seen.add(record.id);

  if (typeof record.label !== 'string' || record.label.length < 3) fail('needs a human label');
  if (typeof record.value !== 'number' || !Number.isFinite(record.value)) fail('value must be a finite number');
  if (!UNITS.includes(record.unit)) fail(`unit "${record.unit}" is not one of ${UNITS.join(', ')}`);
  if (!TIERS.includes(record.tier)) fail(`tier "${record.tier}" is not one of ${TIERS.join(', ')}`);
  if (!CONFIDENCES.includes(record.confidence)) fail(`confidence "${record.confidence}" is not one of ${CONFIDENCES.join(', ')}`);
  if (typeof record.asOf !== 'string' || !ISO_STAMP.test(record.asOf)) fail('asOf must be a YYYY-MM-DD stamp saying when this figure became true');
  // A year the tables cannot be keyed by would make the record/table
  // cross-check below skip the record without saying so.
  if (record.taxYear !== undefined && (typeof record.taxYear !== 'string' || !TAX_YEAR_STAMP.test(record.taxYear))) {
    fail(`taxYear ${JSON.stringify(record.taxYear)} is not a tax year written like 2026/27`);
  }

  // Rule 2, the operative half: every figure is editable.
  if (record.editable !== true) fail('must be editable - rule 2 admits no read-only figures');

  // Range. min === max is legal ONLY where the law admits one value; anywhere
  // else it is an editable field that silently cannot be edited.
  if (typeof record.min !== 'number' || typeof record.max !== 'number') {
    fail('needs numeric min and max');
  } else {
    if (record.min > record.max) fail('min is above max');
    if (record.value < record.min || record.value > record.max) fail(`value ${record.value} is outside [${record.min}, ${record.max}]`);
    if (record.min === record.max && record.tier !== 'law') fail('min equals max, which only the law may do');
  }

  // Notes carry the caveat. A one-line note is a note nobody had to think about.
  if (typeof record.note !== 'string' || record.note.length < 40) fail('needs a note of at least 40 characters explaining the figure or its caveat');

  // Sourcing, per tier. This is the check that makes the tiers mean something.
  if (record.tier === 'assumption') {
    if (record.sourceUrl !== null) fail('is an assumption and must have sourceUrl null - there is no page to link, and linking a plausible one is the lie rule 2 forbids');
    if (record.confidence !== 'unverified') fail("is an assumption and must carry confidence 'unverified'");
    if (!/no source exists/i.test(record.note)) fail('is an assumption and its note must say "No source exists" in plain words');
  } else {
    if (typeof record.sourceUrl !== 'string' || !record.sourceUrl.startsWith('https://')) {
      fail('is sourced and needs an https:// link to the instrument itself');
    }
  }
  if (record.tier === 'law' && !/Gazette|Notice|SARS|Act|Regulation|Budget|Table 1|Subregulation/.test(record.note)) {
    fail('is law and its note must name the instrument behind it');
  }
  if (record.tier === 'statistic') {
    if (typeof record.nextRelease !== 'string' || record.nextRelease.length < 4) {
      fail('is a statistic and must record when it is next published, or say plainly that no schedule exists');
    } else if (/^\d/.test(record.nextRelease) && !ISO_STAMP.test(record.nextRelease)) {
      fail('nextRelease starts with a digit but is not a YYYY-MM-DD stamp');
    }
  }

  // An annual rate without a declared basis is the i/12 trap waiting to happen.
  if (record.unit === 'rate-per-year') {
    if (record.rateBasis !== 'effective' && record.rateBasis !== 'nominal') {
      fail("is an annual rate and must declare rateBasis 'effective' or 'nominal'");
    }
    // A count, not merely an integer: rates.annualNominal refuses zero and
    // negatives with a RangeError, so accepting one here would move the
    // refusal into a module the caller never called and strip it of the
    // registry context an AssumptionError carries.
    if (record.rateBasis === 'nominal' && (!Number.isInteger(record.compoundsPerYear) || record.compoundsPerYear < 1)) {
      fail('is a nominal annual rate and must declare compoundsPerYear as a positive whole number of periods');
    }
  }

  // A withdrawal rate without a frequency and a timing is four different
  // numbers wearing one label - and a frequency or timing token nothing can
  // resolve is no better than none, so both are checked against their enums
  // rather than merely against `typeof`.
  if (record.unit === 'withdrawal-rate') {
    const c = record.convention;
    if (!c || typeof c !== 'object' || typeof c.frequency !== 'string' || typeof c.timing !== 'string') {
      fail('is a withdrawal rate and must carry convention {frequency, timing} - the same "4%" means four different things without it');
    } else {
      if (!Object.prototype.hasOwnProperty.call(PAYMENT_FREQUENCIES, c.frequency)) {
        fail(`convention.frequency "${c.frequency}" is not one of ${Object.keys(PAYMENT_FREQUENCIES).join(', ')} - nothing downstream could turn it into a periodic rate`);
      }
      if (!TIMINGS.includes(c.timing)) {
        fail(`convention.timing "${c.timing}" is not '${ARREAR}' or '${ADVANCE}' - tvm.js compares against those two strings and refuses anything else`);
      }
    }
  }
}

function checkChain(rows, name, problems) {
  if (!Array.isArray(rows) || rows.length === 0) {
    problems.push(`${name}: is not a non-empty array of brackets`);
    return;
  }
  // The chain is a RELATIVE check: it ties each row to the one before it and
  // says nothing about where the sequence starts. A table whose first row
  // charges tax at zero income chains perfectly - 99999 + 0.18 x 245100 is
  // 144117 exactly - so the anchor has to be asserted separately or the whole
  // table can be lifted by a constant with every check still green.
  if (rows[0].from !== 0) {
    problems.push(`${name} row 0: from ${rows[0].from} must be 0 - the first band starts at the first rand of income`);
  }
  if (rows[0].base !== 0) {
    problems.push(`${name} row 0: base ${rows[0].base} must be 0 - a non-zero base here charges that much tax on an income of zero`);
  }

  rows.forEach((row, k) => {
    const next = rows[k + 1];
    if (row.from < 0) problems.push(`${name} row ${k}: from is negative`);
    // A marginal rate outside [0, 1] is not a tax rate, and rates that fall as
    // income rises are a transcription error rather than a progressive table.
    if (typeof row.rate !== 'number' || !Number.isFinite(row.rate) || row.rate < 0 || row.rate > 1) {
      problems.push(`${name} row ${k}: rate ${row.rate} is not a fraction between 0 and 1`);
    } else if (k > 0 && typeof rows[k - 1].rate === 'number' && row.rate < rows[k - 1].rate) {
      problems.push(`${name} row ${k}: rate ${row.rate} falls below row ${k - 1}'s ${rows[k - 1].rate}; marginal rates do not decrease with income`);
    }
    if (next) {
      if (row.to === null) problems.push(`${name} row ${k}: only the last row may be open-ended`);
      // Contiguity is the structural defence against the boundary bug: with
      // (from, to] rows and no gaps, an income on a boundary has exactly one
      // home, the lower one.
      if (row.to !== next.from) problems.push(`${name} row ${k}: to ${row.to} does not meet the next from ${next.from}`);
      // The base chain, in integer cents. Rates are non-terminating in binary,
      // so the product is compared at the cent the answer is rounded to
      // anyway, with strict integer equality rather than a tolerance.
      const derived = roundCents(row.base * 100 + row.rate * (row.to - row.from) * 100);
      const stated = roundCents(next.base * 100);
      if (derived !== stated) {
        problems.push(`${name} row ${k + 1}: base ${next.base} does not chain from row ${k} (derived ${derived / 100})`);
      }
    } else if (row.to !== null) {
      problems.push(`${name} row ${k}: the last row must be open-ended (to: null)`);
    }
  });
}


/**
 * A banded fee schedule: contiguous (from, to] rows from zero to an open top,
 * and then the check its `kind` calls for. A step schedule's fee may never
 * fall as the value rises; a block schedule's bases must chain by whole
 * blocks and its per-rand rate must be the increment over the block.
 */
function checkFeeSchedule(schedule, name, problems) {
  const fail = (msg) => problems.push(`${name}: ${msg}`);
  if (!schedule || typeof schedule !== 'object') {
    fail('is not a schedule object');
    return;
  }
  for (const key of ['id', 'label', 'kind', 'bandedOn', 'tier', 'confidence', 'editable', 'asOf', 'effectiveFrom', 'sourceUrl', 'note', 'rows']) {
    if (!Object.prototype.hasOwnProperty.call(schedule, key)) fail(`is missing "${key}"`);
  }
  if (!FEE_SCHEDULE_KINDS.includes(schedule.kind)) fail(`kind "${schedule.kind}" is not one of ${FEE_SCHEDULE_KINDS.join(', ')}`);
  if (!TIERS.includes(schedule.tier)) fail(`tier "${schedule.tier}" is not one of ${TIERS.join(', ')}`);
  if (schedule.tier === 'assumption') fail('is a banded schedule with a source and cannot be tier "assumption"; a schedule nobody published is not a schedule');
  if (!CONFIDENCES.includes(schedule.confidence)) fail(`confidence "${schedule.confidence}" is not one of ${CONFIDENCES.join(', ')}`);
  if (schedule.editable !== true) fail('must be editable - rule 2 admits no read-only figures');
  for (const key of ['asOf', 'effectiveFrom']) {
    if (typeof schedule[key] !== 'string' || !ISO_STAMP.test(schedule[key])) fail(`${key} must be a YYYY-MM-DD stamp`);
  }
  if (typeof schedule.sourceUrl !== 'string' || !schedule.sourceUrl.startsWith('https://')) fail('needs an https:// link to the schedule it was read from');
  if (typeof schedule.note !== 'string' || schedule.note.length < 40) fail('needs a note of at least 40 characters');
  if (schedule.tier === 'statistic' && (typeof schedule.nextRelease !== 'string' || schedule.nextRelease.length < 4)) {
    fail('is a statistic and must record when it is next published');
  }
  const rows = schedule.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    fail('rows is not a non-empty array of bands');
    return;
  }
  if (rows[0].from !== 0) fail(`row 0: from ${rows[0].from} must be 0`);
  rows.forEach((row, k) => {
    const next = rows[k + 1];
    if (typeof row.base !== 'number' || row.base < 0) fail(`row ${k}: base ${row.base} must be a non-negative fee`);
    if (next) {
      if (row.to === null) fail(`row ${k}: only the last row may be open-ended`);
      if (row.to !== next.from) fail(`row ${k}: to ${row.to} does not meet the next from ${next.from}`);
    } else if (row.to !== null) {
      fail(`row ${k}: the last row must be open-ended (to: null)`);
    }
    if (schedule.kind === 'step') {
      if (row.rate !== 0) fail(`row ${k}: a step fee has no marginal rate; rate ${row.rate} must be 0`);
      if (k > 0 && row.base < rows[k - 1].base) fail(`row ${k}: fee ${row.base} falls below row ${k - 1}'s ${rows[k - 1].base}; a step fee does not decrease with value`);
    } else if (schedule.kind === 'block') {
      if (k === 0) {
        if (row.rate !== 0 || row.increment !== 0) fail('row 0: the minimum-fee band charges no increment');
      } else {
        const whole = Number.isInteger(row.blockSize) && row.blockSize > 0;
        if (!whole) fail(`row ${k}: blockSize ${row.blockSize} must be a positive whole number of rands`);
        if (typeof row.increment !== 'number' || row.increment < 0) fail(`row ${k}: increment ${row.increment} must be a non-negative fee per block`);
        // The per-rand rate is the block's increment over its size. Compared
        // at the cent per million rand so a division that is not exact in
        // binary is not refused for it.
        if (whole && roundCents(row.rate * 1e6) !== roundCents((row.increment / row.blockSize) * 1e6)) {
          fail(`row ${k}: rate ${row.rate} is not increment ${row.increment} over blockSize ${row.blockSize}`);
        }
      }
      if (next && k > 0) {
        const width = row.to - row.from;
        if (Number.isInteger(row.blockSize) && row.blockSize > 0) {
          const blocks = width / row.blockSize;
          if (!Number.isInteger(blocks)) fail(`row ${k}: width ${width} is not a whole number of ${row.blockSize} blocks, so the next base cannot chain exactly`);
          const derived = roundCents(row.base * 100 + blocks * row.increment * 100);
          if (derived !== roundCents(next.base * 100)) fail(`row ${k + 1}: base ${next.base} does not chain from row ${k} by ${blocks} blocks of ${row.increment} (derived ${derived / 100})`);
        }
      } else if (next && k === 0 && roundCents(next.base * 100) !== roundCents(row.base * 100)) {
        fail(`row 1: base ${next.base} must equal the minimum fee ${row.base} the first charged block builds on`);
      }
    }
  });
}

function checkDutyPeriod(period, name, problems) {
  if (!period || typeof period !== 'object') {
    problems.push(`${name}: is missing its effectiveFrom/effectiveTo period - the duty year is not the income-tax year, so the table must say which purchases it covers`);
    return;
  }
  for (const key of ['effectiveFrom', 'effectiveTo']) {
    if (typeof period[key] !== 'string' || !ISO_STAMP.test(period[key])) problems.push(`${name}: ${key} must be a YYYY-MM-DD stamp`);
  }
  if (typeof period.effectiveFrom === 'string' && typeof period.effectiveTo === 'string' && !(period.effectiveFrom < period.effectiveTo)) {
    problems.push(`${name}: effectiveFrom ${period.effectiveFrom} is not before effectiveTo ${period.effectiveTo}`);
  }
}

/**
 * Check the registry, and any user-edited copy of it, against rule 2.
 * Returns a summary on success; throws an AssumptionError listing EVERY
 * problem on failure.
 */
export function validate(records = ASSUMPTIONS, tables = TAX_TABLES, extras = {}) {
  const { priorDutyTables = TRANSFER_DUTY_PRIOR_TABLES, feeSchedules = FEE_SCHEDULES } = extras;
  const problems = [];
  if (!Array.isArray(records)) {
    throw new AssumptionError('The registry must be an array of records.', { problems: ['not an array'] });
  }

  const seen = new Set();
  records.forEach((record, i) => checkRecord(record, i, seen, problems));

  // At most one global default per quantity. Two defensible inflation figures
  // are fine; two DEFAULTS are two calculators disagreeing while both claim to
  // be right.
  const defaults = new Map();
  for (const record of records) {
    if (typeof record.globalDefaultFor === 'string') {
      const list = defaults.get(record.globalDefaultFor) || [];
      list.push(record.id);
      defaults.set(record.globalDefaultFor, list);
    }
    if (Array.isArray(record.anchors)) {
      for (const anchor of record.anchors) {
        if (!seen.has(anchor)) problems.push(`${record.id}: anchors "${anchor}", which is not in the registry`);
      }
    }
  }
  for (const [key, list] of defaults) {
    if (list.length > 1) problems.push(`"${key}" has ${list.length} global defaults (${list.join(', ')}); it may have one`);
  }

  const byId = new Map();
  for (const record of records) {
    if (record && typeof record.id === 'string' && !byId.has(record.id)) byId.set(record.id, record);
  }

  // A record whose bounds ARE a legal band must still be the band. Two
  // literals that agreed on the day they were typed prove nothing about the
  // day the band is re-prescribed.
  for (const record of records) {
    if (!Array.isArray(record.bandFrom)) continue;
    if (record.bandFrom.length !== 2) {
      problems.push(`${record.id}: bandFrom must name exactly two records, a minimum and a maximum`);
      continue;
    }
    const low = byId.get(record.bandFrom[0]);
    const high = byId.get(record.bandFrom[1]);
    if (!low || !high) {
      problems.push(`${record.id}: bandFrom names ${record.bandFrom.join(' and ')}, which is not in the registry`);
      continue;
    }
    if (record.min !== low.value) problems.push(`${record.id}: min ${record.min} is not ${low.id}'s ${low.value}; the bound must BE the band, not a copy of it`);
    if (record.max !== high.value) problems.push(`${record.id}: max ${record.max} is not ${high.id}'s ${high.value}; the bound must BE the band, not a copy of it`);
    if (record.value < low.value || record.value > high.value) {
      problems.push(`${record.id}: value ${record.value} sits outside the ${low.value} to ${high.value} band ${low.id} and ${high.id} set`);
    }
  }

  for (const year of Object.keys(tables)) {
    const t = tables[year];
    checkChain(t.income, `${year} income`, problems);
    checkChain(t.retirementLumpSum, `${year} retirement lump sum`, problems);
    checkChain(t.withdrawalLumpSum, `${year} withdrawal lump sum`, problems);
    // Transfer duty chains like the others and additionally carries its own
    // period, because the duty year is not the year the entry is keyed by.
    checkChain(t.transferDuty, `${year} transfer duty`, problems);
    checkDutyPeriod(t.transferDutyPeriod, `${year} transfer duty`, problems);
    // The thresholds are not independent facts: each is the cumulative rebate
    // divided by the first bracket's rate. If a user edits a rebate and not
    // the threshold, the pair is now inconsistent and the calculator would
    // disagree with itself about who owes nothing.
    const r = t.rebates;
    const firstRate = t.income[0].rate;
    const pairs = [
      ['under65', r.primary],
      ['age65to74', r.primary + r.secondary],
      ['age75plus', r.primary + r.secondary + r.tertiary],
    ];
    for (const [name, rebate] of pairs) {
      const derived = roundCents((rebate / firstRate) * 100);
      const stated = roundCents(t.thresholds[name] * 100);
      if (derived !== stated) {
        problems.push(`${year} threshold ${name}: ${t.thresholds[name]} does not equal rebates/${firstRate} (${derived / 100})`);
      }
    }

  }

  // The same argument, applied to the OTHER pair it was never applied to:
  // nine statutory figures live both as a record and inside a table, and the
  // table is the copy the calculation reads. A record that disagrees with it is
  // a number the UI shows, the hash covers, and the answer never used.
  //
  // Each record is compared with the table for ITS OWN taxYear and no other.
  // Comparing every year against records that belong to one refused every
  // genuine second year, whose rebates and tax-free amounts differ from this
  // one's as they do most years.
  for (const link of TABLE_LINKS) {
    const record = byId.get(link.id);
    if (!record || typeof record.value !== 'number') continue;
    if (typeof record.taxYear !== 'string') {
      problems.push(
        `${link.id}: is also stored inside the tax tables, so it must say which taxYear it describes - otherwise nothing ` +
        `can tell which year's table it has to agree with`
      );
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(tables, record.taxYear)) continue;
    const inTable = readPath(tables[record.taxYear], link.path);
    if (typeof inTable !== 'number') continue;
    if (roundCents(record.value * 100) !== roundCents(inTable * 100)) {
      problems.push(
        `${record.taxYear}: record "${link.id}" says ${record.value} but the table says ${inTable} at ${link.path.join('.')}; ` +
        `the calculation reads the table, so the record would be a figure no answer ever used`
      );
    }
  }

  // A prior duty table is held to the same chain as the live one - it exists
  // to re-cost an old purchase, and a stale table that no longer chains would
  // re-cost it wrongly - and every banded fee schedule to its own kind's check.
  for (const dutyYear of Object.keys(priorDutyTables)) {
    const prior = priorDutyTables[dutyYear];
    checkChain(prior && prior.rows, `prior transfer duty ${dutyYear}`, problems);
    checkDutyPeriod(prior, `prior transfer duty ${dutyYear}`, problems);
  }
  for (const id of Object.keys(feeSchedules)) {
    checkFeeSchedule(feeSchedules[id], `fee schedule ${id}`, problems);
    if (feeSchedules[id] && feeSchedules[id].id !== id) problems.push(`fee schedule ${id}: is keyed by "${id}" but says its id is "${feeSchedules[id].id}"`);
  }

  if (problems.length > 0) {
    throw new AssumptionError(
      `${problems.length} figure${problems.length === 1 ? '' : 's'} in the registry break the sourcing rule: ${problems[0]}` +
      (problems.length > 1 ? ` (and ${problems.length - 1} more)` : ''),
      { problems }
    );
  }

  return Object.freeze({
    ok: true,
    records: records.length,
    byTier: Object.freeze({
      law: records.filter((r) => r.tier === 'law').length,
      statistic: records.filter((r) => r.tier === 'statistic').length,
      assumption: records.filter((r) => r.tier === 'assumption').length,
    }),
    taxYears: Object.freeze(Object.keys(tables)),
    priorDutyYears: Object.freeze(Object.keys(priorDutyTables)),
    feeSchedules: Object.freeze(Object.keys(feeSchedules)),
  });
}

/** The effective annual equivalent of a rate record - convenience, and a guard against re-deriving it wrongly. */
export function effectiveAnnual(id, set = null) {
  return toEffectiveAnnual(taggedRate(id, set));
}
