// Save & grow: what saving comes to, what it takes, and what eats it.
//
// The first question this whole app was built to answer lives here, verbatim:
//
//     "if I put 20,000 a month away for 20 years given x interest rate and
//      y rate of inflation what is that in today's money"
//
// Every money figure in this group is headlined in TODAY'S MONEY, with the
// nominal figure beside it and labelled as nominal. The view toggle swaps the
// two; it never hides either.
//
// "R20,000 A MONTH" IS TWO PLANS. contributions.js refuses to pick between
// "the same rands every month" and "rising with inflation" because over twenty
// years they differ by roughly half the answer. So monthly-saving computes BOTH
// via contributionFork() and shows which one the headline used and what the
// other gives, and every calculator that takes a monthly amount asks for the
// shape explicitly rather than defaulting it silently.
//
// All the arithmetic is the lib's. This file binds inputs to it, words the
// answer, and turns a lib refusal into a refusal card. The one exception is the
// tax-free savings calculator, whose limit arithmetic has no lib function: it is
// plain addition against three figures read from the ACTIVE assumption set, so
// an edited limit flows straight through.

import { accumulate, accumulationPath, contributionFork, decomposeOutcome, requiredContribution, requiredReturn, ARREAR, ADVANCE, LEVEL_NOMINAL, ESCALATING, ANNUAL_STEPS, PERIODIC_STEPS, TARGET_NOMINAL, TARGET_TODAYS_MONEY } from '../../lib/contributions.js';
import { deflate, inflate, halvingTime, doublingTime } from '../../lib/rates.js';
import { value as assumptionValue } from '../../lib/assumptions.js';
import { R, P, yearsText, eff, refuse, sensitivity, basisOf, signedPct } from './common.js';

const GROUP = 'g-grow';

/** time-to-target searches this far and no further: 100 years, in months. */
const MAX_MONTHS = 1200;

const TIMING_OPTIONS = [
  ['arrear', 'End of each month'],
  ['advance', 'Start of each month (debit order on the 1st)'],
];
const SHAPE_OPTIONS = [
  ['level', 'The same rands every month'],
  ['inflation', 'Rising with inflation (same buying power)'],
];
const STEP_OPTIONS = [
  ['annual', 'Once a year, on the anniversary'],
  ['monthly', 'A little every month'],
];
const BASIS_OPTIONS = [
  ['todays', "In today's money"],
  ['nominal', 'Rands at the end (nominal)'],
];

const FEE_METHOD =
  'The fee is netted off the annual effective return as (1+r)(1−f)−1 and only then converted to a ' +
  'monthly rate, geometrically — never divided by 12.';
const TODAY_METHOD = "Today's money divides the nominal figure by (1+CPI)^years.";

/* ── Binding helpers ──────────────────────────────────────────────────── */

/** A TypeError or ReferenceError is a binding bug in this file, never a refusal. */
function isBindingBug(err) {
  return err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError;
}

/**
 * Run a compute body; turn a lib refusal into a refusal card. The lib writes
 * its refusals for a person, so the message is the reason. Binding bugs are
 * rethrown so the test suite sees them rather than a polite card.
 */
function attempt(title, body) {
  try {
    return body();
  } catch (err) {
    if (isBindingBug(err)) throw err;
    const reason = (err && (err.reason || err.message)) || 'The inputs did not describe a calculation this can do.';
    let detail = null;
    if (err && err.detail) {
      try { detail = JSON.stringify(err.detail); } catch { detail = null; }
    }
    return refuse(title, reason, detail);
  }
}

function viewOf(ctx) {
  return ctx && ctx.view === 'nom' ? 'nom' : 'real';
}

function timingOf(v) {
  if (v === 'advance') return ADVANCE;
  if (v === 'arrear') return ARREAR;
  return v; // anything else goes to the lib, which refuses it in words
}

function stepsOf(v) {
  if (v === 'monthly') return PERIODIC_STEPS;
  if (v === 'annual') return ANNUAL_STEPS;
  return v;
}

function targetBasisOf(v) {
  if (v === 'todays') return TARGET_TODAYS_MONEY;
  if (v === 'nominal') return TARGET_NOMINAL;
  return v;
}

/** Globals -> the three lib arguments. Every global rate is EFFECTIVE annual. */
function growthInputs(g) {
  return { grossReturn: eff(g.ret), inflation: g.inf, annualFee: g.fee };
}

/**
 * The cashflow shape, named by cashflow as the lib insists. "Rising with
 * inflation" escalates at exactly the inflation assumption, so a sensitivity
 * that moves inflation moves the escalation with it.
 */
function cashflowOf(shape, inflation, steps) {
  if (shape === 'level') return { cashflow: LEVEL_NOMINAL };
  if (shape === 'inflation') {
    return { cashflow: ESCALATING, escalation: inflation, escalationFrequency: stepsOf(steps) };
  }
  return null;
}

function refuseShape() {
  return refuse(
    'Which kind of monthly saving?',
    'Choose whether the monthly amount stays the same in rands or rises with inflation. They are ' +
    'different plans, not different views of one plan, and over 20 years they differ by about half the answer.'
  );
}

function timingText(timing) {
  return timing === ADVANCE ? 'at the start of every month' : 'at the end of every month';
}

function stepsText(freq) {
  return freq === PERIODIC_STEPS ? 'stepping up a little every month' : 'stepping up once a year';
}

function shapeText(spec) {
  if (!spec || spec.cashflow === LEVEL_NOMINAL) return 'the same rands every month';
  return `rising with inflation, ${stepsText(spec.escalationFrequency)}`;
}

function contributionMethod(timing, spec) {
  const when = timing === ADVANCE
    ? 'at the start of each month (a debit order on the 1st)'
    : 'at the end of each month';
  let shape;
  if (!spec || spec.cashflow === LEVEL_NOMINAL) {
    shape = 'The same rand amount every month.';
  } else if (spec.escalationFrequency === PERIODIC_STEPS) {
    shape = `Rising ${P(spec.escalation)} a year, stepped monthly by (1+g)^(1/12)−1; the first payment is exactly the amount entered.`;
  } else {
    shape = `Rising ${P(spec.escalation)} a year, fixed within each year and stepping on each anniversary; the first year is paid at exactly the amount entered.`;
  }
  return `Contributions paid ${when}. ${shape} ${FEE_METHOD} ${TODAY_METHOD}`;
}

/**
 * Headline and secondary for a projected money figure. Real first; the view
 * toggle swaps them. The nominal figure always says it is nominal, and says
 * when — "after 20 years", never a calendar year this code cannot know.
 */
function present(real, nom, years, view) {
  const when = `after ${yearsText(years)}`;
  if (view === 'nom') {
    return { headline: R(nom), unit: `nominal ${when}`, secondary: `${R(real)} in today's money` };
  }
  return { headline: R(real), unit: "in today's money", secondary: `${R(nom)} nominal ${when}` };
}

const RET_INF_AXES = [
  { key: 'ret', label: 'Return', step: 0.01 },
  { key: 'inf', label: 'Inflation', step: 0.01 },
];

/**
 * common.sensitivity(), less any axis that leaves the headline unchanged both
 * ways. The nominal pot of a level plan does not depend on inflation at all, so
 * in the nominal view that axis is two cells identical to "As assumed" — a strip
 * that reads "inflation does not matter" on a page about inflation. The same
 * reasoning the required-return fee axis already follows, applied everywhere.
 */
function strip(g, fn, axes, format) {
  const s = sensitivity(g, fn, axes, format);
  if (!s) return s;
  const base = s.cells[0].v;
  const cells = [s.cells[0]];
  // sensitivity() emits each axis as a [-step, +step] pair after the base cell.
  for (let k = 1; k + 1 < s.cells.length; k += 2) {
    const pair = [s.cells[k], s.cells[k + 1]];
    if (pair.every((c) => c.v === base)) continue;
    cells.push(...pair);
  }
  return cells.length > 1 ? { ...s, cells } : null;
}

