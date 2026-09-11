// Display formatting. Numbers in, strings out, nothing else.
//
// This module has one job and one enemy.
//
// The job: every figure the user reads is shaped the same way, everywhere,
// forever. "R 1 234 567,89" in a table, "R1.23m" on an axis, "9,25%" on a
// card, and the same bytes on every machine that renders them.
//
// The enemy: locale drift. Intl.NumberFormat reads its separators, its symbol
// placement and its minus-sign position out of the ICU data bundled with the
// runtime. A stripped ICU build has no en-ZA data at all and silently falls
// back to the root locale, so the very same call that gives "R 1 234,50" here
// gives "ZAR 1,234.50" there. Nothing throws. The build's byte-equality check
// on the rendered output is what breaks, three commits later, on somebody
// else's machine.
//
// So the shape is defined HERE, by an explicit manual formatter, and Intl is
// used only after it has been checked, once, against that definition on a
// fixed probe vector. If ICU agrees byte-for-byte we let it do the work; if it
// disagrees for any reason we fall back to the manual path and say so through
// formatterDiagnostics(). Either way the caller gets the canonical shape. A
// silently different shape is the one outcome that cannot happen.
//
// THREE TRAPS worth naming before you read the code. The third is stated
// beside MAX_DISPLAY_RANDS, because it is a property of that constant.
//
// 1. ROUND ONCE, THEN FORMAT. Every money function pre-rounds through
//    roundMoney() and hands an already-rounded value to the formatter. This is
//    not belt-and-braces. ICU rounds the exact binary value of the double
//    (half away from zero), and so does toFixed; but 1.005 is stored as
//    1.00499999999999989, so both of them round it DOWN, while the house
//    policy in money.js rounds it up after a toPrecision(15) pre-round. Two
//    rounding policies in one product means a table cell and its own total can
//    disagree by a cent. There is one policy, it lives in money.js, and this
//    module defers to it before ICU ever sees the number.
//
// 2. THE DECIMAL COMMA DOES NOT PASTE BACK. en-ZA writes the decimal as a
//    comma, and money.js parseAmount() strips commas as thousands separators.
//    So parseAmount(formatZAR(1234.5)) is 123450, not 1234.5 — a hundredfold
//    error, silent, from copying a figure out of the app and pasting it into
//    an input. money.js is foundation and is not ours to change, so the fix
//    lives on this side: formatForInput() emits the plain point-decimal shape
//    that parseAmount actually round-trips. Pre-fill inputs with THAT, never
//    with formatZAR(). test/format.test.js pins both halves of this so it
//    cannot be rediscovered the hard way.

// fromCents() is deliberately NOT imported: the integer-cent path below must
// never put an amount into a double. See formatZARCents.
import { MAX_SAFE_CENTS, roundMoney } from './money.js';
import { BASIS_NOMINAL, annualEffective, annualNominal, toEffectiveAnnual } from './rates.js';
import { ADVANCE, ARREAR } from './tvm.js';

/**
 * Thrown when a value cannot be shown honestly.
 *
 * Carries a plain-English message the UI can render as-is, because the
 * alternative — printing "undefined" or "NaN" into a result card — looks like
 * an answer. `detail` carries the machine-readable part.
 */
export class FormatError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'FormatError';
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// The canonical South African shape. These constants ARE the specification;
// the ICU check below is an assertion that ICU still agrees with them.
// ---------------------------------------------------------------------------

/** Thousands separator: U+00A0 no-break space, per CLDR en-ZA. Not an ASCII space. */
export const ZA_GROUP_SEPARATOR = '\u00A0';
/** Decimal separator: comma. This is the one that surprises English readers. */
export const ZA_DECIMAL_SEPARATOR = ',';
/** Currency symbol, written before the amount. */
export const ZA_CURRENCY_SYMBOL = 'R';
/** Gap between symbol and amount in the exact (table) shape: also U+00A0. */
export const ZA_CURRENCY_GAP = '\u00A0';
/** Minus sits outside the symbol: "-R 5,00", never "R -5,00". */
export const ZA_MINUS = '-';

/** Largest amount we will render. Past this, cents are no longer exact, so a figure would be a lie. */
export const MAX_DISPLAY_RANDS = MAX_SAFE_CENTS / 100;

// TRAP 3: THE CEILING DEPENDS ON THE DECIMALS, AND FOR MONEY ON THE CENTS.
//
// roundMoney() snaps value * 10^decimals to fifteen significant digits before
// it rounds. That pre-round is what makes 1.005 go up (trap 1): it treats every
// digit past the fifteenth as float noise. Two consequences follow, and only
// the first is what the limits below are for.
//
// (a) A digit the input really carries has to sit inside those fifteen, or
//     the pre-round moves it. MONEY CARRIES CENTS whatever it is shown to —
//     whole cents is the grain money.js works in — so rounding an amount to
//     whole rands still needs its cents inside the fifteen:
//
//       formatZAR(10000000000000.47, {decimals: 0})  pre-rounds to ...000,5
//                                                   and read ...001
//
//     The money ceiling is therefore 10^(15 - max(decimals, 2)): R10tn at 0, 1
//     and 2 decimals, R1bn at six. MAX_DISPLAY_RANDS (~R90tn, where a double
//     stops holding whole cents at all) is the ceiling only for a path that
//     never pre-rounds, the compact axis label. A plain number promises no
//     grain, so its ceiling keeps just the digits it shows: 10^(15 - decimals).
//     10^k itself needs one significant digit, so every comparison is strict.
//
// (b) Digits PAST that grain, such as sub-cent dust on an amount or the eighth
//     decimal of a factor shown to six, are rounded by the house policy. That
//     is a DOUBLE rounding. When the scaled value has k whole digits, a
//     remainder in [0.5 - 0.5 * 10^(k - 15), 0.5) of the last shown unit
//     rounds up. At k = 6 that band is 5e-10 wide, which is the float noise it
//     exists to absorb. At k = 14 it is [0.45, 0.5), so
//     formatZAR(123456789012.3447) reads ...012,35 where the exact rounding of
//     the double is ...012,34. This is money.js's policy, deliberately followed:
//     rendering anything else would let a figure disagree with toCents() of the
//     same value, which is trap 1. So "exact" in this module means exact for
//     every digit the input CARRIES (its cents, or the decimals shown). It does
//     not mean "agrees with toFixed on every double", and no limit can make it
//     mean that without refusing ordinary figures.
const ROUNDING_SIGNIFICANT_DIGITS = 15;

