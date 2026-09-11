// Rates & conversions (g-rates): the small, exact translations every other
// calculator in this app leans on — nominal to effective, nominal to real,
// discrete to continuous, a sum today to a sum later.
//
// These are the screens where the classic mistakes live: dividing an effective
// rate by twelve, subtracting inflation instead of dividing by it, quoting the
// rule of 72 as if it were the answer, reporting "the" IRR of cashflows that
// have two. Each calculator puts the exact figure in the headline and the
// shortcut beside it, as the size of a mistake rather than as an alternative.
//
// Refusals: every compute() runs inside attempt(), which turns a lib refusal
// (RangeError, NoSolutionError, FormatError, AssumptionError) into a refusal
// card, and deliberately lets TypeError and ReferenceError escape — those are
// binding bugs, and the test suite must see them rather than a polite card.

import { R, Rc, P, yearsText, eff, refuse, sensitivity, basisOf } from './common.js';
import { annualNominal, toEffectiveAnnual, perPeriod, nominalFromEffective, forceOfInterest, effectiveFromForce, realFromNominal, fisherApproximationError, netOfFee, doublingTime, halvingTime, deflate, BASIS_NOMINAL } from '../../lib/rates.js';
import { ARREAR, ADVANCE, fvLump, pvLump, fvAnnuity, pvAnnuity, pvGrowingAnnuity, pvGrowingPerpetuity, pmtFromPv, npv, irr, cagr, accumulationFactor, discountFactor } from '../../lib/tvm.js';
import { bisect } from '../../lib/solve.js';
import { formatNumber, formatAnnualRate } from '../../lib/format.js';
import { taggedRate, get as getRecord } from '../../lib/assumptions.js';

const GROUP = 'g-rates';

/* ── Shared vocabulary ─────────────────────────────────────────────────── */

const COMPOUNDING = [
  ['1', 'Once a year'],
  ['2', 'Twice a year (half-yearly)'],
  ['4', 'Quarterly'],
  ['12', 'Monthly'],
  ['26', 'Fortnightly'],
  ['52', 'Weekly'],
  ['365', 'Daily'],
];

const PAY_FREQ = [
  ['12', 'Monthly'],
  ['4', 'Quarterly'],
  ['2', 'Half-yearly'],
  ['1', 'Yearly'],
];

const TIMINGS = [
  [ADVANCE, 'At the start of each period (like a debit order on the 1st)'],
  [ARREAR, 'At the end of each period'],
];

const ADVERB = { 1: 'annually', 2: 'half-yearly', 4: 'quarterly', 12: 'monthly', 26: 'fortnightly', 52: 'weekly', 365: 'daily' };
const NOUN = { 1: 'year', 2: 'half-year', 4: 'quarter', 12: 'month', 26: 'fortnight', 52: 'week', 365: 'day' };
const ROOT = { 2: 'square', 4: 'fourth', 12: 'twelfth' };

/* ── Helpers ───────────────────────────────────────────────────────────── */

/** True when an error is a binding bug rather than a refusal. */
function isBindingBug(err) {
  return err instanceof TypeError || err instanceof ReferenceError;
}

/**
 * Run a compute body. A lib refusal becomes a refusal card with the lib's own
 * words; a binding bug is rethrown so it cannot hide behind one.
 */
function attempt(title, fn) {
  try {
    return fn();
  } catch (err) {
    if (isBindingBug(err)) throw err;
    const reason = (err && (err.reason || err.message)) || 'The inputs did not describe a calculation this can do.';
    return refuse(title, reason, null);
  }
}

/** Like attempt(), for an optional part of an answer: {ok, value} or {ok:false, reason}. */
function soft(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    if (isBindingBug(err)) throw err;
    return { ok: false, reason: (err && (err.reason || err.message)) || 'no answer' };
  }
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/** The option value if `v` is one of `options`, else null. */
function optionOf(v, options) {
  const s = String(v);
  return options.some((o) => o[0] === s) ? s : null;
}

/** years * periodsPerYear as a whole number of periods, or null. */
function wholePeriods(years, ppy) {
  const n = years * ppy;
  const r = Math.round(n);
  return Math.abs(n - r) < 1e-6 ? r : null;
}

/** A plain grouped number, ZA style: 8,04. */
function num(v, decimals) {
  return formatNumber(v, { decimals: decimals == null ? 2 : decimals });
}

/** A rate difference in basis points. */
function bps(diff) {
  const v = Math.abs(diff) * 10000;
  return `${num(v, v < 10 ? 1 : 0)} basis point${Math.abs(v - 1) < 1e-9 ? '' : 's'}`;
}

/** "1 + 9,00%" or "1 − 20,00%" — never "1 + -20,00%". */
function onePlus(rate, decimals) {
  return rate < 0 ? `1 − ${P(-rate, decimals)}` : `1 + ${P(rate, decimals)}`;
}

/** A rate with enough decimals that a non-zero rate never prints as 0,00%. */
function Pexact(rate) {
  let d = 2;
  while (d < 6 && rate !== 0 && Math.abs(rate * 100) < 0.5 * Math.pow(10, -d)) d++;
  return P(rate, d);
}

/** Why an annual rate cannot be used, or null. */
function rateProblem(v, label) {
  if (!isNum(v)) return `${label} is not a number.`;
  if (v <= -1) return `${label} of ${P(v)} would lose more than everything in a year, so nothing can compound from it.`;
  return null;
}

/** Validate the globals a calculator uses; returns a reason or null. */
function globalsProblem(globals, keys) {
  const names = { ret: 'The return', ret2: 'The return after retirement', inf: 'Inflation', iesc: 'Income escalation', esc: 'Contribution escalation' };
  for (const k of keys) {
    const v = globals[k];
    if (k === 'fee') {
      if (!isNum(v)) return 'The fee is not a number.';
      if (v < 0) return 'A fee cannot be negative.';
      if (v >= 1) return 'A fee of 100% a year or more leaves nothing to grow.';
      continue;
    }
    const bad = rateProblem(v, names[k] || k);
    if (bad) return bad;
  }
  return null;
}

function timingWords(timing, noun) {
  return timing === ADVANCE ? `at the start of each ${noun}` : `at the end of each ${noun}`;
}

/** Real first, nominal second — or the reverse in the nominal view. */
function viewPair(ctx, realText, nominalText) {
  return ctx && ctx.view === 'nom' ? [nominalText, realText] : [realText, nominalText];
}

/* ── Cashflow parsing (npv-irr) ────────────────────────────────────────── */

// The minus may be ASCII or U+2212 (what a copied figure often carries); digit
// groups may be split by an ordinary, no-break, narrow no-break or thin space.
const TOKEN = /^([-+\u2212])?R?(\d+(?:\.\d+)?|\.\d+)$/i;
const GROUPED = /^([-+\u2212])?R?(\d{1,3}(?:[ \u00A0\u202F\u2009]\d{3})+(?:\.\d+)?)$/i;
const GROUP_SPACES = /[ \u00A0\u202F\u2009]/g;
const MAX_FLOWS = 1200;

/**
 * Read a list of cashflows strictly. Returns {ok:true, flows} or
 * {ok:false, reason}. Nothing is guessed: a comma between two digits could be
 * a thousands separator, a decimal comma or a list separator, and a wrong
 * guess silently turns R100 000 into R100 and R0 — so it is refused.
 */