/** A difference between two rates, in percentage points — never "1,15% more", which reads as relative. */
function pp(diff) {
  return P(diff).replace(/\s?%$/, ' percentage points');
}

/** A year-by-year line chart from accumulationPath(), or null if there is no path to draw. */
function pathChart(path, view, caption, marks) {
  const s = path && path.series;
  if (!s || s.years.length < 2) return null;
  const real = s.todaysMoneyCents.map((c) => c / 100);
  const nom = s.nominalCents.map((c) => c / 100);
  const paid = (view === 'nom' ? s.contributedToDateCents : s.contributedToDateTodaysMoneyCents).map((c) => c / 100);
  const last = s.years.length - 1;
  const realSerie = { key: 'real', label: "In today's money", values: real, className: 'serie--real' };
  const nomSerie = { key: 'nominal', label: 'Nominal', values: nom, className: 'serie--nominal' };
  const bands = paid.some((v) => v !== 0)
    ? [{ lower: paid.map(() => 0), upper: paid, className: 'band--contrib' }]
    : [];
  return {
    type: 'line',
    caption,
    desc: `Over ${yearsText(s.years[last])} the pot goes from ${R(nom[0])} to ${R(nom[last])} nominal, ` +
      `which is ${R(real[last])} in today's money.` +
      (bands.length ? ` The shaded area is what you paid in${view === 'nom' ? '' : ", in today's money"}.` : ''),
    x: { values: s.years, label: 'Years from now', format: 'year' },
    series: view === 'nom' ? [nomSerie, realSerie] : [realSerie, nomSerie],
    bands,
    marks: marks || [],
    zeroLine: nom.some((v) => v < 0) || real.some((v) => v < 0),
    yFormat: 'R',
  };
}

/* ── The calculators ──────────────────────────────────────────────────── */

const monthlySaving = {
  id: 'monthly-saving',
  group: GROUP,
  title: 'What will my monthly saving be worth in today\'s money?',
  question: 'If I put R20,000 a month away for 20 years, at this return and this inflation, what is that in today\'s money?',
  synonyms: ['monthly savings calculator', 'save every month', 'future value of monthly savings', 'debit order savings',
    "today's money", 'real value of savings', 'inflation adjusted savings', 'how much will I have', 'compound interest monthly'],
  uses: ['ret', 'fee', 'inf'],
  inputs: [
    { key: 'amount', label: 'Saved each month', kind: 'money', dflt: 20000, step: 1000, min: 0 },
    { key: 'years', label: 'For how many years', kind: 'num', dflt: 20, step: 1, min: 0, max: 80, suffix: 'years' },
    { key: 'shape', label: 'The monthly amount is', kind: 'enum', dflt: 'level', options: SHAPE_OPTIONS },
    { key: 'steps', label: 'If it rises, it steps up', kind: 'enum', dflt: 'annual', options: STEP_OPTIONS },
    { key: 'timing', label: 'Paid', kind: 'enum', dflt: 'arrear', options: TIMING_OPTIONS },
  ],
  compute(vals, g, ctx) {
    return attempt('This saving plan cannot be projected', () => {
      const view = viewOf(ctx);
      const spec = cashflowOf(vals.shape, g.inf, vals.steps);
      if (!spec) return refuseShape();
      if (vals.years === 0) {
        return refuse('Over how long?',
          'Enter a term of at least one month. Over zero years nothing is paid in, so there is no saving to project.');
      }
      const linked = vals.shape === 'inflation';
      const timing = timingOf(vals.timing);
      const steps = stepsOf(vals.steps);
      const base = { contribution: vals.amount, termYears: vals.years, periodsPerYear: 12, timing };

      // Both readings, every time. The fork is the answer's context, not an option.
      const forkAt = (gg) => contributionFork({ ...base, ...growthInputs(gg), escalationFrequency: steps });
      const fork = forkAt(g);
      const chosen = linked ? fork.inflationLinked : fork.levelNominal;
      const other = linked ? fork.levelNominal : fork.inflationLinked;

      const real = chosen.todaysMoneyCents / 100;
      const nom = chosen.nominalCents / 100;
      const shown = present(real, nom, vals.years, view);
      const otherReal = other.todaysMoneyCents / 100;
      const otherNom = other.nominalCents / 100;
      const gap = real !== 0 ? (otherReal - real) / Math.abs(real) : NaN;

      const lv = fork.levelNominal.contributions;
      const lk = fork.inflationLinked.contributions;
      const legLevel = `Same rands every month: ${R(vals.amount)} for all ${lv.count} payments, ${R(lv.totalNominalCents / 100)} paid in. ` +
        `The last payment buys what ${R(lv.realValueOfFinalCents / 100)} buys today.`;
      const legLinked = `Rising with inflation: starts at ${R(vals.amount)} and ends at ${R(lk.finalCents / 100)} a month, ` +
        `${R(lk.totalNominalCents / 100)} paid in. The last payment buys what ${R(lk.realValueOfFinalCents / 100)} buys today.`;

      const notes = [
        {
          tone: 'info',
          text: `The headline reads “${R(vals.amount)} a month” as ${linked ? 'rising with inflation' : 'the same rands every month'}. ` +
            `Read the other way (${linked ? 'the same rands every month' : 'rising with inflation'}) the same sentence gives ` +
            `${R(otherReal)} in today's money (${R(otherNom)} nominal)` +
            (Number.isFinite(gap) ? `, ${signedPct(gap)} against the headline` : '') +
            '. They are different plans that cost different amounts, so the choice is yours.',
        },
        { tone: 'info', text: linked ? legLinked : legLevel },
        { tone: 'info', text: linked ? legLevel : legLinked },
      ];

      let charts = [];
      try {
        const path = accumulationPath({ ...base, ...growthInputs(g), ...spec });
        const chart = pathChart(path, view, 'Your pot, year by year');
        if (chart) charts = [chart];
      } catch (err) {
        if (isBindingBug(err)) throw err;
      }

      const row = (label, leg) => [
        label,
        R(leg.contributions.firstCents / 100),
        R(leg.contributions.finalCents / 100),
        R(leg.contributions.totalNominalCents / 100),
        R(leg.nominalCents / 100),
        R(leg.todaysMoneyCents / 100),
      ];

      return {
        label: `After ${yearsText(vals.years)} you have`,
        ...shown,
        sentence: `You put away ${R(vals.amount)} ${timingText(timing)} for ${yearsText(vals.years)}, ` +
          `${shapeText(spec)}, earning ${P(g.ret)} a year before fees of ${P(g.fee)} a year, with inflation at ${P(g.inf)} a year.`,
        notes,
        charts,
        table: {
          caption: `Both readings of “${R(vals.amount)} a month”, side by side`,
          columns: ['Reading', 'First payment', 'Last payment', 'Paid in (nominal)', 'Pot, nominal', "Pot, today's money"],
          rows: [
            row(linked ? 'Same rands every month' : 'Same rands every month (headline)', fork.levelNominal),
            row(linked ? 'Rising with inflation (headline)' : 'Rising with inflation', fork.inflationLinked),
          ],
        },
        sensitivity: strip(g, (gg) => {
          const f = forkAt(gg);
          const leg = linked ? f.inflationLinked : f.levelNominal;
          return (view === 'nom' ? leg.nominalCents : leg.todaysMoneyCents) / 100;
        }, RET_INF_AXES),
        basis: basisOf(g, ['ret', 'fee', 'inf'], [
          ['timing', timing === ADVANCE ? 'start of month' : 'end of month'],
          ['contributions', linked ? `rising with CPI, ${steps === PERIODIC_STEPS ? 'monthly' : 'annual'} steps` : 'level in rands'],
        ]),
        method: contributionMethod(timing, spec),
      };
    });
  },
};