/** Cents: the finest grain an amount carries, so the finest a money limit may assume. */
const CENT_DECIMALS = 2;

function exactDisplayLimit(decimals) {
  return 10 ** (ROUNDING_SIGNIFICANT_DIGITS - decimals);
}

function moneyDisplayLimit(decimals) {
  return Math.min(MAX_DISPLAY_RANDS, exactDisplayLimit(Math.max(decimals, CENT_DECIMALS)));
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

function requireNumber(value, name) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new FormatError(
      `${name} is not a number that can be shown (got ${typeof value === 'number' ? value : typeof value})`,
      { field: name, value },
    );
  }
  return value;
}

/**
 * `decimals` is not decoration: it is half of the limit (TRAP 3). Every caller
 * that rounds through roundMoney passes the decimals it will show. The compact
 * axis label never pre-rounds, so it passes null and gets the plain exact-cent
 * ceiling. That used to be spelled "pass 0", which stopped being safe once 0
 * decimals got a limit of its own. A default here would make the unsafe choice
 * the silent one.
 */
function requireMoney(value, name, decimals) {
  requireNumber(value, name);
  const limit = decimals === null ? MAX_DISPLAY_RANDS : moneyDisplayLimit(decimals);
  if (Math.abs(value) > limit) {
    throw new FormatError(
      decimals === null
        ? `${name} is larger than any amount this calculator can state exactly (limit R${limit})`
        : `${name} is larger than any amount this calculator can round exactly ` +
          `to ${decimals} decimals (limit R${limit}): past it, the rounding cannot see every cent`,
      { field: name, value, limit, decimals },
    );
  }
  return value;
}

function requireDecimals(dp) {
  if (!Number.isInteger(dp) || dp < 0 || dp > 6) {
    throw new FormatError(`decimals must be a whole number from 0 to 6 (got ${dp})`, { decimals: dp });
  }
  return dp;
}

const SIGN_MODES = ['auto', 'always', 'exceptZero', 'never'];

/**
 * The sign is ours, never ICU's. Locales disagree about whether the minus goes
 * before the symbol, after it, or is replaced by brackets, and signDisplay
 * options have moved between ECMA-402 revisions. Prefixing it by hand removes
 * a whole class of shape drift, and lets the ICU check compare magnitudes only.
 */
// Split out of signPrefix so a formatter with an early return can refuse an
// unknown mode on EVERY branch, not just the ones that reach the sign.
function requireSignMode(mode) {
  if (!SIGN_MODES.includes(mode)) {
    throw new FormatError(`signDisplay must be one of ${SIGN_MODES.join(', ')} (got ${mode})`, { signDisplay: mode });
  }
  return mode;
}

function signPrefix(value, mode) {
  requireSignMode(mode);
  if (mode === 'never') return '';
  if (value < 0) return ZA_MINUS;
  if (mode === 'always') return '+';
  if (mode === 'exceptZero') return value > 0 ? '+' : '';
  return '';
}

// ---------------------------------------------------------------------------
// The manual formatter: the definition of the shape.
// ---------------------------------------------------------------------------

function groupDigits(digits, separator) {
  let out = '';
  for (let end = digits.length; end > 0; end -= 3) {
    const start = Math.max(0, end - 3);
    out = digits.slice(start, end) + (out === '' ? '' : separator + out);
  }
  return out;
}

/**
 * Grouped magnitude of a NON-NEGATIVE, already-rounded value.
 * toFixed is used rather than any locale machinery: ECMA-262 defines it on the
 * exact value of the double, so it cannot vary between runtimes.
 */
function manualDecimalMagnitude(absValue, dp) {
  const fixed = absValue.toFixed(dp);
  // toFixed returns exponent notation at or above 1e21, and groupDigits would
  // cheerfully insert no-break spaces INSIDE the exponent — "1e +22" is not a
  // number at all, and it is a shape ICU would never produce, so the module's
  // headline promise (both paths, same bytes) would be false on exactly the
  // inputs nobody probes. Every caller is now capped well below this; the
  // assertion is what stops a future uncapped one reintroducing the garbage.
  if (!/^\d+(\.\d+)?$/.test(fixed)) {
    throw new FormatError(
      `${absValue} cannot be written out in full — it needs exponent notation, which is not a shape this app states`,
      { value: absValue, decimals: dp, fixed },
    );
  }
  const dot = fixed.indexOf('.');
  const whole = dot === -1 ? fixed : fixed.slice(0, dot);
  const frac = dot === -1 ? '' : fixed.slice(dot + 1);
  const grouped = groupDigits(whole, ZA_GROUP_SEPARATOR);
  return frac === '' ? grouped : grouped + ZA_DECIMAL_SEPARATOR + frac;
}

function manualCurrencyMagnitude(absValue, dp) {
  return ZA_CURRENCY_SYMBOL + ZA_CURRENCY_GAP + manualDecimalMagnitude(absValue, dp);
}

/** The manual path, exported so a test can prove the two paths agree byte-for-byte. */
export function formatZARManual(rands, options = {}) {
  const { decimals = 2, signDisplay = 'auto' } = options;
  requireDecimals(decimals);
  requireMoney(rands, 'amount', decimals);
  const rounded = roundMoney(rands, decimals);
  return signPrefix(rounded, signDisplay) + manualCurrencyMagnitude(Math.abs(rounded), decimals);
}

