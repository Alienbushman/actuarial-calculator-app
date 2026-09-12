// Compare investments — the g-invest group.
//
// Six descriptors over two lib engines: invest.js (the same money put through
// a retirement annuity, a tax-free savings account, a discretionary portfolio,
// an endowment, a cash deposit and a bond prepayment) and property.js (a
// buy-to-let, and a buy-to-let against an ungeared portfolio funded with the
// identical rands). This file binds inputs to those engines and words the
// answer; it computes no tax and holds no statutory figure.
//
// Every statutory figure reaches the engines through ctx.set — the ACTIVE
// assumption set, which the user can edit — via satax.taxDataFromAssumptions,
// invest.investTaxDataFromAssumptions and property.propertyTaxDataFromAssumptions.
// A figure typed here would be a figure nobody could date or correct.
//
// The comparison is honest only when it is like-for-like: the same lump and
// the same monthly amount, the same dates, one shared gross return, the same
// fee unless a leg overrides it, and every fork that changes the answer (the
// RA refund, the CGT timing, the TFSA excess, the loss treatment) chosen by
// the user and stated on the card rather than defaulted inside the lib.
//
// Two things this file refuses to do, by design:
//   - present the RA as a single value: the retirement component is a
//     COMPULSORY income stream, so the RA is a BRACKET — after-tax cash only
//     (lower) and cash plus the PV of the after-tax income (upper) — and the
//     bracket is shown wherever the RA is;
//   - answer the owner-occupied buy-vs-rent question: property here is an
//     investment, and the lib refuses a primary residence by name.

import { compareWrappers, discretionaryAccount, tfsaAccount, retirementAnnuity, retirementExit, afterTaxReturn, raBreakEven, investTaxDataFromAssumptions, INVEST_ASSUMPTION_IDS, INVEST_OPTIONAL_ASSUMPTION_IDS, WRAPPER, REFUND, RELIEF_TIMING, CGT_REALISATION, SETTLEMENT, EXCESS_TREATMENT, TFSA_EXCESS, PROPERTY_USE, CASHFLOW, ESCALATION_FREQUENCY, TIMING, TAX_BASIS } from '../../lib/invest.js';
import { buyToLet, propertyVsPortfolio, propertyTaxDataFromAssumptions, transactionCosts, PROPERTY_ASSUMPTION_IDS, PROPERTY_FEE_SCHEDULE_IDS, PURCHASE, LOSS_TREATMENT } from '../../lib/property.js';
import { taxDataFromAssumptions, ASSUMPTION_IDS as SATAX_IDS } from '../../lib/satax.js';
import { value as assumptionValue, get as assumptionRecord, withOverrides, taxTable, feeSchedule, AssumptionError } from '../../lib/assumptions.js';
import { realFromNominal } from '../../lib/rates.js';
import { toCents, roundCents } from '../../lib/money.js';
import { R, RfromCents, P, yearsText, eff, nominalMonthly, refuse, sensitivity, basisOf, signedPct } from './common.js';

const GROUP = 'g-invest';

// A sanity bound on typed amounts, not a statutory figure: past R1 trillion the
// exact-cent arithmetic in the lib runs out of integer range.
const MAX_AMOUNT = 1e12;

const NOT_ADVICE = 'Arithmetic on your assumptions and this year\'s tax law — not advice, not a forecast, not a product recommendation.';

const WRAPPER_NAME = {
  [WRAPPER.RA]: 'Retirement annuity',
  [WRAPPER.TFSA]: 'Tax-free savings account',
  [WRAPPER.DISCRETIONARY]: 'Discretionary portfolio',
  [WRAPPER.ENDOWMENT]: 'Endowment policy',
  [WRAPPER.CASH]: 'Cash deposit',
  [WRAPPER.BOND_PREPAYMENT]: 'Bond prepayment',
};

/* ── Wiring ─────────────────────────────────────────────────────────────── */

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** The active set, or the shipped registry with the answer SAYING so. */
function activeSet(ctx) {
  if (ctx && ctx.set && ctx.set.values && ctx.set.tables && ctx.set.taxYear) return { set: ctx.set, fallback: false };
  return { set: withOverrides({}), fallback: true };
}

/**
 * The three bundles from ONE active set, so the tax tables and the investment
 * figures cannot come from different sets. A missing registry id fails here
 * as an AssumptionError rather than rendering as a zero somewhere downstream.
 */
function bundleFor(set) {
  const table = taxTable(set.taxYear, set.tables);
  const pick = (ids) => {
    const values = {};
    for (const id of ids) values[id] = assumptionValue(id, set);
    return values;
  };
  const investValues = pick([...SATAX_IDS, ...INVEST_ASSUMPTION_IDS]);
  for (const id of INVEST_OPTIONAL_ASSUMPTION_IDS) {
    if (Object.prototype.hasOwnProperty.call(set.values, id)) investValues[id] = set.values[id];
  }
  const feeSchedules = {};
  for (const id of PROPERTY_FEE_SCHEDULE_IDS) feeSchedules[id] = feeSchedule(id);
  return {
    table,
    taxData: taxDataFromAssumptions({ taxTable: table, values: pick(SATAX_IDS) }),
    investTaxData: investTaxDataFromAssumptions({ taxTable: table, values: investValues }),
    propertyTaxData: propertyTaxDataFromAssumptions({ taxTable: table, values: pick([...SATAX_IDS, ...PROPERTY_ASSUMPTION_IDS]), feeSchedules }),
  };
}

/**
 * Refuse hostile inputs before the lib sees them, from the descriptor itself:
 * a missing or non-finite number, an amount past exact-cent range, a value
 * outside its declared bounds, an enum value that is not an option (a
 * hand-edited link can carry any string), a whole-number field with a fraction.
 */
function validate(inputs, uses, vals, globals) {
  for (const i of inputs) {
    const v = vals[i.key];
    const label = i.label;
    if (i.kind === 'enum') {
      if (!i.options.some(([o]) => o === v)) return refuse(`${label}: not a choice this calculator knows`, `"${v}" is not one of the options for "${label}". Choose one of them; each changes the answer, so none is assumed.`);
      continue;
    }
    if (i.kind === 'bool') {
      if (typeof v !== 'boolean') return refuse(`${label} is not set`, `"${label}" must be on or off; it changes the answer, so it is not assumed.`);
      continue;
    }
    if (!isNum(v)) return refuse(`${label} is missing`, `Enter ${label.toLowerCase()} as a number.`);
    if (i.kind === 'money' && Math.abs(v) > MAX_AMOUNT) return refuse('That amount is beyond this calculator', `${label} is larger than ${R(MAX_AMOUNT)}, past the range this calculator can work in exact cents.`);
    if (i.min != null && v < i.min) return refuse(`${label} is below its minimum`, `${label} cannot be ${i.kind === 'pct' ? P(v) : i.kind === 'money' ? R(v) : v}; the least it can be is ${i.kind === 'pct' ? P(i.min) : i.kind === 'money' ? R(i.min) : i.min}.${i.min === 0 ? ' A negative amount here has no meaning the lib could price.' : ''}`);
    if (i.max != null && v > i.max) return refuse(`${label} is above its maximum`, `${label} cannot be ${i.kind === 'pct' ? P(v) : i.kind === 'money' ? R(v) : v}; the most it can be is ${i.kind === 'pct' ? P(i.max) : i.kind === 'money' ? R(i.max) : i.max}.`);
    if (i.kind === 'num' && i.step === 1 && !Number.isInteger(v)) return refuse(`${label} must be a whole number`, `${label} is ${v}; enter a whole number of years.`);
  }
  for (const k of uses) {
    if (!isNum(globals[k])) return refuse('An assumption is missing', `The global "${k}" is not a number. Set it in the assumptions bar.`);
  }
  return null;
}

/**
 * Wrap a compute: inputs are validated from the descriptor, then a lib
 * refusal (anything carrying a written `reason`, a registry error, or a
 * range/format error with a readable message) becomes a refusal card. A
 * TypeError or ReferenceError is a binding bug and is rethrown so the tests
 * see it instead of a polite card hiding it.
 */
function guarded(title, inputs, uses, fn) {
  return function compute(vals, globals, ctx) {
    const v = vals || {};
    const g = globals || {};
    const bad = validate(inputs, uses, v, g);
    if (bad) return bad;
    try {
      return fn(v, g, ctx || { view: 'real' });
    } catch (err) {
      if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) throw err;
      if (err && typeof err.reason === 'string') return refuse(title, tidy(err.reason), null);
      if (err instanceof AssumptionError || err instanceof RangeError || (err && err.name === 'FormatError') || (err && err.name === 'NoSolutionError')) return refuse(title, tidy(err.message), null);
      throw err;
    }
  };
}

/**
 * The lib writes amounts as plain decimals ("99000.00"); show them as rands.
 * A number followed by "points" or "pts" is a rate spread, not money: the NCA
 * ceiling text reads "repo 7.00% + 12.00 points" and an earlier version of
 * this turned that into "R 12 points".
 */
function tidy(text) {
  return String(text).replace(/(?<![\d.,])(-?\d+\.\d{2})(?!(?:[\d%]|\s*(?:points?|pts)\b))/g, (m) => R(Number(m)));
}

/** The decimal separator the formatters use, so "1,44 pts" matches the rates beside it. */
const DEC = P(0.125, 1).includes(',') ? ',' : '.';

/** A rate difference in percentage points, with the formatters' decimal separator. */
function ptsText(v) {
  return isNum(v) ? `${(v * 100).toFixed(2).replace('.', DEC)} pts` : '—';
}

/**
 * Wording this section refuses to approximate, stated once per card so a
 * reader knows where the model stops. The lib names the same questions in
 * refuseOutOfScope(); these are the card-side sentences.
 */
const WRAPPER_SCOPE_NOTE = {
  tone: 'info',
  text: 'Out of scope, not approximated: offshore direct holdings (no interest exemption, the para 43 currency rule, s6quat credits; the exchange-control allowances are not tax figures — a foreign-domiciled ETF inside a local wrapper is what the portfolio leg already approximates), a preservation fund (it receives transfers, not contributions), an employer fund without a stated match (state the match on the RA leg), a second-hand endowment (the maturity exclusion is for the original policyholder only), and any ranking of assets or fund managers. Securities transfer tax on direct shares is not applied — whether unit-trust and ETF units are outside it was not verified — so a direct-share portfolio is slightly flattered.',
};
const EXIT_SCOPE_NOTE = {
  tone: 'info',
  text: 'Living versus guaranteed annuity at exit is the payout calculators\' question; the annuitised capital is valued here as a certain income. Retirement fund benefits fall outside the estate (and enjoy s37B protection) where a discretionary portfolio does not; estate duty and executor\'s fees are stated, not modelled.',
};
const PROPERTY_SCOPE_NOTE = {
  tone: 'info',
  text: 'The taxpayer is a natural person: the individual CGT inclusion rate, the annual exclusion and section 20A all presuppose one. Out of scope, not approximated: a property held through a company or trust (a different inclusion rate, no annual exclusion, a corporate rate), a VAT-vendor purchaser claiming input VAT, short-term or holiday letting (trade income and VAT registration), the section 12J, 12B and 13sex allowances, and the owner-occupied home, which is the sibling project\'s question.',
};

function libNotes(list, tone) {
  return (list || []).map((t) => ({ tone: tone || 'info', text: tidy(t) }));
}

function fallbackNote(fallback) {
  return fallback ? [{ tone: 'warn', text: 'This page did not pass your active assumptions, so the shipped figures were used. Any figure you edited is not reflected here.' }] : [];
}

/** A ledger row for one registry figure: tier, as-of, confidence, and whether the user moved it. */
function ledgerRow(id, set, fmt) {
  const rec = assumptionRecord(id);
  const v = assumptionValue(id, set);
  const over = Array.isArray(set.overridden) && set.overridden.includes(id);
  const doubt = rec.confidence && rec.confidence !== 'verified' ? `; ${rec.confidence}` : '';
  return { label: `${rec.label} (as of ${rec.asOf}${doubt})`, value: fmt(v), tier: rec.tier, overridden: over, was: over ? fmt(rec.value) : null };
}

const F_ZAR = (v) => R(v);
const F_PCT = (v) => P(v, 2);
const F_INT = (v) => String(v);
const F_FLAG = (v) => (v === 1 ? 'on' : 'off');

function ledger(set, rows) {
  return rows.map(([id, fmt]) => ledgerRow(id, set, fmt || F_PCT));
}

function taxYearRow(table) {
  return { label: `Income tax table, ${table.taxYear}`, value: `${table.income.length} bands · SARS`, tier: 'law' };
}

/* ── Shapes the engines take ────────────────────────────────────────────── */

/**
 * The plan: a lump today and a monthly amount for `termYears`, paid at the
 * START of each month (a debit order on the 1st), level unless the global
 * escalation is above zero, in which case it steps up once a year.
 */
function planOf(lumpRands, monthlyRands, termYears, esc) {
  const escalating = esc > 0;
  const plan = {
    openingCents: toCents(lumpRands),
    contributionCents: toCents(monthlyRands),
    cashflow: escalating ? CASHFLOW.ESCALATING : CASHFLOW.LEVEL_NOMINAL,
    timing: TIMING.ADVANCE,
    termYears,
  };
  if (escalating) {
    plan.escalation = esc;
    plan.escalationFrequency = ESCALATION_FREQUENCY.ANNUAL_STEPS;
  }
  return plan;
}

function marketOf(g, mix) {
  return { grossReturn: eff(g.ret), annualFee: g.fee, inflation: g.inf, returnMix: mix };
}

/** The three shares must total 100%; the capital share takes the rounding dust so the lib's exact check passes. */
function mixOf(vals) {
  const total = vals.mixInterest + vals.mixDividend + vals.mixGrowth;
  if (Math.abs(total - 1) > 1e-6) {
    return refuse('The return mix does not add up', `Interest ${P(vals.mixInterest)} + dividends ${P(vals.mixDividend)} + capital growth ${P(vals.mixGrowth)} = ${P(total)}, not 100%. The same return is taxed three ways, so the split must be complete.`);
  }
  return { interest: vals.mixInterest, dividend: vals.mixDividend, capitalGrowth: 1 - vals.mixInterest - vals.mixDividend };
}

function mixText(mix) {
  return `${Math.round(mix.interest * 100)}/${Math.round(mix.dividend * 100)}/${Math.round(mix.capitalGrowth * 100)} interest/dividends/growth`;
}

function taxpayerOf(income, age) {
  return { basis: TAX_BASIS.TABLES, taxableIncome: income, age };
}

function sharesOf(share) {
  return { interestExemptionShare: share, cgtExclusionShare: share };
}

const CGT_LABEL = { [CGT_REALISATION.HOLD_TO_END]: 'held to the end', [CGT_REALISATION.ANNUAL]: 'realised every year' };
const REFUND_LABEL = { [REFUND.SPENT]: 'spent', [REFUND.REINVEST_DISCRETIONARY]: 'reinvested in a discretionary account', [REFUND.REINVEST_RA]: 'reinvested in the RA' };

function deflator(inf, years) {
  return (cents) => roundCents(cents / Math.pow(1 + inf, years));
}

function inflator(inf, years) {
  return (cents) => roundCents(cents * Math.pow(1 + inf, years));
}

/** "R1 234 in today's money (R5 678 nominal)", ordered by the view. */
function both(ctx, realCents, nomCents) {
  return ctx.view === 'nom'
    ? `${RfromCents(nomCents)} nominal (${RfromCents(realCents)} in today's money)`
    : `${RfromCents(realCents)} in today's money (${RfromCents(nomCents)} nominal)`;
}

function bracketText(lower, upper) {
  return lower === upper ? RfromCents(lower) : `${RfromCents(lower)} to ${RfromCents(upper)}`;
}

/**
 * A sensitivity strip whose deltas are stated in RAND, for a difference that
 * can change sign (a relative change on a lead that goes from +R300 to −R300
 * reads as "▼ 200%"). The strip is built with the RAW number as each cell's
 * text (String(v)), so the sign survives; the delta is taken from that, and
 * only then is the cell relabelled with `label(v)`.
 */
const RAW = (v) => String(v);

function randDeltas(sens, base, label) {
  if (!sens) return null;
  for (const c of sens.cells) {
    const v = c.v === '—' ? null : Number(c.v);
    if (!isNum(v)) { c.delta = ''; continue; }
    if (!c.base) {
      const d = v - base;
      c.delta = Math.round(Math.abs(d)) === 0 ? '± R0' : `${d > 0 ? '▲' : '▼'} ${R(Math.abs(d))}`;
    }
    c.v = label(v);
  }
  return sens;
}

/**
 * The same for a RATE that can change sign (an IRR of −2% moving to +0.2% is
 * not "▲ 109%"): the deltas are stated in percentage points.
 */
function pointDeltas(sens, base) {
  if (!sens) return null;
  for (const c of sens.cells) {
    const v = c.v === '—' ? null : Number(c.v);
    if (!isNum(v)) { c.delta = ''; continue; }
    if (!c.base) {
      const d = (v - base) * 100;
      c.delta = Math.abs(d) < 0.005 ? '± 0 pts' : `${d > 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(2).replace('.', DEC)} pts`;
    }
    c.v = P(v, 2);
  }
  return sens;
}

