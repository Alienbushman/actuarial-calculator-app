// Tests for the assumptions registry.
//
// Three kinds of test here, and they are testing different things:
//
//   1. The GOLDEN cases in test/golden/assumptions.json, each of which pins a
//      figure to a primary source. These fail when a number drifts away from
//      the gazette it came from.
//   2. STRUCTURAL tests of house rule 2: every figure carries a source, an
//      as-of stamp, a confidence and a tier, and every figure is editable.
//      These fail when a new record is added carelessly.
//   3. PROPERTY tests of the things that have no external expected value -
//      that the hash is stable and sensitive, that the registry is frozen,
//      that a refusal actually refuses.
//
// What is deliberately NOT here is a golden whose expected value was read off
// a run of the module. A hash digest is the tempting case; it is handled by
// pinning the published FNV-1a vectors and the documented canonical string
// instead, so the expectation is a statement about an algorithm rather than a
// photograph of an implementation.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as A from '../src/lib/assumptions.js';
import { perPeriod } from '../src/lib/rates.js';
import { bracketTaxCents } from '../src/lib/satax.js';

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = join(here, '..', 'src', 'lib', 'assumptions.js');
const GOLDEN = JSON.parse(readFileSync(join(here, 'golden', 'assumptions.json'), 'utf8'));

// The functions a golden may name: the module's exports, plus two wrappers
// that read a duty table out of the registry and hand it to satax's bracket
// engine. They exist so a hand-derived duty can be pinned against the table
// as shipped without the golden having to restate the rows.
const FNS = {
  ...A,
  transferDutyCents: (taxYear, value) => bracketTaxCents(A.taxTable(taxYear).transferDuty, value),
  priorTransferDutyCents: (dutyYear, value) => bracketTaxCents(A.TRANSFER_DUTY_PRIOR_TABLES[dutyYear].rows, value),
};

// ---------------------------------------------------------------------------
// House rule 1: src/lib is pure.
// ---------------------------------------------------------------------------

test('the module reaches for no clock, no storage, no randomness and no I/O', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  const banned = [
    /\bdocument\b/,
    /\bwindow\b/,
    /\blocalStorage\b/,
    /\bsessionStorage\b/,
    /\bfetch\s*\(/,
    /new\s+Date\b/,
    /\bDate\s*\./,
    /Math\s*\.\s*random/,
    /\bprocess\s*\./,
    /\brequire\s*\(/,
    /\bXMLHttpRequest\b/,
  ];
  for (const pattern of banned) {
    assert.equal(pattern.test(src), false, `src/lib/assumptions.js matches ${pattern}`);
  }
});

// ---------------------------------------------------------------------------
// The golden cases.
// ---------------------------------------------------------------------------

function pickPath(value, pick) {
  if (pick === undefined) return value;
  // A string path splits on dots; an array is taken verbatim, because some
  // registry ids contain dots themselves ('assumption.inflation').
  const segments = Array.isArray(pick) ? pick : String(pick).split('.');
  let node = value;
  for (const segment of segments) {
    assert.notEqual(node, undefined, `path ran out at "${segment}"`);
    node = node[segment];
  }
  return node;
}

function compare(actual, expected, tol, where) {
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    // Subset comparison: a record has more fields than a golden should have to
    // restate, and restating them all would make every note edit a test edit.
    for (const key of Object.keys(expected)) {
      compare(actual[key], expected[key], tol, `${where}.${key}`);
    }
    return;
  }
  if (typeof expected === 'number') {
    assert.equal(typeof actual, 'number', `${where}: expected a number, got ${typeof actual}`);
    if (tol === 0) assert.equal(actual, expected, where);
    else assert.ok(Math.abs(actual - expected) <= tol, `${where}: ${actual} is not within ${tol} of ${expected}`);
    return;
  }
  assert.deepEqual(actual, expected, where);
}

test('every golden case names a source that is not self-referential', () => {
  const selfReferential = /our output|this code|the app|observed/i;
  for (const c of GOLDEN.cases) {
    assert.ok(typeof c.source === 'string' && c.source.length > 30, `${c.id}: needs a real source`);
    assert.equal(selfReferential.test(c.source), false, `${c.id}: source cites a run of the module rather than a source`);
    assert.ok(typeof c.note === 'string' && c.note.length > 10, `${c.id}: needs a note`);
    assert.ok(typeof c.unit === 'string', `${c.id}: needs a unit`);
    assert.equal(typeof FNS[c.fn], 'function', `${c.id}: ${c.fn} is not exported`);
  }
});

test('golden ids are unique', () => {
  const ids = GOLDEN.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
});

for (const c of GOLDEN.cases) {
  test(`golden: ${c.id}`, () => {
    const fn = FNS[c.fn];
    if (c.expect && typeof c.expect === 'object' && typeof c.expect.throws === 'string') {
      assert.throws(
        () => fn(...c.args),
        (err) => {
          assert.equal(err.name, c.expect.throws, `${c.id}: wrong error type`);
          assert.ok(
            new RegExp(c.expect.messageMatches).test(err.message),
            `${c.id}: message "${err.message}" does not match /${c.expect.messageMatches}/`
          );
          // Rule 3: a refusal must carry something the UI can render.
          assert.ok(err.message.length > 20, `${c.id}: refusal must explain itself in plain English`);
          return true;
        }
      );
      return;
    }
    compare(pickPath(fn(...c.args), c.pick), c.expect, c.tol ?? 0, c.id);
  });
}

// ---------------------------------------------------------------------------
// House rule 2, structurally.
// ---------------------------------------------------------------------------

test('validate() passes on the shipped registry and counts all three tiers', () => {
  const report = A.validate();
  assert.equal(report.ok, true);
  assert.equal(report.records, A.ASSUMPTIONS.length);
  assert.ok(report.byTier.law > 0);
  assert.ok(report.byTier.statistic > 0);
  assert.ok(report.byTier.assumption > 0);
  assert.equal(report.byTier.law + report.byTier.statistic + report.byTier.assumption, A.ASSUMPTIONS.length);
});

test('every record carries the eleven fields rule 2 requires, and is editable', () => {
  const required = ['id', 'label', 'value', 'unit', 'asOf', 'sourceUrl', 'confidence', 'tier', 'note', 'editable', 'min', 'max'];
  for (const r of A.ASSUMPTIONS) {
    for (const key of required) {
      assert.ok(Object.prototype.hasOwnProperty.call(r, key), `${r.id} is missing ${key}`);
    }
    assert.equal(r.editable, true, `${r.id} must be editable`);
    assert.match(r.asOf, /^\d{4}-\d{2}-\d{2}$/, `${r.id} needs an as-of stamp`);
    assert.ok(A.TIERS.includes(r.tier));
    assert.ok(A.CONFIDENCES.includes(r.confidence));
    assert.ok(A.UNITS.includes(r.unit), `${r.id} has unit ${r.unit}`);
    assert.ok(r.min <= r.value && r.value <= r.max, `${r.id} default sits outside its own range`);
  }
});

test('ids are unique', () => {
  const ids = A.ASSUMPTIONS.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('a sourced figure links the instrument; an assumption links nothing at all', () => {
  for (const r of A.ASSUMPTIONS) {
    if (r.tier === 'assumption') {
      assert.equal(r.sourceUrl, null, `${r.id} is an assumption and must not carry a link`);
      assert.equal(r.confidence, 'unverified', `${r.id} is an assumption and must be unverified`);
      assert.match(r.note, /no source exists/i, `${r.id} must say in plain words that no source exists`);
    } else {
      assert.match(r.sourceUrl, /^https:\/\//, `${r.id} needs a link to its source`);
    }
  }
});

test('a statistic records when it is next published, because that is when it goes stale', () => {
  const stats = A.byTier('statistic');
  assert.ok(stats.length >= 3);
  for (const r of stats) {
    assert.equal(typeof r.nextRelease, 'string', `${r.id} needs a next-release stamp`);
    assert.ok(r.nextRelease.length > 3, `${r.id} next-release stamp is empty`);
  }
  // The one figure with a hard published expiry: the July 2026 CPI print is
  // superseded by the August print on 23 September 2026, per the same release.
  assert.equal(A.get('inflation.cpiLatest').nextRelease, '2026-09-23');
});

test('every annual rate declares its compounding basis, so nothing can divide an effective rate by twelve', () => {
  for (const r of A.ASSUMPTIONS) {
    if (r.unit !== 'rate-per-year') continue;
    assert.ok(['effective', 'nominal'].includes(r.rateBasis), `${r.id} has no declared basis`);
    if (r.rateBasis === 'nominal') {
      assert.ok(Number.isInteger(r.compoundsPerYear), `${r.id} is nominal and needs compoundsPerYear`);
    }
  }
  // The trap made concrete: 10.5% nominal compounded monthly divides by 12 to
  // 0.875% a month; 9% effective does not divide, it takes a twelfth root.
  assert.equal(perPeriod(A.taggedRate('rates.prime'), 12), 0.105 / 12);
  const monthlyOnEffective = perPeriod(A.taggedRate('assumption.nominalReturn'), 12);
  assert.ok(Math.abs(monthlyOnEffective - (Math.pow(1.09, 1 / 12) - 1)) < 1e-15);
  assert.ok(monthlyOnEffective < 0.09 / 12, 'a twelfth root must come in under a twelfth');
});

test('a withdrawal rate is unusable without a frequency and a timing, so it carries both', () => {
  const withdrawalRates = A.ASSUMPTIONS.filter((r) => r.unit === 'withdrawal-rate');
  assert.ok(withdrawalRates.length >= 2);
  for (const r of withdrawalRates) {
    assert.equal(typeof r.convention.frequency, 'string', `${r.id} needs a payment frequency`);
    assert.ok(['advance', 'arrear'].includes(r.convention.timing), `${r.id} needs an explicit timing`);
  }
});

// ---------------------------------------------------------------------------
// The three tiers have to be distinguishable, and the assumptions have to be
// visibly the weakest thing on the page.
// ---------------------------------------------------------------------------

test('the tax tables, the statutory limits and the guesses are in different tiers', () => {
  assert.equal(A.get('tax.rebate.primary').tier, 'law');
  assert.equal(A.get('livingAnnuity.minPct').tier, 'law');
  assert.equal(A.get('reg28.foreign').tier, 'law');
  assert.equal(A.get('inflation.cpiLatest').tier, 'statistic');
  assert.equal(A.get('rates.repo').tier, 'statistic');
  assert.equal(A.get('assumption.nominalReturn').tier, 'assumption');
  assert.equal(A.get('assumption.volatility').tier, 'assumption');
  assert.equal(A.get('assumption.typicalDrawdown').tier, 'assumption');
});

test('volatility is registered as the unsourced assumption it is, and says sigma is the less knowable one', () => {
  const sigma = A.get('assumption.volatility');
  assert.equal(sigma.tier, 'assumption');
  assert.equal(sigma.confidence, 'unverified');
  assert.equal(sigma.sourceUrl, null);
  assert.ok(sigma.value > 0, 'a Monte Carlo with sigma zero is a straight line pretending to be a distribution');
  assert.match(sigma.note, /less knowable/i);
  // The scale is declared, because a simulator working in log space must
  // convert rather than substitute.
  assert.match(sigma.note, /annual effective/i);
});

test('typical drawdown ships as an assumption, defaulted conservatively, inside the regulated band', () => {
  const typical = A.get('assumption.typicalDrawdown');
  const min = A.value('livingAnnuity.minPct');
  const max = A.value('livingAnnuity.maxPct');
  assert.equal(typical.tier, 'assumption');
  assert.equal(typical.sourceUrl, null);
  assert.ok(typical.value >= min, 'a default below the regulated minimum could not legally be drawn');
  assert.ok(typical.value < max, 'the maximum is legal and ruinous; it is not a default');
  // Conservative means well under the reported industry average of roughly
  // 6.6%, and under the imported 5% rule of thumb too.
  assert.ok(typical.value <= 0.05, 'the default must be conservative, not average');
  assert.equal(typical.min, min);
  assert.equal(typical.max, max);
  assert.match(typical.note, /no regulated or official value/i);
});

test('the three-way inflation disagreement resolves to one default with the other two as anchors', () => {
  const chosen = A.globalDefault('inflation');
  assert.equal(chosen.id, 'assumption.inflation');
  assert.equal(chosen.value, 0.045);

  // Exactly one record may claim to be the default for a quantity.
  const claimants = A.ASSUMPTIONS.filter((r) => r.globalDefaultFor === 'inflation');
  assert.equal(claimants.length, 1);

  // The other two are visible, resolvable, and genuinely different figures.
  assert.deepEqual(chosen.anchors, ['inflation.cpiLatest', 'inflation.sarbTargetPoint']);
  const anchorValues = chosen.anchors.map((id) => A.value(id));
  assert.deepEqual(anchorValues, [0.043, 0.03]);
  assert.equal(new Set([chosen.value, ...anchorValues]).size, 3);

  // Why one default rather than three: over twenty years the two extremes
  // deflate the same amount to answers that differ by more than a quarter.
  const spread = Math.pow(1 + 0.045, 20) / Math.pow(1 + 0.03, 20);
  assert.ok(spread > 1.25, `two calculators picking differently would diverge by ${spread}`);
});

test('the EAC components add up to the headline total, to the cent', () => {
  const parts = [
    'assumption.eac.investmentManagement',
    'assumption.eac.advice',
    'assumption.eac.administration',
    'assumption.eac.other',
  ].map((id) => A.value(id));
  // Rates are non-terminating in binary, so compare at basis-point scale as
  // integers rather than with a tolerance nobody can justify.
  const sumBp = parts.reduce((acc, p) => acc + Math.round(p * 1e6), 0);
  assert.equal(sumBp, Math.round(A.value('assumption.eac.total') * 1e6));
});

// ---------------------------------------------------------------------------
// Refusals. Rule 3: refuse rather than guess.
// ---------------------------------------------------------------------------

test('an unknown id is refused, not answered with undefined', () => {
  assert.throws(() => A.get('assumption.doesNotExist'), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.match(e.message, /There is no assumption called/);
    assert.equal(e.detail.id, 'assumption.doesNotExist');
    return true;
  });
  assert.throws(() => A.value('nope'), /There is no assumption called/);
  assert.throws(() => A.byTier('vibes'), /is not one of the three tiers/);
});

test('a non-rate record refuses to be treated as an annual rate', () => {
  assert.throws(() => A.taggedRate('tfsa.lifetimeLimit'), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.match(e.message, /not an annual rate/);
    return true;
  });
});

test('validate() collects every problem rather than stopping at the first', () => {
  const broken = [
    { ...A.get('assumption.nominalReturn'), sourceUrl: 'https://example.org/x', confidence: 'verified' },
    { ...A.get('tax.rebate.primary'), sourceUrl: null },
    { ...A.get('livingAnnuity.minPct'), editable: false },
  ];
  assert.throws(() => A.validate(broken, {}), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.ok(e.detail.problems.length >= 4, `expected several problems, got ${e.detail.problems.length}`);
    assert.ok(e.detail.problems.some((p) => /must be editable/.test(p)));
    assert.ok(e.detail.problems.some((p) => /sourceUrl null/.test(p)));
    assert.ok(e.detail.problems.some((p) => /https/.test(p)));
    return true;
  });
});