// ---------------------------------------------------------------------------
// The ICU check. Run once, cached, evidence kept.
// ---------------------------------------------------------------------------

// Chosen to exercise everything that differs between locales: grouping at and
// above four digits, the decimal separator, sub-unit amounts, a zero, and a
// zero-decimal (axis) rendering. Non-negative only — the sign is ours.
const PROBE_CASES = [
  { value: 0, decimals: 2 },
  { value: 0.5, decimals: 2 },
  { value: 999, decimals: 2 },
  { value: 1000, decimals: 2 },
  { value: 1234.5, decimals: 2 },
  { value: 1234567.89, decimals: 2 },
  { value: 987654321, decimals: 0 },
];

function intlAvailable() {
  return typeof Intl !== 'undefined' && typeof Intl.NumberFormat === 'function';
}

/**
 * Does this runtime's ICU produce our canonical ZAR shape?
 *
 * Returns evidence, not a boolean, because "we fell back to the manual
 * formatter" is only actionable if you can see WHICH value disagreed and how.
 * Exported so a test can prove the check has teeth by pointing it at a locale
 * that must fail.
 */
export function checkIntlCurrency(locale = 'en-ZA') {
  if (!intlAvailable()) {
    return { ok: false, locale, reason: 'this runtime has no Intl.NumberFormat at all' };
  }
  for (const { value, decimals } of PROBE_CASES) {
    let got;
    try {
      got = new Intl.NumberFormat(locale, {
        style: 'currency',
        currency: 'ZAR',
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }).format(value);
    } catch (err) {
      return { ok: false, locale, reason: `Intl.NumberFormat threw: ${err.message}` };
    }
    const want = manualCurrencyMagnitude(value, decimals);
    if (got !== want) {
      return {
        ok: false,
        locale,
        reason:
          `this runtime's currency data does not match the South African shape: ` +
          `${value} at ${decimals} decimals should read ${JSON.stringify(want)}, ` +
          `but it reads ${JSON.stringify(got)}`,
        value,
        decimals,
        got,
        want,
      };
    }
  }
  return { ok: true, locale, resolvedLocale: new Intl.NumberFormat(locale).resolvedOptions().locale };
}

/** Same check for the plain grouped-number shape used by counts and percentages. */
export function checkIntlDecimal(locale = 'en-ZA') {
  if (!intlAvailable()) {
    return { ok: false, locale, reason: 'this runtime has no Intl.NumberFormat at all' };
  }
  for (const { value, decimals } of PROBE_CASES) {
    let got;
    try {
      got = new Intl.NumberFormat(locale, {
        style: 'decimal',
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      }).format(value);
    } catch (err) {
      return { ok: false, locale, reason: `Intl.NumberFormat threw: ${err.message}` };
    }
    const want = manualDecimalMagnitude(value, decimals);
    if (got !== want) {
      return {
        ok: false,
        locale,
        reason:
          `this runtime's number data does not match the South African shape: ` +
          `${value} at ${decimals} decimals should read ${JSON.stringify(want)}, ` +
          `but it reads ${JSON.stringify(got)}`,
        value,
        decimals,
        got,
        want,
      };
    }
  }
  return { ok: true, locale, resolvedLocale: new Intl.NumberFormat(locale).resolvedOptions().locale };
}

// Memoised once per process: the answer cannot change while the runtime runs,
// and probing on every keystroke would be silly.
let currencyProbe = null;
let decimalProbe = null;
const intlCurrencyCache = new Map();
const intlDecimalCache = new Map();

function currencyProbeResult() {
  if (currencyProbe === null) currencyProbe = checkIntlCurrency('en-ZA');
  return currencyProbe;
}

function decimalProbeResult() {
  if (decimalProbe === null) decimalProbe = checkIntlDecimal('en-ZA');
  return decimalProbe;
}

/**
 * Which path is producing the strings, and why.
 *
 * The build's byte-equality check should record this alongside the rendered
 * output: two builds that agree on the bytes but disagree here have agreed by
 * luck, and that is worth knowing before the luck runs out.
 */
export function formatterDiagnostics() {
  const c = currencyProbeResult();
  const d = decimalProbeResult();
  return {
    currency: { mode: c.ok ? 'intl' : 'manual', ...c },
    decimal: { mode: d.ok ? 'intl' : 'manual', ...d },
  };
}

function currencyMagnitude(absValue, dp) {
  if (!currencyProbeResult().ok) return manualCurrencyMagnitude(absValue, dp);
  let fmt = intlCurrencyCache.get(dp);
  if (fmt === undefined) {
    fmt = new Intl.NumberFormat('en-ZA', {
      style: 'currency',
      currency: 'ZAR',
      minimumFractionDigits: dp,
      maximumFractionDigits: dp,
    });
    intlCurrencyCache.set(dp, fmt);
  }
  return fmt.format(absValue);
}

function decimalMagnitude(absValue, dp) {
  if (!decimalProbeResult().ok) return manualDecimalMagnitude(absValue, dp);
  let fmt = intlDecimalCache.get(dp);
  if (fmt === undefined) {
    fmt = new Intl.NumberFormat('en-ZA', {
      style: 'decimal',
      minimumFractionDigits: dp,
      maximumFractionDigits: dp,
    });
    intlDecimalCache.set(dp, fmt);
  }
  return fmt.format(absValue);
}

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

/**
 * The exact variant, for tables and result cards: "R 1 234 567,89".
 *
 * @param rands   amount in rands
 * @param options {decimals = 2, signDisplay = 'auto'|'always'|'exceptZero'|'never'}
 */
export function formatZAR(rands, options = {}) {
  const { decimals = 2, signDisplay = 'auto' } = options;
  requireDecimals(decimals);
  requireMoney(rands, 'amount', decimals);
  // Round through the house policy FIRST — see trap 1 in the header.
  const rounded = roundMoney(rands, decimals);
  return signPrefix(rounded, signDisplay) + currencyMagnitude(Math.abs(rounded), decimals);
}