/* ── Shared inputs ──────────────────────────────────────────────────────── */

const MIX_INPUTS = [
  { key: 'mixInterest', label: 'Return that is interest', kind: 'pct', dflt: assumptionValue('portfolio.returnShareInterest'), dfltFrom: 'portfolio.returnShareInterest', step: 0.05, min: 0, max: 1, suffix: 'of the gross return; taxed at your marginal rate' },
  { key: 'mixDividend', label: 'Return that is dividends', kind: 'pct', dflt: assumptionValue('portfolio.returnShareDividends'), dfltFrom: 'portfolio.returnShareDividends', step: 0.05, min: 0, max: 1, suffix: 'local, REIT and foreign, each taxed its own way' },
  { key: 'mixGrowth', label: 'Return that is capital growth', kind: 'pct', dflt: assumptionValue('portfolio.returnShareCapitalGrowth'), dfltFrom: 'portfolio.returnShareCapitalGrowth', step: 0.05, min: 0, max: 1, suffix: 'taxed on realisation; the three must total 100%' },
];

const ALLOWANCE_INPUT = { key: 'allowanceShare', label: 'Share of your interest exemption and CGT exclusion this money may use', kind: 'pct', dflt: assumptionValue('assumption.allowances.shareAvailable'), dfltFrom: 'assumption.allowances.shareAvailable', step: 0.25, min: 0, max: 1, suffix: '0% credits nothing (errs against the taxable account); 100% assumes nothing else you own uses them' };

const CGT_INPUT = {
  key: 'cgtRealisation', label: 'Capital gains are realised', kind: 'enum', dflt: CGT_REALISATION.HOLD_TO_END,
  options: [[CGT_REALISATION.HOLD_TO_END, 'Once, when I sell at the end'], [CGT_REALISATION.ANNUAL, 'Every year (a churned portfolio)']],
};

const INCOME_INPUT = { key: 'income', label: 'Your taxable income', kind: 'money', dflt: 600000, step: 10000, min: 0, suffix: 'a year, today\'s money' };

const RA_INPUTS = [
  {
    key: 'refund', label: 'The RA tax refund is', kind: 'enum', dflt: REFUND.REINVEST_DISCRETIONARY,
    options: [[REFUND.SPENT, 'Spent (the RA cost you less; the refunds are listed as cash returned)'], [REFUND.REINVEST_DISCRETIONARY, 'Reinvested in a discretionary account'], [REFUND.REINVEST_RA, 'Reinvested in the RA (deductible again next year)']],
  },
  {
    key: 'reliefTiming', label: 'RA tax relief arrives', kind: 'enum', dflt: RELIEF_TIMING.ANNUAL_REFUND,
    options: [[RELIEF_TIMING.ANNUAL_REFUND, 'As a refund after year end'], [RELIEF_TIMING.MONTHLY_PAYE, 'Monthly through PAYE']],
  },
  { key: 'otherRetirement', label: 'Other retirement contributions', kind: 'money', dflt: 0, step: 10000, min: 0, suffix: 'a year, e.g. an employer pension fund; they share the s11F cap' },
  { key: 'match', label: 'Employer match on each contribution', kind: 'pct', dflt: 0, step: 0.25, min: 0, max: 1, suffix: '0% for an RA you pay alone; a match is free money and the RA then wins by construction' },
  { key: 'retOtherIncome', label: 'Other taxable income in retirement', kind: 'money', dflt: 0, step: 10000, min: 0, suffix: 'a year, today\'s money; the RA annuity is taxed on top of it' },
];

/** The wealth-equivalent exit on the tables: age at retirement from the globals, the drawdown horizon to the plan-until age. */
function exitOf(g, otherIncome, priorLumpSums) {
  return {
    postRetirement: { basis: TAX_BASIS.TABLES, otherIncome, age: g.rage, horizonYears: g.page - g.rage, realRate: realFromNominal(g.ret2, g.inf) },
    priors: { priorRetirementLumpSums: priorLumpSums || 0 },
    cashElection: 'max',
  };
}

function horizonCheck(g) {
  const years = g.rage - g.age;
  if (!Number.isInteger(years) || years < 1) {
    return refuse('No time to retirement', `Retirement at ${g.rage} with an age of ${g.age} leaves no whole years to invest. Set a retirement age above your age in the assumptions bar.`);
  }
  if (!Number.isInteger(g.page - g.rage) || g.page - g.rage < 1) {
    return refuse('No drawdown horizon', `The plan-until age (${g.page}) must be at least a year past retirement (${g.rage}): the RA's annuity is valued over that horizon.`);
  }
  return null;
}

/** The RA's exit, deflated to today's money, as the pieces the table shows. */
function exitRows(exit, deflate, viewNom) {
  const money = (c) => (viewNom ? RfromCents(c) : RfromCents(deflate(c)));
  const a = exit.annuity;
  const rows = [
    ['Savings component taken as cash', money(exit.cash.takenCents)],
    ['Tax on the cash (retirement lump-sum table, lifetime aggregate)', money(exit.cash.lumpSumTaxCents)],
    ['Net cash', money(exit.cash.netCents)],
    ['Retirement component annuitised', money(a.capitalCents)],
  ];
  if (a.basis === TAX_BASIS.TABLES) {
    rows.push(['Gross annuity income a year (real, level)', money(a.grossIncomePerYearCents)]);
    rows.push(['Tax on it in year one, with your other retirement income', money(a.taxPerYearCents)]);
  }
  rows.push(['Effective tax rate on the annuity', P(a.effectiveTaxRate, 1)]);
  rows.push(['PV of the after-tax income (upper bracket only)', money(a.afterTaxValueCents)]);
  rows.push(['RA: cash only (lower bracket)', money(exit.afterTaxCashOnlyCents)]);
  rows.push(['RA: cash plus PV of income (upper bracket)', money(exit.wealthEquivalentCents)]);
  return rows;
}

/* ── wrapper-compare ────────────────────────────────────────────────────── */

const COMPARE_INPUTS = [
  { key: 'lump', label: 'Lump sum today', kind: 'money', dflt: 100000, step: 10000, min: 0 },
  { key: 'monthly', label: 'Monthly contribution', kind: 'money', dflt: 5000, step: 500, min: 0, suffix: 'the same amount into every wrapper' },
  INCOME_INPUT,
  ...MIX_INPUTS,
  ALLOWANCE_INPUT,
  CGT_INPUT,
  ...RA_INPUTS,
  {
    key: 'tfsaExcess', label: 'TFSA contributions above the limits', kind: 'enum', dflt: TFSA_EXCESS.DIVERT_TO_DISCRETIONARY,
    options: [[TFSA_EXCESS.DIVERT_TO_DISCRETIONARY, 'Go to a discretionary account instead (same cash flows)'], [TFSA_EXCESS.REFUSE, 'Refuse the TFSA leg (it is not like-for-like)']],
  },
  { key: 'tfsaUsed', label: 'Tax-free contributions made to date', kind: 'money', dflt: 0, step: 10000, min: 0, suffix: 'lifetime; counts against the lifetime limit' },
  { key: 'depositSpread', label: 'Cash: deposit rate over the repo rate', kind: 'pct', dflt: assumptionValue('cash.fixedDepositSpreadOverRepo'), dfltFrom: 'cash.fixedDepositSpreadOverRepo', step: 0.25, min: -0.1, max: 0.2, suffix: 'percentage points; nominal, compounded monthly, as a bank quotes it' },
  { key: 'bondBalance', label: 'Bond: outstanding balance', kind: 'money', dflt: 0, step: 100000, min: 0, suffix: '0 leaves the prepayment leg out; the leg refuses a bond the payments would settle before retirement' },
  { key: 'bondMargin', label: 'Bond: your rate is prime plus', kind: 'pct', dflt: 0, step: 0.25, min: -0.1, max: 0.4, suffix: 'percentage points; negative if below prime' },
  { key: 'bondYearsLeft', label: 'Bond: years left to run', kind: 'num', dflt: 20, step: 1, min: 1, max: 40, suffix: 'years' },
  {
    key: 'bondUse', label: 'Bond: the property is', kind: 'enum', dflt: PROPERTY_USE.PRIMARY_RESIDENCE,
    options: [[PROPERTY_USE.PRIMARY_RESIDENCE, 'A home you live in (interest saved is untaxed)'], [PROPERTY_USE.LET_PROPERTY, 'A property you let (a deduction is given up)']],
  },
  { key: 'bondAccess', label: 'Bond: has an access facility', kind: 'bool', dflt: false },
];

const COMPARE_USES = ['ret', 'inf', 'fee', 'esc', 'age', 'rage', 'ret2', 'page'];

function compareArgs(vals, g, mix, B, set, over) {
  const share = over && over.share != null ? over.share : vals.allowanceShare;
  const repo = assumptionValue('rates.repo', set);
  const prime = assumptionValue('rates.prime', set);
  const args = {
    plan: planOf(vals.lump, vals.monthly, g.rage - g.age, g.esc),
    market: marketOf(g, mix),
    taxpayer: taxpayerOf(vals.income, g.age),
    allowances: sharesOf(share),
    cgtRealisation: vals.cgtRealisation,
    settlement: SETTLEMENT.IN_YEAR,
    ageNow: g.age,
    ra: {
      refund: vals.refund, reliefTiming: vals.reliefTiming, excessTreatment: EXCESS_TREATMENT.CARRY_FORWARD,
      otherRetirementContributionsCents: toCents(vals.otherRetirement), employerMatchFraction: vals.match,
      exit: exitOf(g, vals.retOtherIncome, 0),
    },
    tfsa: { priorContributions: { lifetimeCents: toCents(vals.tfsaUsed), thisTaxYearCents: 0 }, excessTreatment: vals.tfsaExcess },
    cash: { depositRate: nominalMonthly(repo + vals.depositSpread) },
    endowment: {},
    taxData: B.taxData,
    investTaxData: B.investTaxData,
  };
  if (vals.bondBalance > 0) {
    args.bond = { bondRate: nominalMonthly(prime + vals.bondMargin), outstandingBalanceCents: toCents(vals.bondBalance), remainingTermMonths: vals.bondYearsLeft * 12, propertyUse: vals.bondUse, accessFacility: vals.bondAccess };
  }
  return args;
}

/** A leg's after-tax value as { lower, upper } cents, in today's money or nominal. */
function legValue(wrapper, leg, nominal) {
  if (!nominal) return leg.value.afterTaxValueTodaysMoneyCents;
  if (wrapper === WRAPPER.RA) {
    const side = leg.detail.sideAccount ? leg.detail.sideAccount.afterTaxValueCents : 0;
    return { lower: leg.exit.bracket.lowerAfterTaxCashOnlyCents + side, upper: leg.exit.bracket.upperWealthEquivalentCents + side };
  }
  const side = leg.detail.sideAccount ? leg.detail.sideAccount.afterTaxValueCents : 0;
  const v = leg.detail.afterTaxValueCents + side;
  return { lower: v, upper: v };
}

function taxText(wrapper, leg, deflate) {
  const d = leg.detail;
  if (wrapper === WRAPPER.RA) {
    const e = leg.exit;
    return `${RfromCents(deflate(e.cash.lumpSumTaxCents))} on the cash, ${P(e.annuity.effectiveTaxRate, 0)} on the income; relief ${RfromCents(d.relief.totalSavingTodaysMoneyCents)}`;
  }
  if (wrapper === WRAPPER.TFSA) return d.sideAccount ? `none inside; ${RfromCents(d.sideAccount.taxes.totalTodaysMoneyCents)} on the diverted excess` : 'none';
  return RfromCents(d.taxes.totalTodaysMoneyCents);
}

function feeText(wrapper, leg) {
  if (wrapper === WRAPPER.CASH || wrapper === WRAPPER.BOND_PREPAYMENT) return 'none';
  return `${RfromCents(leg.detail.feeDragCents)} at ${P(leg.detail.basis.annualFee, 2)}`;
}

