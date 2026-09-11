// URL state. Every answer on the page must be reproducible from its link, and
// following an in-app link must never throw away what the user has set.
//
// Two defects this pins, both of which rendered a plausible page while being
// wrong:
//   1. A bare in-app link (`#/bond-repayment`) re-parsed state from itself and
//      silently reset every global assumption to its default.
//   2. The home deck edits the plan's inputs, but its link carried only the
//      deck's own (empty) inputs — so a copied link to the home screen dropped
//      every number on it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseHash, serialise, navigateTo, getState, setGlobal, setLocal, globalDefaultOf,
  encodeMoney, decodeMoney, SCHEMA_VERSION, registerKinds,
} from '../src/ui/store.js';
import { ASSUMPTIONS } from '../src/lib/assumptions.js';

const PLAN_KINDS = { pot: 'money', mon: 'money', yrs: 'num', dyrs: 'num', shape: 'enum', tim: 'enum' };

function fresh(route) {
  parseHash(`#/${route || 'deck'}?v=${SCHEMA_VERSION}`, PLAN_KINDS);
}

test('a permalink sets globals, and marks exactly the ones that differ from the default', () => {
  parseHash('#/bond-repayment?v=1&inf=6&ret=10', {});
  const st = getState();
  assert.equal(st.route, 'bond-repayment');
  assert.equal(st.globals.inf, 0.06);
  assert.equal(st.globals.ret, 0.1);
  assert.ok(st.overridden.has('inf') && st.overridden.has('ret'));
  assert.equal(st.globals.fee, globalDefaultOf('fee'));
  assert.ok(!st.overridden.has('fee'));
});

test('following a bare in-app link keeps every assumption the user set', () => {
  parseHash('#/bond-repayment?v=1&inf=6&ret=10', {});
  navigateTo('money-last');
  const st = getState();
  assert.equal(st.route, 'money-last');
  assert.equal(st.globals.inf, 0.06, 'inflation snapped back to its default on navigation');
  assert.equal(st.globals.ret, 0.1, 'return snapped back to its default on navigation');
  assert.ok(st.overridden.has('inf'));
});

test('the home deck link carries the plan inputs it shows', () => {
  fresh('deck');
  setLocal('retire', 'mon', 35000, { silent: true });
  setLocal('retire', 'yrs', 25, { silent: true });
  const link = serialise();
  assert.match(link, /^#\/deck\?/);
  assert.match(link, /mon=35k/);
  assert.match(link, /yrs=25/);

  // And reading that link back restores them into the plan's bag.
  fresh('retire');
  parseHash(link, PLAN_KINDS);
  assert.equal(getState().local.retire.mon, 35000);
  assert.equal(getState().local.retire.yrs, 25);
});

test('a permalink round-trips byte for byte', () => {
  fresh('retire');
  setGlobal('inf', 0.055, { silent: true });
  setGlobal('ret2', 0.07, { silent: true });
  setLocal('retire', 'pot', 1250000, { silent: true });
  setLocal('retire', 'shape', 'rising', { silent: true });
  const a = serialise();
  parseHash(a, PLAN_KINDS);
  assert.equal(serialise(), a);
});

test('a link to an untouched page is short, because defaults are omitted', () => {
  fresh('retire');
  assert.equal(serialise(), `#/retire?v=${SCHEMA_VERSION}`);
});

test('a value set earlier in the session does not leak into a link that omits it', () => {
  fresh('retire');
  setLocal('retire', 'mon', 99000, { silent: true });
  parseHash('#/retire?v=1&yrs=10', PLAN_KINDS);
  assert.equal(getState().local.retire.mon, undefined);
  assert.equal(getState().local.retire.yrs, 10);
});

test('a percentage input survives its own link — held as a decimal, written as a percent', () => {
  // The defect: without its kind, 0.1175 was written as "0.1175" and read back
  // as a percentage, i.e. 0.1175% — a hundredfold error on a bond rate, from a
  // link that looked perfectly normal.
  const kinds = { rate: 'pct', amount: 'money', years: 'num' };
  parseHash('#/bond-repayment?v=1', kinds);
  setLocal('bond-repayment', 'rate', 0.1175, { silent: true });
  setLocal('bond-repayment', 'amount', 1500000, { silent: true });
  const link = serialise();
  assert.match(link, /rate=11\.75(&|$)/);
  assert.match(link, /amount=1\.5m/);
  parseHash(link, kinds);
  assert.equal(getState().local['bond-repayment'].rate, 0.1175);
  assert.equal(getState().local['bond-repayment'].amount, 1500000);
});

test('a calculator reached by an in-app link writes its percentages correctly too', () => {
  parseHash('#/deck?v=1', PLAN_KINDS);
  registerKinds('bond-repayment', { rate: 'pct' });
  navigateTo('bond-repayment');
  setLocal('bond-repayment', 'rate', 0.1175, { silent: true });
  assert.match(serialise(), /rate=11\.75(&|$)/);
});

test('money reads and writes with k and m suffixes', () => {
  assert.equal(encodeMoney(250000), '250k');
  assert.equal(encodeMoney(2500000), '2.5m');
  assert.equal(encodeMoney(1234.56), '1234.56');
  assert.equal(decodeMoney('2.5m'), 2500000);
  assert.equal(decodeMoney('250k'), 250000);
  assert.equal(decodeMoney('nonsense'), null);
});

test('a registry edit round-trips through the link, and an invalid one is dropped, not applied', () => {
  // Pick the fixture from the registry's own bounds rather than hardcoding a
  // figure: a law record with a numeric range, edited to a value inside it.
  const rec = ASSUMPTIONS.find((r) => r.tier === 'law' && r.unit === 'ZAR'
    && typeof r.min === 'number' && typeof r.max === 'number' && r.max > r.value + 1);
  assert.ok(rec, 'expected at least one law record with a numeric range');
  const inside = rec.value + 1;
  const outside = rec.min - 1;

  fresh('deck');
  parseHash(`#/deck?v=1&a.${rec.id}=${inside}`, PLAN_KINDS);
  assert.equal(getState().asm[rec.id], inside);
  assert.match(serialise(), new RegExp(`a\\.${rec.id.replace(/\./g, '\\.')}=${inside}`));

  parseHash(`#/deck?v=1&a.${rec.id}=${outside}`, PLAN_KINDS);
  assert.equal(getState().asm[rec.id], undefined, 'an out-of-range registry edit was applied');
  assert.ok(getState().unknownKeys.includes(`a.${rec.id}`));
});

test('a link from a newer schema is flagged, never silently reinterpreted', () => {
  parseHash('#/deck?v=99&mon=20k', PLAN_KINDS);
  assert.equal(getState().unknownVersion, 99);
});