const lumpSumGrowth = {
  id: 'lump-sum-growth',
  group: GROUP,
  title: 'What will a lump sum grow to?',
  question: 'If I invest a single amount today and leave it, what will it be worth — in rands and in today\'s money?',
  synonyms: ['lump sum calculator', 'future value', 'one-off investment', 'compound growth', 'invest once',
    'inheritance invest', 'bonus invest', 'what will my money grow to'],
  uses: ['ret', 'fee', 'inf'],
  inputs: [
    { key: 'amount', label: 'Invested today', kind: 'money', dflt: 400000, step: 10000, min: 0 },
    { key: 'years', label: 'For how many years', kind: 'num', dflt: 10, step: 1, min: 0, max: 80, suffix: 'years' },
  ],
  compute(vals, g, ctx) {
    return attempt('This lump sum cannot be projected', () => {
      const view = viewOf(ctx);
      const base = {
        openingBalance: vals.amount, contribution: 0, cashflow: LEVEL_NOMINAL,
        termYears: vals.years, periodsPerYear: 12, timing: ARREAR,
      };
      const at = (gg) => accumulate({ ...base, ...growthInputs(gg) });
      const a = at(g);
      const real = a.todaysMoneyCents / 100;
      const nom = a.nominalCents / 100;
      const realRate = a.rates.realAnnualEffective;
      const dbl = doublingTime(realRate).exact;

      const notes = [
        {
          tone: realRate > 0 ? 'info' : 'warn',
          text: `After fees and inflation this grows at ${P(realRate)} a year in real terms` +
            (Number.isFinite(dbl)
              ? `, so its buying power doubles about every ${yearsText(Math.round(dbl * 12) / 12)}.`
              : ' — at zero or below, its buying power never grows, whatever the nominal figure says.'),
        },
        {
          tone: 'info',
          text: a.purchasingPowerLostPct >= 0
            ? `Inflation takes ${P(a.purchasingPowerLostPct / 100, 1)} of the buying power of any fixed rand amount over ${yearsText(vals.years)}.`
            : `Falling prices raise the buying power of any fixed rand amount by ${P(-a.purchasingPowerLostPct / 100, 1)} over ${yearsText(vals.years)}.`,
        },
      ];

      let charts = [];
      try {
        const chart = pathChart(accumulationPath({ ...base, ...growthInputs(g) }), view, 'Your lump sum, year by year');
        if (chart) charts = [chart];
      } catch (err) {
        if (isBindingBug(err)) throw err;
      }

      return {
        label: `After ${yearsText(vals.years)} you have`,
        ...present(real, nom, vals.years, view),
        sentence: `You invest ${R(vals.amount)} today and leave it for ${yearsText(vals.years)}, earning ${P(g.ret)} a year ` +
          `before fees of ${P(g.fee)} a year, with inflation at ${P(g.inf)} a year.`,
        notes,
        charts,
        sensitivity: strip(g, (gg) => {
          const x = at(gg);
          return (view === 'nom' ? x.nominalCents : x.todaysMoneyCents) / 100;
        }, RET_INF_AXES),
        basis: basisOf(g, ['ret', 'fee', 'inf'], [['compounding', 'monthly at the effective rate']]),
        method: `A single amount invested today, with nothing added. ${FEE_METHOD} ${TODAY_METHOD}`,
      };
    });
  },
};

const lumpPlusMonthly = {
  id: 'lump-plus-monthly',
  group: GROUP,
  title: 'Where does my savings pot come from?',
  question: 'I have a lump sum and I add to it every month. What does that come to, and how much of it is my money, growth, fees and inflation?',
  synonyms: ['lump sum and monthly contributions', 'savings breakdown', 'where did my growth come from', 'fee drag',
    'escalating contributions', 'annual increase', 'savings projection', 'retirement annuity projection'],
  uses: ['ret', 'fee', 'inf', 'esc'],
  inputs: [
    { key: 'lump', label: 'Lump sum today', kind: 'money', dflt: 250000, step: 10000, min: 0 },
    { key: 'monthly', label: 'Added each month', kind: 'money', dflt: 5000, step: 500, min: 0 },
    { key: 'years', label: 'For how many years', kind: 'num', dflt: 20, step: 1, min: 0, max: 80, suffix: 'years' },
    { key: 'steps', label: 'Escalation steps up', kind: 'enum', dflt: 'annual', options: STEP_OPTIONS },
    { key: 'timing', label: 'Paid', kind: 'enum', dflt: 'arrear', options: TIMING_OPTIONS },
  ],
  compute(vals, g, ctx) {
    return attempt('This plan cannot be taken apart', () => {
      const view = viewOf(ctx);
      const timing = timingOf(vals.timing);
      const specAt = (gg) => (gg.esc === 0
        ? { cashflow: LEVEL_NOMINAL }
        : { cashflow: ESCALATING, escalation: gg.esc, escalationFrequency: stepsOf(vals.steps) });
      const inputAt = (gg) => ({
        openingBalance: vals.lump, contribution: vals.monthly, ...specAt(gg),
        termYears: vals.years, periodsPerYear: 12, ...growthInputs(gg), timing,
      });
      const d = decomposeOutcome(inputAt(g));
      const spec = specAt(g);

      const real = d.todaysMoneyCents / 100;
      const nom = d.nominalCents / 100;
      const gross = d.grossOfFeeOutcomeCents / 100;
      const parts = {
        opening: d.parts.openingBalanceCents / 100,
        contributions: d.parts.contributionsCents / 100,
        growth: d.parts.growthNetOfFeeCents / 100,
        fees: d.parts.feeDragCents / 100,
        inflation: d.inflationLossCents / 100,
      };
      const share = (x) => (gross !== 0 ? P(x / gross, 1) : '—');

      const charts = [];
      const splitOk = [parts.opening, parts.contributions, parts.growth, parts.fees].every((v) => v >= 0);
      if (splitOk && gross > 0) {
        charts.push({
          type: 'split',
          caption: `With no fees the pot would be ${R(gross)} nominal. Where that comes from, and the slice fees take:`,
          segments: [
            { label: 'Opening balance', value: parts.opening, tone: 'muted' },
            { label: 'Your contributions', value: parts.contributions, tone: 'accent' },
            { label: 'Growth after fees', value: parts.growth, tone: 'ok' },
            { label: 'Fees', value: parts.fees, tone: 'warn' },
          ],
        });
      }
      if (nom > 0 && real >= 0 && parts.inflation >= 0) {
        charts.push({
          type: 'split',
          caption: `Of the ${R(nom)} nominal pot, what it buys today and what inflation takes:`,
          segments: [
            { label: "Buying power in today's money", value: real, tone: 'accent' },
            { label: 'Lost to inflation', value: parts.inflation, tone: 'muted' },
          ],
        });
      }
      try {
        const chart = pathChart(accumulationPath(inputAt(g)), view, 'Your pot, year by year');
        if (chart) charts.push(chart);
      } catch (err) {
        if (isBindingBug(err)) throw err;
      }

      const notes = [];
      if (!splitOk) {
        notes.push({
          tone: 'warn',
          text: `Growth after fees is ${R(parts.growth)}: at these rates the pot ends below what you paid in, so it cannot be drawn as slices of a whole.`,
        });
      }
      notes.push({
        tone: 'info',
        text: `Fees take ${R(parts.fees)} nominal` + (gross !== 0 ? ` — ${share(parts.fees)} of the no-fee pot.` : '.') +
          ' That is arithmetic on the return and fee you entered, not a claim about any fund.',
      });

      return {
        label: `After ${yearsText(vals.years)} you have`,
        ...present(real, nom, vals.years, view),
        sentence: `You start with ${R(vals.lump)} and add ${R(vals.monthly)} ${timingText(timing)} for ${yearsText(vals.years)}` +
          (spec.cashflow === ESCALATING ? `, raising it ${P(g.esc)} a year (${stepsText(spec.escalationFrequency)})` : ', the same rands every month') +
          `, earning ${P(g.ret)} a year before fees of ${P(g.fee)} a year, with inflation at ${P(g.inf)} a year.`,
        notes,
        charts,
        table: {
          caption: 'The pot, taken apart (every line is exact to the cent)',
          columns: ['Part', 'Rands', 'Share of the no-fee pot'],
          rows: [
            ['Opening balance', R(parts.opening), share(parts.opening)],
            ['Your contributions', R(parts.contributions), share(parts.contributions)],
            ['Growth after fees', R(parts.growth), share(parts.growth)],
            ['Fees', R(parts.fees), share(parts.fees)],
            ['= Pot with no fees', R(gross), share(gross)],
            ['− Fees = your pot, nominal', R(nom), share(nom)],
            ['− Lost to inflation', R(parts.inflation), share(parts.inflation)],
            ["= Your pot in today's money", R(real), share(real)],
          ],
          finalRow: 7,
        },
        sensitivity: strip(g, (gg) => {
          const x = decomposeOutcome(inputAt(gg));
          return (view === 'nom' ? x.nominalCents : x.todaysMoneyCents) / 100;
        }, RET_INF_AXES),
        basis: basisOf(g, ['ret', 'fee', 'inf', 'esc'], [
          ['timing', timing === ADVANCE ? 'start of month' : 'end of month'],
          ['escalation steps', spec.cashflow === ESCALATING ? (spec.escalationFrequency === PERIODIC_STEPS ? 'monthly' : 'annual') : 'none'],
        ]),
        method: `${contributionMethod(timing, spec)} Growth and inflation loss are residuals, so the parts add up exactly.`,
      };
    });
  },
};

