// Tests for src/lib/format.js.
//
// Three things are being defended here, in order of how expensive they are to
// get wrong:
//
//   1. THE SHAPE IS FIXED. Every string in test/golden/format.json is pinned
//      byte for byte, including the no-break spaces. If ICU changes its en-ZA
//      data under us, or a runtime ships without it, these go red rather than
//      the rendered output quietly changing on somebody else's machine.
//   2. THE FALLBACK IS REAL. The check that decides between ICU and the manual
//      formatter is pointed at locales it MUST reject, because a guard nobody
//      has seen fail is an assertion, not a guard.
//   3. THE REFUSALS FIRE. A card that prints "undefined" still looks like an
//      answer, so the sentence builder and the assumption formatter are tested
//      on what they refuse at least as hard as on what they produce.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as F from '../src/lib/format.js';
import { parseAmount, roundMoney, toCents, fromCents, MAX_SAFE_CENTS } from '../src/lib/money.js';
import { annualEffective, annualNominal, perPeriod } from '../src/lib/rates.js';
import { ASSUMPTIONS, UNITS, PAYMENT_FREQUENCIES } from '../src/lib/assumptions.js';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const GOLDEN = JSON.parse(readFileSync(new URL('./golden/format.json', import.meta.url), 'utf8'));

// ---------------------------------------------------------------------------
// Golden cases
// ---------------------------------------------------------------------------

// Tagged rates cannot be written as JSON literals without smuggling rates.js's
// internal shape into the golden file, so the file names the constructor and
// the runner builds it. If the tag shape ever changes, the goldens follow.
function hydrate(value) {
  if (Array.isArray(value)) return value.map(hydrate);
  if (value && typeof value === 'object') {
    if (Array.isArray(value.$annualEffective)) return annualEffective(...value.$annualEffective);
    if (Array.isArray(value.$annualNominal)) return annualNominal(...value.$annualNominal);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = hydrate(v);
    return out;
  }
  return value;
}

// House rule: a golden whose source is our own output is a snapshot of a bug.
const SELF_REFERENTIAL = /our output|this code|the app|observed/i;

test('golden file is well formed and every case cites a source outside this repository', () => {
  assert.ok(GOLDEN.length > 0, 'the golden file is empty');
  const ids = new Set();
  for (const c of GOLDEN) {
    for (const field of ['id', 'fn', 'expect', 'unit', 'source', 'note']) {
      assert.ok(c[field] !== undefined, `${c.id ?? '(no id)'} is missing ${field}`);
    }
    assert.ok(Array.isArray(c.args), `${c.id}: args must be an array`);
    assert.equal(typeof c.tol, 'number', `${c.id}: tol must be a number`);
    assert.ok(!ids.has(c.id), `duplicate golden id ${c.id}`);
    ids.add(c.id);
    assert.ok(
      !SELF_REFERENTIAL.test(c.source),
      `${c.id}: source is self-referential (${JSON.stringify(c.source)}) — a golden derived from running this library proves nothing`,
    );
    assert.equal(typeof F[c.fn], 'function', `${c.id}: ${c.fn} is not exported`);
  }
});

for (const c of GOLDEN) {
  test(`golden: ${c.id}`, () => {
    const got = F[c.fn](...hydrate(c.args));
    if (c.unit === 'number') {
      assert.equal(typeof got, 'number', `${c.id}: expected a number`);
      assert.ok(Math.abs(got - c.expect) <= c.tol, `${c.id}: ${got} is not within ${c.tol} of ${c.expect}`);
    } else {
      assert.equal(got, c.expect, `${c.id}: ${JSON.stringify(got)} !== ${JSON.stringify(c.expect)}`);
    }
  });
}

test('every public formatter has a worked example', () => {
  // These four are not formatters: they report on the runtime rather than
  // producing a figure, so their expected value is environment-dependent and
  // they are covered by the dedicated checks below instead.
  const notFormatters = new Set(['FormatError', 'checkIntlCurrency', 'checkIntlDecimal', 'formatterDiagnostics', 'formatZARManual']);
  const covered = new Set(GOLDEN.map((c) => c.fn));
  const uncovered = Object.entries(F)
    .filter(([name, value]) => typeof value === 'function' && !notFormatters.has(name) && !covered.has(name))
    .map(([name]) => name);
  assert.deepEqual(uncovered, [], `these exported functions have no worked example: ${uncovered.join(', ')}`);
});

// ---------------------------------------------------------------------------
// Purity
// ---------------------------------------------------------------------------

test('the module touches nothing outside itself', () => {
  const src = readFileSync(new URL('../src/lib/format.js', import.meta.url), 'utf8');
  // Assembled rather than written out so this test does not itself trip a
  // repository-wide scan for the same tokens.
  const banned = ['docu' + 'ment', 'win' + 'dow', 'local' + 'Storage', 'fe' + 'tch', 'new ' + 'Date', 'Math.' + 'random'];
  for (const token of banned) {
    assert.ok(!src.includes(token), `src/lib/format.js contains ${token}`);
  }
  assert.ok(!/\bDate\b/.test(src), 'src/lib/format.js refers to the clock');
});

// ---------------------------------------------------------------------------
// The ICU check, and the fallback it guards
// ---------------------------------------------------------------------------

test('the ICU check rejects every locale that is not the South African shape', () => {
  // If this passed for en-US the check would be decorative: en-US renders ZAR
  // as "ZAR 1,234.50", which is the exact failure a stripped ICU build causes.
  //
  // af-NA is deliberately NOT in this list: Afrikaans as written in Namibia
  // produces the identical shape, and the check accepts it. That is correct —
  // the check is about the shape, not about the locale tag — but it means the
  // list has to be locales whose shape genuinely differs, or the guard would
  // be testing the wrong thing.
  for (const locale of ['en-US', 'en-GB', 'de-DE', 'fr-FR', 'ja-JP']) {
    const probe = F.checkIntlCurrency(locale);
    assert.equal(probe.ok, false, `${locale} was accepted as the South African shape`);
    assert.match(probe.reason, /does not match the South African shape|threw|no Intl/);
  }
});

test('the ICU check reports which value disagreed, not just that something did', () => {
  const probe = F.checkIntlCurrency('en-US');
  assert.equal(typeof probe.got, 'string');
  assert.equal(typeof probe.want, 'string');
  assert.notEqual(probe.got, probe.want);
});

