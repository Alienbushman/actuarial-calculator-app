// Tax (South Africa) — the g-tax group.
//
// Seven calculators, one rule: NOT ONE TAX FIGURE IS WRITTEN IN THIS FILE.
// Brackets, rebates, age tiers, the section 11F cap and percentage, the lump
// sum tables, the two-pot minimum and the de minimis thresholds all arrive
// through ctx.set — the ACTIVE assumption set, which the user can edit — and
// reach satax.js through satax.taxDataFromAssumptions(). A figure typed into a
// formula here would be a figure nobody could check, date, or correct next
// March, and it would silently disagree with the ledger shown under the answer.
//
// The three lump sum treatments are three separately named lib functions and
// they stay three separate calculators here. There is no mode flag anywhere in
// this file that could hand a two-pot withdrawal the retirement table's
// tax-free band.
//
// Every "tax on an extra amount" question routes through satax.taxDelta(): the
// two-computation difference T(income + extra) - T(income), never
// extra x marginal rate. Where the shortcut differs, the answer says by how much.
//
// Nothing here is projected. Each answer is for one tax year, so today's money
// and nominal are the same figure and the view toggle changes nothing — the
// method line says so rather than showing a meaningless second number.

import * as satax from '../../lib/satax.js';
import { saleCgt, propertyTaxDataFromAssumptions, PROPERTY_ASSUMPTION_IDS, PROPERTY_FEE_SCHEDULE_IDS } from '../../lib/property.js';
import { value, get, taxTable, withOverrides, feeSchedule, AssumptionError } from '../../lib/assumptions.js';
import { toCents } from '../../lib/money.js';
import { R, Rc, RcFromCents, RfromCents, P, refuse, basisOf } from './common.js';

const GROUP = 'g-tax';

// A sanity bound on typed amounts, not a statutory figure: beyond R1 trillion
// the exact-cent arithmetic in the lib runs out of integer range long before
// anyone's tax return does.
const MAX_AMOUNT = 1e12;

const SINGLE_YEAR = 'One tax year: nothing is projected, so today\'s money and nominal are the same figure.';

/* ── Wiring ─────────────────────────────────────────────────────────────── */

/**
 * The active assumption set. The page passes it as ctx.set; if a caller does
 * not, the shipped registry is used and the answer SAYS so, rather than quietly
 * ignoring edits the user may have made elsewhere.
 */
function activeSet(ctx) {
  if (ctx && ctx.set && ctx.set.values && ctx.set.tables && ctx.set.taxYear) {
    return { set: ctx.set, fallback: false };
  }
  return { set: withOverrides({}), fallback: true };
}

/** One tax year's table plus the flat statutory figures, as satax reads them. */
function bundleFor(set) {
  const table = taxTable(set.taxYear, set.tables);
  const values = {};
  for (const id of satax.ASSUMPTION_IDS) values[id] = value(id, set);
  return { table, taxData: satax.taxDataFromAssumptions({ taxTable: table, values }) };
}

/**
 * The CGT-on-sale card reads the property module's bundle (the inclusion
 * rate, the annual exclusion, and the primary-residence exclusion that exists
 * only so the refusal can name it), built from the same active set.
 */
function propertyBundleFor(set) {
  const { table, taxData } = bundleFor(set);
  const values = {};
  for (const id of [...satax.ASSUMPTION_IDS, ...PROPERTY_ASSUMPTION_IDS]) values[id] = value(id, set);
  const feeSchedules = {};
  for (const id of PROPERTY_FEE_SCHEDULE_IDS) feeSchedules[id] = feeSchedule(id);
  return { table, taxData, propertyTaxData: propertyTaxDataFromAssumptions({ taxTable: table, values, feeSchedules }) };
}

/**
 * Run a computation, turning a lib refusal into a refusal card.
 *
 * Only errors that carry a written reason are converted. Anything else — a
 * TypeError from a wrong argument shape — is a binding bug and is rethrown so
 * the test suite sees it instead of a polite card hiding it.
 */
function attempt(title, fn) {
  try {
    return fn();
  } catch (err) {
    if (err && typeof err.reason === 'string') {
      return refuse(title, tidy(err.reason), err.detail ? JSON.stringify(err.detail) : null);
    }
    if (err instanceof AssumptionError) return refuse(title, err.message, null);
    throw err;
  }
}

/** Refuse missing, non-numeric or absurd amounts before the lib sees them. */
function checkAmounts(vals, specs) {
  for (const [key, label] of specs) {
    const v = vals[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return refuse(`${label} is missing`, `Enter ${label.toLowerCase()} as an amount in rands.`);
    }
    if (Math.abs(v) > MAX_AMOUNT) {
      // The offending amount is deliberately not formatted: past exact-cent
      // range the formatter itself refuses, which would crash the refusal.
      return refuse('That amount is beyond this calculator',
        `${label} is larger than ${R(MAX_AMOUNT)}, past the range this calculator can work in exact cents.`);
    }
  }
  return null;
}

function checkAge(age) {
  if (typeof age !== 'number' || !Number.isFinite(age)) {
    return refuse('Your age is missing', 'The rebates depend on your age, so enter your age in the assumptions.');
  }
  return null;
}

/* ── Presentation helpers ───────────────────────────────────────────────── */

/**
 * The lib writes amounts in its notes as plain decimals ("99000.00"). Show them
 * the way the rest of the card does. A number followed by % is left alone.
 */
function tidy(text) {
  return String(text).replace(/(?<![\d.,])(-?\d+\.\d{2})(?![\d%])/g, (m) => {
    const n = Number(m);
    return Number.isInteger(n) ? R(n) : Rc(n);
  });
}

function libNotes(list) {
  return (list || []).map((t) => ({ tone: 'info', text: tidy(t) }));
}

function fallbackNote(fallback) {
  return fallback
    ? [{ tone: 'warn', text: 'This page did not pass your active assumptions, so the shipped tax figures were used. Any tax figure you edited is not reflected here.' }]
    : [];
}

/** The age band, worded from the table's own age tiers. */
function ageBand(age, rebates) {
  if (age >= rebates.tertiaryFromAge) return `${rebates.tertiaryFromAge} or older`;
  if (age >= rebates.secondaryFromAge) return `${rebates.secondaryFromAge} to ${rebates.tertiaryFromAge - 1}`;
  return `under ${rebates.secondaryFromAge}`;
}

/**
 * The rebates go by the age a person is on the LAST DAY of the tax year, not
 * the age they are today — and the global is "your age now". Someone one year
 * below a tier who has that birthday before the year ends gets the higher rebate
 * for the whole year. Say so, with what it is worth, rather than silently
 * charging them a rebate they are owed. `worth(tier)` returns the words to add,
 * or null when the higher tier changes nothing.
 */
