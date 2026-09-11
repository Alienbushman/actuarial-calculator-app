// Life contingencies: the layer that turns "a pot of money" into "an income
// for as long as you live".
//
// THE HONESTY PROBLEM COMES FIRST, BEFORE ANY MATHS.
//
// There is no life table in this file. Not one q_x. Every published table that
// would suit annuity work in South Africa is either proprietary (ASSA's
// insured-lives tables, any insurer's annuitant table), foreign and
// copyrighted (PA(90), a(55), the CMI series), or a population table that is
// the WRONG SHAPE for annuity pricing because annuitants are self-selected,
// healthier and wealthier than the population they come from. Reconstructing
// one "from memory" would be fabricated precision dressed as a rand figure the
// user may act on. So:
//
//   1. The shipped default basis is a PARAMETRIC Makeham law with fully
//      editable A, B, c. It is a textbook teaching calibration (Dickson, Hardy
//      & Waters, "Actuarial Mathematics for Life Contingent Risks", the
//      standard ultimate survival model), chosen because its SHAPE is that of
//      an insured group. It is flagged isIllustrative: true forever, and every
//      figure derived from it carries that flag in the same object as the
//      number.
//   2. A user-supplied table is accepted and validated (positive, non-
//      increasing, contiguous, terminating) before any money is shown.
//   3. If no basis is supplied, every function here THROWS
//      MortalityBasisRequired. There is no silent fallback to the
//      illustration, because a silent fallback is the single most dangerous
//      shortcut available in this module: the number looks identical either
//      way.
//
// THE BASIS TRAVELS WITH THE NUMBER. Every public function returns an object
// carrying { value, ..., basis: { kind, params, label, isIllustrative } }. Not
// a bare number, and not a number with the basis shown in a collapsed panel
// somewhere in the UI. These figures get screenshotted out of context; if the
// basis is separable from the number, it will be separated.
//
// NUMERICAL METHOD. Every factor is computed by BACKWARD RECURSION from omega:
//   adue_x = 1 + v*p_x*adue_{x+1}    A_x = v*q_x + v*p_x*A_{x+1}
//   e_x    = p_x*(1 + e_{x+1})       (Iadue)_x = adue_x + v*p_x*(Iadue)_{x+1}
// Forward summation of v^k * kp_x accumulates kp_x by repeated multiplication
// and drifts over 100+ terms. The recursion is exact, O(omega), and makes the
// terminal condition explicit rather than implied by where a loop stops.
// Commutation functions are provided for hand-checking and exposition only —
// they lose relative significance in the high-age tail and they bake in i.
//
// INTEREST RATES ARE TAGGED. Every `i` here is a tagged annual rate from
// rates.annualEffective() / annualNominal(), never a bare number. See rates.js
// for why a bare Number is refused across this whole library.

import { requireFinite, requireRate, toCents } from './money.js';
import { annualEffective, toEffectiveAnnual } from './rates.js';
import { bisect, NoSolutionError } from './solve.js';

// --------------------------------------------------------------------------
// Typed refusals. Rule 3: refuse rather than guess, and carry a plain-English
// reason the UI can render verbatim.
// --------------------------------------------------------------------------

/**
 * Thrown when a life-contingent calculation is asked for with no mortality
 * basis. This is deliberately NOT a fallback to the illustrative law: the
 * caller must make an explicit choice, because the choice moves the answer by
 * years of life expectancy and tens of percent of income.
 */
export class MortalityBasisRequired extends Error {
  constructor(what = 'this calculation', detail = {}) {
    super(
      `${what} needs a mortality basis and none was supplied. ` +
      'Choose a basis explicitly: build one from your own table with ' +
      'buildLifeTable(), or use illustrativeBasis() and accept that every ' +
      'number it produces is an illustration, not a quote.'
    );
    this.name = 'MortalityBasisRequired';
    this.reason = this.message;
    this.detail = detail;
  }
}

/** Thrown when a supplied table cannot be used: gaps, non-monotone l_x, no terminal closure. */
export class InvalidBasisError extends Error {
  constructor(reason, problems = []) {
    super(reason);
    this.name = 'InvalidBasisError';
    this.reason = reason;
    this.problems = problems;
  }
}

/** Thrown when an age falls outside what the chosen basis can speak to. */
export class AgeOutOfRangeError extends RangeError {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'AgeOutOfRangeError';
    this.reason = reason;
    this.detail = detail;
  }
}

/**
 * Thrown when a runtime invariant fails — a guarantee that raised the income,
 * mortality improvement that made annuities cheaper, reserves that disagree on
 * the equivalence premium. Each of these is a sign error or an indexing error,
 * never a legitimate result, so it is loud at runtime and not only in tests.
 */
export class InvariantViolationError extends Error {
  constructor(reason, detail = {}) {
    super(reason);
    this.name = 'InvariantViolationError';
    this.reason = reason;
    this.detail = detail;
  }
}

// --------------------------------------------------------------------------
// Constants
// --------------------------------------------------------------------------

export const UDD = 'UDD';
export const CONSTANT_FORCE = 'constant_force';

export const DUE = 'due';            // paid in advance, first payment at time 0
export const IMMEDIATE = 'immediate'; // paid in arrear, first payment at time 1

export const GOMPERTZ = 'gompertz';
export const MAKEHAM = 'makeham';

export const TWO_TERM = 'two_term';
export const WOOLHOUSE_THREE_TERM = 'woolhouse_three_term';

/**
 * The shipped illustrative calibration. These three numbers are a TEACHING
 * parameterisation, not a measurement of any population anywhere. They are
 * exposed as a named constant precisely so a caller can see and change them;
 * nothing in this module treats them as authoritative and nothing derived from
 * them loses the isIllustrative flag.
 *
 * asOfYear 2026 / source "textbook illustration". Verify the implied life
 * expectancy against a Stats SA or UN WPP published figure before trusting any
 * rand amount derived from this. The implied mortality doubling time and modal
 * age at death are COMPUTED by mortalityDoublingTime() / modalAgeAtDeath()
 * rather than asserted here, so they cannot go stale against the parameters.
 */
export const ILLUSTRATIVE_MAKEHAM_PARAMS = Object.freeze({
  law: MAKEHAM,
  A: 0.00022,
  B: 0.0000027,
  c: 1.124,
  startAge: 20,
  omega: 120,
  radix: 100000,
});

const MAX_TABLE_ROWS = 200;

// --------------------------------------------------------------------------
// Small shared guards
// --------------------------------------------------------------------------

/**
 * The only way an annual rate enters this module. A bare Number is refused for
 * the reason rates.js gives: "9% a year" is ambiguous, and a life annuity
 * factor is far too sensitive to i to let the ambiguity through.
 */
function effAnnual(rate, name = 'i') {
  if (rate && typeof rate === 'object' && typeof rate.value === 'number') {
    const eff = toEffectiveAnnual(rate);
    requireRate(eff, name);
    return eff;
  }
  throw new TypeError(
    `${name}: expected a tagged annual rate from annualEffective() or ` +
    'annualNominal(). A bare number is ambiguous between effective and nominal.'
  );
}

/**
 * The escalation fork, done correctly.
 *
 * A payment growing at e a year, discounted at i, is valued at
 *   j = (1+i)/(1+e) - 1
 * and NOT at (i - e). At i = 10%, e = 5% the wrong answer is 0.05 and the
 * right one is 0.047619 — a 5% error in the discount rate, compounding over
 * thirty years of an annuity.
 *
 * Correction (h) applies here: "escalating implies a real rate" holds ONLY
 * when e equals inflation. A pension escalating at 75% of CPI — common in SA —
 * is neither a real nor a nominal calculation, and this function is what makes
 * that case expressible instead of forcing a choice between two wrong ones.
 */
function escalatedRate(iEff, escalation) {
  requireFinite(escalation, 'escalation');
  if (1 + escalation <= 0) {
    throw new RangeError('escalation: must be greater than -100%');
  }
  return (1 + iEff) / (1 + escalation) - 1;
}

function requireTiming(timing) {
  // House rule 7: no hidden default. A timing that defaults silently to one
  // convention is off by a whole payment, which at retirement ages is 6-8% of
  // the answer — big enough to matter, small enough to look plausible.
  if (timing !== DUE && timing !== IMMEDIATE) {
    throw new RangeError(
      `timing: must be given explicitly as '${DUE}' (in advance) or ` +
      `'${IMMEDIATE}' (in arrear); got ${timing}`
    );
  }
  return timing;
}

function requireInteger(value, name) {
  requireFinite(value, name);
  if (!Number.isInteger(value)) throw new RangeError(`${name}: must be a whole number, got ${value}`);
  return value;
}

// --------------------------------------------------------------------------
// The basis object
// --------------------------------------------------------------------------
//
// { kind, ages[], l[], q[], omega, startAge, closed, radix, params,
//   label, isIllustrative, provenance:{ sourceName, asOfYear,
//   populationDescribed, adjustments[] } }
//
// ages has N+1 entries and l has N+1 entries; q has N entries, q[k] being the
// one-year death probability for age ages[k]. For a CLOSED table the final
// entry is omega with l = 0 and q[N-1] = 1. For an UNCLOSED table the final
// entry still has l > 0, omega is null, and every factor function refuses.
// That uniform shape is what lets a table basis, a parametric basis and an
// adjusted basis compose with no special cases anywhere downstream.

/**
 * Assert a basis is present and usable. Exported so sibling modules can gate
 * on it without importing the whole factor engine.
 */
export function requireBasis(basis, what = 'this calculation') {
  if (basis === null || basis === undefined) throw new MortalityBasisRequired(what);
  if (typeof basis !== 'object' || typeof basis.kind !== 'string') {
    throw new MortalityBasisRequired(what, { got: typeof basis });
  }
  if (basis.kind === 'none') throw new MortalityBasisRequired(what);
  return basis;
}

function requireUsableTable(basis, what = 'this calculation') {
  requireBasis(basis, what);
  if (basis.kind === 'supplied_factor') {
    throw new InvalidBasisError(
      'a supplied-factor basis carries a factor, not a mortality table, so ' +
      'no age-dependent quantity can be derived from it'
    );
  }
  if (!Array.isArray(basis.l) || !Array.isArray(basis.q)) {
    throw new InvalidBasisError('this basis carries no life table');
  }
  if (!basis.closed) {
    throw new InvalidBasisError(
      'this table does not terminate: its last age still has survivors and no ' +
      'q of 1. Every annuity and assurance sum would silently truncate and ' +
      'come out too small, with no error and no NaN. Rebuild it with ' +
      'closeAtOmega: true, or extend it to a terminal age.'
    );
  }
  return basis;
}

/**
 * The public basis descriptor. This is what gets welded onto every returned
 * number, so it is deliberately small enough to render inline next to a rand
 * figure and complete enough that the figure can be reproduced from it.
 */
export function describeBasis(basis) {
  requireBasis(basis, 'describeBasis');
  return Object.freeze({
    kind: basis.kind,
    params: Object.freeze({ ...(basis.params || {}) }),
    label: basis.label,
    isIllustrative: basis.isIllustrative === true,
    provenance: Object.freeze({
      sourceName: basis.provenance?.sourceName ?? null,
      asOfYear: basis.provenance?.asOfYear ?? null,
      populationDescribed: basis.provenance?.populationDescribed ?? null,
      adjustments: Object.freeze([...(basis.provenance?.adjustments || [])]),
    }),
  });
}

/** Weld a value to its basis. Nothing leaves this module without going through here. */
function stamp(basis, extra) {
  return Object.freeze({ ...extra, basis: describeBasis(basis) });
}

function freezeBasis(basis) {
  Object.freeze(basis.ages);
  Object.freeze(basis.l);
  Object.freeze(basis.q);
  Object.freeze(basis.params);
  Object.freeze(basis.provenance.adjustments);
  Object.freeze(basis.provenance);
  return Object.freeze(basis);
}

function parseRows(rows) {
  // Accepts CSV text (what a textarea gives) or an array of [age, value]
  // pairs (what a test or a sibling module gives). Same validation either way.
  if (Array.isArray(rows)) {
    return rows.map((r, idx) => {
      if (!Array.isArray(r) || r.length < 2) {
        throw new InvalidBasisError(`row ${idx + 1}: expected [age, value]`);
      }
      return { age: Number(r[0]), value: Number(r[1]), line: idx + 1 };
    });
  }
  if (typeof rows !== 'string') {
    throw new InvalidBasisError('rows: expected CSV text or an array of [age, value] pairs');
  }
  const out = [];
  const lines = rows.split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    const raw = lines[n].trim();
    if (raw === '' || raw.startsWith('#')) continue;
    const parts = raw.split(/[,;\t]/).map((s) => s.trim());
    if (parts.length < 2) {
      throw new InvalidBasisError(`line ${n + 1}: expected two columns "age,value", got "${raw}"`);
    }
    const age = Number(parts[0]);
    const value = Number(parts[1]);
    if (out.length === 0 && (!Number.isFinite(age) || !Number.isFinite(value))) {
      continue; // a header row such as "age,q"
    }
    out.push({ age, value, line: n + 1 });
  }
  return out;
}

/**
 * Build a full life table from death rates or from survivors.
 *
 * Refuses rather than interpolates on non-contiguous ages. UN and WHO publish
 * ABRIDGED tables in five-year age groups, and quietly straight-lining between
 * them would produce a table that looks ordinary and prices an annuity wrongly
 * with no trace of the assumption. Expanding an abridged table is a separate,
 * named step; it is not something a builder should do behind the caller's back.
 */