export function parseCashflows(text) {
  const example = 'Type them like this: -100000, 20000, 30000, 40000 — the first one is now, then one per period.';
  if (typeof text !== 'string') return { ok: false, reason: `The cashflows must be typed as a list of numbers. ${example}` };
  const raw = text.trim();
  if (raw === '') return { ok: false, reason: `There are no cashflows to read. ${example}` };

  const squeezed = /\d,\d/.exec(raw);
  if (squeezed) {
    // Quote the whole offending token, without a separator hanging off its end.
    const at = squeezed.index;
    const before = raw.slice(0, at + 1).split(/\s/).pop();
    const after = raw.slice(at + 1).split(/\s/)[0];
    const snippet = (before + after).replace(/[,;]+$/, '');
    return {
      ok: false,
      reason: `"${snippet}" has a comma directly between two digits. That could be a thousands separator, a decimal comma or a list separator, and each reading gives a different answer. ` +
        'Put a space after every comma that separates cashflows, write amounts without thousands commas (100000, not 100,000), and use a point for decimals.',
    };
  }

  const listed = /[,;]/.test(raw);
  let items = listed ? raw.split(/[,;]/).map((s) => s.trim()) : raw.split(/\s+/);
  // A single trailing separator is harmless ("-100, 50,") — anything emptier is not.
  if (listed && items.length > 1 && items[items.length - 1] === '') items = items.slice(0, -1);

  // In a space-only list, "-R150 500 R60 250" is two grouped amounts, not four
  // cashflows — but every space ends a cashflow here, so it would be read as
  // four. An R on some items and not others is the tell: refuse, don't guess.
  if (!listed) {
    const withR = items.filter((s) => /^[-+−]?R/i.test(s));
    if (withR.length > 0 && withR.length < items.length) {
      const bare = items.find((s) => !/^[-+−]?R/i.test(s));
      return {
        ok: false,
        reason: `Some cashflows have an R in front and "${bare}" does not, which usually means an amount was written with spaces between its digit groups (R150 500). ` +
          'In a list separated only by spaces every space ends a cashflow — separate the cashflows with commas, or write each amount without spaces.',
      };
    }
  }

  const flows = [];
  for (let k = 0; k < items.length; k++) {
    const item = items[k];
    if (item === '') {
      return { ok: false, reason: `Cashflow ${k + 1} is empty — there are two separators in a row. Put 0 where a period has no cashflow.` };
    }
    let m = TOKEN.exec(item);
    let digits = m ? m[2] : null;
    if (!m && listed) {
      m = GROUPED.exec(item);
      digits = m ? m[2].replace(GROUP_SPACES, '') : null;
    }
    if (!m) {
      return {
        ok: false,
        reason: `Cashflow ${k + 1}, "${item}", is not a number this can read. Use digits, an optional minus sign for money going out, and a point for decimals.`,
      };
    }
    if (/^0\d/.test(digits)) {
      return {
        ok: false,
        reason: `Cashflow ${k + 1}, "${item}", starts with a zero, which usually means it is the tail of a number whose digits were grouped with spaces. ` +
          'In a space-separated list every space ends a cashflow — separate them with commas if you group digits.',
      };
    }
    const sign = m[1] === '-' || m[1] === '\u2212' ? -1 : 1;
    const v = sign * Number(digits);
    if (!Number.isFinite(v) || Math.abs(v) > 1e12) {
      return { ok: false, reason: `Cashflow ${k + 1}, "${item}", is larger than any amount this can state exactly.` };
    }
    flows.push(v + 0);
  }

  if (flows.length < 2) {
    return { ok: false, reason: `There is only one cashflow, so there is nothing to discount it against. ${example}` };
  }
  if (flows.length > MAX_FLOWS) {
    return { ok: false, reason: `That is ${flows.length} cashflows; this reads at most ${MAX_FLOWS}.` };
  }
  return { ok: true, flows };
}

/** Runs of sign, skipping zeros: [{sign, from, to}]. */
function signRuns(flows) {
  const runs = [];
  for (let t = 0; t < flows.length; t++) {
    if (flows[t] === 0) continue;
    const s = flows[t] > 0 ? 1 : -1;
    const last = runs[runs.length - 1];
    if (last && last.sign === s) last.to = t;
    else runs.push({ sign: s, from: t, to: t });
  }
  return runs;
}

function describeRuns(runs, noun) {
  return runs.map((r) => {
    const when = r.from === r.to ? `t = ${r.from}` : `t = ${r.from}–${r.to}`;
    return `${r.sign < 0 ? 'out' : 'in'} at ${when}`;
  }).join(', then ') + ` (t counts ${noun}s from now)`;
}

/**
 * Every rate in a wide scan at which NPV crosses zero. Used only to SHOW why
 * IRR is refused; it never claims to have found every root.
 */
function scanRoots(flows) {
  const f = (r) => npv(r, flows);
  const roots = [];
  const lo = Math.log(0.05);
  const hi = Math.log(6);
  const steps = 800;
  let prevR = Math.expm1(lo);
  let prevY = soft(() => f(prevR));
  for (let k = 1; k <= steps; k++) {
    const r = Math.expm1(lo + ((hi - lo) * k) / steps);
    const y = soft(() => f(r));
    if (prevY.ok && y.ok && Number.isFinite(prevY.value) && Number.isFinite(y.value)) {
      if (y.value === 0) roots.push(r);
      else if (prevY.value !== 0 && (prevY.value > 0) !== (y.value > 0)) {
        const root = soft(() => bisect(f, prevR, r));
        if (root.ok) roots.push(root.value);
      }
    }
    prevR = r;
    prevY = y;
  }
  return roots;
}

/* ── nominal-effective ─────────────────────────────────────────────────── */

const QUOTES = [
  ['prime', 'The prime lending rate (from your assumptions)'],
  ['nominal', 'My own rate — nominal, as banks quote it'],
  ['effective', 'My own rate — effective annual'],
];

