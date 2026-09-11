// Draw down: turning a pot into an income, and the several different questions
// that all sound like "is this enough?".
//
// Every number here is PRE-TAX and every income is paid MONTHLY IN ADVANCE,
// which is how a living annuity or pension actually arrives. The fee is netted
// on the ANNUAL rate, (1+i)(1-f)-1, before anything is converted to a monthly
// rate. The living-annuity band is read from the active assumption set, never
// written here: it is a ministerial notice that can be re-prescribed, and a
// pre-2007 contract sits on a different band altogether.
//
// Compliance and sustainability are kept apart on purpose. A drawdown can be
// perfectly legal and certain to collapse; the band calculator shows both
// answers side by side and never lets one stand in for the other.

import { netOfFee, realFromNominal } from '../../lib/rates.js';
import { value, get } from '../../lib/assumptions.js';
import { toCents } from '../../lib/money.js';
import { FormatError } from '../../lib/format.js';
import { ADVANCE, ARREAR, howLongWillMoneyLast, safeWithdrawalRate, safeWithdrawalRateTable, impliedRealReturn, complianceCheck, combinedVerdict, livingAnnuityProjection, projectDrawdown, toYearlySchedule } from '../../lib/drawdown.js';
import { monthlyPayoutFromPot, requiredPotForIncome, replacementRatio, livingVsGuaranteed, NoSolutionError } from '../../lib/payout.js';
import { R, P, yearsText as yearsTextRaw, eff, refuse, sensitivity, basisOf } from './common.js';

/**
 * yearsText, rounded to whole months FIRST. common.yearsText floors the years
 * and then rounds the leftover months, so a term a hair under a whole year —
 * 33.9999, which a pro-rata or closed-form term lands on routinely — printed as
 * "33 years 12 months". Rounding the term to a month before splitting it cannot
 * produce that.
 */
function yearsText(years) {
  return Number.isFinite(years) ? yearsTextRaw(Math.round(years * 12) / 12) : yearsTextRaw(years);
}

// ─── Shared helpers ─────────────────────────────────────────────────────────

const RATE_KEYS = ['inf', 'ret', 'ret2', 'esc', 'iesc', 'draw'];
const AGE_KEYS = ['age', 'rage', 'page'];
const GLOBAL_WORDS = {
  inf: 'inflation', ret: 'return before retirement', ret2: 'return after retirement',
  fee: 'fees', vol: 'volatility', esc: 'contribution escalation', iesc: 'income escalation',
  draw: 'drawdown rate', age: 'age', rage: 'retirement age', page: 'plan-until age',
};

// The largest amount any input may carry. Beyond this the integer-cent
// arithmetic underneath stops being exact, and a number that is not exact is
// not one this app will print.
const MAX_AMOUNT = 1e11;

/**
 * A written reason when an input cannot describe a calculation, else null.
 * Checked up front so that an impossible input reaches the person as a
 * sentence rather than as a range error from deep inside the rate algebra.
 */
function invalid(vals, g) {
  for (const k of Object.keys(g)) {
    const v = g[k];
    const word = GLOBAL_WORDS[k] || k;
    if (typeof v !== 'number' || !Number.isFinite(v)) return `The ${word} assumption is not a number.`;
    if (RATE_KEYS.includes(k) && (v <= -0.99 || v > 10)) {
      return `The ${word} assumption must be above -99% and at most 1000% a year; it is ${P(v)}.`;
    }
    if (k === 'fee' && (v < 0 || v >= 0.99)) {
      return `Fees must be at least 0% and below 99% a year; they are ${P(v)}. A fee of 100% leaves nothing to invest.`;
    }
    if (AGE_KEYS.includes(k) && (v < 0 || v > 130)) return `The ${word} must be between 0 and 130; it is ${v}.`;
  }
  for (const k of Object.keys(vals)) {
    const v = vals[k];
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return `The input "${k}" is not a number.`;
      if (Math.abs(v) > MAX_AMOUNT) return `The input "${k}" is beyond any amount this can compute to the cent.`;
    }
  }
  return null;
}

/**
 * Wrap a compute so a solver that finds no root refuses in words. The lib's
 * own refusals already carry a written `reason` and pass straight through;
 * everything else (a TypeError is a binding bug) is left to surface.
 */
function guarded(title, body) {
  return function compute(vals, globals, ctx) {
    try {
      return body(vals, globals, ctx || { view: 'real' });
    } catch (err) {
      if (err instanceof NoSolutionError) {
        return refuse(title,
          'No rate of return in the searched range answers this. That usually means the inputs ' +
          'describe something no return can produce — check the income against the capital.',
          err.message);
      }
      // Pure magnitude overflow from the cent layer: a huge amount compounded at
      // a huge rate for a long time. It is an input problem, not a binding one,
      // so it is refused in words. Anything else still surfaces.
      // The same overflow, met one layer later: a projected NOMINAL figure (a
      // far-out payment, a fund 65 years on at a high return) that the rand
      // formatter will not print because it cannot be stated exactly. It has no
      // `reason`, so without this it escaped as an unexplained throw.
      const formatOverflow = err instanceof FormatError && /larger than any amount/.test(String(err.message));
      if (formatOverflow || (err instanceof RangeError && /exceeds exact-cent range/.test(String(err.message)))) {
        return refuse(title,
          'These inputs grow the money beyond what can be counted to the cent — usually a very large amount ' +
          'compounded at a very high inflation or return over a very long term. Bring one of them down.',
          err.message);
      }
      throw err;
    }
  };
}

function setOf(ctx) { return (ctx && ctx.set) || null; }
function isNom(ctx) { return Boolean(ctx && ctx.view === 'nom'); }

/** The post-retirement return, net of fees, as an annual effective NOMINAL decimal. */
function netNominal(g) { return netOfFee(g.ret2, g.fee); }
/** The same, in REAL terms, by exact Fisher. */
function netReal(g) { return realFromNominal(netNominal(g), g.inf); }

/**
 * The living-annuity band from the ACTIVE assumption set, shaped for both
 * drawdown.js ({asOf, sourceUrl}) and payout.js ({provenance}).
 */
function livingAnnuityBand(set, legacy) {
  const minId = legacy ? 'livingAnnuity.legacyMinPct' : 'livingAnnuity.minPct';
  const maxId = legacy ? 'livingAnnuity.legacyMaxPct' : 'livingAnnuity.maxPct';
  const rec = get(minId);
  return {
    minRate: value(minId, set),
    maxRate: value(maxId, set),
    asOf: rec.asOf,
    sourceUrl: rec.sourceUrl,
    provenance: `Government Notice 290, Government Gazette 32005 (${rec.asOf}): ${rec.sourceUrl}`,
    note: legacy ? 'contracts concluded before 21 February 2007' : 'contracts concluded on or after 21 February 2007',
  };
}

function bandText(band) { return `${P(band.minRate, 1)}–${P(band.maxRate, 1)}`; }

function bandLedger(band) {
  return [{ label: `Living annuity band (GN 290, ${band.note})`, value: `${bandText(band)} a year, as of ${band.asOf}`, tier: 'law' }];
}

const ESC_OPTIONS = [
  ['cpi', 'Rises with inflation (CPI)'],
  ['iesc', 'Rises at the income-escalation assumption'],
  ['level', 'Level in rands (loses buying power)'],
];
const ESC_FREQ_OPTIONS = [
  ['annual', 'Once a year, on the anniversary'],
  ['monthly', 'Every month'],
];

/** The annual escalation a choice means, under these globals; null if unrecognised. */
function escalationOf(choice, g) {
  if (choice === 'cpi') return g.inf;
  if (choice === 'iesc') return g.iesc;
  if (choice === 'level') return 0;
  return null;
}

function escFreqOf(choice) {
  return choice === 'annual' || choice === 'monthly' ? choice : null;
}

function escWords(choice, g, freq) {
  if (choice === 'level') return 'level in rands, so it loses buying power to inflation every year';
  const when = freq === 'monthly' ? 'a little every month' : 'once a year, on the anniversary';
  if (choice === 'cpi') return `rising with inflation (${P(g.inf)}) ${when}`;
  return `rising at ${P(g.iesc)} a year ${when} — which is not the same as inflation at ${P(g.inf)}`;
}

/** Payment t (from 1) of a stream whose first payment is 1, under an escalation convention. */
function escMultiplier(t, e, freq) {
  if (e === 0) return 1;
  return freq === 'monthly' ? Math.pow(1 + e, (t - 1) / 12) : Math.pow(1 + e, Math.floor((t - 1) / 12));
}

const NEVER = 1e9;

/**
 * Years of income a depleting pot pays, counted from the first payment, with
 * the short last payment counted PRO RATA — on every escalation convention.
 *
 * The lib answers in two currencies: the closed-form term in fractional
 * periods where one exists (a level income, or monthly steps), and otherwise
 * the COUNT of payments including the short one. Taking its field as it came
 * meant the same card reported 14 years 6 months with annual steps where the
 * pro-rata term is 14 years 5 months, so flipping the step toggle changed what
 * "lasts" meant. The closed form and the pro-rata count agree to far under a
 * month, so the pro-rata count is used wherever the closed form is withheld.
 */
function depletionYears(x, withdrawalCents, e, freq) {
  if (x.neverDepletes || x.reachedPeriodCap) return NEVER;
  if (x.closedFormPeriods !== null) return x.closedFormPeriods / 12;
  if (x.periodsUntilDepleted === null) return NEVER;
  const t = x.periodsUntilDepleted;
  const want = withdrawalCents * escMultiplier(t, e, freq);
  return (t - 1 + Math.min(1, Math.max(0, x.finalPaymentCents / want))) / 12;
}