function turningNote(age, table, worth) {
  const rb = table.rebates;
  const end = typeof table.endsOn === 'string'
    ? `${table.endsOn}, the last day of the ${table.taxYear} tax year`
    : `the last day of the ${table.taxYear} tax year`;
  for (const [tier, name] of [[rb.tertiaryFromAge, 'tertiary'], [rb.secondaryFromAge, 'secondary']]) {
    if (age < tier && age >= tier - 1) {
      const gain = worth(tier);
      if (gain === null) return null;
      return {
        tone: 'warn',
        text: `The rebates go by your age on ${end}. If you turn ${tier} on or before then, the ${name} rebate applies to this whole tax year: enter ${tier} as your age, and ${gain}.`,
      };
    }
  }
  return null;
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return 'the published table'; }
}

/** An extra ledger row for one registry figure, marked when the user moved it. */
function lawRow(id, set, fmt) {
  const rec = get(id);
  const v = value(id, set);
  const over = Array.isArray(set.overridden) && set.overridden.includes(id);
  return {
    label: rec.label,
    value: `${fmt(v)} · as of ${rec.asOf}`,
    tier: rec.tier,
    overridden: over,
    was: over ? fmt(rec.value) : null,
  };
}

function tableRow(label, rows, table) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const b of rows) { lo = Math.min(lo, b.rate); hi = Math.max(hi, b.rate); }
  return {
    label: `${label}, ${table.taxYear}`,
    value: `${rows.length} bands, ${P(lo, 0)} to ${P(hi, 0)} · from ${hostOf(table.sourceUrl)}`,
    tier: 'law',
  };
}

function bandLabel(b) {
  return b.to === null ? `above ${R(b.from)}` : `${R(b.from)} to ${R(b.to)}`;
}

function basisFor(globals, uses, taxYear, extra) {
  return basisOf(globals, uses, [['tax year', taxYear], ...(extra || [])]);
}

/* ── The calculators ────────────────────────────────────────────────────── */

const incomeTaxCalc = {
  id: 'income-tax',
  group: GROUP,
  title: 'Work out your income tax',
  question: 'How much income tax do I pay on my taxable income this tax year, and what are my average and marginal rates?',
  synonyms: ['income tax', 'PAYE', 'SARS tax', 'tax brackets', 'marginal tax rate', 'average tax rate',
    'salary tax', 'how much tax do I pay', 'tax threshold', 'rebates', 'personal income tax'],
  uses: ['age'],
  inputs: [
    { key: 'income', label: 'Taxable income', kind: 'money', dflt: 420000, step: 10000, min: 0 },
    { key: 'per', label: 'That amount is', kind: 'enum', dflt: 'year',
      options: [['year', 'a year'], ['month', 'a month (times 12)']] },
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [['income', 'Taxable income']]) || checkAge(globals.age);
    if (bad) return bad;
    // A hand-edited link can carry any string here. Anything but the two
    // periods this knows is refused: silently reading `per=fortnight` as a year
    // answered a question nobody asked while restating it as though they had.
    if (vals.per !== 'year' && vals.per !== 'month') {
      return refuse('Is that a year or a month?', `"${vals.per}" is not a period this calculator knows. Say whether the income is a year's or a month's.`);
    }
    return attempt('Income tax cannot be worked out', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData } = bundleFor(set);
      const monthly = vals.per === 'month';
      const annual = monthly ? vals.income * 12 : vals.income;
      const age = globals.age;
      const r = satax.incomeTax({ taxableIncome: annual, age, taxData });
      const band = ageBand(age, table.rebates);
      const avg = r.effectiveRate;
      const next = r.marginalRateOnNextRand;

      const rows = [];
      for (const b of table.income) {
        const top = b.to === null ? Infinity : b.to;
        const inBand = Math.max(0, Math.min(annual, top) - b.from);
        rows.push([bandLabel(b), P(b.rate, 0), R(inBand), Rc(inBand * b.rate)]);
      }
      rows.push(['Tax before rebates', '', R(annual), Rc(r.taxBeforeRebates)]);
      rows.push([`Less rebates (${r.rebateTiers.join(' + ')})`, '', '', Rc(-r.rebatesApplied)]);
      rows.push(['Tax payable', '', '', Rc(r.taxPayable)]);

      const notes = [...fallbackNote(fallback), ...libNotes(r.notes)];
      if (r.marginalRate !== next && annual > 0 && r.taxPayable > 0) {
        notes.push({ tone: 'info', text: `Your income sits in the ${P(r.marginalRate, 0)} bracket; the next rand you earn costs ${P(next, 0)} in tax, measured as tax(income + R1) minus tax(income).` });
      }
      const turning = turningNote(age, table, (tier) => {
        const older = satax.incomeTax({ taxableIncome: annual, age: tier, taxData });
        const less = r.taxPayable - older.taxPayable;
        return less > 0 ? `your tax falls by ${Rc(less)} to ${Rc(older.taxPayable)}` : null;
      });
      if (turning) notes.push(turning);

      return {
        label: `Income tax at age ${age} (${band})`,
        headline: Rc(r.taxPayable),
        unit: `a year, ${r.taxYear} tax year`,
        secondary: `${Rc(r.taxPayable / 12)} a month · average rate ${avg == null ? '—' : P(avg, 1)} · marginal rate ${P(next, 0)} on the next rand`,
        sentence: `You have a taxable income of ${R(annual)} a year${monthly ? ` (${R(vals.income)} a month, times 12)` : ''} and you are ${age}, so the ${band} rebates apply. ` +
          `On the ${r.taxYear} tables that is ${Rc(r.taxPayable)} of income tax — ${avg == null ? 'nothing' : P(avg, 1)} of your income on average, and ${P(next, 0)} on the next rand you earn.`,
        verdict: r.taxPayable === 0
          ? { tone: 'ok', text: `At or below the ${R(r.taxThreshold)} tax threshold for your age, so no income tax is payable.` }
          : null,
        notes,
        charts: annual > 0 ? [{
          type: 'split',
          caption: `Your ${R(annual)} of taxable income, split`,
          segments: [
            { label: 'Income tax', value: r.taxPayable, tone: 'warn' },
            { label: 'Left after income tax', value: annual - r.taxPayable, tone: 'accent' },
          ],
        }] : [],
        table: {
          caption: 'Show the bracket-by-bracket working',
          columns: ['Band', 'Rate', 'Income in band', 'Tax on it'],
          rows,
          finalRow: rows.length - 1,
        },
        basis: basisFor(globals, ['age'], r.taxYear, [
          ['age band', band],
          ['rebates', r.rebateTiers.join(' + ')],
          ['bracket edge', 'belongs to the lower band'],
        ]),
        assumptions: [
          tableRow('Income tax table', table.income, table),
          lawRow('tax.rebate.primary', set, R),
          lawRow('tax.rebate.secondary', set, R),
          lawRow('tax.rebate.tertiary', set, R),
        ],
        method: `Tax is the bracket formula (base plus rate times the amount above the band start) on annual taxable income, less the rebates for your age, clamped at zero — an unused rebate is never refunded. ` +
          `The rebates go by your age on the last day of the tax year, and the tiers are inclusive: the secondary rebate applies in the tax year you turn ${table.rebates.secondaryFromAge}, the tertiary in the year you turn ${table.rebates.tertiaryFromAge}. ` +
          `This uses the age you enter as that year-end age. ${SINGLE_YEAR}`,
      };
    });
  },
};