function computeNominalEffective(vals, ctx) {
  const T = 'This rate cannot be converted';
  const quote = optionOf(vals.quote, QUOTES);
  if (!quote) return refuse(T, 'Say whether the rate is the prime rate, a nominal rate or an effective annual rate.');
  const set = ctx && ctx.set ? ctx.set : null;

  let quoted;
  let record = null;
  if (quote === 'prime') {
    record = getRecord('rates.prime');
    quoted = taggedRate('rates.prime', set);
  } else {
    const bad = rateProblem(vals.rate, 'The rate');
    if (bad) return refuse(T, bad);
    if (quote === 'nominal') {
      const m = optionOf(vals.m, COMPOUNDING);
      if (!m) return refuse(T, 'A nominal rate means nothing until you say how often it compounds — pick a compounding frequency.');
      quoted = annualNominal(vals.rate, Number(m));
    } else {
      quoted = eff(vals.rate);
    }
  }

  const isNominal = quoted.basis === BASIS_NOMINAL;
  const effective = toEffectiveAnnual(quoted);
  const quotedText = formatAnnualRate(quoted, { showEffective: false });
  const monthly = perPeriod(quoted, 12);

  let headline;
  let unit;
  let targetM = null;
  if (isNominal) {
    headline = P(effective, 2);
    unit = 'effective annual';
  } else {
    const m = optionOf(vals.m, COMPOUNDING);
    if (!m) return refuse(T, 'Pick the compounding frequency you want the nominal equivalent at.');
    targetM = Number(m);
    headline = P(nominalFromEffective(effective, targetM), 2);
    unit = `nominal annual, compounded ${ADVERB[targetM]}`;
  }

  // The i/12 trap in rands: the same bond priced under the rate as quoted and
  // under the other common reading of the same words.
  const notes = [];
  const loan = vals.loan;
  const years = vals.years;
  const n = isNum(years) && years > 0 ? wholePeriods(years, 12) : null;
  let exampleUsed = false;
  let exampleGap = 'Give a bond amount and a whole number of months as the term to see what misreading this rate costs in rands.';
  if (isNum(loan) && loan > 0 && n !== null && n > 0) {
    let misread;
    let misreadText;
    if (!isNominal) {
      misread = soft(() => annualNominal(quoted.value, 12));
      misreadText = `Divide ${P(quoted.value)} by 12 as though it were nominal compounded monthly — the i/12 trap — and`;
    } else if (quoted.compoundsPerYear === 12) {
      misread = soft(() => eff(quoted.value));
      misreadText = `Read the same ${P(quoted.value)} as an effective annual rate — a twelfth root instead of a division by 12 — and`;
    } else {
      misread = soft(() => annualNominal(quoted.value, 12));
      misreadText = `Divide ${P(quoted.value)} by 12 as though it compounded monthly, when it compounds ${ADVERB[quoted.compoundsPerYear]}, and`;
    }
    const priced = misread.ok ? soft(() => {
      const right = pmtFromPv(loan, monthly, n, ARREAR);
      const wrong = pmtFromPv(loan, perPeriod(misread.value, 12), n, ARREAR);
      return { right, wrong };
    }) : { ok: false };
    if (priced.ok && isNum(priced.value.right) && isNum(priced.value.wrong)) {
      const { right, wrong } = priced.value;
      const diff = wrong - right;
      // Formatting runs inside soft(): an example bond too large to state in
      // rands must cost the example, never the conversion the user asked for.
      const text = soft(() => `On a ${R(loan)} bond over ${yearsText(years)}, the monthly instalment at ${quotedText} is ${Rc(right)}. ` +
        `${misreadText} it comes out at ${Rc(wrong)} — ` +
        (Math.abs(diff) < 0.005
          ? 'the same to the cent, because at a rate this close to zero the two readings coincide.'
          : `${Rc(Math.abs(diff))} a month ${diff > 0 ? 'too much' : 'too little'}, or ${R(Math.abs(diff) * n)} over the term. ` +
            'Neither reading is wrong; using one where the other was meant is.'));
      if (text.ok) {
        exampleUsed = true;
        notes.push({ tone: 'warn', text: text.value });
      } else {
        exampleGap = 'That example bond is too large to state in rands, so the bond example is left out.';
      }
    }
  }
  if (!exampleUsed) {
    notes.push({ tone: 'info', text: exampleGap });
  }

  // (1 + i)^(1/12) − 1 sits below i/12 for every i ≠ 0 — for a negative rate
  // that means FURTHER from zero, so "less than a twelfth" must say which way.
  const twelfth = effective / 12;
  const rootSide = Math.abs(monthly - twelfth) < 5e-7
    ? 'the same as a twelfth of it at a rate this close to zero'
    : effective > 0
      ? `smaller than a twelfth of it (${P(twelfth, 4)})`
      : `further below zero than a twelfth of it (${P(twelfth, 4)})`;
  notes.unshift({
    tone: 'info',
    text: `That is ${P(monthly, 4)} a month: ${isNominal && quoted.compoundsPerYear === 12
      ? 'a nominal rate compounded monthly divides by 12, by definition'
      : `the twelfth root of (${onePlus(effective, 2)}), less 1, which is ${rootSide}`}.`,
  });

  let extraLedger = [];
  if (record) {
    const overridden = Boolean(set && Array.isArray(set.overridden) && set.overridden.includes('rates.prime'));
    extraLedger = [{
      label: record.label,
      value: quotedText,
      tier: record.tier,
      overridden,
      was: overridden ? formatAnnualRate(taggedRate('rates.prime', null), { showEffective: false }) : null,
    }];
    notes.push({
      tone: record.confidence === 'verified' ? 'info' : 'warn',
      text: `Prime is read from your assumptions: ${quotedText}${overridden ? ' (your figure)' : `, as at ${record.asOf}`}, ` +
        `confidence ${record.confidence}. Banks quote it nominal, compounded monthly — which is exactly why dividing it by 12 is right, ` +
        'and why dividing an effective rate by 12 is not.',
    });
  }

  const rows = [];
  for (const m of [1, 2, 4, 12, 26, 52, 365]) {
    const nom = nominalFromEffective(effective, m);
    rows.push([`Compounded ${ADVERB[m]}`, P(nom, 4), `${P(nom / m, 4)} a ${NOUN[m]}`]);
  }
  rows.push(['Continuously (force of interest)', P(forceOfInterest(effective), 4), '—']);

  const example = exampleUsed ? `, and what misreading it would do to a ${R(loan)} bond over ${yearsText(years)}` : '';
  let sentence;
  if (quote === 'prime') sentence = `You asked what the prime lending rate — ${quotedText} — comes to as an effective annual rate${example}.`;
  else if (quote === 'nominal') sentence = `You have a rate of ${quotedText} and want the effective annual rate it actually charges or earns${example}.`;
  else sentence = `You have an effective annual rate of ${P(quoted.value)} and want the nominal annual rate, compounded ${ADVERB[targetM]}, that means the same thing${example}.`;

  return {
    label: isNominal ? 'Every year that rate actually compounds to' : 'The same rate, quoted the way a bank would',
    headline,
    unit,
    secondary: isNominal ? `from ${quotedText}` : `from ${formatAnnualRate(quoted)}`,
    sentence,
    notes,
    table: { caption: 'Show the same rate at every compounding frequency', columns: ['Quoted as', 'Annual rate', 'Per period'], rows },
    basis: basisOf({}, [], [['quoted', quotedText], ['effective', P(effective, 4)], ['example', 'level monthly instalments, in arrear']]),
    assumptions: extraLedger,
    method: 'Effective = (1 + j/m)^m − 1 for a rate j compounded m times a year; the reverse takes the m-th root. ' +
      'A monthly rate is j/12 only when j is nominal compounded monthly — otherwise it is (1 + effective)^(1/12) − 1. ' +
      'The bond example uses level monthly instalments paid at the end of each month, as SA bonds are.',
  };
}

/* ── real-return ───────────────────────────────────────────────────────── */

function computeRealReturn(vals, globals, ctx) {
  const T = 'No real return can be worked out';
  const bad = rateProblem(vals.nominal, 'The nominal return') || globalsProblem(globals, ['inf']);
  if (bad) return refuse(T, bad);
  const nom = vals.nominal;
  const inf = globals.inf;
  const real = realFromNominal(nom, inf);
  const approx = nom - inf;
  const err = fisherApproximationError(nom, inf);

  const amount = vals.amount;
  const years = vals.years;
  let example = null;
  if (isNum(amount) && amount > 0 && isNum(years) && years > 0) {
    const res = soft(() => {
      const nominalFv = fvLump(amount, nom, years);
      const realFv = deflate(nominalFv, inf, years);
      const shortcutFv = approx > -1 ? fvLump(amount, approx, years) : null;
      return { nominalFv, realFv, shortcutFv };
    });
    if (res.ok && isNum(res.value.nominalFv) && isNum(res.value.realFv)) example = res.value;
  }

  let secondary;
  if (example) {
    const [first, second] = viewPair(ctx,
      `${R(example.realFv)} in today's money`,
      `${R(example.nominalFv)} nominal`);
    secondary = `${R(amount)} becomes ${first} after ${yearsText(years)} (${second})`;
  } else {
    secondary = `from ${P(nom)} nominal a year, with CPI at ${P(inf)}`;
  }

  const direction = err > 1e-12 ? 'too generous' : err < -1e-12 ? 'too pessimistic' : 'exact here';
  let verdictText = `The subtraction shortcut says ${P(nom)} − ${P(inf)} = ${P(approx)}`;
  if (direction === 'exact here') {
    // The shortcut error is (nominal − CPI)·CPI ÷ (1 + CPI): it vanishes when
    // CPI is zero OR when the return exactly matches CPI. Say which.
    verdictText += inf === 0
      ? ', which is exact only because inflation is zero.'
      : ', which is exact only because the return exactly matches inflation, so both answers are zero.';
  } else {
    verdictText += ` — ${bps(err)} ${direction}`;
    if (example && isNum(example.shortcutFv)) {
      const gap = example.shortcutFv - example.realFv;
      verdictText += `, which over ${yearsText(years)} ${gap >= 0 ? 'overstates' : 'understates'} today's money by ${R(Math.abs(gap))}`;
    }
    verdictText += '.';
  }

  const rows = [];
  if (example) {
    for (const y of [1, 5, 10, 20, 30, 40]) {
      const exact = fvLump(amount, real, y);
      const shortcut = approx > -1 ? fvLump(amount, approx, y) : NaN;
      rows.push([String(y), R(exact), R(shortcut), isNum(shortcut) ? R(shortcut - exact) : '—']);
    }
  }

  return {
    label: 'After inflation, your return is',
    headline: P(real, 2),
    unit: 'a year, real (effective annual, after inflation)',
    secondary,
    verdict: { tone: Math.abs(err) >= 0.001 ? 'warn' : 'ok', text: verdictText },
    sentence: `You earn ${P(nom)} a year before inflation, and inflation runs at ${P(inf)} a year${example ? `; the example follows ${R(amount)} for ${yearsText(years)}` : ''}.`,
    notes: [{
      tone: 'info',
      text: 'Inflation divides, it does not subtract: a rand that grows by (1 + nominal) buys (1 + nominal) ÷ (1 + CPI) as much. The gap is small in one year and compounds in every one after it.',
    }],
    sensitivity: sensitivity(globals, (g) => realFromNominal(nom, g.inf), [{ key: 'inf', label: 'Inflation', step: 0.01 }], (v) => P(v, 2)),
    table: rows.length ? {
      caption: `Show ${R(amount)} in today's money, exact against the shortcut`,
      columns: ['Years', "Today's money (exact)", 'Shortcut', 'Shortcut error'],
      rows,
    } : undefined,
    basis: basisOf(globals, ['inf'], [['nominal return', `${P(nom)} effective annual`], ['relation', 'exact Fisher']]),
    method: 'real = (1 + nominal) ÷ (1 + CPI) − 1, the exact Fisher relation, with both rates effective annual. ' +
      "Today's money divides a future amount by (1 + CPI)^years.",
  };
}

