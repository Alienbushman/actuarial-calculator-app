// Life-contingent calculators (group g-life): life expectancy, annuity factors,
// a lump sum turned into a lifetime income, a couple's annuity, term cover, an
// endowment and its reserve, the commutation columns, and the rate an annuity
// quote implies.
//
// THE HONESTY CONSTRAINT IS BINDING HERE. There is no published South African
// mortality table in this app. Every number below is priced on
// life.illustrativeBasis(): a Makeham curve with a textbook calibration, fitted
// to nothing. So on every result:
//   - the word "illustrative" and the three Makeham parameters travel with the
//     number (a note, the basis line and the assumption ledger all carry them);
//   - nothing reads like an insurer's quote: premiums are NET premiums, incomes
//     are prices on a declared basis, and every result says "not a quote";
//   - A, B and c are inputs, so a user with their own calibration can price on
//     it. A user-entered curve is still labelled illustrative, because nothing
//     here can check a curve against data.
//
// UNITS OF THE MAKEHAM INPUTS. A is entered in units of 10^-4 and B in units of
// 10^-6. That is not cosmetic: the link serialiser writes plain numbers to six
// decimal places, so B = 0.0000027 entered raw would come back from a shared
// link as 0.000003 — an 11% heavier basis with nothing on screen saying so.
//
// RATES. Annuities are valued at the return-after-retirement global (ret2);
// assurances and endowments at the return-before-retirement global (ret),
// because those are the rates the rest of the app projects with and the only
// ones the sensitivity strip can move. Escalation is valued at
// j = (1+i)/(1+e) - 1 inside the lib, never i - e.

import * as life from '../../lib/life.js';
import { formatNumber } from '../../lib/format.js';
import { R, Rc, P, eff, yearsText, refuse, sensitivity, basisOf } from './common.js';

const ILL = life.ILLUSTRATIVE_MAKEHAM_PARAMS;
const A_SCALE = 1e4;
const B_SCALE = 1e6;
const DFLT_A = round6(ILL.A * A_SCALE);
const DFLT_B = round6(ILL.B * B_SCALE);
const DFLT_C = ILL.c;
const MIN_AGE = ILL.startAge;
const MAX_AGE = ILL.omega - 1;
/** How far ahead a later payment is restated in real and nominal terms. A display horizon, not an assumption. */
const LATER_YEARS = 20;

function round6(v) {
  return Math.round(v * 1e6) / 1e6;
}

/* ── Formatting ─────────────────────────────────────────────────────────── */

/** A plain decimal number, ZA style. Factors, years, ratios. */
function fx(v, decimals) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  try {
    return formatNumber(v, { decimals: decimals == null ? 4 : decimals });
  } catch {
    // Finite but too large to state to this many decimals: scientific form,
    // because a dash would read as no answer at all.
    return v.toExponential(4).replace('.', ',');
  }
}

/** About six significant figures, for the commutation columns that span many orders of magnitude. */
function sig(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  const mag = Math.floor(Math.log10(Math.abs(v)));
  if (mag < -4) return v.toExponential(4).replace('.', ',');
  return fx(v, Math.min(10, Math.max(0, 5 - mag)));
}

/** A Makeham parameter as typed, without float dust: 0.0000027, not 2.7000000000000004e-6. */
function param(v) {
  return String(Number(v.toPrecision(6)));
}

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/* ── The mortality basis, rebuilt from the three inputs on every compute ── */

function makehamInputs() {
  return [
    {
      key: 'mA', label: 'Makeham A — mortality that does not rise with age', kind: 'num',
      dflt: DFLT_A, step: 0.1, min: 0, max: 100, suffix: '× 10⁻⁴',
    },
    {
      key: 'mB', label: 'Makeham B — the level of the ageing term', kind: 'num',
      dflt: DFLT_B, step: 0.1, min: 0.001, max: 1000, suffix: '× 10⁻⁶',
    },
    {
      key: 'mC', label: 'Makeham c — how fast mortality rises per year of age', kind: 'num',
      dflt: DFLT_C, step: 0.001, min: 1, max: 1.3,
    },
  ];
}

/**
 * The illustrative basis for these inputs, or a refusal.
 *
 * A basis is built fresh on every compute and never cached across computes:
 * the lib caches factors per (basis object, rate), and the implied-rate solver
 * visits hundreds of rates. A long-lived basis would grow that cache on every
 * keystroke; a per-compute one is garbage the moment the answer is drawn.
 */
function mortalityFrom(vals) {
  const a = vals.mA;
  const b = vals.mB;
  const c = vals.mC;
  if (!isNum(a) || !isNum(b) || !isNum(c)) {
    return refuse('The mortality curve needs three numbers',
      'Makeham A, B and c must each be a number. They define the illustrative mortality curve every figure here is priced on.');
  }
  if (a < 0) {
    return refuse('Makeham A cannot be negative',
      'A is a force of mortality applied at every age. A negative A would make survival probabilities exceed 1, which describes no population.');
  }
  if (b <= 0) {
    return refuse('Makeham B must be above zero',
      'B scales the part of mortality that rises with age. At zero nobody ages: everyone would live to the closing age of the table, and every factor here would describe no human population.');
  }
  if (c <= 0) {
    return refuse('Makeham c must be positive',
      'c is the factor by which the ageing part of mortality grows each year of age. It must be above zero, and for a human population it sits a little above 1.');
  }
  const A = a / A_SCALE;
  const B = b / B_SCALE;
  const basis = life.illustrativeBasis({ A, B, c });
  const own = a !== DFLT_A || b !== DFLT_B || c !== DFLT_C;
  // The lib warns for c < 1 and for c outside 1.08-1.13, but c = 1 exactly
  // falls between its two checks. c = 1 is this input's own minimum, and it is
  // the same ageless curve that B = 0 is refused for above, so it must say so.
  const warnings = [...(basis.warnings || [])];
  if (c === 1) {
    warnings.push(
      'c = 1 means mortality does not rise with age at all: a life of 100 is as likely to survive the year as a life of 30, ' +
      'which describes no human population. These factors are a stress test, not a basis.');
  }
  return {
    basis,
    A,
    B,
    c,
    own,
    warnings,
    text: `ILLUSTRATIVE Makeham A=${param(A)}, B=${param(B)}, c=${param(c)}`,
  };
}

function honestyNote(mb) {
  return {
    tone: 'warn',
    text:
      `Illustrative, not a quote. Every figure here is priced on an ILLUSTRATIVE Makeham mortality curve ` +
      `(A = ${param(mb.A)}, B = ${param(mb.B)}, c = ${param(mb.c)})` +
      (mb.own ? ', using the parameters you entered' : ', a textbook teaching calibration') +
      '. It is not a South African mortality table, not an annuitant table and not any insurer\'s basis, ' +
      'and no insurer has been asked. Change A, B and c to price on your own calibration; the result stays ' +
      'labelled illustrative because nothing here can check a curve against data.',
  };
}

function basisWarnings(mb) {
  return mb.warnings.map((w) => ({ tone: 'warn', text: `Mortality curve: ${w}` }));
}

function mortalityLedger(mb) {
  return { label: 'Mortality basis', value: mb.text, tier: 'assumption' };
}

function mortalityBasisRows(mb) {
  return [
    ['mortality', mb.text],
    ['table', `ages ${mb.basis.startAge}–${mb.basis.omega}, closed at ${mb.basis.omega}`],
  ];
}

/* ── Input checks that refuse in words rather than throw ────────────────── */

function checkWhole(v, what, lo, hi, why) {
  if (!isNum(v)) {
    return refuse(`${what} needs a number`, `Enter ${what.toLowerCase()} as a whole number.`);
  }
  if (!Number.isInteger(v)) {
    return refuse(`${what} must be a whole number`,
      `This basis works in whole years, so ${what.toLowerCase()} must be a whole number — you entered ${v}.`);
  }
  if (v < lo || v > hi) {
    return refuse(`${what} is outside what this can price`,
      `${what} must be between ${lo} and ${hi}; you entered ${v}.` + (why ? ` ${why}` : ''));
  }
  return null;
}

function checkAge(v, what, mb) {
  const top = mb ? mb.basis.omega - 1 : MAX_AGE;
  return checkWhole(v, what, MIN_AGE, top,
    `The illustrative curve starts at ${MIN_AGE} (a Makeham law fits badly below about 20) and the table closes at ${mb ? mb.basis.omega : ILL.omega}.`);
}

function checkMoney(v, what) {
  if (!isNum(v)) return refuse(`${what} needs a number`, `Enter ${what.toLowerCase()} in rand.`);
  if (v <= 0) return refuse(`${what} must be above zero`, `${what} must be a positive rand amount; you entered ${R(v)}.`);
  return null;
}

