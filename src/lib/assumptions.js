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
});

// ---------------------------------------------------------------------------
// Record constructors.
//
// Three of them rather than one, because the tier decides what a record is
// allowed to look like and a constructor that cannot express an illegal record
// is worth more than a comment asking for a legal one. validate() re-checks
// everything anyway - these only make the 70-odd literals below readable.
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
// Eight statutory numbers are stored both as an editable RECORD - what the UI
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

const LUMP_SUM_LINKS = Object.freeze([
  Object.freeze({ key: 'retirementLumpSum', id: 'lumpSum.retirement.taxFreeAmount', label: 'retirement' }),
  Object.freeze({ key: 'withdrawalLumpSum', id: 'lumpSum.withdrawal.taxFreeAmount', label: 'pre-retirement withdrawal' }),
]);

/** Record id -> where the same number lives inside a year's table. */
const TABLE_LINKS = Object.freeze([
  ...Object.entries(REBATE_IDS).map(([key, id]) => Object.freeze({ id, path: Object.freeze(['rebates', key]) })),
  ...Object.entries(THRESHOLD_IDS).map(([key, id]) => Object.freeze({ id, path: Object.freeze(['thresholds', key]) })),
  ...LUMP_SUM_LINKS.map((l) => Object.freeze({ id: l.id, path: Object.freeze([l.key, 0, 'to']) })),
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

  for (const link of LUMP_SUM_LINKS) {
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
        `A ${link.label} lump sum tax-free amount of ${wanted} cannot be pushed into the ${taxYear} table: the tax-free amount ` +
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
  const head = `av2|y=${year}|${pairs}`;
  return set.tables ? `${head}|t|${serializeTables(set.tables)}` : head;
}

/**
 * A short stable stamp for an active set: 'av2-' plus a zero-padded base-36
 * FNV-1a digest. The 'av2' is the canonicalisation version - if the string
 * format above ever changes, the prefix must change with it, or two hashes
 * computed under different rules will be compared as though they meant the
 * same thing. It moved from av1 when the pinned tax year, the rebate age
 * gates and the thresholds joined the string: an av1 digest describes a
 * strictly smaller basis and the two are not comparable.
 */
export function activeHash(set) {
  return `av2-${fnv1a32(canonicalActiveString(set)).toString(36).padStart(7, '0')}`;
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
 * Check the registry, and any user-edited copy of it, against rule 2.
 * Returns a summary on success; throws an AssumptionError listing EVERY
 * problem on failure.
 */
export function validate(records = ASSUMPTIONS, tables = TAX_TABLES) {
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
  // eight statutory figures live both as a record and inside a table, and the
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
  });
}

/** The effective annual equivalent of a rate record - convenience, and a guard against re-deriving it wrongly. */
export function effectiveAnnual(id, set = null) {
  return toEffectiveAnnual(taggedRate(id, set));
}