test('diagnostics say which path produced the strings', () => {
  const d = F.formatterDiagnostics();
  for (const part of [d.currency, d.decimal]) {
    assert.ok(part.mode === 'intl' || part.mode === 'manual');
    if (part.mode === 'manual') {
      // A fallback is allowed. A silent one is not.
      assert.equal(typeof part.reason, 'string');
      assert.ok(part.reason.length > 0);
    }
  }
});

test('the ICU path and the manual path agree byte for byte across the whole range', () => {
  const values = [];
  for (let i = 0; i < 400; i++) values.push(i * 7919.13);
  for (let i = 0; i < 200; i++) values.push(-i * 1234.567);
  values.push(0, -0, 0.004, 0.005, 0.01, 999.995, 1e6 - 0.005, 12345678901.23);
  for (const v of values) {
    for (const decimals of [0, 2]) {
      assert.equal(
        F.formatZAR(v, { decimals }),
        F.formatZARManual(v, { decimals }),
        `paths disagree at ${v} to ${decimals} decimals`,
      );
    }
  }
});

test('with no ICU at all, the fallback still produces the canonical shape', () => {
  // The failure this module exists to prevent, reproduced rather than argued
  // about: a runtime with no locale data. It has to happen in a child process,
  // because the check memoises and removing Intl here would poison every test
  // after this one.
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', [
      "globalThis.Intl = undefined;",
      "const F = await import(process.env.FORMAT_MODULE_URL);",
      "const d = F.formatterDiagnostics();",
      "if (d.currency.mode !== 'manual' || d.decimal.mode !== 'manual') throw new Error('still on the ICU path: ' + JSON.stringify(d));",
      "process.stdout.write(JSON.stringify([F.formatZAR(1234567.891), F.formatZAR(-5), F.formatPercent(0.0925), F.formatNumber(1234567), d.currency.reason]));",
    ].join('\n')],
    { env: { ...process.env, FORMAT_MODULE_URL: new URL('../src/lib/format.js', import.meta.url).href }, encoding: 'utf8' },
  );
  assert.equal(child.status, 0, `child process failed: ${child.stderr}`);
  const [exact, negative, percent, plain, reason] = JSON.parse(child.stdout);
  assert.equal(exact, 'R 1 234 567,89');
  assert.equal(negative, '-R 5,00');
  assert.equal(percent, '9,25%');
  assert.equal(plain, '1 234 567');
  assert.match(reason, /no Intl\.NumberFormat/);
});

test('the canonical separators are the no-break kind, not ASCII spaces', () => {
  assert.equal(F.ZA_GROUP_SEPARATOR, '\u00A0');
  assert.equal(F.ZA_CURRENCY_GAP, '\u00A0');
  const s = F.formatZAR(1234.5);
  assert.ok(!s.includes(' '), 'an ASCII space crept into a currency figure — it would wrap mid-amount');
  assert.equal(s, 'R\u00A01\u00A0234,50');
});

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

test('rounding follows the shared money policy, not ICU', () => {
  // 1.005, 2.675 and 8.045 are the standard binary-float traps: each is stored
  // just BELOW the half, so any formatter that rounds the double rounds down.
  assert.equal(F.formatZAR(1.005), 'R\u00A01,01');
  assert.equal(F.formatZAR(2.675), 'R\u00A02,68');
  assert.equal(F.formatZAR(8.045), 'R\u00A08,05');
  assert.equal(F.formatZAR(-1.005), '-R\u00A01,01', 'rounding must be symmetric about zero');
});

test('a negative that rounds to nothing does not print as minus zero', () => {
  assert.equal(F.formatZAR(-0.001), 'R\u00A00,00');
  assert.equal(F.formatZAR(-0), 'R\u00A00,00');
});

test('sign display modes', () => {
  assert.equal(F.formatZAR(500, { signDisplay: 'always' }), '+R\u00A0500,00');
  assert.equal(F.formatZAR(0, { signDisplay: 'always' }), '+R\u00A00,00');
  assert.equal(F.formatZAR(0, { signDisplay: 'exceptZero' }), 'R\u00A00,00');
  assert.equal(F.formatZAR(500, { signDisplay: 'exceptZero' }), '+R\u00A0500,00');
  assert.equal(F.formatZAR(-500, { signDisplay: 'never' }), 'R\u00A0500,00');
  assert.throws(() => F.formatZAR(1, { signDisplay: 'brackets' }), F.FormatError);
});

test('cents in, cents out, with nothing rounded on the way', () => {
  for (const cents of [0, 1, -1, 99, 100, 123456789, -987654321]) {
    assert.equal(F.formatZARCents(cents), F.formatZAR(fromCents(cents)));
  }
});

test('a fractional cent is refused rather than rounded behind the caller', () => {
  assert.throws(() => F.formatZARCents(12.5), (err) => {
    assert.ok(err instanceof F.FormatError);
    assert.match(err.message, /whole number of cents/);
    return true;
  });
});

test('an amount past the exact-cent range is refused rather than shown approximately', () => {
  assert.throws(() => F.formatZAR(F.MAX_DISPLAY_RANDS * 2), F.FormatError);
  assert.throws(() => F.formatZAR(Number.POSITIVE_INFINITY), F.FormatError);
  assert.throws(() => F.formatZAR(Number.NaN), F.FormatError);
  assert.throws(() => F.formatZAR('1234'), F.FormatError);
});

test('decimals are bounded and whole', () => {
  assert.throws(() => F.formatZAR(1, { decimals: -1 }), F.FormatError);
  assert.throws(() => F.formatZAR(1, { decimals: 2.5 }), F.FormatError);
  assert.throws(() => F.formatZAR(1, { decimals: 12 }), F.FormatError);
});

// ---------------------------------------------------------------------------
// The paste-back trap
// ---------------------------------------------------------------------------

test('the input shape round-trips through the shared amount parser', () => {
  for (let i = 0; i < 500; i++) {
    const v = i * 2531.777;
    assert.equal(parseAmount(F.formatForInput(v)), roundMoney(v, 2), `round trip failed at ${v}`);
  }
  assert.equal(parseAmount(F.formatForInput(-1234.5)), -1234.5);
});

test('PINNED HAZARD: the display shape does NOT round-trip through the amount parser', () => {
  // This is not a wish, it is the current contract of money.js parseAmount(),
  // which strips commas as thousands separators. en-ZA writes the decimal as a
  // comma, so a displayed figure pasted back reads a hundred times too large.
  // money.js is foundation and not ours to change, so the fact is pinned here:
  // if somebody later fixes the parser, this test fails loudly and points at
  // formatForInput(), which exists only because of this.
  assert.equal(F.formatZAR(1234.5), 'R\u00A01\u00A0234,50');
  assert.equal(parseAmount(F.formatZAR(1234.5)), 123450);
  assert.notEqual(parseAmount(F.formatZAR(1234.5)), 1234.5);
});