test('validate() catches a tax table whose base amounts no longer chain', () => {
  const table = A.taxTable('2026/27');
  const doctored = {
    '2026/27': {
      ...table,
      income: [
        { from: 0, to: 245100, base: 0, rate: 0.18 },
        // 44118 is what 18% of 245100 actually comes to; 44000 is what a
        // careless edit looks like.
        { from: 245100, to: 383100, base: 44000, rate: 0.26 },
        { from: 383100, to: null, base: 79998, rate: 0.31 },
      ],
    },
  };
  assert.throws(() => A.validate([], doctored), (e) => {
    assert.ok(e.detail.problems.some((p) => /does not chain/.test(p)), e.detail.problems.join('; '));
    return true;
  });
});

test('validate() catches a rebate edited without its threshold', () => {
  const table = A.taxTable('2026/27');
  const doctored = {
    '2026/27': { ...table, rebates: { ...table.rebates, primary: 20000 } },
  };
  assert.throws(() => A.validate([], doctored), (e) => {
    assert.ok(e.detail.problems.some((p) => /threshold under65/.test(p)), e.detail.problems.join('; '));
    return true;
  });
});

test('validate() refuses two global defaults for one quantity', () => {
  const two = [
    A.get('assumption.inflation'),
    { ...A.get('assumption.nominalReturn'), id: 'assumption.otherInflation', globalDefaultFor: 'inflation' },
  ];
  assert.throws(() => A.validate(two, {}), (e) => {
    assert.ok(e.detail.problems.some((p) => /has 2 global defaults/.test(p)), e.detail.problems.join('; '));
    return true;
  });
});

test('validate() refuses an anchor that points at nothing', () => {
  const dangling = [{ ...A.get('assumption.inflation'), anchors: ['inflation.doesNotExist'] }];
  assert.throws(() => A.validate(dangling, {}), (e) => {
    assert.ok(e.detail.problems.some((p) => /is not in the registry/.test(p)), e.detail.problems.join('; '));
    return true;
  });
});

// ---------------------------------------------------------------------------
// Overrides.
// ---------------------------------------------------------------------------

test('an override replaces one value and leaves every other default alone', () => {
  const set = A.withOverrides({ 'assumption.nominalReturn': 0.06 });
  assert.equal(A.value('assumption.nominalReturn', set), 0.06);
  assert.equal(A.value('assumption.inflation', set), 0.045);
  assert.deepEqual(set.overridden, ['assumption.nominalReturn']);
  // The registry itself is untouched: a set is a view, not an edit.
  assert.equal(A.value('assumption.nominalReturn'), 0.09);
  assert.equal(A.get('assumption.nominalReturn').value, 0.09);
});

test('a set carries a value for every registered figure, so nothing falls back silently', () => {
  const set = A.withOverrides();
  assert.equal(Object.keys(set.values).length, A.ASSUMPTIONS.length);
  for (const r of A.ASSUMPTIONS) assert.equal(set.values[r.id], r.value);
  assert.deepEqual(set.overridden, []);
});

test('an out-of-range edit is refused rather than clamped', () => {
  assert.throws(() => A.withOverrides({ 'assumption.eac.total': 0.5 }), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.match(e.message, /must be between 0 and 0\.1/);
    assert.equal(e.detail.given, 0.5);
    return true;
  });
});

test('a figure the law fixes admits no other value, and says which law', () => {
  assert.throws(() => A.withOverrides({ 'retirement.maxCashFraction': 0.5 }), (e) => {
    assert.match(e.message, /is fixed at 0\.3333333333333333 by law/);
    assert.match(e.message, /two-pot retirement component/);
    return true;
  });
  // The same value is not an edit, so it is accepted rather than refused on a
  // technicality.
  const set = A.withOverrides({ 'retirement.maxCashFraction': 1 / 3 });
  assert.equal(A.value('retirement.maxCashFraction', set), 1 / 3);
});

test('a non-numeric or unknown override is refused', () => {
  assert.throws(() => A.withOverrides({ 'assumption.inflation': '4.5%' }), /must be a finite number/);
  assert.throws(() => A.withOverrides({ 'assumption.inflation': NaN }), /must be a finite number/);
  assert.throws(() => A.withOverrides({ 'not.a.record': 1 }), /There is no assumption called/);
  assert.throws(() => A.withOverrides(null), /object of id to value/);
  assert.throws(() => A.withOverrides({}, { taxYear: '2019/20' }), /No tax table is stored/);
});

test('the registry and every set are frozen', () => {
  assert.ok(Object.isFrozen(A.ASSUMPTIONS));
  assert.ok(Object.isFrozen(A.ASSUMPTIONS[0]));
  assert.ok(Object.isFrozen(A.TAX_TABLES['2026/27'].income[0]));
  assert.throws(() => { A.ASSUMPTIONS[0].value = 1; }, TypeError);
  assert.throws(() => { A.INCOME_TAX_BRACKETS_2026_27[0].rate = 0.2; }, TypeError);
  const set = A.withOverrides();
  assert.ok(Object.isFrozen(set));
  assert.throws(() => { set.values['assumption.inflation'] = 0.9; }, TypeError);
});

// ---------------------------------------------------------------------------
// The active hash.
// ---------------------------------------------------------------------------

test('the hash is stable across calls and independent of key order', () => {
  assert.equal(A.activeHash(A.withOverrides()), A.activeHash(A.withOverrides()));
  assert.equal(A.activeHash({ a: 1, b: 2 }), A.activeHash({ b: 2, a: 1 }));
  assert.match(A.activeHash(A.withOverrides()), /^av3-[0-9a-z]{7}$/);
});

test('the hash moves when any active value moves, and comes back when it is restored', () => {
  const base = A.activeHash(A.withOverrides());
  const changed = A.activeHash(A.withOverrides({ 'assumption.inflation': 0.03 }));
  assert.notEqual(base, changed);
  // Overriding a figure with its own default is not a change to the basis of a
  // run, so it must not look like one on a reconciliation.
  const restored = A.activeHash(A.withOverrides({ 'assumption.inflation': 0.045 }));
  assert.equal(restored, base);
});

test('the hash covers the tax tables too, so a corrected bracket is visible on an unchanged scenario', () => {
  const set = A.withOverrides();
  const doctored = {
    values: set.values,
    tables: {
      '2026/27': {
        ...A.taxTable('2026/27'),
        income: [{ from: 0, to: 245100, base: 0, rate: 0.19 }],
      },
    },
  };
  assert.notEqual(A.activeHash(set), A.activeHash(doctored));
  assert.match(A.canonicalActiveString(set), /\|t\|/);
});

test('a tiny hash difference is not enough - two different sets never share a canonical string', () => {
  const a = A.canonicalActiveString(A.withOverrides({ 'assumption.inflation': 0.03 }));
  const b = A.canonicalActiveString(A.withOverrides({ 'assumption.inflation': 0.031 }));
  assert.notEqual(a, b);
  assert.ok(a.includes('assumption.inflation=0.03;'));
});

test('activeHash refuses a non-object rather than hashing nothing', () => {
  assert.throws(() => A.activeHash(null), /needs a set of values/);
  assert.throws(() => A.activeHash('av3|y=|a=1'), /needs a set of values/);
  assert.throws(() => A.fnv1a32(42), /hashes a string/);
});

// ---------------------------------------------------------------------------
// The tax tables.
// ---------------------------------------------------------------------------

test('bracket rows are contiguous, so a boundary income has exactly one home', () => {
  const table = A.taxTable('2026/27');
  for (const [name, rows] of [
    ['income', table.income],
    ['retirement', table.retirementLumpSum],
    ['withdrawal', table.withdrawalLumpSum],
  ]) {
    assert.equal(rows[0].from, 0, `${name}: the first row must start at zero`);
    for (let k = 0; k < rows.length - 1; k++) {
      assert.equal(rows[k].to, rows[k + 1].from, `${name}: gap or overlap at row ${k}`);
      assert.ok(rows[k].to !== null, `${name}: only the last row may be open`);
    }
    assert.equal(rows[rows.length - 1].to, null, `${name}: the last row must be open-ended`);
  }
});