const savingTarget = {
  id: 'saving-target',
  group: GROUP,
  title: 'How much must I save a month to reach my goal?',
  question: 'How much must I put away each month to have R5 million, in today\'s money, in 20 years?',
  synonyms: ['savings goal calculator', 'how much to save', 'monthly savings needed', 'target savings',
    'save for a goal', 'required contribution', 'reach a million'],
  uses: ['ret', 'fee', 'inf'],
  inputs: [
    { key: 'target', label: 'Goal', kind: 'money', dflt: 5000000, step: 100000, min: 0 },
    { key: 'basis', label: 'The goal is', kind: 'enum', dflt: 'todays', options: BASIS_OPTIONS },
    { key: 'years', label: 'In how many years', kind: 'num', dflt: 20, step: 1, min: 0, max: 80, suffix: 'years' },
    { key: 'lump', label: 'Already saved', kind: 'money', dflt: 0, step: 10000, min: 0 },
    { key: 'shape', label: 'The monthly amount is', kind: 'enum', dflt: 'level', options: SHAPE_OPTIONS },
    { key: 'steps', label: 'If it rises, it steps up', kind: 'enum', dflt: 'annual', options: STEP_OPTIONS },
    { key: 'timing', label: 'Paid', kind: 'enum', dflt: 'arrear', options: TIMING_OPTIONS },
  ],
  compute(vals, g, ctx) {
    return attempt('No monthly amount reaches this goal', () => {
      const view = viewOf(ctx);
      if (!cashflowOf(vals.shape, g.inf, vals.steps)) return refuseShape();
      const linked = vals.shape === 'inflation';
      const timing = timingOf(vals.timing);
      const tb = targetBasisOf(vals.basis);
      const solveAt = (gg, shape) => requiredContribution({
        target: vals.target, targetBasis: tb, openingBalance: vals.lump,
        ...cashflowOf(shape, gg.inf, vals.steps),
        termYears: vals.years, periodsPerYear: 12, ...growthInputs(gg), timing,
      });
      const r = solveAt(g, vals.shape);
      const spec = cashflowOf(vals.shape, g.inf, vals.steps);
      // Where the HEADLINE amount — the whole rand the person is told to pay, not
      // the cent figure the lib rounded to on the way — actually lands. The
      // landing note, the last payment and the chart all describe that amount;
      // the lib's achievedCents/requiredFinalCents describe the cent figure.
      const landAt = (shape, monthly) => accumulate({
        openingBalance: vals.lump, contribution: monthly, ...cashflowOf(shape, g.inf, vals.steps),
        termYears: vals.years, periodsPerYear: 12, ...growthInputs(g), timing,
      });

      const tReal = r.target.todaysMoneyCents / 100;
      const tNom = r.target.nominalCents / 100;
      const targetText = view === 'nom'
        ? `${R(tNom)} nominal after ${yearsText(vals.years)} (${R(tReal)} in today's money)`
        : `${R(tReal)} in today's money (${R(tNom)} nominal after ${yearsText(vals.years)})`;

      const notes = [];
      let headline;
      let unit;
      let secondary;
      if (r.alreadyMet) {
        headline = R(0);
        unit = '/ month — what you have already gets there';
        secondary = `${R(r.surplusCents / 100)} to spare, nominal after ${yearsText(vals.years)}`;
      } else {
        const land = landAt(vals.shape, r.requiredFirstWholeRandCents / 100);
        headline = R(r.requiredFirstWholeRandCents / 100);
        unit = linked ? '/ month, first payment, then rising with inflation' : '/ month, the same every month';
        secondary = `to reach ${targetText}`;
        notes.push({
          tone: 'info',
          text: `Rounded up to the whole rand, so it lands at ${R(land.nominalCents / 100)} nominal — at or just over the goal. Rounding down would miss it.` +
            (linked ? ` The last monthly payment is ${R(land.contributions.finalCents / 100)}.` : ''),
        });
      }
      if (vals.lump > 0) {
        notes.push({
          tone: 'info',
          text: `What you have already saved grows to ${R(r.openingBalanceFvCents / 100)} nominal on its own` +
            (tNom > 0 ? `, ${P((r.openingBalanceFvCents / 100) / tNom, 0)} of the goal.` : '.'),
        });
      }
      try {
        const altShape = linked ? 'level' : 'inflation';
        const alt = solveAt(g, altShape);
        if (!r.alreadyMet && !alt.alreadyMet) {
          const altLast = landAt(altShape, alt.requiredFirstWholeRandCents / 100).contributions.finalCents / 100;
          notes.push({
            tone: 'info',
            text: linked
              ? `Kept at the same rands every month instead, you would need ${R(alt.requiredFirstWholeRandCents / 100)} a month from the start.`
              : `Moved with inflation instead, you could start at ${R(alt.requiredFirstWholeRandCents / 100)} a month, ` +
                `${altLast < alt.requiredFirstWholeRandCents / 100 ? 'falling' : 'rising'} to ${R(altLast)} by the last month.`,
          });
        }
      } catch (err) {
        if (isBindingBug(err)) throw err;
      }

      const charts = [];
      try {
        const monthly = r.alreadyMet ? 0 : r.requiredFirstWholeRandCents / 100;
        const path = accumulationPath({
          openingBalance: vals.lump, contribution: monthly, ...spec,
          termYears: vals.years, periodsPerYear: 12, ...growthInputs(g), timing,
        });
        const chart = pathChart(path, view, 'Saving that amount, year by year');
        if (chart) charts.push(chart);
      } catch (err) {
        if (isBindingBug(err)) throw err;
      }

      return {
        label: 'You need to put away',
        headline,
        unit,
        secondary,
        sentence: `You want ${R(vals.target)} ${tb === TARGET_TODAYS_MONEY ? "in today's money" : 'in rands at the end'} in ${yearsText(vals.years)}, ` +
          `starting from ${R(vals.lump)}, saving ${timingText(timing)} (${shapeText(spec)}), earning ${P(g.ret)} a year before fees ` +
          `of ${P(g.fee)} a year, with inflation at ${P(g.inf)} a year.`,
        notes,
        charts,
        sensitivity: strip(g, (gg) => {
          // The same whole-rand ceiling as the headline, so "As assumed" restates it.
          const x = solveAt(gg, vals.shape);
          return x.alreadyMet ? 0 : x.requiredFirstWholeRandCents / 100;
        }, RET_INF_AXES),
        basis: basisOf(g, ['ret', 'fee', 'inf'], [
          ['goal', tb === TARGET_TODAYS_MONEY ? "today's money" : 'nominal'],
          ['timing', timing === ADVANCE ? 'start of month' : 'end of month'],
        ]),
        method: `${contributionMethod(timing, spec)} A goal in today's money is first inflated to a rand figure at the end. ` +
          'The required amount is rounded UP to the next whole rand.',
      };
    });
  },
};