/**
 * Integer cents in, exact string out. This is the entry point schedules should
 * use: cents are already exact, so nothing is rounded and nothing can drift.
 *
 * The string is built from the DIGITS of the integer, never from a double.
 * Routing through fromCents() and formatZAR() used to make this docstring a
 * lie at the top of the range — fromCents(9007199254740991) is a double whose
 * own ulp exceeds a cent, and roundMoney's fifteen-significant-digit pre-round
 * then dropped a further digit, so the module's own stated maximum rendered as
 * R90 071 992 547 409,90 instead of ...,91. Working in digits keeps the whole
 * advertised range exact and needs no ceiling beyond MAX_SAFE_CENTS.
 *
 * Asking for fewer than two decimals still rounds, so that is done in integer
 * arithmetic too, half away from zero. Below 10^15 cents that IS money.js's
 * answer, because roundMoney's pre-round loses nothing from a whole-cent
 * amount. Above it roundMoney would misstate the rand, so formatZAR refuses
 * that band at every decimals (TRAP 3). This path stays exact there. The two
 * entry points can therefore never print different figures for one amount,
 * which is the disagreement trap 1 exists to prevent.
 */
export function formatZARCents(cents, options = {}) {
  const { decimals = 2, signDisplay = 'auto' } = options;
  requireDecimals(decimals);
  requireSignMode(signDisplay);
  if (!Number.isInteger(cents)) {
    throw new FormatError(
      `an amount in cents must be a whole number of cents (got ${cents}); ` +
      `a fractional cent means it was never rounded at the boundary`,
      { cents },
    );
  }
  if (Math.abs(cents) > MAX_SAFE_CENTS) {
    throw new FormatError(`${cents} cents is beyond the exact-cent range`, { cents });
  }

  const [whole, frac] = centDigits(Math.abs(cents), decimals);
  // The sign follows the ROUNDED figure, so -0,4 cents at zero decimals reads
  // "R 0" and not "-R 0" — same normalisation roundMoney does with `+ 0`.
  const isZero = !/[1-9]/.test(whole + frac);
  const signValue = isZero ? 0 : Math.sign(cents);
  const magnitude = frac === ''
    ? groupDigits(whole, ZA_GROUP_SEPARATOR)
    : groupDigits(whole, ZA_GROUP_SEPARATOR) + ZA_DECIMAL_SEPARATOR + frac;
  return signPrefix(signValue, signDisplay) + ZA_CURRENCY_SYMBOL + ZA_CURRENCY_GAP + magnitude;
}

/**
 * Non-negative integer cents -> [whole rand digits, fraction digits of length dp].
 * Pure string/integer work: no double ever holds the value.
 */
function centDigits(absCents, dp) {
  if (dp >= 2) {
    // Cents are already exact; more decimals than the data has are zeros.
    const s = String(absCents).padStart(3, '0');
    return [s.slice(0, -2), s.slice(-2) + '0'.repeat(dp - 2)];
  }
  const scale = 10 ** (2 - dp);          // 10 at one decimal, 100 at none
  const quotient = Math.floor(absCents / scale);
  const remainder = absCents - quotient * scale;
  const rounded = remainder * 2 >= scale ? quotient + 1 : quotient;
  const s = String(rounded).padStart(dp + 1, '0');
  return dp === 0 ? [s, ''] : [s.slice(0, -dp), s.slice(-dp)];
}

// k / m / bn / tn. Lower case, no space, point decimal — see formatZARCompact.
const COMPACT_UNITS = [
  { limit: 1e12, suffix: 'tn' },
  { limit: 1e9, suffix: 'bn' },
  { limit: 1e6, suffix: 'm' },
  { limit: 1e3, suffix: 'k' },
];

/**
 * The compact variant, for chart axes: "R1.2m", "R450k", "R999".
 *
 * Two deliberate departures from the exact shape, both about legibility at
 * axis size rather than about locale:
 *
 *   - no gap after the R, because an axis tick is two or three characters wide
 *     and a no-break space in there reads as a gap between two labels;
 *   - a POINT decimal, not the ZA comma. "R1,2m" invites an English reader to
 *     read the comma as a thousands separator and see one point two thousand
 *     million. Pass {decimalMark: ','} if a surface wants full ZA consistency;
 *     the choice is the caller's, but it must be made once for the whole app.
 *
 * Never use this in a table or a result card. An axis label is understood to
 * be approximate; a figure in a card is not.
 */
export function formatZARCompact(rands, options = {}) {
  const { significantDigits = 3, decimalMark = '.', signDisplay = 'auto' } = options;
  // null: this label never goes through roundMoney, so the pre-round ceiling
  // does not apply and a R50tn axis tick is still stated.
  requireMoney(rands, 'amount', null);
  // Validated HERE, beside the other options, rather than inside signPrefix:
  // the sub-half-cent branch below returns before signPrefix is reached, and
  // an option that is silently ignored on one branch is worse than one that is
  // refused, because the caller believes the axis is signed.
  requireSignMode(signDisplay);
  if (!Number.isInteger(significantDigits) || significantDigits < 1 || significantDigits > 6) {
    throw new FormatError(
      `significantDigits must be a whole number from 1 to 6 (got ${significantDigits})`,
      { significantDigits },
    );
  }
  if (decimalMark !== '.' && decimalMark !== ',') {
    throw new FormatError(`decimalMark must be '.' or ',' (got ${JSON.stringify(decimalMark)})`, { decimalMark });
  }

  const abs = Math.abs(rands);
  // Below half a cent there is no figure to show, and toPrecision would hand
  // back exponent notation that reads as garbage on an axis. The tick still
  // carries whatever sign the mode asks of a zero, so a signed axis does not
  // lose the '+' on its zero tick while every other tick keeps one.
  if (abs < 0.005) return signPrefix(0, signDisplay) + ZA_CURRENCY_SYMBOL + '0';

  let unitIndex = COMPACT_UNITS.findIndex((u) => abs >= u.limit);
  let shown = roundToSignificant(unitIndex === -1 ? abs : abs / COMPACT_UNITS[unitIndex].limit, significantDigits);

  // Rounding can push a value across the next boundary: 999 999 scaled to
  // thousands is 999.999, which at three significant figures is 1000 — and
  // "R1000k" is not a label anybody wants. Promote instead.
  while (shown >= 1000 && unitIndex !== 0) {
    unitIndex = unitIndex === -1 ? COMPACT_UNITS.length - 1 : unitIndex - 1;
    shown = roundToSignificant(abs / COMPACT_UNITS[unitIndex].limit, significantDigits);
  }

  const suffix = unitIndex === -1 ? '' : COMPACT_UNITS[unitIndex].suffix;
  const digits = String(shown).replace('.', decimalMark);
  return signPrefix(rands < 0 ? -1 : rands, signDisplay) + ZA_CURRENCY_SYMBOL + digits + suffix;
}