test('base amounts chain exactly, in integer cents, on all three tables', () => {
  const table = A.taxTable('2026/27');
  for (const [name, rows] of [
    ['income', table.income],
    ['retirement', table.retirementLumpSum],
    ['withdrawal', table.withdrawalLumpSum],
  ]) {
    for (let k = 0; k < rows.length - 1; k++) {
      const derivedCents = Math.round(rows[k].base * 100 + rows[k].rate * (rows[k].to - rows[k].from) * 100);
      const statedCents = Math.round(rows[k + 1].base * 100);
      assert.equal(derivedCents, statedCents, `${name} row ${k + 1}`);
    }
  }
});

test('the thresholds equal the cumulative rebates over the first bracket rate', () => {
  const t = A.taxTable('2026/27');
  const r = t.rebates;
  assert.equal(Math.round((r.primary / 0.18) * 100), Math.round(t.thresholds.under65 * 100));
  assert.equal(Math.round(((r.primary + r.secondary) / 0.18) * 100), Math.round(t.thresholds.age65to74 * 100));
  assert.equal(Math.round(((r.primary + r.secondary + r.tertiary) / 0.18) * 100), Math.round(t.thresholds.age75plus * 100));
});

test('the retirement and withdrawal tables are different tables with different tax-free amounts', () => {
  // Conflating them overstates a resignation payout by up to R99,000 of tax,
  // which is why they are two exports and not one function with a mode flag.
  assert.equal(A.taxTable('2026/27').retirementLumpSum[0].to, 550000);
  assert.equal(A.taxTable('2026/27').withdrawalLumpSum[0].to, 27500);
  assert.equal(A.value('lumpSum.retirement.taxFreeAmount'), 550000);
  assert.equal(A.value('lumpSum.withdrawal.taxFreeAmount'), 27500);
  assert.notEqual(
    A.RETIREMENT_LUMP_SUM_TABLE_2026_27[1].to,
    A.WITHDRAWAL_LUMP_SUM_TABLE_2026_27[1].to
  );
});

test('the open top bracket is null rather than Infinity, so a table survives a round trip through JSON', () => {
  const rows = A.INCOME_TAX_BRACKETS_2026_27;
  assert.equal(rows[rows.length - 1].to, null);
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows);
});

// ---------------------------------------------------------------------------
// Figures the review corrections specifically call out.
// ---------------------------------------------------------------------------

test('the living annuity band records that it is an anniversary test, not a monthly one', () => {
  const min = A.get('livingAnnuity.minPct');
  assert.match(min.note, /anniversary/i);
  assert.match(min.note, /net of costs/i);
  assert.match(A.get('livingAnnuity.maxPct').note, /not a sustainable one/i);
  // The legacy band exists, because hardcoding 2.5/17.5 gives an older
  // annuitant the wrong legal minimum.
  assert.equal(A.value('livingAnnuity.legacyMinPct'), 0.05);
  assert.equal(A.value('livingAnnuity.legacyMaxPct'), 0.20);
});

test('the fee record says to net annually and then convert, never the other way round', () => {
  const eac = A.get('assumption.eac.total');
  assert.equal(eac.unit, 'fee-per-year');
  assert.match(eac.note, /netOfFee/);
  assert.match(eac.note, /annually/i);
});

test('an escalation record writes its index convention down where it cannot be missed', () => {
  for (const id of ['assumption.incomeEscalation', 'assumption.contributionEscalation']) {
    const r = A.get(id);
    assert.match(r.note, /\(1\+g\)\^\(t-1\)/);
    assert.equal(r.indexConvention, 'payment t = P*(1+g)^(t-1), t from 1');
  }
  // Escalation is not inflation: a pension at 75% of CPI is neither nominal
  // nor real, and the registry carries the figure that makes that concrete.
  assert.equal(A.value('assumption.pensionEscalationShareOfCpi'), 0.75);
  assert.match(A.get('assumption.incomeEscalation').note, /\(1\+i\)\/\(1\+e\)-1/);
});

test('the inferred Regulation 28 foreign limit is marked inferred, not verified', () => {
  const foreign = A.get('reg28.foreign');
  assert.equal(foreign.value, 0.45);
  assert.equal(foreign.confidence, 'inferred');
  assert.match(foreign.note, /INFERRED/);
  // Crypto is prohibited outright and the field proves it by refusing.
  assert.equal(A.value('reg28.crypto'), 0);
  assert.equal(A.get('reg28.crypto').min, A.get('reg28.crypto').max);
});

test('the stale figures are labelled stale rather than quietly dropped', () => {
  assert.equal(A.get('s11f.annualCapPrior').confidence, 'stale');
  assert.equal(A.value('s11f.annualCapPrior'), 350000);
  assert.equal(A.get('tfsa.annualLimitPrior').confidence, 'stale');
  assert.equal(A.get('rates.sarsOfficialRate').confidence, 'stale');
  assert.equal(A.get('rates.prime').confidence, 'unverified');
  // They are kept because a multi-year projection must use the figure that
  // applied in each year, not the current one everywhere.
  assert.notEqual(A.value('s11f.annualCap'), A.value('s11f.annualCapPrior'));
  assert.notEqual(A.value('tfsa.annualLimit'), A.value('tfsa.annualLimitPrior'));
});

test('the seeded generator has a seed and the simulation has a path count', () => {
  // House rule 1: randomness comes from a seeded generator, so the seed is
  // part of the basis of a run and belongs in the hash with everything else.
  assert.equal(A.get('assumption.monteCarloSeed').unit, 'seed');
  assert.ok(Number.isInteger(A.value('assumption.monteCarloSeed')));
  assert.ok(A.value('assumption.monteCarloPaths') >= 1000);
  const withSeed = A.activeHash(A.withOverrides());
  const withOther = A.activeHash(A.withOverrides({ 'assumption.monteCarloSeed': 1 }));
  assert.notEqual(withSeed, withOther);
});

// ---------------------------------------------------------------------------
// Regressions. Each test below fails against the code as it stood before the
// fix beside it, and the comment says what the old code did rather than what
// the new code does.
// ---------------------------------------------------------------------------

test('the hash covers the tax YEAR, so two years never share one stamp', () => {
  // Under av1 the year was absent from the canonical string: two sets pinning
  // different years produced byte-identical strings and one digest, while a
  // consumer resolving taxTable(set.taxYear, set.tables) computed two
  // different answers under that one stamp.
  const t = A.taxTable('2026/27');
  const twoYear = { '2026/27': t, '2027/28': { ...t, taxYear: '2027/28' } };
  const a = A.withOverrides({}, { taxYear: '2026/27', tables: twoYear });
  const b = A.withOverrides({}, { taxYear: '2027/28', tables: twoYear });
  assert.equal(a.taxYear, '2026/27');
  assert.equal(b.taxYear, '2027/28');
  assert.notEqual(A.canonicalActiveString(a), A.canonicalActiveString(b));
  assert.notEqual(A.activeHash(a), A.activeHash(b));
  assert.match(A.canonicalActiveString(a), /^av3\|y=2026\/27\|/);
  // The prefix moved with the format, as the function's own contract requires.
  assert.match(A.activeHash(a), /^av3-/);
});

test('the hash covers the rebate age gates and the thresholds, not just the rebate amounts', () => {
  // serializeTables emitted primary,secondary,tertiary and nothing else from
  // the rebates block, so moving secondaryFromAge from 65 to 66 - worth R9,765
  // of tax to a 65-year-old - left the digest untouched. The thresholds block
  // was omitted whole.
  const t = A.taxTable('2026/27');
  const set = A.withOverrides();
  const ageGateMoved = {
    values: set.values,
    tables: { '2026/27': { ...t, rebates: { ...t.rebates, secondaryFromAge: 66 } } },
  };
  const thresholdsDoctored = {
    values: set.values,
    tables: { '2026/27': { ...t, thresholds: { under65: 1, age65to74: 2, age75plus: 3 } } },
  };
  assert.notEqual(A.activeHash(set), A.activeHash(ageGateMoved));
  assert.notEqual(A.activeHash(set), A.activeHash(thresholdsDoctored));
  // A field nobody thought to name is covered too, because the keys are
  // enumerated rather than listed.
  const newField = {
    values: set.values,
    tables: { '2026/27': { ...t, rebates: { ...t.rebates, quaternaryFromAge: 85 } } },
  };
  assert.notEqual(A.activeHash(set), A.activeHash(newField));
});

test('an override of a rebate reaches the table the calculation reads', () => {
  // The rebate lived twice: as a record (which withOverrides accepted and
  // activeHash covered) and inside the table (which satax.js computes with).
  // Overriding the record used to change the stamp and no answer at all.
  const set = A.withOverrides({ 'tax.rebate.primary': 25000 });
  assert.equal(A.value('tax.rebate.primary', set), 25000);
  assert.equal(set.tables['2026/27'].rebates.primary, 25000);
  // The threshold is not an independent fact, so it follows the rebate into
  // both copies rather than being left on 99000.
  const derivedThreshold = 25000 / 0.18;
  assert.equal(A.value('tax.threshold.under65', set), derivedThreshold);
  assert.equal(set.tables['2026/27'].thresholds.under65, derivedThreshold);
  assert.deepEqual(set.overridden, ['tax.rebate.primary']);
  assert.deepEqual(set.derived, ['tax.threshold.age65to74', 'tax.threshold.age75plus', 'tax.threshold.under65']);
  // The registry and the shipped tables are untouched: a set is still a view.
  assert.equal(A.TAX_TABLES['2026/27'].rebates.primary, 17820);
  assert.equal(A.withOverrides().tables, A.TAX_TABLES);
});

test('a lump sum tax-free amount moves the band boundary and re-chains the bases in cents', () => {
  const set = A.withOverrides({ 'lumpSum.retirement.taxFreeAmount': 600000 });
  const rows = set.tables['2026/27'].retirementLumpSum;
  assert.equal(rows[0].to, 600000);
  assert.equal(rows[1].from, 600000);
  // Bases chain off the moved boundary rather than keeping the gazetted ones:
  // 0.18 x (770000 - 600000) = 30600, then 30600 + 0.27 x 385000 = 134550.
  assert.strictEqual(Math.round(rows[2].base * 100), 3060000);
  assert.strictEqual(Math.round(rows[3].base * 100), 13455000);
  // ...and the table it produced is one validate() accepts.
  assert.equal(A.validate(A.ASSUMPTIONS.map((r) => ({ ...r, value: set.values[r.id] })), set.tables).ok, true);
});

test('an edit that cannot be pushed into the table is refused, not applied to the record alone', () => {
  assert.throws(() => A.withOverrides({ 'lumpSum.retirement.taxFreeAmount': 900000 }), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.match(e.message, /cannot be pushed into the 2026\/27 table/);
    assert.equal(e.detail.mustBeBelow, 770000);
    return true;
  });
  // A threshold is a pure function of the rebates, so editing it alone is
  // meaningless and is refused rather than accepted and ignored.
  assert.throws(() => A.withOverrides({ 'tax.threshold.under65': 120000 }), (e) => {
    assert.match(e.message, /not an independent figure/);
    return true;
  });
  // Edited together with the rebate it follows from, it is accepted.
  const ok = A.withOverrides({ 'tax.rebate.primary': 18000, 'tax.threshold.under65': 100000 });
  assert.equal(ok.tables['2026/27'].thresholds.under65, 100000);
});