const wrapperCompare = {
  id: 'wrapper-compare',
  group: GROUP,
  title: 'Compare the same money in every wrapper',
  question: 'If I put this lump sum and this monthly amount away until I retire, what is it worth after tax and fees, in today\'s money, in a retirement annuity, a tax-free savings account, a discretionary portfolio, an endowment, a cash deposit and a bond prepayment?',
  synonyms: ['RA vs TFSA', 'retirement annuity or tax free', 'which wrapper', 'compare investments', 'endowment vs unit trust', 'after tax comparison', 'best place to invest', 'tax wrapper', 'RA or unit trust', 'pay off bond or invest'],
  uses: COMPARE_USES,
  inputs: COMPARE_INPUTS,
  compute: guarded('The wrappers cannot be compared', COMPARE_INPUTS, COMPARE_USES, (vals, g, ctx) => {
    const bad = horizonCheck(g);
    if (bad) return bad;
    const mix = mixOf(vals);
    if (mix.refusal) return mix;
    const { set, fallback } = activeSet(ctx);
    const B = bundleFor(set);
    const years = g.rage - g.age;
    const nom = ctx.view === 'nom';
    const deflate = deflator(g.inf, years);

    const c = compareWrappers(compareArgs(vals, g, mix, B, set));
    const answered = Object.entries(c.legs).filter(([, l]) => l.refused === null);
    const leaderUpper = c.ranking.byUpperBound[0];
    const leaderLower = c.ranking.byLowerBound[0];
    const leadLeg = c.legs[leaderUpper.wrapper];
    const leadValue = legValue(leaderUpper.wrapper, leadLeg, nom);
    const runner = c.ranking.byUpperBound[1] || null;
    const runnerValue = runner ? legValue(runner.wrapper, c.legs[runner.wrapper], nom) : null;
    const isRa = leaderUpper.wrapper === WRAPPER.RA;

    // The table: one row per leg; the RA row is followed by its three forks.
    const rows = [];
    const order = [WRAPPER.RA, WRAPPER.TFSA, WRAPPER.DISCRETIONARY, WRAPPER.ENDOWMENT, WRAPPER.CASH, WRAPPER.BOND_PREPAYMENT];
    for (const w of order) {
      const leg = c.legs[w];
      if (!leg) continue;
      if (leg.refused) { rows.push([WRAPPER_NAME[w], 'refused', '—', '—', '—', tidy(leg.refused)]); continue; }
      const v = legValue(w, leg, nom);
      const returned = w === WRAPPER.RA && vals.refund === REFUND.SPENT ? RfromCents(leg.byRefundFork.spent.refundsReturnedTodaysMoneyCents) : '—';
      const note = w === WRAPPER.RA ? `bracket: cash only to cash plus PV of the income; refund ${REFUND_LABEL[vals.refund]}` : w === WRAPPER.TFSA && leg.detail.sideAccount ? `${RfromCents(leg.detail.diverted.totalCents)} above the limits went to a side discretionary account` : w === WRAPPER.CASH ? `at ${P(leg.detail.basis.depositAnnualEffective, 2)} effective, not the shared return` : w === WRAPPER.BOND_PREPAYMENT ? `at ${P(leg.detail.basis.bondAnnualEffective, 2)} effective; ${leg.detail.liquidity.accessFacility ? 'access facility' : 'no access facility'}` : w === WRAPPER.ENDOWMENT ? `fee ${P(leg.detail.basis.annualFee, 2)} inside the policy` : '';
      rows.push([WRAPPER_NAME[w], bracketText(v.lower, v.upper), taxText(w, leg, deflate), feeText(w, leg), returned, note]);
      if (w === WRAPPER.RA) {
        for (const fork of Object.values(REFUND)) {
          const f = leg.byRefundFork[fork];
          const fv = nom ? { lower: f.exit.bracket.lowerAfterTaxCashOnlyCents + (f.detail.sideAccount ? f.detail.sideAccount.afterTaxValueCents : 0), upper: f.exit.bracket.upperWealthEquivalentCents + (f.detail.sideAccount ? f.detail.sideAccount.afterTaxValueCents : 0) } : f.value.afterTaxValueTodaysMoneyCents;
          rows.push([`  · refund ${REFUND_LABEL[fork]}`, bracketText(fv.lower, fv.upper), `relief ${RfromCents(f.detail.relief.totalSavingTodaysMoneyCents)}`, '', fork === REFUND.SPENT ? RfromCents(f.refundsReturnedTodaysMoneyCents) : '—', fork === vals.refund ? 'the fork in the headline' : '']);
        }
      }
    }

    // The chart: each answered leg by year, in the view's money. The RA line is
    // the FUND before its exit; the mark at retirement is where it becomes a bracket.
    const xs = [];
    for (let y = 1; y <= years; y++) xs.push(y);
    const series = [];
    for (const [w, leg] of answered) {
      const rowsOf = leg.detail.rows;
      const side = leg.detail.sideAccount ? leg.detail.sideAccount.rows : null;
      const values = xs.map((y) => {
        const r = rowsOf[y - 1];
        const s = side ? side[y - 1] : null;
        const base = nom ? r.closingCents : r.closingTodaysMoneyCents;
        return (base + (s ? (nom ? s.closingCents : s.closingTodaysMoneyCents) : 0)) / 100;
      });
      series.push({ key: w, label: WRAPPER_NAME[w] + (w === WRAPPER.RA ? ' (fund, before exit)' : ''), values, className: nom ? 'serie--nominal' : 'serie--real' });
    }

    const sensFn = (gg, over) => {
      const r = compareWrappers(compareArgs(vals, gg, mix, B, set, over));
      const top = r.ranking.byUpperBound[0];
      return legValue(top.wrapper, r.legs[top.wrapper], nom).upper / 100;
    };
    const sens = sensitivity(g, (gg) => sensFn(gg), [
      { key: 'ret', label: 'Return', step: 0.01 },
      { key: 'fee', label: 'Fees', step: 0.005, decimals: 2 },
    ]);
    if (sens) {
      let full = null;
      try { full = sensFn(g, { share: 1 }); } catch { full = null; }
      const base = leadValue.upper / 100;
      sens.cells.push({ k: 'Allowance share 100%', v: isNum(full) ? R(full) : '—', delta: isNum(full) && base !== 0 ? signedPct((full - base) / Math.abs(base)) : '', base: false });
      sens.caption = 'The leading wrapper\'s value (top of the RA bracket where the RA leads) if the return or the fee were different, and if the whole interest exemption and CGT exclusion were credited. Small changes move this a lot; it is a projection, not a forecast.';
    }

    const notes = [...fallbackNote(fallback)];
    if (isRa) {
      notes.push({ tone: 'warn', text: `The RA leads only at the TOP of its bracket — cash plus the present value of the compulsory income, which is an upper bound with no mortality, annuity-pricing or liquidity loading. Counting the annuitised capital at nothing (the lower bracket, ${RfromCents(leadValue.lower)}) the leader is ${WRAPPER_NAME[leaderLower.wrapper]}. The RA can never be a lump sum.` });
    } else if (c.legs[WRAPPER.RA] && !c.legs[WRAPPER.RA].refused) {
      const raV = legValue(WRAPPER.RA, c.legs[WRAPPER.RA], nom);
      notes.push({ tone: 'info', text: `The RA is a bracket: ${bracketText(raV.lower, raV.upper)} — after-tax cash only, and cash plus the PV of the after-tax annuity income at the post-retirement real rate over ${g.page - g.rage} years. It sits ${leaderUpper.wrapper === WRAPPER.RA ? 'first' : 'behind the leader'} even at the top of the bracket.` });
    }
    if (c.legs[WRAPPER.TFSA] && c.legs[WRAPPER.TFSA].detail && c.legs[WRAPPER.TFSA].detail.sideAccount) {
      notes.push({ tone: 'info', text: `Your contributions exceed the TFSA limits: ${RfromCents(c.legs[WRAPPER.TFSA].detail.diverted.totalCents)} was diverted to a side discretionary account with identical timing so the cash flows match the other wrappers to the cent. The 40% penalty is never modelled as the wrapper's tax.` });
    }
    notes.push({ tone: 'info', text: `Interest exemption and CGT exclusion: per taxpayer per year, shared with everything else you own. This card credits ${P(vals.allowanceShare, 0)} of them; ${vals.allowanceShare === 0 ? 'crediting none errs against the taxable account' : 'crediting a share assumes nothing else you own uses it'}. The strip shows 100% for contrast.` });
    notes.push({ tone: 'info', text: `CGT in the discretionary legs is ${CGT_LABEL[vals.cgtRealisation]}; no turnover was guessed. Brackets, exemptions, caps and the TFSA annual limit ${B.investTaxData.indexing.bracketsIndexedToCpi === 1 ? 'hold their real value (indexed to CPI)' : 'are held nominal, so bracket creep bites'}; the lifetime TFSA cap is held nominal either way. The setting is in the assumptions.` });
    notes.push({ tone: 'info', text: `Fees: ${P(g.fee, 2)} a year netted annually in every market wrapper except the endowment, which carries its own ${P(assumptionValue('endowment.feePerYear', set), 2)} from the registry; cash and the bond have no asset fee. Tax is settled in the year it arises by the two-computation difference on your income, never a flat marginal rate — except inside the endowment, taxed at the policyholder fund's rate.` });
    if (vals.match > 0) notes.push({ tone: 'info', text: `An employer match of ${P(vals.match, 0)} on each contribution is added to the RA: it is a taxable fringe benefit and deductible under s11F in the same breath, so it nets to zero while the cap does not bind. That is free money, which is why an RA with a match wins by construction; the other wrappers receive only your own rands.` });
    if (!args_hasBond(vals)) notes.push({ tone: 'info', text: 'Enter a bond balance to add the prepayment leg: a guaranteed return at the bond\'s own rate, untaxed on a home you live in, taxed as a deduction given up on a property you let.' });
    notes.push(...libNotes(c.notes));
    notes.push(WRAPPER_SCOPE_NOTE, EXIT_SCOPE_NOTE);

    const label = `Ahead after tax and fees: ${WRAPPER_NAME[leaderUpper.wrapper]}${isRa ? ' (top of its bracket)' : ''}`;
    return {
      label,
      headline: RfromCents(leadValue.upper),
      unit: `${nom ? 'nominal' : 'in today\'s money'} at age ${g.rage}, after tax and fees`,
      value: leadValue.upper / 100,
      secondary: runner
        ? `Runner-up ${WRAPPER_NAME[runner.wrapper]} at ${bracketText(runnerValue.lower, runnerValue.upper)}, a gap of ${RfromCents(leadValue.upper - runnerValue.upper)} · ${both(ctx, legValue(leaderUpper.wrapper, leadLeg, false).upper, legValue(leaderUpper.wrapper, leadLeg, true).upper)}`
        : `Only one wrapper answered · ${both(ctx, legValue(leaderUpper.wrapper, leadLeg, false).upper, legValue(leaderUpper.wrapper, leadLeg, true).upper)}`,
      sentence: `You put ${R(vals.lump)} in today and ${R(vals.monthly)} a month${g.esc > 0 ? `, rising ${P(g.esc)} a year,` : ''} for ${yearsText(years)} until you retire at ${g.rage}, on ${R(vals.income)} a year of taxable income, at ${P(g.ret)} gross less ${P(g.fee, 2)} fees, with CPI at ${P(g.inf)}. The same rands go into every wrapper on the same dates; the RA refund is ${REFUND_LABEL[vals.refund]} and the RA is valued at ${g.rage} as a bracket.`,
      verdict: c.refusedLegs.length
        ? { tone: 'warn', text: `${c.refusedLegs.length} leg${c.refusedLegs.length === 1 ? '' : 's'} refused and the rest answered: ${c.refusedLegs.map((r) => WRAPPER_NAME[r.wrapper]).join(', ')}. The reason is in the table.` }
        : { tone: 'ok', text: 'Every leg answered on identical cash flows.' },
      notes,
      charts: [{
        type: 'line',
        caption: `Value by year, ${nom ? 'nominal' : 'in today\'s money'}`,
        desc: `Each wrapper's balance at the end of each year; the RA line is the fund before its exit at ${g.rage}, where it becomes a bracket of ${bracketText(...(c.legs[WRAPPER.RA] && !c.legs[WRAPPER.RA].refused ? [legValue(WRAPPER.RA, c.legs[WRAPPER.RA], nom).lower, legValue(WRAPPER.RA, c.legs[WRAPPER.RA], nom).upper] : [0, 0]))}.`,
        x: { values: xs, label: 'Year', format: 'int' },
        series,
        marks: [{ x: years, label: `retire at ${g.rage}: RA exit` }],
        zeroLine: true,
        yFormat: 'R',
      }],
      table: {
        caption: 'Show every wrapper side by side',
        columns: ['Wrapper', `After tax, ${nom ? 'nominal' : 'today\'s money'}`, 'Tax paid (today\'s money)', 'Fee drag (nominal)', 'Cash returned (RA spent)', 'Note'],
        rows,
      },
      sensitivity: sens,
      basis: basisOf(g, ['ret', 'inf', 'fee', 'esc', 'ret2'], [
        ['tax year', B.table.taxYear],
        ['shared gross return', c.sharedAssumptions.sameGrossReturn ? `yes, ${P(g.ret)} in every market wrapper` : 'no'],
        ['own-rate legs', c.sharedAssumptions.ownRateLegs.map((w) => WRAPPER_NAME[w]).join(', ') || 'none'],
        ['return mix', mixText(mix)],
        ['allowance share', P(vals.allowanceShare, 0)],
        ['CGT', CGT_LABEL[vals.cgtRealisation]],
        ['RA refund', REFUND_LABEL[vals.refund]],
        ['brackets', B.investTaxData.indexing.bracketsIndexedToCpi === 1 ? 'hold real value' : 'nominal'],
        ['plan year', 'equals the tax year'],
        ['timing', 'paid at the start of each month'],
      ]),
      assumptions: [
        taxYearRow(B.table),
        ...ledger(set, [
          ['cgt.inclusionRateIndividual'], ['dividends.withholdingRate'], ['interest.exemptionUnder65', F_ZAR],
          ['tfsa.annualLimit', F_ZAR], ['tfsa.lifetimeLimit', F_ZAR], ['s11f.annualCap', F_ZAR], ['s11f.percentageLimit'],
          ['lumpSum.retirement.taxFreeAmount', F_ZAR], ['retirement.raMinimumRetirementAge', F_INT],
          ['endowment.policyholderFundIncomeTaxRate'], ['endowment.feePerYear'], ['rates.repo'], ['rates.prime'],
          ['assumption.tax.bracketsIndexedToCpi', F_FLAG], ['assumption.tax.refundLagMonths', F_INT], ['assumption.allowances.shareAvailable'],
        ]),
      ],
      method: `One monthly integer-cent loop per wrapper: contributions land at the start of each month, the balance grows at the net-of-fee rate ((1 + g)(1 − f) − 1 annually, then converted to a monthly rate), the growth is split by the return mix, and each wrapper taxes its buckets its own way at each plan year end (plan year = tax year), settled in the year. The RA's s11F relief is the two-computation difference each year and lands ${vals.reliefTiming === RELIEF_TIMING.ANNUAL_REFUND ? `${B.investTaxData.settlement.refundLagMonths} months after year end` : 'monthly through PAYE'}; at ${g.rage} the savings third is cash through the retirement lump-sum table and the rest is annuitised, valued as a bracket. Today's money is the exact Fisher relation at CPI.`,
    };
  }),
};

function args_hasBond(vals) {
  return vals.bondBalance > 0;
}

/* ── ra-vs-discretionary ────────────────────────────────────────────────── */

const RA_VS_INPUTS = [
  { key: 'monthly', label: 'Monthly contribution', kind: 'money', dflt: 5000, step: 500, min: 0, suffix: 'the same gross amount into both' },
  { key: 'lump', label: 'Lump sum today', kind: 'money', dflt: 0, step: 10000, min: 0 },
  INCOME_INPUT,
  ...RA_INPUTS,
  {
    key: 'excess', label: 'Contributions above the s11F limit', kind: 'enum', dflt: EXCESS_TREATMENT.CARRY_FORWARD,
    options: [[EXCESS_TREATMENT.CARRY_FORWARD, 'Stay in the RA; the deduction carries forward'], [EXCESS_TREATMENT.DIVERT_TO_DISCRETIONARY, 'Go to the discretionary account instead']],
  },
  {
    key: 'retTaxMode', label: 'Post-retirement tax', kind: 'enum', dflt: TAX_BASIS.TABLES,
    options: [[TAX_BASIS.TABLES, 'From the tables, on my other retirement income'], [TAX_BASIS.FLAT, 'A flat rate I choose']],
  },
  { key: 'retTaxRate', label: 'Flat post-retirement tax rate', kind: 'pct', dflt: assumptionValue('assumption.retirement.postRetirementTaxRate'), dfltFrom: 'assumption.retirement.postRetirementTaxRate', step: 0.01, min: 0, max: 0.99, suffix: 'used when the post-retirement tax is flat, and for the break-even' },
  { key: 'priorLumpSums', label: 'Retirement or withdrawal lump sums already taken', kind: 'money', dflt: 0, step: 10000, min: 0, suffix: 'they consume the tax-free band' },
  ...MIX_INPUTS,
  ALLOWANCE_INPUT,
  CGT_INPUT,
];

const RA_VS_USES = ['ret', 'inf', 'fee', 'esc', 'age', 'rage', 'ret2', 'page'];

function raVsArgs(vals, g, mix, B) {
  const years = g.rage - g.age;
  const common = { plan: planOf(vals.lump, vals.monthly, years, g.esc), market: marketOf(g, mix), taxpayer: taxpayerOf(vals.income, g.age), allowances: sharesOf(vals.allowanceShare), cgtRealisation: vals.cgtRealisation, settlement: SETTLEMENT.IN_YEAR, taxData: B.taxData, investTaxData: B.investTaxData };
  const priors = { priorRetirementLumpSums: vals.priorLumpSums };
  const postRetirement = vals.retTaxMode === TAX_BASIS.FLAT
    ? { basis: TAX_BASIS.FLAT, rate: vals.retTaxRate }
    : exitOf(g, vals.retOtherIncome, 0).postRetirement;
  return { years, common, priors, postRetirement };
}

/** RA fund + exit + discretionary pot on one set of globals; the bracket difference in both monies. */
function raVsRun(vals, g, mix, B) {
  const { years, common, priors, postRetirement } = raVsArgs(vals, g, mix, B);
  // An RA has nothing to exempt or exclude and refuses allowances by design;
  // they reach the SIDE account only.
  const { allowances: _a, cgtRealisation: _c, ...raCommon } = common;
  const ra = retirementAnnuity({
    ...raCommon, refund: vals.refund, reliefTiming: vals.reliefTiming, excessTreatment: vals.excess,
    otherRetirementContributionsCents: toCents(vals.otherRetirement), employerMatchFraction: vals.match,
    sideAccount: { allowances: common.allowances, cgtRealisation: vals.cgtRealisation },
  });
  const exit = retirementExit({
    fundCents: ra.fund.closingCents, savingsComponentCents: ra.fund.savingsComponentCents, retirementComponentCents: ra.fund.retirementComponentCents,
    nonDeductedContributionsCents: ra.relief.nonDeductedContributionsCents, priors, cashElection: 'max', postRetirement,
    yearsToRetirement: years, ageAtExit: g.rage, inflation: g.inf, taxData: B.taxData, investTaxData: B.investTaxData,
  });
  const disc = discretionaryAccount(common);
  const sideReal = ra.sideAccount ? ra.sideAccount.afterTaxValueTodaysMoneyCents : 0;
  const sideNom = ra.sideAccount ? ra.sideAccount.afterTaxValueCents : 0;
  return {
    ra, exit, disc, years,
    raReal: { lower: exit.bracket.lowerAfterTaxCashOnlyTodaysMoneyCents + sideReal, upper: exit.bracket.upperWealthEquivalentTodaysMoneyCents + sideReal },
    raNom: { lower: exit.bracket.lowerAfterTaxCashOnlyCents + sideNom, upper: exit.bracket.upperWealthEquivalentCents + sideNom },
    discReal: disc.afterTaxValueTodaysMoneyCents,
    discNom: disc.afterTaxValueCents,
  };
}

function aheadText(diff) {
  return diff >= 0 ? 'ahead by' : 'behind by';
}