// ---------------------------------------------------------------------------
// Compact
// ---------------------------------------------------------------------------

test('compact labels never fall back to exponent notation', () => {
  for (let e = -3; e <= 12; e++) {
    for (const m of [1, 1.5, 3.3333, 9.99]) {
      const label = F.formatZARCompact(m * 10 ** e);
      assert.ok(!/[eE]/.test(label), `exponent notation leaked into ${label}`);
      assert.match(label, /^-?R\d+(\.\d+)?(k|m|bn|tn)?$/, `unexpected compact shape ${label}`);
    }
  }
});

test('compact rounding promotes rather than printing a four-digit mantissa', () => {
  assert.equal(F.formatZARCompact(999999), 'R1m');
  assert.equal(F.formatZARCompact(999999999), 'R1bn');
  assert.equal(F.formatZARCompact(999.9), 'R1k');
});

test('compact can be asked for the ZA decimal comma when a surface wants consistency', () => {
  assert.equal(F.formatZARCompact(1200000, { decimalMark: ',' }), 'R1,2m');
  assert.throws(() => F.formatZARCompact(1200000, { decimalMark: ' ' }), F.FormatError);
});

test('compact significant digits are honoured and bounded', () => {
  assert.equal(F.formatZARCompact(1234567, { significantDigits: 1 }), 'R1m');
  assert.equal(F.formatZARCompact(1234567, { significantDigits: 4 }), 'R1.235m');
  assert.throws(() => F.formatZARCompact(1, { significantDigits: 0 }), F.FormatError);
});

test('a compact label rounds to something very close to the amount it stands for', () => {
  // An axis label may be approximate, but not misleading: three significant
  // figures is at worst a 0.5% statement about the value.
  for (const v of [1234.5, 45678, 987654321, 1.5e12, 250]) {
    const label = F.formatZARCompact(v);
    const digits = Number(label.replace(/^-?R/, '').replace(/(k|m|bn|tn)$/, ''));
    const suffix = label.match(/(k|m|bn|tn)$/)?.[1];
    const scale = { k: 1e3, m: 1e6, bn: 1e9, tn: 1e12 }[suffix] ?? 1;
    assert.ok(Math.abs(digits * scale - v) / v < 0.005, `${label} misstates ${v}`);
  }
});

// ---------------------------------------------------------------------------
// Rates
// ---------------------------------------------------------------------------

test('a percentage is built from a rate, never from a percentage', () => {
  assert.equal(F.formatPercent(0.09), '9,00%');
  assert.equal(F.formatPercent(9), '900,00%', 'passing 9 must mean 900%, not 9% — no sniffing');
  assert.equal(F.formatPercent(-0.0125), '-1,25%');
  assert.equal(F.formatPercent(0.075, { decimals: 0 }), '8%');
});

test('the monthly equivalent of an annual rate renders at enough precision to differ', () => {
  const effective = perPeriod(annualEffective(0.09), 12);
  const nominal = perPeriod(annualNominal(0.09, 12), 12);
  // The i/12 trap made visible: these are the same "9% a year" and they are
  // not the same monthly rate. At two decimals they would both read "0,72%".
  assert.equal(F.formatPercent(effective, { decimals: 4 }), '0,7207%');
  assert.equal(F.formatPercent(nominal, { decimals: 4 }), '0,7500%');
});

test('an annual rate cannot be shown without its basis', () => {
  assert.throws(() => F.formatAnnualRate(0.09), (err) => {
    assert.ok(err instanceof F.FormatError);
    assert.match(err.message, /tagged rate/);
    return true;
  });
  assert.equal(F.formatAnnualRate(annualEffective(0.09)), '9,00% effective annual');
  assert.equal(
    F.formatAnnualRate(annualNominal(0.09, 4)),
    '9,00% nominal annual, compounded quarterly (9,31% effective)',
  );
  assert.equal(
    F.formatAnnualRate(annualNominal(0.09, 12), { showEffective: false }),
    '9,00% nominal annual, compounded monthly',
  );
  assert.equal(
    F.formatAnnualRate(annualNominal(0.09, 3)),
    '9,00% nominal annual, compounded 3 times a year (9,27% effective)',
  );
});

// ---------------------------------------------------------------------------
// Term
// ---------------------------------------------------------------------------

test('a term decomposes into years and months for every month up to fifty years', () => {
  for (let m = 0; m <= 600; m++) {
    const long = F.formatTerm(m);
    const years = Math.floor(m / 12);
    const rest = m % 12;
    const expected =
      years === 0
        ? `${rest} ${rest === 1 ? 'month' : 'months'}`
        : rest === 0
          ? `${years} ${years === 1 ? 'year' : 'years'}`
          : `${years} ${years === 1 ? 'year' : 'years'} ${rest} ${rest === 1 ? 'month' : 'months'}`;
    assert.equal(long, expected, `term of ${m} months`);
  }
});

test('a part-month term is refused rather than rounded', () => {
  assert.throws(() => F.formatTerm(246.5), (err) => {
    assert.match(err.message, /whole number of months/);
    return true;
  });
  assert.throws(() => F.formatTerm(-1), F.FormatError);
  assert.throws(() => F.formatTerm(12, { style: 'terse' }), F.FormatError);
});

// ---------------------------------------------------------------------------
// Sentences
// ---------------------------------------------------------------------------

test('a sentence states typed values', () => {
  const s = F.formatSentence(
    'Contributing {pmt} a month for {term} at {rate} leaves you with {fv}.',
    {
      pmt: { kind: 'moneyCents', value: 500000 },
      term: { kind: 'term', value: 240 },
      rate: { kind: 'rate', value: annualEffective(0.09) },
      fv: { kind: 'compactMoney', value: 3348000 },
    },
  );
  assert.equal(
    s,
    'Contributing R\u00A05\u00A0000,00 a month for 20 years at 9,00% effective annual leaves you with R3.35m.',
  );
});

test('a sentence refuses to state a value it was not given', () => {
  assert.throws(
    () => F.formatSentence('You would have {amount} after {term}.', { amount: { kind: 'money', value: 1 } }),
    (err) => {
      assert.ok(err instanceof F.FormatError);
      assert.match(err.message, /term is not known/);
      assert.deepEqual(err.detail.missing, ['term']);
      return true;
    },
  );
});