test('validate() refuses a record that disagrees with the table the answer is computed from', () => {
  const t = A.taxTable('2026/27');
  const doctored = {
    '2026/27': {
      ...t,
      rebates: { ...t.rebates, primary: 20000 },
      // Re-derived so the threshold identity still holds and the ONLY problem
      // left is the record/table disagreement.
      thresholds: { ...t.thresholds, under65: 20000 / 0.18 },
    },
  };
  assert.throws(() => A.validate(A.ASSUMPTIONS, doctored), (e) => {
    assert.ok(
      e.detail.problems.some((p) => /record "tax\.rebate\.primary" says 17820 but the table says 20000/.test(p)),
      e.detail.problems.join('; ')
    );
    return true;
  });
});

test('validate() refuses a convention token nothing can resolve', () => {
  const base = { ...A.get('assumption.typicalDrawdown'), bandFrom: undefined };
  const badTiming = [{ ...base, id: 'x.timing', convention: { frequency: 'monthly', timing: 'immediate' } }];
  const badFrequency = [{ ...base, id: 'x.frequency', convention: { frequency: 'fortnightly', timing: 'advance' } }];
  assert.throws(() => A.validate(badTiming, {}), (e) => {
    assert.ok(e.detail.problems.some((p) => /convention\.timing "immediate"/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  assert.throws(() => A.validate(badFrequency, {}), (e) => {
    assert.ok(e.detail.problems.some((p) => /convention\.frequency "fortnightly"/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  // The shipped tokens are the ones tvm.js and drawdown.js actually compare
  // against, which is the whole point of checking them.
  assert.ok(A.TIMINGS.includes(A.get('assumption.typicalDrawdown').convention.timing));
  assert.equal(A.PAYMENT_FREQUENCIES[A.get('assumption.typicalDrawdown').convention.frequency], 12);
});

test('validate() anchors a bracket table at zero, not just to the row before it', () => {
  const t = A.taxTable('2026/27');
  // 99999 + 0.18 x 245100 = 144117 exactly, so this table chains perfectly and
  // still charges R99,999 of tax on an income of zero.
  const lifted = {
    '2026/27': {
      ...t,
      income: [
        { from: 0, to: 245100, base: 99999, rate: 0.18 },
        { from: 245100, to: null, base: 144117, rate: 0.26 },
      ],
    },
  };
  assert.throws(() => A.validate([], lifted), (e) => {
    assert.ok(e.detail.problems.some((p) => /row 0: base 99999 must be 0/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  const shifted = {
    '2026/27': { ...t, income: [{ from: 1, to: 245100, base: 0, rate: 0.18 }, { from: 245100, to: null, base: 44118, rate: 0.26 }] },
  };
  assert.throws(() => A.validate([], shifted), (e) => {
    assert.ok(e.detail.problems.some((p) => /row 0: from 1 must be 0/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  const regressive = {
    '2026/27': { ...t, income: [{ from: 0, to: 100000, base: 0, rate: 0.4 }, { from: 100000, to: null, base: 40000, rate: 0.18 }] },
  };
  assert.throws(() => A.validate([], regressive), (e) => {
    assert.ok(e.detail.problems.some((p) => /marginal rates do not decrease/.test(p)), e.detail.problems.join('; '));
    return true;
  });
});

test('validate() refuses a compounding frequency rates.js cannot use', () => {
  // compoundsPerYear 0 passed Number.isInteger, so validate() called the
  // registry ok and the refusal arrived later as a RangeError out of rates.js,
  // with no detail and no registry context.
  const zero = [{
    ...A.get('rates.prime'),
    id: 'x.zero',
    tier: 'assumption',
    sourceUrl: null,
    confidence: 'unverified',
    note: `No source exists for this figure. ${'x'.repeat(60)}`,
    compoundsPerYear: 0,
  }];
  assert.throws(() => A.validate(zero, {}), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.ok(e.detail.problems.some((p) => /positive whole number of periods/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  const negative = [{ ...zero[0], id: 'x.negative', compoundsPerYear: -12 }];
  assert.throws(() => A.validate(negative, {}), /break the sourcing rule/);
});

test('the inflation default does not call itself a blend of two figures it sits above', () => {
  const note = A.get('assumption.inflation').note;
  const print = A.value('inflation.cpiLatest');
  const target = A.value('inflation.sarbTargetPoint');
  const chosen = A.value('assumption.inflation');
  // Every convex combination of 4.3% and 3% lies in [0.03, 0.043]. 4.5% does
  // not, so the note may not describe it as a blend of them.
  assert.ok(chosen > Math.max(print, target), `${chosen} is meant to sit above both anchors`);
  assert.equal(chosen >= Math.min(print, target) && chosen <= Math.max(print, target), false);
  // The old note read "4.5% is a blend of the two". The note may now only
  // deny the word, never claim it.
  assert.doesNotMatch(note, /\bis a blend\b/i);
  assert.match(note, /NOT A BLEND/);
});

test('the typical drawdown is bounded BY the regulated band, not by a copy of it', () => {
  const typical = A.get('assumption.typicalDrawdown');
  assert.deepEqual(typical.bandFrom, ['livingAnnuity.minPct', 'livingAnnuity.maxPct']);
  // Editing the band out from under the default used to leave a default
  // drawdown above the legal maximum with nothing anywhere refusing.
  assert.throws(() => A.withOverrides({ 'livingAnnuity.maxPct': 0.03 }), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.match(e.message, /outside the 0\.025 to 0\.03 band/);
    assert.equal(e.detail.id, 'assumption.typicalDrawdown');
    return true;
  });
  // Moved together, they are accepted.
  const both = A.withOverrides({ 'livingAnnuity.maxPct': 0.03, 'assumption.typicalDrawdown': 0.03 });
  assert.equal(A.value('assumption.typicalDrawdown', both), 0.03);
  // And a registry whose literal bounds have drifted off the band is refused.
  const drifted = A.ASSUMPTIONS.map((r) => (r.id === 'livingAnnuity.maxPct' ? { ...r, value: 0.2 } : r));
  assert.throws(() => A.validate(drifted, {}), (e) => {
    assert.ok(e.detail.problems.some((p) => /max 0\.175 is not livingAnnuity\.maxPct's 0\.2/.test(p)), e.detail.problems.join('; '));
    return true;
  });
});

// ---------------------------------------------------------------------------
// Second-pass regressions. A linked record describes ONE tax year; a table
// describes the year it is keyed by. The first pass treated the two as one
// fact, which held only while 2026/27 was the only year there was.
// ---------------------------------------------------------------------------

// A second year shaped like a real one - rebates and a retirement tax-free
// amount that differ from 2026/27's - so the fixture can see what a byte-for-
// byte clone of 2026/27 cannot. ILLUSTRATIVE figures, not a gazette: nothing
// here claims to be the 2027/28 table. Everything derived is re-derivable by
// hand: thresholds 18500/0.18, (18500+10100)/0.18, (18500+10100+3370)/0.18;
// bases 0.18 x (840000-600000) = 43200 and 43200 + 0.27 x (1260000-840000) = 156600.
function genuineSecondYear() {
  const t = A.taxTable('2026/27');
  const y2728 = {
    ...t,
    taxYear: '2027/28',
    startsOn: '2027-03-01',
    endsOn: '2028-02-29',
    rebates: { ...t.rebates, primary: 18500, secondary: 10100, tertiary: 3370 },
    thresholds: { under65: 18500 / 0.18, age65to74: 28600 / 0.18, age75plus: 31970 / 0.18 },
    retirementLumpSum: [
      { from: 0, to: 600000, base: 0, rate: 0 },
      { from: 600000, to: 840000, base: 0, rate: 0.18 },
      { from: 840000, to: 1260000, base: 43200, rate: 0.27 },
      { from: 1260000, to: null, base: 156600, rate: 0.36 },
    ],
  };
  return { t, y2728, tables: { '2026/27': t, '2027/28': y2728 } };
}

const REBATE_AND_THRESHOLD_IDS_2027_28 = [
  'lumpSum.retirement.taxFreeAmount',
  'tax.rebate.primary',
  'tax.rebate.secondary',
  'tax.rebate.tertiary',
  'tax.threshold.age65to74',
  'tax.threshold.age75plus',
  'tax.threshold.under65',
];

test('a set pinned to another year computes from that year\'s published table, untouched', () => {
  // The first pass pushed the 2026/27 record DEFAULTS into whichever year was
  // active, with nothing typed and overridden = derived = []: primary 17820
  // over a published 18500, tax-free 550000 over 600000. R200,000 at age 40
  // then cost 0.18 x 200000 - 17820 = 18180 instead of 36000 - 18500 = 17500.
  const { y2728, tables } = genuineSecondYear();
  const set = A.withOverrides({}, { taxYear: '2027/28', tables });
  assert.equal(set.tables, tables, 'nothing was typed, so the supplied tables come back as supplied');
  assert.equal(set.tables['2027/28'], y2728);
  assert.equal(set.tables['2027/28'].rebates.primary, 18500);
  assert.equal(set.tables['2027/28'].retirementLumpSum[0].to, 600000);
  // The set shows the figures the answer is computed from, not the registry's
  // 2026/27 defaults beside a table that says otherwise...
  assert.equal(A.value('tax.rebate.primary', set), 18500);
  assert.equal(A.value('tax.rebate.secondary', set), 10100);
  assert.equal(A.value('lumpSum.retirement.taxFreeAmount', set), 600000);
  assert.equal(A.value('tax.threshold.under65', set), 18500 / 0.18);
  // ...a figure the two years share is just the shared figure...
  assert.equal(A.value('lumpSum.withdrawal.taxFreeAmount', set), 27500);
  // ...and the set says which values came off the table rather than the registry.
  assert.deepEqual(set.overridden, []);
  assert.deepEqual(set.derived, []);
  assert.deepEqual(set.fromTable, REBATE_AND_THRESHOLD_IDS_2027_28);
  // In the records' own year the two agree, so there is nothing to report.
  const home = A.withOverrides({}, { tables });
  assert.deepEqual(home.fromTable, []);
  assert.equal(home.tables, tables);
  assert.deepEqual(A.withOverrides().fromTable, []);
});

test('a typed edit in another year lands in THAT year\'s table, and its thresholds follow that year\'s rebates', () => {
  const { tables } = genuineSecondYear();
  const set = A.withOverrides({ 'tax.rebate.primary': 20000 }, { taxYear: '2027/28', tables });
  const t = set.tables['2027/28'];
  assert.equal(t.rebates.primary, 20000, 'the typed figure is the user\'s figure for the year being computed');
  // The first pass also pushed the 2026/27 secondary (9765) over the published 10100.
  assert.equal(t.rebates.secondary, 10100);
  assert.equal(t.thresholds.age65to74, (20000 + 10100) / 0.18);
  assert.equal(A.value('tax.threshold.age65to74', set), (20000 + 10100) / 0.18);
  assert.deepEqual(set.overridden, ['tax.rebate.primary']);
  assert.deepEqual(set.derived, ['tax.threshold.age65to74', 'tax.threshold.age75plus', 'tax.threshold.under65']);
  assert.deepEqual(set.fromTable, ['lumpSum.retirement.taxFreeAmount', 'tax.rebate.secondary', 'tax.rebate.tertiary']);
  // The other year in the same set is left exactly as supplied.
  assert.equal(set.tables['2026/27'], tables['2026/27']);
});

test('validate() holds each record to its own year\'s table and accepts a genuine second year', () => {
  // The cross-check ran over EVERY year against records stamped 2026/27, so a
  // well-formed second year was refused with seven problems starting
  // '2027/28: record "tax.rebate.primary" says 17820 but the table says 18500'.
  const { tables } = genuineSecondYear();
  assert.equal(A.validate(A.ASSUMPTIONS, tables).ok, true);

  // The record is still held to its OWN year...
  const t = tables['2026/27'];
  const wrongHomeYear = {
    ...tables,
    '2026/27': { ...t, rebates: { ...t.rebates, primary: 20000 }, thresholds: { ...t.thresholds, under65: 20000 / 0.18 } },
  };
  assert.throws(() => A.validate(A.ASSUMPTIONS, wrongHomeYear), (e) => {
    const p = e.detail.problems;
    assert.ok(p.some((x) => /^2026\/27: record "tax\.rebate\.primary" says 17820 but the table says 20000/.test(x)), p.join('; '));
    assert.ok(!p.some((x) => /^2027\/28: record/.test(x)), `a second year was compared with 2026/27 records: ${p.join('; ')}`);
    return true;
  });

  // ...which it can only be if it says what its year is.
  const yearless = A.ASSUMPTIONS.map((r) => {
    if (r.id !== 'tax.rebate.primary') return r;
    const { taxYear, ...rest } = r;
    return rest;
  });
  assert.throws(() => A.validate(yearless), (e) => {
    assert.ok(e.detail.problems.some((x) => /tax\.rebate\.primary: is also stored inside the tax tables, so it must say which taxYear/.test(x)),
      e.detail.problems.join('; '));
    return true;
  });
  const misspelt = A.ASSUMPTIONS.map((r) => (r.id === 'tax.rebate.primary' ? { ...r, taxYear: '2026-27' } : r));
  assert.throws(() => A.validate(misspelt), (e) => {
    assert.ok(e.detail.problems.some((x) => /taxYear "2026-27" is not a tax year/.test(x)), e.detail.problems.join('; '));
    return true;
  });
  // Every linked record ships with the year it was read for.
  for (const id of REBATE_AND_THRESHOLD_IDS_2027_28.concat('lumpSum.withdrawal.taxFreeAmount')) {
    assert.equal(A.get(id).taxYear, '2026/27', id);
  }
});

test('a derived threshold is held to its own record\'s range, as a typed one already was', () => {
  // withOverrides({'tax.rebate.primary': 200000}) was accepted - 200000 is the
  // rebate record's own max - and handed the set tax.threshold.under65 =
  // 200000 / 0.18 = 1111111.11, above that record's max of 1000000.
  assert.throws(() => A.withOverrides({ 'tax.rebate.primary': 200000 }), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.equal(e.detail.id, 'tax.threshold.under65');
    assert.equal(e.detail.max, 1000000);
    assert.equal(e.detail.source, 'derived');
    assert.deepEqual(e.detail.from, ['tax.rebate.primary']);
    assert.match(e.message, /outside its range of 0 to 1000000/);
    assert.match(e.message, /Nobody typed it/);
    return true;
  });
  // The same number typed directly was already refused; the two routes now agree.
  assert.throws(() => A.withOverrides({ 'tax.threshold.under65': 1111111 }), /must be between 0 and 1000000/);
  // Inside the range it is accepted: (150000 + 9765 + 3249) / 0.18 = 905633.33.
  const ok = A.withOverrides({ 'tax.rebate.primary': 150000 });
  for (const id of ['tax.threshold.under65', 'tax.threshold.age65to74', 'tax.threshold.age75plus']) {
    assert.ok(A.value(id, ok) <= A.get(id).max, id);
  }
  // A figure read off a supplied table is held to the same range, rather than
  // carried into the set unremarked.
  const { tables } = genuineSecondYear();
  const y = tables['2027/28'];
  const outlandish = { ...tables, '2027/28': { ...y, rebates: { ...y.rebates, primary: 250000 } } };
  assert.throws(() => A.withOverrides({}, { taxYear: '2027/28', tables: outlandish }), (e) => {
    assert.equal(e.detail.id, 'tax.rebate.primary');
    assert.equal(e.detail.source, 'table');
    assert.match(e.message, /read from the 2027\/28 table/);
    return true;
  });
});

test('a threshold typed to the cent is kept as typed, not swapped for the identity\'s float', () => {
  // It used to come back as 99000 while still listed in `overridden`: a number
  // the user did not type, shown as though they had.
  const set = A.withOverrides({ 'tax.threshold.under65': 99000.004 });
  assert.equal(A.value('tax.threshold.under65', set), 99000.004);
  assert.equal(set.tables['2026/27'].thresholds.under65, 99000.004);
  assert.deepEqual(set.overridden, ['tax.threshold.under65']);
  assert.deepEqual(set.derived, []);
  // One cent off the identity is still not agreement.
  assert.throws(() => A.withOverrides({ 'tax.threshold.under65': 99000.01 }), /not an independent figure/);
});

test('a legally widened band widens the room for the default drawdown inside it', () => {
  // The record's own min/max are the SHIPPED band, and the typed value was
  // checked against them before the active band was: widening maxPct to 0.20
  // still refused a 0.18 default with "must be between 0.025 and 0.175".
  const wide = A.withOverrides({ 'livingAnnuity.maxPct': 0.20, 'assumption.typicalDrawdown': 0.18 });
  assert.equal(A.value('assumption.typicalDrawdown', wide), 0.18);
  // Key order is irrelevant: the band is read once every edit is in.
  const reversed = A.withOverrides({ 'assumption.typicalDrawdown': 0.18, 'livingAnnuity.maxPct': 0.20 });
  assert.equal(A.activeHash(reversed), A.activeHash(wide));
  // Without the widening, 0.18 is still refused - by the band it would breach.
  assert.throws(() => A.withOverrides({ 'assumption.typicalDrawdown': 0.18 }), (e) => {
    assert.match(e.message, /outside the 0\.025 to 0\.175 band/);
    assert.match(e.message, /must be between 0\.025 and 0\.175/);
    assert.equal(e.detail.max, 0.175);
    return true;
  });
  // A band narrowed from below binds too.
  assert.throws(() => A.withOverrides({ 'livingAnnuity.minPct': 0.05 }), /outside the 0\.05 to 0\.175 band/);
});

test('the inflation floor risk.js requires is registered, as a property of the model with no source', () => {
  // risk.js refuses to simulate without an explicit inflationFloor and nothing
  // in the registry supplied one.
  const floor = A.get('assumption.inflationFloor');
  assert.equal(floor.tier, 'assumption');
  assert.equal(floor.confidence, 'unverified');
  assert.equal(floor.sourceUrl, null);
  assert.equal(floor.value, -0.20);
  assert.equal(floor.unit, 'rate-per-year');
  assert.equal(floor.rateBasis, 'effective');
  assert.match(floor.note, /worst annual deflation the Monte Carlo may draw/i);
  assert.match(floor.note, /no source exists/i);
  assert.match(floor.note, /property of the model rather than of the world/i);
  // A lower bound on inflation: positive would forecast that prices cannot
  // fall, and -100% zeroes the price index.
  assert.ok(floor.max <= 0 && floor.min > -1 && floor.min <= floor.value && floor.value <= floor.max);
  assert.throws(() => A.withOverrides({ 'assumption.inflationFloor': 0.01 }), /must be between/);
  assert.throws(() => A.withOverrides({ 'assumption.inflationFloor': -1 }), /must be between/);
  const edited = A.withOverrides({ 'assumption.inflationFloor': -0.1 });
  assert.equal(A.value('assumption.inflationFloor', edited), -0.1);
  // The clamp level changes a Monte Carlo result, so it is in the stamp.
  assert.notEqual(A.activeHash(edited), A.activeHash(A.withOverrides()));
  assert.equal(A.taggedRate('assumption.inflationFloor').basis ?? 'effective', 'effective');
});

// ---------------------------------------------------------------------------
// The investment section, added 2026-09-12: every record the research brief
// verified, the transfer-duty table and its dated prior, the banded fee
// schedules, and the design-only settings. The pins below were generated from
// the research file itself, so a value that drifts from what was read fails
// against the reading rather than against a run of the module.
// ---------------------------------------------------------------------------

// id -> [value, tier, confidence, asOf, sourceUrl] as the research brief recorded them.
const RESEARCH_PINS = {
  "cgt.inclusionRateIndividual": [
    0.4,
    "law",
    "verified",
    "2016-03-01",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-Gen02-Guide-for-Tax-Rates-Duties-Levies.pdf"
  ],
  "cgt.maxEffectiveRateIndividual": [
    0.18,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "cgt.annualExclusion": [
    50000,
    "law",
    "inferred",
    "2026-03-01",
    "https://www.sars.gov.za/tax-rates/income-tax/capital-gains-tax-cgt/"
  ],
  "cgt.annualExclusionPrior": [
    40000,
    "law",
    "stale",
    "2016-03-01",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-Gen02-Guide-for-Tax-Rates-Duties-Levies.pdf"
  ],
  "cgt.annualExclusionYearOfDeath": [
    440000,
    "law",
    "inferred",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "cgt.annualExclusionYearOfDeathPrior": [
    300000,
    "law",
    "stale",
    "2016-03-01",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-Gen02-Guide-for-Tax-Rates-Duties-Levies.pdf"
  ],
  "cgt.primaryResidenceGainExclusion": [
    3000000,
    "law",
    "inferred",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "cgt.primaryResidenceGainExclusionPrior": [
    2000000,
    "law",
    "stale",
    "2012-03-01",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-CGT02-ABC-Guide-on-CGT-for-Individuals.pdf"
  ],
  "cgt.primaryResidenceProceedsThreshold": [
    2000000,
    "law",
    "inferred",
    "2026-03-20",
    "https://www.sars.gov.za/types-of-tax/capital-gains-tax/transactions-between-connected-persons/primary-residence/"
  ],
  "cgt.smallBusinessExclusion": [
    2700000,
    "law",
    "inferred",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "cgt.smallBusinessMarketValueCap": [
    15000000,
    "law",
    "inferred",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "cgt.retirementBenefitsExcluded": [
    1,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "cgt.longTermPolicyPaymentsExcluded": [
    1,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "dividends.withholdingRate": [
    0.2,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "dividends.localExemptFromIncomeTax": [
    1,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "dividends.reitTaxedAsIncome": [
    1,
    "law",
    "verified",
    "2022-07-05",
    "https://www.sars.gov.za/wp-content/uploads/Legal/Notes/LAPD-IntR-IN-2017-03-IN97-Taxation-of-REITs-and-controlled-companies.pdf"
  ],
  "dividends.reitWithholdingRateResident": [
    0,
    "law",
    "verified",
    "2022-07-05",
    "https://www.sars.gov.za/wp-content/uploads/Legal/Notes/LAPD-IntR-IN-2017-03-IN97-Taxation-of-REITs-and-controlled-companies.pdf"
  ],
  "dividends.foreign.maxEffectiveRate": [
    0.2,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "dividends.foreign.includedFraction": [
    20 / 45 /* the research literal 0.4444444444444444 is this rational as a double */,
    "law",
    "inferred",
    "2021-05-17",
    "https://www.sars.gov.za/wp-content/uploads/Legal/Notes/LAPD-IntR-IN-2016-07-IN93-The-taxation-of-foreign-dividends.pdf"
  ],
  "interest.exemptionUnder65": [
    23800,
    "law",
    "verified",
    "2026-03-01",
    "https://www.sars.gov.za/tax-rates/income-tax/interest-and-dividends/"
  ],
  "interest.exemption65plus": [
    34500,
    "law",
    "verified",
    "2026-03-01",
    "https://www.sars.gov.za/tax-rates/income-tax/interest-and-dividends/"
  ],
  "transferDuty.zeroBandTop": [
    1210000,
    "law",
    "verified",
    "2026-04-01",
    "https://www.sars.gov.za/tax-rates/transfer-duty/"
  ],
  "transferDuty.vatTransactionsExempt": [
    1,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "vat.standardRate": [
    0.15,
    "law",
    "verified",
    "2026-03-01",
    "https://www.treasury.gov.za/documents/National%20Budget/2026/sars/Budget%202026%20Tax%20guide.pdf"
  ],
  "stt.rate": [
    0.0025,
    "law",
    "verified",
    "2008-07-01",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-Gen02-Guide-for-Tax-Rates-Duties-Levies.pdf"
  ],
  "endowment.policyholderFundIncomeTaxRate": [
    0.3,
    "law",
    "verified",
    "2024-04-01",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-Gen02-Guide-for-Tax-Rates-Duties-Levies.pdf"
  ],
  "endowment.cgtInclusionRate": [
    0.4,
    "law",
    "verified",
    "2024-03-31",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-CGT03-ABC-Guide-on-CGT-for-Companies.pdf"
  ],
  "endowment.cgtEffectiveRate": [
    0.12,
    "law",
    "verified",
    "2024-03-31",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/Legal-Pub-Guide-CGT03-ABC-Guide-on-CGT-for-Companies.pdf"
  ],
  "endowment.restrictionPeriodYears": [
    5,
    "law",
    "inferred",
    "2018-09-28",
    "https://www.treasury.gov.za/twinpeaks/Insurance%20Regulations%20and%20Supporting%20Document/Long-Term%20Insurance%20Acts%20Requlations.pdf"
  ],
  "endowment.excessPremiumTrigger": [
    0.2,
    "law",
    "inferred",
    "2017-10-01",
    "https://nfosa.co.za/cr377-interpretation-and-application-of-the-restriction-period/"
  ],
  "s20a.lossYearsRequired": [
    3,
    "law",
    "verified",
    "2010-10-08",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G04-Guide-on-the-Ring-Fencing-of-Assessed-Losses-Arising-from-Certain-Trades-Conducted-by-Individuals.pdf"
  ],
  "s20a.lossWindowYears": [
    5,
    "law",
    "verified",
    "2010-10-08",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G04-Guide-on-the-Ring-Fencing-of-Assessed-Losses-Arising-from-Certain-Trades-Conducted-by-Individuals.pdf"
  ],
  "s20a.automaticLossYears": [
    6,
    "law",
    "verified",
    "2010-10-08",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G04-Guide-on-the-Ring-Fencing-of-Assessed-Losses-Arising-from-Certain-Trades-Conducted-by-Individuals.pdf"
  ],
  "s20a.automaticWindowYears": [
    10,
    "law",
    "verified",
    "2010-10-08",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G04-Guide-on-the-Ring-Fencing-of-Assessed-Losses-Arising-from-Certain-Trades-Conducted-by-Individuals.pdf"
  ],
  "s20a.residentialLettingUnrelatedUseThreshold": [
    0.8,
    "law",
    "verified",
    "2010-10-08",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G04-Guide-on-the-Ring-Fencing-of-Assessed-Losses-Arising-from-Certain-Trades-Conducted-by-Individuals.pdf"
  ],
  "s20a.residentialLettingMinShareOfYear": [
    0.5,
    "law",
    "verified",
    "2010-10-08",
    "https://www.sars.gov.za/wp-content/uploads/Ops/Guides/LAPD-IT-G04-Guide-on-the-Ring-Fencing-of-Assessed-Losses-Arising-from-Certain-Trades-Conducted-by-Individuals.pdf"
  ],
  "retirement.raMinimumRetirementAge": [
    55,
    "law",
    "inferred",
    "2026-02-26",
    "https://www.sars.gov.za/tax-rates/income-tax/retirement-lump-sum-benefits/"
  ],
  "retirement.annuityIncomeTaxedAsIncome": [
    1,
    "law",
    "verified",
    "2026-08-19",
    "https://www.sars.gov.za/individuals/tax-during-all-life-stages-and-events/tax-and-retirement/"
  ],
  "nca.bondInitiationFeeBase": [
    1100,
    "law",
    "verified",
    "2016-05-06",
    "https://www.gov.za/sites/default/files/gcis_document/201511/39379gon1080.pdf"
  ],
  "nca.bondInitiationFeeRate": [
    0.1,
    "law",
    "verified",
    "2016-05-06",
    "https://www.gov.za/sites/default/files/gcis_document/201511/39379gon1080.pdf"
  ],
  "nca.bondInitiationFeeThreshold": [
    10000,
    "law",
    "verified",
    "2016-05-06",
    "https://www.gov.za/sites/default/files/gcis_document/201511/39379gon1080.pdf"
  ],
  "nca.bondInitiationFeeCap": [
    5250,
    "law",
    "verified",
    "2016-05-06",
    "https://www.gov.za/sites/default/files/gcis_document/201511/39379gon1080.pdf"
  ],
  "nca.monthlyServiceFeeCap": [
    60,
    "law",
    "verified",
    "2016-05-06",
    "https://www.gov.za/sites/default/files/gcis_document/201511/39379gon1080.pdf"
  ],
  "nca.mortgageMaxSpreadOverRepo": [
    0.12,
    "law",
    "verified",
    "2016-05-06",
    "https://www.gov.za/sites/default/files/gcis_document/201511/39379gon1080.pdf"
  ],
  "deeds.lodgementFee": [
    52,
    "law",
    "verified",
    "2026-04-01",
    "https://www.deeds.gov.za/fees.php"
  ],
  "conveyancing.feesAreGuidelineOnly": [
    1,
    "law",
    "inferred",
    "2026-07-01",
    "https://www.lssa.org.za/legal-practitioners/conveyancing/"
  ],
  "property.grossRentalYield": [
    0.07,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.capitalGrowth": [
    0.045,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.rentalEscalation": [
    0.05,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.vacancyRate": [
    0.05,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.maintenancePctOfValue": [
    0.01,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.insurancePctOfValue": [
    0.0025,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.ratesPctOfValue": [
    0.008,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.levyMonthly": [
    0,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.managingAgentPctOfRent": [
    0.1,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.agentCommissionOnSale": [
    0.05,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.depositFraction": [
    0.1,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.bondSpreadOverPrime": [
    0,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.bondTermYears": [
    20,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "property.transactionSundries": [
    5000,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "portfolio.returnShareInterest": [
    0.25,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "portfolio.returnShareDividends": [
    0.2,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "portfolio.returnShareCapitalGrowth": [
    0.55,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "portfolio.foreignDividendShare": [
    0.35,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "portfolio.reitDividendShare": [
    0.1,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "portfolio.annualRealisationFraction": [
    0.1,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "cash.fixedDepositSpreadOverRepo": [
    0.01,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ],
  "endowment.feePerYear": [
    0.02,
    "assumption",
    "unverified",
    "2026-09-12",
    ""
  ]
};

// The design's names for things the research named differently, plus the one
// flag the research never settled. None may exist: a second name for one
// figure is two figures the moment one is edited.
const RETIRED_DESIGN_IDS = [
  'cgt.primaryResidenceExclusion',
  'dividendsTax.rate',
  'interest.exemption65Plus',
  'vat.rate',
  'transferDuty.threshold',
  'retirement.minimumAgeRa',
  'endowment.policyholderFundCgtInclusionRate',
  'endowment.incomeTaxRate',
  'assumption.returnMix.interest',
  'assumption.returnMix.dividend',
  'assumption.returnMix.capitalGrowth',
  'assumption.property.growth',
  'assumption.property.rentEscalation',
  'assumption.property.vacancy',
  'assumption.property.maintenancePctOfRent',
  'assumption.property.managementFeePctOfRent',
  'assumption.property.agentCommission',
  'assumption.cash.depositRate',
  'twoPot.savingsShare',
  'twoPot.retirementShare',
];

test('every research record ships verbatim in value, tier, confidence, as-of and source', () => {
  for (const [id, [value, tier, confidence, asOf, sourceUrl]] of Object.entries(RESEARCH_PINS)) {
    const r = A.get(id);
    assert.strictEqual(r.value, value, `${id}: value`);
    assert.equal(r.tier, tier, `${id}: tier`);
    assert.equal(r.confidence, confidence, `${id}: confidence`);
    assert.equal(r.asOf, asOf, `${id}: asOf`);
    // The research writes '' where the constructor writes null; both mean "no page to link".
    assert.equal(r.sourceUrl, sourceUrl === '' ? null : sourceUrl, `${id}: sourceUrl`);
  }
  assert.equal(Object.keys(RESEARCH_PINS).length, 68);
});

test('the design\'s names for research figures do not exist, and the endowment dividends flag is registered as law', () => {
  for (const id of RETIRED_DESIGN_IDS) {
    assert.throws(() => A.get(id), /There is no assumption called/, `${id} must not be registered`);
  }
  // The names the research chose are the ones that exist.
  assert.equal(A.value('cgt.primaryResidenceGainExclusion'), 3000000);
  assert.equal(A.value('dividends.withholdingRate'), 0.2);
  assert.equal(A.value('interest.exemption65plus'), 34500);
  assert.equal(A.value('vat.standardRate'), 0.15);
  assert.equal(A.value('transferDuty.zeroBandTop'), 1210000);
  assert.equal(A.value('retirement.raMinimumRetirementAge'), 55);
  assert.equal(A.value('endowment.cgtInclusionRate'), 0.4);
  // Settled from ITA s64I via the SARS dividends-tax guide: withheld inside the individual policyholder fund.
  assert.equal(A.value('endowment.dividendsTaxApplies'), 1);
  assert.equal(A.get('endowment.dividendsTaxApplies').tier, 'law');
  // The existing two-pot shares are what the design's bundle keys resolve to.
  assert.equal(A.value('twoPot.savingsShareOfContributions'), 1 / 3);
  assert.equal(A.value('twoPot.retirementShareOfContributions'), 2 / 3);
});

test('the design-only settings and the two law flags ship with the shape the brief requires', () => {
  const designOnly = {
    'assumption.tax.refundLagMonths': [6, 'count'],
    'assumption.tax.bracketsIndexedToCpi': [1, 'flag'],
    'assumption.allowances.shareAvailable': [0, 'fraction'],
    'assumption.retirement.postRetirementTaxRate': [0.26, 'fraction'],
    'assumption.property.priceFallStress': [0.10, 'fraction'],
  };
  for (const [id, [value, unit]] of Object.entries(designOnly)) {
    const r = A.get(id);
    assert.equal(r.tier, 'assumption', id);
    assert.equal(r.confidence, 'unverified', id);
    assert.equal(r.sourceUrl, null, id);
    assert.equal(r.value, value, id);
    assert.equal(r.unit, unit, id);
    assert.match(r.asOf, /^\d{4}-\d{2}-\d{2}$/, id);
    assert.ok(r.min <= r.value && r.value <= r.max, id);
  }
  // 0 errs against the taxable account, and the note says so.
  assert.match(A.get('assumption.allowances.shareAvailable').note, /errs against the taxable account/i);
  // The lifetime TFSA cap is nominal by law and must not ride the indexing flag.
  assert.match(A.get('assumption.tax.bracketsIndexedToCpi').note, /LIFETIME LIMIT IS EXCLUDED/);
  assert.match(A.get('assumption.property.priceFallStress').note, /property of the model/i);

  const s10c = A.get('s10c.exemptNonDeductedContributions');
  assert.equal(s10c.tier, 'law');
  assert.equal(s10c.confidence, 'inferred');
  assert.equal(s10c.value, 1);
  assert.match(s10c.note, /s10C/);

  const gate = A.get('s20a.topBracketIncomeGate');
  assert.equal(gate.tier, 'law');
  assert.equal(gate.confidence, 'unverified');
  assert.equal(gate.value, 1);
  assert.match(gate.note, /NEVER HARDCODED/);
  assert.match(gate.note, /maximum marginal rate/);
  // The gate is read from the table, and the table says where the top bracket starts.
  const income = A.taxTable('2026/27').income;
  const top = income.find((row) => row.to === null);
  assert.equal(top.from, 1878600);
  assert.doesNotMatch(gate.note.replace(/1 878 600/g, ''), /1878600/, 'the figure appears only as an illustration of what the table says');
});

test('flags the law fixes are fixed, and the fraction the law fixes at zero is zero', () => {
  for (const id of [
    'cgt.retirementBenefitsExcluded',
    'cgt.longTermPolicyPaymentsExcluded',
    'dividends.localExemptFromIncomeTax',
    'dividends.reitTaxedAsIncome',
    'transferDuty.vatTransactionsExempt',
    'retirement.annuityIncomeTaxedAsIncome',
    'conveyancing.feesAreGuidelineOnly',
  ]) {
    const r = A.get(id);
    assert.equal(r.unit, 'flag', id);
    assert.equal(r.value, 1, id);
    assert.equal(r.min, r.max, `${id} is a legal fact, not a setting`);
    assert.throws(() => A.withOverrides({ [id]: 0 }), /fixed at 1 by law/, id);
  }
  const reit = A.get('dividends.reitWithholdingRateResident');
  assert.equal(reit.value, 0);
  assert.equal(reit.min, reit.max);
  assert.throws(() => A.withOverrides({ 'dividends.reitWithholdingRateResident': 0.2 }), /fixed at 0 by law/);
  // The two unsettled flags are NOT fixed: the whole point of shipping them as
  // flags is that a user who has read the section can flip them.
  assert.equal(A.value('s10c.exemptNonDeductedContributions', A.withOverrides({ 's10c.exemptNonDeductedContributions': 0 })), 0);
  assert.equal(A.value('s20a.topBracketIncomeGate', A.withOverrides({ 's20a.topBracketIncomeGate': 0 })), 0);
});

test('the figures with a prior are labelled inferred or stale as the research read them, and the pairs differ', () => {
  for (const [current, prior] of [
    ['cgt.annualExclusion', 'cgt.annualExclusionPrior'],
    ['cgt.annualExclusionYearOfDeath', 'cgt.annualExclusionYearOfDeathPrior'],
    ['cgt.primaryResidenceGainExclusion', 'cgt.primaryResidenceGainExclusionPrior'],
  ]) {
    assert.equal(A.get(current).confidence, 'inferred', current);
    assert.equal(A.get(prior).confidence, 'stale', prior);
    assert.ok(A.value(current) > A.value(prior), `${current} moved up from ${prior}`);
    assert.match(A.get(current).note, /Act (itself )?was not read|Act not read|Same conflict as cgt\.annualExclusion/, `${current} says the enacting Act was not read`);
  }
  assert.equal(A.value('cgt.annualExclusion'), 50000);
  assert.equal(A.value('cgt.annualExclusionPrior'), 40000);
});

test('the derived and rational figures are stored exactly, not as rounded decimals', () => {
  // 20/45 of a foreign dividend is included so that 45% x 20/45 = 20%.
  const included = A.value('dividends.foreign.includedFraction');
  assert.strictEqual(included, 20 / 45);
  assert.strictEqual(Math.round(0.45 * included * 1e12), Math.round(A.value('dividends.foreign.maxEffectiveRate') * 1e12));
  // Endowment effective CGT is inclusion x fund rate; the display record agrees to the cent per rand.
  const eff = A.value('endowment.cgtInclusionRate') * A.value('endowment.policyholderFundIncomeTaxRate');
  assert.equal(Math.round(eff * 1e6), Math.round(A.value('endowment.cgtEffectiveRate') * 1e6));
  assert.match(A.get('endowment.cgtEffectiveRate').note, /DISPLAY figure/);
  // The top-bracket CGT ceiling is inclusion x the top marginal rate.
  const topRate = A.taxTable('2026/27').income.find((row) => row.to === null).rate;
  assert.equal(Math.round(A.value('cgt.inclusionRateIndividual') * topRate * 1e6), Math.round(A.value('cgt.maxEffectiveRateIndividual') * 1e6));
  // The NCA initiation cap binds exactly where the note says: R51 500.
  const fee = A.value('nca.bondInitiationFeeBase') + A.value('nca.bondInitiationFeeRate') * (51500 - A.value('nca.bondInitiationFeeThreshold'));
  assert.equal(Math.round(fee * 100), A.value('nca.bondInitiationFeeCap') * 100);
  // The three return shares are a split of one return.
  const shares = ['portfolio.returnShareInterest', 'portfolio.returnShareDividends', 'portfolio.returnShareCapitalGrowth'].map((id) => A.value(id));
  assert.equal(shares.reduce((acc, s) => acc + Math.round(s * 1e6), 0), 1e6);
  assert.ok(A.value('interest.exemption65plus') > A.value('interest.exemptionUnder65'));
});

test('the property rates declare their basis and the property fees are fractions of value, not of rent', () => {
  for (const id of ['property.capitalGrowth', 'property.rentalEscalation']) {
    assert.equal(A.get(id).unit, 'rate-per-year', id);
    assert.equal(A.get(id).rateBasis, 'effective', id);
    assert.equal(A.taggedRate(id).basis ?? 'effective', 'effective');
  }
  for (const id of ['property.maintenancePctOfValue', 'property.insurancePctOfValue', 'property.ratesPctOfValue']) {
    assert.equal(A.get(id).unit, 'fee-per-year', id);
    assert.match(A.get(id).label, /fraction of (property )?value/i, id);
  }
  // Rent-based fees are fractions; rand amounts are rands. Mixing the two is
  // the pitfall the design names, so the units say which is which.
  assert.equal(A.get('property.managingAgentPctOfRent').unit, 'fraction');
  assert.equal(A.get('property.levyMonthly').unit, 'ZAR');
  assert.equal(A.get('property.bondTermYears').unit, 'count');
});

// ---------------------------------------------------------------------------
// Transfer duty: the fourth bracket table, linked like the lump-sum bands.
// ---------------------------------------------------------------------------

test('the transfer-duty table lives in the year entry with its own period, because the duty year is not the tax year', () => {
  const t = A.taxTable('2026/27');
  assert.equal(t.transferDuty, A.TRANSFER_DUTY_TABLE_2026_27);
  assert.deepEqual(t.transferDutyPeriod, { effectiveFrom: '2026-04-01', effectiveTo: '2027-03-31', sourceUrl: A.TRANSFER_DUTY_PERIOD_2026_27.sourceUrl });
  // April to March, not March to February.
  assert.notEqual(t.transferDutyPeriod.effectiveFrom, t.startsOn);
  assert.ok(t.transferDutyPeriod.effectiveTo > t.endsOn);
  assert.ok(Object.isFrozen(t.transferDuty[0]));
  assert.ok(Object.isFrozen(t.transferDutyPeriod));
  assert.throws(() => { A.TRANSFER_DUTY_TABLE_2026_27[0].to = 1; }, TypeError);
});

test('every transfer-duty base equals the cumulative duty at its bracket start, in integer cents, live and prior', () => {
  for (const [name, rows] of [
    ['2026/27', A.taxTable('2026/27').transferDuty],
    ['2024/25', A.TRANSFER_DUTY_PRIOR_TABLES['2024/25'].rows],
  ]) {
    assert.equal(rows[0].from, 0, name);
    assert.equal(rows[0].base, 0, name);
    assert.equal(rows[rows.length - 1].to, null, name);
    let cumulativeCents = 0;
    for (let k = 0; k < rows.length; k++) {
      assert.strictEqual(Math.round(rows[k].base * 100), cumulativeCents, `${name} row ${k}: base ${rows[k].base}`);
      if (rows[k].to === null) break;
      assert.equal(rows[k].to, rows[k + 1].from, `${name} row ${k}: contiguous`);
      cumulativeCents += Math.round(rows[k].rate * (rows[k].to - rows[k].from) * 100);
    }
  }
  // The prior is dated, stale, and covers the thirteen months the late 2025 Budget left it.
  const prior = A.TRANSFER_DUTY_PRIOR_TABLES['2024/25'];
  assert.equal(prior.confidence, 'stale');
  assert.equal(prior.effectiveFrom, '2024-03-01');
  assert.equal(prior.effectiveTo, '2025-03-31');
  assert.ok(prior.effectiveTo < A.TRANSFER_DUTY_PERIOD_2026_27.effectiveFrom);
  assert.equal(prior.rows[0].to, 1100000);
  assert.ok(Object.isFrozen(prior.rows[0]));
});

test('the zero-band record is linked to the table, so an edit to either is refused when they disagree', () => {
  const record = A.get('transferDuty.zeroBandTop');
  assert.equal(record.taxYear, '2026/27');
  assert.equal(record.value, A.taxTable('2026/27').transferDuty[0].to);

  // Typed: the band moves and the bases above it re-chain off the new width.
  const set = A.withOverrides({ 'transferDuty.zeroBandTop': 1300000 });
  const rows = set.tables['2026/27'].transferDuty;
  assert.equal(rows[0].to, 1300000);
  assert.equal(rows[1].from, 1300000);
  // 0.03 x (1 663 800 - 1 300 000) = 10 914; then 10 914 + 0.06 x 665 500 = 50 844.
  assert.strictEqual(Math.round(rows[2].base * 100), 1091400);
  assert.strictEqual(Math.round(rows[3].base * 100), 5084400);
  assert.deepEqual(set.overridden, ['transferDuty.zeroBandTop']);
  assert.equal(A.validate(A.ASSUMPTIONS.map((r) => ({ ...r, value: set.values[r.id] })), set.tables).ok, true);
  // The other tables in the year are untouched by a duty edit.
  assert.equal(set.tables['2026/27'].income, A.taxTable('2026/27').income);
  assert.equal(set.tables['2026/27'].retirementLumpSum, A.taxTable('2026/27').retirementLumpSum);

  // A band pushed at or past the top of the band above it is refused.
  assert.throws(() => A.withOverrides({ 'transferDuty.zeroBandTop': 1663800 }), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.match(e.message, /transfer duty zero band top of 1663800 cannot be pushed into the 2026\/27 table/);
    assert.equal(e.detail.mustBeBelow, 1663800);
    return true;
  });

  // A table that disagrees with the record is refused by validate().
  const t = A.taxTable('2026/27');
  const moved = [
    { from: 0, to: 1300000, base: 0, rate: 0 },
    { from: 1300000, to: 1663800, base: 0, rate: 0.03 },
    { from: 1663800, to: 2329300, base: 10914, rate: 0.06 },
    { from: 2329300, to: 2994800, base: 50844, rate: 0.08 },
    { from: 2994800, to: 13310000, base: 104084, rate: 0.11 },
    { from: 13310000, to: null, base: 1238756, rate: 0.13 },
  ];
  assert.throws(() => A.validate(A.ASSUMPTIONS, { '2026/27': { ...t, transferDuty: moved } }), (e) => {
    assert.ok(
      e.detail.problems.some((p) => /record "transferDuty\.zeroBandTop" says 1210000 but the table says 1300000 at transferDuty\.0\.to/.test(p)),
      e.detail.problems.join('; ')
    );
    return true;
  });

  // A second year whose duty table differs reports the linked figure as read from the table.
  const other = { '2026/27': t, '2027/28': { ...t, taxYear: '2027/28', startsOn: '2027-03-01', endsOn: '2028-02-29', transferDuty: moved } };
  const pinned = A.withOverrides({}, { taxYear: '2027/28', tables: other });
  assert.equal(A.value('transferDuty.zeroBandTop', pinned), 1300000);
  assert.deepEqual(pinned.fromTable, ['transferDuty.zeroBandTop']);
});

test('validate() chains the transfer-duty table and refuses one without its period', () => {
  const t = A.taxTable('2026/27');
  const broken = { '2026/27': { ...t, transferDuty: t.transferDuty.map((r, k) => (k === 2 ? { ...r, base: 13600 } : r)) } };
  assert.throws(() => A.validate([], broken), (e) => {
    assert.ok(e.detail.problems.some((p) => /2026\/27 transfer duty row 2: base 13600 does not chain/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  const { transferDutyPeriod, ...withoutPeriod } = t;
  assert.throws(() => A.validate([], { '2026/27': withoutPeriod }), (e) => {
    assert.ok(e.detail.problems.some((p) => /transfer duty: is missing its effectiveFrom\/effectiveTo period/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  const reversed = { '2026/27': { ...t, transferDutyPeriod: { effectiveFrom: '2027-03-31', effectiveTo: '2026-04-01' } } };
  assert.throws(() => A.validate([], reversed), /is not before effectiveTo/);
  const { transferDuty, ...withoutTable } = t;
  assert.throws(() => A.validate([], { '2026/27': withoutTable }), /transfer duty: is not a non-empty array of brackets/);
  // A prior that no longer chains is refused too - it exists to re-cost an old purchase.
  const prior = A.TRANSFER_DUTY_PRIOR_TABLES['2024/25'];
  const badPrior = { '2024/25': { ...prior, rows: prior.rows.map((r, k) => (k === 1 ? { ...r, rate: 0.04 } : r)) } };
  assert.throws(() => A.validate([], {}, { priorDutyTables: badPrior }), (e) => {
    assert.ok(e.detail.problems.some((p) => /prior transfer duty 2024\/25 row 2: base 12375 does not chain/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  assert.deepEqual(A.validate().priorDutyYears, ['2024/25']);
});

test('the hash covers the transfer-duty table and its period, so a moved duty bracket is visible on an unchanged scenario', () => {
  const set = A.withOverrides();
  const t = A.taxTable('2026/27');
  const rowMoved = { values: set.values, tables: { '2026/27': { ...t, transferDuty: t.transferDuty.map((r, k) => (k === 5 ? { ...r, rate: 0.14 } : r)) } } };
  const periodMoved = { values: set.values, tables: { '2026/27': { ...t, transferDutyPeriod: { ...t.transferDutyPeriod, effectiveTo: '2028-03-31' } } } };
  assert.notEqual(A.activeHash(set), A.activeHash(rowMoved));
  assert.notEqual(A.activeHash(set), A.activeHash(periodMoved));
  assert.notEqual(A.activeHash(set), A.activeHash(A.withOverrides({ 'transferDuty.zeroBandTop': 1300000 })));
  // The format grew, so the version moved with it: an av2 digest described a
  // strictly smaller basis and must not be compared with an av3 one.
  assert.match(A.activeHash(set), /^av3-/);
  assert.match(A.canonicalActiveString(set), /\|t\|/);
  assert.ok(A.canonicalActiveString(set).includes('0,1210000,0,0|1210000,1663800,0,0.03|'));
});

// ---------------------------------------------------------------------------
// The banded fee schedules: step fees and per-block guideline fees.
// ---------------------------------------------------------------------------

test('a fee schedule is registered with its kind and provenance, and an unknown id is refused', () => {
  assert.deepEqual(Object.keys(A.FEE_SCHEDULES), ['deeds.transferFee', 'deeds.bondFee', 'conveyancing.lssa2026']);
  for (const [id, s] of Object.entries(A.FEE_SCHEDULES)) {
    assert.equal(s.id, id);
    assert.ok(A.FEE_SCHEDULE_KINDS.includes(s.kind), id);
    assert.ok(A.TIERS.includes(s.tier) && A.CONFIDENCES.includes(s.confidence), id);
    assert.match(s.sourceUrl, /^https:\/\//, id);
    assert.match(s.asOf, /^\d{4}-\d{2}-\d{2}$/, id);
    assert.match(s.effectiveFrom, /^\d{4}-\d{2}-\d{2}$/, id);
    assert.equal(s.editable, true, id);
    assert.ok(typeof s.bandedOn === 'string' && s.bandedOn.length > 10, id);
    assert.equal(A.feeSchedule(id), s);
    assert.ok(Object.isFrozen(s) && Object.isFrozen(s.rows[0]), id);
  }
  assert.throws(() => A.feeSchedule('deeds.doesNotExist'), (e) => {
    assert.equal(e.name, 'AssumptionError');
    assert.match(e.message, /There is no fee schedule called/);
    assert.deepEqual(e.detail.available, Object.keys(A.FEE_SCHEDULES));
    return true;
  });
  assert.deepEqual(A.validate().feeSchedules, Object.keys(A.FEE_SCHEDULES));
});

test('the deeds office fees are step fees: rate zero, contiguous from zero, never falling with value', () => {
  for (const id of ['deeds.transferFee', 'deeds.bondFee']) {
    const s = A.feeSchedule(id);
    assert.equal(s.kind, 'step');
    assert.equal(s.tier, 'law');
    assert.equal(s.confidence, 'verified');
    assert.equal(s.effectiveFrom, '2026-04-01');
    assert.equal(s.rows[0].from, 0);
    assert.equal(s.rows[s.rows.length - 1].to, null);
    for (let k = 0; k < s.rows.length; k++) {
      assert.equal(s.rows[k].rate, 0, `${id} row ${k}`);
      if (k > 0) {
        assert.equal(s.rows[k - 1].to, s.rows[k].from, `${id} row ${k}`);
        assert.ok(s.rows[k].base >= s.rows[k - 1].base, `${id} row ${k}`);
      }
    }
  }
  // The two schedules share their middle bands and differ at both ends.
  assert.equal(A.feeSchedule('deeds.transferFee').rows.length, 14);
  assert.equal(A.feeSchedule('deeds.bondFee').rows.length, 14);
  assert.equal(A.feeSchedule('deeds.transferFee').rows[0].base, 50);
  assert.equal(A.feeSchedule('deeds.bondFee').rows[0].base, 561);
  assert.equal(A.feeSchedule('deeds.transferFee').rows[13].base, 7751);
  assert.equal(A.feeSchedule('deeds.bondFee').rows[13].base, 9690);
  // A per-deed lodgement fee sits beside them as a plain record.
  assert.equal(A.value('deeds.lodgementFee'), 52);
  assert.equal(A.get('deeds.lodgementFee').tier, 'law');
});

test('the LSSA guideline is a per-block schedule, chains by whole blocks, and is not law', () => {
  const s = A.feeSchedule('conveyancing.lssa2026');
  assert.equal(s.kind, 'block');
  assert.notEqual(s.tier, 'law');
  assert.equal(s.tier, 'statistic');
  assert.equal(s.confidence, 'inferred');
  assert.equal(s.nextRelease, '2027-07-01');
  assert.equal(s.effectiveFrom, '2026-07-01');
  assert.match(s.note, /NOT LAW/);
  assert.match(s.note, /fully negotiable/);
  assert.match(s.note, /OR PART THEREOF/);
  // The flag record says the same thing in the registry proper.
  assert.equal(A.value('conveyancing.feesAreGuidelineOnly'), 1);
  // Chain by blocks: 6 875 + 8 x 1 100 = 15 675; + 5 x 2 120 = 26 275; + 20 x 2 120 = 68 675.
  assert.equal(s.rows[0].base, 6875);
  assert.equal(s.rows[1].base, 6875);
  for (let k = 1; k < s.rows.length - 1; k++) {
    const row = s.rows[k];
    const blocks = (row.to - row.from) / row.blockSize;
    assert.ok(Number.isInteger(blocks), `row ${k}: whole blocks`);
    assert.strictEqual(Math.round(s.rows[k + 1].base * 100), Math.round(row.base * 100 + blocks * row.increment * 100), `row ${k + 1}`);
    assert.strictEqual(Math.round(row.rate * 1e6), Math.round((row.increment / row.blockSize) * 1e6), `row ${k}: rate is increment over block`);
  }
  assert.equal(s.rows[4].increment, 5340);
  assert.equal(s.rows[4].blockSize, 1000000);
});

test('validate() refuses a fee schedule of the wrong shape, in its own words', () => {
  const step = A.feeSchedule('deeds.transferFee');
  const falling = { 'deeds.transferFee': { ...step, rows: step.rows.map((r, k) => (k === 3 ? { ...r, base: 100 } : r)) } };
  assert.throws(() => A.validate([], {}, { feeSchedules: falling }), (e) => {
    assert.ok(e.detail.problems.some((p) => /fee schedule deeds\.transferFee: row 3: fee 100 falls below row 2's 727/.test(p)), e.detail.problems.join('; '));
    return true;
  });
  const marginal = { 'deeds.transferFee': { ...step, rows: step.rows.map((r, k) => (k === 1 ? { ...r, rate: 0.01 } : r)) } };
  assert.throws(() => A.validate([], {}, { feeSchedules: marginal }), /a step fee has no marginal rate/);

  const block = A.feeSchedule('conveyancing.lssa2026');
  const wrongRate = { 'conveyancing.lssa2026': { ...block, rows: block.rows.map((r, k) => (k === 2 ? { ...r, rate: 0.02 } : r)) } };
  assert.throws(() => A.validate([], {}, { feeSchedules: wrongRate }), /row 2: rate 0\.02 is not increment 2120 over blockSize 100000/);
  const wrongChain = { 'conveyancing.lssa2026': { ...block, rows: block.rows.map((r, k) => (k === 3 ? { ...r, base: 26000 } : r)) } };
  assert.throws(() => A.validate([], {}, { feeSchedules: wrongChain }), /row 3: base 26000 does not chain from row 2 by 5 blocks of 2120/);
  const ragged = { 'conveyancing.lssa2026': { ...block, rows: block.rows.map((r, k) => (k === 1 ? { ...r, to: 480000 } : k === 2 ? { ...r, from: 480000 } : r)) } };
  assert.throws(() => A.validate([], {}, { feeSchedules: ragged }), /width 380000 is not a whole number of 50000 blocks/);

  // A schedule dressed as an assumption is refused: a schedule nobody published is not a schedule.
  const dressed = { 'deeds.transferFee': { ...step, tier: 'assumption' } };
  assert.throws(() => A.validate([], {}, { feeSchedules: dressed }), /cannot be tier "assumption"/);
  const notEditable = { 'deeds.transferFee': { ...step, editable: false } };
  assert.throws(() => A.validate([], {}, { feeSchedules: notEditable }), /must be editable/);
  const unknownKind = { 'deeds.transferFee': { ...step, kind: 'marginal' } };
  assert.throws(() => A.validate([], {}, { feeSchedules: unknownKind }), /kind "marginal" is not one of step, block/);
  const misKeyed = { 'deeds.other': step };
  assert.throws(() => A.validate([], {}, { feeSchedules: misKeyed }), /is keyed by "deeds\.other" but says its id is "deeds\.transferFee"/);
  const gap = { 'deeds.transferFee': { ...step, rows: step.rows.map((r, k) => (k === 1 ? { ...r, to: 250000 } : r)) } };
  assert.throws(() => A.validate([], {}, { feeSchedules: gap }), /row 1: to 250000 does not meet the next from 200000/);
});
