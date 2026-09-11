// The retirement plan — the flagship, and the place the user's two questions
// are answered.
//
// THE ONE IMPORTANT DECISION IN THIS FILE: the two questions are ONE plan.
//
//   "if I put 20,000 a month away for 20 years … what is that in today's money"
//   "if I have x lumpsum today, and I contribute X per month for the next 20
//    years, what will the monthly payout be"
//
// They are the accumulation and decumulation halves of the same thing. So there
// is one model, computed once, and both the deck cards and the plan page are
// views onto it. Computed separately they would eventually disagree — a
// different timing default, a different fee convention — and a user would have
// no way to tell which half was wrong.
//
// A PAYOUT WITH NO TERM IS NOT AN ANSWER. "R26,000 a month" for how long? The
// drawdown term `dyrs` is therefore an input in its own right, stated in the
// sentence the user reads, rather than something derived from an age they
// never mentioned.

import { annualEffective } from '../lib/rates.js';
import { accumulate, accumulationPath, LEVEL_NOMINAL, ESCALATING, ANNUAL_STEPS } from '../lib/contributions.js';
import { projectRetirementPayout, PAYOUT_BASIS, ESCALATION_FREQUENCY } from '../lib/payout.js';
import { getLocal, setLocal, getGlobal } from './store.js';

export const PLAN_ID = 'retire';

/** Local inputs of the plan, and their defaults. Globals live in store.js. */
export const PLAN_INPUTS = [
  { key: 'pot', kind: 'money', dflt: 250000, step: 10000, min: 0, max: 1e10, label: 'What you have already' },
  { key: 'mon', kind: 'money', dflt: 20000, step: 500, min: 0, max: 1e8, label: 'Monthly contribution' },
  { key: 'yrs', kind: 'num', dflt: 20, step: 1, min: 1, max: 70, label: 'Contributing for', suffix: 'years' },
  { key: 'dyrs', kind: 'num', dflt: 30, step: 1, min: 1, max: 60, label: 'Then drawing an income for', suffix: 'years' },
  { key: 'shape', kind: 'enum', dflt: 'level', label: 'The contribution is',
    options: [['level', 'the same rands every month'], ['rising', 'rising with inflation each year']] },
  { key: 'tim', kind: 'enum', dflt: 'advance', label: 'Contributions are paid',
    options: [['advance', 'at the start of each month'], ['arrear', 'at the end of each month']] },
];

export const PLAN_GLOBALS = ['age', 'ret', 'ret2', 'inf', 'fee', 'iesc'];

export function planValues() {
  const v = Object.create(null);
  for (const i of PLAN_INPUTS) v[i.key] = getLocal(PLAN_ID, i.key, i.dflt);
  for (const key of PLAN_GLOBALS) v[key] = getGlobal(key);
  return v;
}

export function setPlan(key, value, opts) { setLocal(PLAN_ID, key, value, opts); }

/**
 * Compute the whole plan. Never throws: refusals from the lib layer are caught
 * and returned as `…Error` fields, so a view can render the reason instead of a
 * blank card.
 */
export function computePlan(v) {
  const timing = v.tim === 'arrear' ? 'arrear' : 'advance';
  const years = Math.max(1, Math.round(v.yrs));
  const drawYears = Math.max(1, Math.round(v.dyrs));
  const rising = v.shape === 'rising';

  const out = {
    input: v, timing, years, drawYears,
    retireAge: v.age + years,
    endAge: v.age + years + drawYears,
  };

  const common = {
    openingBalance: 0,
    contribution: v.mon,
    termYears: years,
    periodsPerYear: 12,
    grossReturn: annualEffective(v.ret),
    inflation: v.inf,
    annualFee: v.fee,
    timing,
  };

  // ── Question 1: what the contributions come to, in today's money ────────
  //
  // BOTH readings of "R20,000 a month" are computed, never just one. A level
  // R20,000 and an R20,000 that rises with inflation are different cashflows
  // that differ by more than half over twenty years; picking one silently
  // would answer a question the user did not ask.
  try {
    out.level = accumulate({ ...common, cashflow: LEVEL_NOMINAL });
    // contributions.js and payout.js each have their own escalation enum —
    // ANNUAL_STEPS here, ESCALATION_FREQUENCY.ANNUAL below. They are not
    // interchangeable strings, and passing one to the other is refused.
    out.rising = accumulate({ ...common, cashflow: ESCALATING, escalation: v.inf, escalationFrequency: ANNUAL_STEPS });
    out.contributions = rising ? out.rising : out.level;
  } catch (err) {
    out.contributionsError = err;
  }

  // ── Question 2: the pot, and what it pays ───────────────────────────────
  try {
    out.payout = projectRetirementPayout({
      lumpSum: v.pot,
      monthlyContribution: v.mon,
      contributionEscalationAnnual: rising ? v.inf : 0,
      contributionEscalationFrequency: rising ? ESCALATION_FREQUENCY.ANNUAL : null,
      accumulationYears: years,
      preRetirementReturn: annualEffective(v.ret),
      preRetirementReturnBasis: 'nominal',
      preRetirementFee: v.fee,
      postRetirementReturn: annualEffective(v.ret2),
      postRetirementReturnBasis: 'nominal',
      postRetirementFee: v.fee,
      inflation: v.inf,
      accumulationTiming: timing,
      drawdownTiming: 'advance',
      basis: PAYOUT_BASIS.FIXED_TERM,
      retirementYears: drawYears,
      incomeEscalation: v.iesc,
      incomeEscalationFrequency: ESCALATION_FREQUENCY.ANNUAL,
    });
  } catch (err) {
    out.payoutError = err;
  }

  // ── The path, for the chart ─────────────────────────────────────────────
  try {
    out.path = accumulationPath({
      ...common,
      openingBalance: v.pot,
      cashflow: rising ? ESCALATING : LEVEL_NOMINAL,
      escalation: rising ? v.inf : undefined,
      escalationFrequency: rising ? ANNUAL_STEPS : undefined,
    });
  } catch (err) {
    out.pathError = err;
  }

  return out;
}

/** The plan with some inputs changed — for sensitivity and ranges. */
export function planWith(v, changes) {
  return computePlan({ ...v, ...changes });
}

/** The first monthly income in today's money, or NaN if the plan could not price one. */
export function incomeToday(plan) {
  try { return plan.payout.payout.income.firstPayment.today.rands; } catch { return NaN; }
}

/** What the contributions alone come to in today's money, or NaN. */
export function contributionsToday(plan) {
  try { return plan.contributions.todaysMoneyCents / 100; } catch { return NaN; }
}
