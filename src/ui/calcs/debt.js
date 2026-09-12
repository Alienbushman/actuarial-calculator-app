// Debt: bonds, vehicle finance, and the true cost of credit.
//
// Every loan here is priced the way a South African bank quotes it: a NOMINAL
// annual rate compounded monthly (nominalMonthly, never eff), monthly
// instalments in arrears, interest on the level monthly basis the instalment
// is built on. rate-basis is the one screen that sets that model beside daily
// accrual, because daily accrual is where a statement drifts from a schedule.
//
// Rates are entered as PRIME PLUS A MARGIN rather than as a bare percentage.
// Prime is a published figure (rates.prime in the assumptions registry, which
// the user can edit), so it is read through ctx.set like every other published
// number; the margin is the part that is genuinely the borrower's, and it is
// how SA lenders quote a bond anyway ("prime minus 0.5").
//
// Money a loan pays over years is projected money, so every total below is
// shown in today's money first (each payment deflated month by month at the
// CPI global) and nominally second, swapped when ctx.view is 'nom'. The
// instalment itself is a contractual rand amount and is quoted as it will
// appear on the debit order.
//
// A statutory figure is never typed here. true-cost-credit prices the
// initiation fee on the borrower's quote rather than on the NCA caps (which
// the registry holds as nca.bondInitiationFee* and the buy-to-let calculator
// applies). The CGT inclusion rate and the dividends withholding rate are in
// the registry (cgt.inclusionRateIndividual, dividends.withholdingRate), so
// bond-vs-invest reads them through ctx.set and compares against shares and
// dividends; an earlier version refused those two comparisons on the claim
// that the registry lacked them, and a refusal that names an absent record
// becomes a false statement the day the record ships — test/calcs-debt.test.js
// now guards the source against that claim.

import { instalment, amortisationSchedule, extraPaymentEffect, lumpSumPrepayment, interestOnlyLoan, trueCostOfCredit, bondPrepaymentHurdle, rateBasisComparison, DAY_COUNT } from '../../lib/amortise.js';
import { perPeriod } from '../../lib/rates.js';
import { annuityPvFactor, discountFactor, ARREAR } from '../../lib/tvm.js';
import { value as assumptionValue, get as assumptionRecord, withOverrides, taxTable } from '../../lib/assumptions.js';
import { taxDataFromAssumptions, taxDelta } from '../../lib/satax.js';
import { R, Rc, RcFromCents, P, yearsText, eff, nominalMonthly, refuse, sensitivity, basisOf, signedPct } from './common.js';

const PPY = 12;
const LEVEL = DAY_COUNT.LEVEL_PERIODIC;
const DAILY = DAY_COUNT.ACTUAL_365_DAILY;
const MAX_MONTHS = 1200;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const LOAN_METHOD =
  'Level annuity: the instalment comes from the nominal rate divided by 12 each month, is rounded half-up ' +
  'to the cent, and falls at the end of each month. Interest is charged on the level monthly basis the bank ' +
  'quotes on; the bank actually accrues daily, which costs slightly more (see "Why does my bank statement ' +
  'drift from the schedule?"). Totals use the exact instalment. Today\'s-money figures deflate each payment ' +
  'at the CPI assumption, month by month.';

/* ── small helpers ─────────────────────────────────────────────────────── */

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** "3 months", "1 payment" — a count with its noun, singular when it is one. */
function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/**
 * A whole number of months as words: "7 months", "1 year", "5 years 9 months".
 * yearsText(7 / 12) would say "0 years 7 months", which reads as a glitch.
 */
function monthsText(m) {
  const y = Math.floor(m / PPY);
  const r = m - y * PPY;
  if (y === 0) return plural(r, 'month');
  return r === 0 ? plural(y, 'year') : `${plural(y, 'year')} ${plural(r, 'month')}`;
}

/**
 * The term a borrower actually pays, from a lib term and its final payment.
 * The lib's term is the ceiling of a floating-point log, so a loan that
 * clears exactly after 420 payments can come back as 421 with a final payment
 * of R0.00 — one payment too many on the card. A final payment below half a
 * cent is no payment at all, and the loan ended a month earlier.
 */
function paidTerm(periods, finalPayment) {
  return periods > 1 && isNum(finalPayment) && finalPayment < 0.005 ? periods - 1 : periods;
}

/** A saving that can be negative, said in words rather than as "you save -R 5". */
function saving(v) {
  return v >= 0 ? `${R(v)} saved` : `${R(-v)} lost`;
}

/** Nominal interest saved, which can only be zero or more at a rate of zero or more. */
function interestText(v) {
  return v >= 0 ? `${R(v)} of interest saved` : `${R(-v)} more interest`;
}

/** A difference that can be negative: "R 5 more" or "R 5 less". */
function moreLess(v) {
  return `${R(Math.abs(v))} ${v >= 0 ? 'more' : 'less'}`;
}

function cap(s) {
  const t = String(s || '').trim();
  if (!t) return t;
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : first + '.';
}

/** The active assumption set; the shipped defaults when the host passed none. */
function activeSet(ctx) {
  return ctx && ctx.set ? ctx.set : withOverrides({});
}

function detailOf(err) {
  const d = err && err.detail;
  if (d && isNum(d.minimumViablePayment)) {
    return `The smallest payment that stops the balance growing is ${Rc(d.minimumViablePayment)} a month.`;
  }
  return null;
}

/**
 * Wrap a compute so a lib refusal becomes a refusal card with the lib's own
 * written reason, while a binding bug (a TypeError or ReferenceError) still
 * throws — those must fail a test, not render as a polite card.
 */
function guarded(title, fn) {
  return function compute(vals, globals, ctx) {
    try {
      return fn(vals || {}, globals || {}, ctx || { view: 'real' });
    } catch (err) {
      if (err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError) throw err;
      const reason = (err && (err.reason || err.message)) || 'The inputs do not describe a loan this can price.';
      return refuse(title, reason, detailOf(err));
    }
  };
}

function marginInput(dflt) {
  return {
    key: 'margin', label: 'Your rate: prime plus', kind: 'pct', dflt,
    step: 0.25, min: -0.1, max: 0.4, suffix: 'percentage points; negative if below prime',
  };
}

/**
 * The loan as the calculators use it, or a refusal. The rate is prime (read
 * through the active set) plus the borrower's margin, tagged nominal-monthly.
 */
function loanTerms(amount, years, margin, set) {
  if (!isNum(amount) || amount <= 0) {
    return refuse('Nothing to borrow', 'Enter an amount above zero. A loan of R0 has no instalment and no cost.');
  }
  if (!isNum(years) || years <= 0) {
    return refuse('No term', 'Enter a term above zero years. A loan repaid over no time is not a loan.');
  }
  const n = Math.round(years * PPY);
  if (n < 1) {
    return refuse('Term shorter than a month', 'The shortest loan this prices is one monthly instalment. Enter a term of at least 1/12 of a year.');
  }
  if (n > MAX_MONTHS) {
    return refuse('Term too long', `A ${yearsText(years)} term is ${n} monthly payments; this prices up to ${MAX_MONTHS} (100 years).`);
  }
  if (!isNum(margin)) {
    return refuse('No rate', 'Enter your rate as prime plus (or minus) a margin in percentage points.');
  }
  const prime = assumptionValue('rates.prime', set);
  const j = prime + margin;
  if (!isNum(j) || j < 0) {
    return refuse(
      'A negative interest rate',
      `Prime (${P(prime)}) ${margin < 0 ? 'minus' : 'plus'} ${P(Math.abs(margin))} is ${P(j)}. A lender charging a negative rate would be paying you to borrow, and there is no instalment formula for that agreement.`
    );
  }
  return { principal: amount, n, years: n / PPY, prime, margin, j, i: j / PPY, rate: nominalMonthly(j) };
}

function rateText(L) {
  const sign = L.margin >= 0 ? 'plus' : 'minus';
  return `${P(L.j)} a year (prime ${P(L.prime)} ${sign} ${P(Math.abs(L.margin))}), nominal compounded monthly`;
}

function effOf(L) {
  return Math.pow(1 + L.i, PPY) - 1;
}

function loanBasis(globals, keys, L, extra) {
  return basisOf(globals, keys, [
    ['loan rate', `${P(L.j)} nominal, compounded monthly`],
    ['effective', P(effOf(L))],
    ['payments', 'monthly, in arrears'],
    ['interest', 'level monthly (the quote basis)'],
    ...(extra || []),
  ]);
}

/** The prime-rate ledger row: published, dated, and marked if the user moved it. */
function primeLedger(set) {
  const rec = assumptionRecord('rates.prime');
  const v = assumptionValue('rates.prime', set);
  const overridden = Boolean(set && Array.isArray(set.overridden) && set.overridden.includes('rates.prime'));
  // The tier chip says "published", but the registry records that no primary
  // publication of prime was reached. The ledger must not upgrade that.
  const doubt = rec.confidence && rec.confidence !== 'verified'
    ? `; ${rec.confidence} — check your lender's current prime`
    : '';
  return {
    label: `${rec.label}, nominal compounded monthly (as of ${rec.asOf}${doubt})`,
    value: P(v),
    tier: rec.tier,
    overridden,
    was: overridden ? P(rec.value) : null,
  };
}

/** A ledger row for a statutory fraction (the CGT inclusion rate, the dividends withholding rate), marked if the user moved it. */
function statutoryLedger(id, set) {
  const rec = assumptionRecord(id);
  const v = assumptionValue(id, set);
  const overridden = Boolean(set && Array.isArray(set.overridden) && set.overridden.includes(id));
  const doubt = rec.confidence && rec.confidence !== 'verified' ? `; ${rec.confidence}` : '';
  return {
    label: `${rec.label} (as of ${rec.asOf}${doubt})`,
    value: P(v, 0),
    tier: rec.tier,
    overridden,
    was: overridden ? P(rec.value, 0) : null,
  };
}