/* ── force-of-interest ─────────────────────────────────────────────────── */

const FORCE_DIRS = [
  ['i2d', 'From an effective annual rate to a force of interest'],
  ['d2i', 'From a force of interest to an effective annual rate'],
];

function computeForce(vals) {
  const T = 'This rate cannot be converted';
  const dir = optionOf(vals.dir, FORCE_DIRS);
  if (!dir) return refuse(T, 'Say which way to convert: from an effective rate, or from a force of interest.');
  let i;
  let delta;
  if (dir === 'i2d') {
    const bad = rateProblem(vals.rate, 'The effective rate');
    if (bad) return refuse(T, bad);
    i = vals.rate;
    delta = forceOfInterest(i);
  } else {
    if (!isNum(vals.rate)) return refuse(T, 'The force of interest is not a number.');
    delta = vals.rate;
    i = effectiveFromForce(delta);
    if (!isNum(i)) return refuse(T, `A force of interest of ${P(delta)} compounds to more than any rate this can state.`);
    // expm1 of a large negative force rounds to exactly −1: R1 shrinks to less
    // than any amount a double can tell from nothing.
    if (i <= -1) return refuse(T, `A force of interest of ${P(delta)} a year shrinks R1 to e^(${num(delta, 2)}) after a year — too close to nothing to state as an effective rate.`);
  }

  const rows = [];
  for (const m of [1, 2, 4, 12, 52, 365]) {
    const nom = nominalFromEffective(i, m);
    rows.push([`Compounded ${ADVERB[m]}`, P(nom, 4), P(nom - delta, 4)]);
  }
  rows.push(['Continuously (δ)', P(delta, 4), P(0, 4)]);

  const isForward = dir === 'i2d';
  return {
    label: isForward ? 'The force of interest is' : 'The effective annual rate is',
    headline: isForward ? P(delta, 4) : P(i, 4),
    unit: isForward ? 'a year, force of interest (continuously compounded)' : 'effective annual',
    secondary: isForward ? `from ${P(i, 4)} effective annual` : `from a force of interest of ${P(delta, 4)} a year`,
    sentence: isForward
      ? `You have an effective annual rate of ${P(i)} and want the continuously compounded rate that grows money at the same speed.`
      : `You have a force of interest of ${P(delta)} a year and want the effective annual rate it compounds to.`,
    notes: [
      { tone: 'info', text: `R1 grows to e^(δt) after t years — R${num(Math.exp(delta), 4)} after one year, the same as (${onePlus(i, 4)}).` },
      { tone: 'info', text: 'Forces of interest ADD across years and across sources of growth, where effective rates multiply. That is why actuarial formulas are written with δ: a 20-year discount factor is simply e^(−20δ).' },
    ],
    table: { caption: 'Show how each compounding frequency closes in on δ', columns: ['Quoted as', 'Nominal annual rate', 'Above δ by'], rows },
    basis: basisOf({}, [], [['relation', 'δ = ln(1 + i)'], ['effective', P(i, 4)]]),
    method: 'δ = ln(1 + i) and i = e^δ − 1, computed with log1p and expm1 so tiny rates keep their precision. ' +
      'A nominal rate compounded m times a year, m(1 + i)^(1/m) − m, falls towards δ as m grows.',
  };
}

/* ── pv-fv ─────────────────────────────────────────────────────────────── */

const PVFV_MODES = [
  ['fv', 'Grow it forward — what will it be worth?'],
  ['pv', 'Discount it back — what is it worth today?'],
];