function roundToSignificant(value, digits) {
  // Number() strips the trailing zeros toPrecision adds, so 1.20 reads "1.2"
  // and 1.00 reads "1" — which is what an axis wants.
  return Number(value.toPrecision(digits));
}

/**
 * The shape a text INPUT should be pre-filled with: "1234.50".
 *
 * Plain, ungrouped, point decimal — the only shape money.js parseAmount()
 * reads back to the same number. See trap 2 in the header: pre-filling an
 * input with formatZAR() output turns R1 234,50 into R123 450 the moment the
 * user submits without touching the field.
 */
export function formatForInput(rands, options = {}) {
  const { decimals = 2 } = options;
  requireDecimals(decimals);
  // Decimals-aware, because the round trip this function exists to guarantee
  // is exactly what breaks first past the pre-round limit:
  // parseAmount(formatForInput(12345678901234.56)) came back four cents light.
  requireMoney(rands, 'amount', decimals);
  return roundMoney(rands, decimals).toFixed(decimals);
}

/** A grouped plain number, for counts and sample sizes: "1 234 567". */
export function formatNumber(value, options = {}) {
  const { decimals = 0, signDisplay = 'auto' } = options;
  requireDecimals(decimals);
  requireNumber(value, 'value');
  // The old fixed 1e15 ignored `decimals`: 1 000 000 000,1234567 at six
  // decimals printed as ...,123460, so its sixth decimal (a digit it SHOWS)
  // moved. With this limit every shown digit survives the pre-round. Digits
  // past the shown ones are still rounded by the house policy, TRAP 3 (b):
  // 12 345 678,12345647 reads ...,123457. That is roundMoney's answer.
  const limit = exactDisplayLimit(decimals);
  if (Math.abs(value) > limit) {
    throw new FormatError(
      `${value} is too large to state exactly to ${decimals} decimals (limit ${limit})`,
      { value, limit, decimals },
    );
  }
  const rounded = roundMoney(value, decimals);
  return signPrefix(rounded, signDisplay) + decimalMagnitude(Math.abs(rounded), decimals);
}

// ---------------------------------------------------------------------------
// Rates
// ---------------------------------------------------------------------------

/**
 * A decimal fraction in, a percentage out: 0.0925 -> "9,25%".
 *
 * The argument is a RATE, not a percentage. 9.25 in here is 925%, and it will
 * render as 925% rather than quietly assuming you meant something else.
 *
 * Built from the checked decimal formatter rather than Intl's percent style on
 * purpose: the spacing before the percent sign is locale data too, and this
 * app needs one answer to that question.
 */
export function formatPercent(rate, options = {}) {
  const { decimals = 2, signDisplay = 'auto' } = options;
  requireDecimals(decimals);
  requireNumber(rate, 'rate');
  // The only numeric formatter here that used to have no upper guard at all,
  // which is how a percentage reached toFixed's exponent notation and came out
  // as "1e +22%" on the manual path while ICU printed a zero-padded number.
  // The percentage, not the rate, is what gets rounded and printed, so it is
  // the percentage the limit applies to.
  const limit = exactDisplayLimit(decimals);
  if (Math.abs(rate * 100) > limit) {
    throw new FormatError(
      `a rate of ${rate} is ${rate * 100}%, which is too large to state exactly to ${decimals} decimals (limit ${limit}%)`,
      { rate, limit, decimals },
    );
  }
  const rounded = roundMoney(rate * 100, decimals);
  return signPrefix(rounded, signDisplay) + decimalMagnitude(Math.abs(rounded), decimals) + '%';
}

const COMPOUNDING_WORDS = new Map([
  [1, 'annually'],
  [2, 'half-yearly'],
  [4, 'quarterly'],
  [12, 'monthly'],
  [26, 'fortnightly'],
  [52, 'weekly'],
  [365, 'daily'],
]);

/**
 * An annual rate WITH its basis, because the number alone is ambiguous.
 *
 * "9% a year" is two different rates 38 basis points apart, which is why
 * rates.js refuses to carry one as a bare number. Rendering one as a bare
 * "9,00%" throws that discipline away at the last step, so this is the only
 * function that may put an annual rate on screen.
 *
 * For a nominal rate the effective equivalent is shown alongside by default:
 * it is the number that actually compounds, and seeing both is what stops a
 * reader mentally dividing by twelve.
 */
