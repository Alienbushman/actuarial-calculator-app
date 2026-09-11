// The last payment on a schedule must say why it differs from the instalment.
//
// The defect this pins: amortise.js began booking every departure from the
// priced plan (extra payments, lump sums, escalation, an interest-only phase)
// to `planDepartureCents`, leaving `residualCents` for rounding alone. The
// amortisation calculator read only the rounding residue, so with R2 000 a month
// extra it described a final payment of about R4 900 — on an instalment of more
// than R10 000 — as one that "clears the balance exactly". Before the lib fix it
// had at least flagged the payment, if for the wrong reason.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALCULATORS } from '../src/ui/calcs/debt.js';
import { defaultGlobals } from '../src/ui/store.js';
import { withOverrides } from '../src/lib/assumptions.js';

const calc = CALCULATORS.find((c) => c.id === 'amortisation');

function run(changes, view) {
  const vals = Object.fromEntries(calc.inputs.map((i) => [i.key, i.dflt]));
  Object.assign(vals, changes);
  const all = defaultGlobals();
  const globals = {};
  for (const k of calc.uses) globals[k] = all[k];
  return calc.compute(vals, globals, { view: view || 'real', set: withOverrides({}) });
}

function finalNote(result) {
  const note = (result.notes || []).find((n) => /The last payment/.test(n.text));
  assert.ok(note, 'no final-payment note on the card');
  return note.text;
}

test('the amortisation calculator has the extra-payment input this test drives', () => {
  assert.ok(calc, 'no amortisation calculator');
  assert.ok(calc.inputs.some((i) => i.key === 'extra'), 'no `extra` input');
});

for (const view of ['real', 'nom']) {
  test(`an early final payment from extra payments is flagged, with its cause (${view})`, () => {
    const text = finalNote(run({ extra: 2000 }, view));
    assert.doesNotMatch(text, /clears the balance exactly/, text);
    assert.match(text, /adjusted to clear the balance/, text);
    assert.match(text, /paying other than the level instalment/, text);
  });
}

test('a plain loan does not blame its final row on a plan it never departed from', () => {
  const text = finalNote(run({}));
  assert.doesNotMatch(text, /paying other than the level instalment/, text);
});