function computePvFv(vals, globals, ctx) {
  const T = 'This cannot be grown or discounted';
  const mode = optionOf(vals.mode, PVFV_MODES);
  const freq = optionOf(vals.freq, PAY_FREQ);
  const timing = optionOf(vals.timing, TIMINGS);
  if (!mode) return refuse(T, 'Say whether to grow the money forward or discount it back.');
  if (!freq) return refuse(T, 'Say how often the payment is made.');
  if (!timing) return refuse(T, 'Say whether each payment is made at the start or at the end of its period — the difference is a full period of growth on every payment.');
  const { lump, pmt, years } = vals;
  if (!isNum(lump) || !isNum(pmt)) return refuse(T, 'The lump sum and the payment must both be numbers.');
  if (!isNum(years) || years < 0) return refuse(T, 'The term must be zero years or more.');
  const ppy = Number(freq);
  const noun = NOUN[ppy];
  const n = wholePeriods(years, ppy);
  if (n === null) return refuse(T, `${num(years)} years is not a whole number of ${noun}s, so the last payment would be a part-payment. Round the term to a whole ${noun}.`);
  const bad = globalsProblem(globals, ['ret', 'fee', 'inf']);
  if (bad) return refuse(T, bad);

  const rateOf = (g) => perPeriod(eff(netOfFee(g.ret, g.fee)), ppy);
  const j = netOfFee(globals.ret, globals.fee);
  const i = rateOf(globals);
  const other = timing === ADVANCE ? ARREAR : ADVANCE;
  const paidIn = lump + pmt * n;

  const fvAt = (g, periods, tm) => {
    const ii = rateOf(g);
    const nominal = fvLump(lump, ii, periods) + fvAnnuity(pmt, ii, periods, tm);
    return { nominal, real: deflate(nominal, g.inf, periods / ppy) };
  };
  const pvOf = (g, tm) => {
    const ii = rateOf(g);
    return pvLump(lump, ii, n) + pvAnnuity(pmt, ii, n, tm);
  };

  const basis = basisOf(globals, ['ret', 'fee', 'inf'], [
    ['net return', `${P(j)} effective annual`],
    ['payments', `${noun}ly, ${timing === ADVANCE ? 'in advance' : 'in arrear'}`],
  ]);
  const method = `Return is effective annual. Fees come off the grown balance, so the net rate is (1 + return)(1 − fee) − 1 = ${P(j)}, ` +
    `converted to ${P(i, 4)} a ${noun} by ${ppy === 1 ? 'using the annual rate as it is' : `taking the ${ROOT[ppy]} root of (1 + ${P(j)})`}, never by dividing. ` +
    `Payments are level in nominal rands, paid ${timingWords(timing, noun)}. Today's money divides by (1 + CPI)^years.`;

  if (mode === 'fv') {
    const base = fvAt(globals, n, timing);
    const alt = fvAt(globals, n, other);
    if (!isNum(base.nominal) || !isNum(base.real)) return refuse(T, 'The result is too large to state.');
    const nomView = ctx && ctx.view === 'nom';
    const pick = (x) => (nomView ? x.nominal : x.real);

    const ys = [];
    const stepY = Math.max(1, Math.ceil(years / 100));
    for (let y = 0; y <= years + 1e-9; y += stepY) ys.push(y);
    if (ys[ys.length - 1] !== years) ys.push(years);
    const pts = ys.map((y) => fvAt(globals, wholePeriods(y, ppy) ?? Math.round(y * ppy), timing));
    const chartOk = pts.every((p) => isNum(p.nominal) && isNum(p.real));
    const timingGap = pick(base) - pick(alt);
    const timingText = Math.abs(timingGap) < 0.5
      ? 'the same to the rand, because with no net growth or no payments the timing changes nothing'
      : `${R(Math.abs(timingGap))} ${timingGap > 0 ? 'less' : 'more'}, one ${noun}'s growth on every payment`;

    return {
      label: `After ${yearsText(years)} you have`,
      headline: R(pick(base)),
      unit: nomView ? `nominal, in ${yearsText(years)}` : `in today's money, after ${yearsText(years)}`,
      secondary: nomView ? `${R(base.real)} in today's money` : `${R(base.nominal)} nominal in ${yearsText(years)}`,
      sentence: `You have ${R(lump)} now and add ${Rc(pmt)} ${timingWords(timing, noun)} for ${yearsText(years)}, ` +
        `earning ${P(globals.ret)} a year before fees of ${P(globals.fee)}, with inflation at ${P(globals.inf)}.`,
      notes: [
        { tone: 'info', text: `You put in ${R(paidIn)}; growth adds ${R(base.nominal - paidIn)} in nominal rands.` },
        { tone: 'info', text: `With each payment made ${timingWords(other, noun)} instead, you would have ${R(pick(alt))} ${nomView ? 'nominal' : "in today's money"} — ${timingText}.` },
      ],
      sensitivity: sensitivity(globals, (g) => pick(fvAt(g, n, timing)), [
        { key: 'ret', label: 'Return', step: 0.01 },
        { key: 'inf', label: 'Inflation', step: 0.01 },
      ]),
      charts: chartOk && ys.length > 1 ? [{
        type: 'line',
        caption: 'Balance over the term',
        desc: `The balance grows from ${R(lump)} to ${R(base.nominal)} nominal, which is ${R(base.real)} in today's money.`,
        x: { values: ys, label: 'Years from now', format: 'year' },
        series: [
          { key: 'real', label: "Today's money", values: pts.map((p) => p.real), className: 'serie--real' },
          { key: 'nominal', label: 'Nominal', values: pts.map((p) => p.nominal), className: 'serie--nominal' },
        ],
        yFormat: 'R',
      }] : [],
      basis,
      method,
    };
  }

  const pv = pvOf(globals, timing);
  const pvAlt = pvOf(globals, other);
  if (!isNum(pv)) return refuse(T, 'The result is too large to state.');
  const lastReal = n > 0 ? deflate(pmt, globals.inf, (timing === ARREAR ? n : n - 1) / ppy) : 0;
  const notes = [
    { tone: 'info', text: `Undiscounted, that is ${R(paidIn)} in total. Waiting costs ${R(paidIn - pv)} of it at a net ${P(j)} a year.` },
    { tone: 'info', text: `With each payment made ${timingWords(other, noun)} instead, it is worth ${R(pvAlt)} today.` },
  ];
  if (n > 0 && pmt !== 0) {
    notes.push({ tone: 'info', text: `The payments are level in nominal rands, so inflation erodes them: the last ${Rc(pmt)} buys what ${Rc(lastReal)} buys today, at CPI of ${P(globals.inf)}.` });
  }
  return {
    label: 'Today, that is worth',
    headline: R(pv),
    unit: "in today's money (present value)",
    secondary: `for ${R(lump)} in ${yearsText(years)} plus ${Rc(pmt)} ${timingWords(timing, noun)} until then`,
    sentence: `You will receive ${R(lump)} in ${yearsText(years)} and ${Rc(pmt)} ${timingWords(timing, noun)} until then, ` +
      `and you value it at the ${P(globals.ret)} a year you could earn instead, less fees of ${P(globals.fee)}.`,
    notes,
    sensitivity: sensitivity(globals, (g) => pvOf(g, timing), [{ key: 'ret', label: 'Return', step: 0.01 }]),
    basis,
    method,
  };
}

/* ── growing-annuity ───────────────────────────────────────────────────── */

const ESC_MODES = [
  ['annual', 'Once a year, on each anniversary (how SA incomes and rentals rise)'],
  ['period', 'With every payment, smoothly, at the equivalent rate'],
];

/** PV of an escalating income, under an explicit escalation convention. */
function pvEscalating(pmt1, g, j, n, ppy, timing, mode) {
  const iP = perPeriod(eff(j), ppy);
  if (mode === 'period' || ppy === 1) {
    return pvGrowingAnnuity(pmt1, perPeriod(eff(g), ppy), iP, n, timing);
  }
  // Annual steps: year k pays ppy level payments of pmt1(1+g)^k. One year of
  // them, valued at the start of that year, is `block`; the years then form a
  // growing annuity-due at the annual rates.
  const years = Math.floor(n / ppy);
  const rem = n - years * ppy;
  const block = pvAnnuity(1, iP, ppy, timing);
  let pv = pmt1 * block * pvGrowingAnnuity(1, g, j, years, ADVANCE);
  if (rem > 0) pv += pmt1 * accumulationFactor(g, years) * pvAnnuity(1, iP, rem, timing) * discountFactor(j, years);
  return pv;
}

function pvEscalatingForever(pmt1, g, j, ppy, timing, mode) {
  const iP = perPeriod(eff(j), ppy);
  if (mode === 'period' || ppy === 1) return pvGrowingPerpetuity(pmt1, perPeriod(eff(g), ppy), iP, timing);
  return pmt1 * pvAnnuity(1, iP, ppy, timing) * pvGrowingPerpetuity(1, g, j, ADVANCE);
}