const taxOnExtraCalc = {
  id: 'tax-on-extra',
  group: GROUP,
  title: 'What tax do I pay on an extra amount?',
  question: 'If I earn an extra amount this year — a bonus, a raise, side income — how much of it goes to tax?',
  synonyms: ['bonus tax', 'tax on bonus', 'tax on a raise', 'extra income tax', 'side hustle tax',
    'overtime tax', 'marginal tax', 'how much of my bonus do I keep', 'thirteenth cheque'],
  uses: ['age'],
  inputs: [
    { key: 'income', label: 'Your taxable income before it, a year', kind: 'money', dflt: 420000, step: 10000, min: 0 },
    { key: 'extra', label: 'The extra amount', kind: 'money', dflt: 50000, step: 5000 },
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [['income', 'Taxable income'], ['extra', 'The extra amount']]) || checkAge(globals.age);
    if (bad) return bad;
    return attempt('The tax on this amount cannot be worked out', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData } = bundleFor(set);
      const { income, extra } = vals;
      const d = satax.taxDelta({ income, extra, age: globals.age, taxData });
      const saving = extra < 0;
      const shown = saving ? -d.delta : d.delta;
      const rate = d.effectiveRateOnExtra;

      const notes = [...fallbackNote(fallback)];
      // The shortcut people quote, computed only to show how far off it is.
      const shortcut = Math.round(d.statutoryMarginalRateBefore * extra * 100) / 100;
      // Only a bracket crossing or a rebate clamp makes the shortcut wrong. With
      // neither, it and the two computations agree up to the cent each rounds to,
      // and a one-cent residue explained by unused rebates was a false reason.
      const clamped = d.taxOnIncome === 0 || d.taxOnIncomePlusExtra === 0;
      if (extra !== 0 && (d.crossesBracket || clamped) && Math.abs(shortcut - d.delta) >= 0.01) {
        const why = d.crossesBracket
          ? 'the amount crosses a bracket, so it is taxed at a blend of rates'
          : 'the rebates for your age have not been used up, so part of it is not taxed at the bracket rate';
        notes.push({
          tone: 'warn',
          text: `"Times your marginal rate" (${P(d.statutoryMarginalRateBefore, 0)}) would say ${Rc(Math.abs(shortcut))} — out by ${Rc(Math.abs(shortcut - d.delta))}, because ${why}. The figure above is the full two-computation difference.`,
        });
      }
      if (d.crossesBracket) {
        notes.push({ tone: 'info', text: `Your income moves from the ${P(d.statutoryMarginalRateBefore, 0)} bracket into the ${P(d.statutoryMarginalRateAfter, 0)} bracket.` });
      }
      if (d.delta === 0 && extra > 0) {
        notes.push({ tone: 'info', text: 'No extra tax: even with this amount your income stays at or below the tax threshold for your age.' });
      }

      const rows = [
        ['Tax on your income alone', R(income), Rc(d.taxOnIncome)],
        [`Tax on income ${saving ? 'less' : 'plus'} the ${saving ? 'reduction' : 'extra'}`, R(income + extra), Rc(d.taxOnIncomePlusExtra)],
        ['The difference', R(extra), Rc(d.delta)],
      ];

      return {
        label: saving ? `Tax saved on ${R(-extra)} less income` : `Tax on the extra ${R(extra)}`,
        headline: Rc(shown),
        unit: `${saving ? 'less' : 'more'} tax for the ${d.taxYear} tax year`,
        secondary: extra === 0
          ? 'No extra amount entered, so nothing changes.'
          : saving
            ? `Your income falls by ${R(-extra)} but your tax falls by ${Rc(-d.delta)} — ${P(rate, 1)} of it`
            : `You keep ${Rc(extra - d.delta)} of it · ${P(rate, 1)} of the extra goes to tax`,
        sentence: `Your taxable income is ${R(income)} a year and you are ${globals.age}. ` +
          (saving
            ? `Earning ${R(-extra)} less would cut your ${d.taxYear} tax by ${Rc(-d.delta)}.`
            : `An extra ${R(extra)} would add ${Rc(d.delta)} to your ${d.taxYear} tax, so you keep ${Rc(extra - d.delta)}.`),
        notes,
        charts: extra > 0 ? [{
          type: 'split',
          caption: `The extra ${R(extra)}, split`,
          segments: [
            { label: 'Extra tax', value: d.delta, tone: 'warn' },
            { label: 'You keep', value: extra - d.delta, tone: 'accent' },
          ],
        }] : [],
        table: { caption: 'Show the two tax computations', columns: ['Computation', 'Taxable income', 'Tax after rebates'], rows, finalRow: 2 },
        basis: basisFor(globals, ['age'], d.taxYear, [['age band', ageBand(globals.age, table.rebates)], ['method', 'two computations, both after rebates']]),
        assumptions: [
          tableRow('Income tax table', table.income, table),
          lawRow('tax.rebate.primary', set, R),
          lawRow('tax.rebate.secondary', set, R),
          lawRow('tax.rebate.tertiary', set, R),
        ],
        method: `Tax is computed twice — on your income, then on your income with the extra — both after rebates and clamped at zero, and the difference is the answer. This is how SARS taxes a bonus. Multiplying the extra by one marginal rate is wrong whenever it crosses a bracket or the rebates. ${SINGLE_YEAR}`,
      };
    });
  },
};

