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

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = join(here, '..', 'src', 'lib', 'assumptions.js');
const GOLDEN = JSON.parse(readFileSync(join(here, 'golden', 'assumptions.json'), 'utf8'));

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
    assert.equal(typeof A[c.fn], 'function', `${c.id}: ${c.fn} is not exported`);
  }
});

test('golden ids are unique', () => {
  const ids = GOLDEN.cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
});

for (const c of GOLDEN.cases) {
  test(`golden: ${c.id}`, () => {
    const fn = A[c.fn];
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
  assert.match(A.activeHash(A.withOverrides()), /^av2-[0-9a-z]{7}$/);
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
  assert.throws(() => A.activeHash('av2|y=|a=1'), /needs a set of values/);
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
  assert.match(A.canonicalActiveString(a), /^av2\|y=2026\/27\|/);
  // The prefix moved with the format, as the function's own contract requires.
  assert.match(A.activeHash(a), /^av2-/);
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