const requiredReturnCalc = {
  id: 'required-return',
  group: GROUP,
  title: 'What return do I need to reach my goal?',
  question: 'What return would turn R20,000 a month into R5 million, in today\'s money, over 20 years?',
  synonyms: ['required rate of return', 'what growth do I need', 'target return', 'needed interest rate',
    'what return to reach a million', 'break-even return'],
  uses: ['inf', 'fee', 'ret'],
  inputs: [
    { key: 'monthly', label: 'Saved each month', kind: 'money', dflt: 20000, step: 1000, min: 0 },
    { key: 'years', label: 'For how many years', kind: 'num', dflt: 20, step: 1, min: 0, max: 80, suffix: 'years' },
    { key: 'target', label: 'Goal', kind: 'money', dflt: 5000000, step: 100000, min: 0 },
    { key: 'basis', label: 'The goal is', kind: 'enum', dflt: 'todays', options: BASIS_OPTIONS },
    { key: 'lump', label: 'Already saved', kind: 'money', dflt: 0, step: 10000, min: 0 },
    { key: 'shape', label: 'The monthly amount is', kind: 'enum', dflt: 'level', options: SHAPE_OPTIONS },
    { key: 'steps', label: 'If it rises, it steps up', kind: 'enum', dflt: 'annual', options: STEP_OPTIONS },
    { key: 'timing', label: 'Paid', kind: 'enum', dflt: 'arrear', options: TIMING_OPTIONS },
  ],
  compute(vals, g, ctx) {
    return attempt('No return reaches this goal', () => {
      const view = viewOf(ctx);
      if (!cashflowOf(vals.shape, g.inf, vals.steps)) return refuseShape();
      const timing = timingOf(vals.timing);
      const tb = targetBasisOf(vals.basis);
      const solveAt = (gg) => requiredReturn({
        target: vals.target, targetBasis: tb, openingBalance: vals.lump, contribution: vals.monthly,
        ...cashflowOf(vals.shape, gg.inf, vals.steps),
        termYears: vals.years, periodsPerYear: 12, inflation: gg.inf, annualFee: gg.fee, timing,
      });
      const r = solveAt(g);
      const spec = cashflowOf(vals.shape, g.inf, vals.steps);
      const gross = r.requiredGrossAnnualEffective;
      const net = r.requiredNetAnnualEffective;
      const realR = r.requiredRealAnnualEffective;

      const headline = view === 'nom' ? P(gross) : P(realR);
      const unit = view === 'nom'
        ? 'a year before fees (nominal, effective annual)'
        : 'a year above inflation, after fees (effective annual)';
      const secondary = view === 'nom'
        ? `${P(net)} after fees · ${P(realR)} a year above inflation`
        : `${P(gross)} a year before fees, nominal — the figure to compare with a fund fact sheet · ${P(net)} after fees`;

      let verdict = null;
      if (Number.isFinite(g.ret)) {
        verdict = gross <= g.ret
          ? { tone: 'ok', text: `Your return assumption of ${P(g.ret)} before fees clears this by ${pp(g.ret - gross)} a year.` }
          : { tone: 'warn', text: `This needs ${P(gross)} a year before fees — ${pp(gross - g.ret)} more than the ${P(g.ret)} you have assumed. Read that as a statement about the goal, not about any investment.` };
      }
      const notes = [];
      if (net < 0) {
        notes.push({
          tone: 'info',
          text: 'The required return is below zero: you are paying in more than the goal, so you would reach it even while losing money.',
        });
      }
      notes.push({
        tone: 'info',
        text: 'A required return is what the arithmetic demands, not what a market supplies.',
      });

      const charts = [];
      try {
        const path = accumulationPath({
          openingBalance: vals.lump, contribution: vals.monthly, ...spec,
          termYears: vals.years, periodsPerYear: 12,
          grossReturn: eff(gross), inflation: g.inf, annualFee: g.fee, timing,
        });
        const chart = pathChart(path, view, 'At exactly the required return, year by year');
        if (chart) charts.push(chart);
      } catch (err) {
        if (isBindingBug(err)) throw err;
      }

      return {
        label: 'You need a return of',
        headline,
        unit,
        secondary,
        verdict,
        sentence: `You save ${R(vals.monthly)} ${timingText(timing)} (${shapeText(spec)}) for ${yearsText(vals.years)}, starting from ` +
          `${R(vals.lump)}, and want ${R(vals.target)} ${tb === TARGET_TODAYS_MONEY ? "in today's money" : 'in rands at the end'}, ` +
          `paying fees of ${P(g.fee)} a year, with inflation at ${P(g.inf)} a year.`,
        notes,
        charts,
        // The return needed AFTER fees does not depend on the fee at all — only
        // the before-fee figure does — so the fee axis appears only where the
        // headline is the before-fee figure. A strip of identical cells would
        // read as "fees do not matter", which is the opposite of the truth.
        sensitivity: strip(g, (gg) => {
          const x = solveAt(gg);
          return view === 'nom' ? x.requiredGrossAnnualEffective : x.requiredRealAnnualEffective;
        }, view === 'nom'
          ? [{ key: 'inf', label: 'Inflation', step: 0.01 }, { key: 'fee', label: 'Fees', step: 0.005, decimals: 2 }]
          : [{ key: 'inf', label: 'Inflation', step: 0.01 }], (v) => P(v)),
        basis: basisOf(g, ['fee', 'inf'], [
          ['goal', tb === TARGET_TODAYS_MONEY ? "today's money" : 'nominal'],
          ['timing', timing === ADVANCE ? 'start of month' : 'end of month'],
          ['solved', 'net annual effective, by bisection'],
        ]),
        method: `${contributionMethod(timing, spec)} Solved by bisection on the annual effective return after fees; ` +
          'the before-fee figure inverts the netting as (1+net)/(1−f)−1. Your return assumption is used only for the comparison.',
      };
    });
  },
};