const s11fCalc = {
  id: 's11f',
  group: GROUP,
  title: 'Work out the tax your retirement contributions save',
  question: 'How much of my retirement annuity or pension fund contribution can I deduct, and how much tax does it save me?',
  synonyms: ['retirement annuity tax deduction', 'RA deduction', 'section 11F', 's11F', 'pension contribution tax',
    'provident fund deduction', 'retirement fund deduction', 'tax relief on RA', 'how much can I put in an RA',
    'retirement contribution limit'],
  uses: ['age'],
  inputs: [
    { key: 'remuneration', label: 'Remuneration (salary subject to PAYE), a year', kind: 'money', dflt: 600000, step: 10000, min: 0 },
    { key: 'taxable', label: 'Taxable income before this deduction, a year', kind: 'money', dflt: 600000, step: 10000, min: 0 },
    { key: 'contributions', label: 'Your retirement fund contributions this tax year', kind: 'money', dflt: 90000, step: 5000, min: 0 },
    { key: 'carry', label: 'Unclaimed contributions carried forward from earlier years', kind: 'money', dflt: 0, step: 5000, min: 0 },
    { key: 'gain', label: 'Taxable capital gain included in taxable income', kind: 'money', dflt: 0, step: 5000, min: 0 },
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [
      ['remuneration', 'Remuneration'], ['taxable', 'Taxable income'], ['contributions', 'Contributions'],
      ['carry', 'The carried-forward amount'], ['gain', 'The capital gain'],
    ]) || checkAge(globals.age);
    if (bad) return bad;
    return attempt('The retirement contribution deduction cannot be worked out', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData } = bundleFor(set);
      const r = satax.section11FRelief({
        remuneration: vals.remuneration,
        taxableIncomeBeforeDeduction: vals.taxable,
        taxableCapitalGainIncluded: vals.gain,
        contributions: vals.contributions,
        carryForwardFromPriorYear: vals.carry,
        age: globals.age,
        taxData,
      });
      const pct = value('s11f.percentageLimit', set);
      const legLabels = {
        annualCap: 'The rand cap',
        percentageOfGreater: `${P(pct, 1)} of the greater of remuneration and taxable income`,
        incomeBeforeCapitalGain: r.thirdLegBasis === 'act'
          ? 'Taxable income before the capital gain (the Act\'s reading)'
          : `${P(pct, 1)} of taxable income before the capital gain (the tax guide's reading)`,
      };
      const rows = Object.keys(r.limits).map((k) => [legLabels[k] || k, R(r.limits[k]), k === r.bindingLimit ? 'binds' : '']);
      rows.push(['Allowable deduction this year', R(r.allowableDeduction), '']);

      const notes = [...fallbackNote(fallback), ...libNotes(r.notes)];
      if (vals.gain > 0) {
        notes.push({
          tone: 'warn',
          text: `Unresolved: the Act and the Budget tax guide word the third limit differently, and with a capital gain the two give different answers. This uses ${r.thirdLegBasis === 'act' ? 'the Act' : 'the tax guide'}'s reading — you can switch it in the assumptions.`,
        });
      }

      const carried = r.disallowedCarriedForward;
      return {
        label: 'Tax saved by the deduction',
        headline: Rc(r.taxSaving),
        unit: `a year, ${r.taxYear} tax year`,
        secondary: `Deductible ${R(r.allowableDeduction)} of ${R(r.contributionsAvailable)} · it costs you ${R(r.netCostOfContribution)} after tax · ${r.effectiveSubsidyRate == null ? '—' : P(r.effectiveSubsidyRate, 1)} comes back`,
        sentence: `You earn ${R(vals.remuneration)} in remuneration with ${R(vals.taxable)} of taxable income, you are ${globals.age}, and you contribute ${R(vals.contributions)} to retirement funds this year` +
          `${vals.carry > 0 ? `, with ${R(vals.carry)} carried forward` : ''}. ${R(r.allowableDeduction)} of it is deductible in ${r.taxYear}, which cuts your tax from ${Rc(r.taxWithoutContribution)} to ${Rc(r.taxWithContribution)}.`,
        verdict: carried > 0
          ? { tone: 'warn', text: `${R(carried)} is over this year's limit. It is not lost: it carries forward and is deducted in a later year.` }
          : r.contributionsAvailable > 0
            ? { tone: 'ok', text: `All ${R(r.contributionsAvailable)} is deductible this year.` }
            : null,
        notes,
        charts: r.contributionsAvailable > 0 ? [{
          type: 'split',
          caption: `Your ${R(r.contributionsAvailable)} of contributions: who pays for it`,
          segments: [
            { label: 'SARS, through lower tax', value: r.taxSaving, tone: 'ok' },
            { label: 'You', value: r.netCostOfContribution, tone: 'accent' },
          ],
        }] : [],
        table: { caption: 'Show the three limits', columns: ['Limit', 'Amount', ''], rows, finalRow: rows.length - 1 },
        basis: basisFor(globals, ['age'], r.taxYear, [
          ['binding limit', legLabels[r.bindingLimit] || r.bindingLimit],
          ['third limit read as', r.thirdLegBasis === 'act' ? 'the Act' : 'the tax guide'],
          ['relief', 'two computations, both after rebates'],
        ]),
        assumptions: [
          lawRow('s11f.percentageLimit', set, (v) => P(v, 1)),
          lawRow('s11f.annualCap', set, R),
          lawRow('s11f.thirdLegExcludesCapitalGain', set, (v) => (v === 1 ? 'the Act\'s reading' : 'the tax guide\'s reading')),
          tableRow('Income tax table', table.income, table),
        ],
        method: 'The deduction is the lowest of the three limits, applied to this year\'s contributions plus anything carried forward; the excess carries forward, it is not lost. ' +
          `The saving is tax without the deduction minus tax with it, both after rebates — never the deduction times a marginal rate. ${SINGLE_YEAR}`,
      };
    });
  },
};

const LUMP_PRIOR_INPUTS = [
  { key: 'priorRet', label: 'Retirement lump sums you took before', kind: 'money', dflt: 0, step: 10000, min: 0 },
  { key: 'priorWd', label: 'Pre-retirement withdrawals you took before', kind: 'money', dflt: 0, step: 10000, min: 0 },
  { key: 'priorSev', label: 'Severance benefits you received before', kind: 'money', dflt: 0, step: 10000, min: 0 },
];

const PRIOR_CHECKS = [
  ['priorRet', 'Earlier retirement lump sums'], ['priorWd', 'Earlier withdrawals'], ['priorSev', 'Earlier severance benefits'],
];

function priorsOf(vals) {
  return {
    priorRetirementLumpSums: vals.priorRet,
    priorWithdrawalLumpSums: vals.priorWd,
    priorSeveranceBenefits: vals.priorSev,
  };
}