/* ── Escalation, and the real-versus-nominal restatement ────────────────── */

const ESC_OPTIONS = [
  ['cpi', 'Rises with CPI — holds its value'],
  ['iesc', 'Rises at your income-escalation assumption'],
  ['level', 'Level — the same rand amount for life'],
];

function escalationOf(kind, g) {
  if (kind === 'cpi') return { kind, e: g.inf, text: `rising with CPI at ${P(g.inf)} a year`, short: 'rising with CPI' };
  if (kind === 'iesc') return { kind, e: g.iesc, text: `rising at ${P(g.iesc)} a year`, short: `rising ${P(g.iesc)} a year` };
  if (kind === 'level') return { kind, e: 0, text: 'level, never rising', short: 'level' };
  return null;
}

function escalationRefusal(kind) {
  return refuse('Choose how the income moves',
    `The escalation must be one of: rises with CPI, rises at your income-escalation assumption, or level. "${kind}" is not one of them.`);
}

function escalationAxes(esc) {
  const axes = [{ key: 'ret2', label: 'Return after retirement', step: 0.01 }];
  if (esc.kind === 'cpi') axes.push({ key: 'inf', label: 'CPI', step: 0.01 });
  if (esc.kind === 'iesc') axes.push({ key: 'iesc', label: 'Income escalation', step: 0.01 });
  return axes;
}

function escalationKeys(esc) {
  return esc.kind === 'cpi' ? ['ret2', 'inf'] : esc.kind === 'iesc' ? ['ret2', 'iesc', 'inf'] : ['ret2', 'inf'];
}

/**
 * The first payment of an annuity bought now is paid now, so in today's money
 * and in nominal rands it is the same figure. What differs is every later
 * payment, so that is what the real/nominal line restates.
 *
 * `omega` is the closing age of the curve ACTUALLY in use, not the shipped one:
 * a user's A, B and c can close the table decades before 120 (c = 1.25 closes
 * it at 75), and a payment restated at an age nobody reaches on that curve
 * describes nothing. `whereAt(years)` names the ages for a caller with two lives.
 */
function laterPaymentLine(first, esc, inf, x, view, omega, whereAt) {
  const years = Math.min(LATER_YEARS, omega - 1 - x);
  if (years < 1) return 'Paid monthly for life.';
  const nominal = first * Math.pow(1 + esc.e, years);
  const real = nominal / Math.pow(1 + inf, years);
  const where = whereAt ? whereAt(years) : `age ${x + years}, if alive`;
  const at = `After ${yearsText(years)} (${where}) each payment is`;
  return view === 'nom'
    ? `${at} ${R(nominal)} nominal — ${R(real)} in today's money at ${P(inf)} CPI.`
    : `${at} ${R(real)} in today's money — ${R(nominal)} nominal.`;
}

function paymentChart(first, esc, inf, x, who, omega) {
  const span = Math.min(30, omega - 1 - x);
  if (span < 2) return [];
  const ages = [];
  const nominal = [];
  const real = [];
  for (let t = 0; t <= span; t++) {
    ages.push(x + t);
    const n = first * Math.pow(1 + esc.e, t);
    nominal.push(n);
    real.push(n / Math.pow(1 + inf, t));
  }
  return [{
    type: 'line',
    caption: `Each monthly payment ${who}, by age`,
    desc:
      `The monthly payment starts at ${R(first)} at age ${x} and is ${esc.text}. Measured in today's money at ` +
      `${P(inf)} CPI it is ${R(real[real.length - 1])} by age ${x + span}; in nominal rands it is ${R(nominal[nominal.length - 1])}.`,
    x: { values: ages, label: 'Age', format: 'age' },
    series: [
      { key: 'real', label: "In today's money", values: real, className: 'serie--real' },
      { key: 'nom', label: 'Nominal', values: nominal, className: 'serie--nominal' },
    ],
    yFormat: 'R',
  }];
}

function viewOf(ctx) {
  return ctx && ctx.view === 'nom' ? 'nom' : 'real';
}

/**
 * A level premium is a fixed NOMINAL amount. Its first instalment is paid now,
 * so that one is also today's money, and the unit has to say which of the two
 * the headline is — in both views, as the annuity units already do.
 */
function premiumUnit(view, term) {
  return view === 'nom'
    ? `/ month, nominal — the same amount every month for ${term}. NET premium on an illustrative basis, not a quote`
    : `/ month, in today's money for the first premium (paid now); the same nominal amount every month for ${term}. ` +
      'NET premium on an illustrative basis, not a quote';
}

const TIMINGS = {
  due: { lib: life.DUE, text: 'in advance (first payment now)', short: 'in advance' },
  immediate: { lib: life.IMMEDIATE, text: 'in arrear (first payment one period from now)', short: 'in arrear' },
};

const FREQUENCIES = {
  12: { word: 'monthly', period: 'month' },
  4: { word: 'quarterly', period: 'quarter' },
  2: { word: 'half-yearly', period: 'half-year' },
  1: { word: 'yearly', period: 'year' },
};

const VARIANTS = {
  whole_life: 'for life',
  temporary: 'for life, but for at most n years',
  deferred: 'for life, starting after u years',
  guaranteed: 'for g years whether alive or not, then for life',
};

/* ── The calculators ────────────────────────────────────────────────────── */