const timeToTarget = {
  id: 'time-to-target',
  group: GROUP,
  title: 'How long until my savings reach my goal?',
  question: 'Saving what I save now, how long until my savings reach R2 million in today\'s money?',
  synonyms: ['how long to save', 'time to reach savings goal', 'when will I have a million', 'years to target',
    'months to goal', 'savings timeline'],
  uses: ['ret', 'fee', 'inf'],
  inputs: [
    { key: 'target', label: 'Goal', kind: 'money', dflt: 2000000, step: 100000, min: 0 },
    { key: 'basis', label: 'The goal is', kind: 'enum', dflt: 'todays', options: BASIS_OPTIONS },
    { key: 'lump', label: 'Already saved', kind: 'money', dflt: 100000, step: 10000, min: 0 },
    { key: 'monthly', label: 'Saved each month', kind: 'money', dflt: 5000, step: 500, min: 0 },
    { key: 'shape', label: 'The monthly amount is', kind: 'enum', dflt: 'level', options: SHAPE_OPTIONS },
    { key: 'steps', label: 'If it rises, it steps up', kind: 'enum', dflt: 'annual', options: STEP_OPTIONS },
    { key: 'timing', label: 'Paid', kind: 'enum', dflt: 'arrear', options: TIMING_OPTIONS },
  ],
  compute(vals, g, ctx) {
    return attempt('This goal cannot be timed', () => {
      const view = viewOf(ctx);
      if (!cashflowOf(vals.shape, g.inf, vals.steps)) return refuseShape();
      const tb = targetBasisOf(vals.basis);
      if (tb !== TARGET_TODAYS_MONEY && tb !== TARGET_NOMINAL) {
        return refuse('Is the goal in today\'s money or in rands at the end?',
          "Say whether the goal is what the pot should buy in today's prices, or the rand figure at the end — over 20 years the two differ by a factor of two or more.");
      }
      if (!(typeof vals.target === 'number' && vals.target > 0)) {
        return refuse('What is the goal?', 'A goal of zero or less is already reached — enter the amount you are saving towards.');
      }
      const timing = timingOf(vals.timing);
      const inputsAt = (gg) => ({
        openingBalance: vals.lump, contribution: vals.monthly,
        ...cashflowOf(vals.shape, gg.inf, vals.steps),
        periodsPerYear: 12, ...growthInputs(gg), timing,
      });
      // Whole months only: "5.7 months" is not something a person can act on.
      // Every month's value comes from the lib's own closed form.
      const scan = (gg) => {
        const inputs = inputsAt(gg);
        let best = -Infinity;
        let bestAt = 0;
        for (let n = 0; n <= MAX_MONTHS; n++) {
          const a = accumulate({ ...inputs, termYears: n / 12 });
          const v = tb === TARGET_TODAYS_MONEY ? a.exact.todaysMoney : a.exact.nominal;
          if (v >= vals.target) return { months: n, at: a };
          if (v > best) { best = v; bestAt = n; }
        }
        return { months: null, best, bestAt };
      };
      const s = scan(g);
      const spec = cashflowOf(vals.shape, g.inf, vals.steps);
      const goalText = `${R(vals.target)} ${tb === TARGET_TODAYS_MONEY ? "in today's money" : 'in rands'}`;

      if (s.months === null) {
        return refuse(
          'Not within 100 years, on these assumptions',
          `Saving this way the pot never reaches ${goalText}. The most it gets to is ` +
          `${R(s.best)} ${tb === TARGET_TODAYS_MONEY ? "in today's money" : 'nominal'}, after ${yearsText(s.bestAt / 12)}` +
          (tb === TARGET_TODAYS_MONEY
            ? ' — when the return after fees does not beat inflation, rands paid in lose buying power faster than they grow.'
            : '.') +
          ' The levers that work are a bigger monthly amount, a larger starting sum, or a smaller goal.'
        );
      }

      const n = s.months;
      const real = s.at.todaysMoneyCents / 100;
      const nom = s.at.nominalCents / 100;
      const charts = [];
      if (n > 0) {
        try {
          const path = accumulationPath({ ...inputsAt(g), termYears: n / 12 });
          const chart = pathChart(path, view, 'Your savings until they reach the goal', [{ x: n / 12, label: 'goal reached' }]);
          if (chart) charts.push(chart);
        } catch (err) {
          if (isBindingBug(err)) throw err;
        }
      }

      return {
        label: n === 0 ? 'Your savings' : 'You reach your goal in',
        headline: n === 0 ? 'Already there' : yearsText(n / 12),
        unit: n === 0 ? "— what you have covers it today" : `from today (${n} month${n === 1 ? '' : 's'}, counted in whole months)`,
        secondary: view === 'nom'
          ? `with ${R(nom)} nominal by then (${R(real)} in today's money)`
          : `with ${R(real)} in today's money by then (${R(nom)} nominal)`,
        sentence: `You have ${R(vals.lump)} and save ${R(vals.monthly)} ${timingText(timing)} (${shapeText(spec)}) towards ${goalText}, ` +
          `earning ${P(g.ret)} a year before fees of ${P(g.fee)} a year, with inflation at ${P(g.inf)} a year.`,
        notes: [{
          tone: 'info',
          text: tb === TARGET_TODAYS_MONEY
            ? "The goal is in today's money, so it moves: the rand figure you need rises with inflation every month you wait."
            : 'The goal is a fixed rand figure. Inflation still erodes what it buys: check it in today\'s money too.',
        }],
        charts,
        sensitivity: strip(g, (gg) => {
          const x = scan(gg);
          return x.months === null ? NaN : x.months;
        }, RET_INF_AXES, (m) => (m === 0 ? 'Already there' : yearsText(m / 12))),
        basis: basisOf(g, ['ret', 'fee', 'inf'], [
          ['goal', tb === TARGET_TODAYS_MONEY ? "today's money" : 'nominal'],
          ['timing', timing === ADVANCE ? 'start of month' : 'end of month'],
          ['search', 'whole months, up to 100 years'],
        ]),
        method: `${contributionMethod(timing, spec)} The answer is the first whole month at which the pot meets the goal.`,
      };
    });
  },
};

const todaysMoney = {
  id: 'todays-money',
  group: GROUP,
  title: "What is a future amount worth in today's money?",
  question: "What is R1 million in 20 years' time worth today — or what will today's R1 million cost then?",
  synonyms: ["today's money", 'inflation calculator', 'present value of money', 'real value', 'purchasing power',
    'future value of money', 'inflation adjust', 'what will prices be'],
  uses: ['inf'],
  inputs: [
    { key: 'amount', label: 'Amount', kind: 'money', dflt: 1000000, step: 10000 },
    { key: 'years', label: 'Years from now', kind: 'num', dflt: 20, step: 1, min: 0, max: 100, suffix: 'years' },
    {
      key: 'direction', label: 'Convert', kind: 'enum', dflt: 'to-today',
      options: [['to-today', "A future amount into today's money"], ['to-future', "Today's money into a future amount"]],
    },
  ],
  compute(vals, g) {
    return attempt('This amount cannot be converted', () => {
      if (!(typeof vals.years === 'number' && vals.years >= 0)) {
        return refuse('How many years?', 'Enter how many years from now, zero or more.');
      }
      const toToday = vals.direction === 'to-today';
      if (!toToday && vals.direction !== 'to-future') {
        return refuse('Which way?', "Choose whether to turn a future amount into today's money or today's money into a future amount.");
      }
      // The direction input IS the question here, so it — not the view toggle —
      // decides which side is the answer. Both sides are always shown.
      const convert = (gg) => (toToday
        ? deflate(vals.amount, gg.inf, vals.years)
        : inflate(vals.amount, gg.inf, vals.years));
      const out = convert(g);
      const half = halvingTime(g.inf);
      const inYears = `in ${yearsText(vals.years)}`;

      const points = [];
      const whole = Math.floor(vals.years);
      for (let t = 0; t <= whole; t++) points.push(t);
      if (points[points.length - 1] !== vals.years) points.push(vals.years);
      const charts = [];
      if (vals.years > 0) {
        const series = toToday
          ? [{ key: 'real', label: `What ${R(vals.amount)} buys, in today's money`, values: points.map((t) => deflate(vals.amount, g.inf, t)), className: 'serie--real' }]
          : [{ key: 'nominal', label: `Rands needed to match ${R(vals.amount)} of today's money`, values: points.map((t) => inflate(vals.amount, g.inf, t)), className: 'serie--nominal' }];
        charts.push({
          type: 'line',
          caption: toToday ? 'A fixed rand amount, losing buying power' : "Today's money, in each future year's rands",
          desc: toToday
            ? `${R(vals.amount)} received ${inYears} buys what ${R(out)} buys today; the line shows it falling year by year.`
            : `Matching ${R(vals.amount)} of today's buying power takes ${R(out)} ${inYears}; the line shows it rising year by year.`,
          x: { values: points, label: 'Years from now', format: 'year' },
          series,
          yFormat: 'R',
        });
      }

      return {
        label: toToday ? `${R(vals.amount)} ${inYears} is worth` : `${R(vals.amount)} of today's money ${inYears} is`,
        headline: R(out),
        unit: toToday ? "in today's money" : `nominal, ${inYears}`,
        secondary: toToday ? `${R(vals.amount)} nominal ${inYears}` : `${R(vals.amount)} in today's money`,
        sentence: toToday
          ? `You will receive ${R(vals.amount)} ${inYears}, and inflation runs at ${P(g.inf)} a year until then.`
          : `You want to know what ${R(vals.amount)} of today's buying power costs ${inYears}, with inflation at ${P(g.inf)} a year.`,
        notes: [{
          tone: 'info',
          text: Number.isFinite(half)
            ? `At ${P(g.inf)} inflation, prices double and a fixed rand amount loses half its buying power every ${yearsText(Math.round(half * 12) / 12)}.`
            : `At ${P(g.inf)} inflation, a fixed rand amount does not lose buying power, so it never halves.`,
        }],
        charts,
        sensitivity: strip(g, convert, [{ key: 'inf', label: 'Inflation', step: 0.01 }]),
        basis: basisOf(g, ['inf'], [['direction', toToday ? "to today's money" : 'to future rands']]),
        method: 'Compound, never simple: divides (or multiplies) by (1+CPI)^years, treating CPI as a constant effective annual rate.',
      };
    });
  },
};