test('a sentence refuses to drop a value it was given', () => {
  // This is the shape of a renamed field vanishing from a card while the card
  // still reads perfectly well without it.
  assert.throws(
    () => F.formatSentence('You would have {amount}.', {
      amount: { kind: 'money', value: 1 },
      afterTax: { kind: 'money', value: 0.8 },
    }),
    (err) => {
      assert.match(err.message, /never mentions afterTax/);
      return true;
    },
  );
});

test('a sentence refuses a null, an untyped value, and an unknown kind', () => {
  const t = 'It is {x}.';
  assert.throws(() => F.formatSentence(t, { x: null }), /not known/);
  assert.throws(() => F.formatSentence(t, { x: { kind: 'money', value: null } }), /not known/);
  assert.throws(() => F.formatSentence(t, { x: 1234.5 }), /kind, value/);
  assert.throws(() => F.formatSentence(t, { x: { kind: 'furlongs', value: 1 } }), /does not know how to state/);
  assert.throws(() => F.formatSentence(t, { x: { kind: 'text', value: '' } }), /non-empty string/);
});

test('no sentence can contain the words a broken card would show', () => {
  const s = F.formatSentence('You would have {amount}.', { amount: { kind: 'money', value: 0 } });
  assert.ok(!/undefined|NaN|\[object/.test(s));
});

test('lists read as English', () => {
  assert.equal(F.joinList(['fees']), 'fees');
  assert.equal(F.joinList(['fees', 'tax']), 'fees and tax');
  assert.equal(F.joinList(['fees', 'tax'], 'or'), 'fees or tax');
  assert.throws(() => F.joinList([]), F.FormatError);
  assert.throws(() => F.joinList(['fees', 7]), F.FormatError);
});

// ---------------------------------------------------------------------------
// Assumptions
// ---------------------------------------------------------------------------

const SOUND_ASSUMPTION = {
  value: 100000,
  unit: 'ZAR/year',
  asOf: '2026-03-01',
  sourceUrl: 'https://example.org/basis',
  confidence: 'low',
  note: 'Illustrative only.',
};

test('an assumption is stated with its provenance', () => {
  assert.equal(
    F.describeAssumption(SOUND_ASSUMPTION),
    'R\u00A0100\u00A0000,00 a year (as at 2026-03-01, source: example.org, low confidence)',
  );
  assert.equal(
    F.describeAssumption(SOUND_ASSUMPTION, { includeNote: true }),
    'R\u00A0100\u00A0000,00 a year (as at 2026-03-01, source: example.org, low confidence). Illustrative only.',
  );
});

test('an assumption with no provenance is refused, not shown bare', () => {
  for (const absent of ['asOf', 'sourceUrl', 'unit', 'value']) {
    const broken = { ...SOUND_ASSUMPTION };
    delete broken[absent];
    assert.throws(() => F.describeAssumption(broken), (err) => {
      assert.ok(err instanceof F.FormatError);
      assert.match(err.message, /must not be stated as if somebody had checked it/);
      return true;
    }, `a missing ${absent} was rendered anyway`);
  }
});

test('the two percentage units are not interchangeable', () => {
  const base = { asOf: '2026-03-01', sourceUrl: 'https://example.org/basis' };
  assert.equal(F.describeAssumption({ ...base, value: 27, unit: 'percent' }), '27,00% (as at 2026-03-01, source: example.org)');
  assert.equal(F.describeAssumption({ ...base, value: 0.27, unit: 'rate' }), '27,00% (as at 2026-03-01, source: example.org)');
  // The mix-up this prevents: 27 read as a rate would be 2 700%.
  assert.equal(F.describeAssumption({ ...base, value: 27, unit: 'rate' }), '2\u00A0700,00% (as at 2026-03-01, source: example.org)');
});

test('an unusable source link is refused', () => {
  assert.throws(
    () => F.describeAssumption({ ...SOUND_ASSUMPTION, sourceUrl: 'sars website' }),
    /not a usable address/,
  );
});

test('an unknown unit is refused rather than printed bare', () => {
  assert.throws(() => F.describeAssumption({ ...SOUND_ASSUMPTION, unit: 'bananas' }), /not one this module can state/);
});

// ---------------------------------------------------------------------------
// Permalinks
// ---------------------------------------------------------------------------

test('a permalink number carries no locale in it', () => {
  const values = [0, 1, -1, 0.1, 1 / 3, 1234567.89, -0.000125, 9e15, 1e-7, Math.PI];
  for (const v of values) {
    const token = F.encodeNumber(v);
    assert.ok(!token.includes(','), `${token} carries a comma, which means something else elsewhere`);
    assert.ok(!token.includes('\u00A0'), `${token} carries a no-break space`);
    assert.ok(!token.includes(' '), `${token} carries a space`);
    assert.equal(F.decodeNumber(token), v, `${v} did not survive the round trip`);
  }
});

test('a permalink number round-trips exactly, including the awkward ones', () => {
  let x = 1;
  for (let i = 0; i < 200; i++) {
    x = x * 1.0072073 + 0.37;
    assert.equal(F.decodeNumber(F.encodeNumber(x)), x);
  }
  assert.ok(Object.is(F.decodeNumber(F.encodeNumber(-0)), 0), 'minus zero must normalise, not persist');
});

test('a permalink refuses what it cannot read rather than guessing', () => {
  for (const bad of ['1,5', '1 234', 'R5', '+5', '0x10', 'Infinity', 'NaN', '', '5.', '1e', 'null']) {
    assert.throws(() => F.decodeNumber(bad), F.FormatError, `${JSON.stringify(bad)} was accepted`);
  }
  assert.throws(() => F.decodeNumber(5), F.FormatError);
  assert.throws(() => F.encodeNumber(Number.NaN), F.FormatError);
  assert.throws(() => F.encodeNumber(Number.POSITIVE_INFINITY), F.FormatError);
  assert.throws(() => F.encodeNumber(undefined), F.FormatError);
});

test('a permalink number is not the display shape and never becomes it', () => {
  // The failure this guards: somebody reaches for a formatter because the
  // token "looks ugly" in the address bar. Either display shape in a link
  // means the link stops meaning the same thing in another locale.
  assert.equal(F.encodeNumber(1234567.89), '1234567.89');
  assert.notEqual(F.encodeNumber(1234567.89), F.formatZAR(1234567.89));
  assert.notEqual(F.encodeNumber(1234567.89), F.formatZARCompact(1234567.89));
  // The input shape coincides with the link shape at two decimals — both are
  // plain and point-decimal — but it is not the same function: it rounds, and
  // a link must not.
  assert.equal(F.formatForInput(1234567.891), '1234567.89');
  assert.equal(F.encodeNumber(1234567.891), '1234567.891');
});

// ---------------------------------------------------------------------------
// Whole-schedule reconciliation, as far as formatting is involved
// ---------------------------------------------------------------------------

test('formatted rows still add up to the formatted total', () => {
  // Formatting must not be where a schedule stops reconciling. Rows are
  // formatted from integer cents, so the sum of the cents and the cents of the
  // sum are the same figure and the strings agree.
  const rowsCents = [123456, 7, 999999, -45, 1, 250000];
  const totalCents = rowsCents.reduce((a, b) => a + b, 0);
  const reparsed = rowsCents.map((c) => toCents(parseAmount(F.formatForInput(fromCents(c)))));
  assert.deepEqual(reparsed, rowsCents);
  assert.equal(reparsed.reduce((a, b) => a + b, 0), totalCents);
  assert.equal(F.formatZARCents(totalCents), F.formatZAR(fromCents(totalCents)));
});

test('the test directory the goldens live in is the one being read', () => {
  // Cheap guard against a golden file that silently is not there: an empty
  // array would make every golden test vacuously pass.
  assert.ok(HERE.endsWith('test/') || HERE.endsWith('test\\'), `unexpected test root ${HERE}`);
  assert.ok(GOLDEN.length >= 25, `only ${GOLDEN.length} goldens loaded`);
});

// ---------------------------------------------------------------------------
// REGRESSIONS
//
// Everything below failed against the code as it stood before the review. They
// are grouped by the defect they pin rather than by function, because each one
// is a claim the module made about itself that was not true.
// ---------------------------------------------------------------------------

test('REGRESSION: the exactness ceiling scales with the decimals, it is not MAX_DISPLAY_RANDS', () => {
  // roundMoney() pre-rounds value*10^decimals to fifteen significant digits, so
  // the honest limit is 1e15/10^decimals — R10tn at two decimals, R1bn at six.
  // The old guard was a flat MAX_DISPLAY_RANDS (~R90tn) and every one of these
  // returned a string with the wrong digits in it.
  assert.throws(() => F.formatZAR(12345678901234.56), F.FormatError);          // read ...234,60
  assert.throws(() => F.formatZAR(10000000000000.99), F.FormatError);          // read ...001,00
  assert.throws(() => F.formatForInput(12345678901234.56), F.FormatError);     // read ...234.60
  assert.throws(() => F.formatZAR(1234567890.123456, { decimals: 6 }), F.FormatError);
  // Just below each limit the figure is still stated, so the guard has not
  // simply been turned into a refusal for everything large.
  assert.equal(F.formatZAR(9999999999999.99), 'R\u00A09\u00A0999\u00A0999\u00A0999\u00A0999,99');
  assert.equal(F.formatZAR(999999999.123456, { decimals: 6 }), 'R\u00A0999\u00A0999\u00A0999,123456');
});

test('REGRESSION: an amount is either stated exactly or refused, never quietly misstated', () => {
  // toFixed is defined by ECMA-262 on the exact value of the double, so it is
  // an independent statement of what the digits ARE. Half-way values are left
  // out on purpose: 1.005 is where the house rounding policy and toFixed are
  // MEANT to disagree (trap 1), and that is pinned elsewhere. So is every value
  // in the double-rounding band of TRAP 3 (b). "Never misstated" means no digit
  // the input carries moves. It does not mean agreement with toFixed on every
  // double; the house-policy test below pins where the two part company.
  const cases = [
    [12345678901234.56, 2], [10000000000000.99, 2], [9999999999999.99, 2], [1234.5, 2],
    [1000000000.1234567, 6], [999999999.1234567, 6], [1234567890.1234567, 6],
    [123456789012.3456, 3], [0.01, 2],
  ];
  for (const [v, decimals] of cases) {
    let got;
    try {
      got = F.formatForInput(v, { decimals });
    } catch (err) {
      assert.ok(err instanceof F.FormatError, `${v} at ${decimals} dp failed with ${err}`);
      continue;
    }
    assert.equal(got, v.toFixed(decimals), `${v} at ${decimals} decimals came out misstated`);
  }
});

test('REGRESSION: integer cents never pass through a double, so the whole advertised range is exact', () => {
  // The docstring says "cents are already exact, so nothing is rounded and
  // nothing can drift". It used to route through fromCents() and roundMoney(),
  // and both of those lose a cent at the top of the range.
  assert.equal(F.formatZARCents(1000000000000001), 'R\u00A010\u00A0000\u00A0000\u00A0000\u00A0000,01');
  assert.equal(F.formatZARCents(MAX_SAFE_CENTS), 'R\u00A090\u00A0071\u00A0992\u00A0547\u00A0409,91');
  assert.equal(F.formatZARCents(-MAX_SAFE_CENTS), '-R\u00A090\u00A0071\u00A0992\u00A0547\u00A0409,91');
  assert.throws(() => F.formatZARCents(MAX_SAFE_CENTS + 1), F.FormatError);
});

test('REGRESSION: the integer-cent path agrees with the rands path everywhere the rands path is exact', () => {
  // The two are now different code, so this is what stops them drifting apart.
  for (let i = -2000; i < 8000; i++) {
    const cents = i * 7919 + 3;
    for (const decimals of [0, 1, 2, 3]) {
      assert.equal(
        F.formatZARCents(cents, { decimals }),
        F.formatZAR(cents / 100, { decimals }),
        `cents path and rands path disagree at ${cents} cents to ${decimals} decimals`,
      );
    }
  }
  // Including the sub-unit rounding and the minus-zero normalisation.
  assert.equal(F.formatZARCents(-4, { decimals: 0 }), 'R\u00A00');
  assert.equal(F.formatZARCents(-4, { decimals: 0 }), F.formatZAR(-0.04, { decimals: 0 }));
  assert.equal(F.formatZARCents(50, { decimals: 0 }), 'R\u00A01', 'half a rand rounds away from zero');
  assert.equal(F.formatZARCents(-50, { decimals: 0 }), '-R\u00A01', 'and symmetrically below zero');
  assert.equal(F.formatZARCents(500000, { signDisplay: 'always' }), '+R\u00A05\u00A0000,00');
  assert.throws(() => F.formatZARCents(1, { signDisplay: 'brackets' }), F.FormatError);
  assert.throws(() => F.formatZARCents(1, { decimals: 9 }), F.FormatError);
});

test('REGRESSION: the too-large guard on a plain number knows how many decimals it was asked for', () => {
  assert.throws(() => F.formatNumber(1000000000.1234567, { decimals: 6 }), F.FormatError); // read ...,123460
  assert.equal(F.formatNumber(999999999.1234567, { decimals: 6 }), '999\u00A0999\u00A0999,123457');
  assert.throws(() => F.formatNumber(1e14, { decimals: 2 }), F.FormatError);
  assert.equal(F.formatNumber(1234567), '1\u00A0234\u00A0567', 'ordinary counts are untouched');
  // The boundary itself is stated rather than refused, deliberately: a power of
  // ten needs one significant digit, so the pre-round cannot move it. The first
  // value past it is the one that would be misstated.
  assert.equal(F.formatNumber(1e15), '1\u00A0000\u00A0000\u00A0000\u00A0000\u00A0000');
  assert.throws(() => F.formatNumber(1e15 + 1), F.FormatError);
  // MAX_DISPLAY_RANDS is R90 071 992 547 409,91. Rounding it to whole rands
  // through roundMoney is refused, because its cents fall past the fifteen
  // digits the pre-round keeps (see the whole-cent regression below). The
  // integer path states the same amount exactly, rounded up.
  assert.throws(() => F.formatZAR(F.MAX_DISPLAY_RANDS, { decimals: 0 }), F.FormatError);
  assert.equal(F.formatZARCents(MAX_SAFE_CENTS, { decimals: 0 }), 'R\u00A090\u00A0071\u00A0992\u00A0547\u00A0410');
});

test('REGRESSION: a percentage has a magnitude guard like every other formatter', () => {
  // formatPercent was the only numeric formatter with no upper bound at all,
  // which is how a value reached toFixed and its exponent notation.
  assert.throws(() => F.formatPercent(1e19), F.FormatError);
  assert.throws(() => F.formatPercent(1e20), F.FormatError);
  assert.throws(() => F.formatPercent(1e11, { decimals: 4 }), F.FormatError);
  // A rate that is merely absurd rather than unstateable still renders: the
  // guard is about exactness, not about plausibility.
  assert.equal(F.formatPercent(27), '2\u00A0700,00%');
  assert.equal(F.formatPercent(0.0925), '9,25%');
});

test('REGRESSION: with no ICU the percentage path refuses exactly what the ICU path refuses', () => {
  // The module's headline claim is that the two paths cannot produce different
  // shapes. Before the fix the ICU path printed a zero-padded number for
  // formatPercent(1e20) while the manual path printed "1e +22%" — a no-break
  // space inserted inside an exponent, which is not a number at all.
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', [
      "globalThis.Intl = undefined;",
      "const F = await import(process.env.FORMAT_MODULE_URL);",
      "const out = {};",
      "for (const v of [1e19, 1e20, 1e300]) {",
      "  try { out[String(v)] = F.formatPercent(v); } catch (err) { out[String(v)] = err.name; }",
      "}",
      "out.ordinary = F.formatPercent(0.0925);",
      "process.stdout.write(JSON.stringify(out));",
    ].join('\n')],
    { env: { ...process.env, FORMAT_MODULE_URL: new URL('../src/lib/format.js', import.meta.url).href }, encoding: 'utf8' },
  );
  assert.equal(child.status, 0, `child process failed: ${child.stderr}`);
  const out = JSON.parse(child.stdout);
  for (const v of [1e19, 1e20, 1e300]) {
    assert.equal(out[String(v)], 'FormatError', `the manual path stated ${v} instead of refusing it`);
    assert.throws(() => F.formatPercent(v), F.FormatError, `the ICU path stated ${v}`);
  }
  assert.equal(out.ordinary, '9,25%');
});