/** The Result for either lump sum table; the table itself was chosen by the caller's lib function. */
function lumpResult({ r, lump, table, rows, set, fallback, label, tableLabel, lawId, extraNotes, sentenceLead }) {
  // taxFreePortionRemaining is what the earlier benefits left of the zero-rated
  // band BEFORE this one. What is left AFTER it is that less this lump sum:
  // quoting the first as the second told someone who had just used part of
  // the band that none of it had been touched.
  const unusedAfter = Math.max(0, r.taxFreePortionRemaining - lump);
  const aggRows = [
    ['Earlier benefits (your lifetime aggregate)', R(r.aggregateBefore), Rc(r.taxOnAggregateBefore)],
    ['Aggregate including this one', R(r.aggregateAfter), Rc(r.taxOnAggregateAfter)],
    ['Tax on this lump sum (the difference)', R(lump), Rc(r.taxPayable)],
  ];
  return {
    label,
    headline: Rc(r.taxPayable),
    unit: `once-off, ${r.taxYear} ${tableLabel}`,
    secondary: `You receive ${R(r.netCash)} · ${r.effectiveRate == null ? '—' : P(r.effectiveRate, 1)} of it goes to tax · the next rand would be taxed at ${P(r.marginalRateOnNextRand, 0)}`,
    sentence: `${sentenceLead} ${r.aggregateBefore > 0 ? `You have taken ${R(r.aggregateBefore)} in lump sums before, so it is taxed as the top slice of ${R(r.aggregateAfter)}. ` : 'You have taken no lump sums before. '}` +
      `The tax is ${Rc(r.taxPayable)} and ${R(r.netCash)} reaches you.`,
    verdict: r.taxPayable === 0 && lump > 0
      ? { tone: 'ok', text: `All of it falls in the table's tax-free band, with ${R(unusedAfter)} of that band still unused after it.` }
      : r.aggregateBefore > 0 && r.taxFreePortionRemaining === 0
        ? { tone: 'warn', text: 'Earlier lump sums have used up the whole tax-free band, so this one is taxed from the first rand.' }
        : null,
    notes: [...fallbackNote(fallback), ...extraNotes, ...libNotes(r.notes)],
    charts: lump > 0 ? [{
      type: 'split',
      caption: `The ${R(lump)} lump sum, split`,
      segments: [
        { label: 'Tax', value: r.taxPayable, tone: 'warn' },
        { label: 'Reaches you', value: r.netCash, tone: 'accent' },
      ],
    }] : [],
    table: { caption: 'Show the aggregation working', columns: ['Step', 'Amount', 'Tax on it'], rows: aggRows, finalRow: 2 },
    basis: basisFor({}, [], r.taxYear, [['table', tableLabel], ['aggregation', 'lifetime, all funds'], ['band edge', 'belongs to the lower band']]),
    assumptions: [lawRow(lawId, set, R), tableRow(tableLabel.replace(/^./, (c) => c.toUpperCase()), rows, table)],
    method: `Lump sum tax is read from a lifetime running total: tax on (all earlier benefits plus this one) minus tax on the earlier benefits alone. Earlier retirement, withdrawal and severance benefits all count, across every fund you have belonged to. Only a SARS tax directive is authoritative. ${SINGLE_YEAR}`,
  };
}

const retirementLumpCalc = {
  id: 'retirement-lump-sum-tax',
  group: GROUP,
  title: 'Work out the tax on your retirement lump sum',
  question: 'How much tax will I pay on the cash I take at retirement, counting any lump sums I have taken before?',
  synonyms: ['retirement lump sum tax', 'tax on retirement cash', 'one third cash at retirement', 'tax free lump sum',
    'retirement tax table', 'severance tax', 'retrenchment package tax', 'commutation tax', 'lump sum aggregation'],
  uses: [],
  inputs: [
    { key: 'lump', label: 'The lump sum you are taking at retirement', kind: 'money', dflt: 1000000, step: 50000, min: 0 },
    ...LUMP_PRIOR_INPUTS,
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [['lump', 'The lump sum'], ...PRIOR_CHECKS]);
    if (bad) return bad;
    return attempt('The tax on this lump sum cannot be worked out', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData } = bundleFor(set);
      const r = satax.retirementLumpSumTax({ lumpSum: vals.lump, ...priorsOf(vals), taxData });
      const extraNotes = [];
      if (r.aggregateBefore > 0) {
        const alone = satax.retirementLumpSumTax({ lumpSum: vals.lump, taxData });
        const cost = r.taxPayable - alone.taxPayable;
        extraNotes.push({ tone: 'warn', text: `Had you never taken a lump sum before, this one would cost ${Rc(alone.taxPayable)}. Your earlier benefits add ${Rc(cost)} to the tax on it.` });
      }
      return lumpResult({
        r, lump: vals.lump, table, rows: table.retirementLumpSum, set, fallback,
        label: 'Tax on your retirement lump sum',
        tableLabel: 'retirement lump sum table',
        lawId: 'lumpSum.retirement.taxFreeAmount',
        extraNotes,
        sentenceLead: `You are taking ${R(vals.lump)} in cash at retirement (or as a severance benefit).`,
      });
    });
  },
};

const withdrawalLumpCalc = {
  id: 'withdrawal-lump-sum-tax',
  group: GROUP,
  title: 'Work out the tax on cashing out your fund before retirement',
  question: 'If I resign and withdraw my pension or provident fund in cash, how much tax comes off it?',
  synonyms: ['withdrawal tax', 'resignation tax', 'cash out pension', 'cash out provident fund', 'withdrawal benefit tax',
    'leaving my job pension tax', 'preservation fund withdrawal', 'divorce pension payout tax', 'pension withdrawal'],
  uses: [],
  inputs: [
    { key: 'lump', label: 'The amount you are withdrawing', kind: 'money', dflt: 300000, step: 10000, min: 0 },
    ...LUMP_PRIOR_INPUTS,
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [['lump', 'The withdrawal'], ...PRIOR_CHECKS]);
    if (bad) return bad;
    return attempt('The tax on this withdrawal cannot be worked out', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData } = bundleFor(set);
      const r = satax.withdrawalLumpSumTax({ lumpSum: vals.lump, ...priorsOf(vals), taxData });
      // A COMPARISON between two separately named functions, never a mode flag:
      // what the same money would cost if it were left until retirement.
      const atRetirement = satax.retirementLumpSumTax({ lumpSum: vals.lump, ...priorsOf(vals), taxData });
      const extraNotes = [];
      if (vals.lump > 0) {
        const more = r.taxPayable - atRetirement.taxPayable;
        // Worded from the two numbers, not asserted: past the top band of both
        // tables they charge the same rate, and with edited tables either one
        // can be the dearer.
        const same = `The same ${R(vals.lump)} taken at retirement would cost ${Rc(atRetirement.taxPayable)}`;
        extraNotes.push(more > 0
          ? { tone: 'warn', text: `This is the withdrawal table, which is harsher than the retirement one. ${same} — ${Rc(more)} less, before counting what it would have grown to.` }
          : more === 0
            ? { tone: 'info', text: `${same}, the same as here: with your earlier benefits both tables charge this amount at the same rates.` }
            : { tone: 'info', text: `${same} — ${Rc(-more)} more than here, on the tables in use.` });
      }
      return lumpResult({
        r, lump: vals.lump, table, rows: table.withdrawalLumpSum, set, fallback,
        label: 'Tax on your withdrawal',
        tableLabel: 'withdrawal lump sum table',
        lawId: 'lumpSum.withdrawal.taxFreeAmount',
        extraNotes,
        sentenceLead: `You are withdrawing ${R(vals.lump)} from a retirement fund before retirement.`,
      });
    });
  },
};