/** The monthly rate equivalent to the CPI global, which is an effective annual rate. */
function cpiMonthly(inf) {
  return perPeriod(eff(inf), PPY);
}

/** Present value at CPI of a level monthly payment for n months, in arrears. */
function pvLevel(pmt, im, n) {
  if (n <= 0) return 0;
  return pmt * annuityPvFactor(im, n, ARREAR);
}

function pvAt(amount, im, t) {
  return amount * discountFactor(im, t);
}

/** "R x in today's money (R y nominal)", in whichever order the view asks for. */
function both(ctx, real, nominal) {
  return ctx.view === 'nom'
    ? `${R(nominal)} nominal (${R(real)} in today's money)`
    : `${R(real)} in today's money (${R(nominal)} nominal)`;
}

/** One saving, on the view's primary basis, in words that survive a negative. */
function one(ctx, real, nominal) {
  return ctx.view === 'nom' ? `${saving(nominal)} nominal` : `${saving(real)} in today's money`;
}

function warnNotes(list, skip) {
  const out = [];
  for (const w of list || []) {
    if (skip && skip.test(w)) continue;
    out.push({ tone: 'warn', text: cap(w) });
  }
  return out;
}

/**
 * A what-if strip over the LOAN RATE, which is a local input rather than a
 * global, so its cells carry no `set` and are not clickable. Most SA bonds are
 * prime-linked, so this is the sensitivity that matters for an instalment.
 */
function rateStrip(baseJ, fn, fmt, caption) {
  let base;
  try { base = fn(baseJ); } catch { return null; }
  if (!isNum(base)) return null;
  const cells = [{ k: 'As entered', v: fmt(base), delta: '', base: true }];
  for (const d of [-0.01, 0.01, 0.02]) {
    const j = baseJ + d;
    if (j < 0) continue;
    let v = null;
    try { v = fn(j); } catch { v = null; }
    const ok = isNum(v);
    cells.push({
      k: `Rate ${P(j)}`,
      v: ok ? fmt(v) : '—',
      delta: ok && base !== 0 ? signedPct((v - base) / Math.abs(base)) : '',
      base: false,
    });
  }
  return {
    cells,
    caption: caption || 'If prime moves by a point or two. Almost every SA home loan is prime-linked, so the rate you have today is not the rate you will have in year eight.',
  };
}

/** x positions for a chart: whole years, plus the final part-year if there is one. */
function yearsX(months) {
  const xs = [];
  for (let y = 0; y * PPY <= months; y++) xs.push(y);
  if (months % PPY !== 0) xs.push(months / PPY);
  return xs;
}

/**
 * The balance at each x in yearsX(months), by a plain month-by-month walk.
 * For CHARTS only — every headline number comes from the lib.
 */
function yearlyPath(opening, i, payAt, months) {
  const out = [opening];
  let b = opening;
  for (let t = 1; t <= months; t++) {
    if (b > 0) {
      b = b * (1 + i) - payAt(t);
      if (b < 0.005) b = 0;
    }
    if (t % PPY === 0 || t === months) out.push(b);
  }
  return out.slice(0, yearsX(months).length);
}