/** A decimal rate with no trailing zeros worth showing: 0.04 -> "4%", 0.035 -> "3.50%". */
function pctTrim(v) {
  return P(v, Number.isInteger(Math.round(v * 1e6) / 1e4) ? 0 : 2);
}

/** A sensitivity strip over a "how many years" headline, where "never" is a real answer. */
function yearsSensitivity(g, fn, axes) {
  const s = sensitivity(g, fn, axes, (v) => (v >= NEVER / 10 ? 'never runs out' : yearsText(v)));
  if (!s) return null;
  // A percentage change against "never" is meaningless in both directions.
  const baseNever = s.cells[0].v === 'never runs out';
  for (const c of s.cells) if (baseNever || c.v === 'never runs out') c.delta = '';
  return s;
}

const RETURN_AXES = [
  { key: 'ret2', label: 'Return', step: 0.01 },
  { key: 'inf', label: 'Inflation', step: 0.01 },
];

const METHOD_PAYOUT =
  'Fees netted on the ANNUAL rate as (1+i)(1−f)−1, then converted to a monthly rate. Income paid monthly in ' +
  'advance. Escalation: the first payment is never escalated; payment t in policy year k is P·(1+e)^(k−1) with ' +
  'annual steps, or P·(1+e)^((t−1)/12) with monthly steps. Today\'s money deflates at CPI month by month. Pre-tax.';

// ─── income-from-pot ────────────────────────────────────────────────────────

function incomeFromPot(vals, g, ctx) {
  const T = 'This income cannot be worked out';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  if (!(vals.pot > 0)) return refuse(T, 'The pot has to be more than R0 — there is no income from nothing.');
  const basis = vals.basis;
  if (basis !== 'fixed-term' && basis !== 'preserve' && basis !== 'leave') {
    return refuse(T, 'Choose a basis: a fixed term, preserving the capital, or a fixed term that leaves capital behind. A payout with no term is not an answer.');
  }
  if (escalationOf(vals.incEsc, g) === null) return refuse(T, 'Choose how the income escalates: with inflation, at the income-escalation assumption, or level in rands.');
  const freq = escFreqOf(vals.escFreq);
  if (!freq) return refuse(T, 'Choose whether the income steps up once a year or every month — the two differ by about 2.5% over 30 years.');
  if (basis === 'leave' && !(vals.leave >= 0)) return refuse(T, 'The capital to leave behind cannot be negative — a negative amount is a debt, not a bequest.');

  const band = livingAnnuityBand(setOf(ctx), false);
  const preserve = basis === 'preserve';
  const call = (gg) => monthlyPayoutFromPot({
    pot: vals.pot,
    potBasis: 'today',
    yearsToRetirement: 0,
    basis: preserve ? 'preserve' : 'fixed-term',
    termYears: preserve ? null : vals.term,
    returnRate: eff(gg.ret2),
    returnBasis: 'nominal',
    annualFee: gg.fee,
    inflation: gg.inf,
    timing: ADVANCE,
    escalation: escalationOf(vals.incEsc, gg),
    escalationFrequency: freq,
    terminalValueToday: basis === 'leave' ? vals.leave : 0,
    drawdownBand: { minRate: band.minRate, maxRate: band.maxRate, provenance: band.provenance },
  });

  const r = call(g);
  const nom = isNom(ctx);
  const first = r.income.firstPayment;
  const fin = r.income.finalPayment;
  const e = r.income.escalationAnnual;
  const levelReal = r.income.levelInRealTerms;
  // The preserve basis draws exactly the real return, so the lib indexes that
  // income to CPI EVERY MONTH whatever step the form asked for. The words and
  // the basis line describe the convention the number was computed on — they
  // used to say "once a year" beside a unit that said every payment is equal.
  const effFreq = preserve ? r.income.escalationFrequency : freq;

  const termText = preserve
    ? 'indefinitely — you draw only the real return, so the capital keeps its buying power'
    : `for exactly ${yearsText(vals.term)} (${r.income.months} monthly payments), ` +
      (basis === 'leave' ? `leaving ${R(vals.leave)} in today's money at the end` : 'with the capital used up by the end');

  const headline = nom ? R(first.nominal.rands) : R(first.today.rands);
  const unit = nom
    ? 'a month, nominal rands — first payment'
    : levelReal ? "a month in today's money, every payment" : "a month in today's money — first payment";

  let secondary;
  if (fin) {
    secondary = nom
      ? `Last payment (month ${fin.month}): ${R(fin.nominal.rands)} nominal, worth ${R(fin.today.rands)} in today's money.`
      : `Last payment (month ${fin.month}): ${R(fin.today.rands)} in today's money, ${R(fin.nominal.rands)} nominal.`;
  } else {
    secondary = `Paid indefinitely. It rises with CPI, so every payment is worth ${R(first.today.rands)} in today's money.`;
  }

  const notes = [];
  const check = r.drawdownBandCheck;
  if (check) {
    notes.push({
      tone: check.withinBand ? 'info' : 'danger',
      text: `At the start this is a ${P(check.rate)} drawdown (12 × the first payment ÷ the pot) — ` +
        `${check.withinBand ? 'inside' : 'OUTSIDE'} the ${bandText(band)} living-annuity band. ` +
        'That is a legal test, not a sustainability one: legal drawdowns can still run the fund down.',
    });
  }
  for (const c of r.caveats) notes.push({ tone: 'info', text: c });
  if (preserve && effFreq !== freq) {
    notes.push({ tone: 'info', text: 'Preserving capital draws exactly the real return, so the income is indexed to CPI every month; the once-a-year step chosen does not apply to this basis.' });
  }
  if (e !== 0 && !levelReal) {
    notes.push({ tone: 'info', text: 'The first payment is true for exactly one month (or one policy year). Later payments differ — see the table.' });
  }

  let table = null;
  if (!preserve) {
    const years = Math.ceil(r.income.months / 12);
    const rows = [];
    for (let k = 1; k <= years; k++) {
      const t = 12 * (k - 1) + 1;
      const nominal = first.nominal.rands * escMultiplier(t, e, r.income.escalationFrequency);
      const today = nominal / Math.pow(1 + g.inf, (t - 1) / 12);
      rows.push(nom ? [String(k), R(nominal), R(today)] : [String(k), R(today), R(nominal)]);
    }
    table = {
      caption: `Show the income year by year (${years} rows)`,
      columns: nom
        ? ['Year', 'First payment of the year (nominal)', "Same, in today's money"]
        : ['Year', "First payment of the year (today's money)", 'Same, nominal'],
      rows,
    };
  }

  return {
    label: preserve ? 'Drawing only the real return, forever, your pot pays' : `Over ${yearsText(vals.term)}, your pot pays`,
    headline,
    unit,
    secondary,
    sentence: `You have ${R(vals.pot)} today. Paid monthly in advance ${termText}, it pays ${R(first.today.rands)} ` +
      `a month to start, ${escWords(vals.incEsc, g, effFreq)}. That assumes a ${P(g.ret2)} return after retirement, ` +
      `less ${P(g.fee)} a year in fees, with inflation at ${P(g.inf)}. Before tax.`,
    notes,
    table,
    sensitivity: sensitivity(g, (gg) => call(gg).income.firstPayment.today.rands, RETURN_AXES),
    basis: basisOf(g, vals.incEsc === 'iesc' ? ['ret2', 'fee', 'inf', 'iesc'] : ['ret2', 'fee', 'inf'], [
      ['term', preserve ? 'indefinite (real return only)' : yearsText(vals.term)],
      ['income', `${vals.incEsc === 'level' ? 'level in rands' : `escalating ${effFreq === 'monthly' ? 'monthly' : 'annually'}`}`],
      ['timing', 'monthly in advance'],
      ['tax', 'pre-tax'],
    ]),
    assumptions: bandLedger(band),
    method: METHOD_PAYOUT,
  };
}

// ─── money-last ─────────────────────────────────────────────────────────────

/** A lib refusal (it carries a written reason) or a solver failure; anything else is a bug. */
function isRefusal(err) {
  return Boolean(err && (typeof err.reason === 'string' || err instanceof NoSolutionError));
}