export function formatAnnualRate(rate, options = {}) {
  const { decimals = 2, showEffective = true } = options;
  requireDecimals(decimals);
  if (!rate || typeof rate !== 'object' || typeof rate.value !== 'number') {
    throw new FormatError(
      'an annual rate must be a tagged rate from annualEffective() or annualNominal(); ' +
      'a bare number does not say whether it compounds, and the two readings differ by real money',
      { rate },
    );
  }
  const stated = formatPercent(rate.value, { decimals });
  if (rate.basis !== BASIS_NOMINAL) return `${stated} effective annual`;

  const m = rate.compoundsPerYear;
  const word = COMPOUNDING_WORDS.get(m) ?? `${m} times a year`;
  const base = `${stated} nominal annual, compounded ${word}`;
  if (!showEffective) return base;
  return `${base} (${formatPercent(toEffectiveAnnual(rate), { decimals })} effective)`;
}

// ---------------------------------------------------------------------------
// Term
// ---------------------------------------------------------------------------

/**
 * A term in whole months, spoken the way a South African states a loan:
 * "20 years", "20 years 6 months", "1 year 1 month", "6 months".
 *
 * Months, not years, is the input on purpose. A term of 20.5 years is either
 * 246 months or a rounding argument waiting to happen, and this module will
 * not have that argument on the caller's behalf — pass the months.
 *
 * @param months  whole, non-negative
 * @param options {style: 'long' | 'short'}  short gives "20y 6m" for axes
 */
export function formatTerm(months, options = {}) {
  const { style = 'long' } = options;
  if (style !== 'long' && style !== 'short') {
    throw new FormatError(`term style must be 'long' or 'short' (got ${JSON.stringify(style)})`, { style });
  }
  if (!Number.isInteger(months)) {
    throw new FormatError(
      `a term must be a whole number of months (got ${months}); ` +
      `rounding a part-month is the caller's decision, not this formatter's`,
      { months },
    );
  }
  if (months < 0) {
    throw new FormatError(`a term cannot be negative (got ${months} months)`, { months });
  }

  const years = Math.floor(months / 12);
  const rest = months - years * 12;

  if (style === 'short') {
    if (years === 0) return `${rest}m`;
    if (rest === 0) return `${years}y`;
    return `${years}y ${rest}m`;
  }

  const yearPart = `${years} ${years === 1 ? 'year' : 'years'}`;
  const monthPart = `${rest} ${rest === 1 ? 'month' : 'months'}`;
  if (years === 0) return monthPart;
  if (rest === 0) return yearPart;
  return `${yearPart} ${monthPart}`;
}

// ---------------------------------------------------------------------------
// Sentences
// ---------------------------------------------------------------------------

/** "a", "a and b", "a, b and c". No serial comma — South African usage follows UK. */
export function joinList(items, conjunction = 'and') {
  if (!Array.isArray(items) || items.length === 0) {
    throw new FormatError('there is nothing to list', { items });
  }
  const parts = items.map((item, i) => {
    if (typeof item !== 'string' || item === '') {
      throw new FormatError(`list entry ${i} is not text`, { index: i, item });
    }
    return item;
  });
  if (parts.length === 1) return parts[0];
  return `${parts.slice(0, -1).join(', ')} ${conjunction} ${parts[parts.length - 1]}`;
}

const PLACEHOLDER = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;

// Anything brace-shaped, INCLUDING the shapes PLACEHOLDER cannot see: a name
// starting with a digit or an underscore, or an empty pair. Those are invisible
// to both the missing-key check and the substitution pass, so they are copied
// verbatim into the finished card — "You would have {2ndYearTotal} left" is the
// same failure as "You would have undefined left", with different glyphs.
const BRACE_GROUP = /\{[^{}]*\}/g;
const WELL_FORMED_PLACEHOLDER = /^\{[A-Za-z][A-Za-z0-9_]*\}$/;

function requireFillablePlaceholders(template) {
  const malformed = [];
  for (const match of template.matchAll(BRACE_GROUP)) {
    if (!WELL_FORMED_PLACEHOLDER.test(match[0])) malformed.push(match[0]);
  }
  if (malformed.length > 0) {
    throw new FormatError(
      `this result cannot be stated: ${joinList(malformed)} ` +
      `${malformed.length === 1 ? 'is not a placeholder this module can fill' : 'are not placeholders this module can fill'} — ` +
      `a placeholder name starts with a letter and carries only letters, digits and underscores`,
      { malformed },
    );
  }
  // A brace left over once every well-formed group is removed is an unclosed
  // one, and it would print as written.
  if (/[{}]/.test(template.replace(BRACE_GROUP, ''))) {
    throw new FormatError(
      'this result cannot be stated: the template has a brace that is never closed, so part of it would print as written',
      { template },
    );
  }
}

/**
 * Build a result-card sentence from a template and typed values.
 *
 * Every placeholder carries its KIND, so a card can never print a raw double.
 * The three refusals are the point of the whole function:
 *
 *   - a placeholder with no value throws, naming the field. A card that reads
 *     "You would have undefined after 20 years" is worse than no card, because
 *     it still looks like the app answered.
 *   - a value with no placeholder throws too. That is the shape of a renamed
 *     field silently vanishing from the sentence while the sentence still
 *     reads perfectly well without it.
 *   - an unknown kind throws rather than falling back to String(), which is
 *     how "9.250000000000001%" reaches a user.
 *
 * @example
 *   formatSentence('You would have {amount} after {term}.', {
 *     amount: { kind: 'money', value: 1234567.89 },
 *     term:   { kind: 'term',  value: 246 },
 *   })
 */
export function formatSentence(template, values = {}) {
  if (typeof template !== 'string' || template === '') {
    throw new FormatError('a sentence needs a template', { template });
  }
  if (values === null || typeof values !== 'object') {
    throw new FormatError('sentence values must be an object keyed by placeholder name', { values });
  }

  requireFillablePlaceholders(template);

  const needed = [];
  for (const match of template.matchAll(PLACEHOLDER)) {
    if (!needed.includes(match[1])) needed.push(match[1]);
  }
  const supplied = Object.keys(values);

  const missing = needed.filter((k) => !supplied.includes(k));
  if (missing.length > 0) {
    throw new FormatError(
      `this result cannot be stated because ${joinList(missing)} ${missing.length === 1 ? 'is' : 'are'} not known`,
      { missing },
    );
  }
  const unused = supplied.filter((k) => !needed.includes(k));
  if (unused.length > 0) {
    throw new FormatError(
      `the sentence never mentions ${joinList(unused)}, so ${unused.length === 1 ? 'that value' : 'those values'} would be dropped silently`,
      { unused },
    );
  }

  return template.replace(PLACEHOLDER, (_, key) => renderTyped(key, values[key]));
}