export const CALCULATORS = [
  // ── life-expectancy ──────────────────────────────────────────────────────
  {
    id: 'life-expectancy',
    group: 'g-life',
    title: 'How many more years should you plan for?',
    question: 'At my age, how long can I expect to live — on average, at the median, and in the long tail?',
    synonyms: [
      'life expectancy', 'how long will I live', 'longevity', 'expected lifetime', 'years left',
      'curtate expectation of life', 'complete expectation of life', 'chance of reaching 90', 'survival probability',
    ],
    uses: [],
    inputs: [
      { key: 'x', label: 'Age now', kind: 'num', dflt: 65, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      ...makehamInputs(),
    ],
    compute(vals, globals) {
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const bad = checkAge(vals.x, 'Age now', mb);
      if (bad) return bad;
      const x = vals.x;
      const basis = mb.basis;

      const le = life.lifeExpectancy(basis, x);
      const median = isNum(le.median) ? x + le.median : null;
      const tail = le.tailAges || {};

      const rows = [];
      const ages = [];
      const alive = [];
      for (let age = x; age <= basis.omega; age++) {
        ages.push(age);
        alive.push(life.survivalProbability(basis, x, age - x).value);
      }
      for (let age = x; age < basis.omega; age += 5) {
        rows.push([
          String(age),
          P(life.survivalProbability(basis, x, age - x).value, 1),
          `${fx(life.lifeExpectancy(basis, age).complete, 1)} years`,
        ]);
      }

      const tailBits = [];
      if (isNum(tail.p25)) tailBits.push(`one in four past ${fx(tail.p25, 1)}`);
      if (isNum(tail.p10)) tailBits.push(`one in ten past ${fx(tail.p10, 1)}`);
      if (isNum(tail.p5)) tailBits.push(`one in twenty past ${fx(tail.p5, 1)}`);

      return {
        label: `At ${x}, on average`,
        headline: fx(le.complete, 1),
        unit: 'more years — complete expectation of life on an illustrative Makeham basis',
        secondary:
          `Curtate (whole years only): ${fx(le.curtate, 2)} years` +
          (median !== null ? ` · median: to age ${fx(median, 1)}` : ''),
        sentence:
          `You are ${x}. On an illustrative Makeham mortality curve — not a South African table — a life aged ${x} ` +
          `lives on average another ${fx(le.complete, 1)} years, to about ${fx(x + le.complete, 1)}` +
          (median !== null ? `. Half live past ${fx(median, 1)}` : '') +
          (tailBits.length ? `, ${tailBits.join(', ')}.` : '.'),
        notes: [
          honestyNote(mb),
          {
            tone: 'info',
            text:
              'The average is not a deadline. Roughly half of people outlive it, and an income that stops at the ' +
              'average age fails half the people who rely on it, which is why the one-in-ten age is shown beside the mean.',
          },
          { tone: 'info', text: le.note },
          ...basisWarnings(mb),
        ],
        charts: [{
          type: 'line',
          caption: `Chance a ${x}-year-old is still alive, by age`,
          desc:
            `Starting from certainty at ${x}, the chance of still being alive falls to one half at about ` +
            `${median !== null ? fx(median, 0) : 'the median age'} and reaches zero at the table's closing age of ${basis.omega}, on the illustrative curve.`,
          x: { values: ages, label: 'Age', format: 'age' },
          series: [{ key: 'alive', label: 'Still alive', values: alive, className: 'serie--real' }],
          marks: median !== null ? [{ x: median, label: 'median' }] : [],
          yFormat: 'pct',
        }],
        table: {
          caption: 'Show survival by age (every five years)',
          columns: ['Age', `Chance a ${x}-year-old is still alive`, 'Complete expectation at that age'],
          rows,
        },
        basis: basisOf(globals, [], [
          ...mortalityBasisRows(mb),
          ['fractional ages', 'uniform distribution of deaths (UDD)'],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          'Curtate e_x by the backward recursion e_x = p_x(1 + e_{x+1}) from the closing age; complete expectation ' +
          'T_x / l_x with L_x = l_x − ½d_x (uniform deaths within each year), which on a closed table is the curtate ' +
          'figure plus half a year. No interest rate enters.',
      };
    },
  },

  // ── annuity-factor ───────────────────────────────────────────────────────
  {
    id: 'annuity-factor',
    group: 'g-life',
    title: 'Work out a life annuity factor, any variant',
    question: 'What is R1 a year for life worth at my age — paid in advance or arrear, temporary, deferred, guaranteed, or monthly?',
    synonyms: [
      'annuity factor', 'annuity due', 'annuity immediate', 'a due x', 'life annuity value',
      'temporary annuity', 'deferred annuity', 'guaranteed annuity', 'Woolhouse', 'monthly annuity factor',
    ],
    uses: ['ret2', 'inf', 'iesc'],
    inputs: [
      { key: 'x', label: 'Age', kind: 'num', dflt: 65, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      {
        key: 'variant', label: 'Annuity', kind: 'enum', dflt: 'whole_life', options: [
          ['whole_life', 'Whole life'],
          ['temporary', 'Temporary — for at most n years'],
          ['deferred', 'Deferred — starts after u years'],
          ['guaranteed', 'Guaranteed for g years, then for life'],
        ],
      },
      { key: 'n', label: 'Term n (temporary)', kind: 'num', dflt: 10, step: 1, min: 1, max: 100, suffix: 'years' },
      { key: 'u', label: 'Deferment u (deferred)', kind: 'num', dflt: 5, step: 1, min: 0, max: 100, suffix: 'years' },
      { key: 'g', label: 'Guarantee g (guaranteed)', kind: 'num', dflt: 10, step: 1, min: 0, max: 100, suffix: 'years' },
      {
        key: 'timing', label: 'Payments', kind: 'enum', dflt: 'due', options: [
          ['due', 'In advance — first payment now'],
          ['immediate', 'In arrear — first payment one period from now'],
        ],
      },
      {
        key: 'm', label: 'Payments a year', kind: 'enum', dflt: '12', options: [
          ['12', 'Monthly'], ['4', 'Quarterly'], ['2', 'Half-yearly'], ['1', 'Yearly'],
        ],
      },
      { key: 'rise', label: 'The income', kind: 'enum', dflt: 'cpi', options: ESC_OPTIONS },
      ...makehamInputs(),
    ],
    compute(vals, globals) {
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const bad = checkAge(vals.x, 'Age', mb);
      if (bad) return bad;
      const x = vals.x;
      const variant = vals.variant;
      if (!Object.prototype.hasOwnProperty.call(VARIANTS, variant)) {
        return refuse('Choose an annuity', `The annuity must be whole life, temporary, deferred or guaranteed; "${variant}" is not one of them.`);
      }
      const timing = TIMINGS[vals.timing];
      if (!timing) return refuse('Choose when payments are made', 'Payments must be in advance or in arrear. The difference is one whole payment, so there is no safe default.');
      const m = Number(vals.m);
      const freq = FREQUENCIES[m];
      if (!freq) return refuse('Choose how often it pays', 'Payments a year must be 12, 4, 2 or 1.');
      const esc = escalationOf(vals.rise, globals);
      if (!esc) return escalationRefusal(vals.rise);

      let n;
      let u;
      let g;
      if (variant === 'temporary') {
        const b = checkWhole(vals.n, 'The term n', 1, 100);
        if (b) return b;
        n = vals.n;
      }
      if (variant === 'deferred') {
        const b = checkWhole(vals.u, 'The deferment u', 0, 100);
        if (b) return b;
        u = vals.u;
      }
      if (variant === 'guaranteed') {
        const b = checkWhole(vals.g, 'The guarantee g', 0, 100);
        if (b) return b;
        g = vals.g;
      }

      const basis = mb.basis;
      const factorAt = (gl, method) => life.annuityPayableMthly(basis, x, {
        i: eff(gl.ret2),
        m,
        method,
        escalation: escalationOf(vals.rise, gl).e,
        variant,
        n,
        deferment: u,
        guarantee: g,
        timing: timing.lib,
      });

      const annual = life.lifeAnnuity(basis, x, {
        variant, i: eff(globals.ret2), escalation: esc.e, timing: timing.lib, n, deferment: u, guarantee: g,
      });
      const three = factorAt(globals, life.WOOLHOUSE_THREE_TERM);
      const two = factorAt(globals, life.TWO_TERM);
      const value = three.value;
      const j = three.j;
      if (value < 0) {
        // Every payment is non-negative, so the true factor cannot be. A negative
        // one is Woolhouse's correction swamping a small annual factor where the
        // force of mortality is extreme — an approximation outside its range.
        // Shown, it would read as a negative price for an income.
        return refuse('No factor can be stated for these payments here',
          `At age ${x} on this curve mortality is so heavy that Woolhouse's m-thly correction exceeds the annual factor itself, ` +
          `giving ${fx(value)} — and a stream of payments cannot be worth less than nothing. Yearly payments need no ` +
          'correction; otherwise try a younger age or a lighter curve.');
      }

      const variantText =
        variant === 'temporary' ? `for life, but for at most ${yearsText(n)}`
          : variant === 'deferred' ? `for life, starting after ${yearsText(u)}`
            : variant === 'guaranteed' ? `for ${yearsText(g)} whether alive or not, then for life`
              : 'for life';

      const rows = [
        [`Annual factor (one payment a year, ${timing.short})`, fx(annual.value)],
      ];
      if (variant === 'whole_life' && m > 1) {
        const annualDue = timing.lib === life.DUE ? annual.value : annual.annuityDue;
        const mu = life.forceOfMortality(basis, x);
        const w = life.woolhouseAdjustment({
          annualDueFactor: annualDue, m, i: eff(j), mu: mu.available ? mu.value : null,
        });
        rows.push(['Annual factor in advance, ä_x', fx(annualDue)]);
        rows.push([`Woolhouse first term −(m−1)/(2m), m = ${m}`, fx(w.firstTerm, 6)]);
        rows.push([`Woolhouse second term −(m²−1)/(12m²)·(δ+μ_x), δ = ${fx(w.delta, 6)}, μ_${x} = ${fx(mu.value, 6)}`, fx(w.secondTerm, 6)]);
        rows.push([`ä^(${m})_x in advance, both terms`, fx(w.due)]);
      }
      if (variant === 'guaranteed' && isNum(three.certainPart)) {
        rows.push([`Certain part — ${yearsText(g)}, closed form (no mortality)`, fx(three.certainPart)]);
        rows.push([`Life part — deferred ${yearsText(g)}`, fx(three.deferredLifePart)]);
      }
      if (variant === 'deferred') {
        rows.push([`Chance of reaching ${x + u} to collect the first payment`, P(annual.survivalToStart, 1)]);
      }
      rows.push([`${freq.word} factor, first term only (two-term Woolhouse)`, fx(two.value)]);
      rows.push([`${freq.word} factor, both terms (three-term Woolhouse) — the headline`, fx(value)]);

      const notes = [honestyNote(mb)];
      if (m > 1) {
        notes.push({
          tone: 'info',
          text:
            `Dropping Woolhouse's second term would give ${fx(two.value)} instead of ${fx(value)}: small, and always in the ` +
            'direction that flatters the income, which is why both terms are used here.',
        });
      }
      if (variant === 'deferred') notes.push({ tone: 'info', text: annual.survivalNote });
      if (esc.e !== 0 && three.escalationStepNote) notes.push({ tone: 'info', text: three.escalationStepNote });
      if (esc.e !== 0 && three.escalationTimingNote && timing.lib === life.IMMEDIATE) {
        notes.push({ tone: 'info', text: three.escalationTimingNote });
      }
      for (const t of three.methodNotes || []) notes.push({ tone: 'warn', text: `Woolhouse fell back to one term — ${t}` });
      notes.push(...basisWarnings(mb));

      const perYear = 12000;
      let price;
      try {
        price = R(perYear * value);
      } catch {
        // Only reachable at a steeply negative net rate, where the factor is
        // finite arithmetic but no rand amount can be stated for it.
        return refuse('This factor is too large to state',
          `At a net valuation rate of j = ${P(j)} a year, payments far in the future are worth more than payments now, ` +
          `so the factor (${fx(value)}) is dominated by the oldest ages — exactly where an illustrative curve knows least. ` +
          'Check the return and escalation assumptions.');
      }
      return {
        // ä is the annuity-DUE symbol; paid in arrear the factor is a.
        label: `${timing.lib === life.DUE ? 'ä' : 'a'} at ${x}, ${variantText}`,
        headline: fx(value),
        unit:
          `× the annual income — ${freq.word}, ${timing.short}, ${esc.short}; illustrative Makeham basis at j = ${P(j)}`,
        secondary:
          `An income of ${R(perYear)} a year paid ${freq.word} (${R(perYear / m)} a ${freq.period}) on these terms costs ` +
          `${price} on this illustrative basis — a price on a declared basis, not a quote.`,
        sentence:
          `You are ${x} and want to value an income of R1 a year, paid ${freq.word} ${timing.text}, ${variantText}, ` +
          `${esc.text}. Discounted at your ${P(globals.ret2)} return-after-retirement assumption on an illustrative ` +
          `Makeham mortality curve, it is worth ${fx(value)} — so each R1 a year of income costs about R${fx(value, 2)}.`,
        notes,
        table: { caption: 'Show how the factor is built', columns: ['Step', 'Value'], rows },
        sensitivity: sensitivity(globals, (gl) => factorAt(gl, life.WOOLHOUSE_THREE_TERM).value, escalationAxes(esc), (v) => fx(v)),
        basis: basisOf(globals, escalationKeys(esc), [
          ...mortalityBasisRows(mb),
          ['net rate j', P(j)],
          ['payments', `${freq.word}, ${timing.short}`],
          ['m-thly method', 'Woolhouse, both terms'],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          'Annual factors by backward recursion from the closing age. Payable m-thly by Woolhouse with both correction ' +
          'terms, −(m−1)/(2m) and −(m²−1)/(12m²)·(δ+μ_x), with the endpoint correction for a temporary annuity and the ' +
          'closed form (1−v^g)/d^(m) for a guarantee\'s certain part. Escalation is valued at j = (1+i)/(1+e) − 1 and ' +
          'applied to every instalment. In arrear, the offset is one instalment off the front net of one onto the back.',
      };
    },
  },

  // ── lifetime-income ──────────────────────────────────────────────────────
  {
    id: 'lifetime-income',
    group: 'g-life',
    title: 'What monthly income for life does your lump sum buy?',
    question: 'If I hand R X to an insurer at retirement for a guaranteed life annuity, roughly what monthly income is that worth on a stated basis?',
    synonyms: [
      'life annuity', 'guaranteed annuity', 'buy an annuity', 'annuity income', 'pension income',
      'lump sum to income', 'annuity rates', 'compulsory annuity', 'fund to income',
    ],
    uses: ['ret2', 'inf', 'iesc'],
    inputs: [
      { key: 'fund', label: 'Lump sum used to buy the annuity', kind: 'money', dflt: 3000000, step: 100000, min: 0 },
      { key: 'x', label: 'Age when you buy', kind: 'num', dflt: 65, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      { key: 'rise', label: 'The income', kind: 'enum', dflt: 'cpi', options: ESC_OPTIONS },
      { key: 'g', label: 'Guarantee period', kind: 'num', dflt: 10, step: 1, min: 0, max: 40, suffix: 'years' },
      { key: 'load', label: 'Expense loading (0 = none assumed)', kind: 'pct', dflt: 0, step: 0.5, min: 0, max: 0.5 },
      ...makehamInputs(),
    ],
    compute(vals, globals, ctx) {
      const view = viewOf(ctx);
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const badFund = checkMoney(vals.fund, 'The lump sum');
      if (badFund) return badFund;
      const bad = checkAge(vals.x, 'Age when you buy', mb);
      if (bad) return bad;
      const badG = checkWhole(vals.g, 'The guarantee period', 0, 40);
      if (badG) return badG;
      if (!isNum(vals.load) || vals.load < 0 || vals.load >= 1) {
        return refuse('The expense loading must be from 0% to below 100%',
          'An expense loading is the share of the lump sum assumed to go on costs before the income is bought. At 100% nothing is left to buy an income.');
      }
      const esc = escalationOf(vals.rise, globals);
      if (!esc) return escalationRefusal(vals.rise);

      const x = vals.x;
      const fund = vals.fund;
      const g = vals.g;
      const basis = mb.basis;
      const incomeAt = (gl, opts) => life.fundToIncome({
        fund,
        x,
        basis,
        i: eff(gl.ret2),
        escalation: escalationOf(vals.rise, gl).e,
        guarantee: opts && opts.guarantee != null ? opts.guarantee : g,
        m: 12,
        expenseLoading: vals.load,
        sensitivity: Boolean(opts && opts.strip),
      });

      const out = incomeAt(globals, { strip: true });
      const monthly = out.value;
      const lib = out.sensitivity || {};

      const guaranteeRows = [];
      for (const gg of [0, 5, 10, 15, 20]) {
        if (gg === g) continue;
        try {
          const alt = incomeAt(globals, { guarantee: gg });
          guaranteeRows.push([`${gg} years`, R(alt.value), fx(alt.annuityFactor)]);
        } catch {
          guaranteeRows.push([`${gg} years`, '—', '—']);
        }
      }
      guaranteeRows.push([`${g} years (yours)`, R(monthly), fx(out.annuityFactor)]);
      guaranteeRows.sort((a, b) => parseInt(a[0], 10) - parseInt(b[0], 10));

      const spread = [];
      if (isNum(lib.mortalityLighter)) spread.push(`mortality 20% lighter ${R(lib.mortalityLighter)}`);
      if (isNum(lib.mortalityHeavier)) spread.push(`25% heavier ${R(lib.mortalityHeavier)}`);
      if (g > 0 && isNum(lib.withoutGuarantee)) spread.push(`no guarantee ${R(lib.withoutGuarantee)}`);

      const notes = [
        honestyNote(mb),
        { tone: 'info', text: out.quoteNote },
        { tone: 'info', text: out.productNote },
      ];
      if (spread.length) {
        notes.push({
          tone: 'info',
          text: `The same lump sum on nearby assumptions, a month: ${spread.join(' · ')}. ${lib.note || ''}`.trim(),
        });
      }
      if (vals.load === 0) {
        notes.push({
          tone: 'info',
          text:
            'No expense loading is assumed, because this app knows no insurer\'s costs or margin. A real annuity pays ' +
            'less than this for exactly that reason; enter a loading to see how much less.',
        });
      }
      if (out.escalationStepNote) notes.push({ tone: 'info', text: out.escalationStepNote });
      notes.push(...basisWarnings(mb));

      return {
        label: `At ${x}, ${R(fund)} buys`,
        headline: R(monthly),
        unit:
          view === 'nom'
            ? '/ month, first payment (paid now, so nominal and today\'s money agree) — illustrative, not a quote'
            : '/ month, first payment, in today\'s money (it is paid now) — illustrative, not a quote',
        secondary: laterPaymentLine(monthly, esc, globals.inf, x, view, basis.omega),
        sentence:
          `You use ${R(fund)} at age ${x} to buy a guaranteed life annuity that pays monthly in advance, ${esc.text}, ` +
          `with ${g > 0 ? `a ${g}-year guarantee` : 'no guarantee period'}` +
          (vals.load > 0 ? ` and ${P(vals.load, 1)} of the lump sum taken in expenses` : '') +
          `. Priced at your ${P(globals.ret2)} return-after-retirement assumption on an illustrative Makeham mortality ` +
          `curve, it is worth about ${R(monthly)} a month for life — a price on a stated basis, not an insurer's quote.`,
        notes,
        charts: paymentChart(monthly, esc, globals.inf, x, 'bought with the lump sum', basis.omega),
        table: {
          caption: 'Show what a different guarantee period does to the income',
          columns: ['Guarantee', 'Monthly income, first payment', 'Annuity factor ä^(12)'],
          rows: guaranteeRows,
        },
        sensitivity: sensitivity(globals, (gl) => incomeAt(gl).value, escalationAxes(esc)),
        basis: basisOf(globals, escalationKeys(esc), [
          ...mortalityBasisRows(mb),
          ['net rate j', P(out.j)],
          ['payments', 'monthly in advance'],
          ['guarantee', yearsText(g)],
          ['expense loading', P(vals.load, 1)],
          ['annuity factor', fx(out.annuityFactor)],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          'Income = lump sum × (1 − loading) ÷ ä^(12), paid in 12 instalments a year in advance. The factor is the ' +
          'guarantee\'s certain part in closed form at j plus the deferred life part by Woolhouse with both terms. ' +
          'Escalation valued at j = (1+i)/(1+e) − 1 and applied to every instalment. No tax, no expenses unless entered.',
      };
    },
  },

  // ── joint-life ───────────────────────────────────────────────────────────
  {
    id: 'joint-life',
    group: 'g-life',
    title: 'What income for life does a couple\'s lump sum buy?',
    question: 'If we buy one annuity for both of us, what does it pay while we are both alive, and what does the survivor get?',
    synonyms: [
      'joint life annuity', 'last survivor annuity', 'joint and survivor', 'spouse pension', 'couple annuity',
      'reversionary annuity', 'survivor benefit', 'widow pension', 'joint annuity',
    ],
    uses: ['ret2', 'inf', 'iesc'],
    inputs: [
      { key: 'fund', label: 'Lump sum used to buy the annuity', kind: 'money', dflt: 4000000, step: 100000, min: 0 },
      { key: 'x', label: 'Your age', kind: 'num', dflt: 65, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      { key: 'y', label: 'Your partner\'s age', kind: 'num', dflt: 62, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      { key: 'sf', label: 'Income to the survivor, as a share of the joint income', kind: 'pct', dflt: 0.5, step: 5, min: 0, max: 1 },
      { key: 'rise', label: 'The income', kind: 'enum', dflt: 'cpi', options: ESC_OPTIONS },
      {
        key: 'ry', label: 'Partner\'s age rating (negative = lighter mortality)', kind: 'num',
        dflt: 0, step: 1, min: -20, max: 20, suffix: 'years',
      },
      {
        key: 'dep', label: 'How the two lives relate', kind: 'enum', dflt: 'independent', options: [
          ['independent', 'Independent — understates joint life'],
          ['common_shock', 'Common shock — couples tend to die closer together'],
        ],
      },
      { key: 'lam', label: 'Common-shock force (common shock only)', kind: 'num', dflt: 5, step: 1, min: 0, max: 100, suffix: 'per 1 000 a year' },
      ...makehamInputs(),
    ],
    compute(vals, globals, ctx) {
      const view = viewOf(ctx);
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const badFund = checkMoney(vals.fund, 'The lump sum');
      if (badFund) return badFund;
      const badX = checkAge(vals.x, 'Your age', mb);
      if (badX) return badX;
      const badY = checkAge(vals.y, 'Your partner\'s age', mb);
      if (badY) return badY;
      const badR = checkWhole(vals.ry, 'The partner\'s age rating', -20, 20);
      if (badR) return badR;
      if (!isNum(vals.sf) || vals.sf < 0 || vals.sf > 1) {
        return refuse('The survivor\'s share must be from 0% to 100%',
          'It is the part of the joint income that carries on after the first death: 0% is a joint-life annuity that stops, 100% is a last-survivor annuity that never reduces.');
      }
      if (vals.dep !== 'independent' && vals.dep !== 'common_shock') {
        return refuse('Choose how the two lives relate', 'The lives must be treated as independent or as sharing a common shock.');
      }
      if (vals.dep === 'common_shock' && (!isNum(vals.lam) || vals.lam < 0 || vals.lam > 100)) {
        return refuse('The common-shock force must be from 0 to 100 per 1 000',
          'It is an extra force of mortality applied to both lives together, entered per 1 000 a year.');
      }
      const esc = escalationOf(vals.rise, globals);
      if (!esc) return escalationRefusal(vals.rise);

      const fund = vals.fund;
      const x = vals.x;
      const y = vals.y;
      const sf = vals.sf;
      const basis = mb.basis;
      const basisY = vals.ry === 0 ? basis : life.adjustBasis(basis, { ageRating: vals.ry });
      const lambda = vals.dep === 'common_shock' ? vals.lam / 1000 : 0;

      const jointAt = (gl) => life.jointLifeAnnuity(basis, x, basisY, y, {
        i: eff(gl.ret2),
        escalation: escalationOf(vals.rise, gl).e,
        dependence: vals.dep,
        lambda,
        survivorFraction: sf,
        timing: life.DUE,
        m: 12,
      });
      const jl = jointAt(globals);
      const f = jl.mthly;
      if (!(f && f.jointAndSurvivor > 0)) {
        return refuse('This combination has no annuity factor to divide by',
          'At these ages and this curve the monthly joint annuity factor is not positive, so no income can be struck from it.');
      }
      const monthly = fund / f.jointAndSurvivor / 12;
      const survivor = monthly * sf;

      const incomeFor = (factor) => (factor > 0 ? R(fund / factor / 12) : '—');
      const rows = [
        ['Joint life — stops at the first death', fx(f.jointLife), incomeFor(f.jointLife), 'nothing'],
        [`Joint and survivor — ${P(sf, 0)} continues (yours)`, fx(f.jointAndSurvivor), R(monthly), R(survivor)],
        ['Last survivor — 100% continues', fx(f.lastSurvivor), incomeFor(f.lastSurvivor), incomeFor(f.lastSurvivor)],
      ];
      if (vals.dep === 'independent') {
        const i = eff(globals.ret2);
        const sx = life.annuityPayableMthly(basis, x, { i, m: 12, escalation: esc.e, timing: life.DUE }).value;
        const sy = life.annuityPayableMthly(basisY, y, { i, m: 12, escalation: esc.e, timing: life.DUE }).value;
        rows.push([`Single life — you only (${x})`, fx(sx), incomeFor(sx), 'nothing']);
        rows.push([`Single life — your partner only (${y})`, fx(sy), incomeFor(sy), 'nothing']);
      }

      const reach = [];
      for (const age of [85, 90, 95]) {
        if (isNum(jl.atLeastOneAlive[age])) reach.push(`${age}: ${P(jl.atLeastOneAlive[age], 0)}`);
      }

      const notes = [
        honestyNote(mb),
        { tone: 'info', text: jl.dependenceNote },
        {
          tone: 'info',
          text:
            `${jl.basisNote} Here both lives use the same illustrative curve` +
            (vals.ry !== 0 ? `, with your partner's mortality rated ${vals.ry > 0 ? '+' : ''}${vals.ry} years.` : '.'),
        },
      ];
      if (reach.length) notes.push({ tone: 'info', text: `Chance that at least one of you reaches — ${reach.join(' · ')} (illustrative curve).` });
      notes.push({
        tone: 'info',
        text: 'This is a price on a declared basis, not a quote: no insurer has been asked, and no expenses or margin are included.',
      });
      notes.push(...basisWarnings(mb));

      return {
        label: 'While you both live',
        headline: R(monthly),
        unit:
          view === 'nom'
            ? '/ month, first payment (paid now, so nominal and today\'s money agree) — illustrative, not a quote'
            : '/ month, first payment, in today\'s money (it is paid now) — illustrative, not a quote',
        // The older life caps the horizon, and both ages are named: "age 85"
        // alone does not say whose. The survivor keeps a share of the payment
        // AT THE TIME of the first death, which by then has escalated like the
        // joint income, so the rand figure is stated as today's level.
        secondary:
          laterPaymentLine(monthly, esc, globals.inf, Math.max(x, y), view, basis.omega,
            (t) => `you ${x + t} and your partner ${y + t}, both alive`) +
          ` After the first death the survivor keeps ${P(sf, 0)} of the payment of the day: ${R(survivor)} a month ` +
          `if that were now, ${esc.short} from there.`,
        sentence:
          `You are ${x} and your partner is ${y}. You use ${R(fund)} to buy one annuity for you both, paid monthly in ` +
          `advance, ${esc.text}, that keeps paying ${P(sf, 0)} of the income to whoever survives. At your ` +
          `${P(globals.ret2)} return-after-retirement assumption on an illustrative Makeham curve, that is about ` +
          `${R(monthly)} a month while you both live and ${R(survivor)} a month after the first death.`,
        notes,
        charts: paymentChart(monthly, esc, globals.inf, Math.max(x, y), 'while you both live', basis.omega),
        table: {
          caption: 'Show the designs side by side (same lump sum)',
          columns: ['Design', 'Monthly factor ä^(12)', 'Income while both live', 'Income to the survivor'],
          rows,
        },
        sensitivity: sensitivity(globals, (gl) => fund / jointAt(gl).mthly.jointAndSurvivor / 12, escalationAxes(esc)),
        basis: basisOf(globals, escalationKeys(esc), [
          ...mortalityBasisRows(mb),
          ['partner rating', `${vals.ry} years`],
          ['dependence', vals.dep === 'independent' ? 'independent lives' : `common shock ${fx(lambda, 4)} a year`],
          ['payments', 'monthly in advance'],
          ['survivor share', P(sf, 0)],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          'Joint-life factor by backward recursion along both ages; last survivor = ä_x + ä_y − ä_xy; joint and ' +
          'survivor = share × last survivor + (1 − share) × joint life. Monthly by Woolhouse with both terms, using ' +
          'μ_xy = μ_x + μ_y (+ the common shock). Escalation valued at j = (1+i)/(1+e) − 1. No tax, no expenses.',
      };
    },
  },

  // ── term-assurance ───────────────────────────────────────────────────────
  {
    id: 'term-assurance',
    group: 'g-life',
    title: 'What does term life cover cost before expenses?',
    question: 'What is the net monthly premium for R X of life cover for n years at my age — the pure cost of the risk, with no insurer margin?',
    synonyms: [
      'term life insurance', 'life cover premium', 'term assurance', 'death cover', 'net premium',
      'life insurance cost', 'risk premium', 'sum assured', 'equivalence principle',
    ],
    uses: ['ret', 'inf'],
    inputs: [
      { key: 'sa', label: 'Cover (paid on death within the term)', kind: 'money', dflt: 2000000, step: 100000, min: 0 },
      { key: 'x', label: 'Age now', kind: 'num', dflt: 40, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      { key: 'n', label: 'Term of the cover', kind: 'num', dflt: 20, step: 1, min: 1, max: 80, suffix: 'years' },
      ...makehamInputs(),
    ],
    compute(vals, globals, ctx) {
      const view = viewOf(ctx);
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const badS = checkMoney(vals.sa, 'The cover');
      if (badS) return badS;
      const bad = checkAge(vals.x, 'Age now', mb);
      if (bad) return bad;
      const x = vals.x;
      const badN = checkWhole(vals.n, 'The term', 1, mb.basis.omega - x,
        `Cover from age ${x} cannot run past the table's closing age of ${mb.basis.omega}.`);
      if (badN) return badN;
      const n = vals.n;
      const sa = vals.sa;
      const basis = mb.basis;

      const priceAt = (gl) => {
        const i = eff(gl.ret);
        const a1 = life.termAssurance(basis, x, n, { i, sumAssured: sa });
        const am = life.annuityPayableMthly(basis, x, { i, m: 12, variant: 'temporary', n, timing: life.DUE });
        if (!(am.due > 0)) {
          throw Object.assign(new RangeError('the monthly premium annuity factor is not positive'), {
            reason: 'At this age and term the monthly premium-paying annuity factor is not positive, so no premium can be struck from it.',
          });
        }
        return { a1, am, monthly: a1.presentValue / am.due / 12 };
      };
      const base = priceAt(globals);
      const nlp = life.netLevelPremium(basis, x, { i: eff(globals.ret), benefitType: 'term', n, sumAssured: sa });
      const claim = 1 - life.survivalProbability(basis, x, n).value;
      const monthly = base.monthly;

      // Monthly in advance: instalments at 0, 1/12, ..., n - 1/12. The last is
      // paid at n - 1/12, not at n - 1; deflating to n - 1 overstates it in
      // today's money by eleven months of CPI (4% at 4.5%).
      const lastPremiumReal = monthly / Math.pow(1 + globals.inf, n - 1 / 12);
      const coverReal = sa / Math.pow(1 + globals.inf, n);
      const term = yearsText(n);
      const secondary = view === 'nom'
        ? `Level: ${R(monthly)} every month for ${term}, nominal. The ${R(sa)} cover stays ${R(sa)} nominal — ${R(coverReal)} in today's money by year ${n}.`
        : `In today's money the last premium (month ${12 * n}) is ${R(lastPremiumReal)} and the cover ${R(coverReal)} by year ${n} — level cover loses to ${P(globals.inf)} CPI (${R(sa)} nominal throughout).`;

      return {
        label: `${R(sa)} of cover for ${term} at ${x}`,
        headline: R(monthly),
        unit: premiumUnit(view, term),
        secondary,
        sentence:
          `You are ${x} and want ${R(sa)} paid if you die within ${term}. On an illustrative Makeham mortality ` +
          `curve, discounting at your ${P(globals.ret)} return assumption, the pure cost of that risk is about ` +
          `${R(monthly)} a month, paid monthly in advance for ${term} or until death. An insurer's premium adds ` +
          'expenses, commission, profit and underwriting, and uses its own mortality — so it will differ.',
        notes: [
          honestyNote(mb),
          { tone: 'info', text: nlp.caveat },
          {
            tone: 'info',
            text: `On this illustrative curve the chance of dying within the ${term} of cover — the chance the policy pays — is ${P(claim, 1)}.`,
          },
          ...basisWarnings(mb),
        ],
        table: {
          caption: 'Show the equation of value',
          columns: ['Quantity', 'Value'],
          rows: [
            [`Chance of a claim within ${term}`, P(claim, 2)],
            [`A¹_{${x}:${n}}, R1 on death within the term`, fx(base.a1.value, 6)],
            ['Expected present value of the benefit, S·A¹', Rc(base.a1.presentValue)],
            [`ä_{${x}:${n}}, premiums yearly in advance`, fx(nlp.equationOfValue.annuityFactor)],
            [`ä^(12)_{${x}:${n}}, monthly in advance (Woolhouse, both terms, endpoint-corrected)`, fx(base.am.due)],
            ['Net premium paid yearly in advance', `${Rc(nlp.netPremium)} a year`],
            ['Net premium paid monthly in advance', `${Rc(monthly)} a month`],
          ],
        },
        sensitivity: sensitivity(globals, (gl) => priceAt(gl).monthly, [{ key: 'ret', label: 'Return', step: 0.01 }]),
        basis: basisOf(globals, ['ret', 'inf'], [
          ...mortalityBasisRows(mb),
          ['benefit', 'end of the year of death'],
          ['premiums', `monthly in advance for ${term}`],
          ['expenses', 'none (net premium)'],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          `Equivalence principle: 12·P·ä^(12)_{x:n} = S·A¹_{x:n}. Benefit paid at the end of the year of death; premiums ` +
          'monthly in advance, stopping at death or at the end of the term; the monthly annuity uses Woolhouse with both ' +
          'terms and the endpoint correction. No expenses, commission, lapses, profit, underwriting or tax.',
      };
    },
  },

  // ── endowment ────────────────────────────────────────────────────────────
  {
    id: 'endowment',
    group: 'g-life',
    title: 'Price an endowment and watch its reserve build',
    question: 'What net premium buys R X paid at the end of n years or on earlier death — and what must be held in reserve each year?',
    synonyms: [
      'endowment policy', 'endowment assurance', 'policy reserve', 'net premium reserve', 'prospective reserve',
      'retrospective reserve', 'Thiele', 'savings policy', 'maturity value',
    ],
    uses: ['ret', 'inf'],
    inputs: [
      { key: 'sa', label: 'Paid at maturity, or on earlier death', kind: 'money', dflt: 1000000, step: 50000, min: 0 },
      { key: 'x', label: 'Age now', kind: 'num', dflt: 40, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      { key: 'n', label: 'Term', kind: 'num', dflt: 20, step: 1, min: 1, max: 80, suffix: 'years' },
      ...makehamInputs(),
    ],
    compute(vals, globals, ctx) {
      const view = viewOf(ctx);
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const badS = checkMoney(vals.sa, 'The amount paid');
      if (badS) return badS;
      const bad = checkAge(vals.x, 'Age now', mb);
      if (bad) return bad;
      const x = vals.x;
      const badN = checkWhole(vals.n, 'The term', 1, mb.basis.omega - x,
        `An endowment from age ${x} cannot mature past the table's closing age of ${mb.basis.omega}.`);
      if (badN) return badN;
      const n = vals.n;
      const sa = vals.sa;
      const basis = mb.basis;
      const inf = globals.inf;

      const priceAt = (gl) => {
        const i = eff(gl.ret);
        const e = life.endowmentAssurance(basis, x, n, { i, sumAssured: sa });
        const am = life.annuityPayableMthly(basis, x, { i, m: 12, variant: 'temporary', n, timing: life.DUE });
        if (!(am.due > 0)) {
          throw Object.assign(new RangeError('the monthly premium annuity factor is not positive'), {
            reason: 'At this age and term the monthly premium-paying annuity factor is not positive, so no premium can be struck from it.',
          });
        }
        return { e, am, monthly: e.presentValue / am.due / 12 };
      };
      const base = priceAt(globals);
      const monthly = base.monthly;
      const i = eff(globals.ret);

      const full = life.reserve(basis, x, n, { i, benefitType: 'endowment', n, sumAssured: sa });
      const annualPremium = full.premium;
      let worstSpread = 0;
      for (let t = 0; t <= n; t++) {
        const r = life.reserve(basis, x, t, { i, benefitType: 'endowment', n, sumAssured: sa });
        worstSpread = Math.max(worstSpread, Math.abs(r.prospective - r.recursive));
        if (r.retrospective !== null) worstSpread = Math.max(worstSpread, Math.abs(r.prospective - r.retrospective));
      }

      const rows = full.schedule.map((s) => [
        String(s.t + 1),
        String(s.age),
        Rc(s.openingReserve),
        Rc(s.premium),
        Rc(s.interest),
        Rc(s.deathCost),
        Rc(s.releaseOnDeath),
        Rc(s.closingReserve),
        Rc(s.closingReserve / Math.pow(1 + inf, s.t + 1)),
      ]);
      const years = [0];
      const nominal = [0];
      const real = [0];
      for (const s of full.schedule) {
        years.push(s.t + 1);
        nominal.push(s.closingReserve);
        real.push(s.closingReserve / Math.pow(1 + inf, s.t + 1));
      }

      const maturityReal = sa / Math.pow(1 + inf, n);
      const secondary = view === 'nom'
        ? `Pays ${R(sa)} nominal at maturity in year ${n} — ${R(maturityReal)} in today's money at ${P(inf)} CPI.`
        : `The ${R(sa)} at maturity is ${R(maturityReal)} in today's money at ${P(inf)} CPI (${R(sa)} nominal).`;

      const notes = [
        honestyNote(mb),
        { tone: 'info', text: 'A net premium ignores expenses, lapses, profit and tax. It is a teaching quantity, not a quotable price.' },
        {
          tone: 'info',
          text:
            `The reserve table uses the same policy paid YEARLY in advance (${R(annualPremium)} a year), so every row can be ` +
            'footed by hand: opening + premium + interest − death cost + release on death = closing. The closing reserve is ' +
            'held per surviving policy.',
        },
        worstSpread < 0.01
          ? { tone: 'info', text: 'The prospective, retrospective and recursive reserves agree to the cent at every year — the check that premium and reserve sit on one basis.' }
          : { tone: 'warn', text: `The three reserve methods differ by up to ${Rc(worstSpread)} — ${full.disagreementReason || 'see the lib note'}` },
        ...basisWarnings(mb),
      ];

      return {
        label: `${R(sa)} at ${x + n}, or on earlier death`,
        headline: R(monthly),
        unit: premiumUnit(view, yearsText(n)),
        secondary,
        sentence:
          `You are ${x} and want ${R(sa)} paid at age ${x + n}, or on death before then. On an illustrative Makeham ` +
          `mortality curve at your ${P(globals.ret)} return assumption, the net premium is about ${R(monthly)} a month ` +
          `for ${yearsText(n)}, and the reserve grows from nothing to the full ${R(sa)} at maturity.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'Reserve held per surviving policy, by policy year',
          desc:
            `The reserve starts at zero, because the premium is the equivalence premium, and rises to ${R(sa)} at the end ` +
            `of year ${n}, which is ${R(maturityReal)} in today's money.`,
          x: { values: years, label: 'Policy year', format: 'year' },
          series: [
            { key: 'real', label: "In today's money", values: real, className: 'serie--real' },
            { key: 'nom', label: 'Nominal', values: nominal, className: 'serie--nominal' },
          ],
          yFormat: 'R',
        }],
        table: {
          caption: `Show the reserve year by year (${n} rows, yearly premium)`,
          columns: ['Year', 'Age', 'Opening reserve', 'Premium', 'Interest', 'Death cost', 'Release on death', 'Closing reserve', 'Closing, today\'s money'],
          rows,
          finalRow: rows.length - 1,
        },
        sensitivity: sensitivity(globals, (gl) => priceAt(gl).monthly, [{ key: 'ret', label: 'Return', step: 0.01 }]),
        basis: basisOf(globals, ['ret', 'inf'], [
          ...mortalityBasisRows(mb),
          ['benefit', 'end of the year of death, or at maturity'],
          ['premiums', `monthly in advance for ${yearsText(n)} (reserve table: yearly)`],
          ['expenses', 'none (net premium)'],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          'Equivalence principle: 12·P·ä^(12)_{x:n} = S·A_{x:n}, with A_{x:n} = A¹_{x:n} + nE_x and the monthly annuity by ' +
          'Woolhouse with both terms and the endpoint correction. Reserves prospective (future benefits − future premiums), ' +
          'retrospective and recursive, on the yearly net premium; they must agree, and here they are checked every year.',
      };
    },
  },

  // ── commutation ──────────────────────────────────────────────────────────
  {
    id: 'commutation',
    group: 'g-life',
    title: 'Reproduce any factor by hand from commutation columns',
    question: 'Show me D, N, S, C, M and R by age so I can check an annuity or assurance factor with a pencil.',
    synonyms: [
      'commutation functions', 'commutation columns', 'D_x N_x', 'C_x M_x', 'actuarial tables',
      'life table', 'N over D', 'hand calculation', 'textbook tables',
    ],
    uses: ['ret2', 'inf'],
    inputs: [
      { key: 'x', label: 'Age for the worked factor', kind: 'num', dflt: 65, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      { key: 'from', label: 'Table from age', kind: 'num', dflt: 60, step: 1, min: MIN_AGE, max: ILL.omega, suffix: 'years' },
      { key: 'to', label: 'Table to age', kind: 'num', dflt: 100, step: 1, min: MIN_AGE, max: ILL.omega, suffix: 'years' },
      ...makehamInputs(),
    ],
    compute(vals, globals, ctx) {
      const view = viewOf(ctx);
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const bad = checkAge(vals.x, 'The age for the worked factor', mb);
      if (bad) return bad;
      const omega = mb.basis.omega;
      const badF = checkWhole(vals.from, 'The first age in the table', MIN_AGE, omega);
      if (badF) return badF;
      const badT = checkWhole(vals.to, 'The last age in the table', MIN_AGE, omega);
      if (badT) return badT;
      if (vals.to < vals.from) {
        return refuse('The table runs backwards', `The last age (${vals.to}) must not be below the first age (${vals.from}).`);
      }
      const x = vals.x;
      const basis = mb.basis;
      const realRate = (1 + globals.ret2) / (1 + globals.inf) - 1;
      const nomRate = globals.ret2;
      const mainRate = view === 'nom' ? nomRate : realRate;
      const otherRate = view === 'nom' ? realRate : nomRate;
      const mainWord = view === 'nom' ? 'nominal (a level income)' : 'real (an income rising with CPI)';
      const otherWord = view === 'nom' ? 'real (rising with CPI)' : 'nominal (level)';

      const cf = life.commutationFunctions(basis, eff(mainRate), { ageRange: [vals.from, vals.to] });
      const k = x - basis.startAge;
      const col = cf.columns;
      const D = col.D[k];
      const N = col.N[k];
      const M = col.M[k];
      const aDue = N / D;
      const other = life.commutationFunctions(basis, eff(otherRate));
      const aOther = other.columns.N[k] / other.columns.D[k];

      const rows = cf.rows.map((r) => [
        String(r.age),
        sig(basis.l[r.age - basis.startAge]),
        sig(r.D), sig(r.N), sig(r.S), r.C === null ? '—' : sig(r.C), sig(r.M), sig(r.R),
        r.annuityDue === null ? '—' : fx(r.annuityDue),
        r.assurance === null ? '—' : fx(r.assurance, 6),
      ]);

      return {
        label: `ä_${x} = N_${x} / D_${x}`,
        headline: fx(aDue),
        unit: `annuity-due factor at ${P(mainRate)} ${mainWord} — illustrative Makeham basis`,
        secondary: `At ${P(otherRate)} ${otherWord} the same columns give ä_${x} = ${fx(aOther)}.`,
        sentence:
          `You want to check life factors by hand at age ${x}. On an illustrative Makeham mortality curve at ${P(mainRate)} ` +
          `a year, D_${x} = ${sig(D)} and N_${x} = ${sig(N)}, so ä_${x} = N_${x} / D_${x} = ${fx(aDue)}; ` +
          `A_${x} = M_${x} / D_${x} = ${fx(M / D, 6)}, and the whole-life net premium per R1 is M_${x} / N_${x} = ${fx(M / N, 6)}.`,
        notes: [
          honestyNote(mb),
          { tone: 'info', text: cf.warning },
          {
            tone: 'info',
            text:
              `The ${view === 'nom' ? 'nominal' : 'real'} rate is ${view === 'nom' ? 'your return-after-retirement assumption' : 'that return net of CPI, (1 + return)/(1 + CPI) − 1'}. ` +
              'Switch the app between today\'s money and nominal to rebuild the columns at the other rate.',
          },
          ...basisWarnings(mb),
        ],
        table: {
          caption: `Show the columns, ages ${vals.from} to ${vals.to} (${rows.length} rows)`,
          columns: ['Age', 'l_x', 'D_x', 'N_x', 'S_x', 'C_x', 'M_x', 'R_x', 'ä_x = N/D', 'A_x = M/D'],
          rows,
        },
        sensitivity: sensitivity(
          globals,
          (gl) => {
            const rate = view === 'nom' ? gl.ret2 : (1 + gl.ret2) / (1 + gl.inf) - 1;
            const c = life.commutationFunctions(basis, eff(rate));
            return c.columns.N[k] / c.columns.D[k];
          },
          view === 'nom'
            ? [{ key: 'ret2', label: 'Return after retirement', step: 0.01 }]
            : [{ key: 'ret2', label: 'Return after retirement', step: 0.01 }, { key: 'inf', label: 'CPI', step: 0.01 }],
          (v) => fx(v)
        ),
        basis: basisOf(globals, ['ret2', 'inf'], [
          ...mortalityBasisRows(mb),
          ['rate in the columns', `${P(mainRate)} ${view === 'nom' ? 'nominal' : 'real'}`],
          ['base age', '0 (D_x = v^x·l_x)'],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          'D_x = v^x·l_x (base age 0), N_x = Σ D, S_x = Σ N, C_x = v^(x+1)·d_x, M_x = Σ C, R_x = Σ M, each sum running to ' +
          'the closing age. These are for checking by hand only: production factors elsewhere come from backward recursion, ' +
          'because commutation columns bake one flat rate into every entry.',
      };
    },
  },

  // ── annuity-quote-check ──────────────────────────────────────────────────
  {
    id: 'annuity-quote-check',
    group: 'g-life',
    title: 'What interest rate does an annuity quote imply?',
    question: 'An insurer says R X buys R Y a month at my age. What interest rate does that imply on a mortality basis I can see?',
    synonyms: [
      'annuity quote', 'implied interest rate', 'money\'s worth', 'annuity rate check', 'is my annuity quote fair',
      'annuity yield', 'internal rate of return annuity', 'compare annuity quotes', 'annuity pricing',
    ],
    uses: ['ret2', 'inf', 'iesc'],
    inputs: [
      { key: 'price', label: 'Purchase price in the quote', kind: 'money', dflt: 3000000, step: 100000, min: 0 },
      { key: 'income', label: 'Monthly income in the quote', kind: 'money', dflt: 20000, step: 500, min: 0 },
      { key: 'x', label: 'Age at purchase', kind: 'num', dflt: 65, step: 1, min: MIN_AGE, max: MAX_AGE, suffix: 'years' },
      { key: 'rise', label: 'What the quoted income does', kind: 'enum', dflt: 'level', options: ESC_OPTIONS },
      { key: 'g', label: 'Guarantee period in the quote', kind: 'num', dflt: 10, step: 1, min: 0, max: 40, suffix: 'years' },
      ...makehamInputs(),
    ],
    compute(vals, globals, ctx) {
      const view = viewOf(ctx);
      const mb = mortalityFrom(vals);
      if (mb.refusal) return mb;
      const badP = checkMoney(vals.price, 'The purchase price');
      if (badP) return badP;
      const badI = checkMoney(vals.income, 'The monthly income');
      if (badI) return badI;
      const bad = checkAge(vals.x, 'Age at purchase', mb);
      if (bad) return bad;
      const badG = checkWhole(vals.g, 'The guarantee period', 0, 40);
      if (badG) return badG;
      const esc = escalationOf(vals.rise, globals);
      if (!esc) return escalationRefusal(vals.rise);

      const x = vals.x;
      const basis = mb.basis;
      const check = (gl, b) => life.annuityQuoteCheck({
        purchasePrice: vals.price,
        quotedIncomePerInstalment: vals.income,
        x,
        basis: b || basis,
        i: eff(gl.ret2),
        escalation: escalationOf(vals.rise, gl).e,
        guarantee: vals.g,
        m: 12,
      });
      const q = check(globals);
      if (q.impliedRate === null) {
        return refuse('No implied rate between −5% and 50% a year',
          `On this illustrative mortality curve, ${q.impliedRateNote}. That usually means a figure was mistyped — check the price, ` +
          'the monthly income and the age — or that the quote rests on a very different mortality view from this curve.');
      }
      const nom = q.impliedRate;
      const realOf = (rate, gl) => (1 + rate) / (1 + gl.inf) - 1;
      const real = realOf(nom, globals);
      const headlineRate = view === 'nom' ? nom : real;

      const alt = [];
      for (const [mult, word] of [[0.8, 'mortality 20% lighter'], [1.25, 'mortality 25% heavier']]) {
        try {
          const r = check(globals, life.adjustBasis(basis, { multiplier: mult })).impliedRate;
          if (r !== null) alt.push(`${word}: ${P(view === 'nom' ? r : realOf(r, globals))}`);
        } catch {
          // A neighbour with no answer is shown as absent, not as a failure of the base case.
        }
      }

      const axes = [];
      if (view === 'real' || esc.kind === 'cpi') axes.push({ key: 'inf', label: 'CPI', step: 0.01 });
      if (esc.kind === 'iesc') axes.push({ key: 'iesc', label: 'Income escalation', step: 0.01 });
      const sens = axes.length
        ? sensitivity(globals, (gl) => {
          const r = check(gl).impliedRate;
          if (r === null) return NaN;
          return view === 'nom' ? r : realOf(r, gl);
        }, axes, (v) => P(v))
        : null;

      const notes = [
        honestyNote(mb),
        {
          tone: 'info',
          text:
            'This does not judge the quote. It restates it as an interest rate on a mortality curve you can see and change; ' +
            'an insurer prices on its own mortality, expenses and margin, so a gap between this rate and market rates is a ' +
            'difference of assumptions, not proof of anything.',
        },
        {
          tone: 'info',
          // The implied rate above does not depend on this figure, so a value
          // too large to state in rand must not take the whole answer down.
          text: (() => {
            try {
              return `At your ${P(globals.ret2)} return-after-retirement assumption the quoted income is worth ${R(q.actuarialValue)} ` +
                `on this curve — ${fx(q.moneysWorth, 3)} times the price. That ratio is against YOUR assumptions; it is not a verdict.`;
            } catch {
              return `At your ${P(globals.ret2)} return-after-retirement assumption the quoted income is worth more than any rand ` +
                'amount this can state exactly — that assumption, not the quote, is what is extreme here.';
            }
          })(),
        },
      ];
      if (alt.length) notes.push({ tone: 'info', text: `The implied rate is as much about mortality as interest — ${alt.join(' · ')}.` });
      if (isNum(q.simplePaybackYears)) {
        notes.push({
          tone: 'info',
          text: `Simple payback: ${fx(q.simplePaybackYears, 1)} years, at age ${fx(q.simplePaybackAge, 1)}. ${q.simplePaybackNote}`,
        });
      } else {
        notes.push({ tone: 'info', text: q.simplePaybackNote });
      }
      notes.push({
        tone: 'info',
        text:
          'Priced monthly in advance, first payment at purchase. Many quotes pay monthly in arrear; if yours does, the true ' +
          'implied rate is slightly lower than shown.',
      });
      notes.push(...basisWarnings(mb));

      const nomLine = `${P(nom)} a year effective, nominal`;
      const realLine = `${P(real)} a year effective, real (above ${P(globals.inf)} CPI)`;
      return {
        label: `${R(vals.price)} buying ${R(vals.income)} a month at ${x} implies`,
        headline: P(headlineRate),
        unit:
          view === 'nom'
            ? 'a year, effective annual, nominal — implied on an illustrative Makeham mortality basis'
            : `a year, effective annual, real (above CPI) — implied on an illustrative Makeham mortality basis`,
        secondary: view === 'nom' ? `That is ${realLine}.` : `That is ${nomLine}.`,
        sentence:
          `You were quoted ${R(vals.income)} a month, ${esc.text}, with ${vals.g > 0 ? `a ${vals.g}-year guarantee` : 'no guarantee'}, ` +
          `for ${R(vals.price)} at age ${x}. On an illustrative Makeham mortality curve, that price equals the value of the ` +
          `income only at an interest rate of ${P(nom)} a year nominal — ${P(real)} real after ${P(globals.inf)} CPI.`,
        notes,
        sensitivity: sens,
        basis: basisOf(globals, escalationKeys(esc), [
          ...mortalityBasisRows(mb),
          ['payments', 'monthly in advance'],
          ['guarantee', yearsText(vals.g)],
          ['escalation', esc.short],
          ['solver', 'bisection, −5% to 50% effective'],
        ]),
        assumptions: [mortalityLedger(mb)],
        method:
          'Solves 12 × income × ä^(12)(i) = price for i by bisection, where ä^(12) is the guaranteed monthly factor ' +
          '(certain part in closed form, life part by Woolhouse with both terms) valued at j = (1+i)/(1+e) − 1. The real ' +
          'rate is (1 + i)/(1 + CPI) − 1, exactly, never i − CPI. No expenses are separated out: they sit inside the rate.',
      };
    },
  },
];