const feeDrag = {
  id: 'fee-drag',
  group: GROUP,
  title: 'What do fees cost me over the years?',
  question: 'Over 20 years, how much of my savings do fees take — in rands, and as a share of the pot?',
  synonyms: ['fee calculator', 'cost of fees', 'EAC', 'effective annual cost', 'management fee impact',
    'TER', 'how much do fees cost', 'fee drag'],
  uses: ['ret', 'fee', 'inf'],
  inputs: [
    { key: 'lump', label: 'Invested today', kind: 'money', dflt: 400000, step: 10000, min: 0 },
    { key: 'monthly', label: 'Added each month', kind: 'money', dflt: 5000, step: 500, min: 0 },
    { key: 'years', label: 'For how many years', kind: 'num', dflt: 20, step: 1, min: 0, max: 80, suffix: 'years' },
    { key: 'timing', label: 'Paid', kind: 'enum', dflt: 'arrear', options: TIMING_OPTIONS },
  ],
  compute(vals, g, ctx) {
    return attempt('The cost of these fees cannot be worked out', () => {
      const view = viewOf(ctx);
      const timing = timingOf(vals.timing);
      const inputAt = (gg) => ({
        openingBalance: vals.lump, contribution: vals.monthly, cashflow: LEVEL_NOMINAL,
        termYears: vals.years, periodsPerYear: 12, ...growthInputs(gg), timing,
      });
      const dragAt = (gg) => {
        const d = decomposeOutcome(inputAt(gg));
        const nomDrag = d.parts.feeDragCents / 100;
        return { d, nomDrag, realDrag: nomDrag / d.net.cpiFactor };
      };
      const { d, nomDrag, realDrag } = dragAt(g);
      const gross = d.grossOfFeeOutcomeCents / 100;
      const net = d.nominalCents / 100;
      const cpi = d.net.cpiFactor;
      const shareOfNoFee = gross > 0 ? nomDrag / gross : NaN;
      const shareOfPot = net > 0 ? nomDrag / net : NaN;
      const factor = d.fee.dragFactor;

      const verdict = nomDrag > 0 && Number.isFinite(shareOfNoFee)
        ? { tone: 'warn', text: `That is ${P(shareOfNoFee, 1)} of the pot you would have had with no fees` +
            (Number.isFinite(shareOfPot) ? `, or ${P(shareOfPot, 1)} on top of the pot you do end up with.` : '.') }
        : { tone: 'ok', text: 'At this fee, nothing is taken.' };

      const charts = [];
      if (gross > 0 && net >= 0 && nomDrag >= 0) {
        charts.push({
          type: 'split',
          caption: `The pot with no fees would be ${R(view === 'nom' ? gross : gross / cpi)} ${view === 'nom' ? 'nominal' : "in today's money"}:`,
          segments: [
            { label: 'You keep', value: view === 'nom' ? net : net / cpi, tone: 'accent' },
            { label: 'Fees take', value: view === 'nom' ? nomDrag : realDrag, tone: 'warn' },
          ],
        });
      }
      try {
        const withFee = accumulationPath(inputAt(g));
        const noFee = accumulationPath({ ...inputAt(g), annualFee: 0 });
        const pick = (p) => (view === 'nom' ? p.series.nominalCents : p.series.todaysMoneyCents).map((c) => c / 100);
        if (withFee.series.years.length > 1) {
          const years = withFee.series.years;
          const last = years.length - 1;
          const noFeeV = pick(noFee);
          const feeV = pick(withFee);
          charts.push({
            type: 'line',
            caption: `With and without the fee, ${view === 'nom' ? 'nominal' : "in today's money"}`,
            desc: `With no fee the pot reaches ${R(noFeeV[last])}; with the fee it reaches ${R(feeV[last])}. The gap between the lines is what fees take.`,
            x: { values: years, label: 'Years from now', format: 'year' },
            series: [
              { key: 'nofee', label: 'No fees', values: noFeeV, className: 'serie--baseline' },
              { key: 'fee', label: 'After fees', values: feeV, className: 'serie--scenario' },
            ],
            yFormat: 'R',
          });
        }
      } catch (err) {
        if (isBindingBug(err)) throw err;
      }

      const netAnnual = d.fee.netAnnualEffective;
      return {
        label: `Over ${yearsText(vals.years)} fees take`,
        ...present(realDrag, nomDrag, vals.years, view),
        verdict,
        sentence: `You invest ${R(vals.lump)} and add ${R(vals.monthly)} ${timingText(timing)} for ${yearsText(vals.years)}, ` +
          `earning ${P(g.ret)} a year before a fee of ${P(g.fee)} a year, with inflation at ${P(g.inf)} a year.`,
        notes: [
          {
            tone: 'info',
            text: `The arithmetic: a fee of ${P(g.fee)} turns ${P(g.ret)} into ${P(netAnnual)} a year, as (1+r)(1−f)−1. ` +
              `Over ${yearsText(vals.years)}, (1+r)^n / (1+r_net)^n = 1 + ${Number.isFinite(factor) ? P(factor - 1, 1) : '—'}: ` +
              'a lump sum with no fee would end that much bigger. Money added later has less time to feel it, so the whole pot loses less than that.',
          },
          {
            tone: 'info',
            text: 'This is arithmetic on the return and fee you entered, nothing more. It does not say any fund would have earned the gross return, what any fund charges, or what a fee buys.',
          },
        ],
        charts,
        sensitivity: strip(g, (gg) => {
          const x = dragAt(gg);
          return view === 'nom' ? x.nomDrag : x.realDrag;
        }, [
          { key: 'fee', label: 'Fees', step: 0.005, decimals: 2 },
          { key: 'ret', label: 'Return', step: 0.01 },
          // The today's-money headline divides by (1+CPI)^n, so it moves with
          // inflation; strip() drops this axis in the nominal view, where it cannot.
          { key: 'inf', label: 'Inflation', step: 0.01 },
        ]),
        basis: basisOf(g, ['ret', 'fee', 'inf'], [['timing', timing === ADVANCE ? 'start of month' : 'end of month']]),
        method: `${contributionMethod(timing, { cashflow: LEVEL_NOMINAL })} Fees taken = the same plan at no fee, less the plan at this fee.`,
      };
    });
  },
};