function renderTyped(key, spec) {
  if (spec === null || spec === undefined) {
    throw new FormatError(`${key} is not known, so the sentence cannot be stated`, { field: key });
  }
  if (typeof spec !== 'object' || typeof spec.kind !== 'string') {
    throw new FormatError(
      `${key} must be given as {kind, value} so the sentence knows how to state it; ` +
      `a bare value would be printed with whatever shape it happens to have`,
      { field: key, spec },
    );
  }
  const { kind, value, options = {} } = spec;
  if (value === null || value === undefined) {
    throw new FormatError(`${key} is not known, so the sentence cannot be stated`, { field: key, kind });
  }
  switch (kind) {
    case 'money':
      return formatZAR(value, options);
    case 'moneyCents':
      return formatZARCents(value, options);
    case 'compactMoney':
      return formatZARCompact(value, options);
    case 'percent':
      return formatPercent(value, options);
    case 'rate':
      return formatAnnualRate(value, options);
    case 'term':
      return formatTerm(value, options);
    case 'number':
      return formatNumber(value, options);
    case 'text':
      if (typeof value !== 'string' || value === '') {
        throw new FormatError(`${key} was given as text but is not a non-empty string`, { field: key, value });
      }
      return value;
    default:
      throw new FormatError(
        `${key} has kind ${JSON.stringify(kind)}, which this module does not know how to state`,
        { field: key, kind },
      );
  }
}

// Two vocabularies, because two kinds of caller. The first line is this
// module's original contract, which its tests and goldens state against. The
// second is assumptions.js UNITS verbatim. The registry is the only shipped
// source of assumptions, and before these were added the describer refused
// 36 of its 54 sourced records on unit alone. A provenance line that cannot be
// written for half the provenance is not doing its one job.
const ASSUMPTION_UNITS = new Set([
  'ZAR', 'ZAR/month', 'ZAR/year', 'percent', 'rate', 'years', 'months', 'count',
  'rate-per-year', 'fee-per-year', 'withdrawal-rate', 'annual-stdev', 'fraction', 'flag', 'seed',
]);

// The frequency tokens assumptions.js PAYMENT_FREQUENCIES accepts. An unknown
// token is refused, never spelled out as "12 times a year" or similar: a
// withdrawal convention nobody can name is one nobody can check.
const WITHDRAWAL_FREQUENCY_WORDS = new Map([
  ['annual', 'annually'],
  ['semiannual', 'half-yearly'],
  ['quarterly', 'quarterly'],
  ['monthly', 'monthly'],
]);
const TIMING_WORDS = new Map([
  [ADVANCE, 'in advance'],
  [ARREAR, 'in arrears'],
]);

/**
 * State an assumption together with its provenance, in one line.
 *
 * REFUSES an assumption that cannot say where it came from. The house rule is
 * that no number is presented as authoritative unless it carries {value, unit,
 * asOf, sourceUrl}; a formatter that quietly renders the value anyway when the
 * provenance is missing is how that rule stops being true. A missing bracket
 * threshold shown as a bare figure is indistinguishable, on screen, from one
 * somebody checked.
 *
 * `unit` says how to read `value`: 'percent' means 27 is twenty-seven percent,
 * 'rate' means 0.27 is. They are not interchangeable and there is no sniffing.
 */
export function describeAssumption(assumption, options = {}) {
  const { decimals = 2, includeNote = false } = options;
  if (!assumption || typeof assumption !== 'object') {
    throw new FormatError('an assumption must be an object with {value, unit, asOf, sourceUrl}', { assumption });
  }
  const { value, unit, asOf, sourceUrl, confidence, note } = assumption;

  const absent = [];
  if (typeof value !== 'number' || !Number.isFinite(value)) absent.push('a value');
  if (typeof unit !== 'string' || unit === '') absent.push('a unit');
  if (typeof asOf !== 'string' || asOf === '') absent.push('an as-at label');
  if (typeof sourceUrl !== 'string' || sourceUrl === '') absent.push('a source link');
  if (absent.length > 0) {
    throw new FormatError(
      `this assumption cannot be shown as authoritative: it is missing ${joinList(absent)}. ` +
      `An unsourced figure must not be stated as if somebody had checked it`,
      { absent, assumption },
    );
  }
  if (!ASSUMPTION_UNITS.has(unit)) {
    throw new FormatError(
      `unit ${JSON.stringify(unit)} is not one this module can state (${[...ASSUMPTION_UNITS].join(', ')})`,
      { unit },
    );
  }

  let host;
  try {
    const parsed = new URL(sourceUrl);
    // Parsing alone is not enough. "file:///C:/tmp/sars.pdf", "mailto:…",
    // "about:blank" and "urn:isbn:…" all parse and all yield an EMPTY host, so
    // the line rendered as "source: " — a figure stated as authoritative with
    // no source at all, which is precisely what this function refuses to do.
    // A reader has to be able to go and look, so the address must be one that
    // resolves for somebody else too.
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.host === '') {
      throw new Error('no usable web address');
    }
    host = parsed.host;
  } catch {
    throw new FormatError(
      `the source link ${JSON.stringify(sourceUrl)} is not a usable address: ` +
      `it must be an http or https link somebody else can open`,
      { sourceUrl },
    );
  }

  const stated = statedAssumptionValue(assumption, decimals);
  const confidencePart = typeof confidence === 'string' && confidence !== '' ? `, ${confidence} confidence` : '';
  const line = `${stated} (as at ${asOf}, source: ${host}${confidencePart})`;
  if (includeNote && typeof note === 'string' && note !== '') return `${line}. ${note}`;
  return line;
}

