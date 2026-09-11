// Entry point: routing, the rail, the header, keyboard shortcuts.
//
// Rendering rule: a FULL render happens on navigation and on changes made
// outside the page being shown (the drawer, a sensitivity cell, reset). Typing
// into a page never triggers one — those inputs update state silently and the
// page refreshes only its own result, so the element under the cursor is never
// replaced while the user is typing into it.

import { el, byId, mount } from './dom.js';
import { parseHash, routeOf, getState, subscribe, setView, permalink, navigateTo, registerKinds } from './store.js';
import { ALL, grouped, findCalc, validateRegistry } from './registry.js';
import { renderCalculator, localKinds, groupTitle } from './calcpage.js';
import { renderDeck } from './deck.js';
import { renderPlan } from './planview.js';
import { PLAN_INPUTS } from './plan.js';
import { initPalette, openPalette, paletteOpen, rememberVisit } from './palette.js';
import { initDrawer, openDrawer, drawerOpen, overrideCount } from './drawer.js';
import { copyText } from './dom.js';

const THEME_KEY = 'actuarial.theme';

function kindsFor(route) {
  // The deck is a view onto the plan, so it reads the plan's input kinds.
  if (route === 'retire' || route === 'deck') {
    const out = Object.create(null);
    for (const i of PLAN_INPUTS) out[i.key] = i.kind === 'money' ? 'money' : i.kind === 'enum' ? 'enum' : 'num';
    return out;
  }
  const c = findCalc(route);
  return c && !c.special ? localKinds(c) : null;
}

/**
 * A hash carrying `v=` is a permalink and is the whole truth. A bare one
 * (`#/bond-repayment`, from the rail or the palette) is navigation, and must
 * keep every assumption the user has set — see store.navigateTo.
 */
function readLocation(initial) {
  const route = routeOf(location.hash);
  const permalinked = /[?&]v=\d/.test(location.hash);
  if (!initial && !permalinked) {
    registerKinds(route, kindsFor(route));
    navigateTo(route);
  } else {
    parseHash(location.hash, kindsFor(route));
  }
}

function render() {
  const st = getState();
  const main = byId('main');
  const calc = findCalc(st.route);
  let view;

  if (!calc) {
    view = el('div', {},
      el('div', { class: 'page__head' }, el('h1', {}, 'No calculator by that name')),
      el('p', {}, `Nothing is called “${st.route}”. `, el('a', { href: '#/deck' }, 'Back to the start'),
        ' or press ', el('kbd', {}, 'Ctrl K'), ' to search.'));
  } else if (calc.special === 'deck') {
    view = renderDeck();
  } else if (calc.special === 'plan') {
    view = renderPlan();
  } else {
    view = renderCalculator(calc);
  }

  const banner = st.unknownVersion
    ? el('div', { class: 'note note--warn' }, 'This link was made by a newer version of the calculator. Some of its inputs may not be shown.')
    : null;

  mount(main, banner, view);
  document.title = calc && calc.special !== 'deck' ? `${calc.title} · Actuarial` : 'Actuarial Calculator';
  if (calc) rememberVisit(calc.id);
  renderRail();
  renderHeader();
}

function renderRail() {
  const route = getState().route;
  const rail = byId('rail');
  const groups = grouped().map(({ group, items }) => el('details', {
    class: 'rail__group', open: group === 'g-plan' || items.some((c) => c.id === route),
  },
    el('summary', {}, groupTitle(group), el('span', { class: 'n' }, String(items.length))),
    items.map((c) => el('a', {
      href: `#/${c.id}`,
      'aria-current': c.id === route ? 'page' : null,
    }, c.title))));
  mount(rail, groups);
}

function renderHeader() {
  const count = overrideCount();
  const chip = byId('asm-count');
  chip.textContent = String(count);
  chip.className = count ? 'chip chip--override' : 'chip';
  const view = byId('toggle-view');
  const nominal = getState().view === 'nom';
  view.textContent = nominal ? 'Showing nominal' : 'Real';
  view.setAttribute('aria-pressed', nominal ? 'true' : 'false');
  view.title = nominal
    ? 'Nominal rands are shown large. Click to show today\'s money.'
    : 'Today\'s money is shown large. Click to show nominal rands.';
}

function applyTheme(theme) {
  if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
  else document.documentElement.removeAttribute('data-theme');
}

function storedTheme() {
  try { return localStorage.getItem(THEME_KEY); } catch { return null; }
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme')
    || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  const next = cur === 'light' ? 'dark' : 'light';
  applyTheme(next);
  try { localStorage.setItem(THEME_KEY, next); } catch { /* storage blocked: the choice lasts this visit */ }
}

function isTyping(target) {
  return target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
}

function onKey(e) {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); openPalette(); return; }
  if (mod && e.key === ',') { e.preventDefault(); openDrawer(render); return; }
  if (mod && e.shiftKey && (e.key === 'c' || e.key === 'C')) { e.preventDefault(); copyText(permalink()); return; }
  if (e.key === '/' && !isTyping(e.target) && !paletteOpen() && !drawerOpen()) { e.preventDefault(); openPalette(); }
}

function start() {
  validateRegistry();
  applyTheme(storedTheme());

  initPalette();
  initDrawer(render);

  byId('open-palette').addEventListener('click', openPalette);
  byId('open-assumptions').addEventListener('click', () => openDrawer(render));
  byId('toggle-view').addEventListener('click', () => setView(getState().view === 'nom' ? 'real' : 'nom'));
  byId('toggle-theme').addEventListener('click', toggleTheme);
  document.addEventListener('keydown', onKey);

  // Back, forward, a pasted link, a hand-edited hash, or an in-app link. Only
  // hashchange is listened for: every navigation here is a fragment change, and
  // Chrome fires popstate for those as well, which would render every page twice.
  window.addEventListener('hashchange', () => {
    readLocation(false);
    render();
    byId('main').focus({ preventScroll: true });
  });

  subscribe(() => render());

  readLocation(true);
  render();
}

start();

export { ALL };