function moneyLast(vals, g, ctx) {
  const T = 'How long this lasts cannot be worked out';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  if (!(vals.pot > 0)) return refuse(T, 'The pot has to be more than R0.');
  if (!(vals.income > 0)) return refuse(T, 'The monthly income has to be more than R0 — drawing nothing lasts forever and needs no calculator.');
  if (escalationOf(vals.incEsc, g) === null) return refuse(T, 'Choose how the income escalates: with inflation, at the income-escalation assumption, or level in rands.');
  const freq = escFreqOf(vals.escFreq);
  if (!freq) return refuse(T, 'Choose whether the income steps up once a year or every month.');
  const lfreq = freq === 'monthly' ? 'per_period' : 'annual';

  const run = (gg) => howLongWillMoneyLast({
    balanceCents: toCents(vals.pot),
    withdrawalCents: toCents(vals.income),
    returnAnnual: eff(netNominal(gg)),
    frequency: 'monthly',
    timing: ADVANCE,
    moneyBasis: 'nominal',
    incomeEscalationAnnual: escalationOf(vals.incEsc, gg),
    escalationFrequency: lfreq,
  });
  const yearsOf = (x, gg) => depletionYears(x, toCents(vals.income), escalationOf(vals.incEsc, gg), freq);

  const r = run(g);
  const nom = isNom(ctx);
  const e = escalationOf(vals.incEsc, g);
  const never = yearsOf(r, g) === NEVER;
  const years = never ? null : yearsOf(r, g);
  const endAge = never ? null : g.rage + years;

  let secondary;
  if (never) {
    secondary = r.boundaryIncomeCents === null ? 'The return outpaces the income on these assumptions.'
      : `You could start as high as ${R(r.boundaryIncomeCents / 100)} a month, escalating the same way, and the pot would still never run out.`;
  } else if (r.fullPaymentsSupported >= 1) {
    const t = r.fullPaymentsSupported;
    const nominal = vals.income * escMultiplier(t, e, freq);
    const today = nominal / Math.pow(1 + g.inf, (t - 1) / 12);
    secondary = `${t} full monthly payments — the last worth ${nom ? `${R(nominal)} nominal (${R(today)} in today's money)` : `${R(today)} in today's money (${R(nominal)} nominal)`} — then one short payment of ${R(r.finalPaymentCents / 100)}.`;
  } else {
    secondary = `The pot does not cover even the first payment in full: it pays ${R(r.finalPaymentCents / 100)} and stops.`;
  }

  let verdict;
  if (never) {
    verdict = { tone: 'ok', text: 'On this return the pot outlives any plan. A return is an assumption, not a promise — see the strip below.' };
  } else if (endAge < g.page) {
    verdict = { tone: 'danger', text: `Runs out at about age ${Math.floor(endAge)} — ${yearsText(g.page - endAge)} before your plan-until age of ${g.page}.` };
  } else {
    verdict = { tone: 'ok', text: `Lasts to about age ${Math.floor(endAge)}, past your plan-until age of ${g.page}.` };
  }

  const notes = [{ tone: 'info', text: `That is a ${P((12 * vals.income) / vals.pot)} initial drawdown (12 × the first payment ÷ the pot). Before tax.` }];
  if (r.closedFormWithheld) {
    notes.push({ tone: 'info', text: 'With the income stepping once a year there is no closed-form term, so this is the month-by-month run in whole cents, the short last payment counted pro rata.' });
  }

  // The balance path, to the plan-until age. A chart is a view of the answer:
  // if the schedule refuses, the answer above still stands.
  let charts = [];
  let table = null;
  const H = Math.round(g.page - g.rage);
  if (H >= 1 && H <= 100) {
    try {
      const sched = toYearlySchedule(projectDrawdown({
        openingBalanceCents: toCents(vals.pot),
        returnAnnual: eff(netNominal(g)),
        years: H,
        frequency: 'monthly',
        timing: ADVANCE,
        moneyBasis: 'nominal',
        withdrawalCents: toCents(vals.income),
        incomeEscalationAnnual: e,
        escalationFrequency: lfreq,
      }));
      const xs = [g.rage];
      const nominalBal = [vals.pot];
      const rows = [];
      for (let y = 1; y <= H; y++) {
        const row = sched.rows[y - 1];
        const closing = row ? row.closingCents / 100 : 0;
        const paid = row ? row.withdrawalCents / 100 : 0;
        const deflator = Math.pow(1 + g.inf, y);
        xs.push(g.rage + y);
        nominalBal.push(closing);
        rows.push(nom
          ? [String(y), String(g.rage + y), R(closing), R(closing / deflator), R(paid)]
          : [String(y), String(g.rage + y), R(closing / deflator), R(closing), R(paid)]);
      }
      const realBal = nominalBal.map((v, i) => v / Math.pow(1 + g.inf, i));
      charts = [{
        type: 'line',
        caption: 'Your pot, year by year',
        desc: `Your pot in today's money (solid) and in nominal rands (dashed) from age ${g.rage} to ${g.rage + H}, drawing ${R(vals.income)} a month to start, ${escWords(vals.incEsc, g, freq)}.`,
        x: { values: xs, label: 'Age', format: 'age' },
        series: [
          { key: 'real', label: "Today's money", values: realBal, className: 'serie--real' },
          { key: 'nominal', label: 'Nominal', values: nominalBal, className: 'serie--nominal' },
        ],
        marks: never || endAge > g.rage + H ? [] : [{ x: endAge, label: 'empty' }],
        yFormat: 'R',
      }];
      table = {
        caption: `Show the pot year by year (${H} rows)`,
        columns: nom
          ? ['Year', 'Age', 'Pot at year end (nominal)', "Same, in today's money", 'Paid out in the year (nominal)']
          : ['Year', 'Age', "Pot at year end (today's money)", 'Same, nominal', 'Paid out in the year (nominal)'],
        rows,
      };
    } catch (err) {
      if (!isRefusal(err)) throw err;
      notes.push({ tone: 'warn', text: `The year-by-year path is not shown: ${err.reason || err.message}` });
    }
  }

  return {
    label: `At ${R(vals.income)} a month, your pot lasts`,
    headline: never ? (r.reachedPeriodCap ? 'More than 1 000 years' : 'Never runs out') : yearsText(years),
    unit: never ? 'on this assumed return — the return covers the income' : 'of income from the first payment, the short last payment counted pro rata',
    secondary,
    verdict,
    sentence: `Starting at age ${g.rage} with ${R(vals.pot)}, you draw ${R(vals.income)} a month in advance, ` +
      `${escWords(vals.incEsc, g, freq)}. On a ${P(g.ret2)} return less ${P(g.fee)} fees, with inflation at ${P(g.inf)}, ` +
      `the pot ${never ? 'never runs out' : `lasts ${yearsText(years)}, to about age ${Math.floor(endAge)}`}. Before tax.`,
    notes,
    charts,
    table,
    sensitivity: yearsSensitivity(g, (gg) => yearsOf(run(gg), gg), RETURN_AXES),
    basis: basisOf(g, vals.incEsc === 'iesc' ? ['ret2', 'fee', 'inf', 'iesc'] : ['ret2', 'fee', 'inf'], [
      ['income', vals.incEsc === 'level' ? 'level in rands' : `escalating ${freq === 'monthly' ? 'monthly' : 'annually'}`],
      ['timing', 'monthly in advance'],
      ['from age', String(g.rage)],
      ['tax', 'pre-tax'],
    ]),
    method: 'Month-by-month run in integer cents: each payment comes out at the start of the month and the rest earns ' +
      'the return net of fees ((1+i)(1−f)−1 on the annual rate, then a monthly rate). The last payment is whatever is left. ' +
      'The term counts months of income from the first payment, the short last one pro rata. Today\'s money means rands ' +
      `as at the first payment — the drawdown is taken to start now, at age ${g.rage} — deflated at CPI from there. Pre-tax.`,
  };
}

// ─── safe-withdrawal-rate ───────────────────────────────────────────────────

const HORIZONS = [15, 20, 25, 30, 35, 40, 45];
const REAL_GRID = [0, 0.01, 0.02, 0.03, 0.04];

function safeRate(vals, g, ctx) {
  const T = 'The withdrawal rate cannot be worked out';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  const freq = vals.freq === 'monthly' || vals.freq === 'annual' ? vals.freq : null;
  if (!freq) return refuse(T, 'Choose monthly or annual withdrawals — the same "rule" is a different number under each.');
  const timing = vals.timing === ADVANCE || vals.timing === ARREAR ? vals.timing : null;
  if (!timing) return refuse(T, 'Choose whether each withdrawal is taken at the start of the period (in advance) or the end (in arrear).');
  if (!(vals.horizon > 0) || vals.horizon > 100) return refuse(T, 'The horizon must be more than 0 and at most 100 years.');
  if (!(vals.pot > 0)) return refuse(T, 'The pot has to be more than R0.');

  const rateOf = (gg) => safeWithdrawalRate({
    years: vals.horizon, realReturnAnnual: eff(netReal(gg)), frequency: freq, timing,
  });
  const sw = rateOf(g);
  const real = netReal(g);

  const grid = REAL_GRID.slice();
  if (!grid.some((x) => Math.abs(x - real) < 1e-9)) grid.push(real);
  grid.sort((a, b) => a - b);
  const yours = grid.findIndex((x) => Math.abs(x - real) < 1e-9);
  const tbl = safeWithdrawalRateTable({ horizonsYears: HORIZONS, realReturnsAnnualEffective: grid, frequency: freq, timing });
  const stamp = `${tbl.convention.frequency}, in ${tbl.convention.timing}`;
  const stampLong = `${freq === 'monthly' ? 'monthly' : 'annual'} withdrawals, paid in ${timing}`;

  // The classic rule, read from the registry with the convention it was stated in.
  const ruleId = 'assumption.safeWithdrawalRate';
  const rule = value(ruleId, setOf(ctx));
  const ruleRec = get(ruleId);
  const conv = ruleRec.convention;
  // The registry lets this rate be edited. "The classic 4% rule" names the
  // SHIPPED figure; an edited one is said to be the user's, not Bengen's.
  const edited = rule !== ruleRec.value;
  let implied = null;
  try {
    implied = impliedRealReturn({ rate: rule, years: vals.horizon, frequency: conv.frequency, timing: conv.timing }).realReturnAnnualEffective;
  } catch (err) {
    if (!isRefusal(err)) throw err;
  }
  const ruleNote = `The classic "${pctTrim(ruleRec.value)} rule" is a United States result — Bengen (1994), on US stocks, bonds and ` +
    `inflation over 30-year spans from 1926, before fees and tax — stated as ${conv.frequency} withdrawals paid in ` +
    `${conv.timing}. It has no South African regulatory standing, and it is not the living-annuity band.` +
    (edited ? ` Your assumption set holds this rate at ${pctTrim(rule)} instead of ${pctTrim(ruleRec.value)}; the figure below tests yours.` : '') +
    (implied === null ? '' : ` Over ${yearsText(vals.horizon)}, drawing ${pctTrim(rule)} is a bet that you net ${P(implied)} a year above ` +
      `inflation after every fee; your assumptions net ${P(real)}.`);

  const perPayment = vals.pot * sw.ratePerPeriod;
  return {
    label: `Over ${yearsText(vals.horizon)} you can draw`,
    headline: P(sw.rate),
    unit: `a year of the starting pot — ${stampLong}, rising with CPI`,
    secondary: `On ${R(vals.pot)} that is ${R(perPayment)} ${freq === 'monthly' ? 'a month' : 'a year'} in today's money to start, ` +
      `rising with inflation, for ${yearsText(vals.horizon)} — and then nothing.`,
    sentence: `Over ${yearsText(vals.horizon)}, with ${stampLong} rising with inflation, you can draw ${P(sw.rate)} of your ` +
      `starting pot a year and use it up exactly at the end — if the pot nets ${P(real)} a year above inflation ` +
      `(${P(g.ret2)} return less ${P(g.fee)} fees, inflation ${P(g.inf)}). Before tax.`,
    notes: [
      { tone: 'warn', text: ruleNote },
      { tone: 'info', text: 'Deterministic: one assumed return, earned every year. This is arithmetic about exhaustion, not a probability that the money lasts.' },
    ],
    charts: [{
      type: 'line',
      caption: 'Sustainable rate by horizon, at your real return',
      desc: `The share of the starting pot you can draw each year (${stampLong}) falls as the horizon lengthens, at a ${P(real)} real return after fees.`,
      x: { values: HORIZONS, label: 'Horizon (years)', format: 'int' },
      series: [{ key: 'rate', label: `${P(real)} real`, values: tbl.rows.map((row) => row.rates[yours]), className: 'serie--real' }],
      yFormat: 'pct',
    }],
    table: {
      caption: `Show the rate for every horizon (${HORIZONS.length} rows) — each figure is ${stamp}`,
      columns: ['Horizon', ...grid.map((x, i) => `${P(x)} real${i === yours ? ' (yours)' : ''}`)],
      rows: tbl.rows.map((row) => [`${row.years} years`, ...row.rates.map((x) => `${P(x)} · ${stamp}`)]),
    },
    sensitivity: sensitivity(g, (gg) => rateOf(gg).rate, RETURN_AXES, (v) => P(v)),
    basis: basisOf(g, ['ret2', 'fee', 'inf'], [
      ['real return after fees', P(real)],
      ['convention', stampLong],
      ['horizon', yearsText(vals.horizon)],
      ['tax', 'pre-tax'],
    ]),
    method: 'Deterministic exhaustion at one assumed real return: the rate is the income in year one (periods a year × the ' +
      'first payment) ÷ the starting pot, for an income level in today\'s money that uses the pot up exactly over the ' +
      'horizon. Real return = (1+i)(1−f)/(1+CPI) − 1. Not a probability of success. Pre-tax.',
  };
}

// ─── living-annuity-band ────────────────────────────────────────────────────

function laBand(vals, g, ctx) {
  const T = 'The drawdown cannot be checked';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  if (!(vals.pot > 0)) return refuse(T, 'The fund has to be worth more than R0 to test a percentage of it.');
  const legacy = vals.contract === 'pre2007' ? true : vals.contract === 'post2007' ? false : null;
  if (legacy === null) return refuse(T, 'Choose when the contract was concluded — contracts from before 21 February 2007 sit on a different band.');
  if (vals.testPoint !== 'inception' && vals.testPoint !== 'anniversary') {
    return refuse(T, 'Choose the test point: at inception (on the amount net of costs) or on the contract anniversary. There is no monthly test.');
  }
  if (!(vals.costs >= 0)) return refuse(T, 'Costs cannot be negative.');
  if (g.draw < 0) return refuse(T, 'A drawdown cannot be negative.');
  const inception = vals.testPoint === 'inception';
  const costs = inception ? vals.costs : 0;
  const base = vals.pot - costs;
  if (!(base > 0)) return refuse(T, 'The costs use up the whole investment — there is nothing left to test the band against.');

  const band = livingAnnuityBand(setOf(ctx), legacy);
  const annual = g.draw * base;
  const compliance = complianceCheck({
    assetValueCents: toCents(vals.pot),
    annualIncomeCents: toCents(annual),
    band,
    testPoint: vals.testPoint,
    costsCents: toCents(costs),
  });

  // The second, separate question. The first monthly payment, kept rising with
  // CPI on each anniversary, from the same fund.
  const run = (gg) => howLongWillMoneyLast({
    balanceCents: toCents(base),
    withdrawalCents: toCents((gg.draw * base) / 12),
    returnAnnual: eff(netNominal(gg)),
    frequency: 'monthly',
    timing: ADVANCE,
    moneyBasis: 'nominal',
    incomeEscalationAnnual: gg.inf,
    escalationFrequency: 'annual',
  });
  const yearsOf = (x, gg) => depletionYears(x, toCents((gg.draw * base) / 12), gg.inf, 'annual');

  const monthlyCents = toCents(annual / 12);
  const nothing = monthlyCents <= 0;
  let legal = compliance;
  let last = null;
  if (!nothing) {
    const both = combinedVerdict({ compliance, sustainability: run(g) });
    legal = both.legal;
    last = both.willItLast;
  }

  const never = nothing || yearsOf(last, g) === NEVER;
  const years = never ? null : yearsOf(last, g);
  const endAge = never ? null : g.rage + years;
  const short = !never && endAge < g.page;

  let legalText;
  if (legal.compliant) {
    legalText = `LEGAL: yes — ${P(legal.electedRate)} is inside the ${bandText(band)} band (GN 290 of 2009, ${band.note}).`;
  } else if (legal.breach === 'below_minimum') {
    legalText = `LEGAL: no — ${P(legal.electedRate)} is below the ${P(band.minRate, 1)} minimum. The law forces you to draw at least ${R(legal.forcedAnnualIncomeCents / 100)} a year, and to pay income tax on it.`;
  } else {
    legalText = `LEGAL: no — ${P(legal.electedRate)} is above the ${P(band.maxRate, 1)} maximum. The most you may draw is ${R(legal.maxAnnualIncomeCents / 100)} a year.`;
  }

  let lastText;
  let lastPhrase;
  if (nothing) {
    lastText = 'WILL IT LAST: drawing nothing cannot run out — but the law does not allow it.';
    lastPhrase = 'drawing nothing cannot run out';
  } else if (never) {
    lastText = `WILL IT LAST: at ${P(netReal(g))} a year above inflation after fees, this income, rising with CPI, never runs the fund down. That is arithmetic on one assumed return, not a guarantee.`;
    lastPhrase = 'never runs the fund down';
  } else {
    lastText = `WILL IT LAST: kept rising with CPI, this income can be paid for ${yearsText(years)}, to about age ${Math.floor(endAge)} — ` +
      `${short ? `${yearsText(g.page - endAge)} short of` : 'past'} your plan-until age of ${g.page}.`;
    lastPhrase = `can be paid for ${yearsText(years)}, to about age ${Math.floor(endAge)}`;
  }

  // The contrast is DERIVED from the active band and these assumptions, never
  // asserted. "The maximum runs a fund down within about a decade" was true of
  // 17.5% at the shipped defaults only; with the band edited in the registry it
  // described a band the user no longer has.
  let atMax = null;
  try {
    const gm = { ...g, draw: band.maxRate };
    atMax = yearsOf(run(gm), gm);
  } catch (err) {
    if (!isRefusal(err)) throw err;
  }
  const realNet = netReal(g);
  const bandContrast = 'Compliance is a legal test and nothing more. ' +
    (atMax === null ? '' : `Drawing the ${P(band.maxRate, 1)} maximum is legal, and on these assumptions that income, rising with CPI, ` +
      `${atMax === NEVER ? 'never runs the fund down' : `can be paid for only ${yearsText(atMax)}`}. `) +
    `The ${P(band.minRate, 1)} minimum is legal too, and it is ${band.minRate > realNet ? 'more' : 'less'} than the ` +
    `${P(realNet)} a year the fund nets above inflation on these assumptions.`;

  const notes = [
    { tone: 'info', text: bandContrast },
    { tone: 'info', text: 'A real living annuity never reaches R0: the drawdown is a percentage of what is left, so what happens instead is that the income falls. "Runs out" here means the starting income, kept rising with CPI, can no longer be paid in full. The projection calculator shows the year the ceiling starts cutting it.' },
    { tone: 'info', text: `Tested on ${legal.testBasisDescription}. The percentage may only be re-elected on the contract anniversary — there is no monthly test.` },
  ];
  if (!inception && vals.costs > 0) {
    notes.push({ tone: 'info', text: 'Costs count only at inception. On the anniversary the band is tested on the value of the assets, so the costs you entered are not used here.' });
  }
  if (legacy) {
    notes.push({ tone: 'info', text: 'Contracts concluded before 21 February 2007 sit on the older band unless the annuitant agreed to be bound by the newer one.' });
  }

  return {
    label: 'Two questions, answered separately',
    headline: `${legal.compliant ? 'Legal' : 'Outside the band'} · ${nothing ? 'cannot run out' : never ? 'does not run out' : `runs out in ${yearsText(years)}`}`,
    unit: `at ${P(g.draw)} of the fund a year — two separate answers, not one`,
    secondary: `${R(monthlyCents / 100)} a month to start (${R(annual)} a year) on ${R(base)}${inception && costs > 0 ? ', the investment net of costs' : ''}, rising with CPI.`,
    verdict: { tone: !legal.compliant || short ? 'danger' : 'ok', text: `${legalText} ${lastText}` },
    sentence: `You have ${R(vals.pot)} in a living annuity and elect ${P(g.draw)} a year — ${R(monthlyCents / 100)} a month to start. ` +
      `Legally that is ${legal.compliant ? 'inside' : 'outside'} the ${bandText(band)} band. Separately, on a ${P(g.ret2)} return less ` +
      `${P(g.fee)} fees with inflation at ${P(g.inf)}, that income kept rising with CPI ${lastPhrase}. Before tax.`,
    notes,
    sensitivity: nothing ? null : yearsSensitivity(g, (gg) => yearsOf(run(gg), gg), RETURN_AXES),
    basis: basisOf(g, ['draw', 'ret2', 'fee', 'inf'], [
      ['band', `${bandText(band)} (GN 290, ${band.asOf})`],
      ['tested', vals.testPoint],
      ['income', 'rises with CPI each anniversary'],
      ['timing', 'monthly in advance'],
      ['tax', 'pre-tax'],
    ]),
    assumptions: bandLedger(band),
    method: 'Legal test: the elected annual income ÷ the investment net of costs (inception) or the asset value (anniversary), ' +
      'against the band read from the assumption registry. Sustainability, kept separate: the first monthly payment, rising ' +
      'with CPI each anniversary, paid monthly in advance from a fund earning the return net of fees ((1+i)(1−f)−1); the term ' +
      'is the month-by-month run in whole cents. Pre-tax.',
  };
}

// ─── living-annuity-projection ──────────────────────────────────────────────

function laProjection(vals, g, ctx) {
  const T = 'The projection cannot be run';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  if (!(vals.pot > 0)) return refuse(T, 'The fund has to be worth more than R0.');
  if (!(vals.costs >= 0) || vals.costs >= vals.pot) return refuse(T, 'Inception costs must be at least R0 and less than the whole investment.');
  if (escalationOf(vals.incEsc, g) === null) return refuse(T, 'Choose how the target income escalates: with inflation, at the income-escalation assumption, or level in rands.');
  if (!(g.draw > 0)) return refuse(T, 'Choose a drawdown above 0% — the band has a legal minimum, and a projection needs an income to project.');
  const years = Math.round(g.page - g.rage);
  if (years < 1) return refuse(T, 'The plan-until age must be at least a year after the retirement age.');
  if (years > 100) return refuse(T, 'A projection longer than 100 years is not a plan.');

  const band = livingAnnuityBand(setOf(ctx), false);
  const run = (gg) => {
    const e = escalationOf(vals.incEsc, gg);
    return livingAnnuityProjection({
      startingCapitalCents: toCents(vals.pot),
      targetAnnualIncomeCents: toCents(gg.draw * (vals.pot - vals.costs)),
      returnAnnual: eff(netReal(gg)),
      years,
      band,
      moneyBasis: 'real',
      timing: ADVANCE,
      // The target in TODAY's money escalates at the real escalation. For a
      // CPI-linked income that is exactly zero.
      incomeEscalationAnnual: (1 + e) / (1 + gg.inf) - 1,
      inceptionCostsCents: toCents(vals.costs),
    });
  };
  const lastIncome = (p) => p.rows[p.rows.length - 1].perMonthIncomeCents / 100;

  const p = run(g);
  const nom = isNom(ctx);
  const rows = p.rows;
  const ageOf = (y) => g.rage + y - 1;
  const infl = (y) => Math.pow(1 + g.inf, y - 1);
  const firstReal = rows[0].perMonthIncomeCents / 100;
  const lastReal = lastIncome(p);
  const lastNom = lastReal * infl(years);
  const fc = p.firstCappedYear;
  // What is actually drawn in year one. The band clamps the chosen percentage,
  // so labelling the first income "(1% of the fund)" when the 2.5% floor forced
  // it up stated a rate the income was not paid at.
  const y1 = rows[0];
  const startWords = y1.capped
    ? `${P(y1.appliedRate)} of the fund — not the ${P(g.draw)} you chose: the ${P(band.maxRate, 1)} legal maximum applies`
    : y1.floored
      ? `${P(y1.appliedRate)} of the fund — not the ${P(g.draw)} you chose: the ${P(band.minRate, 1)} legal minimum applies`
      : `${P(y1.appliedRate)} of the fund`;

  const notes = [
    { tone: 'info', text: 'Every year sits inside the legal band by construction. That is a legal fact, not a sustainability one. Before tax.' },
  ];
  if (p.firstFlooredYear) {
    notes.push({ tone: 'info', text: `In year ${p.firstFlooredYear} (age ${ageOf(p.firstFlooredYear)}) the ${P(band.minRate, 1)} floor forces you to draw more than your target.` });
  }

  const ages = rows.map((r) => ageOf(r.year));
  const realBal = rows.map((r) => r.openingCents / 100).concat([p.finalBalanceCents / 100]);
  const balAges = ages.concat([g.rage + years]);
  const nomBal = realBal.map((v, i) => v * Math.pow(1 + g.inf, i));
  const realInc = rows.map((r) => r.perMonthIncomeCents / 100);
  const nomInc = rows.map((r) => (r.perMonthIncomeCents / 100) * infl(r.year));
  const marks = fc ? [{ x: ageOf(fc), label: 'cap binds' }] : [];

  const tableRows = rows.map((r) => {
    const flag = r.capped ? 'ceiling binds' : r.floored ? 'floor binds' : '';
    const fundReal = r.openingCents / 100;
    const incReal = r.perMonthIncomeCents / 100;
    return nom
      ? [String(r.year), String(ageOf(r.year)), R(fundReal * infl(r.year)), P(r.appliedRate), R(incReal * infl(r.year)), R(incReal), flag]
      : [String(r.year), String(ageOf(r.year)), R(fundReal), P(r.appliedRate), R(incReal), R(incReal * infl(r.year)), flag];
  });

  return {
    label: 'In your last planned year the income is',
    headline: nom ? R(lastNom) : R(lastReal),
    unit: nom ? `a month, nominal rands, at age ${ageOf(years)}` : `a month in today's money, at age ${ageOf(years)}`,
    secondary: `It starts at ${R(firstReal)} a month in today's money (${startWords}).` +
      (fc ? ` The ${P(band.maxRate, 1)} ceiling first cuts it in year ${fc} (age ${ageOf(fc)}); after that it falls with the fund.`
        : ` The ${P(band.maxRate, 1)} ceiling never binds before age ${ageOf(years)} on this return.`),
    verdict: fc
      ? { tone: 'warn', text: `The fund never reaches R0 — the income collapses instead. From age ${ageOf(fc)} the law caps what you may draw at ${P(band.maxRate, 1)} of a shrinking fund.` }
      : { tone: 'ok', text: 'Your target income holds for the whole plan on this return.' },
    sentence: `You put ${R(vals.pot)} into a living annuity at age ${g.rage}${vals.costs > 0 ? ` (${R(vals.costs)} of it to costs)` : ''} ` +
      `and draw ${startWords} in the first year — ${R(firstReal)} a month in today's money, ${escWords(vals.incEsc, g, 'annual')}. ` +
      `On a ${P(g.ret2)} return less ${P(g.fee)} fees, with inflation at ${P(g.inf)}, by age ${ageOf(years)} the income is ` +
      `${R(lastReal)} a month in today's money and the fund ends at ${R(p.finalBalanceCents / 100)}. Before tax.`,
    notes,
    charts: [
      {
        type: 'line',
        caption: 'The fund, in today\'s money and nominal',
        desc: `The fund falls from ${R(realBal[0])} to ${R(realBal[realBal.length - 1])} in today's money between age ${g.rage} and ${g.rage + years}; it never reaches zero because the drawdown is a percentage of what is left.`,
        x: { values: balAges, label: 'Age', format: 'age' },
        series: [
          { key: 'real', label: "Today's money", values: realBal, className: 'serie--real' },
          { key: 'nominal', label: 'Nominal', values: nomBal, className: 'serie--nominal' },
        ],
        marks,
        yFormat: 'R',
      },
      {
        type: 'line',
        caption: 'Your monthly income',
        desc: `The monthly income starts at ${R(firstReal)} in today's money and is ${R(lastReal)} at age ${ageOf(years)}${fc ? `; it falls every year once the ceiling binds at age ${ageOf(fc)}` : ''}.`,
        x: { values: ages, label: 'Age', format: 'age' },
        series: [
          { key: 'real', label: "Today's money", values: realInc, className: 'serie--real' },
          { key: 'nominal', label: 'Nominal', values: nomInc, className: 'serie--nominal' },
        ],
        marks,
        yFormat: 'R',
      },
    ],
    table: {
      caption: `Show the projection year by year (${years} rows)`,
      columns: nom
        ? ['Year', 'Age', 'Fund at start (nominal)', 'Drawdown', 'Income a month (nominal)', "Income a month (today's money)", '']
        : ['Year', 'Age', "Fund at start (today's money)", 'Drawdown', "Income a month (today's money)", 'Income a month (nominal)', ''],
      rows: tableRows,
    },
    // The strip recomputes THE HEADLINE, so in the nominal view it must be the
    // nominal figure: the real one beside a nominal headline put R11 250 under
    // "As assumed" next to a headline of R40 320.
    sensitivity: sensitivity(g, (gg) => (nom ? lastIncome(run(gg)) * Math.pow(1 + gg.inf, years - 1) : lastIncome(run(gg))), RETURN_AXES),
    basis: basisOf(g, vals.incEsc === 'iesc' ? ['draw', 'ret2', 'fee', 'inf', 'iesc'] : ['draw', 'ret2', 'fee', 'inf'], [
      ['band', bandText(band)],
      ['plan', `${years} years, age ${g.rage} to ${g.page}`],
      ['timing', 'yearly amount drawn at the start of each policy year'],
      ['tax', 'pre-tax'],
    ]),
    assumptions: bandLedger(band),
    method: `Computed in today's money — rands as at the first payment, the annuity taken to start now at age ${g.rage} — ` +
      'at the real return net of fees, (1+i)(1−f)/(1+CPI)−1; nominal figures inflate at CPI. ' +
      'Each anniversary the target income (the chosen percentage of the starting fund, escalating as chosen) is clamped into ' +
      'the band on that day\'s fund value, drawn at the start of the policy year, and the rest grows. The loop ends on the ' +
      'plan-until age, never on depletion — a percentage of what is left never reaches zero. Pre-tax.',
  };
}

// ─── required-pot ───────────────────────────────────────────────────────────

function requiredPot(vals, g, ctx) {
  const T = 'The pot you need cannot be worked out';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  if (!(vals.income > 0)) return refuse(T, 'The income you want has to be more than R0.');
  if (escalationOf(vals.incEsc, g) === null) return refuse(T, 'Choose how the income escalates: with inflation, at the income-escalation assumption, or level in rands.');
  const freq = escFreqOf(vals.escFreq);
  if (!freq) return refuse(T, 'Choose whether the income steps up once a year or every month.');
  if (!(vals.leave >= 0)) return refuse(T, 'The capital to leave behind cannot be negative.');
  const start = Math.max(g.age, g.rage);
  const term = g.page - start;
  const ytr = start - g.age;
  if (!(term > 0)) return refuse(T, 'The plan-until age must be after the age the income starts. An income for no time needs no pot.');
  if (term > 100) return refuse(T, 'A plan longer than 100 years is not a plan.');

  const band = livingAnnuityBand(setOf(ctx), false);
  const call = (gg) => requiredPotForIncome({
    monthlyIncome: vals.income,
    incomeBasis: 'today',
    termYears: term,
    returnRate: eff(gg.ret2),
    returnBasis: 'nominal',
    annualFee: gg.fee,
    inflation: gg.inf,
    timing: ADVANCE,
    escalation: escalationOf(vals.incEsc, gg),
    escalationFrequency: freq,
    terminalValueToday: vals.leave,
    yearsToRetirement: ytr,
  });
  const r = call(g);
  const nom = isNom(ctx);
  const today = r.requiredPot.today.rands;
  const nominal = r.requiredPot.nominalAtRetirement.rands;

  const notes = [];
  const pres = r.requiredPotIfCapitalPreserved;
  // The lib's preserved pot is a perpetuity of an income that rises with CPI.
  // Against a LEVEL or non-CPI income that is a different income, and the gap
  // between the pots is mostly the price of the escalation — so it is only
  // offered as "the price of leaving the capital intact" where that is true.
  if (pres && vals.incEsc === 'cpi') {
    const diff = pres.today.rands - today;
    notes.push({ tone: 'info', text: `To never touch the capital — drawing only the real return, forever, the income indexed to CPI every month — you would need ${R(pres.today.rands)} in today's money, ${R(Math.abs(diff))} ${diff >= 0 ? 'more' : 'less'}. The gap is the price of leaving the capital intact.` });
  } else if (pres) {
    notes.push({ tone: 'info', text: `No capital-preserving comparison is shown. Drawing only the real return pays an income that rises with CPI, and the income priced here is ${vals.incEsc === 'level' ? 'level in rands' : `rising at ${P(g.iesc)} a year`} — so the gap between the two pots would mostly be the price of a different escalation, not of leaving the capital intact.` });
  } else if (r.capitalPreservedRefusal) {
    notes.push({ tone: 'info', text: `No pot preserves the capital here: ${r.capitalPreservedRefusal}` });
  }
  const rate = r.impliedInitialDrawdownRate.value;
  const within = rate >= band.minRate && rate <= band.maxRate;
  notes.push({
    tone: within ? 'info' : 'warn',
    text: `This pot starts at a ${P(rate)} drawdown (12 × the first payment ÷ the pot) — ${within ? 'inside' : 'outside'} the ${bandText(band)} living-annuity band. A legal drawdown is not automatically a sustainable one.`,
  });
  if (g.age > g.rage) notes.push({ tone: 'info', text: 'You are already past the retirement age set, so this assumes the income starts now.' });
  notes.push({ tone: 'info', text: 'Before tax: the income you draw is taxed as income, so the pot for an after-tax income is larger.' });

  return {
    label: `To retire on ${R(vals.income)} a month you need`,
    headline: nom ? R(nominal) : R(today),
    unit: nom
      ? `nominal rands at age ${start}${ytr > 0 ? `, ${yearsText(ytr)} from now` : ''}`
      : `in today's money, at age ${start}`,
    secondary: ytr > 0
      ? (nom ? `That is ${R(today)} in today's money.` : `That is ${R(nominal)} in the rands of the year you retire.`)
      : 'The income starts now, so today\'s money and nominal agree.',
    sentence: `To draw ${R(vals.income)} a month in today's money from age ${start} to ${g.page} (${yearsText(term)}, ${r.income.months} ` +
      `monthly payments in advance, ${vals.leave > 0 ? `leaving ${R(vals.leave)} in today's money at the end` : 'capital used up by the end'}), ` +
      `${escWords(vals.incEsc, g, freq)}, you need ${R(today)} in today's money when the income starts` +
      `${ytr > 0 ? ` — ${R(nominal)} in the rands of that year` : ''}. That assumes a ${P(g.ret2)} return after retirement ` +
      `less ${P(g.fee)} fees, with inflation at ${P(g.inf)}. Before tax.`,
    notes,
    // Recomputes the HEADLINE, so the nominal view strips the nominal pot.
    sensitivity: sensitivity(g, (gg) => (nom ? call(gg).requiredPot.nominalAtRetirement.rands : call(gg).requiredPot.today.rands), RETURN_AXES),
    basis: basisOf(g, vals.incEsc === 'iesc' ? ['ret2', 'fee', 'inf', 'iesc'] : ['ret2', 'fee', 'inf'], [
      ['term', `${yearsText(term)} from age ${start}`],
      ['income', vals.incEsc === 'level' ? 'level in rands' : `escalating ${freq === 'monthly' ? 'monthly' : 'annually'}`],
      ['timing', 'monthly in advance'],
      ['tax', 'pre-tax'],
    ]),
    assumptions: bandLedger(band),
    method: METHOD_PAYOUT,
  };
}

// ─── living-vs-guaranteed ───────────────────────────────────────────────────

function quoteEscalationOf(vals, g) {
  if (vals.quoteEsc === 'cpi') return g.inf;
  if (vals.quoteEsc === 'fixed') return vals.quoteEscRate;
  if (vals.quoteEsc === 'level') return 0;
  return null;
}

function livingVsGuar(vals, g, ctx) {
  const T = 'The comparison cannot be made';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  if (!(vals.capital > 0)) return refuse(T, 'The capital has to be more than R0.');
  if (!(vals.quote > 0)) return refuse(T, 'Enter the guaranteed monthly income from the quote — it has to be more than R0.');
  const e = quoteEscalationOf(vals, g);
  if (e === null) return refuse(T, 'Choose how the quoted income escalates: with inflation, at a fixed rate, or level in rands.');
  if (!(e > -0.99)) return refuse(T, 'An escalation of -99% or worse leaves no income to compare.');
  const freq = escFreqOf(vals.quoteFreq);
  if (e !== 0 && !freq) return refuse(T, 'Say whether the quoted income steps up once a year or every month — the two differ by about a fortieth over 30 years.');
  const horizon = Math.round(g.page - g.rage);
  if (horizon < 1) return refuse(T, 'The plan-until age must be at least a year after the retirement age.');
  if (horizon > 100) return refuse(T, 'A horizon longer than 100 years is not a plan.');
  const source = String(vals.source == null ? '' : vals.source).trim();

  const call = (gg) => {
    const esc = quoteEscalationOf(vals, gg);
    return livingVsGuaranteed({
      capital: vals.capital,
      guaranteedMonthlyIncome: vals.quote,
      guaranteedEscalationAnnual: esc,
      guaranteedEscalationFrequency: esc === 0 ? null : freq,
      guaranteedQuoteSource: source,
      inflation: gg.inf,
      livingReturnRate: eff(gg.ret2),
      livingReturnBasis: 'nominal',
      livingAnnualFee: gg.fee,
      horizonYears: horizon,
      timing: ADVANCE,
    });
  };
  const r = call(g);
  const w = r.livingAnnuityWinsIf;
  const life = w.netRealReturnForLife.annualEffective;
  const hz = w.netRealReturnForHorizon.annualEffective;
  const death = w.orDeathWithinYearsOfPurchase.years;
  const realNet = netReal(g);
  const living = r.living.depletingOverHorizon.rands;
  const when = freq === 'monthly' ? 'every month' : 'once a year';
  const quoteWords = e === 0 ? 'level in rands'
    : vals.quoteEsc === 'cpi' ? `rising with inflation (${P(g.inf)}) ${when}` : `rising at ${P(e)} a year ${when}`;

  const notes = [
    { tone: 'info', text: `Your assumptions net ${P(realNet)} a year above inflation (${P(g.ret2)} return, ${P(g.fee)} fees, ${P(g.inf)} inflation) — ${realNet > life ? 'above' : 'below'} the for-life bar and ${realNet > hz ? 'above' : 'below'} the ${yearsText(horizon)} bar. A bar is not a forecast.` },
  ];
  if (r.crossoverYears !== null) {
    notes.push({ tone: 'info', text: `The quote starts above the ${R(living)} a month the living annuity pays over ${yearsText(horizon)} (level in today's money), but its buying power falls behind after about ${yearsText(r.crossoverYears)}.` });
  } else if (r.crossoverNote) {
    notes.push({ tone: 'info', text: `No crossover: ${r.crossoverNote}.` });
  }
  notes.push({ tone: 'info', text: 'The guaranteed income is your input. Nothing here prices a guaranteed annuity.' });
  for (const c of r.caveats) notes.push({ tone: 'info', text: c });

  const xs = [];
  const guar = [];
  const liv = [];
  for (let k = 0; k <= horizon; k++) {
    xs.push(k);
    guar.push((vals.quote * Math.pow(1 + e, k)) / Math.pow(1 + g.inf, k));
    liv.push(living);
  }
  const marks = [];
  if (death <= horizon) marks.push({ x: death, label: 'capital repaid' });
  if (r.crossoverYears !== null && r.crossoverYears <= horizon) marks.push({ x: r.crossoverYears, label: 'crossover' });

  return {
    label: 'The living annuity wins if it nets more than',
    headline: P(life),
    unit: 'a year above inflation, after every fee, for life — to match this quote forever',
    secondary: `…or more than ${P(hz)} a year above inflation if you accept a hard stop after ${yearsText(horizon)}, ` +
      `or if death comes within ${yearsText(death)} of purchase — the break-even, counted in years from purchase.`,
    sentence: `You have ${R(vals.capital)}. An insurer quotes ${R(vals.quote)} a month for life, ${quoteWords} (source: "${source}"). ` +
      `Keeping a living annuity instead matches that income for life only if it nets more than ${P(life)} a year above ` +
      `inflation after every fee; over a fixed ${yearsText(horizon)} it needs ${P(hz)}. If death comes within ` +
      `${yearsText(death)} of purchase, the living annuity has left more behind. These are the bars each choice has to ` +
      'clear, not advice on which to take. Before tax.',
    notes,
    charts: [{
      type: 'line',
      caption: 'Each income, in today\'s money',
      desc: `The quoted income (${quoteWords}) against the ${R(living)} a month a living annuity pays for ${yearsText(horizon)} on your assumptions, both in today's money, by years from purchase.`,
      x: { values: xs, label: 'Years from purchase', format: 'int' },
      series: [
        { key: 'guaranteed', label: 'Guaranteed', values: guar, className: 'serie--scenario' },
        { key: 'living', label: `Living, ${horizon}-year`, values: liv, className: 'serie--baseline' },
      ],
      marks,
      yFormat: 'R',
    }],
    sensitivity: sensitivity(g, (gg) => call(gg).livingAnnuityWinsIf.netRealReturnForLife.annualEffective,
      [{ key: 'inf', label: 'Inflation', step: 0.01 }], (v) => P(v)),
    basis: basisOf(g, ['ret2', 'fee', 'inf'], [
      ['quote', `${R(vals.quote)} a month, ${quoteWords}`],
      ['horizon', yearsText(horizon)],
      ['timing', 'monthly in advance'],
      ['tax', 'pre-tax'],
    ]),
    method: 'Both bars are REAL annual effective returns, net of every fee, at which the living annuity pays the quoted income: ' +
      'forever (for life), or for exactly the horizon with nothing left. The quote is valued on its own escalation. The ' +
      'break-even is undiscounted — the years until the guaranteed income has paid back the capital — and is counted from ' +
      'purchase, because an age would need a mortality basis. Pre-tax.',
  };
}

// ─── replacement-ratio ──────────────────────────────────────────────────────

function replacement(vals, g, ctx) {
  const T = 'The replacement ratio cannot be worked out';
  const bad = invalid(vals, g);
  if (bad) return refuse(T, bad);
  if (!(vals.salary > 0)) return refuse(T, 'The salary has to be more than R0 — there is nothing to replace.');
  if (!(vals.contribution >= 0)) return refuse(T, 'Retirement contributions cannot be negative.');
  if (!(vals.income >= 0)) return refuse(T, 'The retirement income cannot be negative.');
  if (!(vals.growth > -0.99)) return refuse(T, 'Salary growth must be above -99% a year.');
  if (vals.useTarget && !(vals.target >= 0 && vals.target <= 2)) return refuse(T, 'A target ratio must be between 0% and 200% of the final salary.');
  if (g.rage < g.age) {
    return refuse(T, 'You are past the retirement age set. This compares your last salary with your first retirement income, so set the retirement age to when you will actually stop working.');
  }

  const call = (gg) => {
    const years = gg.rage - gg.age;
    return replacementRatio({
      currentMonthlySalary: vals.salary,
      salaryGrowthAnnual: vals.growth,
      yearsToRetirement: years,
      monthlyRetirementContribution: vals.contribution,
      firstRetirementIncomeNominal: vals.income * Math.pow(1 + gg.inf, years),
      targetRatio: vals.useTarget ? vals.target : null,
    });
  };
  const r = call(g);
  const nom = isNom(ctx);
  const ytr = g.rage - g.age;
  const d = Math.pow(1 + g.inf, ytr);
  const gross = r.finalSalary.gross.rands;
  const incNom = vals.income * d;
  const show = (x) => (nom ? `${R(x)} nominal` : `${R(x / d)} in today's money`);
  const amount = (x) => R(nom ? x : x / d);
  const basisWords = nom ? 'nominal' : "in today's money";

  let secondary;
  if (r.ratioNetOfContributions !== null) {
    secondary = `${P(r.ratioNetOfContributions, 1)} of your final salary after retirement contributions ` +
      `(${amount(r.finalSalary.netOfRetirementContributions.rands)} of ${amount(gross)} a month, ${basisWords}) — the fairer comparison, since contributions stop when you retire.`;
  } else {
    secondary = 'Your retirement contributions take your whole salary, so there is no net salary to compare with.';
  }

  const notes = [];
  let verdict = null;
  if (r.target) {
    const t = r.target;
    verdict = t.surplusOrShortfallGross >= 0
      ? { tone: 'ok', text: `At or above your ${P(t.value, 0)} target, by ${P(t.surplusOrShortfallGross, 1)} of salary.` }
      : { tone: 'warn', text: `${P(-t.surplusOrShortfallGross, 1)} of salary short of your ${P(t.value, 0)} target — about ${show(t.shortfallIncomeMonthly.rands)} a month more.` };
    notes.push({ tone: 'info', text: 'The target is yours: no authoritative source sets one, and it changes completely with a paid-off bond.' });
  } else if (r.targetRefusal) {
    notes.push({ tone: 'info', text: r.targetRefusal });
  }
  for (const c of r.caveats) notes.push({ tone: 'info', text: c });
  notes.push({ tone: 'info', text: 'Before tax: both the salary and the retirement income are gross.' });

  return {
    label: 'Your first retirement income replaces',
    headline: P(r.ratioGross, 1),
    unit: 'of your final gross salary — first retirement payment against last salary, in the rands of the same month',
    secondary,
    verdict,
    sentence: `You earn ${R(vals.salary)} a month and put ${R(vals.contribution)} of it towards retirement. If your salary grows ` +
      `${P(vals.growth)} a year for ${yearsText(ytr)}, your last salary at age ${g.rage} is ${R(gross)} a month in the rands of that year — ${R(gross / d)} ` +
      `in today's money. A first retirement income of ${R(vals.income)} a month in today's money is ${R(incNom)} in the rands ` +
      `of that month: ${P(r.ratioGross, 1)} of your final salary. Before tax.`,
    notes,
    sensitivity: sensitivity(g, (gg) => call(gg).ratioGross, [{ key: 'inf', label: 'Inflation', step: 0.01 }], (v) => P(v, 1)),
    basis: basisOf(g, ['inf'], [
      ['salary growth', `${P(vals.growth)} a year`],
      ['compared at', `age ${g.rage}`],
      ['tax', 'pre-tax, both sides gross'],
    ]),
    method: 'The salary grows at your salary-growth rate to the retirement month; the retirement income, given in today\'s ' +
      'money, is inflated at CPI to the same month; the ratio is the first retirement payment over the last salary. ' +
      'Contributions grow with the salary. Gross and net-of-contributions ratios are both shown because they sit far apart ' +
      'on the same facts. Pre-tax.',
  };
}

// ─── The descriptors ────────────────────────────────────────────────────────

const POT_BASES = [
  ['fixed-term', 'Fixed term — the capital runs out after N years'],
  ['preserve', 'Preserve — draw only the real return, forever'],
  ['leave', 'Fixed term, leaving capital behind'],
];

export const CALCULATORS = [
  {
    id: 'income-from-pot',
    group: 'g-draw',
    title: 'What monthly income will my pot pay?',
    question: 'I have a lump sum. What monthly income does it pay — and for how long?',
    synonyms: ['income from lump sum', 'monthly income from savings', 'annuity income', 'drawdown income', 'how much can I draw', 'pension from pot', 'retirement income from capital'],
    uses: ['ret2', 'fee', 'inf', 'iesc'],
    inputs: [
      { key: 'pot', label: "Your pot, in today's money", kind: 'money', dflt: 5000000, step: 100000, min: 0 },
      { key: 'basis', label: 'How long it must pay', kind: 'enum', dflt: 'fixed-term', options: POT_BASES },
      { key: 'term', label: 'Term', kind: 'num', dflt: 25, step: 1, min: 1, max: 60, suffix: 'years' },
      { key: 'leave', label: "Capital to leave at the end (today's money)", kind: 'money', dflt: 1000000, step: 100000, min: 0 },
      { key: 'incEsc', label: 'Income escalation', kind: 'enum', dflt: 'cpi', options: ESC_OPTIONS },
      { key: 'escFreq', label: 'Escalation steps', kind: 'enum', dflt: 'annual', options: ESC_FREQ_OPTIONS },
    ],
    compute: guarded('This income cannot be worked out', incomeFromPot),
  },
  {
    id: 'money-last',
    group: 'g-draw',
    title: 'How long will my money last?',
    question: 'At a given monthly income, how long does my pot last?',
    synonyms: ['how long will my savings last', 'run out of money', 'drawdown longevity', 'years of income', 'depletion age', 'retirement money last'],
    uses: ['ret2', 'fee', 'inf', 'iesc', 'rage', 'page'],
    inputs: [
      { key: 'pot', label: 'Your pot at the start', kind: 'money', dflt: 3000000, step: 100000, min: 0 },
      // Not "(today's money)": the pot and income are as at the first payment,
      // at the retirement age; this calculator never deflates back to today.
      { key: 'income', label: 'Monthly income, first payment', kind: 'money', dflt: 20000, step: 1000, min: 0 },
      { key: 'incEsc', label: 'Income escalation', kind: 'enum', dflt: 'cpi', options: ESC_OPTIONS },
      { key: 'escFreq', label: 'Escalation steps', kind: 'enum', dflt: 'annual', options: ESC_FREQ_OPTIONS },
    ],
    compute: guarded('How long this lasts cannot be worked out', moneyLast),
  },
  {
    id: 'safe-withdrawal-rate',
    group: 'g-draw',
    title: 'How much can I withdraw each year and still have it last?',
    question: 'What share of my pot can I draw each year — and how does that depend on how long it must last?',
    synonyms: ['safe withdrawal rate', '4% rule', 'four percent rule', 'sustainable withdrawal', 'withdrawal rate table', 'bengen'],
    uses: ['ret2', 'fee', 'inf'],
    inputs: [
      { key: 'pot', label: 'Your pot', kind: 'money', dflt: 5000000, step: 100000, min: 0 },
      { key: 'horizon', label: 'How long it must last', kind: 'num', dflt: 30, step: 1, min: 1, max: 60, suffix: 'years' },
      { key: 'freq', label: 'Withdrawals', kind: 'enum', dflt: 'monthly', options: [['monthly', 'Monthly'], ['annual', 'Once a year']] },
      { key: 'timing', label: 'Taken', kind: 'enum', dflt: ADVANCE, options: [[ADVANCE, 'At the start of each period (in advance)'], [ARREAR, 'At the end of each period (in arrear)']] },
    ],
    compute: guarded('The withdrawal rate cannot be worked out', safeRate),
  },
  {
    id: 'living-annuity-band',
    group: 'g-draw',
    title: 'Is my living annuity drawdown legal — and will it last?',
    question: 'Is my chosen drawdown inside the regulated band, and — a separate question — is it sustainable?',
    synonyms: ['living annuity drawdown limits', '2.5% 17.5%', 'drawdown band', 'GN 290', 'living annuity rules', 'maximum drawdown', 'minimum drawdown'],
    uses: ['draw', 'ret2', 'fee', 'inf', 'rage', 'page'],
    inputs: [
      { key: 'pot', label: 'Value of the living annuity', kind: 'money', dflt: 5000000, step: 100000, min: 0 },
      { key: 'contract', label: 'Contract concluded', kind: 'enum', dflt: 'post2007', options: [['post2007', 'On or after 21 February 2007'], ['pre2007', 'Before 21 February 2007']] },
      { key: 'testPoint', label: 'Tested', kind: 'enum', dflt: 'anniversary', options: [['anniversary', 'On the contract anniversary'], ['inception', 'At inception (net of costs)']] },
      { key: 'costs', label: 'Inception costs', kind: 'money', dflt: 0, step: 1000, min: 0 },
    ],
    compute: guarded('The drawdown cannot be checked', laBand),
  },
  {
    id: 'living-annuity-projection',
    group: 'g-draw',
    title: 'Project my living annuity year by year',
    question: 'If I draw a chosen percentage from my living annuity, what happens to the fund and my income each year?',
    synonyms: ['living annuity projection', 'living annuity forecast', 'drawdown projection', 'living annuity income over time', 'capital and income path'],
    uses: ['draw', 'ret2', 'fee', 'inf', 'iesc', 'rage', 'page'],
    inputs: [
      { key: 'pot', label: 'Amount invested', kind: 'money', dflt: 5000000, step: 100000, min: 0 },
      { key: 'incEsc', label: 'Target income escalation', kind: 'enum', dflt: 'cpi', options: ESC_OPTIONS },
      { key: 'costs', label: 'Inception costs', kind: 'money', dflt: 0, step: 1000, min: 0 },
    ],
    compute: guarded('The projection cannot be run', laProjection),
  },
  {
    id: 'required-pot',
    group: 'g-draw',
    title: 'How much do I need to retire?',
    question: "How much do I need to retire on a chosen monthly income, in today's money?",
    synonyms: ['retirement number', 'how much to retire', 'capital needed', 'required retirement savings', 'target pot', 'nest egg'],
    uses: ['ret2', 'fee', 'inf', 'iesc', 'age', 'rage', 'page'],
    inputs: [
      { key: 'income', label: "Monthly income you want (today's money)", kind: 'money', dflt: 25000, step: 1000, min: 0 },
      { key: 'incEsc', label: 'Income escalation', kind: 'enum', dflt: 'cpi', options: ESC_OPTIONS },
      { key: 'escFreq', label: 'Escalation steps', kind: 'enum', dflt: 'annual', options: ESC_FREQ_OPTIONS },
      { key: 'leave', label: "Capital to leave at the end (today's money)", kind: 'money', dflt: 0, step: 100000, min: 0 },
    ],
    compute: guarded('The pot you need cannot be worked out', requiredPot),
  },
  {
    id: 'living-vs-guaranteed',
    group: 'g-draw',
    title: 'When does a living annuity beat a guaranteed one?',
    question: 'Compare keeping a living annuity with buying a guaranteed annuity: what would each have to beat?',
    synonyms: ['living annuity vs life annuity', 'guaranteed annuity', 'annuity comparison', 'break-even annuity', 'should I annuitise', 'life annuity quote'],
    uses: ['ret2', 'fee', 'inf', 'rage', 'page'],
    inputs: [
      { key: 'capital', label: 'Capital to annuitise', kind: 'money', dflt: 5000000, step: 100000, min: 0 },
      { key: 'quote', label: 'Guaranteed monthly income quoted (first payment)', kind: 'money', dflt: 27500, step: 500, min: 0 },
      { key: 'quoteEsc', label: 'Quoted income escalation', kind: 'enum', dflt: 'cpi', options: [['cpi', 'Rises with inflation (CPI)'], ['fixed', 'Rises at a fixed rate'], ['level', 'Level in rands']] },
      // pct bounds are DECIMALS: calcpage compares the parsed decimal against them.
      { key: 'quoteEscRate', label: 'Fixed escalation (if chosen)', kind: 'pct', dflt: 0.05, step: 0.5, min: 0, max: 0.2 },
      { key: 'quoteFreq', label: 'Quote escalation steps', kind: 'enum', dflt: 'annual', options: ESC_FREQ_OPTIONS },
      { key: 'source', label: 'Where the quote came from', kind: 'text', dflt: "Illustrative figure — replace with your insurer's quote" },
    ],
    compute: guarded('The comparison cannot be made', livingVsGuar),
  },
  {
    id: 'replacement-ratio',
    group: 'g-draw',
    title: 'How much of my salary will my retirement income replace?',
    question: 'What share of my final salary will my first retirement income be?',
    synonyms: ['replacement ratio', 'income replacement', 'pension as percentage of salary', '75% of salary', 'retirement income ratio'],
    uses: ['inf', 'age', 'rage'],
    inputs: [
      { key: 'salary', label: 'Gross monthly salary today', kind: 'money', dflt: 45000, step: 1000, min: 0 },
      { key: 'contribution', label: 'Monthly retirement contribution today', kind: 'money', dflt: 6750, step: 250, min: 0 },
      { key: 'income', label: "First retirement income a month (today's money)", kind: 'money', dflt: 25000, step: 1000, min: 0 },
      { key: 'growth', label: 'Salary growth a year', kind: 'pct', dflt: 0.055, step: 0.5, min: -0.1, max: 0.3 },
      { key: 'useTarget', label: 'Compare with a target ratio', kind: 'bool', dflt: false },
      { key: 'target', label: 'Target ratio', kind: 'pct', dflt: 0.75, step: 5, min: 0, max: 2 },
    ],
    compute: guarded('The replacement ratio cannot be worked out', replacement),
  },
];
