// Tests for src/lib/life.js.
//
// The suite is built on TOY TABLE T first, because on that table every factor
// in life contingencies is an exact terminating decimal and an indexing or
// timing bug shows up as a wrong digit rather than a plausible number. The
// IDENTITY tests come second: they hold on ANY basis, they are what catches a
// refactor, and several of them are free correctness proofs that the module
// already runs at runtime.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import * as life from '../src/lib/life.js';
import { annualEffective, annualNominal } from '../src/lib/rates.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, '..', 'src', 'lib', 'life.js');

// --------------------------------------------------------------------------
// Fixtures
// --------------------------------------------------------------------------

/** Toy table T: l = [1000, 800, 500, 0] at ages 0..3. */
function toyT() {
  return life.buildLifeTable({
    mode: 'from_q',
    rows: '0,0.2\n1,0.375\n2,1.0',
    radix: 1000,
    provenance: {
      sourceName: 'toy table T',
      asOfYear: 2026,
      populationDescribed: 'a stylised three-age cohort, not a population',
    },
  });
}

/** The same table pasted as survivors instead of death rates. */
function toyTfromL() {
  return life.buildLifeTable({ mode: 'from_l', rows: '0,1000\n1,800\n2,500\n3,0' });
}

/** l = [1000, 800, 500, 400]: survivors left over the top, so nothing terminates. */
function toyUnclosed() {
  return life.buildLifeTable({
    mode: 'from_l',
    rows: '0,1000\n1,800\n2,500\n3,400',
    closeAtOmega: false,
  });
}

const FIXTURES = {
  toyT,
  toyTfromL,
  toyUnclosed,
  illustrative: () => life.illustrativeBasis(),
  // A constant force of 0.02 (Makeham with c = 1): tp_x = exp(-0.02 t) until
  // omega, so an exact m-thly annuity is a finite geometric series with a
  // closed form that owes nothing to this module.
  flatForce: () => life.parametricBasis({
    law: life.MAKEHAM, A: 0.01, B: 0.01, c: 1, startAge: 20, omega: 120,
  }),
  supplied: () => life.suppliedFactorBasis('a factor supplied for a worked example'),
};

const I25 = annualEffective(0.25);
const I04 = annualEffective(0.04);
const I0 = annualEffective(0);

// --------------------------------------------------------------------------
// Golden file
// --------------------------------------------------------------------------

const golden = JSON.parse(readFileSync(join(HERE, 'golden', 'life.json'), 'utf8'));