const tfsaHeadroom = {
  id: 'tfsa-headroom',
  group: GROUP,
  title: 'When will I hit my tax-free savings limit?',
  question: 'Putting R X a year into a tax-free savings account, when does the lifetime limit stop me — and what does going over cost?',
  synonyms: ['TFSA', 'tax free savings account', 'tax-free investment limit', 'TFSA lifetime limit', 'TFSA annual limit',
    'TFSA penalty', 'over contributed TFSA', 'tax free savings'],
  uses: ['inf'],
  inputs: [
    // The default is the shipped annual limit, READ from the registry, never typed in here.
    { key: 'annual', label: 'Contributed each tax year', kind: 'money', dflt: assumptionValue('tfsa.annualLimit'), dfltFrom: 'tfsa.annualLimit', step: 1000, min: 0 },
    { key: 'used', label: 'Contributed so far, all tax-free accounts', kind: 'money', dflt: 0, step: 1000, min: 0 },
    { key: 'years', label: 'Tax years you plan to contribute', kind: 'num', dflt: 15, step: 1, min: 1, max: 100, suffix: 'years' },
  ],
  compute(vals, g, ctx) {
    return attempt('The tax-free account cannot be projected', () => {
      const set = ctx && ctx.set ? ctx.set : null;
      const annualLimit = assumptionValue('tfsa.annualLimit', set);
      const lifetimeLimit = assumptionValue('tfsa.lifetimeLimit', set);
      const penaltyRate = assumptionValue('tfsa.penaltyRate', set);
      const annual = vals.annual;
      const used = vals.used;
      const years = vals.years;

      if (!(typeof annual === 'number' && Number.isFinite(annual) && annual > 0)) {
        return refuse('Nothing going in', 'Enter a yearly contribution above zero — with nothing going in, no limit ever binds.');
      }
      if (!(typeof used === 'number' && Number.isFinite(used) && used >= 0)) {
        return refuse('How much is in already?', 'What you have contributed so far cannot be negative. Growth does not count — only contributions.');
      }
      if (!Number.isInteger(years) || years < 1 || years > 100) {
        return refuse('How many tax years?', 'Enter a whole number of tax years from 1 to 100.');
      }

      const remaining = Math.max(0, lifetimeLimit - used);
      // The first tax year whose contribution does not fully fit.
      const bindYear = Math.floor(remaining / annual) + 1;
      const roomInBindYear = remaining - (bindYear - 1) * annual;

      const rows = [];
      const cumulative = [used];
      let totalExcess = 0;
      let totalPenalty = 0;
      let totalPenaltyToday = 0;
      for (let y = 1; y <= years; y++) {
        const before = used + (y - 1) * annual;
        const after = before + annual;
        const overAnnual = Math.max(0, annual - annualLimit);
        const overLifetime = Math.max(0, after - lifetimeLimit) - Math.max(0, before - lifetimeLimit);
        // Both excesses are the top slice of the same year's contribution, so a
        // rand over both limits is counted once, not twice.
        const excess = Math.max(overAnnual, overLifetime);
        const penalty = penaltyRate * excess;
        const penaltyToday = deflate(penalty, g.inf, y);
        totalExcess += excess;
        totalPenalty += penalty;
        totalPenaltyToday += penaltyToday;
        cumulative.push(after);
        rows.push([String(y), R(annual), R(after), R(excess), R(penalty), R(penaltyToday)]);
      }

      // THE ONE PLACE TWO READINGS OF s12T(7) PART COMPANY: a contribution over
      // the annual limit in a plan that also crosses the lifetime limit. Above,
      // every rand counts towards the lifetime limit and a rand over both limits
      // is penalised once. The other reading — an amount already taxed as ANNUAL
      // excess is disregarded when testing the LIFETIME limit — binds later and
      // costs less. Neither has been checked against the Act here, so where they
      // give different answers the card says so and quotes the other one, rather
      // than presenting an interpretation as the law.
      const counted = Math.min(annual, Math.max(0, annualLimit));
      let altPenalty = 0;
      let agg = used;
      for (let y = 1; y <= years; y++) {
        const overA = Math.max(0, annual - annualLimit);
        const overL = Math.max(0, agg + counted - lifetimeLimit) - Math.max(0, agg - lifetimeLimit);
        agg += counted;
        altPenalty += penaltyRate * (overA + overL);
      }
      const altBind = counted > 0 ? Math.floor(remaining / counted) + 1 : null;
      const readingsDiffer = annual > annualLimit &&
        (Math.abs(altPenalty - totalPenalty) >= 0.005 || (bindYear <= years && altBind !== bindYear));

      const alreadyFull = remaining === 0;
      const notes = [];
      if (readingsDiffer) {
        notes.push({
          tone: 'warn',
          text: 'This answer depends on how the two limits combine, and that is an interpretation this app has not checked ' +
            'against section 12T(7) of the Income Tax Act. Here, every rand you contribute counts towards the lifetime limit, and a rand ' +
            'over both limits is penalised once. If an amount already taxed for exceeding the annual limit does not also count towards ' +
            `the lifetime limit, the lifetime limit binds in year ${altBind === null ? '—' : altBind} rather than year ${bindYear}, and ` +
            `the penalty over ${yearsText(years)} is ${R(altPenalty)} nominal rather than ${R(totalPenalty)}. Confirm which applies before relying on either figure.`,
        });
      }
      if (annual > annualLimit) {
        notes.push({
          tone: 'danger',
          text: `${R(annual)} a year is over the annual limit of ${R(annualLimit)}: ${R(annual - annualLimit)} of every year's contribution ` +
            `is taxed at ${P(penaltyRate, 0)} from the first year, before the lifetime limit comes into it.`,
        });
      }
      notes.push({
        tone: 'info',
        text: `To stay clear of the penalty, keep to ${R(annualLimit)} a tax year across all your tax-free accounts, and stop once ${R(lifetimeLimit)} has gone in. ` +
          'Growth inside the account counts towards neither limit; a withdrawal does not give the room back.',
      });

      const verdict = totalPenalty > 0
        ? {
          tone: 'danger',
          text: `Over ${yearsText(years)} you would pay ${R(totalPenaltyToday)} of penalty tax in today's money (${R(totalPenalty)} nominal): ` +
            `${P(penaltyRate, 0)} of the ${R(totalExcess)} contributed over the limits.`,
        }
        : { tone: 'ok', text: `Inside both limits for all ${yearsText(years)} — no penalty.` };

      const xs = [];
      for (let y = 0; y <= years; y++) xs.push(y);
      const marks = !alreadyFull && bindYear <= years ? [{ x: bindYear, label: `limit binds, year ${bindYear}` }] : [];

      return {
        label: alreadyFull ? 'Your lifetime limit is' : `At ${R(annual)} a year, the lifetime limit binds in`,
        headline: alreadyFull ? 'Already used up' : `Year ${bindYear}`,
        unit: alreadyFull ? `— ${R(lifetimeLimit)} is the most that can ever go in` : 'counting this tax year as year 1',
        secondary: alreadyFull
          ? 'Every rand you add from here is over the limit'
          : `${R(remaining)} of lifetime room left; year ${bindYear} fits only ${R(roomInBindYear)} more`,
        verdict,
        sentence: `You have put ${R(used)} into tax-free savings so far and plan to add ${R(annual)} every tax year for ${yearsText(years)}, ` +
          `with inflation at ${P(g.inf)} a year.`,
        notes,
        charts: [{
          type: 'line',
          caption: 'Your contributions against the lifetime limit (nominal rands — the limits are not indexed)',
          desc: `Contributions build from ${R(used)} to ${R(cumulative[cumulative.length - 1])}; the lifetime limit is ${R(lifetimeLimit)}` +
            (marks.length ? `, crossed in year ${bindYear}.` : ', never crossed in this plan.'),
          x: { values: xs, label: 'Tax years from now', format: 'int' },
          series: [
            { key: 'paid', label: 'Contributed to date', values: cumulative, className: 'serie--scenario' },
            { key: 'limit', label: 'Lifetime limit', values: xs.map(() => lifetimeLimit), className: 'serie--baseline' },
          ],
          marks,
          yFormat: 'R',
        }],
        table: {
          caption: `Year by year (${rows.length} tax years)`,
          columns: ['Tax year', 'Contributed', 'Total so far', 'Over the limits', 'Penalty, nominal', "Penalty, today's money"],
          rows,
        },
        assumptions: [
          { label: 'Tax-free savings annual limit', value: R(annualLimit), tier: 'law' },
          { label: 'Tax-free savings lifetime limit', value: R(lifetimeLimit), tier: 'law' },
          { label: 'Penalty on excess contributions', value: P(penaltyRate, 0), tier: 'law' },
        ],
        basis: basisOf(g, ['inf'], [
          ['annual limit', R(annualLimit)],
          ['lifetime limit', R(lifetimeLimit)],
          ['penalty', P(penaltyRate, 0)],
        ]),
        method: 'Every contribution is counted towards the lifetime limit, including any amount over the annual limit, and each year\'s ' +
          'excess is the larger of the amount over the annual limit and the amount over the lifetime limit, so a rand over both is ' +
          'penalised once. That is an interpretation of section 12T(7), not checked against the Act; only a plan that goes over the ' +
          'annual limit depends on it, and then a note shows what the other reading gives. Limits are held at today\'s figures; ' +
          'penalties are deflated to today\'s money from the end of the tax year they fall in.',
      };
    });
  },
};

export const CALCULATORS = [
  monthlySaving,
  lumpSumGrowth,
  lumpPlusMonthly,
  savingTarget,
  requiredReturnCalc,
  timeToTarget,
  todaysMoney,
  feeDrag,
  tfsaHeadroom,
];