const twoPotCalc = {
  id: 'two-pot',
  group: GROUP,
  title: 'What will a two-pot withdrawal pay out after tax?',
  question: 'If I withdraw from the savings component of my retirement fund, how much do I actually get once tax comes off?',
  synonyms: ['two pot withdrawal', 'two-pot tax', 'savings pot withdrawal', 'savings component', 'two pot system',
    'emergency withdrawal pension', 'two pot calculator', 'savings pot tax'],
  uses: ['age'],
  inputs: [
    { key: 'amount', label: 'How much you want to withdraw', kind: 'money', dflt: 30000, step: 1000, min: 0 },
    { key: 'balance', label: 'Your savings component balance', kind: 'money', dflt: 45000, step: 1000, min: 0 },
    { key: 'other', label: 'Your other taxable income this tax year', kind: 'money', dflt: 420000, step: 10000, min: 0 },
    { key: 'debt', label: 'Tax you owe SARS, if any', kind: 'money', dflt: 0, step: 1000, min: 0 },
    // Not `fee`: that key is the global EAC, and a shared link would read it as one.
    { key: 'adminFee', label: 'Fund administration fee (ask your fund)', kind: 'money', dflt: value('assumption.fundAdminFeeOnWithdrawal'), dfltFrom: 'assumption.fundAdminFeeOnWithdrawal', step: 50, min: 0 },
    { key: 'taken', label: 'Savings withdrawals already taken this tax year', kind: 'num', dflt: 0, step: 1, min: 0 },
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [
      ['amount', 'The withdrawal'], ['balance', 'The savings balance'], ['other', 'Other taxable income'],
      ['debt', 'SARS debt'], ['adminFee', 'The administration fee'], ['taken', 'Withdrawals already taken'],
    ]) || checkAge(globals.age);
    if (bad) return bad;
    if (!Number.isInteger(vals.taken) || vals.taken < 0) {
      return refuse('How many withdrawals so far?', 'Enter the number of savings withdrawals you have already taken this tax year as a whole number, 0 or more.');
    }
    return attempt('This two-pot withdrawal cannot be worked out', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData } = bundleFor(set);
      const r = satax.twoPotSavingsWithdrawal({
        withdrawalAmount: vals.amount,
        savingsComponentBalance: vals.balance,
        otherTaxableIncomeThisYear: vals.other,
        age: globals.age,
        outstandingSarsDebt: vals.debt,
        fundAdministrationFee: vals.adminFee,
        withdrawalsAlreadyTakenThisTaxYear: vals.taken,
        taxData,
      });
      // Ineligible is an answer, but not a payout: showing a net figure beside
      // "you may not" would invite planning around money the fund will not pay.
      if (!r.allowed) return refuse('The fund will refuse this withdrawal', tidy(r.refusalReason));

      const d = satax.taxDelta({ income: vals.other, extra: vals.amount, age: globals.age, taxData });
      const segments = [
        { label: 'Reaches you', value: r.netInHand, tone: 'accent' },
        { label: 'Tax (PAYE)', value: r.paye, tone: 'warn' },
      ];
      if (r.sarsDebtDeducted > 0) segments.push({ label: 'SARS debt', value: r.sarsDebtDeducted, tone: 'danger' });
      if (r.adminFeeDeducted > 0) segments.push({ label: 'Fund fee', value: r.adminFeeDeducted, tone: 'muted' });

      const extras = [];
      if (r.sarsDebtDeducted > 0) extras.push(`SARS debt ${Rc(r.sarsDebtDeducted)}`);
      if (r.adminFeeDeducted > 0) extras.push(`fund fee ${Rc(r.adminFeeDeducted)}`);

      return {
        label: 'Reaches your bank account',
        headline: Rc(r.netInHand),
        unit: `once-off, after tax, ${r.taxYear} tax year`,
        secondary: `Tax ${Rc(r.paye)} — ${P(r.effectiveTaxRate, 1)} of the withdrawal${extras.length ? ` · ${extras.join(' · ')}` : ''}`,
        sentence: `You withdraw ${R(vals.amount)} from a savings component holding ${R(vals.balance)}, on top of ${R(vals.other)} of other taxable income this tax year, and you are ${globals.age}. ` +
          `It is taxed as extra income at your own rates, with no tax-free amount: ${Rc(r.paye)} of tax, leaving ${Rc(r.netInHand)}.`,
        notes: [...fallbackNote(fallback), ...libNotes(r.notes)],
        charts: [{ type: 'split', caption: `Your ${R(vals.amount)} withdrawal, split`, segments }],
        table: {
          caption: 'Show the two tax computations',
          columns: ['Computation', 'Taxable income', 'Tax after rebates'],
          rows: [
            ['Tax on your other income alone', R(vals.other), Rc(d.taxOnIncome)],
            ['Tax with the withdrawal added', R(vals.other + vals.amount), Rc(d.taxOnIncomePlusExtra)],
            ['Tax on the withdrawal', R(vals.amount), Rc(d.delta)],
          ],
          finalRow: 2,
        },
        basis: basisFor(globals, ['age'], r.taxYear, [
          ['age band', ageBand(globals.age, table.rebates)],
          ['method', 'annual-payment directive (two computations)'],
          ['tax-free amount', 'none'],
        ]),
        assumptions: [
          lawRow('twoPot.minimumWithdrawal', set, R),
          lawRow('twoPot.withdrawalsPerTaxYear', set, (v) => String(v)),
          tableRow('Income tax table', table.income, table),
        ],
        method: 'Taxed by the annual-payment (bonus) directive method on the ordinary income tax table: tax on your other income plus the withdrawal, minus tax on your other income alone, both after rebates. ' +
          `No retirement-table rates and no tax-free slice apply. Any SARS debt comes off next, then the fund's fee. ${SINGLE_YEAR}`,
      };
    });
  },
};