function computeGrowingAnnuity(vals, globals, ctx) {
  const T = 'This income cannot be valued';
  const freq = optionOf(vals.freq, PAY_FREQ);
  const timing = optionOf(vals.timing, TIMINGS);
  const mode = optionOf(vals.escmode, ESC_MODES);
  if (!freq) return refuse(T, 'Say how often the income is paid.');
  if (!timing) return refuse(T, 'Say whether each payment is made at the start or at the end of its period.');
  if (!mode) return refuse(T, 'Say how the income escalates — once a year, or with every payment. The two differ by real money and neither is a safe default to assume.');
  const { pmt1, years } = vals;
  if (!isNum(pmt1)) return refuse(T, 'The first payment must be a number.');
  if (!isNum(years) || years < 0) return refuse(T, 'The term must be zero years or more.');
  const ppy = Number(freq);
  const noun = NOUN[ppy];
  const n = wholePeriods(years, ppy);
  if (n === null) return refuse(T, `${num(years)} years is not a whole number of ${noun}s. Round the term to a whole ${noun}.`);
  const bad = globalsProblem(globals, ['ret2', 'fee', 'iesc', 'inf']);
  if (bad) return refuse(T, bad);

  const valueAt = (gl) => pvEscalating(pmt1, gl.iesc, netOfFee(gl.ret2, gl.fee), n, ppy, timing, mode);
  const j = netOfFee(globals.ret2, globals.fee);
  const g = globals.iesc;
  const pv = valueAt(globals);
  if (!isNum(pv)) return refuse(T, 'The result is too large to state.');
  const forever = soft(() => pvEscalatingForever(pmt1, g, j, ppy, timing, mode));
  const level = pvAnnuity(pmt1, perPeriod(eff(j), ppy), n, timing);

  const annualSteps = mode === 'annual' && ppy > 1;
  const secondary = forever.ok && isNum(forever.value)
    ? `${R(forever.value)} to pay it forever (a growing perpetuity)`
    : `Forever: no finite value — escalation of ${P(g)} is at or above the net return of ${P(j)}`;

  const notes = [];
  if (n > 0) {
    const lastNominal = annualSteps
      ? pmt1 * accumulationFactor(g, Math.ceil(n / ppy) - 1)
      : pmt1 * accumulationFactor(perPeriod(eff(g), ppy), n - 1);
    const lastReal = deflate(lastNominal, globals.inf, (timing === ARREAR ? n : n - 1) / ppy);
    const [first, second] = viewPair(ctx, `${Rc(lastReal)} in today's money`, `${Rc(lastNominal)} nominal`);
    notes.push({ tone: 'info', text: `The last payment is ${first} (${second}), with income escalation at ${P(g)} and CPI at ${P(globals.inf)}.` });
    if (level > 0) {
      notes.push({ tone: 'info', text: `A level ${Rc(pmt1)} ${timingWords(timing, noun)} would cost ${R(level)}; the escalation ${pv >= level ? 'adds' : 'takes off'} ${R(Math.abs(pv - level))} (${P(Math.abs(pv - level) / level, 1)}).` });
    }
  }
  if (!forever.ok) notes.push({ tone: 'warn', text: `A never-ending version has no price: ${forever.reason}.` });

  const chartYears = [];
  const nominalPay = [];
  const realPay = [];
  const fullYears = Math.ceil(n / ppy);
  const stepY = Math.max(1, Math.ceil(fullYears / 100));
  for (let k = 0; k < fullYears; k += stepY) {
    const p = annualSteps ? pmt1 * accumulationFactor(g, k) : pmt1 * accumulationFactor(perPeriod(eff(g), ppy), k * ppy);
    chartYears.push(k);
    nominalPay.push(p);
    realPay.push(deflate(p, globals.inf, k + (timing === ARREAR ? 1 / ppy : 0)));
  }
  const chartOk = chartYears.length > 1 && nominalPay.every(isNum) && realPay.every(isNum);

  return {
    label: 'An income that rises every year costs, today,',
    headline: R(pv),
    unit: "in today's money (present value)",
    secondary,
    sentence: `You want ${Rc(pmt1)} ${timingWords(timing, noun)} for ${yearsText(years)}, rising at ${P(g)} a year ` +
      `${annualSteps ? 'once a year on each anniversary' : 'with every payment'}, valued at a return of ${P(globals.ret2)} less fees of ${P(globals.fee)}.`,
    notes,
    sensitivity: sensitivity(globals, (gl) => valueAt(gl), [
      { key: 'ret2', label: 'Return in retirement', step: 0.01 },
      { key: 'iesc', label: 'Escalation', step: 0.01 },
    ]),
    charts: chartOk ? [{
      type: 'line',
      caption: 'Each year’s payment',
      desc: `The payment rises from ${Rc(pmt1)} to ${Rc(nominalPay[nominalPay.length - 1])} nominal; in today's money it ${g >= globals.inf ? 'holds or gains' : 'loses'} buying power.`,
      x: { values: chartYears, label: 'Year of payment', format: 'year' },
      series: [
        { key: 'real', label: "Today's money", values: realPay, className: 'serie--real' },
        { key: 'nominal', label: 'Nominal', values: nominalPay, className: 'serie--nominal' },
      ],
      yFormat: 'R',
    }] : [],
    basis: basisOf(globals, ['ret2', 'fee', 'iesc', 'inf'], [
      ['net discount rate', `${P(j)} effective annual`],
      ['escalation', annualSteps ? 'annual steps' : 'every payment'],
      ['payments', `${noun}ly, ${timing === ADVANCE ? 'in advance' : 'in arrear'}`],
    ]),
    method: `The first payment is exactly ${Rc(pmt1)}. ${annualSteps
      ? `It stays level for a year and rises by ${P(g)} on each anniversary: each year's ${ppy} payments are valued as a block, and the blocks form a growing annuity-due at the annual rates.`
      : `Payment t is ${Rc(pmt1)} × (1 + g)^(t − 1), with g the ${noun}ly equivalent of ${P(g)} a year.`} ` +
      `Discounting is at the return net of fees, (1 + return)(1 − fee) − 1 = ${P(j)}, converted by roots, never division.`,
  };
}

/* ── npv-irr ───────────────────────────────────────────────────────────── */

const FLOW_GAPS = [
  ['1', 'A year'],
  ['4', 'A quarter'],
  ['12', 'A month'],
];

function computeNpvIrr(vals) {
  const T = 'These cashflows cannot be read';
  const parsed = parseCashflows(vals.flows);
  if (!parsed.ok) return refuse(T, parsed.reason);
  const flows = parsed.flows;
  const gap = optionOf(vals.ppy, FLOW_GAPS);
  if (!gap) return refuse(T, 'Say how far apart the cashflows are.');
  const bad = rateProblem(vals.rate, 'The discount rate');
  if (bad) return refuse('No NPV at this rate', bad);
  const ppy = Number(gap);
  const noun = NOUN[ppy];
  const rate = vals.rate;
  const iP = perPeriod(eff(rate), ppy);
  const value = npv(iP, flows);
  if (!isNum(value)) return refuse('No NPV at this rate', 'At this rate the discounted cashflows are too large to state.');

  const runs = signRuns(flows);
  const changes = Math.max(0, runs.length - 1);
  const notes = [];
  let secondary;
  let irrAnnual = null;

  if (changes === 1) {
    const found = soft(() => irr(flows));
    if (found.ok && isNum(found.value)) {
      irrAnnual = Math.pow(1 + found.value, ppy) - 1;
      const tooBig = !isNum(irrAnnual) || irrAnnual > 1e4;
      secondary = tooBig
        ? `IRR above 1 000 000% a year (${P(found.value, 2)} a ${noun})`
        : `IRR ${P(irrAnnual, 2)} effective a year${ppy === 1 ? '' : ` (${P(found.value, 3)} a ${noun})`}`;
      if (tooBig) irrAnnual = null;
    } else {
      secondary = 'IRR: none found';
      notes.push({ tone: 'warn', text: `No break-even rate was found: ${found.reason}.` });
    }
  } else if (changes === 0) {
    secondary = 'IRR: not defined — the cashflows never change sign';
    notes.push({
      tone: 'warn',
      text: runs.length === 0
        ? 'Every cashflow is zero, so there is nothing to break even. IRR needs at least one flow each way.'
        : `Every cashflow is ${runs[0].sign > 0 ? 'money in' : 'money out'}, so there is no rate at which they break even. IRR needs at least one flow each way.`,
    });
  } else {
    secondary = `IRR: not defined — the cashflows change sign ${changes} times`;
    const roots = scanRoots(flows).map((r) => Math.pow(1 + r, ppy) - 1).filter((r) => isNum(r) && r < 1e4);
    let why = `Your cashflows go ${describeRuns(runs, noun)}. They change sign ${changes} times, and by Descartes' rule of signs ` +
      `NPV can then be zero at up to ${changes} different rates — so no single rate is "the" IRR, and reporting whichever one a search reached first would be a guess.`;
    if (roots.length >= 2) {
      why += ` Here NPV is zero at ${roots.map((r) => P(r, 2)).join(' and at ')} a year.`;
    } else if (roots.length === 1) {
      why += ` A scan found NPV zero at ${P(roots[0], 2)} a year, but another root can sit outside any range searched, so it is not safe to call it the IRR.`;
    }
    why += ' Judge these cashflows by their NPV at a rate you choose.';
    notes.push({ tone: 'danger', text: why });
  }

  const rows = flows.map((cf, t) => {
    const df = discountFactor(iP, t);
    return [String(t), R(cf), num(df, 4), R(cf * df)];
  });
  rows.push(['Total', R(flows.reduce((a, b) => a + b, 0)), '', R(value)]);

  // NPV profile — how the answer moves with the rate, which is the honest way
  // to show sensitivity to a hurdle rate the user chose.
  const candidates = [0, rate * 100 - 10, rate * 100 + 10, 40];
  if (irrAnnual !== null) candidates.push(irrAnnual * 100 - 10, irrAnnual * 100 + 10);
  // No lower than −50% a year as a rule, where NPVs explode — extended only as
  // far as needed to keep a rate below that on its own chart.
  const xFloor = Math.max(-95, Math.min(-50, Math.floor(rate * 100) - 5));
  const xLo = Math.max(xFloor, Math.floor(Math.min(...candidates)));
  const xHi = Math.min(300, Math.ceil(Math.max(...candidates)));
  const xs = [];
  const ys = [];
  const pts = 60;
  for (let k = 0; k <= pts; k++) {
    const x = xLo + ((xHi - xLo) * k) / pts;
    const y = soft(() => npv(perPeriod(eff(x / 100), ppy), flows));
    xs.push(x);
    ys.push(y.ok ? y.value : NaN);
  }
  const chartOk = ys.every(isNum) && xHi > xLo;

  const shown = flows.slice(0, 8).map((cf) => R(cf)).join(', ') + (flows.length > 8 ? `, … (${flows.length} in all)` : '');
  return {
    label: `At ${P(rate)} a year, these cashflows are worth`,
    headline: R(value),
    unit: `today, net present value at ${P(rate)} effective a year`,
    secondary,
    // Judged on the figure as shown: an NPV that prints as R 0 is break-even,
    // not "positive" beside a headline of zero.
    verdict: value >= 0.5
      ? { tone: 'ok', text: `Positive: at ${P(rate)} a year the money coming in is worth more today than the money going out.` }
      : value <= -0.5
        ? { tone: 'warn', text: `Negative: at ${P(rate)} a year the money going out is worth more today than the money coming in.` }
        : { tone: 'ok', text: `Break-even to the rand at ${P(rate)} a year: the money in and the money out are worth the same today.` },
    sentence: `You have ${flows.length} cashflows, one a ${noun} starting now — ${shown} — and you discount them at ${P(rate)} a year, effective.`,
    notes,
    table: { caption: `Show each cashflow discounted (${flows.length} rows)`, columns: [`${noun[0].toUpperCase()}${noun.slice(1)}`, 'Cashflow', 'Discount factor', 'Worth today'], rows, finalRow: rows.length - 1 },
    charts: chartOk ? [{
      type: 'line',
      caption: 'NPV at every discount rate',
      desc: `NPV falls from ${R(ys[0])} at ${num(xLo, 0)}% a year to ${R(ys[ys.length - 1])} at ${num(xHi, 0)}%; wherever it crosses zero is a rate at which the cashflows break even.`,
      x: { values: xs, label: 'Discount rate, % a year (effective)', format: 'int' },
      series: [{ key: 'npv', label: 'NPV', values: ys, className: 'serie--nominal' }],
      marks: rate * 100 >= xLo && rate * 100 <= xHi ? [{ x: rate * 100, label: 'your rate' }] : [],
      zeroLine: true,
      yFormat: 'R',
    }] : [],
    basis: basisOf({}, [], [['discount rate', formatAnnualRate(eff(rate))], ['timing', `first cashflow now, then one each ${noun}`]]),
    method: `Cashflow t is multiplied by (1 + i)^−t, where i = ${P(iP, 4)} is the ${noun}ly equivalent of ${P(rate)} a year taken by a root, not a division; ` +
      'the first cashflow is now and is not discounted. IRR is found by bisection and refused unless the cashflows change sign exactly once.',
  };
}