// Takes the whole record because two registry units are not self-describing
// from {value, unit}: an annual rate needs its basis and a withdrawal rate its
// convention, and assumptions.js validate() already demands both.
function statedAssumptionValue(assumption, decimals) {
  const { value, unit } = assumption;
  switch (unit) {
    case 'fraction':
      return formatPercent(value, { decimals });
    case 'fee-per-year':
      return `${formatPercent(value, { decimals })} of assets a year`;
    case 'annual-stdev':
      return `${formatPercent(value, { decimals })} standard deviation of annual returns`;
    case 'rate-per-year':
      // Through formatAnnualRate, which is the only function allowed to put an
      // annual rate on screen, and never as a bare percentage.
      return formatAnnualRate(taggedAssumptionRate(assumption), { decimals });
    case 'withdrawal-rate':
      return `${formatPercent(value, { decimals })} of capital a year, ${withdrawalConvention(assumption)}`;
    case 'flag':
      if (value !== 0 && value !== 1) {
        throw new FormatError(`a flag is 0 or 1 (got ${value}); anything else is not a switch`, { value });
      }
      return value === 1 ? 'yes' : 'no';
    case 'seed':
      // An identifier, not a quantity. Grouping it as "20 260 910" would invite
      // reading it as an amount, and rounding it would change which run it names.
      if (!Number.isSafeInteger(value)) {
        throw new FormatError(`a seed must be a whole number (got ${value})`, { value });
      }
      return String(value);
    case 'count':
      if (!Number.isInteger(value)) {
        throw new FormatError(`a count must be whole (got ${value}); rounding it here would state a different count`, { value });
      }
      return formatNumber(value, { decimals: 0 });
    case 'ZAR':
      return formatZAR(value, { decimals });
    case 'ZAR/month':
      return `${formatZAR(value, { decimals })} a month`;
    case 'ZAR/year':
      return `${formatZAR(value, { decimals })} a year`;
    case 'percent':
      return formatPercent(value / 100, { decimals });
    case 'rate':
      return formatPercent(value, { decimals });
    case 'years': {
      if (!Number.isInteger(value)) {
        throw new FormatError(`a term in years must be whole here (got ${value}); state it in months instead`, { value });
      }
      return `${value} ${value === 1 ? 'year' : 'years'}`;
    }
    case 'months':
      return formatTerm(value);
    default:
      // Unreachable while ASSUMPTION_UNITS and this switch agree. It is a
      // refusal rather than a formatNumber fallback so that a unit added to the
      // set without a case here cannot print as a bare figure.
      throw new FormatError(`unit ${JSON.stringify(unit)} has no way to be stated`, { unit });
  }
}

function taggedAssumptionRate({ value, rateBasis, compoundsPerYear }) {
  try {
    if (rateBasis === 'effective') return annualEffective(value);
    if (rateBasis === 'nominal') return annualNominal(value, compoundsPerYear);
  } catch (err) {
    throw new FormatError(`this annual rate cannot be stated: ${err.message}`, { value, rateBasis, compoundsPerYear });
  }
  throw new FormatError(
    `an annual rate must say whether it is effective or nominal (got rateBasis ${JSON.stringify(rateBasis)}); ` +
    `"9% a year" read the wrong way is 38 basis points of somebody's money`,
    { rateBasis },
  );
}

function withdrawalConvention({ convention }) {
  const frequency = convention && WITHDRAWAL_FREQUENCY_WORDS.get(convention.frequency);
  const timing = convention && TIMING_WORDS.get(convention.timing);
  if (!frequency || !timing) {
    throw new FormatError(
      'a withdrawal rate needs a convention naming how often and when it is drawn ' +
      `(got ${JSON.stringify(convention)}); the same 4% is four different incomes without one`,
      { convention },
    );
  }
  return `drawn ${frequency} ${timing}`;
}

// ---------------------------------------------------------------------------
// Permalink encoding
// ---------------------------------------------------------------------------

// A permalink must mean the same thing wherever it is opened. Anything that
// consults locale data is therefore banned here: a link built where the
// decimal is a comma and read where it is a point does not fail, it silently
// means something else. Number::toString is defined by ECMA-262 on the value
// of the double, produces the shortest string that reads back to exactly the
// same double, and knows nothing about locale. That is the whole trick.

/** A number as a stable permalink token. Round-trips exactly through decodeNumber. */
export function encodeNumber(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new FormatError(
      `${value} cannot go into a link: a link must carry a real number, and an absent one must be left out entirely`,
      { value },
    );
  }
  // Object.is distinguishes -0 from 0; String(-0) is "0" already, but being
  // explicit means a later change to this line cannot reintroduce a "-0" token
  // that reads back as a different value under Object.is.
  if (Object.is(value, -0)) return '0';
  return String(value);
}

// Deliberately stricter than Number(): no leading '+', no hex, no Infinity, no
// separators of any kind. A permalink token is machine-written, so anything
// else in there means the link was edited or truncated, and guessing what was
// meant is how a link silently produces a different answer.
const PERMALINK_NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** Read a permalink token back. Throws rather than guessing at a mangled link. */
export function decodeNumber(token) {
  if (typeof token !== 'string' || token === '') {
    throw new FormatError('this link is missing a number where one was expected', { token });
  }
  if (!PERMALINK_NUMBER.test(token)) {
    throw new FormatError(
      `${JSON.stringify(token)} is not a number this link can carry — ` +
      `a link uses a point decimal and no thousands separators, symbols or spaces`,
      { token },
    );
  }
  const value = Number(token);
  if (!Number.isFinite(value)) {
    throw new FormatError(`${JSON.stringify(token)} is out of range for a number`, { token });
  }
  return value;
}