test('REGRESSION: a source link with no host is not a source', () => {
  // Each of these parses as a URL and yields host === '', so the line used to
  // read "(as at 2026-03-01, source: )" — a figure stated as authoritative with
  // a literally empty provenance, which is the one thing this function exists
  // to refuse. The plausible one is "file:///…": a downloaded SARS PDF.
  for (const sourceUrl of [
    'file:///C:/tmp/sars.pdf',
    'mailto:someone@example.org',
    'about:blank',
    'urn:isbn:0451450523',
    'javascript:alert(1)',
  ]) {
    assert.throws(
      () => F.describeAssumption({ ...SOUND_ASSUMPTION, sourceUrl }),
      (err) => {
        assert.ok(err instanceof F.FormatError);
        assert.match(err.message, /not a usable address/);
        return true;
      },
      `${sourceUrl} was rendered as if somebody had checked it`,
    );
  }
  // A link a reader can actually open still works, over either web scheme.
  assert.match(
    F.describeAssumption({ ...SOUND_ASSUMPTION, sourceUrl: 'http://example.org/basis' }),
    /source: example\.org/,
  );
});

test('REGRESSION: the compact label refuses and honours signDisplay on its zero branch too', () => {
  // The sub-half-cent early return skipped signPrefix entirely, so an unknown
  // mode was accepted and ignored, and a requested sign was dropped: a signed
  // axis lost the plus on its zero tick while every other tick carried one.
  assert.throws(() => F.formatZARCompact(0, { signDisplay: 'brackets' }), F.FormatError);
  assert.throws(() => F.formatZARCompact(0.004, { signDisplay: 'brackets' }), F.FormatError);
  assert.throws(() => F.formatZARCompact(1200000, { signDisplay: 'brackets' }), F.FormatError);
  assert.equal(F.formatZARCompact(0, { signDisplay: 'always' }), '+R0');
  assert.equal(F.formatZARCompact(0.004, { signDisplay: 'always' }), '+R0');
  assert.equal(F.formatZARCompact(0, { signDisplay: 'exceptZero' }), 'R0');
  // The two formatters answer the same question the same way for a zero.
  for (const mode of ['auto', 'always', 'exceptZero', 'never']) {
    const compactSign = F.formatZARCompact(0, { signDisplay: mode }).replace(/R0$/, '');
    const exactSign = F.formatZAR(0, { signDisplay: mode }).replace(/R\u00A00,00$/, '');
    assert.equal(compactSign, exactSign, `the two formatters disagree about the sign of zero under ${mode}`);
  }
});