/* ── cagr ──────────────────────────────────────────────────────────────── */

function computeCagr(vals, globals) {
  const T = 'No growth rate can be worked out';
  const { start, end, years } = vals;
  if (!isNum(start) || start <= 0) return refuse(T, 'The starting value must be more than zero — growth from nothing has no rate.');
  if (!isNum(end) || end <= 0) return refuse(T, 'The ending value must be more than zero. Something that went to zero lost 100%, and no compound rate describes a total loss.');
  if (!isNum(years) || years <= 0) return refuse(T, 'The term must be more than zero years.');
  const bad = globalsProblem(globals, ['inf']);
  if (bad) return refuse(T, bad);

  const c = cagr(start, end, years);
  const real = realFromNominal(c, globals.inf);
  const total = end / start - 1;
  const simple = total / years;
  const overstated = simple - c;

  const notes = [
    { tone: 'info', text: `Check: ${R(start)} × (1 + ${P(c, 4)})^${num(years, years % 1 === 0 ? 0 : 2)} = ${R(fvLump(start, c, years))}.` },
  ];
  if (Math.abs(overstated) > 1e-6) {
    notes.push({
      tone: 'warn',
      text: `Total growth is ${P(total, 1)}. Dividing that by ${num(years, years % 1 === 0 ? 0 : 2)} years gives ${P(simple)} a year — the simple average, ` +
        `${bps(overstated)} ${overstated > 0 ? 'higher' : 'lower'} than the compound rate because it ignores growth on growth.`,
    });
  }
  notes.push({ tone: 'info', text: 'CAGR is the one steady rate that joins the two values. It says nothing about the path between them — a volatile investment and a savings account can share a CAGR.' });

  return {
    label: 'It grew, on average, by',
    headline: P(c, 2),
    unit: 'a year, compound (effective annual), nominal',
    secondary: `${P(real, 2)} a year real, if inflation averaged your CPI assumption of ${P(globals.inf)}`,
    sentence: `Your investment went from ${R(start)} to ${R(end)} over ${yearsText(years)}.`,
    notes,
    basis: basisOf(globals, ['inf'], [['convention', 'compound, effective annual']]),
    method: 'CAGR = (end ÷ start)^(1 ÷ years) − 1. The real figure uses the exact Fisher relation, (1 + CAGR) ÷ (1 + CPI) − 1, ' +
      'with your forward CPI assumption standing in for the inflation that actually happened over the period.',
  };
}

/* ── doubling-time ─────────────────────────────────────────────────────── */

function computeDoubling(vals, globals) {
  const T = 'Money never doubles at this rate';
  const bad = rateProblem(vals.rate, 'The rate') || globalsProblem(globals, ['inf']);
  if (bad) return refuse('No doubling time can be worked out', bad);
  const rate = vals.rate;
  if (rate <= 0) {
    return refuse(T, `At ${P(rate)} a year, R1 never becomes R2 — ${rate === 0 ? 'it stays R1 forever' : 'it shrinks every year'}. A doubling time needs a positive rate.`);
  }
  const d = doublingTime(rate);
  if (!isNum(d.exact)) return refuse(T, 'This rate is too small for a doubling time this can state.');
  const diff = d.ruleOf72 - d.exact;
  const months = Math.abs(diff) * 12;

  const notes = [];
  const real = realFromNominal(rate, globals.inf);
  if (real > 0) {
    const rd = doublingTime(real);
    notes.push({ tone: 'info', text: `In buying power, after inflation of ${P(globals.inf)}, the real return is ${P(real)} and buying power doubles in ${num(rd.exact)} years.` });
  } else {
    notes.push({ tone: 'warn', text: `After inflation of ${P(globals.inf)} the real return is ${P(real)}, so buying power never doubles at this rate.` });
  }
  const half = halvingTime(globals.inf);
  if (isNum(half)) notes.push({ tone: 'info', text: `The mirror image: inflation of ${P(globals.inf)} halves what a rand buys in ${num(half)} years.` });

  const rows = [];
  for (const r of [0.02, 0.04, 0.06, 0.08, 0.1, 0.12, 0.15, 0.2, 0.3]) {
    const x = doublingTime(r);
    rows.push([P(r, 0), num(x.exact), num(x.ruleOf72), num(x.ruleOf72 - x.exact)]);
  }

  return {
    label: 'Your money doubles in',
    headline: num(d.exact),
    unit: `years, at ${Pexact(rate)} effective a year`,
    secondary: `The rule of 72 says ${num(d.ruleOf72)} years — ${num(months, 1)} months ${diff > 0 ? 'too long' : diff < 0 ? 'too short' : 'out'}`,
    sentence: `You want to know how long money takes to double at ${Pexact(rate)} a year, compounded (effective annual).`,
    notes,
    table: { caption: 'Show the exact doubling time beside the rule of 72', columns: ['Rate', 'Exact (years)', 'Rule of 72', 'Rule is out by'], rows },
    basis: basisOf(globals, ['inf'], [['rate', formatAnnualRate(eff(rate))], ['relation', 'ln 2 ÷ ln(1 + i)']]),
    method: 'Exact doubling time = ln 2 ÷ ln(1 + i) for an effective annual rate i. The rule of 72 (72 ÷ the rate in percent) is shown only as the size of its error: it is close near 8% and drifts either side.',
  };
}

/* ── The descriptors ───────────────────────────────────────────────────── */