function hydrate(node) {
  if (Array.isArray(node)) return node.map(hydrate);
  if (node && typeof node === 'object') {
    if (Object.prototype.hasOwnProperty.call(node, '$rate')) return annualEffective(node.$rate);
    if (Object.prototype.hasOwnProperty.call(node, '$basis')) {
      const make = FIXTURES[node.$basis];
      if (!make) throw new Error(`unknown basis fixture "${node.$basis}"`);
      return make();
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = hydrate(v);
    return out;
  }
  return node;
}

function pick(value, path) {
  if (!path) return value;
  let cur = value;
  for (const part of path.split('.')) {
    cur = cur[/^\d+$/.test(part) ? Number(part) : part];
  }
  return cur;
}

test('golden: every case reproduces its worked example', async (t) => {
  for (const c of golden.cases) {
    await t.test(`${c.id} (${c.fn})`, () => {
      const fn = life[c.fn];
      assert.equal(typeof fn, 'function', `life.js exports no function named ${c.fn}`);
      const actual = pick(fn(...hydrate(c.args)), c.path);
      if (typeof c.expect === 'number') {
        assert.ok(Number.isFinite(actual), `${c.id}: got ${actual}`);
        assert.ok(
          Math.abs(actual - c.expect) <= c.tol,
          `${c.id}: expected ${c.expect} +/- ${c.tol}, got ${actual} (off by ${actual - c.expect})`
        );
      } else if (Array.isArray(c.expect)) {
        assert.equal(actual.length, c.expect.length, `${c.id}: wrong length`);
        for (let k = 0; k < c.expect.length; k++) {
          assert.ok(
            Math.abs(actual[k] - c.expect[k]) <= c.tol,
            `${c.id}[${k}]: expected ${c.expect[k]}, got ${actual[k]}`
          );
        }
      } else {
        assert.deepEqual(actual, c.expect, c.id);
      }
    });
  }
});

test('golden: every exported function has a worked example', () => {
  const exported = Object.entries(life)
    .filter(([name, v]) => typeof v === 'function' && !/^[A-Z]/.test(name))
    .map(([name]) => name);
  const covered = new Set(golden.cases.map((c) => c.fn));
  const missing = exported.filter((name) => !covered.has(name));
  assert.deepEqual(missing, [], `functions with no golden case: ${missing.join(', ')}`);
});

test('golden: no source cites our own output', () => {
  // A golden derived from running this code is a snapshot of a bug, not a test.
  const selfReferential = /our output|this code|the app|observed/i;
  for (const c of golden.cases) {
    assert.ok(typeof c.source === 'string' && c.source.length > 20, `${c.id}: source too thin`);
    assert.ok(!selfReferential.test(c.source), `${c.id}: self-referential source "${c.source}"`);
    for (const field of ['id', 'fn', 'args', 'expect', 'tol', 'unit', 'source', 'note']) {
      assert.ok(field in c, `${c.id}: golden case is missing "${field}"`);
    }
  }
});

// --------------------------------------------------------------------------
// Purity
// --------------------------------------------------------------------------

test('src/lib/life.js is pure: no browser, clock or randomness', () => {
  const source = readFileSync(LIB, 'utf8');
  for (const forbidden of ['document', 'window', 'localStorage', 'fetch(', 'new Date', 'Math.random']) {
    assert.ok(!source.includes(forbidden), `life.js must not contain "${forbidden}"`);
  }
});

test('the Woolhouse coefficient is computed, never written as 0.4583', () => {
  // Correction (g): 11/24 is right for m = 12 and silently wrong for every
  // other m, and these functions take m.
  const source = readFileSync(LIB, 'utf8');
  assert.ok(!/0\.4583/.test(source), 'life.js hardcodes the m = 12 Woolhouse coefficient');
  const four = life.woolhouseAdjustment({
    annualDueFactor: 10, m: 4, i: I04, method: life.TWO_TERM,
  });
  assert.equal(four.firstTerm, -3 / 8);   // (4-1)/(2*4)
  const two = life.woolhouseAdjustment({
    annualDueFactor: 10, m: 2, i: I04, method: life.TWO_TERM,
  });
  assert.equal(two.firstTerm, -0.25);
});

// --------------------------------------------------------------------------
// The basis: refusals
// --------------------------------------------------------------------------

test('with no basis, every life-contingent function refuses instead of defaulting', () => {
  const calls = [
    () => life.annuityDue(null, 65, { i: I04 }),
    () => life.annuityDue(undefined, 65, { i: I04 }),
    () => life.wholeLifeAssurance(null, 40, { i: I04 }),
    () => life.lifeExpectancy(null, 65),
    () => life.netLevelPremium(null, 40, { i: I04 }),
    () => life.fundToIncome({ fund: 1e6, x: 65, basis: null, i: I04 }),
    () => life.incomeToFund({ targetIncomePerInstalment: 1000, x: 65, basis: null, i: I04 }),
    () => life.annuityQuoteCheck({
      purchasePrice: 1e6, quotedIncomePerInstalment: 5000, x: 65, basis: null, i: I04,
    }),
  ];
  for (const call of calls) {
    assert.throws(call, life.MortalityBasisRequired);
  }
  // The refusal has to be readable by a UI, not just typed.
  try {
    life.annuityDue(null, 65, { i: I04 });
    assert.fail('expected a refusal');
  } catch (err) {
    assert.match(err.reason, /needs a mortality basis/);
    assert.match(err.reason, /illustration, not a quote/);
  }
});

test('a supplied factor with no label is refused', () => {
  assert.throws(() => life.suppliedFactorBasis(''), life.MortalityBasisRequired);
});

test('an abridged (five-year) table is refused, not interpolated', () => {
  assert.throws(
    () => life.buildLifeTable({ mode: 'from_l', rows: '60,1000\n65,900\n70,700\n75,0' }),
    (err) => err instanceof life.InvalidBasisError && /abridged/.test(err.message)
  );
});

test('a table whose survivors increase is refused, naming the row', () => {
  assert.throws(
    () => life.buildLifeTable({ mode: 'from_l', rows: '0,1000\n1,800\n2,900\n3,0' }),
    (err) => err instanceof life.InvalidBasisError && /line 3/.test(err.message)
  );
});

test('q outside [0,1] is refused', () => {
  assert.throws(
    () => life.buildLifeTable({ mode: 'from_q', rows: '0,0.2\n1,1.4\n2,1' }),
    life.InvalidBasisError
  );
});

test('an unclosed table refuses every factor, and identity (7) is short by exactly the missing mass', () => {
  const open = toyUnclosed();
  assert.equal(open.closed, false);
  assert.throws(() => life.annuityDue(open, 0, { i: I25 }), life.InvalidBasisError);
  assert.throws(() => life.wholeLifeAssurance(open, 0, { i: I25 }), life.InvalidBasisError);

  const report = life.validateBasis(open, { i: I25 });
  assert.equal(report.usable, false);
  const deaths = report.checks.find((c) => c.name.startsWith('sum of kp_x'));
  // At age 0: 0.2 + 0.8*0.375 + 0.5*0.2 = 0.6, so 0.4 of the cohort is left
  // above the top of the table. The shortfall is larger at higher ages, where
  // the same surviving mass is a bigger share of a smaller l_x — at age 2 only
  // q_2 = 0.2 of the cohort dies inside the table, so the residual is 0.8.
  assert.ok(
    Math.abs(deaths.residualAtStartAge - 0.4) < 1e-12,
    `residual at age 0 was ${deaths.residualAtStartAge}`
  );
  assert.ok(Math.abs(deaths.worstResidual - 0.8) < 1e-12, `worst residual ${deaths.worstResidual}`);
  assert.equal(deaths.passes, false);
});

test('an age outside the basis is refused, not answered with zero', () => {
  const T = toyT();
  assert.throws(() => life.annuityDue(T, 3, { i: I25 }), life.AgeOutOfRangeError);
  assert.throws(() => life.annuityDue(T, 9, { i: I25 }), life.AgeOutOfRangeError);
  assert.throws(() => life.lifeExpectancy(T, 3), life.AgeOutOfRangeError);
});

test('a bare number is refused as an interest rate', () => {
  const T = toyT();
  assert.throws(() => life.annuityDue(T, 0, { i: 0.25 }), TypeError);
  // A nominal rate is accepted and converted, because it declared its basis.
  const nominal = life.annuityDue(T, 0, { i: annualNominal(0.25, 1) });
  assert.ok(Math.abs(nominal.value - 1.96) < 1e-14);
});

// --------------------------------------------------------------------------
// Toy table T: exact arithmetic
// --------------------------------------------------------------------------

test('toy table T builds exactly, from q and from l alike', () => {
  const a = toyT();
  const b = toyTfromL();
  assert.deepEqual([...a.l], [1000, 800, 500, 0]);
  assert.deepEqual([...a.ages], [0, 1, 2, 3]);
  assert.equal(a.omega, 3);
  assert.deepEqual([...a.q], [0.2, 0.375, 1]);
  for (let k = 0; k < a.q.length; k++) {
    assert.ok(Math.abs(a.q[k] - b.q[k]) < 1e-15, `q mismatch at ${k}`);
  }
  const cols = life.lifeTableColumns(a);
  assert.deepEqual(cols.rows.map((r) => r.d), [200, 300, 500]);
  assert.deepEqual(cols.rows.map((r) => r.L), [900, 650, 250]);
  assert.deepEqual(cols.rows.map((r) => r.T), [1800, 900, 250]);
});

test('the radix is a scale: every factor is invariant to it', () => {
  const rows = '0,0.2\n1,0.375\n2,1.0';
  const small = life.buildLifeTable({ mode: 'from_q', rows, radix: 1 });
  const big = life.buildLifeTable({ mode: 'from_q', rows, radix: 100000 });
  for (const x of [0, 1, 2]) {
    assert.ok(
      Math.abs(life.annuityDue(small, x, { i: I25 }).value - life.annuityDue(big, x, { i: I25 }).value) < 1e-12
    );
    assert.ok(
      Math.abs(life.wholeLifeAssurance(small, x, { i: I25 }).value
        - life.wholeLifeAssurance(big, x, { i: I25 }).value) < 1e-12
    );
    assert.ok(
      Math.abs(life.lifeExpectancy(small, x).complete - life.lifeExpectancy(big, x).complete) < 1e-12
    );
  }
});

test('expectancy on toy table T: curtate, complete, median and the temporary forms', () => {
  const T = toyT();
  const e = life.lifeExpectancy(T, 0, { n: 1 });
  assert.equal(e.curtate, 1.3);
  assert.equal(e.complete, 1.8);
  assert.equal(e.median, 2);              // 2p_0 = 0.5 exactly
  assert.equal(e.temporaryCurtate, 0.8);
  assert.ok(Math.abs(e.temporaryComplete - 0.9) < 1e-15);
  // x = omega - 1 is not an error: no whole years left, half a year under UDD.
  const last = life.lifeExpectancy(T, 2);
  assert.equal(last.curtate, 0);
  assert.equal(last.complete, 0.5);
});

test('constant force and UDD give different complete expectancies, and each says which it used', () => {
  const T = toyT();
  const udd = life.lifeExpectancy(T, 0, { fractionalAgeAssumption: life.UDD });
  const cf = life.lifeExpectancy(T, 0, { fractionalAgeAssumption: life.CONSTANT_FORCE });
  assert.notEqual(udd.complete, cf.complete);
  assert.match(udd.completeMethod, /uniform distribution of deaths/);
  assert.match(cf.completeMethod, /constant force/);
  assert.equal(udd.curtate, cf.curtate);  // curtate does not depend on the assumption
});

test('annuity factors on toy table T are exact', () => {
  const T = toyT();
  assert.ok(Math.abs(life.annuityDue(T, 0, { i: I25 }).value - 1.96) < 1e-14);
  assert.ok(Math.abs(life.annuityDue(T, 1, { i: I25 }).value - 1.5) < 1e-14);
  assert.equal(life.annuityDue(T, 2, { i: I25 }).value, 1);
  assert.ok(Math.abs(life.annuityImmediate(T, 0, { i: I25 }).value - 0.96) < 1e-14);
  assert.ok(Math.abs(life.temporaryAnnuity(T, 0, 2, { i: I25, timing: life.DUE }).value - 1.64) < 1e-14);
  assert.equal(life.temporaryAnnuity(T, 0, 0, { i: I25, timing: life.DUE }).value, 0);
  const def = life.deferredAnnuity(T, 0, 1, { i: I25, timing: life.DUE });
  assert.ok(Math.abs(def.value - 0.96) < 1e-14);
  assert.ok(Math.abs(def.value - def.viaSubtraction) < 1e-14, 'the two deferred routes disagree');
  assert.ok(Math.abs(life.pureEndowment(T, 0, 2, { i: I25 }).value - 0.32) < 1e-14);
  assert.equal(life.pureEndowment(T, 0, 0, { i: I25 }).value, 1);
});

test('assurance factors on toy table T are exact, and the identity holds at every age', () => {
  const T = toyT();
  assert.ok(Math.abs(life.wholeLifeAssurance(T, 0, { i: I25 }).value - 0.608) < 1e-14);
  assert.ok(Math.abs(life.wholeLifeAssurance(T, 1, { i: I25 }).value - 0.7) < 1e-14);
  assert.ok(Math.abs(life.wholeLifeAssurance(T, 2, { i: I25 }).value - 0.8) < 1e-14);
  assert.ok(Math.abs(life.termAssurance(T, 0, 2, { i: I25 }).value - 0.352) < 1e-14);
  assert.ok(Math.abs(life.endowmentAssurance(T, 0, 2, { i: I25 }).value - 0.672) < 1e-14);
  for (const x of [0, 1, 2]) {
    const a = life.wholeLifeAssurance(T, x, { i: I25 });
    assert.equal(a.identity.applicable, true);
    assert.ok(Math.abs(a.identity.residual) < 1e-15, `A_x = 1 - d*adue_x failed at ${x}`);
  }
});

test('commutation columns on toy table T match the classical values exactly', () => {
  const c = life.commutationFunctions(toyT(), I25);
  const near = (got, want, where) =>
    assert.ok(Math.abs(got - want) < 1e-9, `${where}: expected ${want}, got ${got}`);
  [1000, 640, 320, 0].forEach((w, k) => near(c.columns.D[k], w, `D${k}`));
  [1960, 960, 320, 0].forEach((w, k) => near(c.columns.N[k], w, `N${k}`));
  [3240, 1280, 320, 0].forEach((w, k) => near(c.columns.S[k], w, `S${k}`));
  [160, 192, 256].forEach((w, k) => near(c.columns.C[k], w, `C${k}`));
  [608, 448, 256].forEach((w, k) => near(c.columns.M[k], w, `M${k}`));
  [1312, 704, 256].forEach((w, k) => near(c.columns.R[k], w, `R${k}`));
  near(c.rows[0].annuityDue, 1.96, 'N0/D0');
  near(c.rows[0].assurance, 0.608, 'M0/D0');
  near(c.rows[0].netPremium, 0.310204081632653, 'M0/N0');
  near(c.rows[0].increasingAnnuityDue, 3.24, 'S0/D0');
});

test('the increasing annuity agrees by recursion and by commutation', () => {
  const T = toyT();
  const direct = life.increasingAnnuityDue(T, 0, { i: I25 }).value;
  const viaS = life.commutationFunctions(T, I25).rows[0].increasingAnnuityDue;
  assert.ok(Math.abs(direct - 3.24) < 1e-13);
  assert.ok(Math.abs(direct - viaS) < 1e-10, 'a mis-indexed S column would only show up here');
});

test('a varying annuity decomposes into level plus increasing', () => {
  const v = life.varyingAnnuity(toyT(), 0, {
    pattern: 'arithmetic_increasing', firstPayment: 5, annualIncrement: 1, i: I25,
  });
  assert.ok(Math.abs(v.value - 11.08) < 1e-12);
  assert.ok(Math.abs(v.value - v.decomposition) < 1e-12);
  assert.equal(v.schedule.length, 3);
  assert.deepEqual(v.schedule.map((r) => r.payment), [5, 6, 7]);
});

test('a varying annuity refuses a schedule that turns negative', () => {
  assert.throws(
    () => life.varyingAnnuity(toyT(), 0, {
      pattern: 'arithmetic_increasing', firstPayment: 1, annualIncrement: -2, i: I25,
    }),
    /negative at year offset/
  );
});

test('a custom payment vector is zero-padded, never last-value-padded', () => {
  const v = life.varyingAnnuity(toyT(), 0, {
    pattern: 'custom_vector', paymentVector: [10], i: I25,
  });
  assert.deepEqual(v.schedule.map((r) => r.payment), [10, 0, 0]);
  assert.equal(v.value, 10);
});

// --------------------------------------------------------------------------
// The variants: the relationships that must hold by construction
// --------------------------------------------------------------------------

test('a zero guarantee collapses exactly to the whole-life factor', () => {
  const B = life.illustrativeBasis();
  const whole = life.annuityDue(B, 65, { i: I04 }).value;
  const g0 = life.guaranteedAnnuity(B, 65, 0, { i: I04, timing: life.DUE }).value;
  assert.ok(Math.abs(whole - g0) < 1e-12);
});

test('a longer guarantee always costs more, on every basis tested', () => {
  const B = life.illustrativeBasis();
  let previous = -Infinity;
  for (const g of [0, 1, 5, 10, 20, 30]) {
    const f = life.guaranteedAnnuity(B, 65, g, { i: I04, timing: life.DUE }).value;
    assert.ok(f >= previous - 1e-12, `guarantee ${g} produced a smaller factor`);
    previous = f;
  }
  const g10 = life.guaranteedAnnuity(B, 65, 10, { i: I04, timing: life.DUE });
  assert.ok(g10.costOfGuarantee > 0);
  assert.ok(g10.costOfGuaranteeAsIncomeGivenUp > 0);
});

test('a temporary annuity longer than the table equals the whole-life factor exactly', () => {
  const T = toyT();
  const whole = life.annuityDue(T, 0, { i: I25 }).value;
  for (const n of [3, 4, 50]) {
    assert.equal(life.temporaryAnnuity(T, 0, n, { i: I25, timing: life.DUE }).value, whole);
  }
  // ... and a term assurance longer than the table equals whole-life assurance.
  const A = life.wholeLifeAssurance(T, 0, { i: I25 }).value;
  assert.equal(life.termAssurance(T, 0, 99, { i: I25 }).value, A);
});

test('a zero deferment equals the whole-life factor', () => {
  const B = life.illustrativeBasis();
  const whole = life.annuityDue(B, 65, { i: I04 }).value;
  assert.ok(Math.abs(life.deferredAnnuity(B, 65, 0, { i: I04, timing: life.DUE }).value - whole) < 1e-12);
});

test('backward recursion agrees with forward summation, and is the one that ships', () => {
  const B = life.illustrativeBasis();
  const iEff = 0.04;
  const v = 1 / (1 + iEff);
  for (const x of [20, 40, 65, 95]) {
    let forward = 0;
    let kp = 1;
    for (let k = 0; k + x < B.omega; k++) {
      forward += Math.pow(v, k) * kp;
      kp *= 1 - B.q[x + k - B.startAge];
    }
    const recursion = life.annuityDue(B, x, { i: I04 }).value;
    assert.ok(
      Math.abs(forward - recursion) < 1e-10,
      `at ${x}: forward ${forward} vs recursion ${recursion}`
    );
  }
});

test('timing must be given explicitly; there is no silent arrear', () => {
  const T = toyT();
  assert.throws(() => life.temporaryAnnuity(T, 0, 2, { i: I25 }), /must be given explicitly/);
  assert.throws(() => life.guaranteedAnnuity(T, 0, 2, { i: I25 }), /must be given explicitly/);
  assert.throws(() => life.deferredAnnuity(T, 0, 1, { i: I25 }), /must be given explicitly/);
  assert.throws(() => life.lifeAnnuity(T, 0, { i: I25 }), /must be given explicitly/);
});

test('immediate is due minus one payment, for every variant', () => {
  const T = toyT();
  const dueT = life.temporaryAnnuity(T, 0, 2, { i: I25, timing: life.DUE }).value;
  const immT = life.temporaryAnnuity(T, 0, 2, { i: I25, timing: life.IMMEDIATE }).value;
  // a_{x:n} = adue_{x:n} - 1 + nE_x
  assert.ok(Math.abs(immT - (dueT - 1 + 0.32)) < 1e-14);
  const dueG = life.guaranteedAnnuity(T, 0, 2, { i: I25, timing: life.DUE }).value;
  const immG = life.guaranteedAnnuity(T, 0, 2, { i: I25, timing: life.IMMEDIATE }).value;
  // certain part shifts by (v^g - 1), life part loses its time-g payment.
  assert.ok(Math.abs(immG - (dueG - 1 + 0.64 - 0.32)) < 1e-14);
});

// --------------------------------------------------------------------------
// Escalation
// --------------------------------------------------------------------------

test('escalation uses j = (1+i)/(1+e) - 1, never i - e', () => {
  const T = toyT();
  const out = life.annuityDue(T, 0, { i: annualEffective(0.10), escalation: 0.05 });
  assert.ok(Math.abs(out.j - 1 / 21) < 1e-15, `j was ${out.j}, expected 1/21`);
  assert.notEqual(out.j, 0.05);
  // The factor must equal the plain factor computed at j.
  const atJ = life.annuityDue(T, 0, { i: annualEffective(1 / 21) }).value;
  assert.ok(Math.abs(out.value - atJ) < 1e-14, 'escalation was double-counted');
});

test('escalation equal to the interest rate gives j = 0 and adue = 1 + e_x', () => {
  const T = toyT();
  const out = life.annuityDue(T, 0, { i: annualEffective(0.10), escalation: 0.10 });
  assert.equal(out.j, 0);
  assert.ok(Math.abs(out.value - (1 + life.lifeExpectancy(T, 0).curtate)) < 1e-14);
});

test('a guarantee on an escalating annuity escalates the certain part too', () => {
  const T = toyT();
  const g = life.guaranteedAnnuity(T, 0, 2, { i: annualEffective(0.10), escalation: 0.05, timing: life.DUE });
  const j = 1 / 21;
  const expectedCertain = (1 - Math.pow(1 / (1 + j), 2)) / (j / (1 + j));
  assert.ok(
    Math.abs(g.certainPart - expectedCertain) < 1e-12,
    'the certain part was valued at i rather than at j'
  );
});

// --------------------------------------------------------------------------
// i = 0 and negative i
// --------------------------------------------------------------------------

test('i = 0 is a real case, not a division by d', () => {
  const T = toyT();
  const a = life.annuityDue(T, 0, { i: I0 });
  assert.equal(a.value, 1 + 1.3);                 // 1 + e_0
  assert.equal(life.annuityCertainDue(5, I0), 5);
  const g = life.guaranteedAnnuity(T, 0, 2, { i: I0, timing: life.DUE });
  assert.equal(g.certainPart, 2);
  // The A = 1 - d*adue identity is skipped rather than reported as a pass.
  const id = life.assuranceAnnuityIdentity(T, { i: I0 });
  assert.equal(id.applicable, false);
  assert.match(id.reason, /degenerates to A = 1/);
  const A = life.wholeLifeAssurance(T, 0, { i: I0 });
  assert.equal(A.value, 1);                        // death is certain, nothing discounted
  assert.equal(A.identity.applicable, false);
});

test('a negative real rate is legal and is not clamped', () => {
  const T = toyT();
  const neg = life.annuityDue(T, 0, { i: annualEffective(-0.02) }).value;
  assert.ok(neg > 1 + 1.3, 'a negative rate must raise the factor above 1 + e_x');
});

// --------------------------------------------------------------------------
// Parametric laws
// --------------------------------------------------------------------------

test('Gompertz survival satisfies tp_x * sp_{x+t} = (t+s)p_x to machine precision', () => {
  const params = { A: 0.00022, B: 0.0000027, c: 1.124 };
  for (const [x, t, s] of [[20, 1, 1], [30, 7.3, 11.9], [65, 0.5, 0.25], [80, 15, 20], [45, 0, 3]]) {
    const split = life.parametricSurvival(params, x, t) * life.parametricSurvival(params, x + t, s);
    const whole = life.parametricSurvival(params, x, t + s);
    assert.ok(
      Math.abs(split - whole) < 1e-12,
      `x=${x} t=${t} s=${s}: ${split} vs ${whole}`
    );
  }
});

test('-ln(tp_x) equals the integral of mu, checked by Simpson on 1000 intervals', () => {
  const params = { A: 0.00022, B: 0.0000027, c: 1.124 };
  for (const [x, t] of [[20, 10], [65, 5], [90, 20]]) {
    const n = 1000;                       // even, as Simpson requires
    const h = t / n;
    let s = life.parametricForce(params, x) + life.parametricForce(params, x + t);
    for (let k = 1; k < n; k++) {
      s += (k % 2 === 0 ? 2 : 4) * life.parametricForce(params, x + k * h);
    }
    const integral = (h / 3) * s;
    const fromSurvival = -Math.log(life.parametricSurvival(params, x, t));
    assert.ok(
      Math.abs(integral - fromSurvival) < 1e-9,
      `x=${x} t=${t}: Simpson ${integral} vs -ln(tp_x) ${fromSurvival}`
    );
  }
});

test('c = 1 falls back to the exponential form instead of dividing by ln 1', () => {
  const p = life.parametricSurvival({ A: 0.01, B: 0.02, c: 1 }, 40, 3);
  assert.ok(Math.abs(p - Math.exp(-0.03 * 3)) < 1e-15);
  assert.ok(Number.isFinite(p));
  // A > 0 with B = 0 is a legal constant-force model.
  const cf = life.parametricSurvival({ A: 0.01, B: 0, c: 1.1 }, 40, 3);
  assert.ok(Math.abs(cf - Math.exp(-0.03)) < 1e-15);
});

test('c < 1 warns loudly but still computes', () => {
  const b = life.parametricBasis({ B: 0.0001, c: 0.99, startAge: 20, omega: 100 });
  assert.ok(b.warnings.some((w) => /FALLS with age/.test(w)));
  assert.ok(Number.isFinite(life.annuityDue(b, 65, { i: I04 }).value));
});

test('the illustrative basis is flagged, closed, and carries its parameters', () => {
  const B = life.illustrativeBasis();
  assert.equal(B.isIllustrative, true);
  assert.equal(B.closed, true);
  assert.equal(B.l[B.l.length - 1], 0);
  assert.equal(B.params.c, 1.124);
  assert.match(B.label, /ILLUSTRATIVE/);
  assert.match(B.label, /not a published table/);
  // Its shape is checkable against a published headline figure by the reader.
  const e65 = life.lifeExpectancy(B, 65).complete;
  assert.ok(e65 > 15 && e65 < 30, `implied complete expectancy at 65 was ${e65}`);
});

test('the basis is welded to every number that leaves the module', () => {
  const B = life.illustrativeBasis();
  const results = [
    life.annuityDue(B, 65, { i: I04 }),
    life.wholeLifeAssurance(B, 40, { i: I04 }),
    life.lifeExpectancy(B, 65),
    life.netLevelPremium(B, 40, { i: I04 }),
    life.reserve(B, 40, 5, { i: I04 }),
    life.fundToIncome({ fund: 6e6, x: 65, basis: B, i: I04, sensitivity: false }),
    life.incomeToFund({ targetIncomePerInstalment: 30000, x: 65, basis: B, i: I04 }),
  ];
  for (const r of results) {
    assert.ok(r.basis, 'a result left the module with no basis attached');
    assert.equal(r.basis.isIllustrative, true);
    assert.equal(typeof r.basis.label, 'string');
    assert.equal(typeof r.basis.kind, 'string');
    assert.ok(r.basis.params);
  }
});

// --------------------------------------------------------------------------
// Woolhouse
// --------------------------------------------------------------------------

test('m = 1 leaves the factor untouched, in both methods', () => {
  for (const method of [life.TWO_TERM, life.WOOLHOUSE_THREE_TERM]) {
    const w = life.woolhouseAdjustment({ annualDueFactor: 13.5, m: 1, i: I04, mu: 0.02, method });
    assert.equal(w.adjustment, 0);
    assert.equal(w.due, 13.5);
    assert.equal(w.immediate, 12.5);     // 1/m = 1 at m = 1
  }
});

test('the m-thly immediate factor is the due factor minus 1/m, not minus 1', () => {
  const w = life.woolhouseAdjustment({ annualDueFactor: 13.5, m: 12, i: I04, mu: 0.02 });
  assert.ok(Math.abs(w.due - w.immediate - 1 / 12) < 1e-15);
  assert.ok(w.due - w.immediate < 0.09, 'subtracting 1 removes twelve payments, not one');
  const B = life.illustrativeBasis();
  const f = life.annuityPayableMthly(B, 65, { i: I04, m: 12, timing: life.IMMEDIATE });
  assert.ok(Math.abs(f.due - f.value - 1 / 12) < 1e-15);
});

test('the third Woolhouse term is present, negative, and moves the answer', () => {
  const B = life.illustrativeBasis();
  // Both named: left out, the method on a law is the exact sum, not Woolhouse.
  const two = life.annuityPayableMthly(B, 65, { i: I04, m: 12, timing: life.DUE, method: life.TWO_TERM }).due;
  const three = life.annuityPayableMthly(B, 65, {
    i: I04, m: 12, timing: life.DUE, method: life.WOOLHOUSE_THREE_TERM,
  }).due;
  assert.ok(three < two, 'the three-term correction must reduce the factor further');
  assert.ok(two - three > 1e-4, 'the third term collapsed to nothing');
  assert.ok(two - three < 0.05, 'the third term is small; this looks like a scaling error');
});

test('a table with no age below x falls back to two terms and says so', () => {
  // Toy table T itself is too short to carry a monthly factor at all (see the
  // refusal test below), so the fallback is shown on the illustrative q's cut
  // to start at 65, where the first-age fallback is the only thing going on.
  const B = life.illustrativeBasis();
  const from65 = life.buildLifeTable({
    mode: 'from_q', rows: B.q.slice(65 - B.startAge).map((q, k) => [65 + k, q]), radix: 100000,
  });
  const f = life.annuityPayableMthly(from65, 65, { i: I04, m: 12, timing: life.DUE });
  assert.ok(Math.abs(f.due - (life.annuityDue(from65, 65, { i: I04 }).value - 11 / 24)) < 1e-12);
  assert.ok(f.methodNotes.length > 0, 'the fallback must be recorded, not silent');
  assert.match(f.methodNotes[0], /first age in this table/);
  const w = life.woolhouseAdjustment({ annualDueFactor: 1.96, m: 12, i: I25, mu: null });
  assert.equal(w.fellBack, true);
  assert.equal(w.methodUsed, life.TWO_TERM);
  assert.match(w.fallbackReason, /slightly too generous/);
});

test('the m-thly factor values an ANNUAL rate: fund = annual rate x factor', () => {
  const B = life.illustrativeBasis();
  const factor = life.annuityPayableMthly(B, 65, { i: I04, m: 12, timing: life.DUE }).due;
  const fund = 120000 * factor;
  const out = life.fundToIncome({ fund, x: 65, basis: B, i: I04, m: 12, sensitivity: false });
  assert.ok(Math.abs(out.annualRate - 120000) < 1e-6);
  assert.ok(Math.abs(out.incomePerInstalment - 10000) < 1e-6);
});

// --------------------------------------------------------------------------
// Joint life
// --------------------------------------------------------------------------

test('joint life on toy table T reproduces the worked example exactly', () => {
  const T = toyT();
  const j = life.jointLifeAnnuity(T, 0, T, 0, { i: I25, timing: life.DUE, survivorFraction: 0.5 });
  assert.ok(Math.abs(j.jointLife - 1.672) < 1e-13);
  assert.ok(Math.abs(j.lastSurvivor - 2.248) < 1e-13);
  assert.ok(Math.abs(j.reversionary - 0.288) < 1e-13);
  // Two identical lives with theta = 0.5 average the two designs back to adue_x.
  assert.ok(Math.abs(j.jointAndSurvivor - 1.96) < 1e-13);
});

test('theta = 1 gives last survivor and theta = 0 gives joint life, exactly', () => {
  const T = toyT();
  const one = life.jointLifeAnnuity(T, 0, T, 1, { i: I25, timing: life.DUE, survivorFraction: 1 });
  assert.equal(one.jointAndSurvivor, one.lastSurvivor);
  const zero = life.jointLifeAnnuity(T, 0, T, 1, { i: I25, timing: life.DUE, survivorFraction: 0 });
  assert.equal(zero.jointAndSurvivor, zero.jointLife);
});

test('a common shock makes joint life dearer and last survivor cheaper', () => {
  const B = life.illustrativeBasis();
  const independent = life.jointLifeAnnuity(B, 65, B, 62, { i: I04, timing: life.DUE });
  const shocked = life.jointLifeAnnuity(B, 65, B, 62, {
    i: I04, timing: life.DUE, dependence: 'common_shock', lambda: 0.005,
  });
  // The shocked marginals are themselves lighter, so the honest comparison is
  // the RELATIONSHIP between the joint state and its own marginals.
  const independentGap = independent.singleLifeX + independent.singleLifeY - independent.jointLife;
  const shockedGap = shocked.singleLifeX + shocked.singleLifeY - shocked.jointLife;
  assert.ok(shocked.lastSurvivor < independent.lastSurvivor, 'a shared risk must shorten the pair');
  assert.ok(shockedGap < independentGap, 'positive dependence must narrow the survivor benefit');
  assert.ok(shocked.lastSurvivor <= shocked.singleLifeX + shocked.singleLifeY + 1e-9);
  assert.ok(shocked.jointLife <= Math.min(shocked.singleLifeX, shocked.singleLifeY) + 1e-9);
  assert.match(shocked.dependenceNote, /added force/);
});

test('independence names the direction of its bias, not just its existence', () => {
  const B = life.illustrativeBasis();
  const j = life.jointLifeAnnuity(B, 65, B, 62, { i: I04, timing: life.DUE });
  assert.match(j.dependenceNote, /DEARER/);
  assert.match(j.dependenceNote, /CHEAPER/);
  assert.ok(j.basisX && j.basisY, 'each life must carry its own basis');
});

test('the two lives may use different bases, and the joint sum stops at the shorter one', () => {
  const shortBasis = life.buildLifeTable({ mode: 'from_q', rows: '0,0.5\n1,1.0', radix: 1000 });
  const T = toyT();
  const j = life.jointLifeAnnuity(T, 0, shortBasis, 0, { i: I25, timing: life.DUE });
  // Joint survival: 1, 0.8*0.5 = 0.4, then the short basis is exhausted.
  assert.ok(Math.abs(j.jointLife - (1 + 0.8 * 0.4)) < 1e-14);
  // The single-life legs still run over their OWN ranges.
  assert.ok(Math.abs(j.singleLifeX - 1.96) < 1e-14);
});

// --------------------------------------------------------------------------
// Premiums and reserves
// --------------------------------------------------------------------------

test('the equivalence principle balances both sides of the equation of value', () => {
  const T = toyT();
  const p = life.netLevelPremium(T, 0, { i: I25 });
  assert.ok(Math.abs(p.netPremium - 76 / 245) < 1e-14);
  assert.ok(
    Math.abs(p.equationOfValue.premiumSide - p.equationOfValue.benefitSide) < 1e-15,
    'the two sides of the equation of value must match'
  );
  assert.match(p.caveat, /not a quotable price/);
});

test('premium validation refuses the divisions-by-zero and the nonsense terms', () => {
  const T = toyT();
  const B = life.illustrativeBasis();
  assert.throws(() => life.netLevelPremium(T, 0, { i: I25, premiumTerm: 0 }), /at least 1 year/);
  assert.throws(() => life.netLevelPremium(B, 40, { i: I04, premiumLoading: 1 }), /leaves nothing/);
  assert.throws(
    () => life.netLevelPremium(B, 40, { i: I04, benefitType: 'endowment', n: 20, premiumTerm: 25 }),
    /cannot be paid after the benefit has been settled/
  );
});

test('0V is exactly zero, and all three reserve methods agree on the equivalence premium', () => {
  const T = toyT();
  const zero = life.reserve(T, 0, 0, { i: I25 });
  assert.equal(zero.prospective, 0);
  assert.equal(zero.retrospective, 0);
  assert.equal(zero.recursive, 0);

  const one = life.reserve(T, 0, 1, { i: I25 });
  assert.ok(Math.abs(one.prospective - 0.23469387755102) < 1e-13);
  assert.ok(Math.abs(one.retrospective - one.prospective) < 1e-13);
  assert.ok(Math.abs(one.recursive - one.prospective) < 1e-13);
  assert.equal(one.methodsAgree, true);
});

test('the reserve theorem holds on a realistic basis too, at several durations', () => {
  const B = life.illustrativeBasis();
  for (const t of [0, 1, 5, 10, 20]) {
    const r = life.reserve(B, 40, t, { i: I04 });
    assert.ok(
      Math.abs(r.prospective - r.recursive) < 1e-9,
      `t=${t}: prospective ${r.prospective} vs recursive ${r.recursive}`
    );
    assert.ok(
      Math.abs(r.prospective - r.retrospective) < 1e-9,
      `t=${t}: prospective ${r.prospective} vs retrospective ${r.retrospective}`
    );
  }
});

test('an endowment reserve reaches the sum assured exactly at maturity', () => {
  const B = life.illustrativeBasis();
  const r = life.reserve(B, 40, 20, { i: I04, benefitType: 'endowment', n: 20, sumAssured: 1000000 });
  assert.equal(r.prospective, 1000000);
});

test('overriding the premium makes the methods disagree, and that is reported not hidden', () => {
  const T = toyT();
  const r = life.reserve(T, 0, 1, { i: I25, premium: 0.5 });
  assert.equal(r.premiumOverridden, true);
  assert.equal(r.methodsAgree, false);
  assert.match(r.disagreementReason, /SHOULD disagree/);
  assert.notEqual(r.prospective, r.retrospective);
});

test('a negative term-assurance reserve is not clamped unless asked', () => {
  const B = life.illustrativeBasis();
  const free = life.reserve(B, 40, 19, { i: I04, benefitType: 'term', n: 20 });
  const clamped = life.reserve(B, 40, 19, {
    i: I04, benefitType: 'term', n: 20, clampAtZero: true,
  });
  assert.ok(clamped.prospective >= 0);
  if (free.prospective < 0) assert.equal(clamped.prospective, 0);
  assert.match(free.negativeReserveNote, /regulatory adjustment, not arithmetic/);
});

// --------------------------------------------------------------------------
// Fund, income and the quote check
// --------------------------------------------------------------------------

test('fund -> income -> fund round-trips on a real basis', () => {
  const B = life.illustrativeBasis();
  for (const g of [0, 10]) {
    for (const e of [0, 0.05]) {
      const income = life.fundToIncome({
        fund: 6000000, x: 65, basis: B, i: I04, escalation: e, guarantee: g, m: 12, sensitivity: false,
      });
      const back = life.incomeToFund({
        targetIncomePerInstalment: income.incomePerInstalment,
        x: 65, basis: B, i: I04, escalation: e, guarantee: g, m: 12,
      });
      assert.ok(
        Math.abs(back.fund - 6000000) / 6000000 < 1e-6,
        `g=${g} e=${e}: round trip gave ${back.fund}`
      );
    }
  }
});

test('an expense loading reduces the income proportionally, and 100% is refused', () => {
  const B = life.suppliedFactorBasis('a worked-example factor');
  const plain = life.fundToIncome({
    fund: 6000000, x: 65, basis: B, i: I04, m: 12, factorOverride: 12, sensitivity: false,
  });
  const loaded = life.fundToIncome({
    fund: 6000000, x: 65, basis: B, i: I04, m: 12, factorOverride: 12,
    expenseLoading: 0.05, sensitivity: false,
  });
  assert.ok(Math.abs(loaded.incomePerInstalment - plain.incomePerInstalment * 0.95) < 1e-9);
  assert.throws(
    () => life.incomeToFund({
      targetIncomePerInstalment: 1000, x: 65, basis: B, i: I04, factorOverride: 12, expenseLoading: 1,
    }),
    /must be below 1/
  );
});

test('a zero fund buys a zero income, which is not an error', () => {
  const B = life.suppliedFactorBasis('a worked-example factor');
  const out = life.fundToIncome({
    fund: 0, x: 65, basis: B, i: I04, m: 12, factorOverride: 12, sensitivity: false,
  });
  assert.equal(out.incomePerInstalment, 0);
  assert.equal(out.incomePerInstalmentCents, 0);
});

test('a rand figure carries its illustration label and the life-vs-living distinction', () => {
  const B = life.illustrativeBasis();
  const out = life.fundToIncome({ fund: 6e6, x: 65, basis: B, i: I04, sensitivity: false });
  assert.match(out.illustration, /ILLUSTRATION/);
  assert.match(out.illustration, /not a published table/);
  assert.match(out.productNote, /not a living annuity/);
  assert.match(out.quoteNote, /not a quote/);
  assert.equal(out.basis.isIllustrative, true);
  assert.ok(Number.isInteger(out.incomePerInstalmentCents), 'money crossing a boundary is integer cents');
});

test('the sensitivity strip spans i, mortality and the guarantee', () => {
  const B = life.illustrativeBasis();
  const out = life.fundToIncome({ fund: 6e6, x: 65, basis: B, i: I04, guarantee: 10 });
  const s = out.sensitivity;
  assert.ok(s.iPlus1pct > s.base, 'a higher discount rate must buy more income');
  assert.ok(s.iMinus1pct < s.base);
  assert.ok(s.mortalityLighter < s.base, 'lighter mortality must buy less income');
  assert.ok(s.mortalityHeavier > s.base);
  assert.ok(s.withoutGuarantee > s.base, 'dropping the guarantee must raise the income');
});

test("money's worth and the implied rate behave as the monotone problem they are", () => {
  const B = life.illustrativeBasis();
  const q = life.annuityQuoteCheck({
    purchasePrice: 6000000, quotedIncomePerInstalment: 38000, x: 65, basis: B, i: I04, m: 12,
  });
  assert.ok(q.moneysWorth > 0);
  assert.ok(Number.isFinite(q.impliedRate));
  // At the implied rate the value must equal the price.
  const atImplied = life.annuityQuoteCheck({
    purchasePrice: 6000000, quotedIncomePerInstalment: 38000, x: 65, basis: B,
    i: annualEffective(q.impliedRate), m: 12,
  });
  assert.ok(Math.abs(atImplied.moneysWorth - 1) < 1e-9, `moneysWorth at implied rate ${atImplied.moneysWorth}`);
  assert.ok(Math.abs(q.simplePaybackAge - (65 + 6000000 / (38000 * 12))) < 1e-9);
  // No verdict is RENDERED. The only place a verdict word may appear is the
  // interpretation, and there it appears in order to be denied.
  const { interpretation, ...rest } = q;
  assert.ok(!/good deal|poor value|bad deal|fair value|rip.?off/i.test(JSON.stringify(rest)));
  assert.match(interpretation, /not proof of a bad deal/i);
});

test('simple payback is withheld for an escalating quote rather than shown wrong', () => {
  const B = life.illustrativeBasis();
  const q = life.annuityQuoteCheck({
    purchasePrice: 6000000, quotedIncomePerInstalment: 30000, x: 65, basis: B, i: I04,
    escalation: 0.05, m: 12,
  });
  assert.equal(q.simplePaybackYears, null);
  assert.match(q.simplePaybackNote, /not shown for an escalating quote/);
});

test('an implied rate outside the bracket is reported, not returned as an endpoint', () => {
  const B = life.illustrativeBasis();
  const generous = life.annuityQuoteCheck({
    purchasePrice: 100000, quotedIncomePerInstalment: 38000, x: 65, basis: B, i: I04, m: 12,
  });
  assert.equal(generous.impliedRate, null);
  assert.match(generous.impliedRateNote, /above 50%/);
  const mean = life.annuityQuoteCheck({
    purchasePrice: 60000000, quotedIncomePerInstalment: 1000, x: 65, basis: B, i: I04, m: 12,
  });
  assert.equal(mean.impliedRate, null);
  assert.match(mean.impliedRateNote, /below -5%/);
});

// --------------------------------------------------------------------------
// Mortality adjustment
// --------------------------------------------------------------------------

test('a no-op adjustment returns the table unchanged, value for value', () => {
  const T = toyT();
  const same = life.adjustBasis(T, { multiplier: 1, ageRating: 0, improvementRate: 0, projectionYears: 0 });
  assert.deepEqual([...same.l], [...T.l]);
  assert.deepEqual([...same.q], [...T.q]);
  const withF = life.adjustBasis(T, { improvementRate: 0.02, projectionYears: 0 });
  assert.deepEqual([...withF.l], [...T.l]);
});

test('the improvement step is exact, and geometric improves faster than exponential', () => {
  // q = 0.01, f = 0.02, t = 5.
  const geometric = 0.01 * Math.pow(0.98, 5);
  const exponential = 0.01 * Math.exp(-0.1);
  assert.ok(Math.abs(geometric - 0.009039207968) < 1e-15);
  assert.ok(Math.abs(exponential - 0.0090483741803596) < 1e-15);
  assert.ok(exponential > geometric, 'geometric improvement is the faster of the two');

  const one = life.buildLifeTable({ mode: 'from_q', rows: '40,0.01\n41,1.0', radix: 1000 });
  const g = life.adjustBasis(one, { improvementRate: 0.02, projectionYears: 5, improvementModel: 'geometric' });
  const x = life.adjustBasis(one, { improvementRate: 0.02, projectionYears: 5, improvementModel: 'exponential' });
  assert.ok(Math.abs(g.q[0] - geometric) < 1e-15);
  assert.ok(Math.abs(x.q[0] - exponential) < 1e-15);
});

test('a multiplier scales q and is clamped at certain death, with the clamps counted', () => {
  const T = toyT();
  const k2 = life.adjustBasis(T, { multiplier: 2 });
  assert.deepEqual([...k2.l], [1000, 600, 150, 0]);
  assert.equal(life.lifeExpectancy(k2, 0).curtate, 0.75);
  const k5 = life.adjustBasis(T, { multiplier: 5 });
  assert.ok(k5.adjustmentReport.agesClampedToCertainDeath >= 1);
});

test('an adjusted basis carries a provenance line into every later result', () => {
  const B = life.illustrativeBasis();
  const adjusted = life.adjustBasis(B, { multiplier: 0.9, ageRating: -2, improvementRate: 0.01, projectionYears: 10 });
  const line = adjusted.provenance.adjustments[adjusted.provenance.adjustments.length - 1];
  assert.match(line, /x0\.9/);
  assert.match(line, /rated -2y/);
  assert.match(line, /improved 0\.01 for 10y/);
  const factor = life.annuityDue(adjusted, 65, { i: I04 });
  assert.ok(factor.basis.provenance.adjustments.includes(line), 'provenance was lost on the way out');
  assert.equal(factor.basis.isIllustrative, true);
});

test('an age rating past the ends of the table repeats rather than extrapolating', () => {
  const T = toyT();
  const setBack = life.adjustBasis(T, { ageRating: -2 });
  // q'_0 and q'_1 both reach back past the start, so both take q_0.
  assert.equal(setBack.q[0], T.q[0]);
  assert.ok(setBack.adjustmentReport.agesClampedAtTableEnds > 0);
});

// --------------------------------------------------------------------------
// Runtime invariants
// --------------------------------------------------------------------------

test('the exported invariants pass on the shipped illustrative basis', () => {
  const B = life.illustrativeBasis();
  const guarantee = life.checkGuaranteeReducesIncome({ basis: B, x: 65, i: I04 });
  assert.equal(guarantee.ok, true, guarantee.failures.join('; '));
  const improvement = life.checkImprovementMakesAnnuitiesDearer({ basis: B, x: 65, i: I04 });
  assert.equal(improvement.ok, true, improvement.failures.join('; '));
  assert.ok(improvement.factorAfter > improvement.factorBefore);
  const reserves = life.checkReserveMethodsAgree({ basis: B, x: 40, i: I04 });
  assert.equal(reserves.ok, true, reserves.failures.join('; '));
  assert.equal(life.assertLifeInvariants({ basis: B, x: 65, i: I04 }).ok, true);
});

test('the guarantee invariant is enforced at runtime, not only in this file', () => {
  // A guaranteed factor below the whole-life factor is unreachable through the
  // public API, so the guard is exercised directly on the error type it throws.
  assert.equal(typeof life.InvariantViolationError, 'function');
  const err = new life.InvariantViolationError('test', { a: 1 });
  assert.equal(err.name, 'InvariantViolationError');
  assert.equal(err.reason, 'test');
  // And the joint-life bound is checked on every call.
  const B = life.illustrativeBasis();
  const j = life.jointLifeAnnuity(B, 65, B, 62, { i: I04, timing: life.DUE });
  assert.ok(j.lastSurvivor <= j.singleLifeX + j.singleLifeY);
});

test('assertLifeInvariants throws rather than returning a quiet false', () => {
  assert.throws(
    () => life.assertLifeInvariants({ basis: null, x: 65, i: I04 }),
    life.MortalityBasisRequired
  );
});

// --------------------------------------------------------------------------
// Consistency of the whole basis under the identity checker
// --------------------------------------------------------------------------

test('every identity holds at every age on the illustrative basis', () => {
  const B = life.illustrativeBasis();
  const report = life.validateBasis(B, { i: I04 });
  assert.equal(report.usable, true, JSON.stringify(report.checks.filter((c) => !c.passes)));
  for (const c of report.checks) {
    assert.equal(c.passes, true, `${c.name} failed at age ${c.worstAge} by ${c.worstResidual}`);
  }
  const identity = life.assuranceAnnuityIdentity(B, { i: I04 });
  assert.equal(identity.passes, true);
  assert.ok(identity.worstResidual < 1e-12, `worst residual ${identity.worstResidual}`);
  for (const e of identity.endowmentChecks) {
    assert.equal(e.passes, true, `endowment identity failed at n = ${e.n}`);
  }
});

test('the checker reports the complete expectancies for eyeball comparison', () => {
  const B = life.illustrativeBasis();
  const report = life.validateBasis(B, { i: I04 });
  assert.equal(report.completeExpectancies[0], null);      // the law starts at 20
  assert.ok(report.completeExpectancies[65] > 0);
  assert.ok(report.completeExpectancies[75] < report.completeExpectancies[65]);
  assert.match(report.eyeballNote, /Stats SA or/);
});

// --------------------------------------------------------------------------
// Regressions
// --------------------------------------------------------------------------
//
// Each test below was written against a defect that the 123 tests above ran
// straight over. Every one of them fails on the code as it was and passes on
// the code as it is; that pairing is the deliverable, not the diff.

const I06 = annualEffective(0.06);

/** t p_x by explicit forward multiplication — deliberately not the module's recursion. */
function survivalBySummation(basis, x, t) {
  let p = 1;
  for (let k = 0; k < t; k++) p *= 1 - basis.q[x + k - basis.startAge];
  return p;
}

test('a term or endowment premium is paid over the TERM by default, not to omega', () => {
  const T = toyT();
  // Toy T at i = 25%: A_{0:2} = 0.672 and adue_{0:2} = 1.64 are both worked
  // examples above, so the endowment premium is 0.672/1.64 = 84/205. The
  // whole-life annuity adue_0 = 1.96 gives 0.342857 instead — a premium 16%
  // too small, payable for years after the endowment has been settled, which
  // is the arrangement netLevelPremium refuses when asked for it explicitly.
  const endow = life.netLevelPremium(T, 0, { i: I25, benefitType: 'endowment', n: 2 });
  assert.ok(Math.abs(endow.netPremium - 84 / 205) < 1e-15, `got ${endow.netPremium}`);
  assert.equal(endow.premiumTerm, 2, 'the reported basis of the premium must be the one used');
  assert.equal(endow.premiumTermSupplied, false);
  assert.ok(Math.abs(endow.equationOfValue.annuityFactor - 1.64) < 1e-14);

  const term = life.netLevelPremium(T, 0, { i: I25, benefitType: 'term', n: 2 });
  assert.ok(Math.abs(term.netPremium - 44 / 205) < 1e-15, `got ${term.netPremium}`);
  assert.equal(term.premiumTerm, 2);

  // Whole life is the one benefit whose premiums genuinely run to omega.
  const whole = life.netLevelPremium(T, 0, { i: I25 });
  assert.equal(whole.premiumTerm, null);
  assert.ok(Math.abs(whole.netPremium - 76 / 245) < 1e-14);

  // An explicit shorter term still wins: A_{0:2}/adue_{0:1} = 0.672/1.
  const short = life.netLevelPremium(T, 0, {
    i: I25, benefitType: 'endowment', n: 2, premiumTerm: 1,
  });
  assert.equal(short.premiumTerm, 1);
  assert.equal(short.premiumTermSupplied, true);
  assert.ok(Math.abs(short.netPremium - 0.672) < 1e-14);
});

test('0V is zero and the three reserve methods agree for term and endowment too', () => {
  const B = life.illustrativeBasis();
  // The premium, from an explicit summation rather than from any factor
  // function: A_{40:20} = sum v^(k+1) kp_40 q_{40+k} + v^20 20p_40, over
  // adue_{40:20} = sum v^k kp_40.
  const v = 1 / 1.06;
  let A = Math.pow(v, 20) * survivalBySummation(B, 40, 20);
  let adue = 0;
  for (let k = 0; k < 20; k++) {
    const kp = survivalBySummation(B, 40, k);
    A += Math.pow(v, k + 1) * kp * B.q[40 + k - B.startAge];
    adue += Math.pow(v, k) * kp;
  }
  const byHand = 100000 * A / adue;
  const priced = life.netLevelPremium(B, 40, {
    i: I06, benefitType: 'endowment', n: 20, sumAssured: 100000,
  });
  assert.ok(Math.abs(priced.netPremium - byHand) < 1e-9, `${priced.netPremium} vs ${byHand}`);

  for (const [benefitType, n] of [['endowment', 20], ['term', 20]]) {
    const check = life.checkReserveMethodsAgree({
      basis: B, x: 40, i: I06, benefitType, n, durations: [0, 1, 5, 10, 19],
    });
    assert.equal(check.ok, true, `${benefitType}: ${check.failures.join('; ')}`);
    assert.equal(check.benefitType, benefitType);
    const zero = life.reserve(B, 40, 0, { i: I06, benefitType, n, sumAssured: 100000 });
    assert.ok(Math.abs(zero.prospective) < 1e-8, `${benefitType} 0V was ${zero.prospective}`);
  }
});

test('at m = 1 the m-thly factor reproduces the annual one, for every variant and both timings', () => {
  const B = life.illustrativeBasis();
  const annual = {
    whole_life: (timing) => (timing === life.DUE
      ? life.annuityDue(B, 65, { i: I04 })
      : life.annuityImmediate(B, 65, { i: I04 })),
    temporary: (timing) => life.temporaryAnnuity(B, 65, 20, { i: I04, timing }),
    deferred: (timing) => life.deferredAnnuity(B, 65, 10, { i: I04, timing }),
    guaranteed: (timing) => life.guaranteedAnnuity(B, 65, 10, { i: I04, timing }),
  };
  const extras = {
    whole_life: {}, temporary: { n: 20 }, deferred: { deferment: 10 }, guaranteed: { guarantee: 10 },
  };
  for (const variant of Object.keys(annual)) {
    for (const timing of [life.DUE, life.IMMEDIATE]) {
      const mthly = life.annuityPayableMthly(B, 65, {
        i: I04, m: 1, variant, timing, ...extras[variant],
      }).value;
      const want = annual[variant](timing).value;
      assert.ok(
        Math.abs(mthly - want) < 1e-13,
        `${variant}/${timing} at m = 1: ${mthly} vs the annual ${want}`
      );
    }
  }
});

test('the m-thly due-to-arrear step is one instalment net of the endpoint, not a flat 1/m', () => {
  const B = life.illustrativeBasis();
  const nEx = life.pureEndowment(B, 65, 20, { i: I04 }).value;
  const uEx = life.pureEndowment(B, 65, 10, { i: I04 }).value;
  const vg = Math.pow(1 / 1.04, 10);

  const temporary = life.annuityPayableMthly(B, 65, {
    i: I04, m: 12, variant: 'temporary', n: 20, timing: life.IMMEDIATE,
  });
  assert.ok(Math.abs(temporary.immediateOffset - (1 - nEx) / 12) < 1e-15);
  assert.ok(Math.abs(temporary.due - temporary.value - (1 - nEx) / 12) < 1e-15);

  const deferred = life.annuityPayableMthly(B, 65, {
    i: I04, m: 12, variant: 'deferred', deferment: 10, timing: life.IMMEDIATE,
  });
  assert.ok(Math.abs(deferred.immediateOffset - uEx / 12) < 1e-15);

  const guaranteed = life.annuityPayableMthly(B, 65, {
    i: I04, m: 12, variant: 'guaranteed', guarantee: 10, timing: life.IMMEDIATE,
  });
  assert.ok(Math.abs(guaranteed.immediateOffset - (1 - vg + uEx) / 12) < 1e-15);
  assert.ok(Math.abs(guaranteed.immediateOffset - 1 / 12) > 1e-3, 'the flat step is not right here');

  // Whole life is the only variant for which the flat 1/m is the right answer.
  const whole = life.annuityPayableMthly(B, 65, { i: I04, m: 12, timing: life.IMMEDIATE });
  assert.equal(whole.immediateOffset, 1 / 12);
  assert.match(whole.immediateOffsetNote, /only for a whole-life annuity/);
});

test('an escalating m-thly factor escalates every instalment, and declares that it does', () => {
  const B = life.illustrativeBasis();
  const i10 = annualEffective(0.10);
  const f = life.annuityPayableMthly(B, 65, {
    i: i10, m: 12, variant: 'guaranteed', guarantee: 10, escalation: 0.05, timing: life.DUE,
  });
  // What the closed form at j actually values: 120 instalments of 1/12, the
  // one at time s/12 escalated by (1+e)^(s/12).
  let everyInstalment = 0;
  for (let s = 0; s < 120; s++) {
    everyInstalment += (Math.pow(1.05, s / 12) / 12) * Math.pow(1 / 1.10, s / 12);
  }
  assert.ok(Math.abs(f.certainPart - everyInstalment) < 1e-12, `got ${f.certainPart}`);

  // What an escalating pension usually does instead: step once a year, on the
  // anniversary. It is 2% cheaper, so the choice is not a rounding detail.
  let annualStep = 0;
  for (let k = 0; k < 10; k++) {
    for (let s = 0; s < 12; s++) {
      annualStep += (Math.pow(1.05, k) / 12) * Math.pow(1 / 1.10, k + s / 12);
    }
  }
  assert.ok(f.certainPart / annualStep - 1 > 0.02, 'the two designs must differ materially');

  assert.match(f.escalationStepNote, /EVERY INSTALMENT/);
  assert.match(f.certainPartMethod, /escalationStepNote/);
  assert.ok(!/exact/i.test(f.certainPartMethod), 'the certain part is exact only at e = 0');
  assert.equal(
    life.annuityPayableMthly(B, 65, { i: i10, m: 12, timing: life.DUE }).escalationStepNote,
    null,
    'there is nothing to declare at e = 0'
  );
  // The rand figure carries the assumption too, because that is what is read.
  const income = life.fundToIncome({
    fund: 1000000, x: 65, basis: B, i: i10, escalation: 0.05, sensitivity: false,
  });
  assert.match(income.escalationStepNote, /EVERY INSTALMENT/);
});

test('the escalating annuity in arrear pays (1+e) at time 1, and the object says so', () => {
  const B = life.illustrativeBasis();
  const out = life.annuityImmediate(B, 65, { i: I06, escalation: 0.05 });
  let fromValuationDate = 0;
  let fromFirstPayment = 0;
  for (let t = 1; 65 + t <= B.omega; t++) {
    const term = Math.pow(1 / 1.06, t) * survivalBySummation(B, 65, t);
    fromValuationDate += Math.pow(1.05, t) * term;
    fromFirstPayment += Math.pow(1.05, t - 1) * term;
  }
  assert.ok(Math.abs(out.value - fromValuationDate) < 1e-12, `got ${out.value}`);
  assert.ok(Math.abs(fromValuationDate / fromFirstPayment - 1.05) < 1e-12);
  assert.match(out.escalationTimingNote, /at time 1/);
  assert.equal(
    life.annuityDue(B, 65, { i: I06 }).escalationTimingNote,
    null,
    'the two conventions coincide at e = 0, so there is nothing to warn about'
  );
});

test('a common shock lowers every factor; the dependence shows only against the same marginals', () => {
  const B = life.illustrativeBasis();
  const independent = life.jointLifeAnnuity(B, 65, B, 62, { i: I04, timing: life.DUE });
  const shocked = life.jointLifeAnnuity(B, 65, B, 62, {
    i: I04, timing: life.DUE, dependence: 'common_shock', lambda: 0.01,
  });
  assert.ok(
    shocked.jointLife < independent.jointLife,
    'the shock adds force to every life, so it cannot RAISE the joint factor'
  );
  assert.ok(
    shocked.jointLife > shocked.jointLifeUnderIndependentMarginals,
    'against its own marginals the shocked joint state must be dearer'
  );
  assert.ok(Math.abs(independent.jointLife - independent.jointLifeUnderIndependentMarginals) < 1e-14);
  assert.match(independent.dependenceNote, /SAME MARGINAL MORTALITY/);
  assert.match(independent.dependenceNote, /jointLifeUnderIndependentMarginals/);
  assert.match(shocked.dependenceNote, /jointLifeUnderIndependentMarginals/);
});

test('every row of the recursive reserve schedule foots exactly', () => {
  const B = life.illustrativeBasis();
  const r = life.reserve(B, 40, 5, { i: I04, sumAssured: 100000 });
  assert.ok(r.schedule.length > 0);
  for (const row of r.schedule) {
    const closes = row.openingReserve + row.premium + row.interest
      - row.deathCost + row.releaseOnDeath;
    assert.ok(
      Math.abs(closes - row.closingReserve) < 1e-8,
      `t = ${row.t}: the row adds to ${closes} but closes at ${row.closingReserve}`
    );
    // And the release is the residue a hand-check would otherwise read as
    // accumulating error: it is positive and it grows.
    assert.ok(row.releaseOnDeath > 0);
  }
  const growth = r.schedule.map((row) => row.releaseOnDeath);
  for (let k = 1; k < growth.length; k++) assert.ok(growth[k] > growth[k - 1]);
  assert.match(r.scheduleNote, /PER SURVIVOR/);
});

test('the two cent figures are the same money: m instalments add back to the annual rate', () => {
  const B = life.illustrativeBasis();
  for (const m of [1, 4, 12]) {
    const out = life.fundToIncome({
      fund: 1000000, x: 65, basis: B, i: I06, m, sensitivity: false,
    });
    assert.ok(Number.isInteger(out.incomePerInstalmentCents));
    assert.ok(Number.isInteger(out.annualRateCents));
    assert.ok(Number.isInteger(out.instalmentsWithAnExtraCent));
    assert.ok(Number.isInteger(out.instalmentsWithACentLess));
    assert.strictEqual(
      m * out.incomePerInstalmentCents + out.instalmentsWithAnExtraCent - out.instalmentsWithACentLess,
      out.annualRateCents,
      `m = ${m}: the instalments do not add back to the annual rate`
    );
    assert.ok(out.instalmentsWithAnExtraCent >= 0 && out.instalmentsWithAnExtraCent < m);
    assert.ok(out.instalmentsWithACentLess >= 0 && out.instalmentsWithACentLess < m);
    assert.ok(out.instalmentsWithAnExtraCent === 0 || out.instalmentsWithACentLess === 0);
    assert.match(out.centsNote, /authoritative/);
  }
});

test('the sensitivity strip bumps the EFFECTIVE rate, whatever basis the input carried', () => {
  const B = life.illustrativeBasis();
  // 9% nominal compounded monthly is 9.38% effective, so adding 0.01 to the
  // raw .value moves the effective rate by 1.09pp, not by 1.
  const out = life.fundToIncome({
    fund: 1000000, x: 65, basis: B, i: annualNominal(0.09, 12), m: 12,
  });
  const at = (delta) => life.fundToIncome({
    fund: 1000000, x: 65, basis: B, i: annualEffective(out.i + delta), m: 12, sensitivity: false,
  }).value;
  assert.ok(
    Math.abs(out.sensitivity.iPlus1pct - at(0.01)) < 1e-9,
    `strip ${out.sensitivity.iPlus1pct} vs a genuine +1pp ${at(0.01)}`
  );
  assert.ok(Math.abs(out.sensitivity.iMinus1pct - at(-0.01)) < 1e-9);
  assert.match(out.sensitivity.rateBumpNote, /EFFECTIVE/);
  // An effective input was never ambiguous, and must not have moved.
  const effective = life.fundToIncome({ fund: 1000000, x: 65, basis: B, i: I06, m: 12 });
  const effectiveAt = life.fundToIncome({
    fund: 1000000, x: 65, basis: B, i: annualEffective(0.07), m: 12, sensitivity: false,
  }).value;
  assert.ok(Math.abs(effective.sensitivity.iPlus1pct - effectiveAt) < 1e-9);
});

test('the runtime invariants carry their basis, like every other number here', () => {
  const B = life.illustrativeBasis();
  const reports = [
    life.checkGuaranteeReducesIncome({ basis: B, x: 65, i: I04 }),
    life.checkImprovementMakesAnnuitiesDearer({ basis: B, x: 65, i: I04 }),
    life.checkReserveMethodsAgree({ basis: B, x: 40, i: I04 }),
  ];
  for (const r of reports) {
    assert.ok(r.basis, `${r.name} left the module with no basis attached`);
    assert.equal(r.basis.isIllustrative, true);
    assert.equal(typeof r.basis.label, 'string');
    assert.ok(r.basis.params);
  }
  // The improvement check reports a factor from a SECOND table, so that table
  // travels with it as well.
  const improved = reports[1].improvedBasis;
  assert.ok(improved, 'the improved factor left with no basis of its own');
  assert.match(improved.provenance.adjustments.join(' '), /improved/);
});

// --------------------------------------------------------------------------
// Regressions, second pass
// --------------------------------------------------------------------------
//
// Each test below fails on the module as the first fix pass left it and passes
// on the module as it is. The independent quantities are written out here —
// the law's survival in closed form, every instalment summed one by one, the
// UDD identity from the textbook — never read back from the function under
// test.

/** tp_x on a Makeham law with c > 1, written out: exp(-A t - (B/ln c) c^x (c^t - 1)), nobody at omega. */
function lawSurvival(basis, x, t) {
  const { A, B, c } = basis.params;
  if (x + t >= basis.omega) return 0;
  return Math.exp(-A * t - (B / Math.log(c)) * Math.pow(c, x) * (Math.pow(c, t) - 1));
}

/** The annuity itself: 1/m at t = k/m for k from 12*from to 12*to - 1, discounted and weighted by survival. */
function instalmentSum(survival, i, m, from, to) {
  let s = 0;
  for (let k = from * m; k < to * m; k++) s += Math.pow(1 + i, -k / m) * survival(k / m) / m;
  return s;
}

/** The illustrative law's own q's, pasted as a TABLE: same whole-age survival, no curve in between. */
function tableOfLaw(B) {
  return life.buildLifeTable({
    mode: 'from_q', rows: B.q.map((q, k) => [B.ages[k], q]), radix: 100000,
  });
}

/** Under uniform deaths, adue^(m)_x = alpha(m)*adue_x - beta(m) (the textbook UDD identity). */
function uddIdentity(adue, i, m) {
  const d = i / (1 + i);
  const im = m * (Math.pow(1 + i, 1 / m) - 1);
  const dm = m * (1 - Math.pow(1 + i, -1 / m));
  return (i * d / (im * dm)) * adue - (i - im) / (im * dm);
}

test('an m-thly term or endowment premium is struck on the TEMPORARY m-thly annuity', () => {
  const B = life.illustrativeBasis();
  for (const [benefitType, n] of [['endowment', 20], ['term', 20], ['endowment', 10], ['endowment', 30]]) {
    const p = life.netLevelPremium(B, 40, { i: I06, benefitType, n, sumAssured: 100000, m: 12 });
    // Monthly in advance for n years or until death: 12n instalments, summed.
    const aM = instalmentSum((t) => lawSurvival(B, 40, t), 0.06, 12, 0, n);
    assert.ok(
      Math.abs(p.mthly.annuityFactor - aM) < 1e-10,
      `${benefitType} n = ${n}: premium annuity ${p.mthly.annuityFactor}, summed ${aM}`
    );
    const want = 100000 * p.equationOfValue.assuranceFactor / aM;
    assert.ok(Math.abs(p.mthly.annualRate - want) < 1e-6, `${benefitType} n = ${n}: ${p.mthly.annualRate} vs ${want}`);
    assert.equal(p.mthly.annuityVariant, 'temporary');
  }
  // The reviewer's case: R2,691.81 a year, where the whole-life correction on
  // the temporary annuity gave R2,724.39.
  const endow = life.netLevelPremium(B, 40, { i: I06, benefitType: 'endowment', n: 20, sumAssured: 100000, m: 12 });
  assert.ok(Math.abs(endow.mthly.annualRate - 2691.81) < 0.005, `got ${endow.mthly.annualRate}`);
  // On a table, the SAME temporary factor annuityPayableMthly gives, endpoint term included.
  const T = tableOfLaw(B);
  const onTable = life.netLevelPremium(T, 40, { i: I06, benefitType: 'endowment', n: 20, m: 12 });
  const temporary = life.annuityPayableMthly(T, 40, {
    i: I06, m: 12, variant: 'temporary', n: 20, timing: life.DUE,
  });
  assert.equal(onTable.mthly.annuityFactor, temporary.due);
});

test('on a parametric law the m-thly factor is the exact instalment sum, right up to omega', () => {
  const B = life.illustrativeBasis();
  const wholeSum = (x) => instalmentSum((t) => lawSurvival(B, x, t), 0.06, 12, 0, B.omega - x);
  for (const x of [65, 100, 110, 115, 119]) {
    const f = life.annuityPayableMthly(B, x, { i: I06, m: 12, timing: life.DUE });
    assert.ok(Math.abs(f.due / wholeSum(x) - 1) < 1e-12, `x = ${x}: ${f.due} vs the instalment sum ${wholeSum(x)}`);
    assert.equal(f.method, life.EXACT_MTHLY);
  }
  // Three-term Woolhouse asked for by name is honoured, and its gap reported:
  // at 119 it is more than 15% low — an income about a fifth too generous.
  const w = life.annuityPayableMthly(B, 119, {
    i: I06, m: 12, timing: life.DUE, method: life.WOOLHOUSE_THREE_TERM,
  });
  assert.ok(w.approximationError < -0.15, `approximationError ${w.approximationError}`);
  assert.ok(Math.abs(w.exactDue - wholeSum(119)) < 1e-12);
  // And the rand figure a calculator shows is struck on the exact factor.
  const income = life.fundToIncome({ fund: 1e6, x: 119, basis: B, i: I06, m: 12, sensitivity: false });
  assert.ok(Math.abs(income.value - 1e6 / (12 * wholeSum(119))) < 1e-6, `got ${income.value}`);
  assert.equal(income.annuityFactorMethod, life.EXACT_MTHLY);

  // The other variants, each summed over the instalments it actually pays.
  const at100 = (t) => lawSurvival(B, 100, t);
  const deferred = life.annuityPayableMthly(B, 100, {
    i: I06, m: 12, variant: 'deferred', deferment: 10, timing: life.DUE,
  });
  assert.ok(Math.abs(deferred.due - instalmentSum(at100, 0.06, 12, 10, 20)) < 1e-12);
  const guaranteed = life.annuityPayableMthly(B, 100, {
    i: I06, m: 12, variant: 'guaranteed', guarantee: 10, timing: life.DUE,
  });
  const certain = instalmentSum(() => 1, 0.06, 12, 0, 10);
  assert.ok(Math.abs(guaranteed.due - (certain + instalmentSum(at100, 0.06, 12, 10, 20))) < 1e-12);
  const temporary = life.annuityPayableMthly(B, 105, {
    i: I06, m: 12, variant: 'temporary', n: 10, timing: life.DUE,
  });
  assert.ok(Math.abs(temporary.due - instalmentSum((t) => lawSurvival(B, 105, t), 0.06, 12, 0, 10)) < 1e-12);
});

test('on a table the m-thly factor is refused where the within-year readings disagree', () => {
  const B = life.illustrativeBasis();
  const T = tableOfLaw(B);
  const adue = (x) => life.annuityDue(T, x, { i: I06 }).value;

  const fine = life.annuityPayableMthly(T, 65, { i: I06, m: 12, timing: life.DUE });
  assert.equal(fine.method, life.WOOLHOUSE_THREE_TERM);
  assert.ok(fine.methodCheck.relativeSpread < 0.001, `spread at 65 ${fine.methodCheck.relativeSpread}`);
  assert.ok(Math.abs(fine.methodCheck.uniformDeaths - uddIdentity(adue(65), 0.06, 12)) < 1e-10);

  let refusal = null;
  try {
    life.annuityPayableMthly(T, 100, { i: I06, m: 12, timing: life.DUE });
  } catch (err) {
    refusal = err;
  }
  assert.ok(refusal instanceof life.AgeOutOfRangeError, 'a 1.4% spread between methods was priced, not refused');
  assert.match(refusal.reason, /does not determine a factor paid 12 times a year/);
  assert.ok(refusal.detail.relativeSpread > life.MTHLY_METHOD_TOLERANCE);
  assert.ok(Math.abs(refusal.detail.uniformDeaths - uddIdentity(adue(100), 0.06, 12)) < 1e-10);
  for (const figure of [refusal.detail.woolhouse, refusal.detail.uniformDeaths, refusal.detail.constantForce]) {
    assert.ok(refusal.reason.includes(figure.toFixed(6)), `the reason must carry ${figure.toFixed(6)}`);
  }
  // The rand figure inherits the refusal rather than routing around it.
  assert.throws(
    () => life.fundToIncome({ fund: 1e6, x: 100, basis: T, i: I06, m: 12, sensitivity: false }),
    life.AgeOutOfRangeError
  );
  // A caller that accepts a wider spread may say so, and gets the spread back with the answer.
  const accepted = life.annuityPayableMthly(T, 100, {
    i: I06, m: 12, timing: life.DUE, methodTolerance: 0.02,
  });
  assert.ok(accepted.methodCheck.relativeSpread > life.MTHLY_METHOD_TOLERANCE);
  // Yearly payments need no within-year assumption and are never refused.
  assert.equal(life.annuityPayableMthly(T, 119, { i: I06, m: 1, timing: life.DUE }).due, 1);
  // "Exact" cannot be asked of a table: there is no curve between its ages.
  assert.throws(
    () => life.annuityPayableMthly(T, 65, { i: I06, m: 12, timing: life.DUE, method: life.EXACT_MTHLY }),
    life.InvalidBasisError
  );
});

test('toy table T is refused a monthly factor, with the three readings it cannot choose between', () => {
  // All three on the same table at i = 25%: Woolhouse's worked example
  // 1.96 - 11/24; uniform deaths by the UDD identity; a constant force within
  // each year as one geometric sum per year, sum_s (v*p)^(s/12)/12, where the
  // last year (p = 0) keeps only its first instalment.
  const perYear = (r) => (r === 0 ? 1 / 12 : (1 - r) / (12 * (1 - Math.pow(r, 1 / 12))));
  const constantForce = perYear(0.8 * 0.8) + 0.64 * perYear(0.8 * 0.625) + 0.32 * perYear(0);
  let refusal = null;
  try {
    life.annuityPayableMthly(toyT(), 0, { i: I25, m: 12, timing: life.DUE });
  } catch (err) {
    refusal = err;
  }
  assert.ok(refusal instanceof life.AgeOutOfRangeError, 'toy T was given a monthly factor');
  assert.ok(Math.abs(refusal.detail.woolhouse - (1.96 - 11 / 24)) < 1e-12);
  assert.ok(Math.abs(refusal.detail.uniformDeaths - uddIdentity(1.96, 0.25, 12)) < 1e-12);
  assert.ok(Math.abs(refusal.detail.constantForce - constantForce) < 1e-12);
  assert.match(refusal.reason, /Yearly payments \(m = 1\) need no within-year assumption/);
});

test("a couple's escalating income carries its escalation and both notes", () => {
  const B = life.illustrativeBasis();
  const J = life.jointLifeAnnuity(B, 65, B, 62, {
    i: I06, escalation: 0.05, timing: life.IMMEDIATE, m: 12,
  });
  assert.equal(J.escalation, 0.05);
  assert.ok(Math.abs(J.j - (1.06 / 1.05 - 1)) < 1e-15);
  assert.match(J.escalationTimingNote, /at time 1/);
  assert.match(J.mthly.escalationStepNote, /EVERY INSTALMENT/);
  const level = life.jointLifeAnnuity(B, 65, B, 62, { i: I06, timing: life.IMMEDIATE, m: 12 });
  assert.equal(level.escalationTimingNote, null);
  assert.equal(level.mthly.escalationStepNote, null);
});

test('a joint m-thly factor is exact on two laws, and on tables counts the common shock once', () => {
  const B = life.illustrativeBasis();
  const J = life.jointLifeAnnuity(B, 110, B, 105, { i: I06, timing: life.DUE, m: 12, survivorFraction: 1 });
  const joint = instalmentSum((t) => lawSurvival(B, 110, t) * lawSurvival(B, 105, t), 0.06, 12, 0, 10);
  const x = instalmentSum((t) => lawSurvival(B, 110, t), 0.06, 12, 0, 10);
  const y = instalmentSum((t) => lawSurvival(B, 105, t), 0.06, 12, 0, 15);
  assert.equal(J.mthly.method, life.EXACT_MTHLY);
  assert.ok(Math.abs(J.mthly.jointLife / joint - 1) < 1e-12, `${J.mthly.jointLife} vs ${joint}`);
  assert.ok(Math.abs(J.mthly.lastSurvivor / (x + y - joint) - 1) < 1e-12);

  // Tables and a common shock, three-term Woolhouse by name. The joint status
  // has force mu_x + mu_y + lambda; built from the SHOCKED marginals, each of
  // which already holds lambda, it came out as mu_x + mu_y + 3*lambda.
  const T = tableOfLaw(B);
  const lambda = 0.01;
  const opts = { i: I06, timing: life.DUE, dependence: 'common_shock', lambda };
  const S = life.jointLifeAnnuity(T, 65, T, 62, { ...opts, m: 12, method: life.WOOLHOUSE_THREE_TERM });
  const annualJoint = life.jointLifeAnnuity(T, 65, T, 62, opts).jointLife;
  const mu = (age) => life.forceOfMortality(T, age).value;
  const want = annualJoint - 11 / 24 - (143 / 1728) * (Math.log(1.06) + mu(65) + mu(62) + lambda);
  assert.ok(Math.abs(S.mthly.jointLife - want) < 1e-12, `${S.mthly.jointLife} vs ${want}`);
});

test("a term policy's premiums cannot outlive its cover", () => {
  const B = life.illustrativeBasis();
  const opts = { i: I06, benefitType: 'term', n: 20, premiumTerm: 25, sumAssured: 100000 };
  assert.throws(() => life.netLevelPremium(B, 40, opts), /cover has expired/);
  // reserve() prices on the same premium, so it refuses too, rather than
  // reporting a negative reserve on the day the cover ends.
  assert.throws(() => life.reserve(B, 40, 20, opts), /cover has expired/);
  const exact = life.netLevelPremium(B, 40, { ...opts, premiumTerm: 20 });
  assert.equal(exact.premiumTerm, 20);
  assert.ok(Math.abs(exact.netPremium - 108.350343504513) < 1e-6);
});

test('the reserve schedule foots on every row, including the year nobody survives', () => {
  const T = toyT();
  const P = 0.5;    // overridden; the equivalence premium is 0.608/1.96
  const r = life.reserve(T, 0, 3, { i: I25, benefitType: 'endowment', n: 3, premium: P });
  for (const row of r.schedule) {
    const closes = row.openingReserve + row.premium + row.interest
      - row.deathCost + row.releaseOnDeath - row.surplusReleased;
    assert.ok(Math.abs(closes - row.closingReserve) < 1e-12, `t = ${row.t}: ${closes} vs ${row.closingReserve}`);
  }
  // Only the last year (q = 1) releases anything. What it releases, carried
  // back to issue over the 2 years of survival and 3 of interest, must be the
  // whole EPV of the premium excess: (0.5 - 0.608/1.96)*1.96 = 0.98 - 0.608.
  assert.deepEqual(r.schedule.slice(0, 2).map((row) => row.surplusReleased), [0, 0]);
  const surplus = r.schedule[2].surplusReleased;
  assert.ok(Math.abs(surplus * 0.8 ** 3 * 0.5 - (0.98 - 0.608)) < 1e-12, `surplus ${surplus}`);
  assert.ok(Math.abs(surplus - 1.453125) < 1e-12);
  // On the equivalence premium the same row releases nothing.
  const fair = life.reserve(T, 0, 3, { i: I25, benefitType: 'endowment', n: 3 });
  assert.ok(Math.abs(fair.schedule[2].surplusReleased) < 1e-12);
  assert.match(r.scheduleNote, /surplusReleased/);
});

test('the per-instalment cents figure is the one most instalments pay', () => {
  const supplied = life.suppliedFactorBasis('a worked-example factor of 1');
  // R1,000.03 a year in 4 instalments is 100003 cents: three instalments of
  // 25001 and one of 25000. "Per instalment" is 25001, the nearest cent of
  // R250.0075; flooring it labelled the one odd instalment instead.
  const out = life.fundToIncome({
    fund: 1000.03, x: 65, basis: supplied, i: I04, m: 4, factorOverride: 1, sensitivity: false,
  });
  assert.equal(out.incomePerInstalmentCents, 25001);
  assert.equal(out.instalmentsWithACentLess, 1);
  assert.equal(out.instalmentsWithAnExtraCent, 0);
  assert.equal(4 * 25001 - 1, out.annualRateCents);

  const B = life.illustrativeBasis();
  for (const m of [2, 4, 12]) {
    for (let fund = 50000; fund < 5000000; fund += 97531.17) {
      const o = life.fundToIncome({ fund, x: 65, basis: B, i: I06, m, sensitivity: false });
      const odd = o.instalmentsWithAnExtraCent + o.instalmentsWithACentLess;
      assert.ok(2 * odd <= m, `m = ${m}, fund ${fund}: ${odd} of ${m} instalments differ from the figure shown`);
      // And it is the instalment's own nearest cent, including when exactly
      // half the instalments carry the odd cent and there is no majority.
      assert.ok(
        Math.abs(o.incomePerInstalmentCents - o.incomePerInstalment * 100) <= 0.5 + 1e-9,
        `m = ${m}, fund ${fund}: ${o.incomePerInstalmentCents} cents for an instalment of ${o.incomePerInstalment}`
      );
    }
  }
});
