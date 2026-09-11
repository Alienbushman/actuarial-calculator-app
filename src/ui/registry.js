// The catalogue: every calculator, in the order a person is likely to want it.
//
// Pure data — no DOM — so test/registry.test.js can run every calculator's
// compute() on its defaults without a browser. That test is the net under the
// whole UI layer: the lib refuses bare rates and missing conventions, so the
// most likely bug in this app is a calculator passing the wrong shape.

import { CALCULATORS as GROW } from './calcs/grow.js';
import { CALCULATORS as DRAW } from './calcs/draw.js';
import { CALCULATORS as DEBT } from './calcs/debt.js';
import { CALCULATORS as LIFE } from './calcs/contingent.js';
import { CALCULATORS as TAX } from './calcs/tax.js';
import { CALCULATORS as RATES } from './calcs/conversions.js';
import { CALCULATORS as RISK } from './calcs/uncertainty.js';

/** Group order is by likely use, not alphabet. Plan first; utilities last. */
export const GROUP_ORDER = ['g-plan', 'g-grow', 'g-draw', 'g-debt', 'g-life', 'g-tax', 'g-rates', 'g-risk'];

/** The flagship. Rendered by planview.js rather than calcpage.js, so it carries no compute(). */
export const PLAN_ENTRY = {
  id: 'retire',
  group: 'g-plan',
  title: 'Plan my retirement',
  question: 'What will I have when I stop working, and what monthly income will it pay — in today\'s money?',
  synonyms: ['retirement', 'pension', 'plan', 'payout', 'income', 'lump sum', 'monthly contribution', 'drawdown', 'nest egg', 'future value'],
  special: 'plan',
};

/** The home screen: the user's two questions, answered live. */
export const DECK_ENTRY = {
  id: 'deck',
  group: 'g-plan',
  title: 'The two questions',
  question: 'What will my savings be worth in today\'s money, and what will they pay me?',
  synonyms: ['home', 'start', 'overview', 'quick answer'],
  special: 'deck',
};

export const CALCULATORS = [...GROW, ...DRAW, ...DEBT, ...LIFE, ...TAX, ...RATES, ...RISK];

/** Everything navigable, in rail order. */
export const ALL = [DECK_ENTRY, PLAN_ENTRY, ...CALCULATORS];

const BY_ID = new Map(ALL.map((c) => [c.id, c]));

export function findCalc(id) {
  return BY_ID.get(id) || null;
}

/** Calculators grouped in GROUP_ORDER, each group in declaration order. */
export function grouped() {
  const out = [];
  for (const g of GROUP_ORDER) {
    const items = ALL.filter((c) => c.group === g);
    if (items.length) out.push({ group: g, items });
  }
  return out;
}

/**
 * Refuse a registry that would route badly. A duplicate id makes one calculator
 * unreachable by its own link with no error anywhere, which is exactly the kind
 * of failure that survives a green test suite if nothing looks for it.
 */
export function validateRegistry() {
  const problems = [];
  const seen = new Set();
  for (const c of ALL) {
    if (!c || typeof c.id !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(c.id)) {
      problems.push(`bad id: ${c && c.id}`);
      continue;
    }
    if (seen.has(c.id)) problems.push(`duplicate id: ${c.id}`);
    seen.add(c.id);
    if (!GROUP_ORDER.includes(c.group)) problems.push(`${c.id}: unknown group ${c.group}`);
    if (!c.title) problems.push(`${c.id}: no title`);
    if (!c.special && typeof c.compute !== 'function') problems.push(`${c.id}: no compute()`);
  }
  if (problems.length) throw new Error(`calculator registry is invalid:\n  ${problems.join('\n  ')}`);
  return true;
}

/**
 * Search, for the command palette. Every query token must match somewhere;
 * matches in the title outrank synonyms, which outrank the question text.
 */
export function search(query) {
  const tokens = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return ALL.slice();
  const scored = [];
  for (const c of ALL) {
    const title = c.title.toLowerCase();
    const syn = (c.synonyms || []).join(' ').toLowerCase();
    const q = (c.question || '').toLowerCase();
    let score = 0;
    let all = true;
    for (const t of tokens) {
      let s = 0;
      if (title.startsWith(t)) s = 12;
      else if (title.includes(t)) s = 8;
      else if (syn.includes(t)) s = 5;
      else if (q.includes(t)) s = 2;
      else if (c.id.includes(t)) s = 1;
      if (s === 0) { all = false; break; }
      score += s;
    }
    if (all) scored.push({ c, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((x) => x.c);
}