function daysInMonth(y, m) {
  if (m === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

function signedRate(v) {
  if (!isNum(v)) return '—';
  return `${v >= 0 ? '+' : '−'}${P(Math.abs(v))}`;
}

// The decimal separator the formatters use, so a bare number written here
// ("4,9 basis points") matches the rates and rands beside it.
const DEC = P(0.5, 1).includes(',') ? ',' : '.';

function dec(x, d) {
  return isNum(x) ? x.toFixed(d).replace('.', DEC) : '—';
}

/** What the final row absorbs, formatted and named part by part. */
function finalRowText(last) {
  const parts = [];
  if (last.balloonCents !== 0) parts.push(`the ${RcFromCents(last.balloonCents)} balloon`);
  if (last.basisShortfallCents !== 0) {
    parts.push(`${RcFromCents(Math.abs(last.basisShortfallCents))} ${last.basisShortfallCents > 0 ? 'left over by' : 'given back by'} daily accrual`);
  }
  if (last.planDepartureCents) {
    // Extra payments, a lump sum, escalation or an interest-only phase move the
    // final payment away from the priced instalment. amortise.js books that gap
    // to planDepartureCents and leaves residualCents for rounding alone, so a
    // row that read only the rounding residue would call a final payment far
    // below the instalment "exact".
    parts.push(`${RcFromCents(Math.abs(last.planDepartureCents))} ${last.planDepartureCents > 0 ? 'left over by' : 'given back by'} paying other than the level instalment (extra payments, a lump sum, escalation or an interest-only phase)`);
  }
  if (last.residualCents !== 0) {
    parts.push(`${RcFromCents(Math.abs(last.residualCents))} ${last.residualCents > 0 ? 'left over by' : 'given back by'} rounding the instalment to the cent`);
  }
  if (parts.length === 0) return '';
  const tail = parts.pop();
  return parts.length ? `${parts.join(', ')} and ${tail}` : tail;
}

/* ── the calculators ───────────────────────────────────────────────────── */

export const CALCULATORS = [

  // ── bond-repayment ─────────────────────────────────────────────────────
  {
    id: 'bond-repayment',
    group: 'g-debt',
    title: 'Work out your bond repayment',
    question: 'If I borrow this much over this many years at this rate, what is my monthly instalment — and what does the loan cost in total?',
    synonyms: ['bond calculator', 'home loan calculator', 'mortgage repayment', 'monthly instalment', 'bond repayment', 'how much is my bond', 'home loan instalment', 'loan repayment'],
    uses: ['inf'],
    inputs: [
      { key: 'amount', label: 'Amount you borrow', kind: 'money', dflt: 1500000, step: 50000, min: 0 },
      { key: 'years', label: 'Term', kind: 'num', dflt: 20, step: 1, min: 1, max: 40, suffix: 'years' },
      marginInput(0),
    ],
    compute: guarded('This bond cannot be priced', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.amount, vals.years, vals.margin, set);
      if (L.refusal) return L;
      const args = { principal: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n, timing: ARREAR, dayCountBasis: LEVEL };
      const q = instalment(args);
      const im = cpiMonthly(globals.inf);
      const paidNom = q.totalPaidExact;
      const paidReal = pvLevel(q.instalmentExact, im, L.n);
      const lastReal = pvAt(q.instalmentExact, im, L.n);
      const interest = q.totalInterestExact;
      const nom = ctx.view === 'nom';

      const notes = [];
      notes.push({ tone: 'info', text: `Your first payment is ${Rc(q.firstPayment.interest)} interest and ${Rc(q.firstPayment.capital)} capital.` });
      if (q.crossoverPeriod === 1) {
        notes.push({ tone: 'info', text: 'Capital outweighs interest from the very first payment.' });
      } else if (q.crossoverPeriod) {
        notes.push({ tone: 'info', text: `Capital overtakes interest only at payment ${q.crossoverPeriod} — in year ${Math.ceil(q.crossoverPeriod / PPY)} of ${Math.ceil(L.n / PPY)}.` });
      } else {
        notes.push({ tone: 'warn', text: 'At this rate interest outweighs capital in every payment of the loan.' });
      }
      notes.push({ tone: 'info', text: `A fixed instalment shrinks in real terms: at ${P(globals.inf)} CPI your last payment is worth ${R(lastReal)} in today's money.` });
      notes.push({ tone: 'info', text: `${P(L.j)} compounded monthly is ${P(q.basis.effectiveAnnualQuoted)} effective a year. The bank accrues interest daily, which costs ${P(q.basis.effectiveAnnualDailyAccrual)}: the reason a statement drifts a few rand from any schedule.` });
      notes.push(...warnNotes(q.warnings));

      const segments = [{ label: `Capital ${R(L.principal)}`, value: L.principal, tone: 'accent' }];
      if (interest > 0) segments.push({ label: `Interest ${R(interest)}`, value: interest, tone: 'warn' });

      return {
        label: 'Your instalment',
        headline: Rc(q.instalment),
        unit: '/ month, level while the rate holds',
        value: q.instalment,
        secondary: nom
          ? `Total repaid ${R(paidNom)} nominal over ${monthsText(L.n)} · ${R(paidReal)} in today's money`
          : `Total repaid ${R(paidReal)} in today's money over ${monthsText(L.n)} · ${R(paidNom)} nominal`,
        verdict: interest > 0
          ? { tone: q.interestMultipleOfPrincipal >= 1 ? 'warn' : 'ok', text: `Interest adds ${R(interest)} nominal — ${dec(q.interestMultipleOfPrincipal, 2)} times what you borrowed.` }
          : { tone: 'ok', text: 'At a zero rate you repay exactly what you borrowed.' },
        sentence: `You borrow ${R(L.principal)} over ${monthsText(L.n)} at ${rateText(L)}, repaid in ${L.n === 1 ? 'one monthly instalment' : `${L.n} equal monthly instalments`} at the end of each month.`,
        notes,
        charts: [{ type: 'split', caption: `Where your ${R(paidNom)} of payments goes (nominal)`, segments }],
        sensitivity: rateStrip(L.j, (j) => instalment({ ...args, annualRate: nominalMonthly(j) }).instalment, Rc),
        basis: loanBasis(globals, ['inf'], L),
        assumptions: [primeLedger(set)],
        method: LOAN_METHOD,
      };
    }),
  },

  // ── amortisation ───────────────────────────────────────────────────────
  {
    id: 'amortisation',
    group: 'g-debt',
    title: 'See every payment on your loan, to the cent',
    question: 'How much of each payment is interest and how much is capital, and what do I still owe each year?',
    synonyms: ['amortisation schedule', 'amortization table', 'repayment schedule', 'loan schedule', 'bond statement', 'interest and capital', 'outstanding balance'],
    uses: ['inf'],
    inputs: [
      { key: 'amount', label: 'Amount you borrow', kind: 'money', dflt: 1500000, step: 50000, min: 0 },
      { key: 'years', label: 'Term', kind: 'num', dflt: 20, step: 1, min: 1, max: 40, suffix: 'years' },
      marginInput(0),
      { key: 'extra', label: 'Extra you pay each month', kind: 'money', dflt: 0, step: 500, min: 0 },
    ],
    compute: guarded('This schedule cannot be built', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.amount, vals.years, vals.margin, set);
      if (L.refusal) return L;
      const extra = vals.extra;
      if (!isNum(extra) || extra < 0) {
        return refuse('Extra payment', 'An extra payment must be zero or more. To pay less than the instalment, see what the lender will agree to — a smaller payment is a different loan.');
      }
      const s = amortisationSchedule({
        principal: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n,
        timing: ARREAR, dayCountBasis: LEVEL, extraPerPeriod: extra,
      });
      const rows = s.rows;
      const last = rows[rows.length - 1];
      const realInterestAt = (im) => {
        let t = 0;
        for (const r of rows) t += r.interest * discountFactor(im, r.period);
        return t;
      };
      const im = cpiMonthly(globals.inf);
      const interestReal = realInterestAt(im);
      const nom = ctx.view === 'nom';

      const notes = [];
      const adjusted = last.residualCents !== 0 || last.balloonCents !== 0 || last.basisShortfallCents !== 0 || Boolean(last.planDepartureCents);
      notes.push({
        tone: 'info',
        text: adjusted
          ? `The last payment, in month ${last.period}, is ${RcFromCents(last.paymentTotalCents)}: it is adjusted to clear the balance, absorbing ${finalRowText(last)}.`
          : `The last payment, in month ${last.period}, is ${RcFromCents(last.paymentTotalCents)} and clears the balance exactly.`,
      });
      if (extra > 0) {
        notes.push({ tone: 'info', text: `Paying ${R(extra)} a month extra ends the loan in month ${s.finalPeriod} instead of month ${L.n}.` });
      }
      notes.push(...warnNotes(s.warnings));

      const showExtra = extra > 0;
      const columns = ['Month', 'Opening', 'Interest', 'Instalment', ...(showExtra ? ['Extra'] : []), 'Capital', 'Closing', 'Note'];
      const tableRows = rows.map((r) => [
        r.final ? `${r.period} (final — adjusted to clear the balance)` : String(r.period),
        RcFromCents(r.openingCents),
        RcFromCents(r.interestCents),
        RcFromCents(r.paymentTotalCents - r.extraCents),
        ...(showExtra ? [RcFromCents(r.extraCents)] : []),
        RcFromCents(r.principalCents),
        RcFromCents(r.closingCents),
        r.final ? (finalRowText(r) ? `absorbs ${finalRowText(r)}` : 'clears the balance exactly') : (r.note || ''),
      ]);

      const months = rows.length;
      const xs = yearsX(months);
      const nomBal = xs.map((x) => {
        const m = Math.round(x * PPY);
        return m === 0 ? L.principal : rows[Math.min(m, months) - 1].closing;
      });
      const realBal = xs.map((x, k) => nomBal[k] * discountFactor(im, Math.round(x * PPY)));
      const half = Math.max(1, Math.floor(months / 2));

      return {
        label: 'Interest over the life of the loan',
        headline: nom ? RcFromCents(s.totals.interestCents) : R(interestReal),
        unit: nom ? `nominal, to the cent, over ${plural(months, 'payment')}` : "in today's money",
        value: nom ? s.totals.interest : interestReal,
        secondary: nom
          ? `${R(interestReal)} in today's money`
          : `${RcFromCents(s.totals.interestCents)} nominal, to the cent, over ${plural(months, 'payment')}`,
        verdict: s.reconciliation.exact
          ? { tone: 'ok', text: `Reconciles to the cent: capital repaid ${RcFromCents(s.reconciliation.principalSumCents)} equals the amount borrowed, and the closing balance is ${RcFromCents(last.closingCents)}.` }
          : { tone: 'danger', text: 'This schedule does not reconcile to the cent. That is a defect, not a rounding detail — do not rely on it.' },
        sentence: `You borrow ${R(L.principal)} over ${monthsText(L.n)} at ${rateText(L)}; the instalment is ${RcFromCents(s.instalmentCents)} a month${showExtra ? `, and you pay ${R(extra)} a month on top of it` : ''}. Below is every payment, in integer cents.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'What you still owe',
          desc: `The balance falls slowly at first and quickly at the end: after ${monthsText(half)} you still owe ${R(rows[half - 1].closing)} of the ${R(L.principal)} you borrowed.`,
          x: { values: xs, label: 'Year', format: 'int' },
          series: [
            { key: 'real', label: "In today's money", values: realBal, className: 'serie--real' },
            { key: 'nom', label: 'Nominal', values: nomBal, className: 'serie--nominal' },
          ],
          zeroLine: true,
          yFormat: 'R',
        }],
        table: {
          caption: `Show ${months === 1 ? 'the one payment' : `all ${months} payments`}, in cents (the final row is adjusted to clear the balance)`,
          columns,
          rows: tableRows,
          finalRow: months - 1,
        },
        sensitivity: (() => {
          const sens = sensitivity(globals, (g) => realInterestAt(cpiMonthly(g.inf)), [{ key: 'inf', label: 'Inflation', step: 0.01 }]);
          if (sens) sens.caption = "Interest in today's money if inflation is a point higher or lower. The nominal schedule does not move — only what its rands are worth.";
          return sens;
        })(),
        basis: loanBasis(globals, ['inf'], L, [['rounding', 'instalment half-up to the cent; final row absorbs the residue']]),
        assumptions: [primeLedger(set)],
        method: `${LOAN_METHOD} Balances are carried as integer cents: each month's interest is rounded to the cent once, capital is the payment less that interest, and the final row absorbs whatever is left so the closing balance is exactly zero.`,
      };
    }),
  },

  // ── extra-payment ──────────────────────────────────────────────────────
  {
    id: 'extra-payment',
    group: 'g-debt',
    title: 'What does paying extra each month save?',
    question: 'If I pay a bit more into my bond every month, how much sooner is it paid off and how much interest do I avoid?',
    synonyms: ['extra bond payment', 'pay off bond faster', 'additional payment', 'overpay mortgage', 'extra repayment', 'save interest on bond', 'pay bond early'],
    uses: ['inf'],
    inputs: [
      { key: 'balance', label: 'What you owe now', kind: 'money', dflt: 1500000, step: 50000, min: 0 },
      { key: 'years', label: 'Years left on the loan', kind: 'num', dflt: 20, step: 1, min: 1, max: 40, suffix: 'years' },
      marginInput(0),
      { key: 'extra', label: 'Extra each month', kind: 'money', dflt: 2000, step: 500, min: 0 },
      { key: 'start', label: 'Start the extra in month', kind: 'num', dflt: 1, step: 1, min: 1, suffix: 'month 1 is your next payment' },
    ],
    compute: guarded('This extra payment cannot be priced', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.balance, vals.years, vals.margin, set);
      if (L.refusal) return L;
      const extra = vals.extra;
      if (!isNum(extra) || extra < 0) {
        return refuse('Extra payment', 'An extra payment must be zero or more.');
      }
      if (!isNum(vals.start) || Math.round(vals.start) < 1) {
        return refuse('Start month', 'The extra has to start in month 1 (your next payment) or later.');
      }
      const s = Math.round(vals.start);
      const q = instalment({ principal: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n, timing: ARREAR, dayCountBasis: LEVEL });
      const pmt = q.instalmentExact;
      const e = extraPaymentEffect({
        balance: L.principal, annualRate: L.rate, paymentsPerYear: PPY, remainingN: L.n,
        contractualInstalment: pmt, extraPerPeriod: extra, startExtraAtPeriod: s,
        timing: ARREAR, dayCountBasis: LEVEL,
      });
      const K = e.newTermPeriods;
      // Both payment streams, discounted at CPI: the extra is paid in today's
      // rands while the saving arrives at the end of the loan in eroded ones.
      const realSavingAt = (im) => {
        const base = pvLevel(pmt, im, L.n);
        const after = pvLevel(pmt, im, s - 1)
          + (pmt + extra) * (annuityPvFactor(im, K - 1, ARREAR) - annuityPvFactor(im, s - 1, ARREAR))
          + pvAt(e.finalPayment, im, K);
        return base - after;
      };
      const im = cpiMonthly(globals.inf);
      const real = realSavingAt(im);
      const nom = ctx.view === 'nom';
      // K stays the lib's count for the present values (a final payment of
      // R0.00 discounts to nothing); the card quotes the term actually paid.
      const paid = paidTerm(K, e.finalPayment);
      const saved = L.n - paid;
      const sooner = saved > 0 ? `${monthsText(saved)} sooner` : 'no sooner';
      const primary = nom ? e.interestSaved : real;

      const notes = [];
      if (e.breakEvenPeriod) {
        notes.push({ tone: 'info', text: `From month ${e.breakEvenPeriod}, the interest you have avoided is larger than the extra cash you have put in.` });
      }
      if (s > 1) {
        notes.push({ tone: 'info', text: `The extra starts in month ${s}. Starting later saves markedly less: the balance it attacks is smaller and there are fewer months left for the saving to compound.` });
      }
      if (real < 0) {
        notes.push({ tone: 'warn', text: `In today's money paying extra loses ${R(-real)}: your loan costs ${P(effOf(L))} effective, below the ${P(globals.inf)} inflation assumption, so a rand paid in now is worth more than the interest it avoids later. Nominally it ${e.interestSaved > 0.005 ? `still saves ${R(e.interestSaved)}` : 'saves nothing'}.` });
      } else if (globals.inf > 0) {
        notes.push({ tone: 'info', text: "In today's money the saving is smaller than the nominal figure: the extra is paid now, in full rands, while the interest it avoids would have been paid late in the loan, in rands inflation has eroded." });
      }
      notes.push(...warnNotes(e.warnings));

      const withPath = yearlyPath(L.principal, L.i, (t) => (t < s ? pmt : pmt + extra), L.n);
      const basePath = yearlyPath(L.principal, L.i, () => pmt, L.n);

      return {
        label: primary >= 0 ? 'Paying extra saves you' : 'Paying extra leaves you worse off by',
        headline: R(Math.abs(primary)),
        unit: nom ? 'of interest, nominal' : "in today's money",
        value: primary,
        secondary: `${nom ? `${saving(real)} in today's money` : `${interestText(e.interestSaved)}, nominal`} · the loan ends ${sooner}, in month ${paid} instead of ${L.n}`,
        verdict: extra > 0 && e.totalExtraPaid > 0
          ? { tone: 'ok', text: `Every rand of extra saves about ${Rc(e.interestSaved / e.totalExtraPaid)} of interest, nominal, over the life of the loan.` }
          : { tone: 'ok', text: 'With no extra payment nothing changes. Enter an amount to see what it buys.' },
        sentence: `You owe ${R(L.principal)} with ${monthsText(L.n)} left at ${rateText(L)}; your instalment is ${Rc(q.instalment)} a month, and you add ${R(extra)} a month to it from month ${s}.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'What you still owe (nominal)',
          desc: `Paying ${R(extra)} a month extra clears the balance in month ${paid} instead of month ${L.n}.`,
          x: { values: yearsX(L.n), label: 'Year', format: 'int' },
          series: [
            { key: 'with', label: `With ${R(extra)} extra`, values: withPath, className: 'serie--scenario' },
            { key: 'base', label: 'Instalment only', values: basePath, className: 'serie--baseline' },
          ],
          zeroLine: true,
          yFormat: 'R',
        }],
        sensitivity: sensitivity(globals, (g) => realSavingAt(cpiMonthly(g.inf)), [{ key: 'inf', label: 'Inflation', step: 0.01 }]),
        basis: loanBasis(globals, ['inf'], L),
        assumptions: [primeLedger(set)],
        method: `${LOAN_METHOD} The extra is paid with the instalment, at the end of the month, so it first reduces the following month's interest. The new term is exact: the last payment is smaller, not a fraction of a payment.`,
      };
    }),
  },

  // ── lump-prepayment ────────────────────────────────────────────────────
  {
    id: 'lump-prepayment',
    group: 'g-debt',
    title: 'Should a lump sum shorten your bond or lower your instalment?',
    question: 'If I put a once-off amount into my bond, how much does it save — and is it better to keep the instalment and finish sooner, or keep the term and pay less each month?',
    synonyms: ['lump sum into bond', 'once-off payment', 'bonus into bond', 'prepayment', 'reduce instalment or term', 'pay lump sum off home loan', 'capital payment'],
    uses: ['inf'],
    inputs: [
      { key: 'balance', label: 'What you owe now', kind: 'money', dflt: 1200000, step: 50000, min: 0 },
      { key: 'years', label: 'Years left on the loan', kind: 'num', dflt: 15, step: 1, min: 1, max: 40, suffix: 'years' },
      marginInput(0),
      { key: 'lump', label: 'Lump sum you pay in now', kind: 'money', dflt: 100000, step: 10000, min: 0 },
      {
        key: 'how', label: 'After the lump, the bank should', kind: 'enum', dflt: 'shorten_term',
        options: [['shorten_term', 'Keep my instalment and shorten the term'], ['reduce_instalment', 'Keep the term and lower my instalment']],
      },
    ],
    compute: guarded('This prepayment cannot be priced', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.balance, vals.years, vals.margin, set);
      if (L.refusal) return L;
      const how = vals.how;
      if (how !== 'shorten_term' && how !== 'reduce_instalment') {
        return refuse('Choose what happens next', 'Say whether the bank should keep your instalment and shorten the term, or keep the term and lower the instalment. The choice roughly doubles or halves the saving, so it cannot be assumed.');
      }
      const lump = vals.lump;
      if (!isNum(lump)) return refuse('Lump sum', 'Enter the lump sum in rands.');
      const args = {
        principal: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n,
        paidAtPeriod: 0, lumpSum: lump, timing: ARREAR, dayCountBasis: LEVEL,
      };
      const sh = lumpSumPrepayment({ ...args, afterLumpBehaviour: 'shorten_term' });
      const rd = lumpSumPrepayment({ ...args, afterLumpBehaviour: 'reduce_instalment' });
      const pmt = sh.contractualInstalment;
      const realAt = (im) => ({
        shorten: pvLevel(pmt, im, L.n) - pvLevel(pmt, im, sh.newRemainingPeriods - 1)
          - pvAt(sh.finalPayment, im, sh.newRemainingPeriods) - lump,
        reduce: (pmt - rd.newInstalment) * annuityPvFactor(im, L.n, ARREAR) - lump,
      });
      const im = cpiMonthly(globals.inf);
      const real = realAt(im);
      const shorten = how === 'shorten_term';
      const chosen = shorten ? sh : rd;
      const chosenReal = shorten ? real.shorten : real.reduce;
      const nom = ctx.view === 'nom';

      // As in extra-payment: the lib may count a final payment of R0.00.
      const shPaid = paidTerm(sh.newRemainingPeriods, sh.finalPayment);
      const shSaved = L.n - shPaid;
      const primary = nom ? chosen.interestSaved : chosenReal;
      const effect = shorten
        ? `the loan ends ${shSaved > 0 ? `${monthsText(shSaved)} sooner` : 'no sooner'}`
        : `your instalment drops by ${Rc(rd.instalmentReduction)} to ${Rc(rd.newInstalment)} a month`;

      const notes = [];
      notes.push({ tone: 'info', text: `The lump earns exactly your loan's rate — ${P(sh.effectiveAnnualReturnOnLump)} effective a year — with no fees, no market risk and, on a home you live in, no tax.` });
      notes.push(...warnNotes(sh.warnings, /at drawdown/));
      if (!shorten) notes.push({ tone: 'info', text: cap(rd.note) });
      if (chosenReal < 0) {
        notes.push({ tone: 'warn', text: `In today's money this lump loses ${R(-chosenReal)}: your loan costs ${P(sh.effectiveAnnualReturnOnLump)} effective, below the ${P(globals.inf)} inflation assumption, so the rands you pay in now are worth more than the later payments they save.` });
      }

      const basePath = yearlyPath(L.principal, L.i, () => pmt, L.n);
      const chosenPath = yearlyPath(sh.balanceAfter, L.i, () => (shorten ? pmt : rd.newInstalment), L.n);

      return {
        label: `${shorten ? 'Keep the instalment, shorten the term' : 'Keep the term, lower the instalment'} — you ${primary >= 0 ? 'save' : 'lose'}`,
        headline: R(Math.abs(primary)),
        unit: nom ? 'of interest, nominal, net of the lump' : "in today's money, net of the lump",
        value: primary,
        secondary: `${nom ? `${saving(chosenReal)} in today's money` : `${interestText(chosen.interestSaved)}, nominal`} · ${effect}`,
        verdict: {
          tone: shorten ? 'ok' : 'warn',
          text: `Shortening the term: ${one(ctx, real.shorten, sh.interestSaved)}. Lowering the instalment: ${one(ctx, real.reduce, rd.interestSaved)}. Many SA lenders lower the instalment unless you instruct them in writing to keep it.`,
        },
        sentence: `You owe ${R(L.principal)} with ${monthsText(L.n)} left at ${rateText(L)}, paying ${Rc(pmt)} a month, and you pay in ${R(lump)} now. You ask the bank to ${shorten ? 'keep your instalment and shorten the term' : 'keep the term and lower your instalment'}.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'What you still owe (nominal)',
          desc: shorten
            ? `With the lump the balance reaches zero in month ${shPaid} instead of month ${L.n}.`
            : `With the lump the balance starts ${R(lump)} lower and still reaches zero in month ${L.n}, at a lower instalment.`,
          x: { values: yearsX(L.n), label: 'Year', format: 'int' },
          series: [
            { key: 'chosen', label: shorten ? 'Lump, term shortened' : 'Lump, instalment lowered', values: chosenPath, className: 'serie--scenario' },
            { key: 'base', label: 'No lump', values: basePath, className: 'serie--baseline' },
          ],
          zeroLine: true,
          yFormat: 'R',
        }],
        table: {
          caption: 'Compare the two choices side by side',
          columns: ['', 'No lump', 'Shorten the term', 'Lower the instalment'],
          rows: [
            ['Balance after the lump', R(sh.balanceBefore), R(sh.balanceAfter), R(rd.balanceAfter)],
            ['Monthly instalment', Rc(pmt), Rc(pmt), Rc(rd.newInstalment)],
            ['Payments left', String(L.n), String(shPaid), String(rd.newRemainingPeriods)],
            ['Still to pay, nominal', R(pmt * L.n), R(sh.cashPaidAfter), R(rd.cashPaidAfter)],
            ['Interest saved, nominal, net of the lump', '—', R(sh.interestSaved), R(rd.interestSaved)],
            ["Saving in today's money, net of the lump", '—', R(real.shorten), R(real.reduce)],
          ],
        },
        sensitivity: sensitivity(globals, (g) => {
          const r = realAt(cpiMonthly(g.inf));
          return shorten ? r.shorten : r.reduce;
        }, [{ key: 'inf', label: 'Inflation', step: 0.01 }]),
        basis: loanBasis(globals, ['inf'], L),
        assumptions: [primeLedger(set)],
        method: `${LOAN_METHOD} The lump is paid today, just after a payment. Both savings are net of the lump itself, so the two choices are compared on the same footing.`,
      };
    }),
  },

  // ── interest-only ──────────────────────────────────────────────────────
  {
    id: 'interest-only',
    group: 'g-debt',
    title: 'What does an interest-only period really cost?',
    question: 'If I pay only the interest for the first few years and then start repaying capital, how much more does the loan cost — and how big is the jump in my instalment?',
    synonyms: ['interest only bond', 'interest-only period', 'payment holiday', 'capital repayment holiday', 'interest only loan', 'development loan'],
    uses: ['inf'],
    inputs: [
      { key: 'amount', label: 'Amount you borrow', kind: 'money', dflt: 1500000, step: 50000, min: 0 },
      { key: 'years', label: 'Term', kind: 'num', dflt: 20, step: 1, min: 1, max: 40, suffix: 'years' },
      marginInput(0),
      { key: 'ioYears', label: 'Interest-only for the first', kind: 'num', dflt: 2, step: 0.5, min: 0, suffix: 'years' },
      {
        key: 'after', label: 'After the interest-only period', kind: 'enum', dflt: 'amortise',
        options: [['amortise', 'Keep the term — the instalment jumps'], ['extend', 'Keep the normal instalment — the term runs longer']],
      },
    ],
    compute: guarded('This interest-only loan cannot be priced', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.amount, vals.years, vals.margin, set);
      if (L.refusal) return L;
      if (!isNum(vals.ioYears) || vals.ioYears < 0) {
        return refuse('Interest-only period', 'Enter the length of the interest-only period in years (0.5 is six months).');
      }
      const ioN = Math.round(vals.ioYears * PPY);
      if (ioN < 1) {
        return refuse('No interest-only period', 'With no interest-only months this is an ordinary bond. Enter the interest-only period in years (0.5 is six months), or use "Work out your bond repayment".');
      }
      const after = vals.after;
      const io = interestOnlyLoan({
        principal: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n,
        ioPeriods: ioN, afterIo: after, timing: ARREAR, dayCountBasis: LEVEL,
      });
      const noIo = io.instalmentWithoutIo;
      const T = io.isBulletLoan ? L.n : io.totalTermPeriods;
      // T stays the lib's count for the present values; the card quotes the
      // term actually paid, since 'extend' can end in a final payment of R0.00.
      const Tpaid = io.isBulletLoan || after !== 'extend' ? T : paidTerm(T, io.finalPayment);
      const pvIoAt = (im) => {
        const phase = pvLevel(io.ioInstalment, im, ioN);
        if (io.isBulletLoan) return phase + pvAt(io.balloonDueAtTerm, im, L.n);
        if (after === 'amortise') {
          return phase + io.postIoInstalment * (annuityPvFactor(im, L.n, ARREAR) - annuityPvFactor(im, ioN, ARREAR));
        }
        return phase + noIo * (annuityPvFactor(im, T - 1, ARREAR) - annuityPvFactor(im, ioN, ARREAR)) + pvAt(io.finalPayment, im, T);
      };
      const realExtraAt = (im) => pvIoAt(im) - pvLevel(noIo, im, L.n);
      const im = cpiMonthly(globals.inf);
      const real = realExtraAt(im);
      const nomExtra = io.isBulletLoan ? io.totalInterestWithIo - io.totalInterestWithoutIo : io.extraCostOfIoPhase;
      const nom = ctx.view === 'nom';
      const primary = nom ? nomExtra : real;

      let verdict;
      if (io.isBulletLoan) {
        verdict = { tone: 'danger', text: `This is a bullet loan: nothing is repaid until month ${L.n}, when the whole ${R(io.balloonDueAtTerm)} falls due at once.` };
      } else if (after === 'amortise') {
        const band = io.paymentShock.band;
        const tone = band === 'mild' ? 'ok' : band === 'material' ? 'warn' : 'danger';
        const up = io.instalmentJumpFraction === null ? '' : ` — up ${P(io.instalmentJumpFraction, 0)}`;
        verdict = { tone, text: `Your instalment jumps from ${Rc(io.ioInstalment)} to ${Rc(io.postIoInstalment)} in month ${ioN + 1}${up}. Plan for that month now, not when the debit order changes.` };
      } else {
        verdict = { tone: 'warn', text: `After month ${ioN} you pay the normal ${Rc(noIo)} instalment, and the loan runs to month ${Tpaid} instead of month ${L.n}.` };
      }

      const notes = [];
      notes.push({ tone: 'info', text: `During the interest-only period you repay nothing: you still owe ${R(io.balanceAtEndOfIo)} in month ${ioN}.` });
      if (after === 'extend' && !io.isBulletLoan) {
        notes.push({ tone: 'info', text: "Total interest over a longer term is not a like-for-like comparison. The today's-money figure is, because it discounts every payment of both loans to the same date at CPI." });
      }
      // The lib's zero-payment warning is restated in plain terms here: the
      // verdict above already drops the percentage when there is none to give.
      notes.push(...warnNotes(io.warnings, /nothing has been repaid|no multiple to express/));
      if (!io.isBulletLoan && io.instalmentJumpFraction === null) {
        notes.push({ tone: 'warn', text: 'The interest-only payment here is nothing at all, so the jump cannot be stated as a percentage: the whole of the new instalment is the jump.' });
      }

      if (real < 0) {
        notes.push({ tone: 'info', text: `In today's money the interest-only period comes out ${R(-real)} ahead: your loan costs ${P(effOf(L))} effective, below the ${P(globals.inf)} inflation assumption, so pushing capital repayment into later, inflation-eroded rands is worth more than the extra interest.` });
      }

      const months = Math.max(L.n, Tpaid);
      const ioPay = (t) => {
        if (t <= ioN) return io.ioInstalment;
        if (io.isBulletLoan) return 0;
        return after === 'amortise' ? io.postIoInstalment : noIo;
      };
      const ioPath = yearlyPath(L.principal, L.i, ioPay, months);
      const normalPath = yearlyPath(L.principal, L.i, () => noIo, months);

      return {
        label: primary >= 0 ? 'The interest-only period costs you' : 'The interest-only period leaves you ahead by',
        headline: R(Math.abs(primary)),
        unit: nom ? 'of extra interest, nominal' : "in today's money",
        value: primary,
        secondary: `${nom ? `${moreLess(real)} in today's money` : `${R(nomExtra)} of extra interest, nominal`}${after === 'extend' && !io.isBulletLoan ? ` · the loan runs ${monthsText(Tpaid - L.n)} longer` : ''}`,
        verdict,
        sentence: `You borrow ${R(L.principal)} over ${monthsText(L.n)} at ${rateText(L)}, and pay only the interest — ${Rc(io.ioInstalment)} a month — for the first ${monthsText(ioN)}; then you ${after === 'amortise' ? 'repay the capital over what is left of the term' : 'pay the normal instalment until the loan is clear'}. The comparison is repaying capital from the start, at ${Rc(noIo)} a month.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'What you still owe (nominal)',
          desc: `With the interest-only period the balance stays at ${R(L.principal)} for ${monthsText(ioN)} before it starts to fall.`,
          x: { values: yearsX(months), label: 'Year', format: 'int' },
          series: [
            { key: 'io', label: 'Interest-only first', values: ioPath, className: 'serie--scenario' },
            { key: 'normal', label: 'Repaying from the start', values: normalPath, className: 'serie--baseline' },
          ],
          marks: [{ x: ioN / PPY, label: 'Capital starts' }],
          zeroLine: true,
          yFormat: 'R',
        }],
        sensitivity: sensitivity(globals, (g) => realExtraAt(cpiMonthly(g.inf)), [{ key: 'inf', label: 'Inflation', step: 0.01 }]),
        basis: loanBasis(globals, ['inf'], L, [['interest-only', `${ioN} months`]]),
        assumptions: [primeLedger(set)],
        method: `${LOAN_METHOD} During the interest-only period each payment is exactly that month's interest. The today's-money cost is the difference between the two loans' payment streams, each discounted at CPI.`,
      };
    }),
  },

  // ── vehicle-balloon ────────────────────────────────────────────────────
  {
    id: 'vehicle-balloon',
    group: 'g-debt',
    title: 'What does a balloon payment on car finance really cost?',
    question: 'A balloon lowers my monthly car payment — but how much more interest does it cost, and how much will I still owe at the end?',
    synonyms: ['balloon payment', 'residual value', 'vehicle finance', 'car finance calculator', 'car loan', 'vehicle instalment', 'balloon calculator'],
    uses: ['inf'],
    inputs: [
      { key: 'amount', label: 'Amount financed', kind: 'money', dflt: 400000, step: 10000, min: 0 },
      { key: 'years', label: 'Term', kind: 'num', dflt: 5, step: 0.5, min: 0.5, max: 10, suffix: 'years' },
      marginInput(0.015),
      { key: 'balloonPct', label: 'Balloon', kind: 'pct', dflt: 0.3, step: 5, min: 0, max: 0.95, suffix: '% of the amount financed' },
    ],
    compute: guarded('This vehicle loan cannot be priced', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.amount, vals.years, vals.margin, set);
      if (L.refusal) return L;
      if (!isNum(vals.balloonPct) || vals.balloonPct < 0) {
        return refuse('Balloon', 'Enter the balloon as a percentage of the amount financed, from 0 (no balloon) upwards.');
      }
      const balloon = Math.round(L.principal * vals.balloonPct * 100) / 100;
      const args = { principal: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n, timing: ARREAR, dayCountBasis: LEVEL };
      const withB = instalment({ ...args, balloon });
      const noB = instalment(args);
      const s = amortisationSchedule({ ...args, balloon });
      const last = s.rows[s.rows.length - 1];
      const extraCostAt = (im) => pvLevel(withB.instalmentExact, im, L.n) + pvAt(balloon, im, L.n) - pvLevel(noB.instalmentExact, im, L.n);
      const im = cpiMonthly(globals.inf);
      const extraReal = extraCostAt(im);
      const extraNom = withB.totalInterestExact - noB.totalInterestExact;
      const balloonReal = pvAt(balloon, im, L.n);

      const notes = [];
      if (balloon > 0) {
        notes.push({ tone: 'info', text: `The balloon accrues interest for the whole term: you pay interest on ${R(balloon)} every month for ${plural(L.n, 'month')} without repaying any of it.` });
        notes.push({ tone: 'warn', text: `At the end you must settle the balloon in cash, refinance it (more interest), or trade the car in. That works only if the car is then worth at least ${R(balloon)} — this app has no vehicle depreciation data and does not guess what it will be worth.` });
        notes.push({ tone: 'info', text: `Your last payment, in month ${last.period}, is ${RcFromCents(last.paymentTotalCents)}: the instalment, adjusted for ${finalRowText(last)}.` });
      }
      if (withB.crossoverPeriod === null) {
        notes.push({ tone: 'warn', text: 'With this balloon, interest outweighs capital in every instalment.' });
      } else if (withB.crossoverPeriod > 1) {
        notes.push({ tone: 'info', text: `Capital overtakes interest only at payment ${withB.crossoverPeriod}.` });
      }
      notes.push(...warnNotes(withB.warnings));

      const withPath = yearlyPath(L.principal, L.i, () => withB.instalmentExact, L.n);
      const noPath = yearlyPath(L.principal, L.i, () => noB.instalmentExact, L.n);

      return {
        label: 'Your instalment',
        headline: Rc(withB.instalment),
        unit: balloon > 0 ? `/ month, with a ${R(balloon)} balloon at the end` : '/ month, no balloon',
        value: withB.instalment,
        secondary: balloon > 0
          ? `${Rc(noB.instalment)} a month without a balloon — ${Rc(noB.instalment - withB.instalment)} more each month, with nothing left to pay at the end`
          : 'No balloon: the instalments repay the whole amount.',
        verdict: balloon > 0
          ? { tone: 'warn', text: `The balloon costs ${ctx.view === 'nom' ? `${moreLess(extraNom)} nominal (${moreLess(extraReal)} in today's money)` : `${moreLess(extraReal)} in today's money (${moreLess(extraNom)} nominal)`} than repaying in full, and you still owe ${both(ctx, balloonReal, balloon)} in month ${L.n}.` }
          : { tone: 'ok', text: `You owe nothing at the end of month ${L.n}.` },
        sentence: `You finance ${R(L.principal)} over ${monthsText(L.n)} at ${rateText(L)}, with a balloon of ${R(balloon)} (${P(vals.balloonPct, 0)} of the amount financed) due with the last instalment.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'What you still owe (nominal)',
          desc: balloon > 0
            ? `With the balloon the balance only falls to ${R(balloon)} by month ${L.n}; without it, it reaches zero.`
            : 'Without a balloon the balance reaches zero with the last instalment.',
          x: { values: yearsX(L.n), label: 'Year', format: 'int' },
          series: [
            { key: 'with', label: `With a ${R(balloon)} balloon`, values: withPath, className: 'serie--scenario' },
            { key: 'none', label: 'No balloon', values: noPath, className: 'serie--baseline' },
          ],
          marks: balloon > 0 ? [{ x: L.n / PPY, label: 'Balloon due' }] : [],
          zeroLine: true,
          yFormat: 'R',
        }],
        sensitivity: rateStrip(L.j, (j) => instalment({ ...args, balloon, annualRate: nominalMonthly(j) }).instalment, Rc,
          'If the rate were a point or two different. Vehicle finance is often prime-linked, and a balloon does not protect you from a rate rise: the balloon is fixed, so the whole rise lands on the instalment.'),
        basis: loanBasis(globals, ['inf'], L, [['balloon', `${R(balloon)} with the last instalment`]]),
        assumptions: [primeLedger(set)],
        method: `${LOAN_METHOD} The balloon is priced as a lump due at the end of the term: the instalments amortise only the amount financed less the present value of the balloon.`,
      };
    }),
  },

  // ── true-cost-credit ───────────────────────────────────────────────────
  {
    id: 'true-cost-credit',
    group: 'g-debt',
    title: 'What does this loan really cost once the fees are in?',
    question: 'The rate on my quote is one thing — what is the real, all-in cost of the credit once the initiation fee and the monthly service fee are included?',
    synonyms: ['true cost of credit', 'APR', 'effective rate', 'initiation fee', 'service fee', 'cost of credit', 'personal loan cost', 'comparison rate', 'all-in rate'],
    uses: ['inf'],
    inputs: [
      { key: 'amount', label: 'Amount advanced, before the initiation fee', kind: 'money', dflt: 150000, step: 5000, min: 0 },
      { key: 'years', label: 'Term', kind: 'num', dflt: 5, step: 0.5, min: 0.5, max: 30, suffix: 'years' },
      marginInput(0.06),
      { key: 'initFee', label: 'Initiation fee on your quote', kind: 'money', dflt: 6000, step: 100, min: 0, suffix: 'incl. VAT' },
      { key: 'financed', label: 'The initiation fee is added to the loan', kind: 'bool', dflt: true },
      { key: 'service', label: 'Monthly service fee', kind: 'money', dflt: 69, step: 1, min: 0 },
      { key: 'life', label: 'Credit life premium a month', kind: 'money', dflt: 0, step: 10, min: 0 },
    ],
    compute: guarded('The cost of this credit cannot be priced', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.amount, vals.years, vals.margin, set);
      if (L.refusal) return L;
      for (const [k, label] of [['initFee', 'initiation fee'], ['service', 'monthly service fee'], ['life', 'credit life premium']]) {
        if (!isNum(vals[k]) || vals[k] < 0) return refuse(`The ${label}`, `Enter the ${label} in rands, zero or more.`);
      }
      const financed = Boolean(vals.financed);
      const args = {
        amountAdvanced: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n,
        timing: ARREAR, dayCountBasis: LEVEL,
        initiationFee: vals.initFee, initiationFeeFinanced: financed,
        monthlyServiceFee: vals.service, creditLifePerPeriod: vals.life,
      };
      const t = trueCostOfCredit(args);
      const cashFee = financed ? 0 : vals.initFee;
      const realCostAt = (im) => pvLevel(t.totalPeriodicOutflow, im, L.n) + cashFee - L.principal;
      const im = cpiMonthly(globals.inf);
      const realCost = realCostAt(im);
      const feesTotal = vals.initFee + (vals.service + vals.life) * L.n;
      const interestTotal = Math.max(0, t.totalCostOfCredit - feesTotal);
      const bp = t.rateUpliftBasisPoints;

      const notes = [];
      notes.push({ tone: 'info', text: `The NCA-style annual percentage rate (the monthly rate times 12) is ${P(t.aprNominal)}. It ignores compounding within the year and so understates the cost; compare effective rates, or compare nothing.` });
      notes.push({
        tone: 'info',
        text: financed
          ? `The fee is added to the loan, so you pay interest on it: the instalment is worked out on ${R(t.financedPrincipal)}, while the rate is solved against the ${R(t.netAdvance)} you actually receive.`
          : `You pay the fee up front, so of the ${R(L.principal)} you walk away with ${R(t.netAdvance)}, and the rate is solved against that.`,
      });
      notes.push({ tone: 'info', text: 'This page does not work out the largest initiation fee the National Credit Act allows; it prices the fee on your quote, which is the figure you will actually be charged. The regulated caps live in the assumptions registry (nca.bondInitiationFee…) and the buy-to-let calculator applies them.' });
      notes.push(...warnNotes(t.warnings));

      const segments = [
        { label: `Capital ${R(L.principal)}`, value: L.principal, tone: 'muted' },
        { label: `Interest ${R(interestTotal)}`, value: interestTotal, tone: 'warn' },
        { label: `Fees ${R(feesTotal)}`, value: feesTotal, tone: 'accent' },
      ].filter((sg) => sg.value > 0);

      return {
        label: 'What this credit really costs',
        headline: P(t.effectiveAnnualCost),
        unit: 'effective annual, fees included',
        value: t.effectiveAnnualCost,
        secondary: `The rate alone is ${P(t.feeFreeEffectiveAnnual)} effective (${P(L.j)} nominal) — the fees add ${Math.round(bp)} basis points a year`,
        verdict: {
          tone: bp >= 100 ? 'warn' : 'ok',
          text: `All in, the credit costs ${realCost >= 0
            ? both(ctx, realCost, t.totalCostOfCredit)
            : `${R(t.totalCostOfCredit)} nominal — though in today's money you repay ${R(-realCost)} less than you receive, because the all-in rate is below the ${P(globals.inf)} inflation assumption —`} on the ${R(t.netAdvance)} you actually receive: ${Rc(t.totalPeriodicOutflow)} a month for ${plural(L.n, 'month')}.`,
        },
        sentence: `${financed
          ? `You borrow ${R(L.principal)} over ${monthsText(L.n)} at ${rateText(L)}, with a ${R(vals.initFee)} initiation fee added to the loan, so the instalment is worked out on ${R(t.financedPrincipal)}`
          : `You borrow ${R(L.principal)} over ${monthsText(L.n)} at ${rateText(L)} and pay a ${R(vals.initFee)} initiation fee up front, so you walk away with ${R(t.netAdvance)}`}; you also pay ${vals.life > 0 ? `a ${R(vals.service)} monthly service fee and ${R(vals.life)} a month of credit life` : `a ${R(vals.service)} monthly service fee`}.`,
        notes,
        charts: [{ type: 'split', caption: `Everything you pay, ${R(L.principal + t.totalCostOfCredit)} nominal`, segments }],
        sensitivity: rateStrip(L.j, (j) => trueCostOfCredit({ ...args, annualRate: nominalMonthly(j) }).effectiveAnnualCost, (v) => P(v),
          'The all-in rate if the loan rate were a point or two different, with the same fees. Fees weigh most on a small, short loan.'),
        basis: loanBasis(globals, ['inf'], L, [['fees', `${R(vals.initFee)} initiation (${financed ? 'financed' : 'cash'}), ${R(vals.service)}/month service`]]),
        assumptions: [primeLedger(set)],
        method: 'Cash-flow basis: the monthly outflow (instalment plus service fee plus credit life) is discounted at the one monthly rate that makes its present value equal what you actually receive, solved by bisection, and annualised as (1 + x)^12 − 1. The instalment is computed on the financed amount at the quoted nominal-monthly rate and rounded half-up to the cent. The total in today\'s money deflates each payment at CPI.',
      };
    }),
  },

  // ── bond-vs-invest ─────────────────────────────────────────────────────
  {
    id: 'bond-vs-invest',
    group: 'g-debt',
    title: 'Should I pay extra into my bond or invest it?',
    question: 'I have spare money each month. Is it better to put it into my bond or into an investment — and what return would the investment have to beat?',
    synonyms: ['bond or invest', 'pay off bond or invest', 'mortgage vs investing', 'prepay bond', 'extra into bond', 'hurdle rate', 'access bond vs unit trust', 'tfsa or bond'],
    uses: ['ret', 'fee', 'age'],
    inputs: [
      marginInput(0),
      {
        key: 'use', label: 'The property is', kind: 'enum', dflt: 'primary_residence',
        options: [['primary_residence', 'A home you live in'], ['let_property', 'A property you let out']],
      },
      {
        key: 'wrapper', label: 'Compare against', kind: 'enum', dflt: 'taxable_interest',
        options: [
          ['taxable_interest', 'Taxable interest (a bank or money-market account)'],
          ['tfsa', 'A tax-free savings account'],
          ['taxable_equity_cgt', 'Shares held outside a wrapper (capital gains tax)'],
          ['dividends', 'Dividend income'],
          ['retirement_annuity', 'A retirement annuity'],
        ],
      },
      { key: 'income', label: 'Your taxable income', kind: 'money', dflt: 600000, step: 10000, min: 0, suffix: 'a year' },
      { key: 'exemption', label: 'Interest exemption still unused this tax year', kind: 'money', dflt: 0, step: 1000, min: 0 },
    ],
    compute: guarded('This comparison cannot be made', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      if (!isNum(vals.margin)) return refuse('No bond rate', 'Enter your bond rate as prime plus (or minus) a margin.');
      const prime = assumptionValue('rates.prime', set);
      const L = { prime, margin: vals.margin, j: prime + vals.margin, i: (prime + vals.margin) / PPY };
      if (!(L.j >= 0)) {
        return refuse('A negative bond rate', `Prime (${P(prime)}) with your margin is ${P(L.j)}, a negative rate. There is no return on prepaying a loan that pays you.`);
      }
      L.rate = nominalMonthly(L.j);
      if (!isNum(vals.income) || vals.income < 0) return refuse('Taxable income', 'Enter your taxable income for the year, zero or more.');
      if (!isNum(vals.exemption) || vals.exemption < 0) return refuse('Interest exemption', 'Enter the unused interest exemption in rands, zero or more.');

      const taxData = taxDataFromAssumptions({ taxTable: taxTable(set.taxYear, set.tables), values: set.values });
      const d = taxDelta({ income: vals.income, extra: 1000, age: globals.age, taxData });
      const m = d.effectiveRateOnExtra;
      // Both statutory rates come from the active set, never from this file;
      // the lib refuses the comparison if either is missing.
      const cgtInclusionRate = assumptionValue('cgt.inclusionRateIndividual', set);
      const dividendsWithholdingRate = assumptionValue('dividends.withholdingRate', set);
      const hurdleFor = (g) => bondPrepaymentHurdle({
        bondRate: L.rate, wrapper: vals.wrapper, propertyUse: vals.use, marginalRate: m,
        cgtInclusionRate, dividendsWithholdingRate,
        expectedInvestmentReturn: eff(g.ret), investmentFeeRate: g.fee,
        interestExemptionRemaining: vals.exemption,
      });
      const h = hurdleFor(globals);
      const band = h.requiredPreTaxReturnBand;
      const hurdle = h.requiredPreTaxReturn === null && band ? band.onceExemptionExhausted : h.requiredPreTaxReturn;
      if (!isNum(hurdle)) {
        return refuse('No finite hurdle', 'At this tax rate no pre-tax return can match the bond: tax takes the whole of any return.');
      }
      const ear = h.effectiveAnnualBondRate;
      const riskFree = h.riskFreeAfterTaxReturn;
      const home = vals.use === 'primary_residence';
      const wrapperText = {
        taxable_interest: 'an interest-bearing account taxed at your marginal rate',
        tfsa: 'a tax-free savings account',
        taxable_equity_cgt: `shares held outside a wrapper, with ${P(cgtInclusionRate, 0)} of the gain included at your marginal rate on disposal`,
        dividends: `dividend income bearing ${P(dividendsWithholdingRate, 0)} withholding tax at source`,
      }[vals.wrapper] || 'the investment';

      const notes = [];
      notes.push({
        tone: 'info',
        text: home
          ? `Why the bond is a stronger claim than its rate suggests. An extra rand in the bond earns exactly the loan's rate — ${P(ear)} effective — because the return is interest you no longer pay. That return has no variance, no fees and no reinvestment risk, and on a home you live in it is not taxed: avoided interest is not income, so there is nothing for SARS to tax. A fund's headline return is before fees, before tax and not guaranteed. So the fair comparison is not ${P(L.j)} against ${P(globals.ret)}; it is ${P(hurdle)} — what the investment must earn after its fees and before tax to leave ${P(riskFree)} once the tax is paid.`
          : `On a property you let, the bond interest is deductible against the rent, so an extra rand into the bond gives up that deduction: its after-tax return falls to ${P(ear)} × (1 − ${P(m)}) = ${P(riskFree)}. This is the fork that reverses the usual answer for landlords. It is still risk-free and fee-free, but it is now taxed.`,
      });
      notes.push({ tone: 'info', text: cap(h.taxNote) });
      notes.push({ tone: 'info', text: `Your marginal tax rate is ${P(m)} on the next R1 000 of income, from the ${d.taxYear} tables — worked out as tax(income + R1 000) − tax(income), so the rebates are included.` });
      if (band) {
        notes.push({ tone: 'info', text: `While your unused interest exemption lasts (${R(vals.exemption)}), interest is untaxed and the hurdle is only ${P(band.whileWithinExemption)}; the ${P(hurdle)} above applies once it is used up.` });
      }
      for (const c of h.caveats) notes.push({ tone: /illiquid|floats/.test(c) ? 'warn' : 'info', text: cap(c) });

      const leansBond = h.leansTowards === 'bond';
      const taxPart = h.effectiveTaxRate > 0 ? ` and ${P(h.effectiveTaxRate, 0)} tax` : '';

      const sens = sensitivity(globals, (g) => hurdleFor(g).marginVsBond, [
        { key: 'ret', label: 'Return', step: 0.01 },
        { key: 'fee', label: 'Fees', step: 0.005, decimals: 2 },
      ], signedRate);
      if (sens) {
        sens.caption = "The investment's margin over the bond if its return or fees were different. The bond's side does not move — that is what makes it risk-free.";
        // The shared helper states each cell as a RELATIVE change, which is
        // meaningless for a margin that can sit near zero or change sign (a move
        // from +0.3% to -0.3% reads as "▼ 200%"). State the move in points.
        for (const c of sens.cells) {
          if (c.base || !c.set) continue;
          let moved = null;
          try { moved = hurdleFor({ ...globals, [c.set.key]: c.set.value }).marginVsBond; } catch { moved = null; }
          const d = isNum(moved) ? moved - h.marginVsBond : null;
          c.delta = d === null ? '' : Math.abs(d) < 0.000005 ? '± 0 pts' : `${d > 0 ? '▲' : '▼'} ${dec(Math.abs(d) * 100, 2)} pts`;
        }
      }

      return {
        label: 'To beat paying extra into your bond, an investment must earn',
        headline: P(hurdle),
        unit: 'a year after fees, before tax — effective',
        value: hurdle,
        secondary: `An extra rand in the bond returns ${P(riskFree)} a year after tax, with no market risk for as long as the rate holds — your ${P(L.j)} nominal compounded monthly is ${P(ear)} effective`,
        verdict: {
          tone: leansBond ? 'ok' : 'warn',
          text: `On a ${P(globals.ret)} expected return less ${P(globals.fee)} fees${taxPart}, the investment nets ${P(h.expectedReturnNetOfFeesAndTax)} against the bond's ${P(riskFree)}: the arithmetic leans towards ${leansBond ? 'the bond' : 'investing'}, by a margin of ${P(Math.abs(h.marginVsBond))} a year. ${cap(h.verdictNote)}`,
        },
        sentence: `Your bond is at ${rateText(L)}, on ${home ? 'a home you live in' : 'a property you let out'}. On ${R(vals.income)} a year of taxable income your next rand is taxed at ${P(m)}. You are weighing an extra payment into the bond against ${wrapperText} expected to return ${P(globals.ret)} a year before ${P(globals.fee)} of fees.`,
        notes,
        sensitivity: sens,
        basis: basisOf(globals, ['ret', 'fee'], [
          ['bond', `${P(L.j)} nominal monthly = ${P(ear)} effective`],
          ['marginal tax', P(m)],
          ['tax tables', d.taxYear],
        ]),
        assumptions: [
          primeLedger(set),
          { label: `Income tax brackets and rebates, ${d.taxYear}`, value: 'SARS tables', tier: 'law' },
          ...(vals.wrapper === 'taxable_equity_cgt' ? [statutoryLedger('cgt.inclusionRateIndividual', set)] : []),
          ...(vals.wrapper === 'dividends' ? [statutoryLedger('dividends.withholdingRate', set)] : []),
        ],
        method: "Annual effective rates throughout. The bond's nominal-monthly rate is converted to effective. The investment fee is netted annually as (1 + r)(1 − f) − 1 and tax is then applied as a flat annual drag at the wrapper's effective rate. Marginal tax is the two-computation difference on the next R1 000 of income.",
      };
    }),
  },

  // ── rate-basis ─────────────────────────────────────────────────────────
  {
    id: 'rate-basis',
    group: 'g-debt',
    title: 'Why does my bank statement drift from the schedule?',
    question: 'My statement never matches the amortisation schedule exactly. Why — and how big does the gap get?',
    synonyms: ['daily interest', 'statement does not match', 'monthly vs daily interest', 'bank statement difference', 'effective rate', 'interest calculation', 'why is my balance higher'],
    uses: ['inf'],
    inputs: [
      { key: 'amount', label: 'Amount you borrow', kind: 'money', dflt: 1500000, step: 50000, min: 0 },
      { key: 'years', label: 'Term', kind: 'num', dflt: 20, step: 1, min: 1, max: 40, suffix: 'years' },
      marginInput(0),
      {
        key: 'month', label: 'First payment month', kind: 'enum', dflt: '10',
        options: MONTHS.map((name, k) => [String(k + 1), name]),
      },
      { key: 'startYear', label: 'First payment year', kind: 'num', dflt: 2026, step: 1, min: 1900, max: 2200 },
    ],
    compute: guarded('The two bases cannot be compared', (vals, globals, ctx) => {
      const set = activeSet(ctx);
      const L = loanTerms(vals.amount, vals.years, vals.margin, set);
      if (L.refusal) return L;
      const y0 = vals.startYear;
      const m0 = Number(vals.month);
      if (!Number.isInteger(y0) || y0 < 1900 || y0 > 2200) {
        return refuse('First payment year', 'Enter the year of the first payment as a whole year between 1900 and 2200. The calendar decides how many days each month accrues.');
      }
      if (!Number.isInteger(m0) || m0 < 1 || m0 > 12) {
        return refuse('First payment month', 'Choose the month of the first payment.');
      }
      const days = [];
      const labels = [];
      for (let t = 0; t < L.n; t++) {
        const k = m0 - 1 + t;
        const y = y0 + Math.floor(k / 12);
        const m = (k % 12) + 1;
        days.push(daysInMonth(y, m));
        labels.push(`${MONTHS[m - 1]} ${y}`);
      }
      const cmp = rateBasisComparison(L.rate, PPY);
      const args = { principal: L.principal, annualRate: L.rate, paymentsPerYear: PPY, n: L.n, timing: ARREAR };
      const level = amortisationSchedule({ ...args, dayCountBasis: LEVEL });
      const daily = amortisationSchedule({ ...args, dayCountBasis: DAILY, daysInPeriod: days });
      const lastD = daily.rows[daily.rows.length - 1];
      const shortfall = lastD.basisShortfallCents / 100;
      const extraInterestCents = daily.totals.interestCents - level.totals.interestCents;
      const im = cpiMonthly(globals.inf);
      const shortfallReal = pvAt(shortfall, im, lastD.period);

      const notes = [];
      notes.push({ tone: 'info', text: `A level schedule is the bank's quote basis, not its arithmetic. The instalment comes from ${P(L.j)} ÷ 12, compounded monthly; the balance accrues daily at ${P(L.j)} ÷ 365 and capitalises at each instalment. Compounding 365 times a year costs more than compounding 12 times, so the statement balance runs slightly ahead of the schedule every month.` });
      const first = Math.min(12, L.n);
      let lo = 0;
      let hi = 0;
      for (let t = 0; t < first; t++) {
        if (days[t] < days[lo]) lo = t;
        if (days[t] > days[hi]) hi = t;
      }
      if (days[lo] !== days[hi]) {
        notes.push({ tone: 'info', text: `Interest follows the calendar: the statement charges ${RcFromCents(daily.rows[lo].interestCents)} for ${labels[lo]} (${days[lo]} days) and ${RcFromCents(daily.rows[hi].interestCents)} for ${labels[hi]} (${days[hi]} days), while the schedule charges ${RcFromCents(level.rows[lo].interestCents)} and ${RcFromCents(level.rows[hi].interestCents)} — near enough the same every month.` });
      }
      notes.push({ tone: 'info', text: `Over the whole loan, daily accrual charges ${RcFromCents(extraInterestCents)} more interest (nominal) than the schedule.` });
      notes.push({ tone: 'info', text: `Month lengths follow the Gregorian calendar from ${labels[0]}, with each payment on the same day every month. Under daily accrual the day within the month an extra payment lands also matters, and no monthly model can see that.` });
      // The lib's day-count check expects 365 days a year, so a real calendar's
      // leap days trip it; the verdict above already states the final-payment gap.
      notes.push(...warnNotes(daily.warnings, /supplied period lengths|final payment differs/));
      const totalDays = days.reduce((a, b) => a + b, 0);
      const levelDays = Math.round((365 * L.n) / PPY);
      if (L.n % PPY === 0 && totalDays !== levelDays) {
        notes.push({ tone: 'info', text: `These ${L.n} calendar months hold ${totalDays} days, not ${levelDays}: each leap year adds a day, and ACT/365 fixed still divides the rate by 365, so a leap year accrues a day's more interest.` });
      }

      const rowsShown = Math.min(24, L.n);
      const tableRows = [];
      for (let t = 0; t < rowsShown; t++) {
        const a = level.rows[t];
        const b = daily.rows[t];
        tableRows.push([
          labels[t],
          String(days[t]),
          RcFromCents(a.interestCents),
          RcFromCents(b.interestCents),
          RcFromCents(b.interestCents - a.interestCents),
          RcFromCents(b.closingCents - a.closingCents),
        ]);
      }

      const xs = yearsX(L.n);
      const gap = xs.map((x) => {
        const m = Math.round(x * PPY);
        if (m === 0) return 0;
        if (m >= L.n) return shortfall;
        return daily.rows[m - 1].closing - level.rows[m - 1].closing;
      });

      return {
        label: 'Your balance really costs',
        headline: P(cmp.effectiveAnnualDailyAccrual, 3),
        unit: 'effective annual, accruing daily',
        value: cmp.effectiveAnnualDailyAccrual,
        secondary: `Your instalment is built on ${P(cmp.effectiveAnnualQuoted, 3)} effective (${P(L.j)} ÷ 12, compounded monthly): a gap of ${dec(cmp.gapBasisPoints, 1)} basis points a year`,
        verdict: shortfall > 0
          ? { tone: 'warn', text: `Pay only the quoted ${RcFromCents(level.instalmentCents)} for ${plural(L.n, 'month')} and daily accrual leaves ${both(ctx, shortfallReal, shortfall)} on top of the final payment. That is why a real lender re-quotes the instalment along the way instead.` }
          : { tone: 'ok', text: 'At this rate the two bases agree: there is nothing for the statement to drift by.' },
        sentence: `You borrow ${R(L.principal)} over ${monthsText(L.n)} at ${rateText(L)}, first payment in ${labels[0]}. The same loan and the same instalment are run twice: once on the monthly schedule, once accruing daily as the bank's statement does.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'How far the statement runs ahead of the schedule (nominal)',
          desc: `The statement balance pulls ahead of the schedule by a growing amount, reaching ${R(shortfall)} by the last payment.`,
          x: { values: xs, label: 'Year', format: 'int' },
          series: [{ key: 'gap', label: 'Statement balance above the schedule', values: gap, className: 'serie--nominal' }],
          zeroLine: true,
          yFormat: 'R',
        }],
        table: {
          caption: `Show the first ${rowsShown} months side by side`,
          columns: ['Month', 'Days', 'Schedule interest', 'Statement interest', 'Difference', 'Statement balance above schedule'],
          rows: tableRows,
        },
        sensitivity: rateStrip(L.j, (j) => rateBasisComparison(nominalMonthly(j), PPY).gapBasisPoints, (v) => `${dec(v, 1)} bp`,
          'The gap grows with the rate: the higher the rate, the more compounding daily adds over compounding monthly.'),
        basis: basisOf(globals, ['inf'], [
          ['quoted', `${P(L.j)} nominal, compounded monthly`],
          ['statement', `${P(L.j)} ÷ 365 daily, ACT/365 fixed`],
          ['first payment', labels[0]],
        ]),
        assumptions: [primeLedger(set)],
        method: 'Two cent-exact schedules of the same loan and the same quoted instalment. One charges interest at the rate ÷ 12 every month. The other accrues daily at the rate ÷ 365 (ACT/365 fixed: 365 even in a leap year) over each calendar month and capitalises at the instalment. Each final payment absorbs what is left, and the daily one\'s is the basis gap.',
      };
    }),
  },
];
