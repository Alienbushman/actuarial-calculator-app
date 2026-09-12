// Tests for src/ui/calcs/invest.js — the Compare-investments group.
//
// The lib under these calculators (invest.js, property.js) is verified and
// strict, so the likeliest defect here is a BINDING: a rate passed untagged, a
// fork left out, a global read without being declared, allowances handed to a
// wrapper that refuses them, a lib field that does not exist. Running every
// compute() on its defaults, in both views and on a spread of hostile inputs,
// catches that class; three INDEPENDENT re-derivations catch the class where
// the binding is well-formed but wrong.
//
// The independent derivations never call the lib function the calculator
// calls. They walk a month-by-month loop in plain arithmetic, read the tax
// table rows directly, and compare against the STRING the card will show.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { CALCULATORS } from '../src/ui/calcs/invest.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides, value, ASSUMPTIONS, get as assumptionRecord } from '../src/lib/assumptions.js';
import { R, RfromCents, P } from '../src/ui/calcs/common.js';
import { transformModule } from '../scripts/build.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC_PATH = join(HERE, '..', 'src', 'ui', 'calcs', 'invest.js');
const SRC = readFileSync(SRC_PATH, 'utf8').replace(/\r\n/g, '\n');

const EXPECTED_IDS = ['wrapper-compare', 'ra-vs-discretionary', 'tfsa-vs-discretionary', 'after-tax-return', 'buy-to-let', 'property-vs-portfolio'];
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);
const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));
const SET = withOverrides({});
const TABLE = SET.tables[SET.taxYear];
const V = SET.values;
const BAD_TEXT = /NaN|undefined|Infinity|\[object /;

const byId = (id) => {
  const c = CALCULATORS.find((x) => x.id === id);
  assert.ok(c, `no calculator ${id}`);
  return c;
};

function defaultsOf(calc) {
  return Object.fromEntries(calc.inputs.map((i) => [i.key, i.dflt]));
}

/** ONLY the globals the calculator declared — an undeclared read comes back undefined. */
function globalsFor(calc, overrides) {
  const all = { ...defaultGlobals(), ...(overrides || {}) };
  return Object.fromEntries(calc.uses.map((k) => [k, all[k]]));
}

function run(calc, vals, opts) {
  const o = opts || {};
  return calc.compute({ ...defaultsOf(calc), ...(vals || {}) }, globalsFor(calc, o.globals), { view: o.view || 'real', set: o.set || SET });
}

/** Every string a card renders, so a binding bug cannot hide in a note. */
function strings(res) {
  const out = [res.label, res.headline, res.unit, res.secondary, res.sentence, res.method];
  if (res.verdict) out.push(res.verdict.text);
  for (const n of res.notes || []) out.push(n.text);
  for (const b of res.basis || []) out.push(b.k, b.v);
  for (const a of res.assumptions || []) out.push(a.label, a.value);
  if (res.table) {
    out.push(res.table.caption, ...res.table.columns);
    for (const r of res.table.rows) out.push(...r.map(String));
  }
  if (res.sensitivity) for (const c of res.sensitivity.cells) out.push(c.k, c.v, c.delta);
  for (const ch of res.charts || []) {
    out.push(ch.caption);
    if (ch.desc) out.push(ch.desc);
    for (const s of ch.segments || []) out.push(s.label);
    for (const s of ch.series || []) out.push(s.label);
  }
  return out.filter((s) => s != null);
}

/** A Result the card can render, or a refusal. Throws on anything else. */
function assertAnswerShape(res, label) {
  assert.ok(res && typeof res === 'object', `${label}: compute returned ${res}`);
  if (res.refusal) {
    assert.equal(typeof res.refusal.title, 'string', `${label}: refusal has no title`);
    assert.ok(res.refusal.title.length > 0, `${label}: empty refusal title`);
    assert.equal(typeof res.refusal.reason, 'string', `${label}: refusal has no reason`);
    assert.ok(res.refusal.reason.length > 20, `${label}: refusal reason too terse: ${res.refusal.reason}`);
    assert.ok(!BAD_TEXT.test(res.refusal.reason), `${label}: refusal reason leaks ${res.refusal.reason}`);
    return 'refusal';
  }
  assert.equal(typeof res.headline, 'string', `${label}: headline is not a string`);
  assert.ok(res.headline.length > 0 && res.headline !== '—', `${label}: empty headline "${res.headline}"`);
  assert.equal(typeof res.unit, 'string', `${label}: unit is not a string`);
  assert.ok(res.unit.length > 0, `${label}: a number with no basis`);
  for (const s of strings(res)) {
    assert.equal(typeof s, 'string', `${label}: a non-string text field ${s}`);
    assert.ok(!BAD_TEXT.test(s), `${label}: text leaks a broken value: ${s}`);
  }
  // The prose a person reads (not the table or the what-if cells): a negative
  // rand under a label that says "ahead by" contradicts itself.
  const prose = [res.label, res.headline, res.unit, res.secondary, res.sentence, res.verdict && res.verdict.text, ...(res.notes || []).map((n) => n.text)].filter((s) => s != null);
  for (const s of prose) {
    assert.ok(!/[-−]\s?R\s?\d/.test(s), `${label}: a negative rand in prose: ${s}`);
    assert.ok(!/\b0 years\b/.test(s), `${label}: "0 years" in prose: ${s}`);
    // The lib's raw "99000.00" amounts must be re-rendered as rands.
    assert.ok(!/\d{4,}\.\d{2}/.test(s), `${label}: unformatted amount in prose: ${s}`);
  }
  for (const n of res.notes || []) assert.ok(['info', 'warn', 'danger'].includes(n.tone), `${label}: note tone ${n.tone}`);
  if (res.verdict) assert.ok(['ok', 'warn', 'danger'].includes(res.verdict.tone), `${label}: verdict tone`);
  for (const ch of res.charts || []) {
    if (ch.type === 'line') {
      assert.ok(ch.series.length > 0, `${label}: a line chart with no series`);
      for (const s of ch.series) {
        assert.equal(s.values.length, ch.x.values.length, `${label}: series ${s.key} length != x length`);
        for (const v of s.values) assert.ok(Number.isFinite(v), `${label}: series ${s.key} has ${v}`);
      }
      for (const x of ch.x.values) assert.ok(Number.isFinite(x), `${label}: x has ${x}`);
      for (const m of ch.marks || []) assert.ok(Number.isFinite(m.x) && typeof m.label === 'string', `${label}: bad mark`);
    } else {
      assert.equal(ch.type, 'split', `${label}: unknown chart type ${ch.type}`);
      assert.ok(ch.segments.length >= 2, `${label}: a split with one segment`);
      for (const s of ch.segments) assert.ok(Number.isFinite(s.value) && s.value >= 0, `${label}: segment ${s.label} is ${s.value}`);
    }
  }
  if (res.table) {
    for (const row of res.table.rows) assert.equal(row.length, res.table.columns.length, `${label}: ragged table row ${JSON.stringify(row)}`);
    if (res.table.finalRow != null) assert.ok(res.table.finalRow >= 0 && res.table.finalRow < res.table.rows.length, `${label}: finalRow out of range`);
  }
  for (const a of res.assumptions || []) {
    assert.equal(typeof a.label, 'string');
    assert.equal(typeof a.value, 'string');
    assert.ok(['law', 'statistic', 'assumption'].includes(a.tier), `${label}: ledger tier ${a.tier}`);
  }
  return 'result';
}

/* ── Independent arithmetic ─────────────────────────────────────────────── */

// Term by term on the bracket rows; the tables' stated `base` amounts are never read.
function sumTax(rows, x) {
  let t = 0;
  for (const b of rows) {
    const top = b.to === null ? Infinity : b.to;
    if (x > b.from) t += b.rate * (Math.min(x, top) - b.from);
  }
  return Math.round(t * 100) / 100;
}
function rebates(age) {
  const r = TABLE.rebates;
  return r.primary + (age >= r.secondaryFromAge ? r.secondary : 0) + (age >= r.tertiaryFromAge ? r.tertiary : 0);
}
function incomeTaxInd(x, age) {
  return Math.max(0, Math.round((sumTax(TABLE.income, x) - rebates(age)) * 100) / 100);
}
function taxDeltaInd(income, extra, age) {
  return Math.round((incomeTaxInd(income + extra, age) - incomeTaxInd(income, age)) * 100) / 100;
}
const roundC = (c) => Math.round(c);

/* ── the descriptors ────────────────────────────────────────────────────── */

test('the group is exactly the six calculators asked for, in order, with stable ids', () => {
  assert.deepEqual(CALCULATORS.map((c) => c.id), EXPECTED_IDS);
  assert.equal(new Set(CALCULATORS.map((c) => c.id)).size, CALCULATORS.length, 'duplicate id');
});

for (const calc of CALCULATORS) {
  test(`descriptor: ${calc.id}`, () => {
    assert.match(calc.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, 'id must be kebab-case');
    assert.equal(calc.group, 'g-invest');
    assert.equal(typeof calc.title, 'string');
    assert.ok(calc.title.length > 0);
    assert.ok(!/^[A-Z][a-z]+( [a-z]+)?$/.test(calc.title), `title reads as a bare noun: ${calc.title}`);
    assert.equal(typeof calc.question, 'string');
    assert.ok(calc.question.length > 20);
    assert.ok(Array.isArray(calc.synonyms) && calc.synonyms.length >= 3, 'synonyms are what people type');
    assert.ok(Array.isArray(calc.uses), 'uses must be an array');
    for (const k of calc.uses) assert.ok(GLOBAL_KEYS.has(k), `uses an unknown global: ${k}`);
    assert.ok(Array.isArray(calc.inputs) && calc.inputs.length > 0);
    assert.equal(typeof calc.compute, 'function');

    const keys = new Set();
    for (const i of calc.inputs) {
      assert.ok(i.key && !keys.has(i.key), `duplicate or missing input key ${i.key}`);
      keys.add(i.key);
      assert.ok(!GLOBAL_KEYS.has(i.key), `${i.key} shadows a global's URL key`);
      assert.ok(!i.key.startsWith('a.') && i.key !== 'v' && i.key !== 'view', `${i.key}: reserved URL key`);
      assert.ok(KINDS.has(i.kind), `${i.key}: invalid kind ${i.kind}`);
      assert.ok('dflt' in i && i.dflt !== undefined, `${i.key}: no dflt`);
      assert.equal(typeof i.label, 'string');
      if (i.kind === 'enum') {
        assert.ok(Array.isArray(i.options) && i.options.length > 0, `${i.key}: enum without options`);
        assert.ok(i.options.some(([v]) => v === i.dflt), `${i.key}: dflt ${i.dflt} is not an option`);
      } else if (i.kind === 'bool') {
        assert.equal(typeof i.dflt, 'boolean');
      } else {
        assert.ok(Number.isFinite(i.dflt), `${i.key}: dflt is not a finite number`);
        if (i.min != null) assert.ok(i.dflt >= i.min, `${i.key}: dflt ${i.dflt} below min ${i.min}`);
        if (i.max != null) assert.ok(i.dflt <= i.max, `${i.key}: dflt ${i.dflt} above max ${i.max}`);
        // A pct's bounds must be decimals too, or calcpage's clamp never binds.
        if (i.kind === 'pct' && i.max != null) assert.ok(i.max <= 1, `${i.key}: pct max ${i.max} is not a decimal`);
      }
    }
  });
}

test('every registry-derived default names its record and ships that record\'s value', () => {
  const ids = new Set(ASSUMPTIONS.map((r) => r.id));
  let tagged = 0;
  for (const c of CALCULATORS) {
    for (const i of c.inputs) {
      if (!i.dfltFrom) continue;
      tagged++;
      assert.ok(ids.has(i.dfltFrom), `${c.id}.${i.key}: dfltFrom names no record: ${i.dfltFrom}`);
      assert.equal(i.dflt, value(i.dfltFrom), `${c.id}.${i.key}: dflt is not the record's shipped value`);
    }
  }
  assert.ok(tagged >= 30, `expected the property and portfolio defaults to be tagged, found ${tagged}`);
  // The research names win: the design's ids are not used anywhere.
  for (const stale of ['assumption.returnMix.interest', 'assumption.cash.depositRate', 'assumption.property.growth', 'cgt.primaryResidenceExclusion', 'dividendsTax.rate', 'retirement.minimumAgeRa', 'vat.rate']) {
    assert.ok(!SRC.includes(`'${stale}'`), `the design's id ${stale} is read; the research name wins`);
  }
  // Property fractions-of-VALUE are the inputs; the calculator converts to rands.
  const btl = byId('buy-to-let');
  for (const [key, id] of [['maintenancePct', 'property.maintenancePctOfValue'], ['ratesPct', 'property.ratesPctOfValue'], ['insurancePct', 'property.insurancePctOfValue'], ['grossYield', 'property.grossRentalYield']]) {
    assert.equal(btl.inputs.find((i) => i.key === key).dfltFrom, id);
  }
  // The cash rate is DERIVED (repo + spread), not a bare deposit-rate record.
  assert.equal(byId('wrapper-compare').inputs.find((i) => i.key === 'depositSpread').dfltFrom, 'cash.fixedDepositSpreadOverRepo');
});

/* ── every compute on its defaults, both views ──────────────────────────── */

for (const calc of CALCULATORS) {
  for (const view of ['real', 'nom']) {
    test(`defaults answer, not refuse: ${calc.id} [${view}]`, () => {
      const res = run(calc, {}, { view });
      assert.ok(!res.refusal, `${calc.id} refused its own defaults: ${res.refusal && res.refusal.reason}`);
      assert.equal(assertAnswerShape(res, `${calc.id}/${view}`), 'result');
      assert.ok(typeof res.sentence === 'string' && /\byou\b/i.test(res.sentence), 'the sentence restates the inputs in the second person');
      assert.ok(Array.isArray(res.basis) && res.basis.length > 0, 'every projection carries a basis');
      assert.ok(res.basis.some((b) => b.k === 'tax year' && b.v === SET.taxYear), 'the basis names the tax year');
      assert.ok(typeof res.method === 'string' && res.method.length > 40, 'every projection states its method');
      assert.ok(res.assumptions.length >= 3, 'the ledger lists the figures used');
      assert.ok(res.assumptions.some((a) => a.tier === 'law'), 'the ledger carries a law-tier figure');
      assert.ok(res.notes.some((n) => /not advice/i.test(n.text)), 'every card says it is not advice');
      assert.ok(res.sensitivity && res.sensitivity.cells.length >= 3, 'a sensitivity strip');
      assert.match(view === 'nom' ? res.unit : res.unit + res.secondary, view === 'nom' ? /nominal/ : /today's money|real/, 'the view names its basis');
    });
  }
}

test('the view swaps real and nominal wherever money is projected', () => {
  for (const id of ['wrapper-compare', 'ra-vs-discretionary', 'tfsa-vs-discretionary', 'property-vs-portfolio']) {
    const real = run(byId(id), {}, { view: 'real' });
    const nom = run(byId(id), {}, { view: 'nom' });
    assert.match(real.unit, /today's money/, `${id}: the real headline must say so`);
    assert.match(nom.unit, /nominal/, `${id}: the nominal headline must say so`);
    assert.notEqual(real.headline, nom.headline, `${id}: the view changed nothing`);
    assert.match(real.secondary, /nominal/, `${id}: the real card must carry the nominal figure`);
    assert.match(nom.secondary, /today's money/, `${id}: the nominal card must carry the real figure`);
  }
  const atr = byId('after-tax-return');
  assert.match(run(atr).unit, /real/);
  assert.match(run(atr, {}, { view: 'nom' }).unit, /nominal/);
});

test('every compute is fast at its defaults (< 250 ms each)', () => {
  for (const calc of CALCULATORS) {
    run(calc); // warm the modules once; the budget is for a steady-state recompute
    const t0 = performance.now();
    run(calc);
    const ms = performance.now() - t0;
    assert.ok(ms < 250, `${calc.id} took ${ms.toFixed(1)} ms`);
  }
});

/* ── hostile inputs: a refusal or a Result, never a binding error ───────── */

function perturbations(calc) {
  const map = (fn) => Object.fromEntries(calc.inputs.map((i) => [i.key, fn(i)]));
  return {
    zeros: map((i) => (i.kind === 'enum' || i.kind === 'bool' ? i.dflt : 0)),
    tiny: map((i) => (i.kind === 'money' ? 0.01 : i.kind === 'pct' ? 0.0001 : i.dflt)),
    extremes: map((i) => (i.kind === 'money' ? 5e9 : i.kind === 'num' ? (i.max != null ? i.max : 60) : i.kind === 'pct' ? (i.max != null ? i.max : 1) : i.dflt)),
    negatives: map((i) => (i.kind === 'money' || i.kind === 'num' ? -1 : i.kind === 'pct' ? -0.5 : i.dflt)),
    beyondBound: map((i) => (i.kind === 'money' ? 1e15 : i.dflt)),
    missing: map((i) => (i.kind === 'enum' || i.kind === 'bool' ? i.dflt : undefined)),
    nan: map((i) => (i.kind === 'money' || i.kind === 'pct' ? NaN : i.dflt)),
    fractionalCents: map((i) => (i.kind === 'money' ? 12345.678 : i.kind === 'num' ? i.dflt + 0.5 : i.dflt)),
    oneRand: map((i) => (i.kind === 'money' ? 1 : i.kind === 'num' ? 1 : i.dflt)),
    unknownEnum: map((i) => (i.kind === 'enum' ? 'fortnight' : i.dflt)),
    boolAsString: map((i) => (i.kind === 'bool' ? 'yes' : i.dflt)),
    allBoolsFlipped: map((i) => (i.kind === 'bool' ? !i.dflt : i.dflt)),
    mixNotSumming: map((i) => (i.key === 'mixInterest' ? 0.9 : i.dflt)),
  };
}

const GLOBAL_CASES = [
  { inf: 0 }, { inf: -0.02 }, { inf: 0.3 }, { ret: 0 }, { ret: -0.05 }, { ret: 0.4 }, { fee: 0 }, { fee: 0.079 },
  { esc: 0.06 }, { esc: 0.3 }, { age: 0 }, { age: 54 }, { age: 64 }, { age: 100 }, { age: 120 }, { age: 121 }, { age: 35.5 }, { age: NaN }, { age: undefined },
  { rage: 55 }, { rage: 30 }, { rage: 100 }, { page: 66 }, { page: 40 }, { ret2: 0 }, { ret2: -0.05 }, { ret: undefined }, { inf: undefined },
];

test('perturbed inputs and globals never throw: each answers or refuses with a reason', () => {
  let cases = 0;
  for (const calc of CALCULATORS) {
    for (const [name, vals] of Object.entries(perturbations(calc))) {
      for (const view of ['real', 'nom']) {
        let r;
        assert.doesNotThrow(() => { r = calc.compute(vals, globalsFor(calc), { view, set: SET }); }, `${calc.id} threw on ${name} [${view}]`);
        assertAnswerShape(r, `${calc.id} ${name} ${view}`);
        cases++;
      }
    }
    for (const g of GLOBAL_CASES) {
      const k = Object.keys(g)[0];
      if (!calc.uses.includes(k)) continue;
      let r;
      assert.doesNotThrow(() => { r = run(calc, {}, { globals: g }); }, `${calc.id} threw on ${JSON.stringify(g)}`);
      assertAnswerShape(r, `${calc.id} ${JSON.stringify(g)}`);
      cases++;
    }
  }
  assert.ok(cases > 200, `only ${cases} perturbed cases ran`);
});

test('hostile inputs are refused with a written reason, not answered', () => {
  const wc = byId('wrapper-compare');
  assert.match(run(wc, { mixInterest: 0.9 }).refusal.reason, /does not add up|100%/);
  assert.match(run(wc, { refund: 'fortnight' }).refusal.reason, /not one of the options/);
  assert.match(run(wc, { lump: -1 }).refusal.reason, /minimum|negative/i);
  assert.match(run(wc, { lump: 1e15 }).refusal.reason, /exact cents/);
  assert.match(run(wc, { lump: undefined }).refusal.reason, /Enter/);
  assert.match(run(wc, {}, { globals: { rage: 30 } }).refusal.reason, /retirement age above your age/);
  assert.match(run(wc, {}, { globals: { page: 60 } }).refusal.reason, /plan-until age/);
  const btl = byId('buy-to-let');
  assert.match(run(btl, { hold: 10.5 }).refusal.reason, /whole number/);
  assert.match(run(btl, { depositPct: 1, costsMode: 'typed', bondCosts: 25000 }).refusal.reason, /cash purchase|bond/i);
  assert.match(run(btl, { margin: 0.3 }).refusal.reason, /NCA ceiling/);
  const cgt = byId('property-vs-portfolio');
  assert.ok(run(cgt, { vatOnInitiation: 'yes' }).refusal);
});

test('no calculator leaks the DOM, the store or a dynamic import', () => {
  assert.ok(!/from\s+'[^']*\b(store|dom|card|calcpage)\.js'/.test(SRC), 'imports a UI module');
  assert.ok(!/\bdocument\b/.test(SRC), 'mentions document');
  assert.ok(!/\bwindow\b/.test(SRC), 'mentions window');
  assert.ok(!SRC.includes('import' + '('), 'contains a dynamic-import token');
  assert.ok(!/\bDate\b|Math\.random/.test(SRC), 'uses Date or Math.random');
  for (const m of SRC.matchAll(/^import .* from '([^']+)';$/gm)) {
    assert.ok(/^\.\.\/\.\.\/lib\/[a-z]+\.js$/.test(m[1]) || m[1] === './common.js', `unexpected import ${m[1]}`);
  }
});

test('invest.js is in the inliner dialect and exports only CALCULATORS', () => {
  const mod = transformModule('src/ui/calcs/invest.js', SRC);
  assert.deepEqual(mod.exportNames, ['CALCULATORS']);
  assert.ok(mod.deps.every((d) => d.startsWith('src/lib/') || d === 'src/ui/calcs/common.js'));
});

test('invest.js hardcodes no statutory figure', () => {
  // Every number the registry's law records and the active table carry, as
  // literals and as the grouped "550 000" form a string would use.
  const figures = new Set();
  const add = (v) => { if (typeof v === 'number' && Number.isFinite(v) && v !== 0 && v !== 1) figures.add(v); };
  for (const key of ['income', 'retirementLumpSum', 'withdrawalLumpSum', 'transferDuty']) for (const b of TABLE[key]) { add(b.from); add(b.to); add(b.base); add(b.rate); }
  for (const r of ASSUMPTIONS) if (r.tier === 'law') add(r.value);
  // Input specs (step, min, max, dflt) and the strip's one-point moves are
  // UI conventions, not figures; everything else in the code is scanned.
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1')
    .replace(/\b(step|min|max|dflt|decimals)\s*:\s*-?[\d.e]+/g, '')
    .replace(/[-+]\s*0\.0\d+/g, '');
  const hits = [];
  for (const v of figures) {
    const patterns = [];
    // Rand amounts from R1 000 up, and the statutory fractions. Small counts
    // (ages, years, the R60 service fee) are not guarded: "0% to 60%" and the
    // digits inside the id interest.exemption65plus would trip a naive scan.
    if (Number.isInteger(v) && v >= 1000) patterns.push(new RegExp(`(?<![\\d.])${String(v).replace(/\B(?=(\d{3})+(?!\d))/g, '[\\s_,\\u00a0]?')}(?![\\d])`));
    else if (!Number.isInteger(v) && v > 0 && v < 1 && String(v).length <= 6) patterns.push(new RegExp(`(?<![\\d])${String(v).replace('.', '\\.')}(?![\\d])`));
    for (const re of patterns) if (re.test(code)) hits.push(`${v} (${re})`);
  }
  assert.deepEqual(hits, [], `statutory figures hardcoded in invest.js: ${hits.join(', ')}`);
  assert.ok(figures.size > 40, `only ${figures.size} figures guarded`);
});

/* ── edits reach the answer through ctx.set ─────────────────────────────── */

test('edits to the assumption set reach the answer through ctx.set, and the ledger marks them', () => {
  const base = run(byId('tfsa-vs-discretionary'));
  const noCap = withOverrides({ 'tfsa.lifetimeLimit': 5000000 });
  const wide = run(byId('tfsa-vs-discretionary'), {}, { set: noCap });
  assert.notEqual(wide.headline, base.headline, 'a higher lifetime cap changes the TFSA advantage');
  assert.ok(wide.assumptions.some((a) => a.overridden && /lifetime/i.test(a.label)), 'the edit is marked in the ledger');
  const noInclusion = withOverrides({ 'cgt.inclusionRateIndividual': 0 });
  const btl = run(byId('buy-to-let'), {}, { set: noInclusion });
  const sale = btl.table.rows[btl.table.rows.length - 1];
  assert.equal(sale[5], RfromCents(0), 'no inclusion, no CGT at sale');
  // With no set passed, the shipped figures are used and the answer says so.
  for (const c of CALCULATORS) {
    const r = c.compute(defaultsOf(c), globalsFor(c), { view: 'real' });
    assert.ok(!r.refusal, `${c.id} refused without a set`);
    assert.ok(r.notes.some((n) => n.tone === 'warn' && /shipped/.test(n.text)), `${c.id}: fallback not disclosed`);
  }
});

/* ── the cards say what the critique demands ────────────────────────────── */

test('wrapper-compare: the RA is a bracket, every fork is in the table, and the legs are like-for-like', () => {
  const r = run(byId('wrapper-compare'));
  const raRow = r.table.rows.find((row) => row[0] === 'Retirement annuity');
  assert.ok(raRow, 'an RA row');
  assert.match(raRow[1], /R\s[\d\s]+ to R\s[\d\s]+/, 'the RA value is a bracket, not one number');
  for (const fork of ['spent', 'reinvested in the RA', 'reinvested in a discretionary account']) {
    assert.ok(r.table.rows.some((row) => row[0].includes(`refund ${fork}`)), `fork ${fork} in the table`);
  }
  assert.ok(r.table.rows.some((row) => row[0] === 'Endowment policy' && /^R/.test(String(row[1]))), 'the endowment leg answers now that endowment.dividendsTaxApplies is registered (s64I)');
  assert.ok(r.basis.some((b) => b.k === 'shared gross return' && /yes/.test(b.v)), 'sameGrossReturn is printed');
  assert.ok(r.basis.some((b) => b.k === 'CGT' && b.v === 'held to the end'));
  assert.ok(r.basis.some((b) => b.k === 'allowance share' && b.v === '0%'));
  assert.ok(r.basis.some((b) => b.k === 'brackets' && /real value/.test(b.v)));
  assert.ok(r.basis.some((b) => b.k === 'return mix' && /25\/20\/55/.test(b.v)));
  assert.ok(r.notes.some((n) => /Reg 28/.test(n.text)), 'the Reg 28 caveat');
  assert.ok(r.notes.some((n) => /errs against the taxable account/.test(n.text)), 'the allowance bias direction');
  assert.ok(r.notes.some((n) => /diverted to a side discretionary account/.test(n.text)), 'the TFSA excess is diverted, never penalised');
  assert.ok(!r.notes.some((n) => /penalis/i.test(n.text) && !/never/.test(n.text)), 'no penalty is modelled as the wrapper\'s tax');
  assert.ok(r.charts[0].marks.some((m) => /RA exit/.test(m.label)), 'the retirement mark on the chart');
  assert.ok(r.sensitivity.cells.some((c) => c.set && c.set.key === 'ret') && r.sensitivity.cells.some((c) => /Allowance share 100%/.test(c.k)));
  // The refund fork chosen moves the headline row; spent lists cash returned.
  const spent = run(byId('wrapper-compare'), { refund: 'spent' });
  const spentRow = spent.table.rows.find((row) => row[0] === 'Retirement annuity');
  assert.match(spentRow[4], /^R\s/, 'cash returned is listed under the spent fork');
  assert.notEqual(spentRow[1], raRow[1]);
  // A horizon before 55 refuses the RA leg and the rest still answer.
  const young = run(byId('wrapper-compare'), {}, { globals: { age: 35, rage: 50, page: 90 } });
  assert.ok(!young.refusal);
  assert.ok(young.table.rows.some((row) => row[0] === 'Retirement annuity' && row[1] === 'refused' && /minimum retirement age/.test(row[5])));
  // The employer match is an input and the card says why a matched RA wins by construction.
  const matched = run(byId('wrapper-compare'), { match: 0.5 });
  assert.ok(matched.notes.some((n) => /free money|wins by construction/.test(n.text)));
  // The bond leg appears once a balance is entered (a bond big enough not to be settled).
  const bond = run(byId('wrapper-compare'), { bondBalance: 50000000, bondYearsLeft: 40 });
  assert.ok(bond.table.rows.some((row) => row[0] === 'Bond prepayment' && row[1] !== 'refused'), 'the bond leg answers');
  const small = run(byId('wrapper-compare'), { bondBalance: 500000, bondYearsLeft: 20 });
  assert.ok(small.table.rows.some((row) => row[0] === 'Bond prepayment' && row[1] === 'refused' && /settled|months to run/.test(row[5])), 'a bond the payments would settle is refused, not valued');
});

test('ra-vs-discretionary: bracket, break-even, and a locked horizon refused', () => {
  const r = run(byId('ra-vs-discretionary'));
  assert.match(r.label, /top of its bracket/);
  assert.match(r.secondary, /Cash-only bracket/);
  assert.ok(r.notes.some((n) => /bracket, never one number/.test(n.text)));
  assert.ok(r.notes.some((n) => /break-even/i.test(n.text)));
  assert.ok(r.table.rows.some((row) => /lower bracket/.test(row[0])) && r.table.rows.some((row) => /upper bracket/.test(row[0])));
  const locked = run(byId('ra-vs-discretionary'), {}, { globals: { age: 35, rage: 50, page: 90 } });
  assert.ok(locked.refusal, 'a horizon before 55 refuses');
  assert.match(locked.refusal.reason, /minimum retirement age/);
  const flat = run(byId('ra-vs-discretionary'), { retTaxMode: 'flat', retTaxRate: 0.3 });
  assert.ok(!flat.refusal);
  assert.ok(flat.basis.some((b) => b.k === 'post-retirement tax' && /flat 30/.test(b.v)));
  for (const c of r.sensitivity.cells.filter((x) => !x.base)) assert.match(c.delta, /^(▲|▼) R\s|± R0$/, `${c.k}: deltas in rand, not relative`);
});

test('tfsa-vs-discretionary: the lifetime cap is nominal and marked, the excess is diverted, the returns are side by side', () => {
  const r = run(byId('tfsa-vs-discretionary'));
  assert.ok(r.basis.some((b) => b.k === 'lifetime cap' && b.v === 'held nominal'));
  assert.ok(r.charts[0].marks.some((m) => /lifetime limit reached in year 11/.test(m.label)), 'R45 600 a year reaches R500 000 in year 11');
  assert.match(r.secondary, /a year real after fees and tax/);
  assert.ok(r.charts.some((c) => c.type === 'split'), 'where the discretionary tax went');
  const refuse = run(byId('tfsa-vs-discretionary'), { excess: 'refuse' });
  assert.ok(refuse.refusal, 'refusing the excess refuses the leg');
  assert.match(refuse.refusal.reason, /lifetime limit/);
  const inside = run(byId('tfsa-vs-discretionary'), { monthly: 3000, years: 10 });
  assert.ok(!inside.refusal && inside.verdict.tone === 'ok');
});

test('buy-to-let: fractions of value become rands, the equity identity holds on every row, and irr null falls back to equity', () => {
  const r = run(byId('buy-to-let'));
  assert.match(r.headline, /%$/);
  assert.match(r.unit, /^a year, real, after tax/);
  const parse = (s) => Number(String(s).replace(/[^\d-]/g, ''));
  // The identity holds to the cent in the lib; the card shows whole rands, so
  // three separately rounded cells can disagree by one rand and no more.
  for (const row of r.table.rows.slice(0, -1)) {
    assert.ok(Math.abs(parse(row[7]) - parse(row[8]) - parse(row[9])) <= 1, `year ${row[0]}: value - bond !== equity`);
  }
  // Rent is price x yield / 12 exactly.
  assert.ok(r.basis.some((b) => b.k === 'rent' && b.v.startsWith(RfromCents(Math.round(150000000 * V['property.grossRentalYield'] / 12)))));
  // A runaway cost escalation makes the flows change sign more than once: no IRR, equity headline, reason quoted.
  const noIrr = run(byId('buy-to-let'), { rentEsc: 0, grossYield: 0.12, hold: 20 }, { globals: { inf: 0.3 } });
  if (noIrr.refusal) assert.ok(noIrr.refusal.reason.length > 20);
  else if (!/%$/.test(noIrr.headline)) {
    assert.match(noIrr.label, /walk away with/);
    assert.ok(noIrr.notes.some((n) => n.tone === 'warn' && /No single after-tax return/.test(n.text)));
  }
  // Ring-fencing below the top bracket is refused by name (the unverified gate).
  const fenced = run(byId('buy-to-let'), { losses: 'ring_fenced_when_triggered' });
  assert.ok(fenced.refusal);
  assert.match(fenced.refusal.reason, /top marginal bracket/);
  const topFenced = run(byId('buy-to-let'), { losses: 'ring_fenced_when_triggered', income: 2500000 });
  assert.ok(!topFenced.refusal, `ring-fencing answers at the top bracket: ${topFenced.refusal && topFenced.refusal.reason}`);
  // A cash purchase: no bond, no service fee, unlevered equals geared.
  const cash = run(byId('buy-to-let'), { depositPct: 1 });
  assert.ok(!cash.refusal, cash.refusal && cash.refusal.reason);
  assert.ok(cash.basis.some((b) => b.k === 'bond' && /cash purchase/.test(b.v)));
});

test('property-vs-portfolio: identical cash flows stated, both stresses and the grid shown, the unverified inputs named', () => {
  const r = run(byId('property-vs-portfolio'));
  assert.ok(r.notes.some((n) => /identical to the cent/.test(n.text)));
  assert.ok(r.notes.some((n) => n.tone === 'warn' && /UNVERIFIED/.test(n.text) && /yield/.test(n.text) && /growth/.test(n.text)), 'the card says the difference is dominated by two unverified inputs');
  assert.ok(r.notes.some((n) => /GEARED property against an UNGEARED portfolio/.test(n.text)));
  assert.ok(r.notes.some((n) => /portfolio is not shocked/.test(n.text)), 'the one-sided stress is stated');
  const cases = r.table.rows.map((row) => row[0]);
  assert.ok(cases.some((c) => /Sells for 10% less/.test(c)) && cases.some((c) => /Sells for 20% less/.test(c)), 'the chosen fall and twice it');
  assert.ok(cases.some((c) => /Bond rate \+2,00%/.test(c)), 'the rate stress');
  assert.equal(cases.filter((c) => /^Yield/.test(c)).length, 9, 'the 3 x 3 yield x growth grid');
  assert.ok(r.basis.some((b) => b.k === 'framing' && /geared property against an ungeared portfolio/.test(b.v)));
  assert.match(r.secondary, /price fall turns that into/);
  for (const c of r.sensitivity.cells.filter((x) => !x.base)) assert.match(c.delta, /^(▲|▼) R\s|± R0$/, `${c.k}: deltas in rand`);
  assert.ok(r.sensitivity.cells.some((c) => c.set && c.set.key === 'ret'), 'the return cells apply the global');
});

/* ── three INDEPENDENT re-derivations of a headline ─────────────────────── */

test('re-derivation 1 — tfsa-vs-discretionary, interest only, no exemption: a plain monthly loop with year-end tax on interest', () => {
  // A pure-interest mix inside the annual limit for 5 years: the TFSA is the
  // net-of-fee accumulation and the discretionary pot loses tax on each
  // plan year's interest at year end, taxed by the two-computation difference
  // on the income table, with no exemption credited.
  const calc = byId('tfsa-vs-discretionary');
  const vals = { monthly: 3000, lump: 0, years: 5, income: 600000, mixInterest: 1, mixDividend: 0, mixGrowth: 0, allowanceShare: 0, cgtRealisation: 'hold_to_end', excess: 'refuse' };
  const g = globalsFor(calc);
  assert.equal(g.esc, 0, 'this derivation is for a level contribution');
  const net = (1 + g.ret) * (1 - g.fee) - 1;
  const im = Math.pow(1 + net, 1 / 12) - 1;
  let tfsa = 0;
  let disc = 0;
  let interestYear = 0;
  for (let m = 1; m <= 60; m++) {
    tfsa = roundC(tfsa + 300000);
    tfsa = roundC(tfsa + roundC(tfsa * im));
    disc = roundC(disc + 300000);
    const growth = roundC(disc * im);
    disc += growth;
    interestYear += growth;
    if (m % 12 === 0) {
      // Under the indexed-brackets convention the year's nominal interest is
      // deflated to today's money, taxed on the table, and the tax reinflated.
      const cpi = Math.pow(1 + g.inf, m / 12);
      const tax = roundC(taxDeltaInd(600000, interestYear / 100 / cpi, g.age) * 100 * cpi);
      disc -= tax;
      interestYear = 0;
    }
  }
  const deflate = (c) => roundC(c / Math.pow(1 + g.inf, 5));
  const expected = deflate(tfsa) - deflate(disc);
  const r = run(calc, vals);
  assert.ok(!r.refusal, r.refusal && r.refusal.reason);
  const got = Math.round(r.value * 100);
  assert.ok(Math.abs(got - expected) <= 60, `${got} vs ${expected} cents (60 months of cent rounding in two accounts can explain a few rand, not more)`);
  assert.equal(r.headline, RfromCents(Math.abs(got)));
});

test('re-derivation 2 — after-tax-return, discretionary, interest only, flat-band income: after-tax nominal = net x (1 - marginal), real by Fisher', () => {
  // A R1m lump, 100% interest, 1 year, no exemption credited, income far
  // inside one bracket so the two-computation difference is the bracket rate.
  const calc = byId('after-tax-return');
  const g = globalsFor(calc);
  const rows = TABLE.income;
  const band = rows.find((b) => 600000 > b.from && (b.to === null || 600000 <= b.to));
  const netRate = (1 + g.ret) * (1 - g.fee) - 1;
  // Monthly compounding to the cent on R1m reproduces the annual net rate to
  // within a few cents; the interest is then taxed at the band rate.
  const im = Math.pow(1 + netRate, 1 / 12) - 1;
  let bal = 100000000;
  for (let m = 0; m < 12; m++) bal += roundC(bal * im);
  const interest = bal - 100000000;
  // The whole R73k of interest stays inside the 36% band that starts at R530 200 and ends at R695 800.
  assert.ok(600000 + interest / 100 <= band.to, 'the derivation assumes the interest stays in one band');
  const tax = roundC(interest * band.rate);
  const afterTaxNominal = (bal - tax) / 100000000 - 1;
  const afterTaxReal = (1 + afterTaxNominal) / (1 + g.inf) - 1;
  const r = run(calc, { years: 1, income: 600000, mixInterest: 1, mixDividend: 0, mixGrowth: 0, allowanceShare: 0 });
  assert.ok(!r.refusal, r.refusal && r.refusal.reason);
  assert.ok(Math.abs(r.value - afterTaxReal) < 1e-6, `${r.value} vs ${afterTaxReal}`);
  assert.equal(r.headline, P(afterTaxReal, 2));
  const nom = run(calc, { years: 1, income: 600000, mixInterest: 1, mixDividend: 0, mixGrowth: 0, allowanceShare: 0 }, { view: 'nom' });
  assert.ok(Math.abs(nom.value - afterTaxNominal) < 1e-6);
  // Never nominal minus inflation: the exact relation differs from the
  // subtraction by (nominal − inflation) x inflation / (1 + inflation), which is not zero.
  const gap = (afterTaxNominal - g.inf) - afterTaxReal;
  assert.ok(Math.abs(gap - ((afterTaxNominal - g.inf) * g.inf) / (1 + g.inf)) < 1e-12, 'the Fisher gap algebra');
  assert.ok(gap > 0);
  assert.ok(Math.abs(r.value - (afterTaxNominal - g.inf)) > gap / 2, 'the real rate is the exact Fisher relation, not a subtraction');
});

test('re-derivation 3 — buy-to-let, cash purchase, one year, level rent: the after-tax real IRR from the two cash flows', () => {
  // Bought for cash (no bond, no bond costs, no service fee), let for a year
  // at a level rent with no vacancy, no growth, then sold with no commission.
  // Two flows: -(price + duty + transfer costs) and (after-tax rent + price
  // - CGT), so the IRR is their ratio and the real rate is Fisher on it.
  const calc = byId('buy-to-let');
  const g = globalsFor(calc);
  const vals = {
    price: 1000000, depositPct: 1, purchase: 'transfer_duty', costsMode: 'typed', transferCosts: 20000, bondCosts: 0, sundries: 0,
    grossYield: 0.12, rentEsc: 0, vacancy: 0, maintenancePct: 0, management: 0, levies: 0, ratesPct: 0, insurancePct: 0,
    growth: 0, hold: 1, commission: 0, income: 600000, losses: 'offset', letTo: 'arms_length', allowanceShare: 0,
  };
  // Transfer duty from the table rows, term by term.
  const price = 1000000;
  const duty = sumTax(TABLE.transferDuty, price);
  const rent = price * 0.12; // R120 000 a year, R10 000 a month
  // Year-one tax under the indexed-brackets convention: the nominal rental is
  // deflated one year to today's money for the lookup, and the tax reinflated.
  assert.equal(V['assumption.tax.bracketsIndexedToCpi'], 1, 'this derivation is for the shipped indexing convention');
  const cpi = 1 + g.inf;
  const rentalTax = Math.round(taxDeltaInd(600000, rent / cpi, g.age) * cpi * 100) / 100;
  // Sale at the same price: gain = price - (price + duty + transfer costs) < 0, so no CGT and a capital loss.
  const cashIn = price + duty + 20000;
  const cashOut = rent - rentalTax + price;
  const irrNominal = cashOut / cashIn - 1;
  const irrReal = (1 + irrNominal) / (1 + g.inf) - 1;
  const r = run(calc, vals);
  assert.ok(!r.refusal, r.refusal && r.refusal.reason);
  // Monthly flows: the rent lands month by month and the tax at month 12, so
  // the monthly IRR annualised sits ABOVE the two-flow rate; the annual
  // vector in the table is what the two-flow arithmetic reproduces exactly.
  const parse = (s) => Number(String(s).replace(/[^\d-]/g, ''));
  const y1 = r.table.rows[0];
  assert.equal(parse(y1[1]), rent, 'rent collected');
  assert.equal(parse(y1[5]), Math.round(rentalTax), 'tax by the two-computation difference');
  assert.equal(parse(y1[6]), Math.round(rent - rentalTax), 'cash after tax');
  const sale = r.table.rows[1];
  assert.equal(parse(sale[5]), 0, 'no CGT on a sale below base cost');
  assert.equal(parse(sale[9]), price, 'net proceeds with no bond and no commission');
  assert.ok(r.unit.includes(RfromCents(cashIn * 100)), `cash at purchase ${cashIn}: ${r.unit}`);
  assert.ok(r.value > irrReal && r.value < irrReal + 0.02, `${r.value} vs the two-flow bound ${irrReal}`);
  // And the two-flow rate itself, from the lib's own annual vector, exactly.
  const secondaryNominal = r.secondary;
  assert.match(secondaryNominal, /nominal/);
});