const deMinimisCalc = {
  id: 'de-minimis',
  group: GROUP,
  title: 'Can I take my whole retirement fund in cash?',
  question: 'Is my retirement fund small enough to take all of it in cash instead of buying an annuity — and if not, how much can I take?',
  synonyms: ['de minimis', 'take it all in cash', 'small retirement fund', 'commute my pension', 'full commutation',
    'must I buy an annuity', 'one third rule', 'cash out at retirement', 'living annuity commutation', 'small pot'],
  uses: [],
  inputs: [
    { key: 'interest', label: 'Your retirement fund value (the whole retirement interest)', kind: 'money', dflt: 300000, step: 10000, min: 0 },
    { key: 'vested', label: 'Of which: vested provident fund rights', kind: 'money', dflt: 0, step: 10000, min: 0 },
    { key: 'la', label: 'A living annuity you want to commute (0 if none)', kind: 'money', dflt: 0, step: 10000, min: 0 },
    ...LUMP_PRIOR_INPUTS,
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [
      ['interest', 'The retirement fund value'], ['vested', 'Vested provident rights'], ['la', 'The living annuity balance'],
      ...PRIOR_CHECKS,
    ]);
    if (bad) return bad;
    return attempt('The cash-at-retirement check cannot be done', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData } = bundleFor(set);
      const r = satax.deMinimisAnnuitisationCheck({
        retirementInterest: vals.interest,
        vestedProvidentRights: vals.vested,
        // 0 means none. Anything else reaches the lib as typed, so a negative
        // balance from a hand-edited link is refused rather than read as none.
        livingAnnuityBalance: vals.la === 0 ? null : vals.la,
        ...priorsOf(vals),
        taxData,
      });
      const full = r.fullCashAllowed;
      const notes = [...fallbackNote(fallback)];
      if (r.livingAnnuityFullyCommutable !== null) {
        notes.push({
          tone: r.livingAnnuityFullyCommutable ? 'info' : 'warn',
          text: `Your ${R(vals.la)} living annuity is ${r.livingAnnuityFullyCommutable ? 'at or below' : 'above'} the ${R(r.livingAnnuityCommutationThreshold)} threshold, so it ${r.livingAnnuityFullyCommutable ? 'may' : 'may not'} be commuted in full.`,
        });
      }
      notes.push(...libNotes(r.notes));

      return {
        label: full ? 'Yes — you can take all of it in cash' : 'No — the most you can take in cash is',
        // Cents, not whole rands: this is a legal MAXIMUM, and whole rands can
        // round it up past what the law allows.
        headline: Rc(r.maxLumpSum),
        unit: `in cash, once-off, ${r.taxYear} rules`,
        secondary: full
          ? `Tax on it ${Rc(r.taxOnMaxLumpSum)} on the retirement table, so ${Rc(r.maxLumpSum - r.taxOnMaxLumpSum)} reaches you`
          : `${Rc(r.minimumToAnnuitise)} must buy an annuity · tax on the cash ${Rc(r.taxOnMaxLumpSum)}`,
        sentence: `Your retirement fund is worth ${R(vals.interest)}${vals.vested > 0 ? `, of which ${R(vals.vested)} is vested provident rights` : ''}. ` +
          (full
            ? `That is at or below the ${R(r.deMinimisThreshold)} de minimis for ${r.taxYear}, so you may take it all in cash; the tax on it is ${Rc(r.taxOnMaxLumpSum)}.`
            : `That is above the ${R(r.deMinimisThreshold)} de minimis for ${r.taxYear}, so at most ${Rc(r.maxLumpSum)} may be taken in cash and ${Rc(r.minimumToAnnuitise)} must buy an annuity.`),
        verdict: full
          ? { tone: 'ok', text: `At or below the ${R(r.deMinimisThreshold)} de minimis: the whole fund may be commuted. Fully commutable does not mean tax free.` }
          : { tone: 'warn', text: `Above the ${R(r.deMinimisThreshold)} de minimis: at most ${P(r.maxCashFraction, 1)} in cash${vals.vested > 0 ? ', plus your vested provident rights' : ''}; the rest must buy an annuity.` },
        notes,
        charts: vals.interest > 0 ? [{
          type: 'split',
          caption: `Your ${R(vals.interest)} fund at retirement`,
          segments: full
            ? [
              { label: 'Tax on the cash', value: r.taxOnMaxLumpSum, tone: 'warn' },
              { label: 'Cash that reaches you', value: r.maxLumpSum - r.taxOnMaxLumpSum, tone: 'accent' },
            ]
            : [
              { label: 'Most you can take in cash', value: r.maxLumpSum, tone: 'accent' },
              { label: 'Must buy an annuity', value: r.minimumToAnnuitise, tone: 'muted' },
            ],
        }] : [],
        basis: basisFor({}, [], r.taxYear, [
          ['de minimis', R(r.deMinimisThreshold)],
          ['cash fraction above it', P(r.maxCashFraction, 1)],
          ['tax on the cash', 'retirement lump sum table, aggregated'],
        ]),
        assumptions: [
          lawRow('retirement.deMinimisThreshold', set, R),
          lawRow('retirement.maxCashFraction', set, (v) => P(v, 2)),
          lawRow('livingAnnuity.commutationThreshold', set, R),
          lawRow('lumpSum.retirement.taxFreeAmount', set, R),
          tableRow('Retirement lump sum table', table.retirementLumpSum, table),
        ],
        method: 'A retirement interest at or below the de minimis (equal counts) may be taken wholly in cash. Above it, the cash is capped at the cash fraction of the interest, with vested provident rights fully commutable on top. ' +
          `The cash is taxed on the retirement lump sum table against your lifetime aggregate. The whole interest is treated under one rule, so a fund split into two-pot components is approximated. ${SINGLE_YEAR}`,
      };
    });
  },
};