export const CALCULATORS = [
  {
    id: 'nominal-effective',
    group: GROUP,
    title: 'Convert a nominal rate to an effective rate',
    question: 'My bank quotes a rate a year — what does it actually cost me, and what happens if I divide the wrong rate by 12?',
    synonyms: ['nominal', 'effective', 'annual effective rate', 'nacm', 'naca', 'compounded monthly', 'apr', 'interest rate conversion', 'i/12', 'prime rate'],
    uses: [],
    inputs: [
      { key: 'quote', label: 'Which rate', kind: 'enum', dflt: 'prime', options: QUOTES },
      { key: 'rate', label: 'Your rate (not used for prime)', kind: 'pct', dflt: 0.10, step: 0.25, min: -50, max: 100, suffix: '% a year' },
      { key: 'm', label: 'Compounding', kind: 'enum', dflt: '12', options: COMPOUNDING },
      { key: 'loan', label: 'Example bond', kind: 'money', dflt: 1500000, step: 50000, min: 0, suffix: 'R' },
      { key: 'years', label: 'Example term', kind: 'num', dflt: 20, step: 1, min: 0, max: 100, suffix: 'years' },
    ],
    compute(vals, globals, ctx) {
      return attempt('This rate cannot be converted', () => computeNominalEffective(vals, ctx));
    },
  },
  {
    id: 'real-return',
    group: GROUP,
    title: 'What is my return after inflation?',
    question: 'I earn this much a year and inflation is that much — what am I really earning?',
    synonyms: ['real return', 'fisher', 'inflation adjusted return', 'after inflation', "today's money", 'real interest rate'],
    uses: ['inf'],
    inputs: [
      { key: 'nominal', label: 'Nominal return', kind: 'pct', dflt: 0.10, step: 0.25, min: -50, max: 100, suffix: '% a year, effective' },
      { key: 'amount', label: 'Example amount', kind: 'money', dflt: 1000000, step: 50000, min: 0, suffix: 'R' },
      { key: 'years', label: 'Example term', kind: 'num', dflt: 20, step: 1, min: 0, max: 100, suffix: 'years' },
    ],
    compute(vals, globals, ctx) {
      return attempt('No real return can be worked out', () => computeRealReturn(vals, globals, ctx));
    },
  },
  {
    id: 'force-of-interest',
    group: GROUP,
    title: 'Convert between a continuously compounded rate and an effective rate',
    question: 'What continuously compounded rate grows money at the same speed as this effective rate — or the other way round?',
    synonyms: ['force of interest', 'delta', 'continuous compounding', 'continuously compounded', 'log return', 'ln(1+i)'],
    uses: [],
    inputs: [
      { key: 'dir', label: 'Convert', kind: 'enum', dflt: 'i2d', options: FORCE_DIRS },
      { key: 'rate', label: 'Rate', kind: 'pct', dflt: 0.09, step: 0.25, min: -50, max: 100, suffix: '% a year' },
    ],
    compute(vals) {
      return attempt('This rate cannot be converted', () => computeForce(vals));
    },
  },
  {
    id: 'pv-fv',
    group: GROUP,
    title: 'Grow a sum forward, or discount it back to today',
    question: 'What will a lump sum and a regular payment grow to — or what are they worth today?',
    synonyms: ['present value', 'future value', 'pv', 'fv', 'time value of money', 'annuity', 'annuity due', 'compound interest', 'savings growth'],
    uses: ['ret', 'fee', 'inf'],
    inputs: [
      { key: 'mode', label: 'Question', kind: 'enum', dflt: 'fv', options: PVFV_MODES },
      { key: 'lump', label: 'Lump sum (now, or at the end when discounting)', kind: 'money', dflt: 100000, step: 10000, suffix: 'R' },
      { key: 'pmt', label: 'Level payment each period', kind: 'money', dflt: 2000, step: 500, suffix: 'R' },
      { key: 'freq', label: 'Payments', kind: 'enum', dflt: '12', options: PAY_FREQ },
      { key: 'timing', label: 'Each payment is made', kind: 'enum', dflt: ADVANCE, options: TIMINGS },
      { key: 'years', label: 'Term', kind: 'num', dflt: 20, step: 1, min: 0, max: 100, suffix: 'years' },
    ],
    compute(vals, globals, ctx) {
      return attempt('This cannot be grown or discounted', () => computePvFv(vals, globals, ctx));
    },
  },
  {
    id: 'growing-annuity',
    group: GROUP,
    title: 'What is an escalating income worth today?',
    question: 'What lump sum today pays an income that rises every year — for a fixed term, or forever?',
    synonyms: ['growing annuity', 'escalating annuity', 'increasing annuity', 'growing perpetuity', 'gordon growth', 'inflation-linked income', 'pension value'],
    uses: ['ret2', 'fee', 'iesc', 'inf'],
    inputs: [
      { key: 'pmt1', label: 'First payment', kind: 'money', dflt: 20000, step: 1000, suffix: 'R' },
      { key: 'freq', label: 'Payments', kind: 'enum', dflt: '12', options: PAY_FREQ },
      { key: 'timing', label: 'Each payment is made', kind: 'enum', dflt: ARREAR, options: TIMINGS },
      { key: 'escmode', label: 'The income rises', kind: 'enum', dflt: 'annual', options: ESC_MODES },
      { key: 'years', label: 'Term', kind: 'num', dflt: 25, step: 1, min: 0, max: 100, suffix: 'years' },
    ],
    compute(vals, globals, ctx) {
      return attempt('This income cannot be valued', () => computeGrowingAnnuity(vals, globals, ctx));
    },
  },
  {
    id: 'npv-irr',
    group: GROUP,
    title: 'Work out the NPV and IRR of a series of cashflows',
    question: 'Money goes out and comes back over time — what is it worth today at my rate, and what rate does it earn?',
    synonyms: ['npv', 'irr', 'net present value', 'internal rate of return', 'discounted cash flow', 'dcf', 'cashflows', 'investment appraisal'],
    uses: [],
    inputs: [
      { key: 'flows', label: 'Cashflows, the first one now', kind: 'text', dflt: '-100000, 20000, 30000, 40000, 50000' },
      { key: 'rate', label: 'Discount rate', kind: 'pct', dflt: 0.10, step: 0.25, min: -50, max: 100, suffix: '% a year, effective' },
      { key: 'ppy', label: 'Time between cashflows', kind: 'enum', dflt: '1', options: FLOW_GAPS },
    ],
    compute(vals) {
      return attempt('These cashflows cannot be valued', () => computeNpvIrr(vals));
    },
  },
  {
    id: 'cagr',
    group: GROUP,
    title: 'Work out the compound annual growth rate',
    question: 'It went from this to that over so many years — what was the growth rate a year?',
    synonyms: ['cagr', 'compound annual growth rate', 'annualised return', 'average growth', 'annual growth rate', 'investment growth'],
    uses: ['inf'],
    inputs: [
      { key: 'start', label: 'Starting value', kind: 'money', dflt: 100000, step: 10000, min: 0, suffix: 'R' },
      { key: 'end', label: 'Ending value', kind: 'money', dflt: 250000, step: 10000, min: 0, suffix: 'R' },
      { key: 'years', label: 'Over', kind: 'num', dflt: 10, step: 1, min: 0, max: 200, suffix: 'years' },
    ],
    compute(vals, globals) {
      return attempt('No growth rate can be worked out', () => computeCagr(vals, globals));
    },
  },
  {
    id: 'doubling-time',
    group: GROUP,
    title: 'How long does money take to double?',
    question: 'At this rate a year, how many years until my money doubles — and how wrong is the rule of 72?',
    synonyms: ['doubling time', 'rule of 72', 'rule of 70', 'double my money', 'halving time', 'how long to double'],
    uses: ['inf'],
    inputs: [
      { key: 'rate', label: 'Rate', kind: 'pct', dflt: 0.09, step: 0.25, min: -50, max: 100, suffix: '% a year, effective' },
    ],
    compute(vals, globals) {
      return attempt('No doubling time can be worked out', () => computeDoubling(vals, globals));
    },
  },
];