const raVsDiscretionary = {
  id: 'ra-vs-discretionary',
  group: GROUP,
  title: 'Is the tax deduction now worth the tax later?',
  question: 'If I put the same monthly amount into a retirement annuity instead of a discretionary portfolio, am I ahead at retirement once the RA\'s cash and annuity are taxed — and at what post-retirement tax rate does it stop being worth it?',
  synonyms: ['RA vs unit trust', 'is an RA worth it', 'retirement annuity tax benefit', 'RA break even', 'deduction now tax later', 'RA or ETF', 'section 11F worth it', 'post-retirement tax rate'],
  uses: RA_VS_USES,
  inputs: RA_VS_INPUTS,
  compute: guarded('The RA and the discretionary pot cannot be compared', RA_VS_INPUTS, RA_VS_USES, (vals, g, ctx) => {
    const bad = horizonCheck(g);
    if (bad) return bad;
    const mix = mixOf(vals);
    if (mix.refusal) return mix;
    const { set, fallback } = activeSet(ctx);
    const B = bundleFor(set);
    const nom = ctx.view === 'nom';
    const deflate = deflator(g.inf, g.rage - g.age);

    const r = raVsRun(vals, g, mix, B);
    const raV = nom ? r.raNom : r.raReal;
    const discV = nom ? r.discNom : r.discReal;
    const diffUpper = raV.upper - discV;
    const diffLower = raV.lower - discV;
    const diffUpperReal = r.raReal.upper - r.discReal;
    const diffUpperNom = r.raNom.upper - r.discNom;

    // The break-even post-retirement rate, on the flat basis, on the UPPER bracket.
    let breakEven;
    try {
      const { common, priors } = raVsArgs(vals, g, mix, B);
      breakEven = raBreakEven({
        ...common, ageNow: g.age, solveFor: 'postRetirementFlatRate',
        ra: { refund: vals.refund, reliefTiming: vals.reliefTiming, excessTreatment: vals.excess, otherRetirementContributionsCents: toCents(vals.otherRetirement), employerMatchFraction: vals.match, exit: { postRetirement: { basis: TAX_BASIS.FLAT, rate: vals.retTaxRate }, priors, cashElection: 'max' } },
      });
    } catch (err) {
      if (err instanceof TypeError || err instanceof ReferenceError) throw err;
      breakEven = { found: false, rate: null, reason: (err && (err.reason || err.message)) || 'no break-even could be solved' };
    }
    const breakEvenText = breakEven.found
      ? `Break-even flat post-retirement tax rate: ${P(breakEven.rate, 1)} (the RA's upper bracket equals the discretionary pot there)`
      : `No break-even in 0% to 60%: ${tidy(breakEven.reason).replace(/\.$/, '')}`;

    const years = r.years;
    const xs = [];
    for (let y = 1; y <= years; y++) xs.push(y);
    const raRows = r.ra.rows;
    const sideRows = r.ra.sideAccount ? r.ra.sideAccount.rows : null;
    const pick = (row) => (nom ? row.closingCents : row.closingTodaysMoneyCents);
    const series = [
      { key: 'ra', label: 'RA fund (before exit)' + (sideRows ? ' plus side account' : ''), values: xs.map((y) => (pick(raRows[y - 1]) + (sideRows ? pick(sideRows[y - 1]) : 0)) / 100), className: nom ? 'serie--nominal' : 'serie--real' },
      { key: 'disc', label: 'Discretionary, before deferred CGT', values: xs.map((y) => pick(r.disc.rows[y - 1]) / 100), className: 'serie--contrib' },
    ];

    const sens = randDeltas(sensitivity(g, (gg) => {
      const x = raVsRun(vals, gg, mix, B);
      return (nom ? x.raNom.upper - x.discNom : x.raReal.upper - x.discReal) / 100;
    }, [
      { key: 'ret', label: 'Return', step: 0.01 },
      { key: 'fee', label: 'Fees', step: 0.005, decimals: 2 },
    ], RAW), diffUpper / 100, (v) => (v >= 0 ? `RA ahead ${R(v)}` : `RA behind ${R(-v)}`));
    if (sens) sens.caption = 'The RA\'s lead (top of its bracket) if the return or the fee were different; deltas in rand because the lead can change sign.';

    const e = r.exit;
    const rows = exitRows(e, deflate, nom);
    if (r.ra.sideAccount) rows.push([`Side account (${REFUND_LABEL[vals.refund]}${vals.excess === EXCESS_TREATMENT.DIVERT_TO_DISCRETIONARY ? ', diverted excess' : ''}), after tax`, RfromCents(nom ? r.ra.sideAccount.afterTaxValueCents : r.ra.sideAccount.afterTaxValueTodaysMoneyCents)]);
    rows.push(['Discretionary pot, before deferred CGT', RfromCents(nom ? r.disc.closingCents : r.disc.closingTodaysMoneyCents)]);
    rows.push(['Deferred CGT if sold at retirement', RfromCents(nom ? r.disc.deferredCgtCents : deflate(r.disc.deferredCgtCents))]);
    rows.push(['Discretionary pot, after tax', RfromCents(discV)]);
    rows.push(['RA lead, lower bracket (cash only)', `${diffLower >= 0 ? '' : '−'}${RfromCents(Math.abs(diffLower))}`]);
    rows.push(['RA lead, upper bracket (cash plus PV of income)', `${diffUpper >= 0 ? '' : '−'}${RfromCents(Math.abs(diffUpper))}`]);

    const notes = [...fallbackNote(fallback)];
    notes.push({ tone: 'warn', text: `The RA is a bracket, never one number: counting the annuitised capital at nothing it is ${aheadText(diffLower)} ${RfromCents(Math.abs(diffLower))}; counting the compulsory income at its present value (an upper bound — no mortality, no annuity-pricing loading, no liquidity cost) it is ${aheadText(diffUpper)} ${RfromCents(Math.abs(diffUpper))}. The honest answer lies between.` });
    notes.push({ tone: 'info', text: `The deduction is the two-computation difference on your income each year (tax with and without the contribution), capped by ${P(assumptionValue('s11f.percentageLimit', set), 1)} of the greater of remuneration and taxable income and by ${R(assumptionValue('s11f.annualCap', set))}, after other retirement contributions. Excess ${vals.excess === EXCESS_TREATMENT.CARRY_FORWARD ? (B.investTaxData.s10c.exemptNonDeductedContributions === 1 ? 'carries forward and comes out tax-free at retirement if never deducted (s10C)' : 'carries forward; the s10C set-off is switched OFF in the assumptions, so undeducted contributions are taxed again on the way out') : 'goes to the discretionary account instead'}. Total relief: ${RfromCents(r.ra.relief.totalSavingTodaysMoneyCents)} in today's money, each year's relief deflated from its year end.` });
    notes.push({ tone: 'info', text: `The refund is ${REFUND_LABEL[vals.refund]}: ${vals.refund === REFUND.SPENT ? `${RfromCents(r.ra.refunds.returnedToInvestorTodaysMoneyCents)} left the comparison as cash returned (today's money at the month each refund lands, ${B.investTaxData.settlement.refundLagMonths} months after year end, which is why it is below the relief) — the RA COST less, it is not worth more` : vals.refund === REFUND.REINVEST_RA ? 'it is deductible again the year it is assessed, so the relief compounds until the cap binds' : 'it is taxed as discretionary money in a side account, and that account is counted with the RA'}.` });
    notes.push({ tone: 'info', text: `At ${g.rage} the savings component (${P(B.investTaxData.twoPot.savingsShare, 1)} of the fund) is cash through the retirement lump-sum table — the tax-free band is once per lifetime${vals.priorLumpSums > 0 ? `, less the ${R(vals.priorLumpSums)} you have already taken` : ''} — and the retirement component must buy an annuity taxed as income${vals.retTaxMode === TAX_BASIS.TABLES ? ` with ${R(vals.retOtherIncome)} of other income on this year's tables, age advancing, valued at the ${P(realFromNominal(g.ret2, g.inf), 2)} real post-retirement rate over ${g.page - g.rage} years` : ` at a flat ${P(vals.retTaxRate, 1)}`}. Effective rate applied: ${P(e.annuity.effectiveTaxRate, 1)}. That is a valuation convention, not a quote.` });
    if (vals.match > 0) notes.push({ tone: 'info', text: `An employer match of ${P(vals.match, 0)} on each contribution is added to the RA: a taxable fringe benefit that is deductible under s11F in the same breath, netting to zero while the cap does not bind — free money, which is why a matched RA wins by construction.` });
    notes.push({ tone: 'info', text: `${breakEvenText}. The break-even is solved on the upper bracket with a flat rate; the lower bracket does not move with the post-retirement rate.` });
    notes.push({ tone: 'info', text: `Both pots grow at the same ${P(g.ret)} gross less ${P(g.fee, 2)} fees; a Reg 28 mandate may return differently from an unconstrained one and this page does not model that. The RA is locked until ${B.investTaxData.retirement.raMinimumRetirementAge} and then annuitised; the discretionary pot is not. Liquidity is not priced.` });
    notes.push({ tone: 'info', text: `Interest exemption and CGT exclusion credited at ${P(vals.allowanceShare, 0)}${vals.allowanceShare === 0 ? ' (errs against the discretionary pot)' : ''}; CGT ${CGT_LABEL[vals.cgtRealisation]}.` });
    notes.push(EXIT_SCOPE_NOTE, WRAPPER_SCOPE_NOTE);
    notes.push({ tone: 'info', text: NOT_ADVICE });

    return {
      label: `At ${g.rage} the RA (top of its bracket) leaves you ${aheadText(diffUpper)}`,
      headline: RfromCents(Math.abs(diffUpper)),
      unit: `${nom ? 'nominal' : 'in today\'s money'}, after tax and fees, against the same money in a discretionary portfolio`,
      value: diffUpper / 100,
      secondary: `Cash-only bracket: ${aheadText(diffLower)} ${RfromCents(Math.abs(diffLower))} · RA ${bracketText(raV.lower, raV.upper)} vs discretionary ${RfromCents(discV)} · ${nom ? `${RfromCents(Math.abs(diffUpperReal))} in today's money` : `${RfromCents(Math.abs(diffUpperNom))} nominal`} · ${breakEven.found ? `break-even post-retirement rate ${P(breakEven.rate, 1)}` : 'no break-even in 0–60%'}`,
      sentence: `You put ${vals.lump > 0 ? `${R(vals.lump)} today and ` : ''}${R(vals.monthly)} a month${g.esc > 0 ? `, rising ${P(g.esc)} a year,` : ''} into either wrapper for ${yearsText(years)}, from age ${g.age} to ${g.rage}, on ${R(vals.income)} a year of taxable income. Same gross return ${P(g.ret)}, same fee ${P(g.fee, 2)}, CPI ${P(g.inf)}; the RA refund is ${REFUND_LABEL[vals.refund]}.`,
      verdict: {
        tone: diffLower >= 0 ? 'ok' : diffUpper >= 0 ? 'warn' : 'danger',
        text: diffLower >= 0
          ? 'The RA is ahead on both brackets: even with the annuitised capital counted at nothing it beats the discretionary pot.'
          : diffUpper >= 0
            ? 'The RA is ahead only if the compulsory income is worth its present value to you; on cash alone it is behind. Whether that income is worth that to you is the question this card cannot answer.'
            : 'The discretionary pot is ahead even at the top of the RA\'s bracket: the tax later outweighs the deduction now on these inputs.',
      },
      notes,
      charts: [{
        type: 'line',
        caption: `Both pots by year, ${nom ? 'nominal' : 'in today\'s money'}`,
        desc: `The RA fund before its exit and the discretionary pot before its deferred CGT; at ${g.rage} the RA becomes a bracket of ${bracketText(raV.lower, raV.upper)} and the discretionary pot ${RfromCents(discV)} after tax.`,
        x: { values: xs, label: 'Year', format: 'int' },
        series,
        marks: [{ x: years, label: `retire at ${g.rage}` }],
        zeroLine: true,
        yFormat: 'R',
      }],
      table: { caption: 'Show the exit decomposition beside the discretionary pot', columns: ['Item', nom ? 'Nominal at retirement' : 'Today\'s money'], rows, finalRow: rows.length - 1 },
      sensitivity: sens,
      basis: basisOf(g, ['ret', 'inf', 'fee', 'esc', 'ret2'], [
        ['tax year', B.table.taxYear],
        ['post-retirement tax', vals.retTaxMode === TAX_BASIS.FLAT ? `flat ${P(vals.retTaxRate, 1)}` : `tables, ${R(vals.retOtherIncome)} other income, effective ${P(e.annuity.effectiveTaxRate, 1)}`],
        ['RA refund', REFUND_LABEL[vals.refund]],
        ['return mix', mixText(mix)],
        ['allowance share', P(vals.allowanceShare, 0)],
        ['CGT', CGT_LABEL[vals.cgtRealisation]],
        ['brackets', B.investTaxData.indexing.bracketsIndexedToCpi === 1 ? 'hold real value' : 'nominal'],
      ]),
      assumptions: [
        taxYearRow(B.table),
        ...ledger(set, [
          ['s11f.percentageLimit'], ['s11f.annualCap', F_ZAR], ['lumpSum.retirement.taxFreeAmount', F_ZAR], ['retirement.deMinimisThreshold', F_ZAR],
          ['twoPot.savingsShareOfContributions'], ['retirement.raMinimumRetirementAge', F_INT], ['s10c.exemptNonDeductedContributions', F_FLAG],
          ['cgt.inclusionRateIndividual'], ['dividends.withholdingRate'], ['interest.exemptionUnder65', F_ZAR],
          ['assumption.retirement.postRetirementTaxRate'], ['assumption.tax.refundLagMonths', F_INT], ['assumption.tax.bracketsIndexedToCpi', F_FLAG],
        ]),
      ],
      method: `The same monthly integer-cent loop for both pots: contributions at the start of each month, growth at the net-of-fee rate split by the return mix, tax at each plan year end (plan year = tax year), settled in the year. RA: nothing taxed inside; s11F relief by the two-computation difference; exit at ${g.rage} through the retirement lump-sum table for the savings component and an annuity valued as the PV of its after-tax income, reported as a bracket. Discretionary: interest at the marginal rate above the credited exemption, local dividends net of withholding at source, REIT and foreign dividends per their rules, CGT ${CGT_LABEL[vals.cgtRealisation]}. Today's money by the exact Fisher relation at CPI.`,
    };
  }),
};

/* ── tfsa-vs-discretionary ──────────────────────────────────────────────── */

const TFSA_VS_INPUTS = [
  { key: 'monthly', label: 'Monthly contribution', kind: 'money', dflt: 3800, step: 100, min: 0, suffix: 'the annual limit divided by twelve is the most a TFSA takes without excess' },
  { key: 'lump', label: 'Lump sum now', kind: 'money', dflt: 0, step: 10000, min: 0 },
  { key: 'years', label: 'For how long', kind: 'num', dflt: 20, step: 1, min: 1, max: 60, suffix: 'years' },
  INCOME_INPUT,
  { key: 'tfsaUsedLifetime', label: 'Tax-free contributions to date', kind: 'money', dflt: 0, step: 10000, min: 0, suffix: 'lifetime, across every account' },
  { key: 'tfsaUsedThisYear', label: 'Contributed this tax year already', kind: 'money', dflt: 0, step: 1000, min: 0, suffix: 'part of the lifetime figure' },
  {
    key: 'excess', label: 'Contributions above the limits', kind: 'enum', dflt: TFSA_EXCESS.DIVERT_TO_DISCRETIONARY,
    options: [[TFSA_EXCESS.DIVERT_TO_DISCRETIONARY, 'Go to a discretionary account instead (same cash flows)'], [TFSA_EXCESS.REFUSE, 'Refuse: the comparison is not like-for-like']],
  },
  ...MIX_INPUTS,
  ALLOWANCE_INPUT,
  CGT_INPUT,
];

const TFSA_VS_USES = ['ret', 'inf', 'fee', 'esc', 'age'];

function tfsaVsRun(vals, g, mix, B, share) {
  const plan = planOf(vals.lump, vals.monthly, vals.years, g.esc);
  const market = marketOf(g, mix);
  const taxpayer = taxpayerOf(vals.income, g.age);
  const allowances = sharesOf(share);
  const common = { plan, market, taxpayer, settlement: SETTLEMENT.IN_YEAR, taxData: B.taxData, investTaxData: B.investTaxData };
  if (vals.tfsaUsedThisYear > vals.tfsaUsedLifetime) {
    return refuse('The two TFSA totals contradict', `Contributed this tax year (${R(vals.tfsaUsedThisYear)}) cannot exceed the lifetime total (${R(vals.tfsaUsedLifetime)}): this year's contributions are part of the lifetime figure.`);
  }
  const tfsa = tfsaAccount({
    ...common,
    priorContributions: { lifetimeCents: toCents(vals.tfsaUsedLifetime), thisTaxYearCents: toCents(vals.tfsaUsedThisYear) },
    excessTreatment: vals.excess,
    sideAccount: { taxpayer, allowances, cgtRealisation: vals.cgtRealisation },
  });
  const disc = discretionaryAccount({ ...common, allowances, cgtRealisation: vals.cgtRealisation });
  const sideNom = tfsa.sideAccount ? tfsa.sideAccount.afterTaxValueCents : 0;
  return {
    tfsa, disc,
    tfsaReal: tfsa.combinedAfterTaxValueTodaysMoneyCents,
    tfsaNom: tfsa.afterTaxValueCents + sideNom,
    discReal: disc.afterTaxValueTodaysMoneyCents,
    discNom: disc.afterTaxValueCents,
  };
}

const tfsaVsDiscretionary = {
  id: 'tfsa-vs-discretionary',
  group: GROUP,
  title: 'How much is the tax-free wrapper actually worth?',
  question: 'If I put the same amount into a tax-free savings account instead of an ordinary unit trust or ETF, how much more do I end up with in today\'s money — and when do I hit the lifetime limit?',
  synonyms: ['TFSA vs unit trust', 'tax free savings worth it', 'TFSA lifetime limit', 'tax-free vs ETF', 'lifetime contribution limit', 'tax free investment', 'TFSA calculator', 'tax saved by a TFSA'],
  uses: TFSA_VS_USES,
  inputs: TFSA_VS_INPUTS,
  compute: guarded('The TFSA and the discretionary pot cannot be compared', TFSA_VS_INPUTS, TFSA_VS_USES, (vals, g, ctx) => {
    const mix = mixOf(vals);
    if (mix.refusal) return mix;
    const { set, fallback } = activeSet(ctx);
    const B = bundleFor(set);
    const nom = ctx.view === 'nom';
    const r = tfsaVsRun(vals, g, mix, B, vals.allowanceShare);
    if (r.refusal) return r;
    const tfsaV = nom ? r.tfsaNom : r.tfsaReal;
    const discV = nom ? r.discNom : r.discReal;
    const diff = tfsaV - discV;
    const diffReal = r.tfsaReal - r.discReal;
    const diffNom = r.tfsaNom - r.discNom;

    // The after-tax annual returns, side by side, on the same mix and horizon.
    const common = { grossReturn: eff(g.ret), annualFee: g.fee, inflation: g.inf, returnMix: mix, taxpayer: taxpayerOf(vals.income, g.age), allowances: sharesOf(vals.allowanceShare), cgtRealisation: vals.cgtRealisation, termYears: vals.years, taxData: B.taxData, investTaxData: B.investTaxData };
    const rTfsa = afterTaxReturn({ ...common, wrapper: WRAPPER.TFSA });
    const rDisc = afterTaxReturn({ ...common, wrapper: WRAPPER.DISCRETIONARY });
    const returnsText = rTfsa.refused === null && rDisc.refused === null
      ? `${P(rTfsa.afterTaxAnnualEffectiveReal, 2)} vs ${P(rDisc.afterTaxAnnualEffectiveReal, 2)} a year real after fees and tax (${P(rTfsa.afterTaxAnnualEffectiveNominal, 2)} vs ${P(rDisc.afterTaxAnnualEffectiveNominal, 2)} nominal)`
      : 'after-tax returns not available';

    const xs = [];
    for (let y = 1; y <= vals.years; y++) xs.push(y);
    const pick = (row) => (nom ? row.closingCents : row.closingTodaysMoneyCents);
    const side = r.tfsa.sideAccount ? r.tfsa.sideAccount.rows : null;
    const series = [
      { key: 'tfsa', label: 'Tax-free account' + (side ? ' plus diverted excess' : ''), values: xs.map((y) => (pick(r.tfsa.rows[y - 1]) + (side ? pick(side[y - 1]) : 0)) / 100), className: nom ? 'serie--nominal' : 'serie--real' },
      { key: 'disc', label: 'Discretionary, before deferred CGT', values: xs.map((y) => pick(r.disc.rows[y - 1]) / 100), className: 'serie--contrib' },
    ];
    const capYear = r.tfsa.limits.yearLifetimeCapReached;
    const marks = capYear ? [{ x: capYear, label: `lifetime limit reached in year ${capYear}` }] : [];

    const t = r.disc.taxes;
    const segments = [
      { label: 'Tax on interest', value: t.interestCents / 100, tone: 'warn' },
      { label: 'Dividends withholding at source', value: t.dividendsWithholdingCents / 100, tone: 'warn' },
      { label: 'Tax on REIT and foreign dividends', value: (t.reitCents + t.foreignDividendsCents) / 100, tone: 'warn' },
      { label: vals.cgtRealisation === CGT_REALISATION.ANNUAL ? 'CGT, realised every year' : 'CGT deferred to the end', value: (t.cgtRealisedCents + t.deferredCgtCents) / 100, tone: 'danger' },
    ].filter((s) => s.value > 0);

    const sens = randDeltas(sensitivity(g, (gg) => {
      const x = tfsaVsRun(vals, gg, mix, B, vals.allowanceShare);
      return (nom ? x.tfsaNom - x.discNom : x.tfsaReal - x.discReal) / 100;
    }, [
      { key: 'ret', label: 'Return', step: 0.01 },
      { key: 'fee', label: 'Fees', step: 0.005, decimals: 2 },
    ], RAW), diff / 100, (v) => (v >= 0 ? R(v) : `−${R(-v)}`));
    if (sens) {
      let full = null;
      try { const x = tfsaVsRun(vals, g, mix, B, 1); full = (nom ? x.tfsaNom - x.discNom : x.tfsaReal - x.discReal) / 100; } catch { full = null; }
      sens.cells.push({ k: 'Allowance share 100%', v: isNum(full) ? (full >= 0 ? R(full) : `−${R(-full)}`) : '—', delta: isNum(full) ? (Math.round(Math.abs(full - diff / 100)) === 0 ? '± R0' : `${full > diff / 100 ? '▲' : '▼'} ${R(Math.abs(full - diff / 100))}`) : '', base: false });
      sens.caption = 'The TFSA\'s advantage if the return or the fee were different, and if the whole interest exemption and CGT exclusion were credited to the taxable account. Deltas in rand.';
    }

    const notes = [...fallbackNote(fallback)];
    if (r.tfsa.sideAccount) {
      notes.push({ tone: 'info', text: `${RfromCents(r.tfsa.diverted.totalCents)} of your contributions exceeded the annual or lifetime limit and was diverted to a discretionary side account with identical timing, so the cash flows match to the cent. The 40% penalty is never modelled as the wrapper's tax; this card compares wrappers, not over-contribution.` });
    }
    notes.push({ tone: 'info', text: capYear ? `The lifetime limit is reached in year ${capYear}; from then on every rand goes to the taxable side. Room is never restored: a withdrawal does not free up the limit, so this comparison makes none.` : `The lifetime limit is not reached in ${yearsText(vals.years)}; ${RfromCents(r.tfsa.limits.roomLeftAtEndCents)} of room is left at the end. Room is never restored by a withdrawal.` });
    notes.push({ tone: 'info', text: `Limits: the annual limit ${B.investTaxData.indexing.bracketsIndexedToCpi === 1 ? 'holds its real value under the indexing assumption' : 'is held nominal, so it buys less every year'}; the lifetime cap is held NOMINAL — it has not moved since 2015 while the annual limit has. The setting is in the assumptions.` });
    notes.push({ tone: 'info', text: `The discretionary pot is taxed on interest above the credited ${P(vals.allowanceShare, 0)} of the exemption, on local dividends at withholding at source, on REIT and foreign dividends at your marginal rate (the latter at the s10B(3) fraction), and on gains ${CGT_LABEL[vals.cgtRealisation]}. Nothing inside the TFSA is taxed and nothing on withdrawal; foreign withholding at source on foreign dividends is not modelled and counts against the TFSA.` });
    notes.push({ tone: 'info', text: 'Same gross return, same fee: the difference shown is tax and nothing else.' });
    notes.push(WRAPPER_SCOPE_NOTE);
    notes.push({ tone: 'info', text: NOT_ADVICE });

    const rows = [
      ['Tax-free account, after tax', RfromCents(nom ? r.tfsa.afterTaxValueCents : r.tfsa.afterTaxValueTodaysMoneyCents)],
    ];
    if (r.tfsa.sideAccount) rows.push(['Diverted excess in a discretionary side account, after tax', RfromCents(nom ? r.tfsa.sideAccount.afterTaxValueCents : r.tfsa.sideAccount.afterTaxValueTodaysMoneyCents)]);
    rows.push(['TFSA leg, combined', RfromCents(tfsaV)]);
    rows.push(['Discretionary pot, before deferred CGT', RfromCents(nom ? r.disc.closingCents : r.disc.closingTodaysMoneyCents)]);
    rows.push(['Discretionary pot, after tax', RfromCents(discV)]);
    rows.push(['Tax the discretionary pot paid, today\'s money', RfromCents(r.disc.taxes.totalTodaysMoneyCents)]);
    rows.push(['The tax-free wrapper is worth', `${diff >= 0 ? '' : '−'}${RfromCents(Math.abs(diff))}`]);

    return {
      label: diff >= 0 ? 'The tax-free wrapper is worth' : 'The tax-free wrapper is behind by',
      headline: RfromCents(Math.abs(diff)),
      unit: `${diff >= 0 ? 'more' : ''} ${nom ? 'nominal' : 'in today\'s money'} after ${yearsText(vals.years)}, after tax and fees`.replace(/^ /, ''),
      value: diff / 100,
      secondary: `${returnsText} · ${RfromCents(tfsaV)} vs ${RfromCents(discV)} · ${nom ? `${RfromCents(Math.abs(diffReal))} in today's money` : `${RfromCents(Math.abs(diffNom))} nominal`}`,
      sentence: `You put ${vals.lump > 0 ? `${R(vals.lump)} now and ` : ''}${R(vals.monthly)} a month${g.esc > 0 ? `, rising ${P(g.esc)} a year,` : ''} for ${yearsText(vals.years)} into either a tax-free savings account or an ordinary discretionary portfolio, on ${R(vals.income)} a year of taxable income at age ${g.age}, at ${P(g.ret)} gross less ${P(g.fee, 2)} fees, CPI ${P(g.inf)}.`,
      verdict: r.tfsa.sideAccount
        ? { tone: 'warn', text: `Part of this money never fits in a TFSA: ${RfromCents(r.tfsa.diverted.totalCents)} overflowed into the taxable side, which is why the advantage is smaller than the raw return gap suggests.` }
        : { tone: 'ok', text: 'Every rand fits inside the TFSA limits, so the whole difference is tax the taxable account paid.' },
      notes,
      charts: [
        {
          type: 'line',
          caption: `Both after-tax values by year, ${nom ? 'nominal' : 'in today\'s money'}`,
          desc: `The tax-free account${side ? ' with its diverted excess' : ''} against the discretionary pot before its deferred CGT${capYear ? `; the lifetime limit is reached in year ${capYear}` : ''}.`,
          x: { values: xs, label: 'Year', format: 'int' },
          series,
          marks,
          zeroLine: true,
          yFormat: 'R',
        },
        ...(segments.length >= 2 ? [{ type: 'split', caption: 'Where the discretionary pot\'s tax went (nominal)', segments }] : []),
      ],
      table: { caption: 'Show the two pots side by side', columns: ['Item', nom ? 'Nominal' : 'Today\'s money'], rows, finalRow: rows.length - 1 },
      sensitivity: sens,
      basis: basisOf(g, ['ret', 'inf', 'fee', 'esc'], [
        ['tax year', B.table.taxYear],
        ['return mix', mixText(mix)],
        ['allowance share', P(vals.allowanceShare, 0)],
        ['CGT', CGT_LABEL[vals.cgtRealisation]],
        ['excess', vals.excess === TFSA_EXCESS.REFUSE ? 'refused' : 'diverted to a side account'],
        ['lifetime cap', 'held nominal'],
      ]),
      assumptions: [
        taxYearRow(B.table),
        ...ledger(set, [
          ['tfsa.annualLimit', F_ZAR], ['tfsa.lifetimeLimit', F_ZAR], ['tfsa.penaltyRate'],
          ['cgt.inclusionRateIndividual'], ['cgt.annualExclusion', F_ZAR], ['dividends.withholdingRate'], ['dividends.foreign.includedFraction'],
          ['interest.exemptionUnder65', F_ZAR], ['interest.exemption65plus', F_ZAR], ['portfolio.foreignDividendShare'], ['portfolio.reitDividendShare'],
          ['assumption.tax.bracketsIndexedToCpi', F_FLAG],
        ]),
      ],
      method: 'One monthly integer-cent loop for both accounts: contributions at the start of each month, growth at the net-of-fee rate split by the return mix, tax at each plan year end (plan year = tax year), settled in the year. The TFSA checks each contribution against the annual and lifetime room and diverts or refuses the excess; nothing inside it is taxed. The discretionary pot taxes each bucket by the two-computation difference on your income. The after-tax returns are the CAGR of a unit lump over the same years; real by the exact Fisher relation.',
    };
  }),
};

/* ── after-tax-return ───────────────────────────────────────────────────── */

const ATR_INPUTS = [
  { key: 'years', label: 'Over how many years', kind: 'num', dflt: 10, step: 1, min: 1, max: 50, suffix: 'years; deferred CGT is a smaller annual drag over 20 than over 2' },
  INCOME_INPUT,
  ...MIX_INPUTS,
  ALLOWANCE_INPUT,
  CGT_INPUT,
  { key: 'depositSpread', label: 'Cash: deposit rate over the repo rate', kind: 'pct', dflt: assumptionValue('cash.fixedDepositSpreadOverRepo'), dfltFrom: 'cash.fixedDepositSpreadOverRepo', step: 0.25, min: -0.1, max: 0.2, suffix: 'percentage points; nominal, compounded monthly, as a bank quotes it' },
  { key: 'retOtherIncome', label: 'Other taxable income in retirement', kind: 'money', dflt: 0, step: 10000, min: 0, suffix: 'a year, today\'s money; the RA column needs an exit at the end of the term' },
];

const ATR_USES = ['ret', 'inf', 'fee', 'age', 'ret2', 'page'];

const afterTaxReturnCalc = {
  id: 'after-tax-return',
  group: GROUP,
  title: 'What does X% a year become after tax and fees in each wrapper?',
  question: 'If my investment earns this much before fees and tax, what do I actually keep each year in a retirement annuity, a tax-free account, a discretionary portfolio, an endowment and a cash deposit — in real terms?',
  synonyms: ['after tax return', 'real return after tax', 'net return', 'tax drag', 'fee drag', 'what do I actually keep', 'after fees and tax', 'effective return by wrapper'],
  uses: ATR_USES,
  inputs: ATR_INPUTS,
  compute: guarded('The after-tax returns cannot be worked out', ATR_INPUTS, ATR_USES, (vals, g, ctx) => {
    const mix = mixOf(vals);
    if (mix.refusal) return mix;
    const { set, fallback } = activeSet(ctx);
    const B = bundleFor(set);
    const ageAtEnd = g.age + vals.years;
    // The RA column values the annuity from the end of the term to the
    // plan-until age. No years there is a refusal of that column with the
    // reason, never a silently shortened horizon (an earlier version clamped
    // it to one year and said nothing).
    const horizon = g.page - ageAtEnd;
    const raHorizonRefusal = horizon >= 1 ? null : `The plan-until age (${g.page}) is not past the end of the term (age ${ageAtEnd}), so there are no years over which to value the RA's compulsory income. Raise the plan-until age in the assumptions bar, or shorten the term.`;
    const repo = assumptionValue('rates.repo', set);

    const runAll = (gg, share) => {
      const common = { grossReturn: eff(gg.ret), annualFee: gg.fee, inflation: gg.inf, returnMix: mix, taxpayer: taxpayerOf(vals.income, gg.age), allowances: sharesOf(share), cgtRealisation: vals.cgtRealisation, termYears: vals.years, taxData: B.taxData, investTaxData: B.investTaxData };
      return {
        [WRAPPER.DISCRETIONARY]: afterTaxReturn({ ...common, wrapper: WRAPPER.DISCRETIONARY }),
        [WRAPPER.TFSA]: afterTaxReturn({ ...common, wrapper: WRAPPER.TFSA }),
        [WRAPPER.RA]: raHorizonRefusal
          ? { wrapper: WRAPPER.RA, termYears: vals.years, refused: raHorizonRefusal, grossAnnualEffective: null, netOfFeeAnnualEffective: null, afterTaxAnnualEffectiveNominal: null, afterTaxAnnualEffectiveReal: null, taxDragAnnual: null, feeDragAnnual: null, isBracket: false }
          : afterTaxReturn({ ...common, wrapper: WRAPPER.RA, ageNow: gg.age, ra: { refund: REFUND.SPENT, reliefTiming: RELIEF_TIMING.ANNUAL_REFUND, excessTreatment: EXCESS_TREATMENT.CARRY_FORWARD, otherRetirementContributionsCents: 0, exit: { postRetirement: { basis: TAX_BASIS.TABLES, otherIncome: vals.retOtherIncome, age: ageAtEnd, horizonYears: horizon, realRate: realFromNominal(gg.ret2, gg.inf) }, priors: {}, cashElection: 'max' } } }),
        [WRAPPER.ENDOWMENT]: afterTaxReturn({ ...common, wrapper: WRAPPER.ENDOWMENT, annualFee: undefined }),
        [WRAPPER.CASH]: afterTaxReturn({ ...common, wrapper: WRAPPER.CASH, depositRate: nominalMonthly(repo + vals.depositSpread) }),
      };
    };
    const all = runAll(g, vals.allowanceShare);
    const disc = all[WRAPPER.DISCRETIONARY];
    if (disc.refused !== null) return refuse('The discretionary return cannot be worked out', tidy(disc.refused));
    const headlineRate = ctx.view === 'nom' ? disc.afterTaxAnnualEffectiveNominal : disc.afterTaxAnnualEffectiveReal;

    const pctOrDash = (v) => (isNum(v) ? P(v, 2) : '—');
    const pts = ptsText;
    const rangeText = (v, fmt) => (v && typeof v === 'object' ? `${fmt(v.lower)} to ${fmt(v.upper)}` : fmt(v));
    const rows = [];
    for (const w of [WRAPPER.RA, WRAPPER.TFSA, WRAPPER.DISCRETIONARY, WRAPPER.ENDOWMENT, WRAPPER.CASH]) {
      const r = all[w];
      if (r.refused !== null) {
        rows.push([WRAPPER_NAME[w], pctOrDash(r.grossAnnualEffective), pctOrDash(r.netOfFeeAnnualEffective), '—', '—', '—', '—', w === WRAPPER.RA && /minimum retirement age/.test(r.refused) ? `—, locked: ${tidy(r.refused)}` : tidy(r.refused)]);
        continue;
      }
      rows.push([
        WRAPPER_NAME[w] + (r.isBracket ? ' (bracket)' : ''),
        P(r.grossAnnualEffective, 2),
        P(r.netOfFeeAnnualEffective, 2),
        rangeText(r.afterTaxAnnualEffectiveNominal, (v) => P(v, 2)),
        rangeText(r.afterTaxAnnualEffectiveReal, (v) => P(v, 2)),
        rangeText(r.taxDragAnnual, pts),
        pts(r.feeDragAnnual),
        w === WRAPPER.CASH ? 'own quoted rate; no fee' : w === WRAPPER.ENDOWMENT ? 'own fee from the registry' : w === WRAPPER.TFSA ? 'lump held to the annual limit, inside the rules' : w === WRAPPER.RA ? `includes the exit at ${ageAtEnd}` : '',
      ]);
    }

    const feeDrag = disc.feeDragAnnual;
    const taxDrag = disc.taxDragAnnual;
    const inflationDrag = disc.afterTaxAnnualEffectiveNominal - disc.afterTaxAnnualEffectiveReal;
    const kept = disc.afterTaxAnnualEffectiveReal;
    const splitOk = [feeDrag, taxDrag, inflationDrag, kept].every((v) => isNum(v) && v >= 0);

    const sens = sensitivity(g, (gg) => {
      const x = runAll(gg, vals.allowanceShare)[WRAPPER.DISCRETIONARY];
      if (x.refused !== null) throw new Error(x.refused);
      return ctx.view === 'nom' ? x.afterTaxAnnualEffectiveNominal : x.afterTaxAnnualEffectiveReal;
    }, [
      { key: 'ret', label: 'Return', step: 0.01 },
      { key: 'fee', label: 'Fees', step: 0.005, decimals: 2 },
    ], (v) => P(v, 2));
    if (sens) sens.caption = 'The discretionary portfolio\'s after-tax return if the gross return or the fee were different.';

    const tfsa = all[WRAPPER.TFSA];
    const ra = all[WRAPPER.RA];
    const notes = [...fallbackNote(fallback)];
    notes.push({ tone: 'info', text: `A return after tax depends on the horizon: deferred CGT is a smaller annual drag over 20 years than over 2, so "${yearsText(vals.years)}" is not cosmetic, and the RA column is not defined at all without an exit.` });
    notes.push({ tone: ra.refused !== null ? 'warn' : 'info', text: ra.refused !== null ? `The RA column shows a dash: ${tidy(ra.refused)}` : `The RA column includes the retirement exit at ${ageAtEnd}: the savings component through the retirement lump-sum table and the rest annuitised, taxed with ${R(vals.retOtherIncome)} of other retirement income, valued over ${horizon} years at the ${P(realFromNominal(g.ret2, g.inf), 2)} real rate. It is a bracket — cash only, and cash plus the PV of the compulsory income — with the refund spent (the RA cost less, it is not worth more).` });
    notes.push({ tone: 'info', text: `The mix decides the tax: interest at your marginal rate above the credited ${P(vals.allowanceShare, 0)} of the exemption, local dividends at withholding, REIT and foreign dividends at your marginal rate, growth at CGT ${CGT_LABEL[vals.cgtRealisation]}. Change the mix and every column moves.` });
    notes.push({ tone: 'info', text: 'Real is the exact Fisher relation on the after-tax nominal, never nominal minus inflation. The endowment is taxed inside the policyholder fund at that fund\'s rate and carries the registry\'s own fee; cash earns its quoted rate with no fee.' });
    notes.push(WRAPPER_SCOPE_NOTE);
    notes.push({ tone: 'info', text: NOT_ADVICE });

    return {
      label: `${P(g.ret)} before fees and tax becomes`,
      headline: P(headlineRate, 2),
      unit: `a year, ${ctx.view === 'nom' ? 'nominal' : 'real'}, after fees and tax, in a discretionary portfolio over ${yearsText(vals.years)}`,
      value: headlineRate,
      secondary: `${ctx.view === 'nom' ? `${P(disc.afterTaxAnnualEffectiveReal, 2)} real` : `${P(disc.afterTaxAnnualEffectiveNominal, 2)} nominal`} · the TFSA keeps ${tfsa.refused === null ? P(ctx.view === 'nom' ? tfsa.afterTaxAnnualEffectiveNominal : tfsa.afterTaxAnnualEffectiveReal, 2) : '—'} · fees take ${pts(feeDrag)}, tax ${pts(taxDrag)}`,
      sentence: `You earn ${P(g.ret)} a year gross, pay ${P(g.fee, 2)} in fees, and are taxed on ${R(vals.income)} a year of income at age ${g.age}; CPI is ${P(g.inf)}. Each wrapper is run on a unit lump for ${yearsText(vals.years)} and the annual return that produces its after-tax value is solved.`,
      notes,
      charts: splitOk ? [{
        type: 'split',
        caption: `The ${P(g.ret)} gross return, in points a year (discretionary portfolio)`,
        segments: [
          { label: 'Fees', value: feeDrag * 100, tone: 'muted' },
          { label: 'Tax', value: taxDrag * 100, tone: 'warn' },
          { label: 'Inflation', value: inflationDrag * 100, tone: 'danger' },
          { label: 'Kept, real', value: kept * 100, tone: 'accent' },
        ],
      }] : [],
      table: { caption: 'Show every wrapper', columns: ['Wrapper', 'Gross', 'After fees', 'After tax, nominal', 'After tax, real', 'Tax drag', 'Fee drag', 'Note'], rows },
      sensitivity: sens,
      basis: basisOf(g, ['ret', 'inf', 'fee', 'ret2'], [
        ['tax year', B.table.taxYear],
        ['horizon', yearsText(vals.years)],
        ['return mix', mixText(mix)],
        ['allowance share', P(vals.allowanceShare, 0)],
        ['CGT', CGT_LABEL[vals.cgtRealisation]],
        ['cash rate', `${P(repo + vals.depositSpread, 2)} nominal monthly`],
      ]),
      assumptions: [
        taxYearRow(B.table),
        ...ledger(set, [
          ['cgt.inclusionRateIndividual'], ['cgt.annualExclusion', F_ZAR], ['dividends.withholdingRate'], ['interest.exemptionUnder65', F_ZAR],
          ['tfsa.annualLimit', F_ZAR], ['endowment.policyholderFundIncomeTaxRate'], ['endowment.cgtInclusionRate'], ['endowment.feePerYear'],
          ['retirement.raMinimumRetirementAge', F_INT], ['rates.repo'], ['cash.fixedDepositSpreadOverRepo'],
        ]),
      ],
      method: `Each wrapper is run on a R1 000 000 lump (the TFSA on its annual limit, so it stays inside the rules) with no contributions for ${yearsText(vals.years)}, and the after-tax return is the CAGR that turns the lump into the after-tax value — nominal first, then real by the exact Fisher relation. Fee drag is gross less net-of-fee; tax drag is net-of-fee less after-tax. The RA's after-tax value is its exit bracket, so its return is a bracket too.`,
    };
  }),
};

/* ── buy-to-let (shared with property-vs-portfolio) ─────────────────────── */

// Registry defaults that are fractions OF VALUE per year are converted to rand
// a month at t0 in the calculator (value x pct / 12) and the lib takes rands,
// so a user's actual rates bill can be typed in as the research asks; the
// gross yield becomes the month-one rent the same way.
const BTL_INPUTS = [
  { key: 'price', label: 'Purchase price', kind: 'money', dflt: 1500000, step: 50000, min: 1 },
  { key: 'depositPct', label: 'Deposit', kind: 'pct', dflt: assumptionValue('property.depositFraction'), dfltFrom: 'property.depositFraction', step: 0.05, min: 0, max: 1, suffix: 'of the price; 100% is a cash purchase' },
  {
    key: 'purchase', label: 'The seller charges', kind: 'enum', dflt: PURCHASE.TRANSFER_DUTY,
    options: [[PURCHASE.TRANSFER_DUTY, 'Transfer duty applies'], [PURCHASE.VAT_INCLUSIVE, 'VAT is in the price (developer or VAT vendor) — no transfer duty']],
  },
  {
    key: 'costsMode', label: 'Transfer and bond costs', kind: 'enum', dflt: 'schedule',
    options: [['schedule', 'From the deeds office tariff and the LSSA guideline'], ['typed', 'The amounts I enter below']],
  },
  { key: 'transferCosts', label: 'Transfer and conveyancing costs, if typed', kind: 'money', dflt: 45000, step: 5000, min: 0, suffix: 'used only when the costs are typed' },
  { key: 'bondCosts', label: 'Bond registration and initiation, if typed', kind: 'money', dflt: 40000, step: 5000, min: 0, suffix: 'used only when the costs are typed; must be 0 on a cash purchase' },
  { key: 'sundries', label: 'Sundry disbursements', kind: 'money', dflt: assumptionValue('property.transactionSundries'), dfltFrom: 'property.transactionSundries', step: 1000, min: 0, suffix: 'postage, petties, FICA, rates clearance; added to the schedule costs' },
  { key: 'vatOnInitiation', label: 'VAT is added to the bond initiation fee', kind: 'bool', dflt: true },
  { key: 'margin', label: 'Bond rate: prime plus', kind: 'pct', dflt: assumptionValue('property.bondSpreadOverPrime'), dfltFrom: 'property.bondSpreadOverPrime', step: 0.0025, min: -0.1, max: 0.4, suffix: 'percentage points; negative if below prime' },
  { key: 'bondYears', label: 'Bond term', kind: 'num', dflt: assumptionValue('property.bondTermYears'), dfltFrom: 'property.bondTermYears', step: 1, min: 1, max: 40, suffix: 'years' },
  { key: 'grossYield', label: 'Gross rental yield', kind: 'pct', dflt: assumptionValue('property.grossRentalYield'), dfltFrom: 'property.grossRentalYield', step: 0.005, min: 0, max: 1, suffix: 'a year\'s rent as a share of the price; the month-one rent is price x yield / 12' },
  { key: 'rentEsc', label: 'Rent escalation', kind: 'pct', dflt: assumptionValue('property.rentalEscalation'), dfltFrom: 'property.rentalEscalation', step: 0.005, min: -0.5, max: 1, suffix: 'a year' },
  { key: 'vacancy', label: 'Vacancy', kind: 'pct', dflt: assumptionValue('property.vacancyRate'), dfltFrom: 'property.vacancyRate', step: 0.01, min: 0, max: 0.99, suffix: 'of the rent, on average; an expected-value haircut on every month' },
  { key: 'maintenancePct', label: 'Maintenance and repairs', kind: 'pct', dflt: assumptionValue('property.maintenancePctOfValue'), dfltFrom: 'property.maintenancePctOfValue', step: 0.0025, min: 0, max: 0.2, suffix: 'of the value a year; converted to a share of rent collected' },
  { key: 'management', label: 'Managing agent', kind: 'pct', dflt: assumptionValue('property.managingAgentPctOfRent'), dfltFrom: 'property.managingAgentPctOfRent', step: 0.01, min: 0, max: 1, suffix: 'of rent collected; 0 if you manage it' },
  { key: 'vatOnManagement', label: 'VAT is added to the managing agent\'s fee', kind: 'bool', dflt: true },
  { key: 'levies', label: 'Levies', kind: 'money', dflt: assumptionValue('property.levyMonthly'), dfltFrom: 'property.levyMonthly', step: 250, min: 0, suffix: 'a month; 0 for a freehold' },
  { key: 'ratesPct', label: 'Municipal rates', kind: 'pct', dflt: assumptionValue('property.ratesPctOfValue'), dfltFrom: 'property.ratesPctOfValue', step: 0.001, min: 0, max: 0.1, suffix: 'of the value a year; converted to rand a month' },
  { key: 'insurancePct', label: 'Insurance', kind: 'pct', dflt: assumptionValue('property.insurancePctOfValue'), dfltFrom: 'property.insurancePctOfValue', step: 0.0005, min: 0, max: 0.1, suffix: 'of the value a year; converted to rand a month' },
  { key: 'growth', label: 'Property price growth', kind: 'pct', dflt: assumptionValue('property.capitalGrowth'), dfltFrom: 'property.capitalGrowth', step: 0.005, min: -0.5, max: 1, suffix: 'a year, effective, nominal; an unverified assumption' },
  { key: 'hold', label: 'Sell after', kind: 'num', dflt: 10, step: 1, min: 1, max: 40, suffix: 'years' },
  { key: 'commission', label: 'Agent\'s commission on sale', kind: 'pct', dflt: assumptionValue('property.agentCommissionOnSale'), dfltFrom: 'property.agentCommissionOnSale', step: 0.005, min: 0, max: 1, suffix: 'excluding VAT; VAT is added' },
  INCOME_INPUT,
  {
    key: 'losses', label: 'A rental loss', kind: 'enum', dflt: LOSS_TREATMENT.OFFSET,
    options: [
      [LOSS_TREATMENT.OFFSET, 'Reduces my other taxable income'],
      [LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED, 'Is ring-fenced (s20A) once the loss-year count is met'],
      [LOSS_TREATMENT.RING_FENCED_FROM_START, 'Is ring-fenced from the first loss year (a suspect trade)'],
    ],
  },
  {
    key: 'letTo', label: 'The property is let to', kind: 'enum', dflt: 'arms_length',
    options: [['arms_length', 'Tenants who are not relatives, all year'], ['relatives', 'A relative, or to non-relatives for less than half the year']],
  },
  { key: 'allowanceShare', label: 'Share of the CGT annual exclusion available at sale', kind: 'pct', dflt: assumptionValue('assumption.allowances.shareAvailable'), dfltFrom: 'assumption.allowances.shareAvailable', step: 0.25, min: 0, max: 1, suffix: '0% credits nothing; it is per taxpayer per year' },
];

const BTL_USES = ['inf', 'age'];

/**
 * The lib's input from the card's inputs: rands to cents, fractions of value
 * to rand a month at t0, the bond at prime plus the margin (tagged
 * nominal-monthly, as a bank quotes it), the NCA service fee cap as the
 * monthly service fee, costs from the schedules unless typed.
 */
function btlInputOf(vals, g, B, set, over = {}) {
  const priceCents = toCents(vals.price);
  const depositCents = roundCents(priceCents * vals.depositPct);
  const geared = depositCents < priceCents;
  const grossYield = over.grossYield != null ? over.grossYield : vals.grossYield;
  const growth = over.growth != null ? over.growth : vals.growth;
  const margin = over.margin != null ? over.margin : vals.margin;
  const rentMonthlyCents = roundCents((priceCents * grossYield) / 12);
  const rentCollectedYearCents = rentMonthlyCents * 12 * (1 - vals.vacancy);
  const maintenanceYearCents = priceCents * vals.maintenancePct;
  let maintenanceFractionOfRent = 0;
  if (maintenanceYearCents > 0) {
    if (rentCollectedYearCents <= 0) return refuse('Maintenance with no rent', 'Maintenance is a share of rent collected in this model, and with no rent there is nothing to take it from. Enter a gross yield above zero or set maintenance to 0.');
    maintenanceFractionOfRent = maintenanceYearCents / rentCollectedYearCents;
    if (maintenanceFractionOfRent > 1) return refuse('Maintenance exceeds the rent', `Maintenance at ${P(vals.maintenancePct, 2)} of the value is ${RfromCents(roundCents(maintenanceYearCents))} a year, more than the ${RfromCents(roundCents(rentCollectedYearCents))} of rent collected. The model takes maintenance as a share of rent; raise the yield or lower the maintenance.`);
  }
  const prime = assumptionValue('rates.prime', set);
  const j = prime + margin;
  if (geared && j < 0) return refuse('A negative bond rate', `Prime (${P(prime)}) with your margin is ${P(j)}, a negative rate. No lender charges it.`);
  let transferCostsCents;
  let bondCostsCents;
  let costsBreakdown = null;
  if (vals.costsMode === 'schedule') {
    const tc = transactionCosts({ priceCents, bondPrincipalCents: priceCents - depositCents, sundriesCents: toCents(vals.sundries), vatOnInitiationFee: vals.vatOnInitiation, propertyTaxData: B.propertyTaxData });
    transferCostsCents = tc.transferCostsCents;
    bondCostsCents = tc.bondCostsCents;
    costsBreakdown = tc;
  } else {
    transferCostsCents = toCents(vals.transferCosts);
    bondCostsCents = toCents(vals.bondCosts);
  }
  const input = {
    priceCents, depositCents, purchaseType: vals.purchase, transferCostsCents, bondCostsCents, improvementsCents: 0,
    bond: geared ? { annualRate: nominalMonthly(j), termYears: vals.bondYears } : null,
    serviceFeeMonthlyCents: geared ? toCents(assumptionValue('nca.monthlyServiceFeeCap', set)) : 0,
    rent: { monthlyCents: rentMonthlyCents, escalation: vals.rentEsc, vacancyFraction: vals.vacancy },
    costs: {
      maintenanceFractionOfRent, managementFractionOfRent: vals.management, vatOnManagement: vals.vatOnManagement,
      leviesMonthlyCents: toCents(vals.levies), ratesMonthlyCents: roundCents((priceCents * vals.ratesPct) / 12), insuranceMonthlyCents: roundCents((priceCents * vals.insurancePct) / 12),
      escalation: g.inf,
    },
    growth: eff(growth), holdYears: vals.hold,
    sale: { agentCommissionFraction: vals.commission, vatOnCommission: true, otherSellingCostsCents: 0 },
    lossTreatment: vals.losses,
    letting: vals.letTo === 'relatives' ? { unrelatedUseShare: 0, unrelatedUseShareOfYear: 1 } : { unrelatedUseShare: 1, unrelatedUseShareOfYear: 1 },
    allowances: { cgtExclusionShare: vals.allowanceShare },
    taxpayer: taxpayerOf(vals.income, g.age),
    settlement: SETTLEMENT.IN_YEAR, inflation: g.inf, taxData: B.taxData, propertyTaxData: B.propertyTaxData,
  };
  return { input, geared, j, prime, margin, costsBreakdown, rentMonthlyCents, maintenanceFractionOfRent };
}

/** A strip of what-ifs over the card's OWN inputs (not globals), so the cells carry no `set`. */
function localStrip(baseLabel, base, cases, fmt, caption) {
  if (!isNum(base)) return null;
  const cells = [{ k: baseLabel, v: fmt(base), delta: '', base: true }];
  for (const [label, fn, set] of cases) {
    let v = null;
    try { v = fn(); } catch { v = null; }
    const ok = isNum(v);
    const cell = { k: label, v: ok ? fmt(v) : '—', delta: ok && base !== 0 ? signedPct((v - base) / Math.abs(base)) : '', base: false };
    if (set) cell.set = set;
    cells.push(cell);
  }
  return { cells, caption };
}

const LOSS_LABEL = { [LOSS_TREATMENT.OFFSET]: 'offset against other income', [LOSS_TREATMENT.RING_FENCED_WHEN_TRIGGERED]: 'ring-fenced once the s20A count is met', [LOSS_TREATMENT.RING_FENCED_FROM_START]: 'ring-fenced from the first loss year' };

function propertyLedger(set, geared) {
  return ledger(set, [
    ['transferDuty.zeroBandTop', F_ZAR], ['cgt.inclusionRateIndividual'], ['cgt.annualExclusion', F_ZAR], ['vat.standardRate'],
    ['rates.prime'], ['rates.repo'], ['nca.mortgageMaxSpreadOverRepo'], ...(geared ? [['nca.monthlyServiceFeeCap', F_ZAR], ['nca.bondInitiationFeeCap', F_ZAR]] : []),
    ['deeds.lodgementFee', F_ZAR], ['conveyancing.feesAreGuidelineOnly', F_FLAG],
    ['s20a.lossYearsRequired', F_INT], ['s20a.lossWindowYears', F_INT], ['s20a.topBracketIncomeGate', F_FLAG],
    ['property.grossRentalYield'], ['property.capitalGrowth'], ['property.rentalEscalation'], ['property.vacancyRate'],
    ['property.maintenancePctOfValue'], ['property.ratesPctOfValue'], ['property.insurancePctOfValue'], ['property.managingAgentPctOfRent'], ['property.agentCommissionOnSale'],
    ['assumption.tax.bracketsIndexedToCpi', F_FLAG],
  ]);
}

function propertyBasis(g, uses, vals, built, B, extra) {
  return basisOf(g, uses, [
    ['tax year', B.table.taxYear],
    ['bond', built.geared ? `${P(built.j)} nominal monthly (prime ${P(built.prime)} ${built.margin >= 0 ? 'plus' : 'minus'} ${P(Math.abs(built.margin))}) over ${vals.bondYears} years` : 'none, a cash purchase'],
    ['rent', `${RfromCents(built.rentMonthlyCents)} a month (${P(vals.grossYield, 2)} gross yield), rising ${P(vals.rentEsc)} a year`],
    ['costs', `escalate at CPI ${P(g.inf)}`],
    ['growth', `${P(vals.growth)} a year`],
    ['hold', yearsText(vals.hold)],
    ['losses', LOSS_LABEL[vals.losses]],
    ['CGT exclusion share', P(vals.allowanceShare, 0)],
    ['brackets', B.investTaxData.indexing.bracketsIndexedToCpi === 1 ? 'hold real value' : 'nominal'],
    ...(extra || []),
  ]);
}

function propertyNotes(p, vals, built, fallback) {
  const notes = [...fallbackNote(fallback)];
  notes.push({ tone: 'info', text: `Acquisition: ${RfromCents(p.acquisition.depositCents)} deposit + ${RfromCents(p.acquisition.dutyCents)} transfer duty + ${RfromCents(p.acquisition.transferCostsCents)} transfer costs + ${RfromCents(p.acquisition.bondCostsCents)} bond costs = ${RfromCents(p.acquisition.cashAtPurchaseCents)} cash at purchase; loan-to-value ${P(p.acquisition.loanToValue, 0)}. Base cost for CGT is price + duty + transfer costs; bond costs are finance costs and are not in it.${built.costsBreakdown ? ' The attorney fees are the LSSA guideline (a recommendation, not a tariff); the deeds office fees, the lodgement fee and the NCA initiation cap are regulated.' : ''}` });
  notes.push({ tone: 'info', text: `Only bond INTEREST is deductible, never the capital portion; the interest is the same cent-exact level-monthly schedule the debt calculators use (the bank accrues daily, which costs slightly more). The regulated monthly bond service fee is deducted too.` });
  notes.push({ tone: 'info', text: `Rental tax is the two-computation difference on your income each year, age advancing. A loss is ${LOSS_LABEL[vals.losses]}: ${vals.losses === LOSS_TREATMENT.OFFSET ? 'the refund shows as negative tax; where SARS could ring-fence it the card warns that the offset relies on the s20A(3) escape' : 'it carries forward against later rental profit from this property only, and any loss unused at sale is reported and not credited'}. The s20A top-bracket gate is unverified law and is named where it applies.` });
  notes.push({ tone: 'info', text: `Vacancy is an average haircut on every month's rent, not a modelled empty month. Maintenance (${P(built.maintenanceFractionOfRent, 1)} of rent collected, from ${P(vals.maintenancePct, 2)} of the value) and the agent's fee follow the rent; levies, rates and insurance escalate at CPI, not at the rent escalation.` });
  notes.push({ tone: 'info', text: `At sale: agent's commission plus VAT, the bond balance settled, and CGT on the gain after selling costs less the credited share of the annual exclusion, stacked on that year's rental result. There is no primary-residence exclusion on a property you let; the owner-occupied question belongs to the sibling project.` });
  notes.push({ tone: 'warn', text: `The sale price is growth arithmetic on an unverified ${P(vals.growth)} assumption, not a valuation; the yield and the growth dominate the answer more than every tax item combined. Nothing here knows what the property will sell for.` });
  notes.push(...libNotes(p.warnings, 'warn'));
  return notes;
}

const buyToLetCalc = {
  id: 'buy-to-let',
  group: GROUP,
  title: 'What does a rental property return after tax?',
  question: 'If I buy this property with this deposit and bond, let it out, pay the costs and the tax, and sell after this many years — what is my after-tax return on the cash I actually put in, and what am I left with in today\'s money?',
  synonyms: ['buy to let', 'rental property return', 'property investment', 'rental yield after tax', 'IRR on property', 'transfer duty', 'geared property', 'landlord tax', 'section 20A', 'flat as an investment'],
  uses: BTL_USES,
  inputs: BTL_INPUTS,
  compute: guarded('This property cannot be priced', BTL_INPUTS, BTL_USES, (vals, g, ctx) => {
    const { set, fallback } = activeSet(ctx);
    const B = bundleFor(set);
    const built = btlInputOf(vals, g, B, set);
    if (built.refusal) return built;
    const nom = ctx.view === 'nom';
    const p = buyToLet(built.input);
    const irrOk = p.irr.realAnnualEffective !== null;
    const equity = nom ? p.terminalEquity.nominalCents : p.terminalEquity.todaysMoneyCents;

    const rows = p.years.map((y) => [
      String(y.year), RfromCents(y.rentCollectedCents), RfromCents(y.maintenanceCents + y.managementCents + y.managementVatCents + y.leviesCents + y.ratesCents + y.insuranceCents + y.serviceFeeCents),
      RfromCents(y.interestCents), RfromCents(y.taxableBeforeCarryCents), RfromCents(y.taxAssessedCents), RfromCents(y.cashAfterTaxCents),
      RfromCents(y.propertyValueCents), RfromCents(y.bondBalanceCents), RfromCents(y.equityCents),
    ]);
    const s = p.sale;
    rows.push([`Sale, year ${vals.hold}`, '', RfromCents(s.sellingCostsCents), '', RfromCents(s.cgt.capitalGainCents), RfromCents(s.cgt.taxCents), RfromCents(s.netProceedsCents), RfromCents(s.priceCents), RfromCents(s.bondSettledCents), RfromCents(s.netProceedsCents)]);

    const y1 = p.years[0];
    const segments = [
      { label: 'Bond interest', value: y1.interestCents / 100, tone: 'warn' },
      { label: 'Capital repaid', value: y1.capitalRepaidCents / 100, tone: 'muted' },
      { label: 'Levies, rates, insurance, service fee', value: (y1.leviesCents + y1.ratesCents + y1.insuranceCents + y1.serviceFeeCents) / 100, tone: 'muted' },
      { label: 'Maintenance and agent', value: (y1.maintenanceCents + y1.managementCents + y1.managementVatCents) / 100, tone: 'muted' },
      { label: 'Vacancy', value: y1.vacancyHaircutCents / 100, tone: 'danger' },
      { label: y1.taxAssessedCents >= 0 ? 'Tax' : 'Tax refund (a loss offset)', value: Math.abs(y1.taxAssessedCents) / 100, tone: 'warn' },
      { label: y1.cashAfterTaxCents >= 0 ? 'Cash to you' : 'Shortfall you fund', value: Math.abs(y1.cashAfterTaxCents) / 100, tone: y1.cashAfterTaxCents >= 0 ? 'accent' : 'danger' },
    ].filter((x) => x.value > 0);

    const xs = p.years.map((y) => y.year);
    const headlineOf = (over) => {
      const b = btlInputOf(vals, g, B, set, over);
      if (b.refusal) return null;
      const r = buyToLet(b.input);
      return irrOk ? r.irr.realAnnualEffective : (nom ? r.terminalEquity.nominalCents : r.terminalEquity.todaysMoneyCents) / 100;
    };
    const fmt = irrOk ? (v) => P(v, 2) : (v) => R(v);
    const sens = localStrip('As entered', irrOk ? p.irr.realAnnualEffective : equity / 100, [
      ...(built.geared ? [
        [`Bond rate ${P(built.j - 0.01)}`, () => headlineOf({ margin: vals.margin - 0.01 })],
        [`Bond rate ${P(built.j + 0.01)}`, () => headlineOf({ margin: vals.margin + 0.01 })],
        [`Bond rate ${P(built.j + 0.02)}`, () => headlineOf({ margin: vals.margin + 0.02 })],
      ] : []),
      [`Growth ${P(vals.growth - 0.01)}`, () => headlineOf({ growth: vals.growth - 0.01 })],
      [`Growth ${P(vals.growth + 0.01)}`, () => headlineOf({ growth: vals.growth + 0.01 })],
    ], fmt, 'Almost every SA bond is prime-linked, so the rate you have today is not the rate you will have in year eight; and the growth is an unverified assumption. A dash means that case has no single IRR.');

    const notes = propertyNotes(p, vals, built, fallback);
    if (!irrOk) notes.unshift({ tone: 'warn', text: `No single after-tax return exists for these cash flows: ${tidy(p.irr.refusalReason)} The headline is what you walk away with instead.` });
    notes.push({ tone: 'info', text: `Gearing: the unlevered twin (the same property bought for cash) returns ${p.unlevered.irrRealAnnualEffective === null ? 'no single rate' : `${P(p.unlevered.irrRealAnnualEffective, 2)} real`} against ${irrOk ? `${P(p.irr.realAnnualEffective, 2)} geared` : 'no single geared rate'}; leverage is what makes the difference, and it cuts both ways — see the price-fall stress on the property-vs-portfolio page. Equity multiple ${p.gearing.equityMultiple === null ? '—' : p.gearing.equityMultiple.toFixed(2)} on the cash at purchase plus ${RfromCents(p.totals.fundedShortfallsCents)} of funded shortfalls.` });
    notes.push({ tone: 'info', text: 'No maintenance shock, no non-paying tenant, no special levy and no rate rise is modelled; every one of them is real and every one cuts the answer. Not a valuation, not a forecast, not advice.' });

    return {
      label: irrOk ? 'Your after-tax return on the cash you put in' : 'What you walk away with',
      headline: irrOk ? P(nom ? p.irr.nominalAnnualEffective : p.irr.realAnnualEffective, 2) : RfromCents(equity),
      unit: irrOk
        ? `a year, ${nom ? 'nominal' : 'real'}, after tax, on ${RfromCents(p.acquisition.cashAtPurchaseCents)} at purchase plus every month's shortfall`
        : `${nom ? 'nominal' : 'in today\'s money'} after ${yearsText(vals.hold)}, after the bond, the agent and CGT`,
      value: irrOk ? (nom ? p.irr.nominalAnnualEffective : p.irr.realAnnualEffective) : equity / 100,
      secondary: irrOk
        ? `${P(nom ? p.irr.realAnnualEffective : p.irr.nominalAnnualEffective, 2)} ${nom ? 'real' : 'nominal'} · you walk away with ${both(ctx, p.terminalEquity.todaysMoneyCents, p.terminalEquity.nominalCents)} after the bond, agent and CGT · unlevered ${p.unlevered.irrRealAnnualEffective === null ? '—' : P(p.unlevered.irrRealAnnualEffective, 2)} real`
        : `${both(ctx, p.terminalEquity.todaysMoneyCents, p.terminalEquity.nominalCents)} · cash in ${RfromCents(p.totals.cashInCents)}, rental tax ${RfromCents(p.totals.rentalTaxCents)}, CGT ${RfromCents(p.totals.cgtCents)}`,
      sentence: `You buy for ${R(vals.price)} with a ${P(vals.depositPct, 0)} deposit${built.geared ? `, a bond at ${P(built.j)} over ${vals.bondYears} years` : ' in cash'}, let it at ${RfromCents(built.rentMonthlyCents)} a month rising ${P(vals.rentEsc)} a year with ${P(vals.vacancy, 0)} vacancy, and sell after ${yearsText(vals.hold)} at ${P(vals.growth)} growth, on ${R(vals.income)} a year of taxable income at age ${g.age}. Costs escalate at ${P(g.inf)} CPI.`,
      verdict: irrOk
        ? { tone: p.irr.realAnnualEffective >= 0 ? 'ok' : 'danger', text: `${P(p.irr.realAnnualEffective, 2)} real after tax on your own cash, ${p.irr.realAnnualEffective >= 0 ? 'a positive' : 'a NEGATIVE'} real return on these assumptions; ${p.totals.fundedShortfallsCents > 0 ? `you fund ${RfromCents(p.totals.fundedShortfallsCents)} of shortfalls along the way` : 'the rent covers the costs every year'}.` }
        : { tone: 'warn', text: `The cash flows change sign more than once, so no single rate describes them; the terminal equity of ${RfromCents(equity)} stands on its own.` },
      notes,
      charts: [
        {
          type: 'line',
          caption: 'Value, bond and equity by year, nominal',
          desc: `The property's value, the bond balance and the equity between them at each year end; equity ends at ${RfromCents(p.years[p.years.length - 1].equityCents)} before selling costs and CGT.`,
          x: { values: xs, label: 'Year', format: 'int' },
          series: [
            { key: 'value', label: 'Property value', values: p.years.map((y) => y.propertyValueCents / 100), className: 'serie--nominal' },
            { key: 'bond', label: 'Bond balance', values: p.years.map((y) => y.bondBalanceCents / 100), className: 'serie--contrib' },
            { key: 'equity', label: 'Equity', values: p.years.map((y) => y.equityCents / 100), className: 'serie--real' },
          ],
          zeroLine: true,
          yFormat: 'R',
        },
        ...(segments.length >= 2 ? [{ type: 'split', caption: `Where year-one rent of ${RfromCents(y1.rentGrossCents)} goes`, segments }] : []),
      ],
      table: {
        caption: 'Show every year and the sale',
        columns: ['Year', 'Rent collected', 'Expenses', 'Bond interest', 'Taxable rental', 'Tax', 'Cash after tax', 'Value', 'Bond balance', 'Equity'],
        rows,
        finalRow: rows.length - 1,
      },
      sensitivity: sens,
      basis: propertyBasis(g, ['inf'], vals, built, B, [['IRR', irrOk ? `monthly flows, ${p.irr.uniquenessBasis}` : 'none']]),
      assumptions: [taxYearRow(B.table), ...propertyLedger(set, built.geared)],
      method: 'A monthly integer-cent loop: rent less vacancy, maintenance and the agent as shares of rent collected, levies, rates and insurance stepping at CPI, the bond instalment from the cent-exact schedule with its interest the deductible line and the regulated service fee, tax per plan year (plan year = tax year) by the two-computation difference on your income, settled in the year, CGT at sale stacked on that year. The IRR is solved on the monthly flows and annualised, reported only where one root is proven; real by the exact Fisher relation.',
    };
  }),
};

/* ── property-vs-portfolio ──────────────────────────────────────────────── */

const PVP_INPUTS = [
  ...BTL_INPUTS.filter((i) => i.key !== 'allowanceShare'),
  ...MIX_INPUTS,
  { ...ALLOWANCE_INPUT, label: 'Share of the interest exemption and CGT exclusion the portfolio (and the sale) may use' },
  CGT_INPUT,
  { key: 'priceFall', label: 'Stress: the property sells for this much less', kind: 'pct', dflt: assumptionValue('assumption.property.priceFallStress'), dfltFrom: 'assumption.property.priceFallStress', step: 0.05, min: 0, max: 0.9, suffix: 'the table also shows twice this' },
  { key: 'rateShock', label: 'Stress: the bond rate rises by', kind: 'pct', dflt: 0.02, step: 0.005, min: 0, max: 0.2, suffix: 'percentage points, for the whole hold' },
];

const PVP_USES = ['ret', 'fee', 'inf', 'age'];

const propertyVsPortfolioCalc = {
  id: 'property-vs-portfolio',
  group: GROUP,
  title: 'Geared property or an ungeared portfolio, with the same rands?',
  question: 'If I put the deposit and costs, and every month\'s shortfall, into an ordinary investment portfolio instead of a rental property — and take out the same cash the property would have paid me — which leaves me with more after tax in today\'s money, and what does a price fall do to the property?',
  synonyms: ['property vs shares', 'property or unit trust', 'buy to let vs ETF', 'gearing', 'leverage', 'price fall', 'rental property vs portfolio', 'property vs stock market', 'negative equity'],
  uses: PVP_USES,
  inputs: PVP_INPUTS,
  compute: guarded('The property and the portfolio cannot be compared', PVP_INPUTS, PVP_USES, (vals, g, ctx) => {
    const mix = mixOf(vals);
    if (mix.refusal) return mix;
    const { set, fallback } = activeSet(ctx);
    const B = bundleFor(set);
    const nom = ctx.view === 'nom';

    // `lean` reruns for the strip skip the grid and the rate stress: the
    // headline difference is all a what-if cell needs.
    const run = (gg, over, lean = false) => {
      const built = btlInputOf(vals, gg, B, set, over);
      if (built.refusal) return built;
      // The mirrored portfolio: every rand the property needs arrives as a
      // lump that month; every rand it pays out leaves as a withdrawal.
      const portfolioLeg = (flows) => {
        const extraLumps = [];
        const withdrawals = [];
        for (let m = 1; m < flows.length; m++) {
          if (flows[m] < 0) extraLumps.push({ month: m, cents: -flows[m] });
          else if (flows[m] > 0) withdrawals.push({ month: m, cents: flows[m] });
        }
        const d = discretionaryAccount({
          plan: { openingCents: -flows[0], contributionCents: 0, cashflow: CASHFLOW.LEVEL_NOMINAL, timing: TIMING.ARREAR, termYears: vals.hold, extraLumps, withdrawals },
          market: marketOf(gg, mix), taxpayer: taxpayerOf(vals.income, gg.age), allowances: sharesOf(vals.allowanceShare), cgtRealisation: vals.cgtRealisation,
          settlement: SETTLEMENT.IN_YEAR, taxData: B.taxData, investTaxData: B.investTaxData,
        });
        return {
          terminalTodaysMoneyCents: d.afterTaxValueTodaysMoneyCents, terminalNominalCents: d.afterTaxValueCents,
          openingCents: -flows[0], contributionsCents: extraLumps.reduce((a, l) => a + l.cents, 0), withdrawalsCents: withdrawals.reduce((a, w) => a + w.cents, 0),
          rows: d.rows, taxes: d.taxes,
        };
      };
      const fall = vals.priceFall;
      const falls = [...new Set([fall, Math.min(2 * fall, 0.95)])];
      const r = propertyVsPortfolio({
        ...built.input, portfolioLeg,
        stress: { priceFallFractions: lean ? [fall] : falls, bondRateShock: built.geared && !lean ? vals.rateShock : 0 },
        sensitivity: lean ? { yieldSteps: [0], growthSteps: [0] } : {},
      });
      return { r, built };
    };
    const base = run(g);
    if (base.refusal) return base;
    const { r, built } = base;
    const p = r.property;
    const cmp = r.comparison;
    const propV = nom ? p.terminalEquity.nominalCents : cmp.propertyTerminalTodaysMoneyCents;
    const portV = nom ? r.portfolio.terminalNominalCents : cmp.portfolioTerminalTodaysMoneyCents;
    const diff = propV - portV;
    const diffReal = cmp.differenceTodaysMoneyCents;
    const diffNom = p.terminalEquity.nominalCents - r.portfolio.terminalNominalCents;
    const ltv = p.acquisition.loanToValue;

    const rows = [];
    const sign = (c) => `${c >= 0 ? '' : '−'}${RfromCents(Math.abs(c))}`;
    rows.push(['Sells as projected', RfromCents(p.sale.priceCents), RfromCents(p.sale.cgt.taxCents), RfromCents(p.sale.netProceedsCents), RfromCents(cmp.propertyTerminalTodaysMoneyCents), RfromCents(cmp.portfolioTerminalTodaysMoneyCents), sign(diffReal)]);
    for (const st of r.stress.priceFall) {
      rows.push([`Sells for ${P(st.fall, 0)} less${st.equityWipedOut ? ' — equity wiped out' : st.depositLost ? ' — deposit lost' : ''}`, RfromCents(st.salePriceCents), RfromCents(st.cgtCents), st.shortfallToSettleBondCents > 0 ? `owes the bank ${RfromCents(st.shortfallToSettleBondCents)}` : RfromCents(st.netProceedsCents), RfromCents(st.terminalEquityTodaysMoneyCents), RfromCents(cmp.portfolioTerminalTodaysMoneyCents), sign(st.differenceVsPortfolioTodaysMoneyCents)]);
    }
    const br = r.stress.bondRate;
    if (br) {
      rows.push(br.refused
        ? [`Bond rate +${P(br.shock)} for the whole hold`, '—', '—', tidy(br.refused), '—', '—', '—']
        : [`Bond rate +${P(br.shock)} for the whole hold`, '—', '—', `instalment ${RfromCents(br.instalmentCents)}`, RfromCents(br.propertyTerminalTodaysMoneyCents), RfromCents(br.portfolioTerminalTodaysMoneyCents), sign(br.differenceTodaysMoneyCents)]);
    }
    for (const cell of r.sensitivity.grid) {
      const label = `Yield ${P(cell.grossYield, 1)}, growth ${P(cell.growth, 1)}`;
      rows.push(cell.refused
        ? [label, '—', '—', tidy(cell.refused), '—', '—', '—']
        : [label, cell.rentMonthlyCents === null ? '—' : `rent ${RfromCents(cell.rentMonthlyCents)}`, '—', cell.irrRealAnnualEffective === null ? 'no single IRR' : `IRR ${P(cell.irrRealAnnualEffective, 2)} real`, RfromCents(cell.propertyTerminalTodaysMoneyCents), RfromCents(cell.portfolioTerminalTodaysMoneyCents), sign(cell.differenceTodaysMoneyCents)]);
    }

    const xs = p.years.map((y) => y.year);
    const series = [
      { key: 'property', label: 'Property equity (value less bond)', values: p.years.map((y) => (nom ? y.equityCents : y.equityTodaysMoneyCents) / 100), className: nom ? 'serie--nominal' : 'serie--real' },
      { key: 'portfolio', label: 'Portfolio, before deferred CGT', values: r.portfolio.rows.map((row) => (nom ? row.closingCents : row.closingTodaysMoneyCents) / 100), className: 'serie--contrib' },
    ];

    const diffAt = (gg, over) => {
      const x = run(gg, over, true);
      if (x.refusal) throw new Error(x.refusal.reason);
      return (nom ? x.r.property.terminalEquity.nominalCents - x.r.portfolio.terminalNominalCents : x.r.comparison.differenceTodaysMoneyCents) / 100;
    };
    const sens = randDeltas(localStrip('As entered', diff / 100, [
      [`Growth ${P(vals.growth - 0.01)}`, () => diffAt(g, { growth: vals.growth - 0.01 })],
      [`Growth ${P(vals.growth + 0.01)}`, () => diffAt(g, { growth: vals.growth + 0.01 })],
      [`Return ${P(g.ret - 0.01)}`, () => diffAt({ ...g, ret: g.ret - 0.01 }), { key: 'ret', value: g.ret - 0.01 }],
      [`Return ${P(g.ret + 0.01)}`, () => diffAt({ ...g, ret: g.ret + 0.01 }), { key: 'ret', value: g.ret + 0.01 }],
    ], RAW, 'The property\'s lead if its growth or the portfolio\'s return were a point different; deltas in rand because the lead can change sign. The two rates are unrelated guesses and the answer is mostly their difference.'), diff / 100, (v) => (v >= 0 ? `property ahead ${R(v)}` : `portfolio ahead ${R(-v)}`));

    const notes = propertyNotes(p, vals, built, fallback);
    notes.unshift({ tone: 'warn', text: `The difference is dominated by two UNVERIFIED inputs — the ${P(vals.grossYield, 1)} gross yield and the ${P(vals.growth)} price growth — against a ${P(g.ret)} portfolio return that is itself an assumption. A one-point move in either property input moves the answer by more than every tax item combined; the yield x growth grid in the table shows that.` });
    notes.unshift({ tone: 'info', text: `The investor's cash flows are identical to the cent: the portfolio received ${RfromCents(r.portfolio.mirror.openingCents)} at purchase and ${RfromCents(r.portfolio.mirror.contributionsCents)} of monthly shortfalls, and paid out ${RfromCents(r.portfolio.mirror.withdrawalsCents)} of surpluses, exactly as the property did. The two terminal values are therefore the whole difference.` });
    notes.push({ tone: 'warn', text: `This is GEARED property against an UNGEARED portfolio. On ${P(ltv, 0)} gearing a ${P(vals.priceFall, 0)} price fall ${r.stress.priceFall[0].equityWipedOut ? 'wipes out the equity' : r.stress.priceFall[0].depositLost ? 'takes more than the deposit' : `leaves ${RfromCents(r.stress.priceFall[0].terminalEquityTodaysMoneyCents)}`}; the stress moves only the property's sale price — the portfolio is not shocked, so the stressed difference is one-sided by construction. A geared portfolio is a different, riskier question this page does not answer.` });
    notes.push({ tone: 'info', text: `Portfolio tax: interest, withholding and CGT (${CGT_LABEL[vals.cgtRealisation]}) per the ${mixText(mix)} mix, with ${P(vals.allowanceShare, 0)} of the allowances credited; property tax: rental profit or loss each year at your marginal, CGT at sale with the same exclusion share. Both on this year's tables, ${B.investTaxData.indexing.bracketsIndexedToCpi === 1 ? 'indexed' : 'nominal'}, settled in the year; the sale's CGT and the portfolio's terminal CGT both land at the terminal month.` });
    notes.push({ tone: 'info', text: 'Transaction costs are why a short hold rarely favours property: duty, transfer, bond costs and commission plus VAT are all in. Liquidity, concentration in one asset, a non-paying tenant, a special levy, a rate rise beyond the stress and management time are not priced; each counts against the property. Not advice.' });

    return {
      label: `After ${yearsText(vals.hold)} the property leaves you ${diff >= 0 ? 'ahead by' : 'behind by'}`,
      headline: RfromCents(Math.abs(diff)),
      unit: `${nom ? 'nominal' : 'in today\'s money'}, after tax, against the same rands in a portfolio at ${P(g.ret)} less ${P(g.fee, 2)} fees`,
      value: diff / 100,
      secondary: `Property ${RfromCents(propV)} vs portfolio ${RfromCents(portV)} · ${nom ? `${RfromCents(Math.abs(diffReal))} in today's money` : `${RfromCents(Math.abs(diffNom))} nominal`} · on ${P(ltv, 0)} gearing a ${P(vals.priceFall, 0)} price fall turns that into ${r.stress.priceFall[0].differenceVsPortfolioTodaysMoneyCents >= 0 ? 'ahead by' : 'behind by'} ${RfromCents(Math.abs(r.stress.priceFall[0].differenceVsPortfolioTodaysMoneyCents))} in today's money`,
      sentence: `You buy for ${R(vals.price)} with a ${P(vals.depositPct, 0)} deposit${built.geared ? ` and a bond at ${P(built.j)}` : ' in cash'}, let it at ${RfromCents(built.rentMonthlyCents)} a month, and sell after ${yearsText(vals.hold)} at ${P(vals.growth)} growth — or you put the same ${RfromCents(p.acquisition.cashAtPurchaseCents)} and every month's shortfall into a portfolio at ${P(g.ret)} less ${P(g.fee, 2)} fees, taking out whatever the property would have paid you. Taxable income ${R(vals.income)} a year at age ${g.age}; CPI ${P(g.inf)}.`,
      verdict: {
        tone: diff >= 0 ? (r.stress.priceFall[0].differenceVsPortfolioTodaysMoneyCents >= 0 ? 'ok' : 'warn') : 'warn',
        text: diff >= 0
          ? `The property is ahead on the base case${r.stress.priceFall[0].differenceVsPortfolioTodaysMoneyCents >= 0 ? ' and still ahead' : ' but behind'} after a ${P(vals.priceFall, 0)} price fall${br && !br.refused ? `; with the bond rate up ${P(br.shock)} it is ${br.differenceTodaysMoneyCents >= 0 ? 'ahead' : 'behind'} by ${RfromCents(Math.abs(br.differenceTodaysMoneyCents))}` : ''}. Whether that is worth the concentration and the gearing is your call, not this card's.`
          : `The portfolio is ahead on the base case; leverage and transaction costs are working against the property on these assumptions${br && !br.refused ? `, and a bond rate up ${P(br.shock)} widens the gap to ${RfromCents(Math.abs(br.differenceTodaysMoneyCents))}` : ''}.`,
      },
      notes,
      charts: [{
        type: 'line',
        caption: `Equity by year, ${nom ? 'nominal' : 'in today\'s money'}`,
        desc: `The property's equity (value less bond) and the portfolio's balance before its deferred CGT; both start from the ${RfromCents(p.acquisition.cashAtPurchaseCents)} cash at purchase, and the property's line is before selling costs and CGT until the sale.`,
        x: { values: xs, label: 'Year', format: 'int' },
        series,
        zeroLine: true,
        yFormat: 'R',
      }],
      table: {
        caption: 'Show the price-fall stress, the rate stress and the yield x growth grid (today\'s money)',
        columns: ['Case', 'Sale price', 'CGT', 'Net after the bond', 'Property', 'Portfolio', 'Difference'],
        rows,
      },
      sensitivity: sens,
      basis: propertyBasis(g, ['ret', 'fee', 'inf'], vals, built, B, [
        ['framing', 'geared property against an ungeared portfolio'],
        ['portfolio mix', mixText(mix)],
        ['allowance share', P(vals.allowanceShare, 0)],
        ['portfolio CGT', CGT_LABEL[vals.cgtRealisation]],
        ['gearing', `LTV ${P(ltv, 0)}, equity multiple ${cmp.gearing.equityMultiple === null ? '—' : cmp.gearing.equityMultiple.toFixed(2)}`],
      ]),
      assumptions: [taxYearRow(B.table), ...propertyLedger(set, built.geared), ...ledger(set, [['assumption.property.priceFallStress'], ['portfolio.returnShareInterest'], ['portfolio.returnShareDividends'], ['portfolio.returnShareCapitalGrowth']])],
      method: 'The buy-to-let loop runs first (see that calculator); its monthly running cash flows are then mirrored into a discretionary account — the cash at purchase as the opening balance, every month\'s shortfall as a lump landing that month, every month\'s surplus as a withdrawal — with the same taxpayer, settlement and inflation, so the investor\'s rands are identical to the cent. The stress re-settles the sale at the lower price (CGT, commission, bond settled) and reruns everything at the higher bond rate; the grid reruns the pair over the yield and the growth. Today\'s money by the exact Fisher relation at CPI.',
    };
  }),
};

export const CALCULATORS = [
  wrapperCompare,
  raVsDiscretionary,
  tfsaVsDiscretionary,
  afterTaxReturnCalc,
  buyToLetCalc,
  propertyVsPortfolioCalc,
];