const cgtOnSaleCalc = {
  id: 'cgt-on-sale',
  group: GROUP,
  title: 'What capital gains tax do I pay when I sell?',
  question: 'If I sell an asset for this much, having paid this much for it, what capital gains tax do I owe this year — and does the primary residence exclusion apply?',
  synonyms: ['capital gains tax', 'CGT', 'CGT on selling a house', 'CGT on shares', 'inclusion rate', 'annual exclusion', 'base cost', 'primary residence exclusion',
    'tax when I sell', 'capital gain calculator'],
  uses: ['age'],
  inputs: [
    { key: 'proceeds', label: 'Selling price', kind: 'money', dflt: 3000000, step: 50000, min: 0 },
    { key: 'sellingCosts', label: 'Costs of selling: agent\'s commission incl. VAT, compliance certificates', kind: 'money', dflt: 172500, step: 5000, min: 0 },
    { key: 'baseCost', label: 'What you paid, including transfer duty and transfer costs', kind: 'money', dflt: 2000000, step: 50000, min: 0 },
    { key: 'improvements', label: 'Capital improvements, not maintenance', kind: 'money', dflt: 0, step: 10000, min: 0 },
    { key: 'primaryResidence', label: 'This was my primary residence', kind: 'bool', dflt: false },
    { key: 'exclusionUsed', label: 'Annual CGT exclusion already used this tax year', kind: 'money', dflt: 0, step: 5000, min: 0 },
    { key: 'income', label: 'Your other taxable income this year', kind: 'money', dflt: 600000, step: 10000, min: 0 },
  ],
  compute(vals, globals, ctx) {
    const bad = checkAmounts(vals, [
      ['proceeds', 'The selling price'], ['sellingCosts', 'The selling costs'], ['baseCost', 'The base cost'],
      ['improvements', 'The improvements'], ['exclusionUsed', 'The exclusion already used'], ['income', 'Taxable income'],
    ]) || checkAge(globals.age);
    if (bad) return bad;
    if (typeof vals.primaryResidence !== 'boolean') {
      return refuse('Was this your primary residence?', 'Say whether the asset was your primary residence; the answer changes the question, so it is not assumed.');
    }
    // Refused BEFORE the lib is asked, with the sibling-project reason: the
    // owner-occupied question (the gain exclusion, the proceeds threshold, the
    // two-hectare limit, the part-letting apportionment) is a different engine.
    return attempt('This calculator does not answer a primary residence', () => {
      const { set, fallback } = activeSet(ctx);
      const { table, taxData, propertyTaxData } = propertyBundleFor(set);
      const inclusion = value('cgt.inclusionRateIndividual', set);
      const exclusion = value('cgt.annualExclusion', set);
      // The exclusion is per taxpayer per year: what is left after other
      // disposals is the share this sale may use.
      const exclusionShare = exclusion > 0 ? Math.max(0, Math.min(1, (exclusion - vals.exclusionUsed) / exclusion)) : 0;
      const taxpayer = { basis: 'tables', taxableIncome: vals.income, age: globals.age };
      const r = saleCgt({
        proceedsCents: toCents(vals.proceeds), sellingCostsCents: toCents(vals.sellingCosts), baseCostCents: toCents(vals.baseCost),
        improvementsCents: toCents(vals.improvements), exclusionShare, primaryResidence: vals.primaryResidence,
        taxpayer, cpiFactor: 1, taxData, propertyTaxData,
      });
      const loss = r.capitalGainCents < 0;
      const gain = r.capitalGainCents;
      const notes = [...fallbackNote(fallback)];

      // The shortcut people quote — marginal rate x the included gain —
      // computed only to show how far off it is when the gain crosses a bracket.
      let shortcutNote = null;
      if (!loss && r.includedGainCents > 0) {
        const d = satax.taxDelta({ income: vals.income, extra: 1000, age: globals.age, taxData });
        const shortcutCents = Math.round(r.includedGainCents * d.effectiveRateOnExtra);
        if (Math.abs(shortcutCents - r.taxCents) >= 1) {
          shortcutNote = { tone: 'warn', text: `"Marginal rate times the included gain" (${P(d.effectiveRateOnExtra, 0)} x ${RfromCents(r.includedGainCents)}) would say ${RcFromCents(shortcutCents)} — out by ${RcFromCents(Math.abs(shortcutCents - r.taxCents))}, because the included gain is taxed on top of your income by the two-computation difference and ${shortcutCents > r.taxCents ? 'part of it falls in a lower bracket' : 'part of it climbs into a higher bracket'}.` };
        }
      }
      if (shortcutNote) notes.push(shortcutNote);
      notes.push({ tone: 'info', text: `The primary residence exclusion of ${R(value('cgt.primaryResidenceGainExclusion', set))} is on the GAIN, not the price, and only for a home you lived in; this card refuses one by name, because the owner-occupied question belongs to the sibling buy-vs-rent project.` });
      notes.push({ tone: 'info', text: `The ${R(exclusion)} annual exclusion is per taxpayer per year, shared with every other disposal this year; you entered ${R(vals.exclusionUsed)} already used, so ${R(exclusion * exclusionShare)} was available here.` });
      notes.push({ tone: 'info', text: 'Base cost includes transfer duty, transfer costs and capital improvements — not maintenance, not bond interest, not bond costs.' });
      notes.push(...libNotes(r.notes));

      const rows = [
        ['Selling price', R(vals.proceeds)],
        ['Less selling costs', R(-vals.sellingCosts)],
        ['Less base cost', R(-vals.baseCost)],
        ['Less improvements', R(-vals.improvements)],
        [loss ? 'Capital loss' : 'Capital gain', RfromCents(gain)],
        ['Less annual exclusion applied', RfromCents(-r.annualExclusionAppliedCents)],
        ['Net gain', RfromCents(r.netGainCents)],
        [`Included at ${P(inclusion, 0)}`, RfromCents(r.includedGainCents)],
        ['Tax on the included gain, on top of your income', RcFromCents(r.taxCents)],
        ['Effective rate on the whole gain', r.effectiveRateOnGain == null ? '—' : P(r.effectiveRateOnGain, 2)],
      ];

      const excludedCents = r.netGainCents - r.includedGainCents;
      const segments = loss || gain <= 0 ? [] : [
        { label: 'Annual exclusion', value: r.annualExclusionAppliedCents / 100, tone: 'ok' },
        { label: `Excluded (${P(1 - inclusion, 0)} of the net gain)`, value: excludedCents / 100, tone: 'muted' },
        { label: 'Included, kept after tax', value: (r.includedGainCents - r.taxCents) / 100, tone: 'accent' },
        { label: 'Tax', value: r.taxCents / 100, tone: 'warn' },
      ].filter((s) => s.value > 0);

      return {
        label: loss ? 'No capital gains tax: this sale is a capital loss' : 'Capital gains tax on this sale',
        headline: RcFromCents(r.taxCents),
        unit: `this tax year, ${table.taxYear}, on top of tax on your other income`,
        secondary: loss
          ? `An assessed capital loss of ${RfromCents(r.assessedCapitalLossCents)} carries forward against future gains; it is never refunded`
          : `${r.effectiveRateOnGain == null ? '—' : P(r.effectiveRateOnGain, 1)} of the ${RfromCents(gain)} gain · the included ${RfromCents(r.includedGainCents)} is taxed with your income by the two-computation difference`,
        sentence: `You sell for ${R(vals.proceeds)} with ${R(vals.sellingCosts)} of selling costs, having paid ${R(vals.baseCost)}${vals.improvements > 0 ? ` and spent ${R(vals.improvements)} on improvements` : ''}, on ${R(vals.income)} of other taxable income at age ${globals.age}. ` +
          (loss
            ? `That is a capital loss of ${RfromCents(-gain)}: no tax, and the loss is carried forward.`
            : `The gain is ${RfromCents(gain)}; after the exclusion and the ${P(inclusion, 0)} inclusion, ${RfromCents(r.includedGainCents)} is added to your income and the tax on it is ${RcFromCents(r.taxCents)}.`),
        verdict: loss
          ? { tone: 'ok', text: 'A loss is an assessed capital loss carried forward; it is not a refund and this card never shows a negative tax.' }
          : r.taxCents === 0
            ? { tone: 'ok', text: 'No tax: the gain sits inside the exclusion available to you, or your income plus the included gain stays under the tax threshold.' }
            : null,
        notes,
        charts: segments.length >= 2 ? [{ type: 'split', caption: `The ${RfromCents(gain)} gain, split`, segments }] : [],
        table: { caption: 'Show the derivation line by line', columns: ['Step', 'Amount'], rows, finalRow: rows.length - 2 },
        basis: basisFor(globals, ['age'], table.taxYear, [
          ['age band', ageBand(globals.age, table.rebates)],
          ['inclusion', P(inclusion, 0)],
          ['exclusion used here', R(exclusion * exclusionShare)],
          ['primary residence', 'no — refused by name'],
          ['method', 'two computations, both after rebates'],
        ]),
        assumptions: [
          lawRow('cgt.inclusionRateIndividual', set, (v) => P(v, 0)),
          lawRow('cgt.annualExclusion', set, R),
          lawRow('cgt.primaryResidenceGainExclusion', set, R),
          tableRow('Income tax table', table.income, table),
        ],
        method: 'Gain = proceeds less selling costs less base cost less improvements; less the share of the annual exclusion still available to you; times the inclusion rate; then tax(income + included gain) minus tax(income) on this year\'s table with your age\'s rebates, so the rate is a blend when the gain crosses a bracket. A loss is carried forward, never refunded. ' +
          `Nothing is projected and no primary residence is answered. ${SINGLE_YEAR}`,
      };
    });
  },
};

export const CALCULATORS = [
  incomeTaxCalc,
  taxOnExtraCalc,
  s11fCalc,
  retirementLumpCalc,
  withdrawalLumpCalc,
  twoPotCalc,
  deMinimisCalc,
  cgtOnSaleCalc,
];