export function buildLifeTable({
  mode = 'from_q',
  rows,
  radix = 100000,
  closeAtOmega = true,
  fractionalAgeAssumption = UDD,
  provenance = {},
  label = null,
  isIllustrative = false,
} = {}) {
  if (mode !== 'from_q' && mode !== 'from_l') {
    throw new InvalidBasisError(`mode: must be 'from_q' or 'from_l', got ${mode}`);
  }
  if (fractionalAgeAssumption !== UDD && fractionalAgeAssumption !== CONSTANT_FORCE) {
    throw new InvalidBasisError(
      `fractionalAgeAssumption: must be '${UDD}' or '${CONSTANT_FORCE}'`
    );
  }
  requireFinite(radix, 'radix');
  if (radix <= 0) throw new InvalidBasisError('radix: must be positive');

  const parsed = parseRows(rows);
  if (parsed.length === 0) throw new InvalidBasisError('rows: no data rows found');
  if (parsed.length > MAX_TABLE_ROWS) {
    throw new InvalidBasisError(`rows: ${parsed.length} rows exceeds the ${MAX_TABLE_ROWS}-row limit`);
  }

  const problems = [];
  for (let k = 0; k < parsed.length; k++) {
    const { age, value, line } = parsed[k];
    if (!Number.isFinite(age) || !Number.isInteger(age)) {
      problems.push(`line ${line}: age "${age}" is not a whole number`);
      continue;
    }
    if (!Number.isFinite(value)) {
      problems.push(`line ${line}: value "${value}" is not a number`);
      continue;
    }
    if (k > 0) {
      const gap = age - parsed[k - 1].age;
      if (gap <= 0) {
        problems.push(`line ${line}: age ${age} does not come after ${parsed[k - 1].age}`);
      } else if (gap > 1) {
        problems.push(
          `line ${line}: ages jump from ${parsed[k - 1].age} to ${age}. This looks like ` +
          'an abridged (five-year) table. Expand it with a named interpolation ' +
          'method first — this builder will not interpolate silently.'
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new InvalidBasisError(`this table cannot be used: ${problems[0]}`, problems);
  }

  const startAge = parsed[0].age;
  let ages;
  let l;
  let q;
  let closed;

  if (mode === 'from_q') {
    q = parsed.map((r) => r.value);
    for (let k = 0; k < q.length; k++) {
      if (q[k] < 0 || q[k] > 1) {
        throw new InvalidBasisError(
          `line ${parsed[k].line}: q = ${q[k]} is outside [0, 1]`,
          [`q at age ${parsed[k].age} is ${q[k]}`]
        );
      }
    }
    if (closeAtOmega) q[q.length - 1] = 1;
    l = [radix];
    for (let k = 0; k < q.length; k++) l.push(l[k] * (1 - q[k]));
    ages = parsed.map((r) => r.age);
    ages.push(startAge + q.length);
    closed = q[q.length - 1] === 1;
  } else {
    l = parsed.map((r) => r.value);
    ages = parsed.map((r) => r.age);
    if (l[0] <= 0) throw new InvalidBasisError('the first l_x must be positive');
    for (let k = 1; k < l.length; k++) {
      if (l[k] > l[k - 1]) {
        throw new InvalidBasisError(
          `line ${parsed[k].line}: l rises from ${l[k - 1]} at age ${ages[k - 1]} to ` +
          `${l[k]} at age ${ages[k]}. Survivors cannot increase — this is usually a ` +
          'paste error, or a population table mistaken for a cohort table.',
          [`l increases at age ${ages[k]}`]
        );
      }
      if (l[k] < 0) throw new InvalidBasisError(`line ${parsed[k].line}: l is negative`);
    }
    if (l[l.length - 1] > 0 && closeAtOmega) {
      // Close by appending a terminal age with no survivors. This is the
      // honest version of "force q = 1 at the last age": it is visible in the
      // age vector rather than hidden in the last q.
      ages = ages.concat([ages[ages.length - 1] + 1]);
      l = l.concat([0]);
    }
    q = [];
    for (let k = 0; k + 1 < l.length; k++) {
      q.push(l[k] > 0 ? (l[k] - l[k + 1]) / l[k] : 1);
    }
    closed = l[l.length - 1] === 0;
  }

  // A q of 1 part-way through means everyone is dead from there on. Truncate
  // at that point rather than carrying a run of l = 0 rows whose ratios are
  // 0/0. omega is the FIRST age with no survivors, by definition.
  for (let k = 1; k < l.length; k++) {
    if (l[k] === 0) {
      ages = ages.slice(0, k + 1);
      l = l.slice(0, k + 1);
      q = q.slice(0, k);
      closed = true;
      break;
    }
  }

  const N = q.length;
  const omega = closed ? ages[N] : null;

  const basis = {
    kind: 'table',
    ages,
    l,
    q,
    N,
    startAge,
    omega,
    closed,
    radix: l[0],
    fractionalAgeAssumption,
    params: {
      startAge,
      omega,
      ageCount: N,
      radix: l[0],
      fractionalAgeAssumption,
    },
    label: label || (
      provenance.sourceName
        ? `${provenance.sourceName}${provenance.asOfYear ? ` (${provenance.asOfYear})` : ''}` +
          `${provenance.populationDescribed ? ` — ${provenance.populationDescribed}` : ''}`
        : 'user-supplied life table (no source named)'
    ),
    isIllustrative,
    provenance: {
      sourceName: provenance.sourceName ?? null,
      asOfYear: provenance.asOfYear ?? null,
      populationDescribed: provenance.populationDescribed ?? null,
      adjustments: [...(provenance.adjustments || [])],
    },
  };
  return freezeBasis(basis);
}

/**
 * Gompertz force of mortality, mu_x = B*c^x, or Makeham's mu_x = A + B*c^x.
 *
 * mu is NOT q. They are close at young ages and diverge fast: at mu = 0.2,
 * q = 0.181. Parametric laws produce mu; life tables produce q; the conversion
 * is q = 1 - exp(-integral of mu over the year), which is what
 * parametricSurvival() does.
 */
export function parametricForce({ A = 0, B, c }, x) {
  requireFinite(A, 'A');
  requireFinite(B, 'B');
  requireFinite(c, 'c');
  requireFinite(x, 'x');
  if (c <= 0) throw new RangeError('c: must be positive');
  return A + B * Math.pow(c, x);
}

/**
 * t-year survival probability under Gompertz/Makeham, in closed form.
 *
 *   tp_x = exp( -A*t - (B/ln c) * c^x * (c^t - 1) )
 *
 * The c = 1 branch is a real branch, not a floating-point nicety: ln c is
 * exactly 0 and B/ln c divides by zero. c = 1 means mortality does not rise
 * with age, so survival is plain exponential at force (A + B).
 *
 * This closed form satisfies tp_x * sp_{x+t} = (t+s)p_x identically, because
 * the exponents telescope: c^x(c^t - 1) + c^{x+t}(c^s - 1) = c^x(c^{t+s} - 1).
 * That identity is the regression guard for any refactor of this exponent.
 */
export function parametricSurvival({ A = 0, B, c }, x, t) {
  requireFinite(A, 'A');
  requireFinite(B, 'B');
  requireFinite(c, 'c');
  requireFinite(x, 'x');
  requireFinite(t, 't');
  if (c <= 0) throw new RangeError('c: must be positive');
  if (t === 0) return 1;
  if (c === 1) return Math.exp(-(A + B) * t);
  const lnc = Math.log(c);
  return Math.exp(-A * t - (B / lnc) * Math.pow(c, x) * (Math.pow(c, t) - 1));
}

/** Years for the Gompertz component of mortality to double: ln2 / ln c. */
export function mortalityDoublingTime(c) {
  requireFinite(c, 'c');
  if (c <= 1) {
    throw new RangeError(
      `c = ${c}: mortality does not rise with age, so it never doubles. ` +
      'A c at or below 1 is legal arithmetic and biologically absurd.'
    );
  }
  return Math.LN2 / Math.log(c);
}

/** Modal age at death for the Gompertz component: ln(ln c / B) / ln c. */
export function modalAgeAtDeath({ B, c }) {
  requireFinite(B, 'B');
  requireFinite(c, 'c');
  if (c <= 1) throw new RangeError('modalAgeAtDeath: needs c > 1');
  if (B <= 0) throw new RangeError('modalAgeAtDeath: needs B > 0');
  const lnc = Math.log(c);
  return Math.log(lnc / B) / lnc;
}

/**
 * Manufacture a basis object from a parametric law. The law's ONLY job is to
 * produce the same shape a pasted table produces, so that mortality
 * adjustment, joint life, the identity checker and every annuity function stay
 * basis-agnostic.
 */
export function parametricBasis({
  law = MAKEHAM,
  A = ILLUSTRATIVE_MAKEHAM_PARAMS.A,
  B = ILLUSTRATIVE_MAKEHAM_PARAMS.B,
  c = ILLUSTRATIVE_MAKEHAM_PARAMS.c,
  startAge = ILLUSTRATIVE_MAKEHAM_PARAMS.startAge,
  omega = ILLUSTRATIVE_MAKEHAM_PARAMS.omega,
  radix = ILLUSTRATIVE_MAKEHAM_PARAMS.radix,
  fractionalAgeAssumption = UDD,
  provenance = {},
  label = null,
  isIllustrative = true,
} = {}) {
  if (law !== GOMPERTZ && law !== MAKEHAM) {
    throw new InvalidBasisError(`law: must be '${GOMPERTZ}' or '${MAKEHAM}', got ${law}`);
  }
  const effA = law === GOMPERTZ ? 0 : A;
  requireFinite(effA, 'A');
  requireFinite(B, 'B');
  requireFinite(c, 'c');
  requireInteger(startAge, 'startAge');
  requireInteger(omega, 'omega');
  if (omega <= startAge) throw new InvalidBasisError('omega must be above startAge');
  if (c <= 0) throw new InvalidBasisError('c must be positive');

  const warnings = [];
  if (c < 1) {
    warnings.push(
      `c = ${c} means mortality FALLS with age. That is arithmetically fine and ` +
      'biologically absurd; the resulting factors are a stress test, not a basis.'
    );
  }
  if (c > 1 && (c < 1.08 || c > 1.13)) {
    warnings.push(
      `c = ${c} sits outside the 1.08-1.13 range typical of a modern population. ` +
      'Not blocked, but worth a second look.'
    );
  }
  if (startAge < 20) {
    warnings.push(
      `startAge = ${startAge}: Gompertz/Makeham fits badly below about age 20 — it ` +
      'cannot reproduce infant mortality or the young-adult accident hump.'
    );
  }

  const rows = [];
  for (let x = startAge; x < omega; x++) {
    const p = parametricSurvival({ A: effA, B, c }, x, 1);
    rows.push([x, 1 - p]);
  }
  // The law never reaches q = 1 exactly, so the table must be force-closed at
  // omega or every downstream sum truncates against an open tail.
  const table = buildLifeTable({
    mode: 'from_q',
    rows,
    radix,
    closeAtOmega: true,
    fractionalAgeAssumption,
    provenance,
    label,
    isIllustrative,
  });

  const params = {
    law,
    A: effA,
    B,
    c,
    startAge,
    omega,
    radix,
    fractionalAgeAssumption,
  };
  const out = {
    ...table,
    kind: 'parametric',
    params,
    warnings,
    label: label || (
      `ILLUSTRATIVE ${law === MAKEHAM ? 'Makeham' : 'Gompertz'} ` +
      `(${law === MAKEHAM ? `A=${effA}, ` : ''}B=${B}, c=${c}) — a parametric curve, ` +
      'not a published table for South Africa or anywhere else'
    ),
    isIllustrative,
    provenance: {
      sourceName: provenance.sourceName ?? 'parametric law (no measured data)',
      asOfYear: provenance.asOfYear ?? null,
      populationDescribed: provenance.populationDescribed
        ?? 'none — a curve shaped like an insured group, fitted to nothing',
      adjustments: [...(provenance.adjustments || [])],
    },
  };
  Object.freeze(out.warnings);
  return freezeBasis(out);
}

/**
 * The shipped illustrative basis. Callers must ask for it BY NAME — nothing in
 * this module reaches for it on their behalf. Overrides are merged so the
 * parameters stay editable, which is the whole point of shipping a law rather
 * than a table.
 */
export function illustrativeBasis(overrides = {}) {
  return parametricBasis({ ...ILLUSTRATIVE_MAKEHAM_PARAMS, ...overrides, isIllustrative: true });
}

/**
 * A stand-in basis for a factor that was handed to us rather than computed —
 * an insurer's own factor, or a factor from a spreadsheet.
 *
 * Correction (j): a supplied factor is still a factor from SOME basis, and the
 * caller has to name it. This exists so that "I was quoted this factor" can be
 * priced without the result pretending we know the mortality behind it.
 */
export function suppliedFactorBasis(label, { isIllustrative = true, provenance = {} } = {}) {
  if (typeof label !== 'string' || label.trim() === '') {
    throw new MortalityBasisRequired(
      'a supplied annuity factor',
      { hint: 'name where the factor came from; an unlabelled factor is unusable' }
    );
  }
  return freezeBasis({
    kind: 'supplied_factor',
    params: {},
    label,
    isIllustrative,
    provenance: {
      sourceName: provenance.sourceName ?? label,
      asOfYear: provenance.asOfYear ?? null,
      populationDescribed: provenance.populationDescribed ?? 'unknown — factor supplied, not derived',
      adjustments: [...(provenance.adjustments || [])],
    },
  });
}

// --------------------------------------------------------------------------
// Survival primitives
// --------------------------------------------------------------------------

function idxOf(basis, x, { allowOmega = false } = {}) {
  requireInteger(x, 'x');
  const k = x - basis.startAge;
  const top = allowOmega ? basis.N : basis.N - 1;
  if (k < 0 || k > top) {
    throw new AgeOutOfRangeError(
      `age ${x} is outside this basis, which runs from ${basis.startAge} to ` +
      `${allowOmega ? basis.omega : basis.omega - 1}`,
      { x, startAge: basis.startAge, omega: basis.omega }
    );
  }
  return k;
}

/** Raw t-year survival from x. Integer t on a table; any t on a parametric law. */
function tpx(basis, x, t) {
  requireFinite(t, 't');
  if (t < 0) throw new RangeError('t: must be zero or more');
  if (t === 0) return 1;
  if (basis.kind === 'parametric') {
    // Exact closed form: no accumulated drift, and the addition identity holds
    // to machine precision.
    if (x < basis.params.startAge) {
      throw new AgeOutOfRangeError(
        `age ${x} is below the start age ${basis.params.startAge} of this law`,
        { x }
      );
    }
    if (x + t >= basis.omega) return 0;
    return parametricSurvival(basis.params, x, t);
  }
  const k = idxOf(basis, x, { allowOmega: true });
  const lx = basis.l[k];
  if (lx <= 0) {
    throw new AgeOutOfRangeError(
      `no survivors at age ${x} on this basis, so no probability is defined from there`,
      { x }
    );
  }
  if (Number.isInteger(t)) {
    const kt = k + t;
    if (kt >= basis.l.length) return 0;
    return basis.l[kt] / lx;
  }
  // Fractional t: split into whole years plus a part-year handled by the
  // stated fractional-age assumption. UDD is linear in l; constant force is
  // linear in ln l. They differ in the second decimal at high ages, which is
  // why the assumption is recorded on the basis rather than chosen here.
  const whole = Math.floor(t);
  const frac = t - whole;
  const base = tpx(basis, x, whole);
  if (frac === 0) return base;
  const kw = k + whole;
  if (kw >= basis.N) return 0;
  const p = 1 - basis.q[kw];
  const partial = basis.fractionalAgeAssumption === CONSTANT_FORCE
    ? Math.pow(p, frac)
    : 1 - frac * basis.q[kw];
  return base * partial;
}

/**
 * Probability that a life aged x survives t more years, with its basis welded
 * on. A survival probability is exactly the kind of number that gets quoted
 * without its basis ("a 65-year-old has a 40% chance of reaching 90") and it
 * is meaningless without one.
 */
export function survivalProbability(basis, x, t) {
  requireUsableTable(basis, 'a survival probability');
  return stamp(basis, { value: tpx(basis, x, t), x, t });
}

/**
 * Force of mortality at x.
 *
 * On a parametric basis this is exact. On a table it is estimated as
 * -0.5*(ln p_{x-1} + ln p_x), which needs the age below x to exist and both
 * p's to be non-zero. When it cannot be estimated the result says so rather
 * than substituting ln p_x alone, because the caller (Woolhouse's third term)
 * has to know to fall back.
 */
export function forceOfMortality(basis, x) {
  requireUsableTable(basis, 'the force of mortality');
  const raw = muAt(basis, x);
  return stamp(basis, { value: raw.mu, available: raw.available, method: raw.method, reason: raw.reason, x });
}

function muAt(basis, x) {
  if (basis.kind === 'parametric') {
    return { mu: parametricForce(basis.params, x), available: true, method: 'exact (parametric law)', reason: null };
  }
  const k = idxOf(basis, x);
  const pHere = 1 - basis.q[k];
  if (k === 0) {
    return {
      mu: null,
      available: false,
      method: null,
      reason: `age ${x} is the first age in this table, so there is no p at ${x - 1} to average with`,
    };
  }
  const pBefore = 1 - basis.q[k - 1];
  if (pHere <= 0 || pBefore <= 0) {
    return {
      mu: null,
      available: false,
      method: null,
      reason: `q reaches 1 at or before age ${x}, so ln p is -Infinity and mu cannot be estimated`,
    };
  }
  return {
    mu: -0.5 * (Math.log(pBefore) + Math.log(pHere)),
    available: true,
    method: 'estimated from a table as -0.5*(ln p_{x-1} + ln p_x)',
    reason: null,
  };
}

// --------------------------------------------------------------------------
// The factor engine: backward recursions, cached per (basis, i)
// --------------------------------------------------------------------------

const factorCache = new WeakMap();

/**
 * adue_x, A_x, e_x and (Iadue)_x for every age, computed once per (basis, i).
 *
 * The cache is keyed on the basis OBJECT and the rate, and bases are frozen,
 * so a stale entry is not reachable: changing anything about a basis produces
 * a new object. A cached column that survives a change of i is a silent
 * wrong-answer generator, which is exactly the trap commutation functions set.
 */
function factorsFor(basis, iEff) {
  requireUsableTable(basis, 'an annuity or assurance factor');
  requireRate(iEff, 'i');
  let byRate = factorCache.get(basis);
  if (!byRate) {
    byRate = new Map();
    factorCache.set(basis, byRate);
  }
  const hit = byRate.get(iEff);
  if (hit) return hit;

  const N = basis.N;
  const v = 1 / (1 + iEff);
  const annuityDue = new Array(N + 1).fill(0);
  const assurance = new Array(N + 1).fill(0);
  const curtate = new Array(N + 1).fill(0);
  const increasingDue = new Array(N + 1).fill(0);

  // At index N the age is omega: no survivors, every factor is 0. Starting the
  // recursion there rather than at omega-1 keeps the terminal conventions of
  // all four columns identical and removes a whole class of off-by-one.
  for (let k = N - 1; k >= 0; k--) {
    const q = basis.q[k];
    const p = 1 - q;
    annuityDue[k] = 1 + v * p * annuityDue[k + 1];
    assurance[k] = v * q + v * p * assurance[k + 1];
    curtate[k] = p * (1 + curtate[k + 1]);
    increasingDue[k] = annuityDue[k] + v * p * increasingDue[k + 1];
  }

  const out = { v, iEff, annuityDue, assurance, curtate, increasingDue };
  byRate.set(iEff, out);
  return out;
}

/** adue_{x:n} by the same recursion, truncated at n. */
function temporaryDue(basis, x, n, iEff) {
  const k = idxOf(basis, x);
  const span = Math.min(n, basis.N - k);
  if (span <= 0) return 0;
  const v = 1 / (1 + iEff);
  let f = 0;
  for (let j = span - 1; j >= 0; j--) f = 1 + v * (1 - basis.q[k + j]) * f;
  return f;
}

/** A^1_{x:n} — term assurance, death benefit only. Never call this A. */
function termAssuranceRaw(basis, x, n, iEff) {
  const k = idxOf(basis, x);
  const span = Math.min(n, basis.N - k);
  if (span <= 0) return 0;
  const v = 1 / (1 + iEff);
  let f = 0;
  for (let j = span - 1; j >= 0; j--) {
    const q = basis.q[k + j];
    f = v * q + v * (1 - q) * f;
  }
  return f;
}

/** nE_x = v^n * np_x, the pure-endowment building block. */
function pureEndowmentRaw(basis, x, n, iEff) {
  requireFinite(n, 'n');
  if (n < 0) throw new RangeError('n: must be zero or more');
  if (n === 0) return 1;
  return Math.pow(1 / (1 + iEff), n) * tpx(basis, x, n);
}

function wholeDue(basis, x, iEff) {
  return factorsFor(basis, iEff).annuityDue[idxOf(basis, x)];
}

function wholeAssuranceRaw(basis, x, iEff) {
  return factorsFor(basis, iEff).assurance[idxOf(basis, x)];
}

// --------------------------------------------------------------------------
// Life expectancy
// --------------------------------------------------------------------------

function survivalCurve(basis, x) {
  const k = idxOf(basis, x, { allowOmega: true });
  const lx = basis.l[k];
  const out = [];
  for (let j = k; j < basis.l.length; j++) out.push(basis.l[j] / lx);
  return out;
}

/**
 * Interpolate the future lifetime t at which the survival curve first crosses
 * a given probability, linearly between the bracketing integer ages.
 */
function quantileOfLifetime(curve, level) {
  for (let t = 0; t < curve.length; t++) {
    if (curve[t] <= level) {
      if (t === 0) return 0;
      if (curve[t] === level) return t;
      const above = curve[t - 1];
      const below = curve[t];
      if (above === below) return t;
      return (t - 1) + (above - level) / (above - below);
    }
  }
  return null;
}

/**
 * Life expectancy, curtate and complete, plus the numbers that actually drive
 * annuity pricing: the median and the longevity tail.
 *
 * The word "expected" in "life expectancy" means arithmetic MEAN. Users read
 * the mean as a deadline. For a realistic curve the median exceeds the mean at
 * retirement ages, so both are returned and neither is called "the" answer.
 */
export function lifeExpectancy(basis, x, {
  fractionalAgeAssumption = null,
  n = null,
  survivalAges = [80, 90, 100],
} = {}) {
  requireUsableTable(basis, 'life expectancy');
  const fa = fractionalAgeAssumption || basis.fractionalAgeAssumption || UDD;
  if (fa !== UDD && fa !== CONSTANT_FORCE) {
    throw new RangeError(`fractionalAgeAssumption: must be '${UDD}' or '${CONSTANT_FORCE}'`);
  }
  const k = idxOf(basis, x);

  // e_x by backward recursion: exact, and free of the cancellation a forward
  // sum of l-ratios suffers at high ages.
  const eVec = new Array(basis.N + 1).fill(0);
  for (let j = basis.N - 1; j >= 0; j--) eVec[j] = (1 - basis.q[j]) * (1 + eVec[j + 1]);
  const curtate = eVec[k];

  const { L, T } = personYears(basis, fa);
  const complete = T[k] / basis.l[k];

  const curve = survivalCurve(basis, x);
  const median = quantileOfLifetime(curve, 0.5);

  const survivalTo = {};
  for (const age of survivalAges) {
    survivalTo[age] = age <= x ? 1 : (age - x + k < basis.l.length ? basis.l[age - x + k] / basis.l[k] : 0);
  }

  const tail = {};
  for (const level of [0.25, 0.1, 0.05]) {
    const t = quantileOfLifetime(curve, level);
    tail[`p${Math.round(level * 100)}`] = t === null ? null : x + t;
  }

  let temporaryCurtate = null;
  let temporaryComplete = null;
  if (n !== null) {
    requireInteger(n, 'n');
    if (n < 0) throw new RangeError('n: must be zero or more');
    let s = 0;
    for (let t = 1; t <= n; t++) s += tpx(basis, x, t);
    temporaryCurtate = s;
    const npx = tpx(basis, x, n);
    temporaryComplete = fa === UDD
      ? s + 0.5 * (1 - npx)
      : (T[k] - (k + n < T.length ? T[k + n] : 0)) / basis.l[k];
  }

  return stamp(basis, {
    x,
    curtate,
    complete,
    fractionalAgeAssumption: fa,
    completeMethod: fa === UDD
      ? 'T_x / l_x with L_x = l_x - 0.5*d_x (uniform distribution of deaths)'
      : 'T_x / l_x with L_x = d_x / (-ln p_x) (constant force over each year of age)',
    median,
    survivalTo,
    tailAges: tail,
    temporaryCurtate,
    temporaryComplete,
    note:
      'The mean (complete) and the median are different questions. Curtate counts ' +
      'whole years only; complete includes the part-year of death under the stated ' +
      'fractional-age assumption.',
  });
}

/** L_x and T_x under the stated fractional-age assumption. */
function personYears(basis, fa) {
  const N = basis.N;
  const L = new Array(N).fill(0);
  for (let k = 0; k < N; k++) {
    const d = basis.l[k] - basis.l[k + 1];
    if (fa === CONSTANT_FORCE) {
      const p = 1 - basis.q[k];
      if (basis.q[k] === 0) {
        L[k] = basis.l[k];             // -ln(1) = 0: the 0/0 case, limit is l_x
      } else if (p <= 0) {
        L[k] = 0;                      // q = 1 under constant force: mu is infinite
      } else {
        L[k] = d / -Math.log(p);
      }
    } else {
      L[k] = basis.l[k] - 0.5 * d;
    }
  }
  const T = new Array(N + 1).fill(0);
  for (let k = N - 1; k >= 0; k--) T[k] = T[k + 1] + L[k];
  return { L, T };
}

/** The full life-table columns, for display and audit. */
export function lifeTableColumns(basis, { fractionalAgeAssumption = null } = {}) {
  requireBasis(basis, 'life-table columns');
  if (!Array.isArray(basis.l)) throw new InvalidBasisError('this basis carries no life table');
  const fa = fractionalAgeAssumption || basis.fractionalAgeAssumption || UDD;
  const { L, T } = personYears(basis, fa);
  const rows = [];
  for (let k = 0; k < basis.N; k++) {
    rows.push({
      age: basis.ages[k],
      l: basis.l[k],
      d: basis.l[k] - basis.l[k + 1],
      q: basis.q[k],
      p: 1 - basis.q[k],
      L: L[k],
      T: T[k],
      m: L[k] > 0 ? (basis.l[k] - basis.l[k + 1]) / L[k] : null,
      completeExpectation: basis.l[k] > 0 ? T[k] / basis.l[k] : null,
    });
  }
  return stamp(basis, {
    rows,
    omega: basis.omega,
    closed: basis.closed,
    fractionalAgeAssumption: fa,
    radixNote:
      'l_x is a scale, not a headcount. Every factor downstream is a ratio and is ' +
      'invariant to the radix; reading "43,201 of 100,000 survive to 85" as data ' +
      'invites a made-up cohort to be mistaken for a measurement.',
  });
}

// --------------------------------------------------------------------------
// Commutation functions — exposition only
// --------------------------------------------------------------------------

/**
 * D, N, S, C, M, R.
 *
 * These are here so a user can check any factor by hand against a textbook.
 * They are NOT how this module computes production factors: they bake i into
 * every column, they assume an ultimate (non-select) table and a flat yield
 * curve, and the small high-age terms lose relative significance against the
 * large early ones in N and S.
 */
export function commutationFunctions(basis, i, { ageRange = null, baseAge = 0 } = {}) {
  requireUsableTable(basis, 'commutation functions');
  if (basis.select === true) {
    throw new InvalidBasisError(
      'commutation functions are invalid for a select table: the columns assume ' +
      'one q per age, not one per age-and-duration. A select basis would produce ' +
      'plausible nonsense rather than an error.'
    );
  }
  const iEff = effAnnual(i);
  requireFinite(baseAge, 'baseAge');
  const v = 1 / (1 + iEff);
  const N = basis.N;

  const D = new Array(N + 1);
  const C = new Array(N);
  for (let k = 0; k <= N; k++) D[k] = Math.pow(v, basis.ages[k] - baseAge) * basis.l[k];
  for (let k = 0; k < N; k++) {
    C[k] = Math.pow(v, basis.ages[k] + 1 - baseAge) * (basis.l[k] - basis.l[k + 1]);
  }
  const Ncol = new Array(N + 1).fill(0);
  const Scol = new Array(N + 1).fill(0);
  const Mcol = new Array(N + 1).fill(0);
  const Rcol = new Array(N + 1).fill(0);
  for (let k = N; k >= 0; k--) {
    Ncol[k] = D[k] + (k + 1 <= N ? Ncol[k + 1] : 0);
    Mcol[k] = (k < N ? C[k] : 0) + (k + 1 <= N ? Mcol[k + 1] : 0);
  }
  for (let k = N; k >= 0; k--) {
    Scol[k] = Ncol[k] + (k + 1 <= N ? Scol[k + 1] : 0);
    Rcol[k] = Mcol[k] + (k + 1 <= N ? Rcol[k + 1] : 0);
  }

  const from = ageRange ? ageRange[0] : basis.ages[0];
  const to = ageRange ? ageRange[1] : basis.ages[N];
  const rows = [];
  for (let k = 0; k <= N; k++) {
    const age = basis.ages[k];
    if (age < from || age > to) continue;
    rows.push({
      age,
      D: D[k],
      N: Ncol[k],
      S: Scol[k],
      C: k < N ? C[k] : null,
      M: Mcol[k],
      R: Rcol[k],
      annuityDue: D[k] > 0 ? Ncol[k] / D[k] : null,
      assurance: D[k] > 0 ? Mcol[k] / D[k] : null,
      netPremium: Ncol[k] > 0 ? Mcol[k] / Ncol[k] : null,
      increasingAnnuityDue: D[k] > 0 ? Scol[k] / D[k] : null,
      increasingAssurance: D[k] > 0 ? Rcol[k] / D[k] : null,
    });
  }
  return stamp(basis, {
    i: iEff,
    baseAge,
    rows,
    columns: { D, N: Ncol, S: Scol, C, M: Mcol, R: Rcol },
    warning:
      'Commutation functions assume a single flat interest rate and an ultimate ' +
      '(non-select) table, and they bake i into every column. Change i and these ' +
      'columns are wrong, not stale. Production factors here come from backward ' +
      'recursion instead.',
  });
}

// --------------------------------------------------------------------------
// Annual annuity factors
// --------------------------------------------------------------------------

/** Annuity-certain payable in advance for n years. The i = 0 branch is real, not cosmetic. */
function certainDue(n, j) {
  if (n <= 0) return 0;
  if (j === 0) return n;              // d = i/(1+i) = 0, so (1 - v^n)/d is 0/0
  const v = 1 / (1 + j);
  const d = j / (1 + j);
  return (1 - Math.pow(v, n)) / d;
}

/**
 * Annuity-certain payable m-thly in advance: (1 - v^n)/d^(m) with
 * d^(m) = m*(1 - v^(1/m)).
 *
 * Deliberately not Woolhouse. There is no mortality in an annuity-certain, so
 * there is no survival probability to approximate — using Woolhouse here would
 * import an approximation error into the one part of a guaranteed annuity that
 * has a closed form.
 *
 * It is NOT unconditionally exact, and the earlier comment here said it was.
 * Evaluated at j = (1+i)/(1+e) - 1 with e != 0, this closed form values the
 * instalment at time k + s/m as (1+e)^(k + s/m): the escalation steps every
 * instalment, not on each policy anniversary. That is a modelling choice about
 * the product, not arithmetic, and it is worth about 2% of the factor at
 * e = 5%, m = 12 over ten years. It is declared in the returned object as
 * escalationStepNote rather than buried here, because the life part carries
 * the same assumption (it is valued at j too, by whichever m-thly method) and
 * the pair of them reach a rand income through fundToIncome.
 */
function certainDueMthly(n, j, m) {
  if (n <= 0) return 0;
  if (j === 0) return n;
  const v = 1 / (1 + j);
  const dm = m * (1 - Math.pow(v, 1 / m));
  return (1 - Math.pow(v, n)) / dm;
}

/** Annuity-certain in advance, public form. Takes a tagged rate. */
export function annuityCertainDue(n, i) {
  requireInteger(n, 'n');
  if (n < 0) throw new RangeError('n: must be zero or more');
  return certainDue(n, effAnnual(i));
}

/**
 * Declared once, carried by every m-thly factor that escalates and by every
 * rand figure derived from one. Valuing m-thly instalments at j is the same
 * thing as escalating each instalment; nothing in this module prices an
 * annuity that steps once a year and pays monthly in between.
 */
const M_THLY_ESCALATION_NOTE =
  'Escalation is applied to EVERY INSTALMENT here, not once a year: valuing ' +
  'm-thly payments at j = (1+i)/(1+e) - 1 makes the payment at time k + s/m ' +
  'equal (1+e)^(k + s/m). Both the life part (valued at j) and any certain ' +
  'part carry this. A pension that steps only on its anniversary is worth ' +
  'roughly 2% less than this factor at e = 5%, m = 12 — that design is not ' +
  'priced here rather than being silently approximated by this one.';

/**
 * The escalation convention, stated where the factor is: the payment at time t
 * is (1+e)^t, with the escalation running from the valuation date. So an
 * escalating annuity IN ARREAR pays (1+e) at time 1, not 1 — its first payment
 * has already had one escalation, because it lands on the first anniversary.
 * The other reading (first payment exactly 1, escalating thereafter) is worth
 * a factor of (1+e) less. At e = 0 the two coincide, which is why this is the
 * one convention in this file that could go unnoticed.
 */
function annuityBreakdown(basis, x, iEff, jEff, escalation) {
  return { x, ...escalationFields(iEff, jEff, escalation) };
}

/**
 * The escalation block on its own, for factors that are not about one life x.
 * jointLifeAnnuity values at j with the same (1+e)^t convention as every
 * single-life factor, and a couple's income quoted without the escalation it
 * was priced on is a different income.
 */
function escalationFields(iEff, jEff, escalation) {
  return {
    i: iEff,
    escalation,
    j: jEff,
    jNote:
      'j = (1+i)/(1+e) - 1, never i - e. An escalating payment discounted by ' +
      'subtraction is out by e*i/(1+e) a year, which compounds over the life of ' +
      'an annuity.',
    escalationTimingNote: escalation === 0
      ? null
      : 'The payment at time t is (1+e)^t, so an escalating annuity in ARREAR pays ' +
        '(1+e) at time 1, not 1: escalation runs from the valuation date, not from ' +
        'the first payment. The other convention (first payment exactly 1) gives a ' +
        'factor smaller by exactly (1+e).',
  };
}

/**
 * adue_x — R1 a year for life, first payment now.
 *
 * i = 0 is a real case (a real rate can be zero) and gives adue_x = 1 + e_x
 * with no division by d anywhere on the path.
 */
export function annuityDue(basis, x, { i, escalation = 0 } = {}) {
  requireUsableTable(basis, 'a whole-life annuity factor');
  const iEff = effAnnual(i);
  const j = escalatedRate(iEff, escalation);
  const value = wholeDue(basis, x, j);
  return stamp(basis, {
    value,
    timing: DUE,
    ...annuityBreakdown(basis, x, iEff, j, escalation),
  });
}

/** a_x = adue_x - 1. One payment apart, and 6-8% of the answer at retirement ages. */
export function annuityImmediate(basis, x, { i, escalation = 0 } = {}) {
  const due = annuityDue(basis, x, { i, escalation });
  return stamp(basis, {
    value: due.value - 1,
    annuityDue: due.value,
    timing: IMMEDIATE,
    ...annuityBreakdown(basis, x, due.i, due.j, due.escalation),
  });
}

/** adue_{x:n} or a_{x:n}. Timing is explicit — there is no safe default. */
export function temporaryAnnuity(basis, x, n, { i, escalation = 0, timing } = {}) {
  requireUsableTable(basis, 'a temporary annuity factor');
  requireTiming(timing);
  requireInteger(n, 'n');
  if (n < 0) throw new RangeError('n: must be zero or more');
  const iEff = effAnnual(i);
  const j = escalatedRate(iEff, escalation);
  const due = temporaryDue(basis, x, n, j);
  // a_{x:n} = adue_{x:n} - 1 + nE_x: the due form pays at 0..n-1, the immediate
  // form at 1..n, so one payment leaves the front and one joins the back.
  const value = timing === DUE ? due : due - 1 + pureEndowmentRaw(basis, x, n, j);
  return stamp(basis, {
    value,
    annuityDue: due,
    n,
    timing,
    ...annuityBreakdown(basis, x, iEff, j, escalation),
  });
}

/** nE_x = v^n * np_x. n = 0 gives exactly 1. */
export function pureEndowment(basis, x, n, { i } = {}) {
  requireUsableTable(basis, 'a pure endowment factor');
  requireInteger(n, 'n');
  const iEff = effAnnual(i);
  return stamp(basis, {
    value: pureEndowmentRaw(basis, x, n, iEff),
    survivalProbability: tpx(basis, x, n),
    n,
    i: iEff,
  });
}

/**
 * u|adue_x — nothing for u years, then an annuity for life.
 *
 * The two routes (subtraction from the whole-life factor, and the product
 * v^u * up_x * adue_{x+u}) are both computed and returned, because they fail
 * differently: the subtraction route hides a truncation at omega, the product
 * route hides an off-by-one in the age index.
 */
export function deferredAnnuity(basis, x, deferment, { i, escalation = 0, timing, n = null } = {}) {
  requireUsableTable(basis, 'a deferred annuity factor');
  requireTiming(timing);
  requireInteger(deferment, 'deferment');
  if (deferment < 0) throw new RangeError('deferment: must be zero or more');
  const iEff = effAnnual(i);
  const j = escalatedRate(iEff, escalation);
  const uEx = pureEndowmentRaw(basis, x, deferment, j);
  const survives = tpx(basis, x, deferment);

  let dueValue;
  let viaSubtraction = null;
  if (n === null) {
    dueValue = uEx === 0 ? 0 : uEx * wholeDue(basis, x + deferment, j);
    viaSubtraction = wholeDue(basis, x, j) - temporaryDue(basis, x, deferment, j);
  } else {
    requireInteger(n, 'n');
    dueValue = uEx === 0 ? 0 : uEx * temporaryDue(basis, x + deferment, n, j);
    viaSubtraction = temporaryDue(basis, x, deferment + n, j) - temporaryDue(basis, x, deferment, j);
  }

  // Immediate: the due form's first payment sits at time u, the immediate
  // form's at u+1, and (for the temporary case) one more joins at the far end.
  const tail = n === null ? 0 : pureEndowmentRaw(basis, x, deferment + n, j);
  const value = timing === DUE ? dueValue : dueValue - uEx + tail;

  return stamp(basis, {
    value,
    annuityDue: dueValue,
    viaSubtraction,
    deferment,
    n,
    timing,
    survivalToStart: survives,
    survivalNote:
      'A long deferment is dominated by the probability of living to the age the ' +
      'income starts, which an illustrative parametric law estimates with no data ' +
      'behind it. That probability is returned here so it is not invisible.',
    ...annuityBreakdown(basis, x, iEff, j, escalation),
  });
}

/**
 * A guarantee period: g years paid whether or not the annuitant lives, then
 * for life.
 *
 *   adue^g_x = adue_{g|} + g|adue_x
 *
 * The certain part is valued at j too. A guarantee on an ESCALATING annuity is
 * an escalating annuity-certain, not a level one, and valuing the certain part
 * at i while the life part runs at j is a quiet and expensive mistake.
 *
 * RUNTIME INVARIANT (not only a test): a guarantee must never make the factor
 * smaller. A smaller factor means a larger income for the same fund, i.e. a
 * free guarantee, which is a sign error.
 */
export function guaranteedAnnuity(basis, x, guarantee, { i, escalation = 0, timing } = {}) {
  requireUsableTable(basis, 'a guaranteed-period annuity factor');
  requireTiming(timing);
  requireInteger(guarantee, 'guarantee');
  if (guarantee < 0) throw new RangeError('guarantee: must be zero or more');
  const iEff = effAnnual(i);
  const j = escalatedRate(iEff, escalation);

  const certain = certainDue(guarantee, j);
  const gEx = pureEndowmentRaw(basis, x, guarantee, j);
  const deferredLife = gEx === 0 ? 0 : gEx * wholeDue(basis, x + guarantee, j);
  const dueValue = certain + deferredLife;
  const wholeLife = wholeDue(basis, x, j);

  if (dueValue < wholeLife - 1e-12) {
    throw new InvariantViolationError(
      `a ${guarantee}-year guarantee produced a SMALLER annuity factor ` +
      `(${dueValue}) than the plain whole-life factor (${wholeLife}). A guarantee ` +
      'cannot be free — this is a sign or indexing error, not a result.',
      { guarantee, guaranteedFactor: dueValue, wholeLifeFactor: wholeLife }
    );
  }

  // Immediate: certain part shifts from 0..g-1 to 1..g, and the life part from
  // g.. to g+1.., so -1 + v^g for the certain part and -v^g*gp_x for the life part.
  const vg = Math.pow(1 / (1 + j), guarantee);
  const value = timing === DUE ? dueValue : dueValue - 1 + vg - gEx;

  return stamp(basis, {
    value,
    annuityDue: dueValue,
    guarantee,
    timing,
    certainPart: certain,
    deferredLifePart: deferredLife,
    wholeLifeFactor: wholeLife,
    costOfGuarantee: dueValue - wholeLife,
    costOfGuaranteeAsIncomeGivenUp: dueValue > 0 ? 1 - wholeLife / dueValue : 0,
    ...annuityBreakdown(basis, x, iEff, j, escalation),
  });
}

/**
 * One entry point for every annual annuity variant, for callers that carry the
 * variant as data rather than as a call site.
 */
export function lifeAnnuity(basis, x, {
  variant = 'whole_life',
  i,
  escalation = 0,
  timing,
  n = 0,
  deferment = 0,
  guarantee = 0,
} = {}) {
  requireTiming(timing);
  switch (variant) {
    case 'whole_life':
      return timing === DUE
        ? annuityDue(basis, x, { i, escalation })
        : annuityImmediate(basis, x, { i, escalation });
    case 'temporary':
      return temporaryAnnuity(basis, x, n, { i, escalation, timing });
    case 'deferred':
      return deferredAnnuity(basis, x, deferment, { i, escalation, timing });
    case 'deferred_temporary':
      return deferredAnnuity(basis, x, deferment, { i, escalation, timing, n });
    case 'guaranteed':
      return guaranteedAnnuity(basis, x, guarantee, { i, escalation, timing });
    default:
      throw new RangeError(
        `variant: must be one of whole_life, temporary, deferred, ` +
        `deferred_temporary, guaranteed; got ${variant}`
      );
  }
}

// --------------------------------------------------------------------------
// Payable m-thly: exact on a law, Woolhouse (checked) on a table
// --------------------------------------------------------------------------

/**
 * The Woolhouse adjustment, both terms.
 *
 *   adue^(m)_x = adue_x - (m-1)/(2m) - ((m^2-1)/(12m^2)) * (delta + mu_x)
 *
 * Correction (g), three parts, each of which is a real error seen in the wild:
 *
 *  1. The second term is NOT optional. For m = 12 it is 143/1728 = 0.0827546
 *     multiplied by (delta + mu_x), which at a retirement age is a few
 *     thousandths of a factor of thirteen. Small, systematic, and always in the
 *     direction that flatters the income. Dropping it overstates what the fund
 *     buys.
 *  2. (m-1)/(2m) is COMPUTED, never pasted in as its rounded m = 12 decimal.
 *     That literal is right for m = 12 and silently wrong for every other m,
 *     and this function takes m. A test greps this file for it.
 *  3. a^(m) = adue^(m) - 1/m, not -1. Subtracting a whole 1 from a monthly
 *     factor removes twelve payments instead of one: out by a factor of twelve
 *     in the correction.
 *
 * This is an APPROXIMATION, and not a uniformly good one. It truncates an
 * Euler-Maclaurin series whose next term grows like (delta + mu)^3 / 720, so it
 * is excellent at retirement ages and falls apart where mu is of order 1: on
 * the illustrative law it is 1.4% low at 115 and 16% low at 119. That is why
 * annuityPayableMthly does not use it on a parametric law at all, and checks it
 * against the within-year readings on a table. This function is the bare
 * formula, kept for exposition and for callers that bring their own factor.
 * The method used is returned so that no comparison can silently mix the two.
 */
export function woolhouseAdjustment({
  annualDueFactor,
  m = 12,
  i,
  mu = null,
  method = WOOLHOUSE_THREE_TERM,
} = {}) {
  requireFinite(annualDueFactor, 'annualDueFactor');
  requireInteger(m, 'm');
  if (m < 1) throw new RangeError('m: must be at least 1');
  if (method !== TWO_TERM && method !== WOOLHOUSE_THREE_TERM) {
    throw new RangeError(`method: must be '${TWO_TERM}' or '${WOOLHOUSE_THREE_TERM}'`);
  }
  const iEff = effAnnual(i);
  const delta = Math.log1p(iEff);

  const firstCoefficient = (m - 1) / (2 * m);            // 0 at m = 1, exactly
  const secondCoefficient = (m * m - 1) / (12 * m * m);  // 0 at m = 1, exactly

  let methodUsed = method;
  let fellBack = false;
  let fallbackReason = null;
  if (method === WOOLHOUSE_THREE_TERM && (mu === null || !Number.isFinite(mu))) {
    methodUsed = TWO_TERM;
    fellBack = true;
    fallbackReason =
      'the force of mortality at this age could not be estimated, so the third ' +
      'term was dropped. The factor is therefore slightly too high, and the ' +
      'income it implies slightly too generous.';
  }

  const secondTerm = methodUsed === WOOLHOUSE_THREE_TERM ? secondCoefficient * (delta + mu) : 0;
  // The `+ 0` normalises -0 to 0 at m = 1, where both coefficients vanish. A
  // reported adjustment of -0 is arithmetically identical and reads as a bug.
  const adjustment = (-firstCoefficient - secondTerm) + 0;
  const due = annualDueFactor + adjustment;

  return Object.freeze({
    due,
    immediate: due - 1 / m,   // NOT due - 1. See point 3 above.
    adjustment,
    firstTerm: -firstCoefficient + 0,
    secondTerm: -secondTerm + 0,
    m,
    delta,
    mu: methodUsed === WOOLHOUSE_THREE_TERM ? mu : null,
    method,
    methodUsed,
    fellBack,
    fallbackReason,
    instalmentNote:
      'This factor values an annual RATE of 1 paid in m instalments of 1/m. One ' +
      'instalment is AnnualAmount/m, and Fund = AnnualAmount * factor. Multiplying ' +
      'the factor by the monthly payment instead of by the annual rate understates ' +
      'the fund by a factor of m.',
  });
}

function woolhouseCoefficients(m) {
  return { alpha: (m - 1) / (2 * m), beta: (m * m - 1) / (12 * m * m) };
}

/**
 * The m-thly method that is not an approximation: every instalment summed at
 * its own date. It needs survival BETWEEN whole ages, which a parametric law
 * has and a table does not, so it is offered only on a law.
 */
export const EXACT_MTHLY = 'exact_mthly';

/**
 * How far apart the m-thly readings of a TABLE may sit before no factor is
 * stated at all: 0.5% of the factor, which is 0.5% of the income it prices.
 *
 * A table fixes survival at whole ages and says nothing in between, so every
 * m-thly factor built on one carries a within-year assumption. Woolhouse's
 * formula, uniform deaths within each year of age and a constant force within
 * each year are the three standard readings, and all three reproduce the table
 * exactly at every whole age. On a table carrying the illustrative law's own
 * q's, at 6%, they sit 0.03% apart at 65, 0.26% at 90, 1.4% at 100 and about
 * 9% at 110. Past the mid-90s the rand figure is reporting the method, not the
 * mortality.
 *
 * 0.5% is a judgement, stated rather than hidden. What it is measured against:
 * one year of age rating, the smallest mortality change adjustBasis can
 * express, moves the illustrative whole-life factor by 2.0% at 65 and 6.6% at
 * 95 (at 6%). A method spread a quarter of the smaller of those is not what
 * drives the answer; one that approaches it is. On that same table the
 * refusal starts at 95. A caller can pass its own methodTolerance, and the
 * measured spread is returned on every table-based m-thly factor either way.
 */
export const MTHLY_METHOD_TOLERANCE = 0.005;

/** null picks the best the basis allows; a named method is validated, never swapped. */
function resolveMthlyMethod(method, continuous, what) {
  if (method === null || method === undefined) {
    return continuous ? EXACT_MTHLY : WOOLHOUSE_THREE_TERM;
  }
  if (method !== EXACT_MTHLY && method !== WOOLHOUSE_THREE_TERM && method !== TWO_TERM) {
    throw new RangeError(
      `method: must be '${EXACT_MTHLY}', '${WOOLHOUSE_THREE_TERM}' or '${TWO_TERM}' ` +
      `(or left out to take the best this basis allows); got ${method}`
    );
  }
  if (method === EXACT_MTHLY && !continuous) {
    throw new InvalidBasisError(
      `${what}: an exact m-thly factor needs survival between whole ages, and a ` +
      'table gives it only AT whole ages. An "exact" figure on a table would be a ' +
      'within-year assumption presented as a fact. Leave the method out to get ' +
      "Woolhouse, which is checked against the within-year readings and refused " +
      'where they disagree, or use a parametric basis, whose law is continuous.'
    );
  }
  return method;
}

function requireMethodTolerance(tolerance) {
  requireFinite(tolerance, 'methodTolerance');
  if (tolerance < 0) throw new RangeError('methodTolerance: must be zero or more');
  return tolerance;
}

/**
 * Survival from age x to time t = y + s (y whole years, 0 <= s < 1).
 *
 * On a law this is the law itself, continuous in t, which is the whole reason
 * an exact m-thly sum is possible there. On a table it is l at whole ages and
 * the NAMED within-year assumption in between. The assumption is an argument
 * rather than the basis's own fractionalAgeAssumption because the materiality
 * check needs both readings of one table side by side.
 */
function survivalBetweenAges(basis, x, assumption) {
  if (basis.kind === 'parametric') return (y, s) => tpx(basis, x, y + s);
  const k0 = idxOf(basis, x);
  const l0 = basis.l[k0];
  return (y, s) => {
    const k = k0 + y;
    if (k >= basis.N) return 0;
    const atWholeAge = basis.l[k] / l0;
    if (s === 0) return atWholeAge;
    const q = basis.q[k];
    return atWholeAge * (assumption === CONSTANT_FORCE ? Math.pow(1 - q, s) : 1 - s * q);
  };
}

/**
 * The instalments themselves: 1/m at every t = y + s/m for `years` years,
 * discounted at j and weighted by survival to t. This is the quantity Woolhouse
 * approximates, evaluated rather than expanded.
 */
function mthlyInstalmentSum(survival, j, m, years) {
  const v = 1 / (1 + j);
  let total = 0;
  for (let y = 0; y < years; y++) {
    for (let s = 0; s < m; s++) {
      const p = survival(y, s / m);
      if (p !== 0) total += Math.pow(v, y + s / m) * p;
    }
  }
  return total / m;
}

/** Years of instalments a life aged `age` can still collect: to omega, or `term` years if sooner. */
function payingYears(basis, age, term) {
  const toOmega = basis.omega - age;
  return term === null ? toOmega : Math.min(term, toOmega);
}

/** Width of a set of positive factors, as a share of the largest. */
function relativeSpread(values) {
  const hi = Math.max(...values);
  const lo = Math.min(...values);
  return hi > 0 ? (hi - lo) / hi : 0;
}

function percent(share) {
  return `${(share * 100).toFixed(2)}%`;
}

/**
 * adue^(m) for the annuity variants.
 *
 * ON A PARAMETRIC BASIS THE FACTOR IS EXACT. Each instalment of 1/m at
 * t = y + s/m is summed, weighted by v^t and by the law's own tp_x, which is
 * continuous between whole ages, so nothing is approximated and nothing
 * degrades. Woolhouse's three-term formula, which this function used to apply
 * to a law as well, is an Euler-Maclaurin truncation whose first omitted term
 * grows like (delta + mu)^3 / 720. On the illustrative law that is invisible at
 * 65 and 0.15% at 110, then 1.4% at 115 and 16% at 119, where a calculator
 * showed R852,500 a month against the law's own R712,521. Always in the
 * direction of too much income.
 *
 * ON A TABLE there is no survival between whole ages to sum, so Woolhouse
 * stays, with the full endpoint correction for the temporary form:
 *   adue^(m)_{x:n} = adue_{x:n} - alpha*(1 - nE_x)
 *                     - beta*((delta+mu_x) - nE_x*(delta+mu_{x+n}))
 * (truncating that to alpha alone is the same class of error as dropping the
 * second term altogether). And it is CHECKED: the same factor is summed exactly
 * under uniform deaths and under a constant force within each year of age.
 * Where the three sit further apart than methodTolerance this refuses, with
 * the three numbers in the reason, because at that age the table does not
 * determine an m-thly factor and stating one would be stating an assumption.
 *
 * `method` left out takes the best the basis allows: exact on a law,
 * three-term Woolhouse on a table. Woolhouse asked for BY NAME on a law is
 * honoured, since that is how a teaching comparison is drawn, but the exact
 * factor and the gap come back beside it so the two cannot be mixed silently.
 */
export function annuityPayableMthly(basis, x, {
  i,
  m = 12,
  method = null,
  escalation = 0,
  variant = 'whole_life',
  n = 0,
  deferment = 0,
  guarantee = 0,
  timing,
  methodTolerance = MTHLY_METHOD_TOLERANCE,
} = {}) {
  requireUsableTable(basis, 'an m-thly annuity factor');
  requireTiming(timing);
  requireInteger(m, 'm');
  if (m < 1) throw new RangeError('m: must be at least 1');
  requireMethodTolerance(methodTolerance);
  // An age outside the basis is refused here. The instalment sum would
  // otherwise run for zero years and return a quiet 0.
  idxOf(basis, x);
  if (variant === 'temporary') requireInteger(n, 'n');
  if (variant === 'deferred') requireInteger(deferment, 'deferment');
  if (variant === 'guaranteed') requireInteger(guarantee, 'guarantee');
  const continuous = basis.kind === 'parametric';
  const methodUsed = resolveMthlyMethod(method, continuous, 'an m-thly annuity factor');
  const iEff = effAnnual(i);
  const j = escalatedRate(iEff, escalation);
  const delta = Math.log1p(j);
  const { alpha, beta } = woolhouseCoefficients(m);

  const notes = [];
  const muOf = (age) => {
    const r = muAt(basis, age);
    if (!r.available && methodUsed === WOOLHOUSE_THREE_TERM) notes.push(`age ${age}: ${r.reason}`);
    return r;
  };

  const useThird = (r) => methodUsed === WOOLHOUSE_THREE_TERM && r.available;

  // Whole life at an arbitrary age, with the fallback recorded rather than hidden.
  const wholeMthly = (age) => {
    const r = muOf(age);
    const annual = wholeDue(basis, age, j);
    return annual - alpha - (useThird(r) ? beta * (delta + r.mu) : 0);
  };

  const temporaryMthly = (age, term) => {
    const annual = temporaryDue(basis, age, term, j);
    const nEx = pureEndowmentRaw(basis, age, term, j);
    const rHere = muOf(age);
    let second = 0;
    if (methodUsed === WOOLHOUSE_THREE_TERM && rHere.available) {
      let endTerm = 0;
      if (nEx > 0 && age + term < basis.omega) {
        const rEnd = muAt(basis, age + term);
        if (rEnd.available) endTerm = nEx * (delta + rEnd.mu);
      }
      second = beta * ((delta + rHere.mu) - endTerm);
    }
    return annual - alpha * (1 - nEx) - second;
  };

  const byWoolhouse = (age, term) => (term === null ? wholeMthly(age) : temporaryMthly(age, term));

  // At m = 1 every payment falls on a whole year, where the table IS the basis
  // and no within-year survival enters: the annual recursion is then the exact
  // answer on any basis, and is used as such rather than re-summed to 1e-14.
  const bySum = (assumption) => (age, term) => {
    if (m === 1) return term === null ? wholeDue(basis, age, j) : temporaryDue(basis, age, term, j);
    const years = payingYears(basis, age, term);
    if (years <= 0) return 0;
    return mthlyInstalmentSum(survivalBetweenAges(basis, age, assumption), j, m, years);
  };
  const exactLife = bySum(null);   // a law ignores the assumption: it has its own curve

  // The instalment that leaves the FRONT when the annuity is paid in arrear,
  // net of the one that joins the BACK. It is 1/m only for whole life; the
  // annual functions above already fork on the variant here, and an m-thly
  // factor that subtracts a flat 1/m silently mis-applies the timing argument
  // it was given. Each expression below reduces to its annual counterpart at
  // m = 1, which is what the regression test pins. They are identities of the
  // payment stream, so they hold whichever method valued the life part.
  const priceVariant = (lifeFactor) => {
    switch (variant) {
      case 'whole_life':
        return {
          due: lifeFactor(x, null),
          immediateOffset: 1 / m,
          breakdown: { annualFactor: wholeDue(basis, x, j) },
        };
      case 'temporary': {
        // a^(m)_{x:n} = adue^(m)_{x:n} - (1 - nE_x)/m: one instalment off the
        // front, one on the back at time n.
        const nEx = pureEndowmentRaw(basis, x, n, j);
        return {
          due: lifeFactor(x, n),
          immediateOffset: (1 - nEx) / m,
          breakdown: { annualFactor: temporaryDue(basis, x, n, j), n },
        };
      }
      case 'deferred': {
        const uEx = pureEndowmentRaw(basis, x, deferment, j);
        // The leading payment is the one at time u, which is life-contingent and
        // discounted: uE_x/m, not 1/m.
        return {
          due: uEx === 0 ? 0 : uEx * lifeFactor(x + deferment, null),
          immediateOffset: uEx / m,
          breakdown: { deferment, pureEndowment: uEx },
        };
      }
      case 'guaranteed': {
        const certain = certainDueMthly(guarantee, j, m);
        const gEx = pureEndowmentRaw(basis, x, guarantee, j);
        const lifePart = gEx === 0 ? 0 : gEx * lifeFactor(x + guarantee, null);
        // Certain part: -(1 - v^g)/m. Life part, deferred g years: -gE_x/m.
        const vg = Math.pow(1 / (1 + j), guarantee);
        return {
          due: certain + lifePart,
          immediateOffset: (1 - vg + gEx) / m,
          breakdown: {
            guarantee,
            certainPart: certain,
            deferredLifePart: lifePart,
            certainPartMethod:
              'closed form (1 - v^g)/d^(m) at j: there is no mortality in the certain ' +
              'part, so no survival method enters it. What j DOES import is a ' +
              'modelling choice about when the escalation steps — see escalationStepNote.',
          },
        };
      }
      default:
        throw new RangeError(`variant: ${variant} is not supported for an m-thly factor`);
    }
  };

  const priced = priceVariant(methodUsed === EXACT_MTHLY ? exactLife : byWoolhouse);
  const due = priced.due;

  let methodCheck = null;
  let exactDue = null;
  let approximationError = null;
  if (continuous) {
    exactDue = methodUsed === EXACT_MTHLY ? due : priceVariant(exactLife).due;
    approximationError = exactDue > 0 ? due / exactDue - 1 : (due === 0 ? 0 : null);
  } else if (m > 1) {
    const uniformDeaths = priceVariant(bySum(UDD)).due;
    const constantForce = priceVariant(bySum(CONSTANT_FORCE)).due;
    const spread = relativeSpread([due, uniformDeaths, constantForce]);
    methodCheck = Object.freeze({
      woolhouse: due,
      uniformDeaths,
      constantForce,
      relativeSpread: spread,
      tolerance: methodTolerance,
    });
    if (spread > methodTolerance) {
      throw new AgeOutOfRangeError(
        `At age ${x} this table does not determine a factor paid ${m} times a year. ` +
        'A table fixes survival only at whole ages, and the three standard ways of ' +
        `filling in between them disagree: Woolhouse's formula gives ${due.toFixed(6)}, ` +
        `uniform deaths within each year give ${uniformDeaths.toFixed(6)}, and a ` +
        `constant force within each year gives ${constantForce.toFixed(6)} — ` +
        `${percent(spread)} apart, against the ${percent(methodTolerance)} this module ` +
        'accepts. Stating any one of them would be stating an assumption as a ' +
        'result. Yearly payments (m = 1) need no within-year assumption, and a ' +
        'parametric basis has a continuous survival curve and gets an exact factor.',
        { x, m, variant, ...methodCheck }
      );
    }
  }

  let methodNote;
  if (methodUsed === EXACT_MTHLY) {
    methodNote =
      "Exact: each instalment of 1/m is summed at its own date t, weighted by v^t " +
      "and by the law's tp_x, which is continuous between whole ages. No " +
      'Woolhouse approximation enters, so the factor does not degrade at high ages.';
  } else if (continuous) {
    methodNote =
      'Woolhouse, asked for by name on a basis that does not need it. The exact ' +
      'factor is exactDue and the gap is approximationError; the gap is negligible ' +
      'at retirement ages and grows steeply past about 105.';
  } else if (m === 1) {
    methodNote = 'Paid yearly, so no within-year assumption enters: this is the annual factor.';
  } else {
    methodNote =
      'Woolhouse on a table, which fixes survival only at whole ages. It was checked ' +
      'against exact sums under uniform deaths and under a constant force within ' +
      'each year of age; methodCheck carries all three and their spread, which is ' +
      'inside the tolerance.';
  }

  const value = timing === DUE ? due : due - priced.immediateOffset;

  return stamp(basis, {
    value,
    due,
    immediate: due - priced.immediateOffset,
    immediateOffset: priced.immediateOffset,
    immediateOffsetNote:
      'The due-to-arrear step is (one instalment off the front) minus (one onto ' +
      'the back), which is 1/m only for a whole-life annuity: it is (1 - nE_x)/m ' +
      'temporary, uE_x/m deferred, and (1 - v^g + gE_x)/m guaranteed. At m = 1 each ' +
      'reproduces the annual factor exactly.',
    m,
    timing,
    variant,
    method: methodUsed,
    methodRequested: method,
    methodNote,
    methodNotes: notes,
    methodCheck,
    exactDue,
    approximationError,
    ...priced.breakdown,
    ...annuityBreakdown(basis, x, iEff, j, escalation),
    escalationStepNote: escalation === 0 ? null : M_THLY_ESCALATION_NOTE,
    instalmentNote:
      'An annual RATE of 1 paid in m instalments of 1/m. Monthly income = ' +
      'AnnualAmount/m; Fund = AnnualAmount * this factor.',
  });
}

// --------------------------------------------------------------------------
// Joint life and last survivor
// --------------------------------------------------------------------------

/**
 * A couple's annuity: while both live, while either lives, and the reducing
 * designs in between.
 *
 * COMMON-SHOCK CONVENTION, stated once and applied consistently. The shock is
 * an added force lambda applied to EVERY life, so each single life's own
 * survival already includes it:
 *
 *   tp_x(used) = tp_x * exp(-lambda*t)     tp_y(used) = tp_y * exp(-lambda*t)
 *   tp_xy      = tp_x * tp_y * exp(-lambda*t)
 *
 * which makes tp_xy exceed the product of the two marginals actually in use —
 * positive dependence, joint-life DEARER, last-survivor CHEAPER. Note what
 * that comparison is against: the SHOCKED marginals. Turning the shock on also
 * shortens both single lives, so every factor on the returned object falls in
 * absolute terms, joint-life included. The dependence is visible only as
 * jointLife against jointLifeUnderIndependentMarginals, which is why that
 * second figure is computed and returned rather than described. The other
 * convention (leave the marginals alone and add the shock to the joint state
 * only) is not implemented, because it needs the shock-free marginal to stay a
 * probability and at young ages, where mu is smaller than lambda, it does not.
 *
 * INDEPENDENCE IS NOT INNOCENT. Real couples' mortality is positively
 * correlated. Setting lambda = 0 therefore UNDERSTATES the joint-life annuity
 * and OVERSTATES the last-survivor annuity. Saying "assumes independence"
 * without the direction of the bias is decoration, not honesty.
 */
export function jointLifeAnnuity(basisX, x, basisY, y, {
  i,
  escalation = 0,
  dependence = 'independent',
  lambda = 0,
  survivorFraction = 0.5,
  timing,
  m = null,
  method = null,
  methodTolerance = MTHLY_METHOD_TOLERANCE,
  survivalCheckAges = [85, 90, 95],
} = {}) {
  requireUsableTable(basisX, "the first life's annuity");
  requireUsableTable(basisY, "the second life's annuity");
  requireTiming(timing);
  requireInteger(x, 'x');
  requireInteger(y, 'y');
  requireFinite(survivorFraction, 'survivorFraction');
  if (survivorFraction < 0 || survivorFraction > 1) {
    throw new RangeError('survivorFraction: must be between 0 and 1');
  }
  if (dependence !== 'independent' && dependence !== 'common_shock') {
    throw new RangeError("dependence: must be 'independent' or 'common_shock'");
  }
  const shock = dependence === 'common_shock' ? lambda : 0;
  requireFinite(shock, 'lambda');
  if (shock < 0) throw new RangeError('lambda: must be zero or more');

  const iEff = effAnnual(i);
  const j = escalatedRate(iEff, escalation);
  const v = 1 / (1 + j);
  const shockFactor = Math.exp(-shock);

  // Each single life carries the shock too, so the marginals used in the
  // last-survivor identity are shocked marginals, not the raw bases.
  const shockedBasis = (basis) => (shock === 0 ? basis : shockBasis(basis, shock));
  const bx = shockedBasis(basisX);
  const by = shockedBasis(basisY);

  const kx = idxOf(basisX, x);
  const ky = idxOf(basisY, y);
  const span = Math.min(basisX.N - kx, basisY.N - ky);

  // Backward recursion along the diagonal (x+k, y+k). The joint state ends as
  // soon as EITHER table ends, which is why the span is a min and why the
  // single-life factors below are taken over each basis's OWN range.
  let jointDue = 0;
  for (let k = span - 1; k >= 0; k--) {
    const pJoint = (1 - basisX.q[kx + k]) * (1 - basisY.q[ky + k]) * shockFactor;
    jointDue = 1 + v * pJoint * jointDue;
  }

  // The same joint annuity computed as if the two SHOCKED lives were
  // independent of each other: the product of the marginals actually in use,
  // which carries the shock twice instead of once. This is the only
  // comparison in which "positive dependence makes joint life dearer" is
  // observable, and without it the dependence note is asserting a direction
  // this module cannot show. At lambda = 0 the two are identical.
  let jointDueIndependentMarginals = 0;
  for (let k = span - 1; k >= 0; k--) {
    const pIndependent =
      ((1 - basisX.q[kx + k]) * shockFactor) * ((1 - basisY.q[ky + k]) * shockFactor);
    jointDueIndependentMarginals = 1 + v * pIndependent * jointDueIndependentMarginals;
  }

  const singleXDue = wholeDue(bx, x, j);
  const singleYDue = wholeDue(by, y, j);
  const lastSurvivorDue = singleXDue + singleYDue - jointDue;

  if (lastSurvivorDue > singleXDue + singleYDue + 1e-9) {
    throw new InvariantViolationError(
      'the last-survivor factor exceeds the sum of the two single-life factors, ' +
      'which is impossible. That is the signature of a common-shock convention ' +
      'applied to the joint state and the marginals inconsistently.',
      { lastSurvivorDue, singleXDue, singleYDue, lambda: shock }
    );
  }
  if (jointDue > Math.min(singleXDue, singleYDue) + 1e-9) {
    throw new InvariantViolationError(
      'the joint-life factor exceeds a single-life factor, which is impossible: ' +
      'both living cannot be more likely than one living.',
      { jointDue, singleXDue, singleYDue, lambda: shock }
    );
  }

  const reversionaryDue = singleYDue - jointDue;      // to y, after x has died
  const reversionaryToXDue = singleXDue - jointDue;   // to x, after y has died
  const jointAndSurvivorDue =
    survivorFraction * lastSurvivorDue + (1 - survivorFraction) * jointDue;

  const toTiming = (dueValue, firstPaymentPv) =>
    (timing === DUE ? dueValue : dueValue - firstPaymentPv);

  // For an annuity in arrear the first payment simply leaves the front of the
  // stream; for the joint and last-survivor streams that payment is 1 at time 0.
  const out = {
    jointLife: toTiming(jointDue, 1),
    jointLifeUnderIndependentMarginals: toTiming(jointDueIndependentMarginals, 1),
    lastSurvivor: toTiming(lastSurvivorDue, 1),
    reversionary: toTiming(reversionaryDue, 0),
    reversionaryToX: toTiming(reversionaryToXDue, 0),
    jointAndSurvivor: toTiming(jointAndSurvivorDue, 1),
    singleLifeX: toTiming(singleXDue, 1),
    singleLifeY: toTiming(singleYDue, 1),
  };

  let mthly = null;
  if (m !== null) {
    requireInteger(m, 'm');
    if (m < 1) throw new RangeError('m: must be at least 1');
    requireMethodTolerance(methodTolerance);
    // The same policy as annuityPayableMthly, for the same reason: a joint
    // status on two laws has a continuous survival curve, tp_x * tp_y *
    // exp(-lambda*t), so its instalments can be summed exactly. One table in
    // the pair and there is no curve between whole ages to sum.
    const continuous = basisX.kind === 'parametric' && basisY.kind === 'parametric';
    const methodUsed = resolveMthlyMethod(method, continuous, "a couple's m-thly annuity factor");
    const methodNotes = [];
    const yearsX = basisX.omega - x;
    const yearsY = basisY.omega - y;
    // The shock is a force added to every life, so it is continuous in t too.
    const shockTo = (a, s) => (shock === 0 ? 1 : Math.exp(-shock * (a + s)));

    const summed = (assumption) => {
      // At m = 1 the annual factors are exact on any basis (see annuityPayableMthly).
      if (m === 1) return { joint: jointDue, x: singleXDue, y: singleYDue };
      const sx = survivalBetweenAges(basisX, x, assumption);
      const sy = survivalBetweenAges(basisY, y, assumption);
      return {
        joint: mthlyInstalmentSum((a, s) => sx(a, s) * sy(a, s) * shockTo(a, s), j, m, Math.min(yearsX, yearsY)),
        x: mthlyInstalmentSum((a, s) => sx(a, s) * shockTo(a, s), j, m, yearsX),
        y: mthlyInstalmentSum((a, s) => sy(a, s) * shockTo(a, s), j, m, yearsY),
      };
    };

    const woolhouse = () => {
      const { alpha, beta } = woolhouseCoefficients(m);
      const delta = Math.log1p(j);
      const three = methodUsed === WOOLHOUSE_THREE_TERM;
      // mu for each SINGLE life comes from its shocked basis, which already
      // carries lambda. The JOINT status is mu_x + mu_y + lambda on the RAW
      // marginals: built from the shocked ones it would count lambda three
      // times, because each shocked marginal already holds one.
      const rx = muAt(bx, x);
      const ry = muAt(by, y);
      const rawX = muAt(basisX, x);
      const rawY = muAt(basisY, y);
      if (three && !rx.available) methodNotes.push(`first life, age ${x}: ${rx.reason}`);
      if (three && !ry.available) methodNotes.push(`second life, age ${y}: ${ry.reason}`);
      const third = (available, mu) => (three && available ? beta * (delta + mu) : 0);
      const jointAvailable = rawX.available && rawY.available;
      return {
        joint: jointDue - alpha - third(jointAvailable, jointAvailable ? rawX.mu + rawY.mu + shock : null),
        x: singleXDue - alpha - third(rx.available, rx.mu),
        y: singleYDue - alpha - third(ry.available, ry.mu),
      };
    };

    const used = methodUsed === EXACT_MTHLY ? summed(null) : woolhouse();
    let methodCheck = null;
    let exactDue = null;
    if (continuous) {
      exactDue = methodUsed === EXACT_MTHLY ? used : summed(null);
    } else if (m > 1) {
      const uniformDeaths = summed(UDD);
      const constantForce = summed(CONSTANT_FORCE);
      const spreads = {};
      for (const status of ['joint', 'x', 'y']) {
        spreads[status] = relativeSpread([used[status], uniformDeaths[status], constantForce[status]]);
      }
      const worst = Math.max(spreads.joint, spreads.x, spreads.y);
      methodCheck = Object.freeze({
        woolhouse: used,
        uniformDeaths,
        constantForce,
        relativeSpread: spreads,
        worstSpread: worst,
        tolerance: methodTolerance,
      });
      if (worst > methodTolerance) {
        throw new AgeOutOfRangeError(
          `At ages ${x} and ${y} these tables do not determine a factor paid ${m} times ` +
          'a year. A table fixes survival only at whole ages, and Woolhouse, uniform ' +
          'deaths within each year and a constant force within each year give joint, ' +
          `first-life and second-life factors up to ${percent(worst)} apart, against the ` +
          `${percent(methodTolerance)} this module accepts. Stating one of them would be ` +
          'stating an assumption as a result. Yearly payments (m = 1) need no ' +
          'within-year assumption; two parametric bases get an exact factor.',
          { x, y, m, ...methodCheck }
        );
      }
    }

    const lastM = used.x + used.y - used.joint;
    const jointAndSurvivorM = survivorFraction * lastM + (1 - survivorFraction) * used.joint;
    const inArrear = (f) => (timing === DUE ? f : f - 1 / m);
    mthly = {
      m,
      jointLife: inArrear(used.joint),
      lastSurvivor: inArrear(lastM),
      jointAndSurvivor: inArrear(jointAndSurvivorM),
      method: methodUsed,
      methodRequested: method,
      methodNotes,
      methodCheck,
      exactDue,
      escalationStepNote: escalation === 0 ? null : M_THLY_ESCALATION_NOTE,
    };
  }

  // P(at least one alive at a calendar age) = P(x alive) + P(y alive) - P(both).
  // The two lives reach that age after DIFFERENT elapsed times when their ages
  // differ, so the joint term is the product of the two shocked marginals with
  // the shock counted once, not twice.
  const atLeastOneAlive = {};
  for (const age of survivalCheckAges) {
    const tx = age - x;
    const ty = age - y;
    if (tx < 0 || ty < 0) { atLeastOneAlive[age] = 1; continue; }
    const px = tpx(basisX, x, tx) * Math.exp(-shock * tx);
    const py = tpx(basisY, y, ty) * Math.exp(-shock * ty);
    const overlap = Math.min(tx, ty);
    const pxy = (px * py) * Math.exp(shock * overlap);
    atLeastOneAlive[age] = px + py - Math.min(pxy, Math.min(px, py));
  }

  return Object.freeze({
    ...out,
    timing,
    mthly,
    // Every factor above is valued at j, with the payment at time t equal to
    // (1+e)^t. Without these a couple's escalating income could be quoted with
    // no trace of the escalation it was priced on.
    ...escalationFields(iEff, j, escalation),
    survivorFraction,
    dependence,
    lambda: shock,
    atLeastOneAlive,
    costVsSingleLifeX: {
      lastSurvivor: out.singleLifeX === 0 ? null : out.lastSurvivor / out.singleLifeX - 1,
      jointAndSurvivor: out.singleLifeX === 0 ? null : out.jointAndSurvivor / out.singleLifeX - 1,
      jointLife: out.singleLifeX === 0 ? null : out.jointLife / out.singleLifeX - 1,
    },
    dependenceNote:
      shock === 0
        ? 'Independence is an assumption, not a finding. Real couples die in a ' +
          'correlated way, and AGAINST THE SAME MARGINAL MORTALITY that makes the ' +
          'joint-life annuity DEARER and the last-survivor annuity CHEAPER than ' +
          'these figures. Switching dependence to common_shock does not show that ' +
          'as a higher joint-life factor: this module adds the shock to every life ' +
          'as well, so all three factors fall together. The dependence shows up as ' +
          'jointLife exceeding jointLifeUnderIndependentMarginals, which is the ' +
          'same comparison with the marginals held fixed.'
        : `A common shock of ${shock} a year is applied as an added force to both ` +
          'lives and to the joint state, so each single-life factor here already ' +
          'includes it — every factor on this object, joint-life included, is ' +
          'LOWER than the independent ones because every life is now shorter. The ' +
          'dependence itself is the gap between jointLife and ' +
          'jointLifeUnderIndependentMarginals, which is where this convention ' +
          'makes joint life dearer and the survivor benefit narrower.',
    basisX: describeBasis(basisX),
    basisY: describeBasis(basisY),
    basisNote:
      'The two lives take separate bases. Using one table for both sexes is a ' +
      'modelling choice someone made, not a default truth.',
  });
}

/** A basis with an extra constant force added to every year of age. */
function shockBasis(basis, lambda) {
  const shockFactor = Math.exp(-lambda);
  const rows = basis.q.map((q, k) => [basis.ages[k], 1 - (1 - q) * shockFactor]);
  return buildLifeTable({
    mode: 'from_q',
    rows,
    radix: basis.radix,
    closeAtOmega: true,
    fractionalAgeAssumption: basis.fractionalAgeAssumption,
    label: `${basis.label} + common shock ${lambda}/yr`,
    isIllustrative: basis.isIllustrative,
    provenance: {
      ...basis.provenance,
      adjustments: [...(basis.provenance.adjustments || []), `common shock ${lambda}/yr`],
    },
  });
}

// --------------------------------------------------------------------------
// Life assurances
// --------------------------------------------------------------------------

/**
 * A_x — R1 at the end of the year of death, for life.
 *
 * The identity A_x = 1 - d*adue_x is returned alongside on every call. It is a
 * free correctness proof: any mismatch means the annuity sum and the assurance
 * sum are running over different age ranges or different terminal conventions,
 * which is the single commonest indexing bug in this whole area.
 */
export function wholeLifeAssurance(basis, x, { i, sumAssured = 1, benefitTiming = 'end_of_year' } = {}) {
  requireUsableTable(basis, 'a whole-life assurance factor');
  const iEff = effAnnual(i);
  const A = wholeAssuranceRaw(basis, x, iEff);
  const adue = wholeDue(basis, x, iEff);
  const timed = withBenefitTiming(A, iEff, benefitTiming);
  return stamp(basis, {
    ...timed,
    endOfYearFactor: A,
    annuityDue: adue,
    sumAssured,
    presentValue: timed.value * sumAssured,
    identity: identityReport(A, adue, iEff),
    i: iEff,
    x,
  });
}

function withBenefitTiming(A, iEff, benefitTiming) {
  if (benefitTiming === 'end_of_year') {
    return { value: A, benefitTiming, benefitTimingNote: 'benefit paid at the end of the year of death' };
  }
  if (benefitTiming === 'continuous_UDD') {
    const delta = Math.log1p(iEff);
    // Abar ~= (i/delta)*A. An APPROXIMATION resting on deaths being uniform
    // over each year of age, not an identity.
    const factor = iEff === 0 ? 1 : iEff / delta;
    return {
      value: factor * A,
      benefitTiming,
      benefitTimingNote:
        'benefit paid at the moment of death, approximated as (i/delta)*A under a ' +
        'uniform distribution of deaths. This is an approximation, not an identity.',
    };
  }
  throw new RangeError("benefitTiming: must be 'end_of_year' or 'continuous_UDD'");
}

function identityReport(A, adue, iEff) {
  const d = iEff / (1 + iEff);
  if (d === 0) {
    return Object.freeze({
      applicable: false,
      reason:
        'at i = 0, d = 0 and A = 1 - d*adue collapses to A = 1. That is correct ' +
        '(death is certain and nothing is discounted) but it can no longer be ' +
        'used to derive the annuity factor, so the check is skipped rather than ' +
        'reported as a spurious pass.',
      residual: null,
      passes: null,
    });
  }
  const implied = 1 - d * adue;
  const residual = A - implied;
  return Object.freeze({
    applicable: true,
    d,
    impliedAssurance: implied,
    residual,
    passes: Math.abs(residual) < 1e-12,
    statement: 'A_x = 1 - d * adue_x',
  });
}

/** A^1_{x:n} — TERM assurance, death benefit only. Never named A. */
export function termAssurance(basis, x, n, { i, sumAssured = 1, benefitTiming = 'end_of_year' } = {}) {
  requireUsableTable(basis, 'a term assurance factor');
  requireInteger(n, 'n');
  if (n < 0) throw new RangeError('n: must be zero or more');
  const iEff = effAnnual(i);
  const A1 = termAssuranceRaw(basis, x, n, iEff);
  const timed = withBenefitTiming(A1, iEff, benefitTiming);
  return stamp(basis, {
    ...timed,
    endOfYearFactor: A1,
    n,
    sumAssured,
    presentValue: timed.value * sumAssured,
    i: iEff,
    x,
    naming:
      'This is A^1_{x:n}, the death benefit alone. The superscript 1 is easy to ' +
      'lose in a variable name, so it is called termAssurance here and the ' +
      'endowment is called endowmentAssurance.',
  });
}

/** A_{x:n} = A^1_{x:n} + nE_x — pays on death within n years OR on survival to n. */
export function endowmentAssurance(basis, x, n, { i, sumAssured = 1, benefitTiming = 'end_of_year' } = {}) {
  requireUsableTable(basis, 'an endowment assurance factor');
  requireInteger(n, 'n');
  if (n < 0) throw new RangeError('n: must be zero or more');
  const iEff = effAnnual(i);
  const death = termAssuranceRaw(basis, x, n, iEff);
  const survival = pureEndowmentRaw(basis, x, n, iEff);
  const A = death + survival;
  const adue = temporaryDue(basis, x, n, iEff);
  const timed = withBenefitTiming(death, iEff, benefitTiming);
  // Only the DEATH part moves when the benefit is paid continuously; the
  // survival benefit is already paid at a fixed moment.
  const value = benefitTiming === 'end_of_year' ? A : timed.value + survival;
  return stamp(basis, {
    value,
    endOfYearFactor: A,
    termPart: death,
    pureEndowmentPart: survival,
    annuityDue: adue,
    n,
    sumAssured,
    presentValue: value * sumAssured,
    identity: identityReport(A, adue, iEff),
    benefitTiming,
    i: iEff,
    x,
  });
}

/**
 * The identity check as a first-class output: A = 1 - d*adue at every age, plus
 * the endowment form at the given terms. It costs one pass over the table and
 * it catches an entire class of indexing bugs that produce plausible numbers.
 */
export function assuranceAnnuityIdentity(basis, { i, terms = [5, 10, 20], tolerance = 1e-10 } = {}) {
  requireUsableTable(basis, 'the assurance-annuity identity check');
  const iEff = effAnnual(i);
  const d = iEff / (1 + iEff);
  const f = factorsFor(basis, iEff);

  if (d === 0) {
    return stamp(basis, {
      applicable: false,
      passes: null,
      reason:
        'i = 0 makes d = 0, so A = 1 - d*adue degenerates to A = 1 and the identity ' +
        'cannot detect anything. Skipped rather than reported as a pass.',
      worstAge: null,
      worstResidual: null,
    });
  }

  let worstAge = null;
  let worstResidual = 0;
  for (let k = 0; k < basis.N; k++) {
    const residual = Math.abs(f.assurance[k] - (1 - d * f.annuityDue[k]));
    if (residual > worstResidual) {
      worstResidual = residual;
      worstAge = basis.ages[k];
    }
  }

  const endowmentChecks = [];
  for (const n of terms) {
    let worst = 0;
    let at = null;
    for (let k = 0; k < basis.N; k++) {
      const age = basis.ages[k];
      const A = termAssuranceRaw(basis, age, n, iEff) + pureEndowmentRaw(basis, age, n, iEff);
      const adue = temporaryDue(basis, age, n, iEff);
      const residual = Math.abs(A - (1 - d * adue));
      if (residual > worst) { worst = residual; at = age; }
    }
    endowmentChecks.push({ n, worstAge: at, worstResidual: worst, passes: worst < tolerance });
  }

  return stamp(basis, {
    applicable: true,
    d,
    worstAge,
    worstResidual,
    passes: worstResidual < tolerance,
    endowmentChecks,
    tolerance,
    statement: 'A_x = 1 - d*adue_x at every age, and A_{x:n} = 1 - d*adue_{x:n}',
  });
}

// --------------------------------------------------------------------------
// Increasing and varying annuities
// --------------------------------------------------------------------------

/** (Iadue)_x — payments 1, 2, 3, ... by the recursion (Iadue)_x = adue_x + v*p_x*(Iadue)_{x+1}. */
export function increasingAnnuityDue(basis, x, { i } = {}) {
  requireUsableTable(basis, 'an increasing annuity factor');
  const iEff = effAnnual(i);
  const f = factorsFor(basis, iEff);
  return stamp(basis, {
    value: f.increasingDue[idxOf(basis, x)],
    x,
    i: iEff,
  });
}

/**
 * A varying income stream: rising by a fixed rand amount, rising by a
 * percentage, or an explicit vector.
 *
 * A custom vector shorter than the survival range is ZERO-padded, not
 * last-value-padded. Padding with the last value quietly extends an income
 * past the point the caller specified; padding with zero is visible in the
 * schedule.
 */
export function varyingAnnuity(basis, x, {
  pattern = 'arithmetic_increasing',
  firstPayment = 1,
  annualIncrement = 0,
  growthRate = 0,
  paymentVector = null,
  n = null,
  i,
} = {}) {
  requireUsableTable(basis, 'a varying annuity');
  const iEff = effAnnual(i);
  const k = idxOf(basis, x);
  const maxTerm = basis.N - k;
  const term = n === null ? maxTerm : Math.min(requireInteger(n, 'n'), maxTerm);
  const v = 1 / (1 + iEff);

  let payments;
  if (pattern === 'arithmetic_increasing') {
    requireFinite(firstPayment, 'firstPayment');
    requireFinite(annualIncrement, 'annualIncrement');
    payments = Array.from({ length: term }, (_, t) => firstPayment + t * annualIncrement);
  } else if (pattern === 'geometric') {
    requireFinite(growthRate, 'growthRate');
    // INDEX CONVENTION, stated so it cannot be misread: payment at offset t
    // (t = 0 is the first payment, made now) is firstPayment * (1+g)^t. The
    // first payment is NOT grown. Under the other convention every figure here
    // would carry an extra (1+g).
    payments = Array.from({ length: term }, (_, t) => firstPayment * Math.pow(1 + growthRate, t));
  } else if (pattern === 'custom_vector') {
    if (!Array.isArray(paymentVector)) throw new RangeError('paymentVector: expected an array');
    if (paymentVector.length > 60) throw new RangeError('paymentVector: at most 60 entries');
    payments = Array.from({ length: term }, (_, t) => (t < paymentVector.length ? paymentVector[t] : 0));
  } else {
    throw new RangeError(
      "pattern: must be 'arithmetic_increasing', 'geometric' or 'custom_vector'"
    );
  }

  const negatives = payments.map((p, t) => (p < 0 ? t : -1)).filter((t) => t >= 0);
  if (negatives.length > 0) {
    throw new RangeError(
      `the payment schedule turns negative at year offset ${negatives[0]}. ` +
      'A negative income is not an annuity; check firstPayment against annualIncrement.'
    );
  }

  const schedule = [];
  let pv = 0;
  for (let t = 0; t < term; t++) {
    const survival = tpx(basis, x, t);
    const discount = Math.pow(v, t);
    const contribution = payments[t] * survival * discount;
    pv += contribution;
    schedule.push({
      yearOffset: t,
      age: x + t,
      payment: payments[t],
      survivalProbability: survival,
      discountFactor: discount,
      presentValue: contribution,
    });
  }

  const adue = temporaryDue(basis, x, term, iEff);
  // Decomposition cross-check for the arithmetic pattern; a mis-indexed S
  // column or a mis-indexed recursion shows up here and nowhere else.
  const decomposition = pattern === 'arithmetic_increasing'
    ? (firstPayment - annualIncrement) * adue
      + annualIncrement * increasingAnnuityDueRaw(basis, x, iEff, term)
    : null;

  const tailShare = schedule.length > 20
    ? schedule.slice(20).reduce((s, r) => s + r.presentValue, 0) / (pv || 1)
    : 0;

  return stamp(basis, {
    value: pv,
    presentValue: pv,
    equivalentLevelIncome: adue > 0 ? pv / adue : null,
    annuityDue: adue,
    schedule,
    decomposition,
    pattern,
    n: term,
    i: iEff,
    tailShareBeyond20Years: tailShare,
    tailNote:
      'A rising income over a whole life puts weight on ages the basis is least ' +
      'able to support. The share of the value sitting beyond 20 years is shown ' +
      'so that weight is visible rather than implied.',
  });
}

function increasingAnnuityDueRaw(basis, x, iEff, term) {
  const k = idxOf(basis, x);
  const span = Math.min(term, basis.N - k);
  const v = 1 / (1 + iEff);
  let f = 0;
  let adue = 0;
  for (let jx = span - 1; jx >= 0; jx--) {
    const p = 1 - basis.q[k + jx];
    adue = 1 + v * p * adue;
    f = adue + v * p * f;
  }
  return f;
}

// --------------------------------------------------------------------------
// Mortality basis adjustment
// --------------------------------------------------------------------------

/**
 * Rate, scale and project a basis.
 *
 * ORDER OF OPERATIONS IS FIXED AND VISIBLE, because rating and multiplying are
 * different shifts and applying them in the other order gives a different
 * table:
 *   1. age rating   q' = q_{x+r}
 *   2. multiplier   q'' = min(1, k*q')
 *   3. improvement  q''' = q''*(1-f)^t   (geometric)  or  q''*exp(-f*t)
 *
 * Improvement makes annuities DEARER, never cheaper. We ship f = 0 because
 * there is no sourced South African improvement scale, which means the default
 * is KNOWN to be wrong in a KNOWN direction: it understates the cost of a
 * lifetime income. The provenance string is the only defence against applying
 * improvement twice to a table that already carries a projection — nothing in
 * the numbers can detect that.
 */
export function adjustBasis(basis, {
  multiplier = 1,
  ageRating = 0,
  improvementRate = 0,
  projectionYears = 0,
  improvementModel = 'geometric',
} = {}) {
  requireUsableTable(basis, 'a mortality adjustment');
  requireFinite(multiplier, 'multiplier');
  if (multiplier <= 0) throw new RangeError('multiplier: must be positive');
  requireInteger(ageRating, 'ageRating');
  requireFinite(improvementRate, 'improvementRate');
  requireInteger(projectionYears, 'projectionYears');
  if (projectionYears < 0) throw new RangeError('projectionYears: must be zero or more');
  if (improvementModel !== 'geometric' && improvementModel !== 'exponential') {
    throw new RangeError("improvementModel: must be 'geometric' or 'exponential'");
  }

  const improvementFactor = projectionYears === 0 || improvementRate === 0
    ? 1
    : (improvementModel === 'geometric'
      ? Math.pow(1 - improvementRate, projectionYears)
      : Math.exp(-improvementRate * projectionYears));

  const isNoOp = multiplier === 1 && ageRating === 0 && improvementFactor === 1;

  const N = basis.N;
  const adjustedQ = new Array(N);
  let clamped = 0;
  let ratingClamped = 0;
  for (let k = 0; k < N; k++) {
    let source = k + ageRating;
    if (source < 0) { source = 0; ratingClamped++; }
    if (source > N - 1) { source = N - 1; ratingClamped++; }
    let q = basis.q[source] * multiplier;
    if (q > 1) { q = 1; clamped++; }
    q *= improvementFactor;
    adjustedQ[k] = q;
  }
  // Keep the table closed: the adjustment must not open a tail that every
  // downstream sum would then truncate against.
  adjustedQ[N - 1] = 1;

  const provenanceLine =
    `SOURCE ${basis.provenance.sourceName || basis.label} x${multiplier}, ` +
    `rated ${ageRating}y, improved ${improvementRate} for ${projectionYears}y ` +
    `(${improvementModel})`;

  if (isNoOp) {
    // t = 0 (or a unit multiplier with no rating) must leave the table
    // bit-identical, so nothing is recomputed — the arrays are copied.
    return freezeBasis({
      ...basis,
      ages: [...basis.ages],
      l: [...basis.l],
      q: [...basis.q],
      params: { ...basis.params },
      provenance: {
        ...basis.provenance,
        adjustments: [...basis.provenance.adjustments, `${provenanceLine} [no-op]`],
      },
    });
  }

  const rebuilt = buildLifeTable({
    mode: 'from_q',
    rows: adjustedQ.map((q, k) => [basis.ages[k], q]),
    radix: basis.radix,
    closeAtOmega: true,
    fractionalAgeAssumption: basis.fractionalAgeAssumption,
    label: `${basis.label} [${provenanceLine}]`,
    isIllustrative: basis.isIllustrative,
    provenance: {
      ...basis.provenance,
      adjustments: [...basis.provenance.adjustments, provenanceLine],
    },
  });

  return freezeBasis({
    ...rebuilt,
    adjustmentReport: Object.freeze({
      multiplier,
      ageRating,
      improvementRate,
      projectionYears,
      improvementModel,
      improvementFactor,
      agesClampedToCertainDeath: clamped,
      agesClampedAtTableEnds: ratingClamped,
      provenanceLine,
      note:
        'Geometric and exponential improvement differ: (1-f)^t < exp(-f*t) for ' +
        'f > 0, so geometric improves slightly faster. Age rating past the ends of ' +
        'the table repeats the end value rather than extrapolating the trend.',
    }),
  });
}

// --------------------------------------------------------------------------
// Basis consistency checker
// --------------------------------------------------------------------------

/**
 * Run every identity the basis must satisfy, at every age. This should run the
 * moment a table is pasted, BEFORE any money is shown.
 *
 * Identity (7) — sum over k of kp_x * q_{x+k} = 1 — is the one that catches an
 * unclosed table, which is otherwise invisible: no error, no NaN, just every
 * factor quietly too small.
 */
export function validateBasis(basis, { i = null, tolerance = 1e-10 } = {}) {
  requireBasis(basis, 'a basis check');
  if (!Array.isArray(basis.l)) throw new InvalidBasisError('this basis carries no life table');
  requireFinite(tolerance, 'tolerance');

  const checks = [];
  const record = (name, worstAge, worstResidual, passes, note = null, extra = {}) =>
    checks.push({ name, worstAge, worstResidual, passes, note, ...extra });

  // (8) structural
  let structureProblem = null;
  for (let k = 0; k < basis.N; k++) {
    if (basis.q[k] < 0 || basis.q[k] > 1) {
      structureProblem = `q at age ${basis.ages[k]} is ${basis.q[k]}, outside [0,1]`;
      break;
    }
    if (basis.l[k + 1] > basis.l[k]) {
      structureProblem = `l rises at age ${basis.ages[k + 1]}`;
      break;
    }
  }
  record('l non-increasing, q in [0,1]', null, structureProblem ? 1 : 0, !structureProblem, structureProblem);
  record(
    'terminal closure (l reaches 0)',
    basis.closed ? null : basis.ages[basis.N],
    basis.closed ? 0 : 1,
    basis.closed,
    basis.closed ? null : 'the last age still has survivors: every sum truncates silently'
  );

  // (7) all deaths accounted for
  {
    let worst = 0;
    let at = null;
    let atStart = 0;
    for (let k = 0; k < basis.N; k++) {
      let s = 0;
      for (let t = 0; t < basis.N - k; t++) {
        s += (basis.l[k + t] / basis.l[k]) * basis.q[k + t];
      }
      const residual = Math.abs(s - 1);
      if (k === 0) atStart = residual;
      // The shortfall GROWS with age on an unclosed table, because the same
      // absolute surviving mass is a larger share of a smaller l_x. Both the
      // worst age and the first age are reported: the worst is the honest
      // headline, the first is what a reader checks by hand.
      if (residual > worst) { worst = residual; at = basis.ages[k]; }
    }
    record(
      'sum of kp_x * q_{x+k} = 1 (all deaths accounted for)',
      at,
      worst,
      worst < tolerance,
      worst >= tolerance
        ? `at age ${at} the cohort is short by ${worst} — that mass is left above ` +
          'the last age, i.e. the table does not terminate'
        : null,
      { residualAtStartAge: atStart }
    );
  }

  // (5) curtate recursion
  {
    const eVec = new Array(basis.N + 1).fill(0);
    for (let k = basis.N - 1; k >= 0; k--) eVec[k] = (1 - basis.q[k]) * (1 + eVec[k + 1]);
    let worst = 0;
    let at = null;
    for (let k = 0; k < basis.N; k++) {
      let s = 0;
      for (let t = 1; t <= basis.N - k; t++) s += basis.l[k + t] / basis.l[k];
      const residual = Math.abs(s - eVec[k]);
      if (residual > worst) { worst = residual; at = basis.ages[k]; }
    }
    record('e_x = p_x*(1 + e_{x+1}) matches the direct sum', at, worst, worst < tolerance);
  }

  let interestChecks = null;
  if (i !== null) {
    const iEff = effAnnual(i);
    const d = iEff / (1 + iEff);
    const f = basis.closed ? factorsFor(basis, iEff) : null;
    if (!basis.closed) {
      interestChecks = {
        skipped: true,
        reason: 'the table does not terminate, so no annuity or assurance factor is defined',
      };
    } else if (d === 0) {
      interestChecks = {
        skipped: true,
        reason:
          'i = 0 makes d = 0, so A = 1 - d*adue is trivially A = 1 and proves nothing. ' +
          'Skipped rather than reported as a spurious pass.',
      };
    } else {
      let worstA = 0;
      let atA = null;
      let worstRec = 0;
      let atRec = null;
      let worstSplit = 0;
      let atSplit = null;
      for (let k = 0; k < basis.N; k++) {
        const age = basis.ages[k];
        const rA = Math.abs(f.assurance[k] - (1 - d * f.annuityDue[k]));
        if (rA > worstA) { worstA = rA; atA = age; }
        const p = 1 - basis.q[k];
        const v = f.v;
        const rRec = Math.abs(f.annuityDue[k] - (1 + v * p * f.annuityDue[k + 1]));
        if (rRec > worstRec) { worstRec = rRec; atRec = age; }
        const n = Math.min(5, basis.N - k);
        const split = temporaryDue(basis, age, n, iEff)
          + pureEndowmentRaw(basis, age, n, iEff) * (k + n < basis.N ? f.annuityDue[k + n] : 0);
        const rSplit = Math.abs(f.annuityDue[k] - split);
        if (rSplit > worstSplit) { worstSplit = rSplit; atSplit = age; }
      }
      record('A_x = 1 - d*adue_x', atA, worstA, worstA < tolerance);
      record('adue_x = 1 + v*p_x*adue_{x+1}', atRec, worstRec, worstRec < tolerance);
      record('adue_x = adue_{x:n} + nE_x*adue_{x+n}', atSplit, worstSplit, worstSplit < tolerance);
      interestChecks = { skipped: false, i: iEff, d };
    }
  }

  const expectancies = {};
  if (basis.closed) {
    for (const age of [0, 60, 65, 75]) {
      if (age >= basis.startAge && age < basis.omega) {
        expectancies[age] = lifeExpectancy(basis, age).complete;
      } else {
        expectancies[age] = null;
      }
    }
  }

  const usable = checks.every((c) => c.passes);
  return stamp(basis, {
    usable,
    checks,
    interestChecks,
    completeExpectancies: expectancies,
    tolerance,
    toleranceNote:
      'A 120-age recursion accumulates rounding to about 1e-13, so a tolerance ' +
      'tighter than that produces false failures. 1e-10 is the default for that ' +
      'reason and not by taste.',
    eyeballNote:
      'Compare the complete expectancies above against a published Stats SA or ' +
      'UN WPP figure before trusting any rand amount derived from this basis. A ' +
      'population basis and an annuitant basis differ by five years or more at 65.',
  });
}

// --------------------------------------------------------------------------
// Net level premium and reserves
// --------------------------------------------------------------------------

function benefitAssurance(basis, x, benefitType, n, iEff) {
  switch (benefitType) {
    case 'whole_life': return wholeAssuranceRaw(basis, x, iEff);
    case 'term': return termAssuranceRaw(basis, x, n, iEff);
    case 'endowment':
      return termAssuranceRaw(basis, x, n, iEff) + pureEndowmentRaw(basis, x, n, iEff);
    default:
      throw new RangeError("benefitType: must be 'whole_life', 'term' or 'endowment'");
  }
}

/**
 * What a null premiumTerm MEANS: premiums for as long as the benefit can still
 * be claimed. That is to omega only for a whole-life benefit; for a term or an
 * endowment it is the term of the benefit itself.
 *
 * Falling through to the whole-life annuity for a term or endowment prices an
 * n-year benefit with premiums payable to omega. It is the same arrangement
 * the guard in netLevelPremium refuses outright, for a term policy and an
 * endowment alike, when a caller asks for a premium term longer than n. It
 * understates a 20-year endowment premium by about a quarter, and it leaves
 * 0V nowhere near zero. reserve() has always resolved the paying term this
 * way; this is that one rule, in one place, used by both.
 */
function resolvePremiumTerm(benefitType, n, premiumTerm) {
  if (premiumTerm !== null) return premiumTerm;
  return benefitType === 'whole_life' ? null : n;
}

function premiumAnnuity(basis, x, premiumTerm, iEff) {
  return premiumTerm === null
    ? wholeDue(basis, x, iEff)
    : temporaryDue(basis, x, premiumTerm, iEff);
}

/**
 * The equivalence principle: EPV(premiums) = EPV(benefits).
 *
 * NET premium ignores expenses, lapses, profit and tax entirely. It is a
 * teaching quantity and it is not a price anyone could be charged. The gross
 * (office) premium is returned alongside whenever any expense input is
 * non-zero, and the two sides of the equation of value are returned separately
 * so the equivalence is visible rather than asserted.
 */
export function netLevelPremium(basis, x, {
  i,
  benefitType = 'whole_life',
  n = null,
  premiumTerm = null,
  sumAssured = 1,
  initialExpense = 0,
  renewalExpense = 0,
  premiumLoading = 0,
  m = 1,
  method = null,
} = {}) {
  requireUsableTable(basis, 'a premium');
  const iEff = effAnnual(i);
  requireFinite(sumAssured, 'sumAssured');
  requireFinite(initialExpense, 'initialExpense');
  requireFinite(renewalExpense, 'renewalExpense');
  requireFinite(premiumLoading, 'premiumLoading');
  if (premiumLoading >= 1) {
    throw new RangeError('premiumLoading: a loading of 100% leaves nothing to pay the benefit');
  }
  if (benefitType !== 'whole_life') {
    requireInteger(n, 'n');
    if (n < 1) throw new RangeError('n: a term or endowment benefit needs a term of at least 1 year');
  }
  if (premiumTerm !== null) {
    requireInteger(premiumTerm, 'premiumTerm');
    if (premiumTerm < 1) {
      throw new RangeError(
        'premiumTerm: must be at least 1 year — a zero-year premium term divides by ' +
        'a zero annuity factor'
      );
    }
    // A term policy needs this as much as an endowment. Premiums running past
    // the cover buy nothing in their last years, so they price the benefit too
    // cheaply (R97.49 against R108.35 for 20-year cover at 40 with 25 years of
    // premiums) and leave a NEGATIVE reserve on the day the cover expires:
    // premiums still owed for a benefit that has already ended.
    if (benefitType !== 'whole_life' && premiumTerm > n) {
      throw new RangeError(
        benefitType === 'endowment'
          ? `premiumTerm ${premiumTerm} exceeds the ${n}-year endowment term: premiums ` +
            'cannot be paid after the benefit has been settled'
          : `premiumTerm ${premiumTerm} exceeds the ${n}-year term of the cover: premiums ` +
            'cannot be paid after the cover has expired, when there is nothing left for them to buy'
      );
    }
  }

  const A = benefitAssurance(basis, x, benefitType, n, iEff);
  const payTerm = resolvePremiumTerm(benefitType, n, premiumTerm);
  const adue = premiumAnnuity(basis, x, payTerm, iEff);
  if (adue === 0) {
    throw new RangeError('the premium-paying annuity factor is zero, so no premium can be solved');
  }

  const net = sumAssured * A / adue;
  const hasExpenses = initialExpense !== 0 || renewalExpense !== 0 || premiumLoading !== 0;
  const gross = hasExpenses
    ? (sumAssured * A + initialExpense + renewalExpense * adue) / ((1 - premiumLoading) * adue)
    : net;

  let mthly = null;
  if (m !== 1) {
    requireInteger(m, 'm');
    // The m-thly premium annuity is the SAME annuity the annual premium divides
    // by — temporary over the paying term, or whole life — only paid m-thly.
    // This block used to put the WHOLE-LIFE Woolhouse correction on
    // adue_{x:n}, which leaves out the endpoint term alpha*nE_x: a 20-year
    // endowment's monthly premium came out 1.2% too high, a 10-year one 3.5%.
    // annuityPayableMthly owns the endpoint correction, and the exact sum on a
    // law, so the premium goes through it rather than beside it.
    const factor = annuityPayableMthly(basis, x, {
      i,
      m,
      method,
      timing: DUE,
      variant: payTerm === null ? 'whole_life' : 'temporary',
      n: payTerm === null ? 0 : payTerm,
    });
    const aM = factor.due;
    if (!(aM > 0)) {
      throw new RangeError(
        `the ${m}-thly premium-paying annuity factor is ${aM}, so no premium can be solved`
      );
    }
    const mthlyAnnualRate = hasExpenses
      ? (sumAssured * A + initialExpense + renewalExpense * aM) / ((1 - premiumLoading) * aM)
      : sumAssured * A / aM;
    mthly = {
      m,
      annuityFactor: aM,
      annuityVariant: factor.variant,
      annualRate: mthlyAnnualRate,
      instalment: mthlyAnnualRate / m,
      method: factor.method,
      methodNote: factor.methodNote,
      methodCheck: factor.methodCheck,
      fellBack: factor.methodNotes.length > 0,
      fallbackReason: factor.methodNotes.length > 0 ? factor.methodNotes.join('; ') : null,
      note: 'The premium is an annual RATE paid in m instalments of rate/m.',
    };
  }

  const chosen = hasExpenses ? gross : net;
  return stamp(basis, {
    value: net,
    netPremium: net,
    grossPremium: hasExpenses ? gross : null,
    equationOfValue: {
      premiumSide: chosen * (1 - premiumLoading) * adue,
      benefitSide: sumAssured * A + initialExpense + renewalExpense * adue,
      annuityFactor: adue,
      assuranceFactor: A,
    },
    mthly,
    benefitType,
    n,
    // The paying term ACTUALLY used, never the raw argument: an equation of
    // value that reports premiumTerm: null while it divided by adue_{x:n}
    // asserts something false about how the premium was struck.
    premiumTerm: payTerm,
    premiumTermSupplied: premiumTerm !== null,
    premiumTermNote: premiumTerm !== null
      ? null
      : (payTerm === null
        ? 'premiums are payable for life, because the benefit is payable for life'
        : `no premium term was supplied, so premiums are payable for the ${payTerm} ` +
          'years of the benefit itself. Premiums cannot outlive the benefit they buy.'),
    sumAssured,
    i: iEff,
    x,
    caveat:
      'A net premium ignores expenses, lapses, profit and tax. It is a teaching ' +
      'quantity, not a quotable price, and it is conditional on a mortality basis ' +
      'that is an illustration unless you supplied a table.',
    basisWarning: x < (basis.params.startAge ?? basis.startAge)
      ? `age ${x} is below the start age of this basis`
      : null,
  });
}

/**
 * Prospective, retrospective and recursive reserves, side by side.
 *
 * They agree EXACTLY if and only if P is the equivalence-principle premium on
 * the same basis and the same i as the reserve. That is a theorem, not a
 * guarantee: when the caller overrides P the three methods diverge, and that
 * divergence is CORRECT. An implementer who "fixes" it has broken the
 * calculator, so the disagreement is reported with its reason rather than
 * hidden or resolved by picking a favourite.
 */
export function reserve(basis, x, t, {
  i,
  premium = null,
  sumAssured = 1,
  benefitType = 'whole_life',
  n = null,
  premiumTerm = null,
  clampAtZero = false,
} = {}) {
  requireUsableTable(basis, 'a policy reserve');
  const iEff = effAnnual(i);
  requireInteger(t, 't');
  if (t < 0) throw new RangeError('t: must be zero or more');
  if (benefitType !== 'whole_life') {
    requireInteger(n, 'n');
    if (t > n) throw new RangeError(`t = ${t} is past the ${n}-year term of this policy`);
  }

  const equivalence = netLevelPremium(basis, x, {
    i, benefitType, n, premiumTerm, sumAssured,
  });
  const P = premium === null ? equivalence.netPremium : requireFinite(premium, 'premium');
  const overridden = premium !== null && Math.abs(premium - equivalence.netPremium) > 1e-12;

  // The same rule netLevelPremium prices on. If these two ever diverge again,
  // 0V stops being zero and all three reserve methods disagree.
  const payTerm = resolvePremiumTerm(benefitType, n, premiumTerm);

  const remainingBenefitTerm = benefitType === 'whole_life' ? null : n - t;
  const remainingPayTerm = payTerm === null ? null : Math.max(0, payTerm - t);

  // Prospective
  let prospective;
  if (benefitType === 'endowment' && t === n) {
    prospective = sumAssured;   // the endowment has matured
  } else {
    const futureBenefit = sumAssured
      * benefitAssurance(basis, x + t, benefitType, remainingBenefitTerm, iEff);
    const futurePremiums = remainingPayTerm === null
      ? P * wholeDue(basis, x + t, iEff)
      : P * temporaryDue(basis, x + t, remainingPayTerm, iEff);
    prospective = futureBenefit - futurePremiums;
  }

  // Retrospective. tE_x shrinks fast on a light-mortality basis at high i, so
  // this route loses precision badly at long durations — it is a cross-check at
  // short t, never the number to display.
  let retrospective = null;
  let retrospectiveNote = null;
  const tEx = pureEndowmentRaw(basis, x, t, iEff);
  if (t === 0) {
    retrospective = 0;
  } else if (tEx <= 0) {
    retrospectiveNote = 'tE_x has reached zero: no retrospective value is defined here';
  } else {
    const pastPremiumTerm = payTerm === null ? t : Math.min(t, payTerm);
    const pastPremiums = P * temporaryDue(basis, x, pastPremiumTerm, iEff);
    const pastBenefits = sumAssured * termAssuranceRaw(basis, x, t, iEff);
    retrospective = (pastPremiums - pastBenefits) / tEx;
    if (tEx < 1e-8) {
      retrospectiveNote =
        `tE_x is ${tEx}: the retrospective route divides by a very small number and ` +
        'has lost most of its significant digits. Prefer the prospective reserve here.';
    }
  }

  // Recursive, from 0V = 0. The mechanics, shown rather than asserted.
  const schedule = [];
  let V = 0;
  const horizon = benefitType === 'whole_life' ? basis.omega - x : n;
  for (let s = 0; s < horizon; s++) {
    const k = idxOf(basis, x + s);
    const q = basis.q[k];
    const p = 1 - q;
    const premiumThisYear = (payTerm === null || s < payTerm) ? P : 0;
    const deathBenefit = benefitType === 'whole_life' || s < (n ?? Infinity) ? sumAssured : 0;
    const accumulated = (V + premiumThisYear) * (1 + iEff);
    const next = p === 0
      ? (benefitType === 'endowment' && s + 1 === n ? sumAssured : 0)
      : (accumulated - q * deathBenefit) / p;
    // In a year nobody survives (q = 1) there is no survivor to hold a reserve
    // for, so `next` is set by the contract, not derived from the fund, and
    // whatever the fund holds after paying the claims has nowhere to go but out.
    // On the equivalence premium that is zero, to rounding. On an OVERRIDDEN
    // premium it is the accumulated profit (or, negative, the loss) of the
    // mismatch, and without this column that row alone does not foot.
    const surplusReleased = p === 0 ? accumulated - q * deathBenefit : 0;
    schedule.push({
      t: s,
      age: x + s,
      openingReserve: V,
      premium: premiumThisYear,
      interest: (V + premiumThisYear) * iEff,
      deathCost: q * deathBenefit,
      // Without this column the row does not foot, and the residue GROWS every
      // year — exactly the shape a reader checking the schedule by hand reads
      // as accumulating error. It is not error: closingReserve is the reserve
      // held per SURVIVOR, so the reserve of the policies that died is
      // released across the ones still in force. (V+P)(1+i) - q*S = p*next,
      // i.e. opening + premium + interest - deathCost + releaseOnDeath = next.
      releaseOnDeath: q * next,
      surplusReleased,
      closingReserve: next,
    });
    V = next;
    if (s + 1 === t) break;
  }
  const recursive = t === 0 ? 0 : V;

  const agree = retrospective === null
    ? Math.abs(prospective - recursive) < 1e-9
    : Math.abs(prospective - retrospective) < 1e-9 && Math.abs(prospective - recursive) < 1e-9;

  const apply = (value) => (clampAtZero && value !== null && value < 0 ? 0 : value);

  return stamp(basis, {
    value: apply(prospective),
    prospective: apply(prospective),
    retrospective: apply(retrospective),
    recursive: apply(recursive),
    retrospectiveNote,
    schedule,
    scheduleNote:
      'Each row foots as openingReserve + premium + interest - deathCost + ' +
      'releaseOnDeath - surplusReleased = closingReserve. closingReserve is held PER ' +
      'SURVIVOR: the reserve of the policies that died in the year is released ' +
      'across those still in force, and that release is the fifth column. Drop it ' +
      'and the row is short by q times the closing reserve, growing every year. ' +
      'surplusReleased is zero in every year with survivors. In a year nobody ' +
      'survives there is no one to hold a reserve for, so the fund left after the ' +
      'claims is released: zero on the equivalence premium, and the profit or (if ' +
      'negative) the loss of the mismatch when the premium was overridden.',
    t,
    x,
    premium: P,
    premiumOverridden: overridden,
    equivalencePremium: equivalence.netPremium,
    methodsAgree: agree,
    disagreementReason: agree
      ? null
      : (overridden
        ? 'the premium was overridden, so it is not the equivalence-principle ' +
          'premium on this basis. The three methods SHOULD disagree; the difference ' +
          'is the value of the mismatch, not an error.'
        : 'the premium is the equivalence premium on this basis, so a disagreement ' +
          'here is a bug in the factors, not a modelling difference'),
    clampAtZero,
    negativeReserveNote:
      'A term-assurance reserve can legitimately be negative when the future ' +
      'premiums are worth more than the future benefit. Clamping at zero is a ' +
      'regulatory adjustment, not arithmetic, which is why it is an explicit ' +
      'toggle and is off by default.',
    i: iEff,
  });
}

// --------------------------------------------------------------------------
// Fund <-> income, and the money's-worth check
// --------------------------------------------------------------------------

/** The whole m-thly result, not just .due: the method that priced a rand figure travels with it. */
function guaranteedMthlyFactor(basis, x, { i, escalation, guarantee, m, method }) {
  return annuityPayableMthly(basis, x, {
    i, m, method, escalation, variant: 'guaranteed', guarantee, timing: DUE,
  });
}

function illustrationLabel(basisDescriptor, { i, escalation, guarantee, expenseLoading, m }) {
  return (
    `ILLUSTRATION on ${basisDescriptor.label}; i = ${i}, escalation = ${escalation}, ` +
    `guarantee = ${guarantee} years, expense loading = ${expenseLoading}, ` +
    `paid ${m} times a year.` +
    (basisDescriptor.isIllustrative
      ? ' The mortality basis is an illustration, not a published table, so this ' +
        'rand figure is an illustration too.'
      : '')
  );
}

/**
 * A fund at retirement, converted to a guaranteed lifetime income (or the
 * reverse).
 *
 * Correction (j) governs this whole function: this is a PRICE ON A DECLARED
 * BASIS, never a quote. No insurer has been consulted, no loading is known,
 * and the default loading is zero precisely because inventing one would be
 * fabricated precision. The basis travels inside the returned object, welded
 * to the rand figure, because this is the number that gets screenshotted.
 *
 * This is a LIFE annuity: longevity risk is pooled and transferred, and the
 * income cannot run out. It is not a living annuity, which pools nothing. A
 * life-contingent factor must never appear in a drawdown calculation.
 */
export function fundToIncome({
  fund,
  x,
  basis,
  i,
  escalation = 0,
  guarantee = 0,
  m = 12,
  expenseLoading = 0,
  method = null,
  factorOverride = null,
  sensitivity = true,
} = {}) {
  requireBasis(basis, 'a lifetime income');
  requireFinite(fund, 'fund');
  if (fund < 0) throw new RangeError('fund: must be zero or more');
  requireFinite(expenseLoading, 'expenseLoading');
  if (expenseLoading >= 1) {
    throw new RangeError('expenseLoading: must be below 1 — a 100% loading leaves nothing to annuitise');
  }
  if (expenseLoading < 0) throw new RangeError('expenseLoading: must not be negative');
  requireInteger(m, 'm');
  const iEff = effAnnual(i);
  const j = escalatedRate(iEff, escalation);

  let factor;
  let factorMethod = 'supplied (factorOverride)';
  if (factorOverride !== null) {
    requireFinite(factorOverride, 'factorOverride');
    factor = factorOverride;
  } else {
    requireUsableTable(basis, 'a lifetime income');
    const priced = guaranteedMthlyFactor(basis, x, { i, escalation, guarantee, m, method });
    factor = priced.due;
    factorMethod = priced.method;
  }
  if (factor <= 0) {
    throw new RangeError(
      `the annuity factor came out at ${factor}, which cannot buy an income. ` +
      'Check the interest rate and the basis.'
    );
  }

  const annualRate = fund * (1 - expenseLoading) / factor;
  const instalment = annualRate / m;

  // Money that crosses a boundary goes as integer cents, and the two cent
  // figures in one object must be the same money. Rounding each independently
  // leaves m * instalmentCents != annualRateCents (a 3c gap at m = 12 on a
  // R1m fund), which asserts two different incomes. The ANNUAL rate is the
  // authoritative one — it is what the factor prices, and instalmentNote says
  // so — and the year's instalments add back to it exactly.
  //
  // The per-instalment figure is the one MOST instalments pay. Flooring it
  // made it the minority figure whenever more than half the year's
  // instalments carry the odd cent — R57,919.37 at m = 4 labelled R1,202.62
  // "per instalment" while three of the four paid R1,202.63. So the odd cents
  // are counted either way from the majority figure: extra cents on the
  // earliest instalments, or a cent less on the latest. When exactly half the
  // instalments carry the odd cent there is no majority, and the figure shown
  // is the instalment's own nearest cent — so it is always that, and never
  // the one fewer instalments pay.
  const annualRateCents = toCents(annualRate);
  const floorCents = Math.floor(annualRateCents / m);
  const remainder = annualRateCents - floorCents * m;   // instalments at floorCents + 1
  const roundUp = 2 * remainder > m || (2 * remainder === m && toCents(instalment) > floorCents);
  const instalmentCents = roundUp ? floorCents + 1 : floorCents;
  const instalmentsWithAnExtraCent = roundUp ? 0 : remainder;
  const instalmentsWithACentLess = roundUp ? m - remainder : 0;

  const descriptor = describeBasis(basis);
  let sensitivityStrip = null;
  if (sensitivity && factorOverride === null) {
    const at = (opts) => {
      try {
        return fund * (1 - expenseLoading)
          / guaranteedMthlyFactor(opts.basis ?? basis, x, {
            i: opts.i ?? i, escalation, guarantee: opts.guarantee ?? guarantee, m, method,
          }).due / m;
      } catch {
        return null;
      }
    };
    // A one-percentage-point bump means one point of EFFECTIVE annual rate, on
    // any tagged input. Adding 0.01 to the raw .value of a nominal rate bumps
    // the effective rate by 1.09pp at 9% nominal monthly, so the row labelled
    // iPlus1pct would not be the row it claims to be — the exact ambiguity
    // rates.js exists to design out.
    const bumpedTo = (delta) => {
      try {
        return at({ i: annualEffective(iEff + delta) });
      } catch {
        return null;
      }
    };
    sensitivityStrip = {
      base: instalment,
      iPlus1pct: bumpedTo(0.01),
      iMinus1pct: bumpedTo(-0.01),
      mortalityLighter: at({ basis: adjustBasis(basis, { multiplier: 0.8 }) }),
      mortalityHeavier: at({ basis: adjustBasis(basis, { multiplier: 1.25 }) }),
      withoutGuarantee: guarantee === 0 ? instalment : at({ guarantee: 0 }),
      rateBumpNote:
        'iPlus1pct / iMinus1pct move the EFFECTIVE annual rate by one percentage ' +
        'point, whatever basis the input rate was tagged with. A nominal input is ' +
        'converted first, so the row means the same thing either way.',
      note:
        'The spread across this strip is the honest form of the answer. A single ' +
        'figure to the rand implies a precision none of these inputs has.',
    };
  }

  return Object.freeze({
    value: instalment,
    monthlyIncome: m === 12 ? instalment : null,
    incomePerInstalment: instalment,
    incomePerInstalmentCents: instalmentCents,
    annualRate,
    annualRateCents,
    instalmentsWithAnExtraCent,
    instalmentsWithACentLess,
    centsNote:
      'annualRateCents is the authoritative figure: m * incomePerInstalmentCents + ' +
      'instalmentsWithAnExtraCent - instalmentsWithACentLess = annualRateCents ' +
      'exactly. incomePerInstalmentCents is what most instalments of the year pay; ' +
      (instalmentsWithACentLess > 0
        ? `the last ${instalmentsWithACentLess} instalment(s) pay one cent less`
        : `the first ${instalmentsWithAnExtraCent} instalment(s) pay one cent more`) +
      ', which is the whole of the difference.',
    instalmentsPerYear: m,
    annuityFactor: factor,
    annuityFactorMethod: factorMethod,
    fund,
    expenseLoading,
    guarantee,
    escalation,
    escalationStepNote: escalation === 0 ? null : M_THLY_ESCALATION_NOTE,
    i: iEff,
    j,
    sensitivity: sensitivityStrip,
    illustration: illustrationLabel(descriptor, {
      i: iEff, escalation, guarantee, expenseLoading, m,
    }),
    productNote:
      'This prices a GUARANTEED life annuity: longevity risk is pooled and ' +
      'transferred, and the income cannot run out. It is not a living annuity, ' +
      'which pools nothing and can. Do not compare the two on income alone.',
    quoteNote:
      'This is a price on the stated basis, not a quote. No insurer has been asked, ' +
      'and no insurer would use exactly this basis.',
    basis: descriptor,
  });
}

/** The reverse: what fund does a target income need? Must round-trip with fundToIncome. */
export function incomeToFund({
  targetIncomePerInstalment,
  x,
  basis,
  i,
  escalation = 0,
  guarantee = 0,
  m = 12,
  expenseLoading = 0,
  method = null,
  factorOverride = null,
} = {}) {
  requireBasis(basis, 'the fund a lifetime income needs');
  requireFinite(targetIncomePerInstalment, 'targetIncomePerInstalment');
  if (targetIncomePerInstalment < 0) throw new RangeError('targetIncomePerInstalment: must be zero or more');
  requireFinite(expenseLoading, 'expenseLoading');
  if (expenseLoading >= 1) throw new RangeError('expenseLoading: must be below 1');
  requireInteger(m, 'm');
  const iEff = effAnnual(i);

  let factor;
  let factorMethod = 'supplied (factorOverride)';
  if (factorOverride !== null) {
    requireFinite(factorOverride, 'factorOverride');
    factor = factorOverride;
  } else {
    requireUsableTable(basis, 'the fund a lifetime income needs');
    const priced = guaranteedMthlyFactor(basis, x, { i, escalation, guarantee, m, method });
    factor = priced.due;
    factorMethod = priced.method;
  }

  const annualRate = targetIncomePerInstalment * m;
  const fund = annualRate * factor / (1 - expenseLoading);
  const descriptor = describeBasis(basis);

  return Object.freeze({
    value: fund,
    fund,
    fundCents: toCents(fund),
    annualRate,
    annuityFactor: factor,
    annuityFactorMethod: factorMethod,
    targetIncomePerInstalment,
    instalmentsPerYear: m,
    expenseLoading,
    guarantee,
    escalation,
    escalationStepNote: escalation === 0 ? null : M_THLY_ESCALATION_NOTE,
    i: iEff,
    illustration: illustrationLabel(descriptor, {
      i: iEff, escalation, guarantee, expenseLoading, m,
    }),
    basis: descriptor,
  });
}

/**
 * Money's worth on YOUR basis.
 *
 * The ratio is entirely an artefact of the basis and the interest rate chosen
 * here — two users with different mortality views get different verdicts on the
 * same quote. So the basis leads, and NO VERDICT WORD is ever produced: the
 * ratio and the assumptions go out, and the reader judges. A ratio below 1 is
 * not proof of a bad deal; it is the price of transferring longevity risk,
 * which a living annuity does not do at any price.
 */
export function annuityQuoteCheck({
  purchasePrice,
  quotedIncomePerInstalment,
  x,
  basis,
  i,
  escalation = 0,
  guarantee = 0,
  m = 12,
  method = null,
  factorOverride = null,
} = {}) {
  requireBasis(basis, "an annuity quote check");
  requireFinite(purchasePrice, 'purchasePrice');
  if (purchasePrice <= 0) throw new RangeError('purchasePrice: must be positive');
  requireFinite(quotedIncomePerInstalment, 'quotedIncomePerInstalment');
  if (quotedIncomePerInstalment < 0) throw new RangeError('quotedIncomePerInstalment: must be zero or more');
  requireInteger(m, 'm');
  const iEff = effAnnual(i);

  const factorAt = (rateValue) => {
    if (factorOverride !== null) return factorOverride;
    return guaranteedMthlyFactor(basis, x, {
      i: { value: rateValue, basis: 'effective', compoundsPerYear: 1 },
      escalation, guarantee, m, method,
    }).due;
  };
  if (factorOverride === null) requireUsableTable(basis, 'an annuity quote check');

  const factor = factorAt(iEff);
  const annualRate = quotedIncomePerInstalment * m;
  const value = annualRate * factor;
  const moneysWorth = value / purchasePrice;

  // Implied rate. The value is strictly DECREASING in i, so bisection on a
  // monotone function cannot fail to converge and cannot land on a spurious
  // root. Newton is not used: the derivative of the factor is awkward and buys
  // nothing here.
  let impliedRate = null;
  let impliedRateNote = null;
  if (factorOverride !== null) {
    impliedRateNote =
      'a supplied factor does not vary with i, so there is no implied rate to solve for';
  } else if (annualRate === 0) {
    impliedRateNote = 'a zero income has no implied rate';
  } else {
    const f = (rate) => annualRate * factorAt(rate) - purchasePrice;
    try {
      impliedRate = bisect(f, -0.05, 0.50, { xTol: 1e-14, yTol: 0, maxIter: 200 });
    } catch (err) {
      if (err instanceof NoSolutionError) {
        const lo = f(-0.05);
        impliedRateNote = lo < 0
          ? 'the quote is worth less than its price even at a -5% valuation rate: ' +
            'the implied rate is below -5%'
          : 'the quote is still worth more than its price at a 50% valuation rate: ' +
            'the implied rate is above 50%';
      } else {
        throw err;
      }
    }
  }

  // Simple payback: no interest, no mortality, no escalation. Deliberately the
  // crudest number on the page, and labelled as such.
  let simplePaybackYears = null;
  let simplePaybackAge = null;
  let simplePaybackNote =
    'Simple payback ignores interest, escalation and mortality by design. It is ' +
    'the most intuitive number here and the least defensible one.';
  if (escalation !== 0) {
    simplePaybackNote =
      'Simple payback is not shown for an escalating quote: the level-payment ' +
      'answer would be wrong and the geometric one is no longer simple.';
  } else if (annualRate === 0) {
    simplePaybackYears = Infinity;
    simplePaybackAge = Infinity;
  } else {
    simplePaybackYears = purchasePrice / annualRate;
    simplePaybackAge = x + simplePaybackYears;
  }

  return Object.freeze({
    value: moneysWorth,
    moneysWorth,
    actuarialValue: value,
    purchasePrice,
    annuityFactor: factor,
    impliedRate,
    impliedRateNote,
    simplePaybackYears,
    simplePaybackAge,
    simplePaybackNote,
    i: iEff,
    escalation,
    guarantee,
    interpretation:
      'A money\'s worth below 1 is NOT proof of a bad deal. It is the insurer\'s ' +
      'margin plus a more conservative mortality view, and it is what transferring ' +
      'longevity risk costs. A living annuity has no such cost and no such ' +
      'guarantee. This figure is a ratio against YOUR assumptions, not a verdict.',
    basis: describeBasis(basis),
  });
}

// --------------------------------------------------------------------------
// Runtime invariants, exported as checks
// --------------------------------------------------------------------------
//
// Each of these is a one-line relationship that catches a whole class of sign
// and indexing errors. They belong in the runtime and not only in the test
// suite, because the failures they catch produce PLAUSIBLE numbers — a
// guarantee that raises the income looks like good news, not like a bug.

/**
 * A longer guarantee must buy a SMALLER income from the same fund. Always, for
 * any mortality and any i above zero.
 */
export function checkGuaranteeReducesIncome({
  basis, x, i, fund = 1000000, m = 12, guarantees = [0, 5, 10, 20], escalation = 0,
} = {}) {
  requireUsableTable(basis, 'the guarantee invariant');
  const incomes = guarantees.map((g) => ({
    guarantee: g,
    income: fundToIncome({
      fund, x, basis, i, escalation, guarantee: g, m, sensitivity: false,
    }).incomePerInstalment,
  }));
  const failures = [];
  for (let k = 1; k < incomes.length; k++) {
    if (incomes[k].income > incomes[k - 1].income + 1e-9) {
      failures.push(
        `a ${incomes[k].guarantee}-year guarantee bought MORE income ` +
        `(${incomes[k].income}) than a ${incomes[k - 1].guarantee}-year one ` +
        `(${incomes[k - 1].income})`
      );
    }
  }
  // stamp(), not Object.freeze(): `incomes` holds rand figures on a R1m fund,
  // and those are exactly the screenshot-friendly numbers the header of this
  // file argues must never be separable from the basis that produced them.
  return stamp(basis, {
    name: 'a longer guarantee reduces the income',
    ok: failures.length === 0,
    incomes,
    failures,
    why:
      'A guarantee pays whether the annuitant lives or not, so it costs more per ' +
      'rand of income. An interface that shows a guarantee raising the income has ' +
      'a sign error.',
  });
}

/**
 * Mortality improvement must make annuities DEARER — a bigger factor, a smaller
 * income. If the factor falls when the improvement rate rises, the sign is
 * wrong.
 */
export function checkImprovementMakesAnnuitiesDearer({
  basis, x, i, improvementRate = 0.015, projectionYears = 20, m = 12,
} = {}) {
  requireUsableTable(basis, 'the improvement invariant');
  // adjustBasis turns a law into a TABLE, and the default m-thly method differs
  // between the two (exact on a law, Woolhouse on a table). Naming one method
  // for both sides keeps this a measure of the improvement, not of a change of
  // method underneath it.
  const sameMethod = { i, m, variant: 'whole_life', timing: DUE, method: WOOLHOUSE_THREE_TERM };
  const before = annuityPayableMthly(basis, x, sameMethod).due;
  const improved = adjustBasis(basis, { improvementRate, projectionYears });
  const after = annuityPayableMthly(improved, x, sameMethod).due;
  const ok = after >= before - 1e-12;
  return stamp(basis, {
    name: 'mortality improvement makes annuities dearer',
    ok,
    factorBefore: before,
    factorAfter: after,
    // The stamped basis is the one `before` was computed on; `after` has its
    // own, and a factor without the table it came from is not checkable.
    improvedBasis: describeBasis(improved),
    change: after - before,
    improvementRate,
    projectionYears,
    failures: ok
      ? []
      : [`the factor FELL from ${before} to ${after} when mortality improved`],
    why:
      'Improvement means people live longer, so an income for life costs more. ' +
      'We ship an improvement rate of zero because there is no sourced South ' +
      'African scale, which makes the shipped default wrong in a known direction: ' +
      'it understates the cost.',
  });
}

/**
 * Prospective must equal retrospective must equal recursive, when the premium
 * is the equivalence-principle premium on the same basis and rate. And 0V must
 * be exactly zero — the sharpest single test of the premium/reserve pair.
 */
export function checkReserveMethodsAgree({
  basis, x, i, sumAssured = 1, benefitType = 'whole_life', n = null,
  durations = [0, 1, 2, 5], tolerance = 1e-9,
} = {}) {
  requireUsableTable(basis, 'the reserve invariant');
  const rows = [];
  const failures = [];
  for (const t of durations) {
    if (benefitType !== 'whole_life' && t > n) continue;
    if (x + t >= basis.omega) continue;
    const r = reserve(basis, x, t, { i, sumAssured, benefitType, n });
    const spread = Math.max(
      Math.abs(r.prospective - r.recursive),
      r.retrospective === null ? 0 : Math.abs(r.prospective - r.retrospective)
    );
    rows.push({
      t,
      prospective: r.prospective,
      retrospective: r.retrospective,
      recursive: r.recursive,
      spread,
    });
    if (spread > tolerance) {
      failures.push(`at t = ${t} the three methods differ by ${spread}`);
    }
    if (t === 0 && Math.abs(r.prospective) > tolerance) {
      failures.push(`0V is ${r.prospective}, not zero, on the equivalence premium`);
    }
  }
  return stamp(basis, {
    name: 'prospective = retrospective = recursive on the equivalence premium',
    ok: failures.length === 0,
    rows,
    failures,
    tolerance,
    // Which policy was tested, in the object with the verdict: a bare ok: true
    // says nothing about whether the endowment and term cases were reached,
    // and for a long time they were not.
    benefitType,
    n,
    why:
      'This is a theorem, not a guarantee. It holds only when the premium is the ' +
      'equivalence premium on the SAME basis and rate as the reserve. Override the ' +
      'premium and the methods should disagree — that disagreement is the answer, ' +
      'not an error.',
  });
}

/** Run every runtime invariant and throw on the first failure. */
export function assertLifeInvariants({ basis, x, i, ...rest } = {}) {
  const reports = [
    checkGuaranteeReducesIncome({ basis, x, i, ...rest }),
    checkImprovementMakesAnnuitiesDearer({ basis, x, i, ...rest }),
    checkReserveMethodsAgree({ basis, x, i, ...rest }),
  ];
  const broken = reports.filter((r) => !r.ok);
  if (broken.length > 0) {
    throw new InvariantViolationError(
      `${broken.length} life-contingency invariant(s) failed: ` +
      broken.map((r) => `${r.name} — ${r.failures.join('; ')}`).join(' | '),
      { reports }
    );
  }
  return Object.freeze({ ok: true, reports });
}