test('REGRESSION: a placeholder the module cannot fill is refused, not printed', () => {
  // The strict pattern requires a leading letter, so these were invisible to
  // both the missing-key check and the substitution pass, and were copied
  // verbatim into the finished card.
  for (const template of [
    'You would have {2ndYearTotal} left.',
    'Balance {} rands.',
    'Balance {_total} rands.',
    'Balance {total-after-tax} rands.',
    'Balance {a b} rands.',
  ]) {
    assert.throws(() => F.formatSentence(template, {}), (err) => {
      assert.ok(err instanceof F.FormatError);
      assert.match(err.message, /cannot be stated/);
      return true;
    }, `${JSON.stringify(template)} was printed with its braces intact`);
  }
  // An unclosed brace would print as written too.
  assert.throws(() => F.formatSentence('You would have {amount left.', {}), F.FormatError);
  assert.throws(() => F.formatSentence('You would have amount} left.', {}), F.FormatError);
});

test('no sentence can contain a placeholder that was never filled', () => {
  // The original broken-card test looked only for /undefined|NaN|\[object/ and
  // only at a sentence that was always going to be fine. A card reading "You
  // would have {2ndYearTotal} left" is the same failure with different glyphs,
  // so the assertion has to be: whatever comes back has no braces in it, over
  // templates that include the ones the old strict pattern could not see.
  const templates = [
    ['You would have {amount} after {term}.', { amount: { kind: 'money', value: 0 }, term: { kind: 'term', value: 246 } }],
    ['You would have {2ndYearTotal} left.', {}],
    ['Balance {} rands.', {}],
    ['Balance {_total} rands.', {}],
  ];
  for (const [template, values] of templates) {
    let s;
    try {
      s = F.formatSentence(template, values);
    } catch (err) {
      assert.ok(err instanceof F.FormatError, `${template} failed with ${err}`);
      continue;   // a refusal is the honest answer; a card with braces is not
    }
    assert.ok(!/[{}]/.test(s), `a brace survived into the finished sentence: ${s}`);
    assert.ok(!/undefined|NaN|\[object/.test(s));
  }
});

// ---------------------------------------------------------------------------
// REGRESSIONS, second pass
//
// Found by an independent recheck of the first fix. Each failed against the
// code as the first pass left it, except the house-policy pin, which guards a
// corrected COMMENT and says so.
// ---------------------------------------------------------------------------

// Exact half-away-from-zero rounding of an integer number of cents, done in
// BigInt so no double is involved. This is an independent statement of what
// the digits ARE, and it is what "every cent" means for an amount.
function exactFromCents(cents, dp) {
  const c = BigInt(cents);
  const abs = c < 0n ? -c : c;
  let units;
  if (dp >= 2) {
    units = abs * 10n ** BigInt(dp - 2);
  } else {
    const scale = 10n ** BigInt(2 - dp);
    units = abs / scale + ((abs % scale) * 2n >= scale ? 1n : 0n);
  }
  const digits = units.toString().padStart(dp + 1, '0');
  const whole = dp === 0 ? digits : digits.slice(0, -dp);
  const frac = dp === 0 ? '' : digits.slice(-dp);
  const sign = c < 0n && units !== 0n ? '-' : '';
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return {
    display: `${sign}R ${grouped}${frac === '' ? '' : ',' + frac}`,
    input: `${sign}${whole}${frac === '' ? '' : '.' + frac}`,
  };
}

// The recheck's cases, then a deterministic sweep just under 10^15 cents (the
// ceiling, where everything must still be STATED) and across the band above
// it, up to MAX_SAFE_CENTS. Seeded LCG, so a failure names the same amount on
// every run.
function wholeCentAmounts() {
  const out = [1000000000000047, 5990706695476547, 8393807236338034, -8393807236338034, 1000000000791746, 1e15, -1e15];
  let seed = 20260911;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (let i = 0; i < 2500; i++) {
    const sign = i % 2 === 0 ? 1 : -1;
    out.push(sign * (1e15 - 1 - (next() % 1e9)));                       // just below
    out.push(sign * ((next() % 1e9) * 1e6 + (next() % 1e6)));           // anywhere below
    out.push(sign * (1e15 + 1 + (next() % 8000000) * 1e9 + (next() % 1e9))); // the band
  }
  return out;
}

test('REGRESSION: a whole-cent amount rounded to fewer decimals is stated exactly or refused, never misstated', () => {
  // The first pass fixed this at two decimals and left 0 and 1 on the old
  // ~R90tn ceiling. At those decimals, R10tn to R90tn, an amount's cents are
  // its sixteenth digit. roundMoney pre-rounds them into a half and rounds the
  // rand up: R10 000 000 000 000,47 read R10 000 000 000 001.
  for (const cents of wholeCentAmounts()) {
    const rands = cents / 100;
    for (const decimals of [0, 1, 2]) {
      const want = exactFromCents(cents, decimals);
      for (const [fn, shape] of [['formatZAR', 'display'], ['formatZARManual', 'display'], ['formatForInput', 'input']]) {
        let got;
        try {
          got = F[fn](rands, { decimals });
        } catch (err) {
          assert.ok(err instanceof F.FormatError, `${fn}(${rands}) failed with ${err}`);
          // A refusal is honest, but only where it is needed: below the
          // ceiling the guard must not have turned into "refuse anything big".
          assert.ok(Math.abs(cents) > 1e15, `${fn} refused ${rands} at ${decimals} decimals, which it can state`);
          continue;
        }
        assert.equal(got, want[shape], `${fn}(${rands}) at ${decimals} decimals misstated the amount`);
      }
    }
  }
  // parseAmount reads the input shape back to the amount (trap 2) at the ceiling too.
  assert.equal(parseAmount(F.formatForInput(9999999999999.47, { decimals: 0 })), 9999999999999);
});

test('REGRESSION: the integer-cent path and the rands path never print different figures for one amount', () => {
  // The first pass made formatZARCents exact by working in integers, which was
  // right, but at 0 and 1 decimals formatZAR kept rounding the R10tn+ band
  // through roundMoney. The same amount then read differently depending on
  // which function a surface called, which is trap 1's cell-versus-total
  // disagreement. formatZAR now refuses that band, so wherever both speak
  // they agree.
  assert.equal(F.formatZARCents(1000000000791746, { decimals: 0 }), 'R 10 000 000 007 917');
  assert.throws(() => F.formatZAR(10000000007917.46, { decimals: 0 }), F.FormatError);  // read ...918
  assert.equal(F.formatZARCents(-8393807236338034, { decimals: 1 }), '-R 83 938 072 363 380,3');
  assert.throws(() => F.formatZAR(-83938072363380.34, { decimals: 1 }), F.FormatError); // read ...380,4
  for (const cents of wholeCentAmounts()) {
    for (const decimals of [0, 1, 2, 3]) {
      let viaRands;
      try {
        viaRands = F.formatZAR(cents / 100, { decimals });
      } catch (err) {
        assert.ok(err instanceof F.FormatError);
        continue;
      }
      assert.equal(F.formatZARCents(cents, { decimals }), viaRands, `${cents} cents to ${decimals} decimals`);
    }
  }
});

test('REGRESSION: the compact axis label keeps the plain exact-cent ceiling', () => {
  // It never goes through roundMoney, so the lower whole-rand limit must not
  // leak into it. Its guard used to be spelled "decimals 0", which stopped
  // meaning "no pre-round" the moment 0 decimals got a ceiling of its own.
  assert.equal(F.formatZARCompact(5e13), 'R50tn');
  assert.equal(F.formatZARCompact(F.MAX_DISPLAY_RANDS), 'R90.1tn');
  assert.throws(() => F.formatZARCompact(F.MAX_DISPLAY_RANDS * 1.01), F.FormatError);
});

test('digits past the grain an input carries follow the house rounding policy, as the header says', () => {
  // TRAP 3 (b). The recheck found these below the limits and read them as
  // misstatements. They are roundMoney's answer, the one toCents() gives, so a
  // cell formatted here and a total built from cents agree. What was wrong was
  // the comment claiming the limits made every double round exactly. This
  // pins the corrected claim and cannot fail on the old code, whose behaviour
  // here was already the policy.
  for (const [fn, value, decimals] of [
    ['formatZAR', 123456789012.3447, 2],
    ['formatNumber', 12345678.12345647, 6],
    ['formatNumber', 12345678901234.47, 0],
  ]) {
    const digits = F[fn](value, { decimals }).replace(/^R /, '').replaceAll(' ', '').replace(',', '.');
    assert.equal(digits, roundMoney(value, decimals).toFixed(decimals), `${fn}(${value}) left the house policy`);
    assert.notEqual(digits, value.toFixed(decimals), `${value} is only worth pinning because the two policies differ on it`);
  }
});

// One sound record per registry unit. Keyed by unit so the test below can
// prove the map covers assumptions.js UNITS exactly: a unit the registry adds
// and this module cannot state fails here, not in front of a user.
const BASE = { asOf: '2026-03-01', sourceUrl: 'https://example.org/basis' };
const PER_UNIT = {
  'ZAR': [{ value: 17820 }, 'R 17 820,00'],
  'rate-per-year': [{ value: 0.09, rateBasis: 'effective' }, '9,00% effective annual'],
  'fee-per-year': [{ value: 0.0075 }, '0,75% of assets a year'],
  'withdrawal-rate': [{ value: 0.04, convention: { frequency: 'monthly', timing: 'advance' } }, '4,00% of capital a year, drawn monthly in advance'],
  'annual-stdev': [{ value: 0.14 }, '14,00% standard deviation of annual returns'],
  'fraction': [{ value: 0.75 }, '75,00%'],
  'flag': [{ value: 1 }, 'yes'],
  'count': [{ value: 10000 }, '10 000'],
  'seed': [{ value: 20260910 }, '20260910'],
};

test('REGRESSION: every sourced record in the shipped registry can be described', () => {
  // describeAssumption's unit list predated the registry and shared only two
  // of its nine units. 36 of the sourced records were refused on unit alone,
  // so the provenance line could not be written for most of the provenance.
  let described = 0;
  for (const record of Object.values(ASSUMPTIONS)) {
    if (record.sourceUrl === null) {
      // An unsourced assumption is still refused: that refusal is the point.
      assert.throws(() => F.describeAssumption(record), /must not be stated as if somebody had checked it/, record.id);
      continue;
    }
    const line = F.describeAssumption(record);
    assert.match(line, /^\S.* \(as at \d{4}-\d{2}-\d{2}, source: [a-z0-9.-]+\.[a-z]{2,}, \w+ confidence\)$/, `${record.id}: ${line}`);
    described++;
  }
  assert.ok(described >= 50, `only ${described} sourced records were described`);
});

test('REGRESSION: each registry unit is stated in its own words, and the map covers them all', () => {
  assert.deepEqual(Object.keys(PER_UNIT).sort(), [...UNITS].sort(), 'a registry unit has no worked example here');
  for (const [unit, [fields, stated]] of Object.entries(PER_UNIT)) {
    assert.equal(
      F.describeAssumption({ ...BASE, unit, ...fields }),
      `${stated} (as at 2026-03-01, source: example.org)`,
      unit,
    );
  }
  // A nominal rate carries its compounding and its effective equivalent,
  // because it goes through formatAnnualRate like every other annual rate.
  assert.equal(
    F.describeAssumption({ ...BASE, unit: 'rate-per-year', value: 0.12, rateBasis: 'nominal', compoundsPerYear: 12 }),
    '12,00% nominal annual, compounded monthly (12,68% effective) (as at 2026-03-01, source: example.org)',
  );
  assert.match(F.describeAssumption({ ...BASE, unit: 'flag', value: 0 }), /^no \(/);
  // Every frequency and timing the registry accepts can be spoken.
  for (const frequency of Object.keys(PAYMENT_FREQUENCIES)) {
    for (const timing of ['advance', 'arrear']) {
      assert.match(
        F.describeAssumption({ ...BASE, unit: 'withdrawal-rate', value: 0.04, convention: { frequency, timing } }),
        /drawn \S+ in (advance|arrears) \(/,
        `${frequency} ${timing}`,
      );
    }
  }
});

test('REGRESSION: a registry unit refuses what it cannot state rather than guessing', () => {
  const refused = [
    [{ unit: 'rate-per-year', value: 0.09 }, /effective or nominal/],
    [{ unit: 'rate-per-year', value: 0.09, rateBasis: 'nominal', compoundsPerYear: 0 }, /cannot be stated/],
    [{ unit: 'withdrawal-rate', value: 0.04 }, /convention/],
    [{ unit: 'withdrawal-rate', value: 0.04, convention: { frequency: 'fortnightly', timing: 'advance' } }, /convention/],
    [{ unit: 'withdrawal-rate', value: 0.04, convention: { frequency: 'monthly', timing: 'sometimes' } }, /convention/],
    [{ unit: 'flag', value: 2 }, /0 or 1/],
    [{ unit: 'flag', value: 0.5 }, /0 or 1/],
    [{ unit: 'seed', value: 1.5 }, /whole/],
    [{ unit: 'count', value: 2.5 }, /whole/],
  ];
  for (const [fields, message] of refused) {
    assert.throws(() => F.describeAssumption({ ...BASE, ...fields }), (err) => {
      assert.ok(err instanceof F.FormatError, `${JSON.stringify(fields)} threw ${err}`);
      assert.match(err.message, message);
      return true;
    }, `${JSON.stringify(fields)} was stated anyway`);
  }
});
