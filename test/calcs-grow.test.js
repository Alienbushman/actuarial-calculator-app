// Tests for src/ui/calcs/grow.js — the "Save & grow" calculators.
//
// The likeliest bug in a calculator file is a BINDING bug: the wrong shape
// handed to a strict lib function, which throws a TypeError the moment a
// person opens the page. So every compute() is run headless, on its defaults
// and on a battery of hostile inputs, and a TypeError or ReferenceError fails
// the suite while a written refusal passes.
//
// Three or more headlines are then re-derived INDEPENDENTLY — term-by-term
// sums and closed forms written out here, sharing no code with the lib — so a
// binding that runs but asks the lib the wrong question is caught too.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { CALCULATORS } from '../src/ui/calcs/grow.js';
import { defaultGlobals, GLOBALS } from '../src/ui/store.js';
import { withOverrides, value } from '../src/lib/assumptions.js';
import { transformModule } from '../scripts/build.js';

const SOURCE = readFileSync(new URL('../src/ui/calcs/grow.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const SET = withOverrides({});
const G = defaultGlobals();
const GLOBAL_KEYS = new Set(GLOBALS.map((g) => g.key));
const KINDS = new Set(['money', 'pct', 'num', 'enum', 'bool', 'text']);
const EXPECTED_IDS = [
  'monthly-saving', 'lump-sum-growth', 'lump-plus-monthly', 'saving-target', 'required-return',
  'time-to-target', 'todays-money', 'fee-drag', 'tfsa-headroom',
];
const byId = Object.fromEntries(CALCULATORS.map((c) => [c.id, c]));

/* ── harness ─────────────────────────────────────────────────────────── */

function defaults(calc) {
  return Object.fromEntries(calc.inputs.map((i) => [i.key, i.dflt]));
}

/** ONLY the declared globals — an undeclared read comes back undefined and fails loudly. */
function globalsFor(calc, over = {}) {
  const out = {};
  for (const k of calc.uses) out[k] = Object.prototype.hasOwnProperty.call(over, k) ? over[k] : G[k];
  return out;
}

function run(calc, vals = {}, gOver = {}, view = 'real', set = SET) {
  return calc.compute(
    Object.freeze({ ...defaults(calc), ...vals }),
    Object.freeze(globalsFor(calc, gOver)),
    { view, set }
  );
}

/** Every rand amount in a string, in order: "R 4 387 465 … R 10 581 311" -> [4387465, 10581311]. */
function randsIn(text) {
  const out = [];
  for (const m of String(text).matchAll(/(-?)R\s?(\d{1,3}(?:\s\d{3})*)(?![\d,])/g)) {
    out.push((m[1] ? -1 : 1) * Number(m[2].replace(/\s/g, '')));
  }
  return out;
}

/** The first percentage in a string as a decimal: "3,83% a year" -> 0.0383. */
function pctIn(text) {
  const m = /(-?\d+)[,.](\d+)\s?%/.exec(String(text).replace(/−/g, '-'));
  assert.ok(m, `no percentage in ${JSON.stringify(text)}`);
  return Number(`${m[1]}.${m[2]}`) / 100;
}

function checkChart(spec, where) {
  assert.ok(typeof spec.caption === 'string' && spec.caption.length > 0, `${where}: chart needs a caption`);
  if (spec.type === 'split') {
    assert.ok(Array.isArray(spec.segments) && spec.segments.length > 0, `${where}: split with no segments`);
    for (const s of spec.segments) {
      assert.ok(typeof s.label === 'string' && s.label, `${where}: segment label`);
      assert.ok(Number.isFinite(s.value), `${where}: segment ${s.label} value ${s.value}`);
      assert.ok(['accent', 'muted', 'warn', 'ok', 'danger'].includes(s.tone), `${where}: tone ${s.tone}`);
    }
    return;
  }
  assert.equal(spec.type, 'line', `${where}: chart type`);
  assert.ok(typeof spec.desc === 'string' && /[.]$/.test(spec.desc), `${where}: desc must be a real sentence`);
  const xs = spec.x.values;
  assert.ok(Array.isArray(xs) && xs.length >= 2, `${where}: x needs two points`);
  assert.ok(xs.every(Number.isFinite), `${where}: x values finite`);
  assert.ok(['age', 'year', 'int'].includes(spec.x.format), `${where}: x format`);
  assert.ok(spec.series.length > 0, `${where}: no series`);
  for (const s of spec.series) {
    assert.equal(s.values.length, xs.length, `${where}: series ${s.key} length`);
    assert.ok(s.values.every(Number.isFinite), `${where}: series ${s.key} finite`);
    assert.ok(['serie--real', 'serie--nominal', 'serie--scenario', 'serie--baseline'].includes(s.className), `${where}: className ${s.className}`);
  }
  for (const b of spec.bands || []) {
    assert.equal(b.lower.length, xs.length, `${where}: band lower length`);
    assert.equal(b.upper.length, xs.length, `${where}: band upper length`);
  }
  for (const m of spec.marks || []) assert.ok(Number.isFinite(m.x) && typeof m.label === 'string', `${where}: mark`);
  assert.ok(['R', 'pct'].includes(spec.yFormat), `${where}: yFormat`);
}

/** The Result contract, checked field by field. */
function checkResult(r, where) {
  assert.ok(r && typeof r === 'object', `${where}: no result`);
  assert.ok(!r.refusal, `${where}: refused — ${r.refusal && r.refusal.reason}`);
  assert.equal(typeof r.headline, 'string', `${where}: headline must be a string`);
  assert.ok(r.headline.trim().length > 0 && r.headline !== '—', `${where}: empty headline`);
  assert.equal(typeof r.unit, 'string', `${where}: unit must be a string`);
  assert.ok(r.unit.trim().length > 0, `${where}: a number with no basis`);
  assert.ok(typeof r.sentence === 'string' && /^You /.test(r.sentence), `${where}: sentence must restate the inputs, second person`);
  assert.ok(typeof r.method === 'string' && r.method.length > 20, `${where}: method`);
  assert.ok(Array.isArray(r.basis) && r.basis.length > 0, `${where}: basis`);
  for (const b of r.basis) assert.ok(typeof b.v === 'string' && b.v.length > 0, `${where}: basis entry`);
  for (const n of r.notes || []) {
    assert.ok(['info', 'warn', 'danger'].includes(n.tone), `${where}: note tone ${n.tone}`);
    assert.ok(typeof n.text === 'string' && n.text.length > 0 && !/undefined|NaN/.test(n.text), `${where}: note text ${n.text}`);
  }
  for (const text of [r.headline, r.unit, r.secondary, r.sentence, r.verdict && r.verdict.text]) {
    if (text != null) assert.ok(!/undefined|NaN|\[object/.test(text), `${where}: leaked a bad value into "${text}"`);
  }
  if (r.verdict) assert.ok(['ok', 'warn', 'danger'].includes(r.verdict.tone), `${where}: verdict tone`);
  for (const [k, spec] of (r.charts || []).entries()) checkChart(spec, `${where} chart ${k}`);
  if (r.table) {
    assert.ok(Array.isArray(r.table.columns) && r.table.columns.length > 0, `${where}: table columns`);
    for (const row of r.table.rows) assert.equal(row.length, r.table.columns.length, `${where}: table row width`);
    if (r.table.finalRow != null) assert.ok(r.table.finalRow < r.table.rows.length, `${where}: finalRow`);
  }
  if (r.sensitivity) {
    const cells = r.sensitivity.cells;
    assert.ok(cells.length >= 3 && cells[0].base, `${where}: sensitivity cells`);
    for (const c of cells.slice(1)) {
      assert.ok(c.set && GLOBAL_KEYS.has(c.set.key), `${where}: sensitivity cell must be a one-click what-if on a real global`);
    }
  }
  for (const a of r.assumptions || []) {
    assert.ok(['law', 'statistic', 'assumption'].includes(a.tier), `${where}: ledger tier`);
  }
}

function isBindingBug(err) {
  return err instanceof TypeError || err instanceof ReferenceError || err instanceof SyntaxError;
}

/* ── the descriptors ─────────────────────────────────────────────────── */

test('exactly the nine listed calculators, in the g-grow group, with stable ids', () => {
  assert.deepEqual(CALCULATORS.map((c) => c.id), EXPECTED_IDS);
  assert.equal(new Set(CALCULATORS.map((c) => c.id)).size, CALCULATORS.length, 'ids must be unique');
});

for (const calc of CALCULATORS) {
  test(`${calc.id}: descriptor is complete and well formed`, () => {
    for (const field of ['id', 'group', 'title', 'question', 'uses', 'inputs', 'compute']) {
      assert.ok(field in calc, `missing ${field}`);
    }
    assert.match(calc.id, /^[a-z0-9]+(-[a-z0-9]+)*$/, 'ids are kebab-case URL slugs');
    assert.equal(calc.group, 'g-grow');
    assert.equal(typeof calc.compute, 'function');
    assert.ok(typeof calc.title === 'string' && calc.title.length > 0);
    // Verb-first or question-shaped, never a bare noun.
    assert.ok(/\?$/.test(calc.title) || /^(What|How|When|Where|Convert|Save|Grow|Find|Work)\b/.test(calc.title), `title "${calc.title}"`);
    assert.ok(typeof calc.question === 'string' && calc.question.length > 10);
    assert.ok(Array.isArray(calc.synonyms) && calc.synonyms.length >= 3, 'synonyms are what people type');
    assert.ok(Array.isArray(calc.uses));
    for (const k of calc.uses) assert.ok(GLOBAL_KEYS.has(k), `uses "${k}", which is not a global`);
    assert.equal(new Set(calc.uses).size, calc.uses.length, 'a global declared twice');
    const keys = new Set();
    for (const i of calc.inputs) {
      assert.ok(typeof i.key === 'string' && i.key.length > 0, 'input key');
      assert.ok(!keys.has(i.key), `input ${i.key} declared twice`);
      assert.ok(!GLOBAL_KEYS.has(i.key), `input ${i.key} shadows a global`);
      keys.add(i.key);
      assert.ok(typeof i.label === 'string' && i.label.length > 0, `${i.key}: label`);
      assert.ok(KINDS.has(i.kind), `${i.key}: kind ${i.kind}`);
      assert.ok('dflt' in i && i.dflt !== undefined && i.dflt !== null, `${i.key}: dflt`);
      if (i.kind === 'enum') {
        assert.ok(Array.isArray(i.options) && i.options.length >= 2, `${i.key}: options`);
        assert.ok(i.options.some(([v]) => v === i.dflt), `${i.key}: dflt is not one of its options`);
      }
      if (i.kind === 'money' || i.kind === 'num' || i.kind === 'pct') {
        assert.ok(Number.isFinite(i.dflt), `${i.key}: numeric default`);
        if (i.min != null) assert.ok(i.dflt >= i.min, `${i.key}: default below min`);
        if (i.max != null) assert.ok(i.dflt <= i.max, `${i.key}: default above max`);
      }
    }
  });
}

/* ── every compute on its defaults, both views ───────────────────────── */

for (const calc of CALCULATORS) {
  for (const view of ['real', 'nom']) {
    test(`${calc.id}: defaults produce an answer, not a refusal (view ${view})`, () => {
      const r = run(calc, {}, {}, view);
      checkResult(r, `${calc.id}/${view}`);
    });
  }
}

test('the sensitivity strip\'s "As assumed" cell restates the headline, both views', () => {
  for (const calc of CALCULATORS) {
    for (const view of ['real', 'nom']) {
      const r = run(calc, {}, {}, view);
      if (!r.sensitivity) continue;
      assert.equal(r.sensitivity.cells[0].v, r.headline, `${calc.id}/${view}: base cell ${r.sensitivity.cells[0].v} vs headline ${r.headline}`);
    }
  }
});

test('every projection that depends on a return or inflation carries a sensitivity strip', () => {
  for (const calc of CALCULATORS) {
    if (!calc.uses.some((k) => k === 'ret' || k === 'inf')) continue;
    if (calc.id === 'tfsa-headroom') continue; // its headline is limit arithmetic; inflation only deflates the penalty
    const r = run(calc);
    assert.ok(r.sensitivity && r.sensitivity.cells.length >= 3, `${calc.id}: no sensitivity`);
  }
});

test("money projections headline today's money, with nominal secondary; the view toggle swaps them", () => {
  for (const id of ['monthly-saving', 'lump-sum-growth', 'lump-plus-monthly', 'fee-drag']) {
    const real = run(byId[id], {}, {}, 'real');
    const nom = run(byId[id], {}, {}, 'nom');
    assert.equal(real.unit, "in today's money", `${id}: real unit`);
    assert.match(real.secondary, /nominal after \d+ years?$/, `${id}: real secondary`);
    assert.match(nom.unit, /^nominal after \d+ years?$/, `${id}: nominal unit says it is nominal`);
    assert.match(nom.secondary, /in today's money/, `${id}: nominal secondary`);
    assert.equal(real.headline, nom.secondary.replace(/ in today's money$/, ''), `${id}: swap is a swap`);
  }
});

/* ── hostile inputs: refusal or result, never a binding bug ──────────── */

function perturbations(calc) {
  const d = defaults(calc);
  const map = (fn) => Object.fromEntries(calc.inputs.map((i) => [i.key, fn(i, d[i.key])]));
  const numeric = (i) => i.kind === 'money' || i.kind === 'num' || i.kind === 'pct';
  const sets = [
    { name: 'zeros', vals: map((i, v) => (numeric(i) ? 0 : v)), g: {} },
    { name: 'extremes', vals: map((i, v) => (i.kind === 'money' ? 1e12 : i.kind === 'num' ? 100 : v)), g: {} },
    { name: 'one-year terms', vals: map((i, v) => (i.kind === 'num' ? 1 : v)), g: {} },
    { name: 'zero rates', vals: d, g: { inf: 0, ret: 0, fee: 0, esc: 0 } },
    { name: 'negative real return', vals: d, g: { ret: 0.02, inf: 0.08, fee: 0.02 } },
    { name: 'negative nominal return', vals: d, g: { ret: -0.3, inf: 0.1, fee: 0.03, esc: 0.05 } },
    { name: 'deflation', vals: d, g: { inf: -0.02 } },
    { name: 'high rates', vals: d, g: { ret: 0.4, inf: 0.3, fee: 0.08, esc: 0.3 } },
    { name: 'escalating contributions', vals: d, g: { esc: 0.06 } },
    { name: 'fee of 100%', vals: d, g: { fee: 1 } },
    { name: 'negative money', vals: map((i, v) => (i.kind === 'money' ? -1000 : v)), g: {} },
    { name: 'fractional years', vals: map((i, v) => (i.kind === 'num' ? 2.37 : v)), g: {} },
    { name: 'tiny amounts', vals: map((i, v) => (i.kind === 'money' ? 0.01 : v)), g: {} },
    { name: 'garbage', vals: map((i, v) => (i.kind === 'enum' ? 'nonsense' : numeric(i) ? NaN : v)), g: {} },
    { name: 'undefined globals', vals: d, g: { inf: undefined, ret: undefined, fee: undefined, esc: undefined } },
  ];
  for (const i of calc.inputs.filter((x) => x.kind === 'enum')) {
    for (const [opt] of i.options) sets.push({ name: `${i.key}=${opt}`, vals: { ...d, [i.key]: opt }, g: {} });
  }
  return sets;
}

for (const calc of CALCULATORS) {
  test(`${calc.id}: hostile inputs give a refusal or a result, never a TypeError/ReferenceError`, () => {
    let answered = 0;
    let refused = 0;
    for (const p of perturbations(calc)) {
      for (const view of ['real', 'nom']) {
        const where = `${calc.id} [${p.name}, ${view}]`;
        let r;
        try {
          r = run(calc, p.vals, p.g, view);
        } catch (err) {
          assert.ok(!isBindingBug(err), `${where}: binding bug — ${err && err.stack}`);
          // A lib refusal that escaped: acceptable only if it carries words for a person.
          assert.ok(err && typeof (err.reason || err.message) === 'string' && (err.reason || err.message).length > 10,
            `${where}: an error with no written reason`);
          refused++;
          continue;
        }
        if (r && r.refusal) {
          assert.ok(typeof r.refusal.title === 'string' && r.refusal.title.length > 0, `${where}: refusal title`);
          assert.ok(typeof r.refusal.reason === 'string' && r.refusal.reason.length > 10, `${where}: refusal reason`);
          refused++;
        } else {
          checkResult(r, where);
          answered++;
        }
      }
    }
    assert.ok(answered > 0, `${calc.id}: every perturbation refused — the battery is not exercising it`);
    // Garbage has to be refused somewhere; a calculator that answers NaN inputs is fabricating.
    assert.ok(refused > 0, `${calc.id}: nothing was refused, not even garbage`);
  });
}

/* ── independent re-derivations ──────────────────────────────────────── */

/** Net annual effective return after an annual fee: (1+r)(1-f)-1, written out. */
function netAnnual(ret, fee) { return (1 + ret) * (1 - fee) - 1; }
/** The monthly rate equivalent to an annual effective rate — geometric, never /12. */
function monthly(annual) { return Math.pow(1 + annual, 1 / 12) - 1; }

test('monthly-saving: the headline equals a payment-by-payment sum, both cashflow readings', () => {
  const calc = byId['monthly-saving'];
  const i = monthly(netAnnual(G.ret, G.fee));
  const n = 240;
  const cpi = Math.pow(1 + G.inf, 20);

  let level = 0;
  for (let t = 1; t <= n; t++) level += 20000 * Math.pow(1 + i, n - t); // end of month t, grows n-t months
  const r = run(calc);
  assert.ok(Math.abs(randsIn(r.headline)[0] - level / cpi) <= 1, `level: ${r.headline} vs ${level / cpi}`);
  assert.ok(Math.abs(randsIn(r.secondary)[0] - level) <= 1, `level nominal: ${r.secondary} vs ${level}`);
  assert.match(r.secondary, /nominal after 20 years/);

  let linked = 0;
  for (let t = 1; t <= n; t++) {
    const pay = 20000 * Math.pow(1 + G.inf, Math.floor((t - 1) / 12)); // steps on each anniversary
    linked += pay * Math.pow(1 + i, n - t);
  }
  const rl = run(calc, { shape: 'inflation', steps: 'annual' });
  assert.ok(Math.abs(randsIn(rl.headline)[0] - linked / cpi) <= 1, `linked: ${rl.headline} vs ${linked / cpi}`);

  // Advance timing: every payment gets one more month.
  let adv = 0;
  for (let t = 1; t <= n; t++) adv += 20000 * Math.pow(1 + i, n - t + 1);
  const ra = run(calc, { timing: 'advance' });
  assert.ok(Math.abs(randsIn(ra.headline)[0] - adv / cpi) <= 1, `advance: ${ra.headline} vs ${adv / cpi}`);
});

test('monthly-saving: both readings are shown, and the one the headline did NOT use is quoted', () => {
  const r = run(byId['monthly-saving']);
  const rl = run(byId['monthly-saving'], { shape: 'inflation' });
  const allText = (x) => (x.notes || []).map((n) => n.text).join(' ');
  // The level headline quotes the inflation-linked figure, and vice versa.
  assert.ok(randsIn(allText(r)).includes(randsIn(rl.headline)[0]), 'level card must quote the rising reading');
  assert.ok(randsIn(allText(rl)).includes(randsIn(r.headline)[0]), 'rising card must quote the level reading');
  assert.match(allText(r), /headline reads/);
  assert.equal(r.table.rows.length, 2, 'the fork table has both readings');
  assert.match(r.table.rows[0][0], /headline/);
  assert.match(rl.table.rows[1][0], /headline/);
});

test("monthly-saving: at the spec's 9% / 5.5% / no-fee case the two readings are the documented pair, ~50% apart", () => {
  // The fork note in contributions.js: R4,379,060 and R6,570,416 in today's money.
  const calc = byId['monthly-saving'];
  const gOver = { ret: 0.09, inf: 0.055, fee: 0 };
  const level = randsIn(run(calc, {}, gOver).headline)[0];
  const linked = randsIn(run(calc, { shape: 'inflation', steps: 'annual' }, gOver).headline)[0];
  assert.ok(Math.abs(level - 4379060) <= 1, `level ${level}`);
  assert.ok(Math.abs(linked - 6570416) <= 1, `linked ${linked}`);
  assert.ok(linked / level - 1 > 0.5, 'they differ by more than half');
});

test('lump-sum-growth: closed form A((1+r)(1-f))^n / (1+pi)^n', () => {
  const r = run(byId['lump-sum-growth']);
  const a = defaults(byId['lump-sum-growth']).amount;
  const nominal = a * Math.pow(netAnnual(G.ret, G.fee) + 1, 10);
  assert.ok(Math.abs(randsIn(r.headline)[0] - nominal / Math.pow(1 + G.inf, 10)) <= 1, r.headline);
  assert.ok(Math.abs(randsIn(r.secondary)[0] - nominal) <= 1, r.secondary);
});

test('fee-drag: lump only, drag = A[(1+r)^n - (1+r_net)^n], deflated; with contributions, two explicit sums', () => {
  const calc = byId['fee-drag'];
  const A = 400000;
  const n = 20;
  const lumpOnly = run(calc, { lump: A, monthly: 0, years: n });
  const rNet = netAnnual(G.ret, G.fee);
  const drag = A * (Math.pow(1 + G.ret, n) - Math.pow(1 + rNet, n));
  assert.ok(Math.abs(randsIn(lumpOnly.headline)[0] - drag / Math.pow(1 + G.inf, n)) <= 1, lumpOnly.headline);
  assert.ok(Math.abs(randsIn(lumpOnly.secondary)[0] - drag) <= 1, lumpOnly.secondary);
  // Share of the no-fee pot, lump only: 1 - ((1+r_net)/(1+r))^n.
  const share = 1 - Math.pow((1 + rNet) / (1 + G.ret), n);
  assert.ok(Math.abs(pctIn(lumpOnly.verdict.text) - share) < 0.0006, lumpOnly.verdict.text);

  const withMonthly = run(calc); // defaults: R400k + R5k/month, 20 years, arrear
  const ig = monthly(G.ret);
  const inet = monthly(rNet);
  let gross = A * Math.pow(1 + ig, 240);
  let net = A * Math.pow(1 + inet, 240);
  for (let t = 1; t <= 240; t++) {
    gross += 5000 * Math.pow(1 + ig, 240 - t);
    net += 5000 * Math.pow(1 + inet, 240 - t);
  }
  assert.ok(Math.abs(randsIn(withMonthly.secondary)[0] - (gross - net)) <= 2, withMonthly.secondary);
});

test("todays-money: division by (1+pi)^n, both directions, and the halving time", () => {
  const calc = byId['todays-money'];
  const back = run(calc);
  assert.ok(Math.abs(randsIn(back.headline)[0] - 1e6 / Math.pow(1 + G.inf, 20)) <= 1, back.headline);
  assert.equal(back.unit, "in today's money");
  const fwd = run(calc, { direction: 'to-future' });
  assert.ok(Math.abs(randsIn(fwd.headline)[0] - 1e6 * Math.pow(1 + G.inf, 20)) <= 1, fwd.headline);
  assert.match(fwd.unit, /^nominal/);
  // ln 2 / ln(1.045) = 15.75 years -> "15 years 9 months".
  const years = Math.log(2) / Math.log(1 + G.inf);
  const whole = Math.floor(years);
  const months = Math.round((years - whole) * 12);
  assert.match(back.notes[0].text, new RegExp(`${whole} years ${months} months`));
});

test('saving-target: the headline is the whole-rand ceiling of target / sum of growth factors', () => {
  const r = run(byId['saving-target']);
  const i = monthly(netAnnual(G.ret, G.fee));
  const targetNominal = 5000000 * Math.pow(1 + G.inf, 20);
  let s = 0;
  for (let t = 1; t <= 240; t++) s += Math.pow(1 + i, 240 - t);
  const exact = targetNominal / s;
  const got = randsIn(r.headline)[0];
  assert.ok(got >= exact, `rounded DOWN: ${got} < ${exact}`);
  assert.ok(got - exact < 1.0001, `more than a rand above: ${got} vs ${exact}`);
  assert.match(r.unit, /^\/ month/);
});

test('time-to-target: a month-by-month balance simulation lands on the same whole month', () => {
  const r = run(byId['time-to-target']);
  const i = monthly(netAnnual(G.ret, G.fee));
  let bal = 100000;
  let months = 0;
  while (bal / Math.pow(1 + G.inf, months / 12) < 2000000) {
    months++;
    bal = bal * (1 + i) + 5000; // arrear: the month's growth, then the payment
    assert.ok(months < 1200, 'simulation ran away');
  }
  const got = Number(/\((\d+) months?/.exec(r.unit)[1]);
  assert.equal(got, months);
  assert.ok(randsIn(r.secondary)[0] >= 2000000, 'the pot at that month meets the goal');
});

test('required-return: an independent bisection on the net annual rate agrees, real and before-fee', () => {
  const tNom = 5000000 * Math.pow(1 + G.inf, 20);
  const fv = (j) => {
    const m = monthly(j);
    let s = 0;
    for (let t = 1; t <= 240; t++) s += 20000 * Math.pow(1 + m, 240 - t);
    return s;
  };
  let lo = -0.5;
  let hi = 1;
  for (let k = 0; k < 200; k++) {
    const mid = (lo + hi) / 2;
    if (fv(mid) < tNom) lo = mid; else hi = mid;
  }
  const net = (lo + hi) / 2;
  const real = (1 + net) / (1 + G.inf) - 1;
  const gross = (1 + net) / (1 - G.fee) - 1;
  const r = run(byId['required-return']);
  assert.ok(Math.abs(pctIn(r.headline) - real) < 0.00006, `real ${r.headline} vs ${real}`);
  const rn = run(byId['required-return'], {}, {}, 'nom');
  assert.ok(Math.abs(pctIn(rn.headline) - gross) < 0.00006, `gross ${rn.headline} vs ${gross}`);
});

/* ── TFSA: limits come from the ACTIVE set, never from the source ────── */

function tfsaExpected(set, annual, used, years, inf) {
  const annualLimit = value('tfsa.annualLimit', set);
  const lifetime = value('tfsa.lifetimeLimit', set);
  const rate = value('tfsa.penaltyRate', set);
  let bindYear = null;
  let penalty = 0;
  let penaltyToday = 0;
  for (let y = 1; y <= 10000; y++) {
    const before = used + (y - 1) * annual;
    const after = before + annual;
    if (bindYear === null && after > lifetime) bindYear = y;
    if (y <= years) {
      const overAnnual = Math.max(0, annual - annualLimit);
      const overLife = Math.min(annual, Math.max(0, after - lifetime));
      const p = rate * Math.max(overAnnual, overLife);
      penalty += p;
      penaltyToday += p / Math.pow(1 + inf, y);
    }
    if (bindYear !== null && y >= years) break;
  }
  return { bindYear, penalty, penaltyToday };
}

test('tfsa-headroom: binding year and penalty re-derived from the active set', () => {
  const calc = byId['tfsa-headroom'];
  const r = run(calc);
  const d = defaults(calc);
  assert.equal(d.annual, value('tfsa.annualLimit', SET), 'the default is the shipped annual limit, read from the registry');
  const want = tfsaExpected(SET, d.annual, d.used, d.years, G.inf);
  assert.equal(r.headline, `Year ${want.bindYear}`);
  const amounts = randsIn(r.verdict.text);
  assert.ok(Math.abs(amounts[0] - want.penaltyToday) <= 1, `today's-money penalty ${amounts[0]} vs ${want.penaltyToday}`);
  assert.ok(Math.abs(amounts[1] - want.penalty) <= 1, `nominal penalty ${amounts[1]} vs ${want.penalty}`);
  assert.equal(r.verdict.tone, 'danger');
});

test('tfsa-headroom: an edited limit in ctx.set flows straight through', () => {
  const calc = byId['tfsa-headroom'];
  const set = withOverrides({ 'tfsa.lifetimeLimit': 400000, 'tfsa.annualLimit': 40000 });
  const r = run(calc, { annual: 46000 }, {}, 'real', set);
  const want = tfsaExpected(set, 46000, 0, 15, G.inf);
  assert.equal(r.headline, `Year ${want.bindYear}`);
  assert.ok(r.notes.some((n) => n.tone === 'danger' && /over the annual limit/.test(n.text)), 'over-the-annual-limit warning');
  assert.ok(Math.abs(randsIn(r.verdict.text)[1] - want.penalty) <= 1);
  const ledger = r.assumptions.map((a) => a.value).join(' ');
  assert.ok(randsIn(ledger).includes(400000) && randsIn(ledger).includes(40000), 'ledger shows the active limits');
});

test('tfsa-headroom: inside both limits there is no penalty', () => {
  const r = run(byId['tfsa-headroom'], { annual: 20000, years: 10 });
  assert.equal(r.verdict.tone, 'ok');
  assert.ok(r.table.rows.every((row) => randsIn(row[4])[0] === 0));
});

/* ── regressions from the adversarial review ─────────────────────────── */

/**
 * A month-by-month balance, written out: no lib call. shape 'level' | 'annual'
 * (steps on each anniversary) | 'monthly' (steps every month, geometrically);
 * `g` is the ANNUAL escalation. Returns the pot and the last payment made.
 */
function simulate({ lump = 0, pmt = 0, months, ret, fee, shape = 'level', g = 0, advance = false }) {
  const i = monthly(netAnnual(ret, fee));
  let bal = lump;
  let last = 0;
  for (let t = 1; t <= months; t++) {
    const p = shape === 'level' ? pmt
      : shape === 'annual' ? pmt * Math.pow(1 + g, Math.floor((t - 1) / 12))
        : pmt * Math.pow(1 + g, (t - 1) / 12);
    if (advance) bal += p;
    bal *= 1 + i;
    if (!advance) bal += p;
    last = p;
  }
  return { bal, last };
}

test('saving-target: "lands at" and the last payment describe the WHOLE-RAND headline, not the cent figure', () => {
  // Found: the note quoted the lib's achievedCents, which is where the CENT-rounded
  // amount lands. At defaults that said R12,058,573 while R22,793 a month lands at
  // R12,058,991 — R418 short, in a sentence that begins "Rounded up to the whole rand".
  const calc = byId['saving-target'];
  const cases = [
    { vals: {}, shape: 'level' },
    { vals: { shape: 'inflation', steps: 'annual' }, shape: 'annual' },
    { vals: { shape: 'inflation', steps: 'monthly', timing: 'advance', basis: 'nominal', target: 1e6, lump: 50000, years: 10 }, shape: 'monthly' },
    { vals: { target: 2e6, years: 25 }, g: { fee: 0 }, shape: 'level' },
  ];
  for (const c of cases) {
    const v = { ...defaults(calc), ...c.vals };
    const gg = { ...G, ...(c.g || {}) };
    const r = run(calc, c.vals, c.g || {});
    const pay = randsIn(r.headline)[0];
    const sim = simulate({
      lump: v.lump, pmt: pay, months: v.years * 12, ret: gg.ret, fee: gg.fee,
      shape: c.shape, g: gg.inf, advance: v.timing === 'advance',
    });
    const landing = r.notes.find((n) => /^Rounded up to the whole rand/.test(n.text));
    assert.ok(landing, `${JSON.stringify(c.vals)}: no landing note`);
    const [lands, lastPay] = randsIn(landing.text);
    assert.ok(Math.abs(lands - sim.bal) <= 1, `${JSON.stringify(c.vals)}: lands at ${lands}, whole-rand stream lands at ${sim.bal}`);
    const target = v.basis === 'todays' ? v.target * Math.pow(1 + gg.inf, v.years) : v.target;
    assert.ok(lands >= Math.floor(target), `${JSON.stringify(c.vals)}: the landing is below the goal`);
    if (c.shape !== 'level') {
      assert.ok(Math.abs(lastPay - sim.last) <= 1, `${JSON.stringify(c.vals)}: last payment ${lastPay} vs ${sim.last}`);
    }
    const line = r.charts.find((ch) => ch.type === 'line');
    const nominal = line.series.find((s) => s.key === 'nominal').values;
    assert.ok(Math.abs(nominal[nominal.length - 1] - sim.bal) <= 1, `${JSON.stringify(c.vals)}: the chart is not the headline plan`);
  }
});

test('sentences read right at the edges: deflation, and a zero term', () => {
  // Found by skimming the perturbation battery: "Fees take R 0 nominal — — of the
  // no-fee pot", "Inflation takes -22,4% of the buying power", and a payment
  // "rising to" a smaller figure when prices fall.
  const zero = run(byId['lump-plus-monthly'], { lump: 0, monthly: 0, years: 0 });
  assert.ok(zero.notes.every((n) => !/— —/.test(n.text)), zero.notes.map((n) => n.text).join(' | '));
  const deflating = run(byId['lump-sum-growth'], {}, { inf: -0.02 });
  const pp = deflating.notes.map((n) => n.text).join(' ');
  assert.ok(!/takes -/.test(pp), pp);
  assert.match(pp, /Falling prices raise the buying power of any fixed rand amount by 22,4% over 10 years/);
  const st = run(byId['saving-target'], {}, { inf: -0.02 });
  const alt = st.notes.find((n) => /^Moved with inflation instead/.test(n.text));
  const [first, last] = randsIn(alt.text);
  assert.ok(last < first, `${first} -> ${last}`);
  assert.match(alt.text, /falling to/);
  assert.match(run(byId['saving-target']).notes.find((n) => /^Moved with inflation/.test(n.text)).text, /rising to/);
});

test('saving-target: the other reading\'s last payment follows from ITS whole-rand first payment', () => {
  const r = run(byId['saving-target']);
  const alt = r.notes.find((n) => /^Moved with inflation instead/.test(n.text));
  const [first, last] = randsIn(alt.text);
  assert.ok(Math.abs(last - first * Math.pow(1 + G.inf, 19)) <= 1, `${first} rising to ${last}`);
});

test('monthly-saving: the rising leg quotes what its last payment buys today, not "roughly" the amount entered', () => {
  // Found: "each payment worth roughly R 20 000 of today's money". Under annual
  // steps paid in arrear every payment is worth LESS — the last one R19,139.
  for (const shape of ['level', 'inflation']) {
    const r = run(byId['monthly-saving'], { shape, steps: 'annual' });
    const leg = r.notes.find((n) => /^Rising with inflation:/.test(n.text));
    assert.ok(!/roughly/.test(leg.text), leg.text);
    const want = 20000 * Math.pow(1 + G.inf, 19) / Math.pow(1 + G.inf, 20);
    assert.ok(Math.abs(randsIn(leg.text).pop() - want) <= 1, `${leg.text} vs ${want}`);
  }
  const monthlySteps = run(byId['monthly-saving'], { shape: 'inflation', steps: 'monthly' });
  const leg = monthlySteps.notes.find((n) => /^Rising with inflation:/.test(n.text));
  const want = 20000 * Math.pow(1 + G.inf, 239 / 12) / Math.pow(1 + G.inf, 20);
  assert.ok(Math.abs(randsIn(leg.text).pop() - want) <= 1, `${leg.text} vs ${want}`);
});

test('monthly-saving: a zero term is refused rather than described as "all 0 payments"', () => {
  const r = run(byId['monthly-saving'], { years: 0 });
  assert.ok(r.refusal, 'expected a refusal');
  assert.ok(!run(byId['monthly-saving'], { years: 0.5 }).refusal, 'six months is a real plan');
});

test('no sensitivity axis is two cells identical to "As assumed", in either view', () => {
  // Found: in the nominal view monthly-saving, lump-sum-growth and lump-plus-monthly
  // showed "Inflation 3,5% … ± 0%" — the nominal pot of a level plan does not move
  // with inflation, and a flat pair reads as "inflation does not matter".
  const sets = [{}, { basis: 'nominal' }, { shape: 'inflation' }];
  for (const calc of CALCULATORS) {
    for (const view of ['real', 'nom']) {
      for (const vals of sets) {
        const r = run(calc, Object.fromEntries(Object.entries(vals).filter(([k]) => calc.inputs.some((i) => i.key === k))), {}, view);
        if (!r.sensitivity) continue;
        const [base, ...rest] = r.sensitivity.cells;
        assert.equal(rest.length % 2, 0, `${calc.id}/${view}: cells come in pairs`);
        for (let k = 0; k < rest.length; k += 2) {
          assert.ok(!(rest[k].v === base.v && rest[k + 1].v === base.v), `${calc.id}/${view}: flat axis ${rest[k].k}`);
        }
      }
    }
  }
  const has = (r, label) => r.sensitivity.cells.some((c) => c.k.startsWith(label));
  assert.ok(has(run(byId['monthly-saving'], {}, {}, 'real'), 'Inflation'), 'real view keeps the inflation axis');
  assert.ok(!has(run(byId['monthly-saving'], {}, {}, 'nom'), 'Inflation'), 'nominal view of a level plan drops it');
  assert.ok(has(run(byId['monthly-saving'], { shape: 'inflation' }, {}, 'nom'), 'Inflation'), 'a rising plan\'s nominal pot does move with inflation');
});

test("fee-drag: the today's-money headline carries an inflation axis, and it moves the right way", () => {
  const r = run(byId['fee-drag']);
  const cells = r.sensitivity.cells.filter((c) => c.k.startsWith('Inflation'));
  assert.equal(cells.length, 2, 'inflation axis missing');
  const base = randsIn(r.headline)[0];
  assert.ok(randsIn(cells[0].v)[0] > base && randsIn(cells[1].v)[0] < base, 'lower CPI deflates less, so a bigger real drag');
});

test('"As assumed" restates the headline away from the defaults too', () => {
  const cases = [
    ['time-to-target', { basis: 'nominal', shape: 'inflation' }],
    ['time-to-target', { timing: 'advance', lump: 0 }],
    ['required-return', { basis: 'nominal', target: 8e6 }],
    ['fee-drag', { monthly: 0 }],
    ['saving-target', { shape: 'inflation', steps: 'monthly' }],
  ];
  for (const [id, vals] of cases) {
    for (const view of ['real', 'nom']) {
      const r = run(byId[id], vals, {}, view);
      checkResult(r, `${id} ${JSON.stringify(vals)} ${view}`);
      assert.ok(r.sensitivity, `${id} ${JSON.stringify(vals)} ${view}: no strip`);
      assert.equal(r.sensitivity.cells[0].v, r.headline, `${id} ${JSON.stringify(vals)} ${view}`);
    }
  }
});

test('a goal already met draws no strip of identical cells ("0 years" / "R 0" beside "Already there")', () => {
  // A goal met today is met whatever the return or inflation — so every
  // neighbour equals the base, and a strip of them would say nothing but still
  // look like an analysis. Before the fix the base cell read "0 years" under an
  // "Already there" headline.
  const t = run(byId['time-to-target'], { lump: 3e6 });
  checkResult(t, 'time-to-target already there');
  assert.equal(t.headline, 'Already there');
  assert.equal(t.sensitivity, null);
  const s = run(byId['saving-target'], { lump: 5e6 });
  checkResult(s, 'saving-target already met');
  assert.equal(randsIn(s.headline)[0], 0);
  assert.equal(s.sensitivity, null);
});

test('required-return: the gap between two rates is stated in percentage points', () => {
  const r = run(byId['required-return']);
  assert.match(r.verdict.text, /percentage points more than/);
  assert.ok(!/\d%\s+more than/.test(r.verdict.text), r.verdict.text);
  const ok = run(byId['required-return'], { target: 1e6 });
  assert.match(ok.verdict.text, /clears this by [\d,]+ percentage points a year/);
});

test('lump-plus-monthly: headline, nominal and the fee slice re-derived by simulation, escalating monthly and paid in advance', () => {
  const vals = { lump: 100000, monthly: 2000, years: 10, steps: 'monthly', timing: 'advance' };
  const gg = { esc: 0.08, ret: 0.1, fee: 0.01, inf: 0.05 };
  const a = { lump: 100000, pmt: 2000, months: 120, ret: 0.1, shape: 'monthly', g: 0.08, advance: true };
  const net = simulate({ ...a, fee: 0.01 }).bal;
  const gross = simulate({ ...a, fee: 0 }).bal;
  const r = run(byId['lump-plus-monthly'], vals, gg);
  assert.ok(Math.abs(randsIn(r.headline)[0] - net / Math.pow(1.05, 10)) <= 1, r.headline);
  assert.ok(Math.abs(randsIn(r.secondary)[0] - net) <= 1, r.secondary);
  const fees = r.table.rows.find((row) => row[0] === 'Fees');
  assert.ok(Math.abs(randsIn(fees[1])[0] - (gross - net)) <= 2, fees[1]);
});

test('tfsa-headroom: over the annual limit, the unverified combination of the two limits is disclosed with the other reading quantified', () => {
  // Found: the method stated "a rand over both is penalised once, as the larger
  // excess" as settled law. It has not been checked against s12T(7). Where it
  // matters — contributions over the annual limit — the other reading (an amount
  // already taxed as annual excess does not count towards the lifetime limit)
  // moves the HEADLINE: R60,000 a year binds in year 9 on this reading, year 11 on
  // the other; the 12-year penalty is R132,800 against R88,000.
  const calc = byId['tfsa-headroom'];
  const r = run(calc, { annual: 60000, used: 0, years: 12 });
  assert.equal(r.headline, 'Year 9');
  const note = r.notes.find((n) => n.tone === 'warn' && /section 12T\(7\)/.test(n.text));
  assert.ok(note, 'no disclosure of the unverified reading');
  assert.match(note.text, /binds in year 11 rather than year 9/);
  // The other reading, re-derived here: 46,000 counted a year, 14,000 taxed as annual excess.
  let agg = 0;
  let alt = 0;
  for (let y = 1; y <= 12; y++) {
    const overL = Math.max(0, agg + 46000 - 500000) - Math.max(0, agg - 500000);
    agg += 46000;
    alt += 0.4 * (14000 + overL);
  }
  const amounts = randsIn(note.text);
  assert.ok(amounts.includes(Math.round(alt)) && amounts.includes(132800), `${note.text} (alt ${alt})`);
  assert.match(r.method, /interpretation of section 12T\(7\)/);
  // Within the annual limit the two readings agree, so no warning is raised.
  assert.ok(!run(calc).notes.some((n) => /section 12T\(7\)/.test(n.text)), 'warned where the readings agree');
});

/* ── source hygiene ──────────────────────────────────────────────────── */

test('the source imports only the lib and common.js, and never touches the browser', () => {
  const froms = [...SOURCE.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
  assert.ok(froms.length > 0);
  for (const f of froms) {
    assert.ok(/^\.\.\/\.\.\/lib\/[a-z]+\.js$/.test(f) || f === './common.js', `imports ${f}`);
  }
  assert.ok(!/from '[^']*(store|dom|card|calcpage)\.js'/.test(SOURCE), 'imports a UI module');
  assert.ok(!/\bdocument\b/.test(SOURCE), 'mentions document');
  assert.ok(!/\bwindow\b/.test(SOURCE), 'mentions window');
  assert.ok(!SOURCE.includes('import' + '('), 'contains the dynamic-import token');
});

test('no statutory figure is typed into the source', () => {
  // TFSA limits and penalty, and the other tax constants the house rules name.
  const literal = /(?<![\d.])(46000|36000|500000|550000|430000|360000|0\.275|0\.175|0\.025|0\.4|0\.40)(?![\d])/;
  const hit = literal.exec(SOURCE);
  assert.ok(!hit, `statutory-looking literal ${hit && hit[0]} in grow.js`);
});

test('the source is inside the inliner dialect', () => {
  const out = transformModule('src/ui/calcs/grow.js', SOURCE);
  assert.ok(out.exportNames.includes('CALCULATORS'));
  assert.deepEqual(out.exportNames, ['CALCULATORS'], 'exports exactly CALCULATORS');
});

test('every compute is fast at its defaults (< 250 ms each)', () => {
  for (const calc of CALCULATORS) {
    for (const view of ['real', 'nom']) {
      const t0 = performance.now();
      run(calc, {}, {}, view);
      const ms = performance.now() - t0;
      assert.ok(ms < 250, `${calc.id}/${view} took ${ms.toFixed(1)} ms`);
    }
  }
});
