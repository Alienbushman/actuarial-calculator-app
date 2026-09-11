// The command palette — the fast path to the fifty calculators that are not on
// the home screen.
//
// Opened by Ctrl/Cmd-K or "/". It matches on titles, synonyms and the question
// text, so "how much house" finds the bond calculator and "4%" finds the safe
// withdrawal rate. The empty state lists recent calculators first, because
// Ctrl-K, Enter re-opening the last one used is two keystrokes.

import { el, byId, clear } from './dom.js';
import { search, findCalc } from './registry.js';
import { groupTitle } from './calcpage.js';

const RECENT_KEY = 'actuarial.recent';
let results = [];
let selected = 0;

/** Recent ids. localStorage can throw (private windows, blocked storage); a failure costs only the list. */
function recent() {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const ids = raw ? JSON.parse(raw) : [];
    return Array.isArray(ids) ? ids.filter((id) => findCalc(id)) : [];
  } catch {
    return [];
  }
}

export function rememberVisit(id) {
  try {
    const ids = [id, ...recent().filter((x) => x !== id)].slice(0, 5);
    localStorage.setItem(RECENT_KEY, JSON.stringify(ids));
  } catch {
    // Storage unavailable: nothing to remember, nothing broken.
  }
}

export function initPalette() {
  const input = byId('pal-input');
  const box = byId('palette');
  input.addEventListener('input', () => { selected = 0; draw(input.value); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); pick(results[selected]); }
    else if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
  });
  box.addEventListener('mousedown', (e) => { if (e.target === box) closePalette(); });
}

export function openPalette() {
  const box = byId('palette');
  const input = byId('pal-input');
  box.hidden = false;
  input.value = '';
  selected = 0;
  draw('');
  input.focus();
}

export function closePalette() {
  byId('palette').hidden = true;
  const back = byId('open-palette');
  if (back) back.focus();
}

export function paletteOpen() {
  return !byId('palette').hidden;
}

function draw(query) {
  const list = byId('pal-list');
  clear(list);
  const q = query.trim();
  if (q) {
    results = search(q).slice(0, 40);
  } else {
    const r = recent().map(findCalc);
    const rest = search('').filter((c) => !r.includes(c));
    results = [...r, ...rest];
  }
  if (!results.length) {
    list.appendChild(el('li', { class: 'pal__empty' }, `Nothing matches “${q}”. Try a plainer word — bond, tax, annuity, inflation.`));
    return;
  }
  const recentIds = q ? new Set() : new Set(recent());
  results.forEach((c, i) => {
    list.appendChild(el('li', {
      class: 'pal__item', role: 'option', id: `pal-opt-${i}`,
      'aria-selected': i === selected ? 'true' : 'false',
      onmousedown: (e) => { e.preventDefault(); pick(c); },
      onmousemove: () => { if (selected !== i) { selected = i; paint(); } },
    },
      el('span', {}, c.title),
      recentIds.has(c.id) ? el('span', { class: 'chip' }, 'recent') : null,
      el('span', { class: 'g' }, groupTitle(c.group))));
  });
  byId('pal-input').setAttribute('aria-activedescendant', `pal-opt-${selected}`);
}

function move(d) {
  if (!results.length) return;
  selected = (selected + d + results.length) % results.length;
  paint();
}

function paint() {
  const items = byId('pal-list').querySelectorAll('.pal__item');
  items.forEach((n, i) => n.setAttribute('aria-selected', i === selected ? 'true' : 'false'));
  const cur = items[selected];
  if (cur) cur.scrollIntoView({ block: 'nearest' });
  byId('pal-input').setAttribute('aria-activedescendant', `pal-opt-${selected}`);
}

function pick(c) {
  if (!c) return;
  closePalette();
  location.hash = `#/${c.id}`;
}
