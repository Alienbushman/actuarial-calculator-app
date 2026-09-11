// The assumptions drawer.
//
// Every number that feeds a calculation, with where it came from and when it
// was checked. The three tiers are shown apart because they deserve different
// amounts of trust, and a reader who cannot tell them apart will trust a guessed
// return as much as a gazetted tax table — when over twenty years the guess
// moves the answer far more than the law does.
//
// Everything here is editable. A statutory figure changes when a gazette does,
// which may be before this app is updated; the user must be able to correct it
// without waiting. An edit the registry cannot accept (out of range, or one that
// breaks a tax table's bracket chain) is refused with its reason, not saved.

import { el, byId, mount } from './dom.js';
import { ASSUMPTIONS } from '../lib/assumptions.js';
import { formatZAR, formatPercent } from '../lib/format.js';
import { GLOBALS, getState, setGlobal, globalDefaultOf, globalRecordOf, isOverridden, resetGlobals, assumptionOverrides, setAssumption, clearAssumption, resetAssumptions } from './store.js';

const PCT_UNITS = new Set(['fraction', 'rate-per-year', 'fee-per-year', 'withdrawal-rate', 'annual-stdev']);

function showValue(unit, v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return String(v);
  if (unit === 'ZAR') return formatZAR(v, { decimals: 0 });
  if (PCT_UNITS.has(unit)) return formatPercent(v, { decimals: 2 });
  return String(v);
}

function tierChip(tier) {
  const label = tier === 'law' ? 'law' : tier === 'statistic' ? 'published' : 'assumption';
  return el('span', { class: 'chip chip--' + (tier || 'assumption') }, label);
}

/** How many things the user has changed — shown on the header button. */
export function overrideCount() {
  return getState().overridden.size + Object.keys(assumptionOverrides()).length;
}

export function initDrawer(onChange) {
  byId('asm-close').addEventListener('click', closeDrawer);
  byId('asm-reset').addEventListener('click', () => {
    resetGlobals();
    resetAssumptions();
    drawBody(onChange);
  });
  byId('drawer').addEventListener('mousedown', (e) => { if (e.target === byId('drawer')) closeDrawer(); });
  byId('drawer').addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
}

export function openDrawer(onChange) {
  drawBody(onChange);
  byId('drawer').hidden = false;
  const first = byId('asm-body').querySelector('input');
  if (first) first.focus();
}

export function closeDrawer() {
  byId('drawer').hidden = true;
  const back = byId('open-assumptions');
  if (back) back.focus();
}

export function drawerOpen() {
  return !byId('drawer').hidden;
}

function drawBody(onChange) {
  const body = byId('asm-body');
  const edits = assumptionOverrides();

  const globalsSection = el('section', {},
    el('h3', { style: 'margin:1rem 0 .2rem' }, 'Projection assumptions'),
    el('p', { style: 'font-size:.8rem;color:var(--text-muted);margin:0 0 .4rem' },
      'Shared by every calculator. These dominate any long-horizon answer.'),
    GLOBALS.map((g) => globalRow(g, onChange)));

  const byTier = { law: [], statistic: [], assumption: [] };
  const globalIds = new Set(GLOBALS.map((g) => g.a).filter(Boolean));
  for (const r of ASSUMPTIONS) {
    if (globalIds.has(r.id)) continue;
    (byTier[r.tier] || byTier.assumption).push(r);
  }

  const registry = el('section', {},
    el('h3', { style: 'margin:1.4rem 0 .2rem' }, 'The registry'),
    el('p', { style: 'font-size:.8rem;color:var(--text-muted);margin:0 0 .4rem' },
      'Statutory and published figures, each with its source. Check them against the source before relying on a result — and correct them here if a gazette has moved since this was built.'),
    ['law', 'statistic', 'assumption'].map((tier) => byTier[tier].length ? el('details', { class: 'led', open: tier !== 'law' },
      el('summary', {}, `${tier === 'law' ? 'Law' : tier === 'statistic' ? 'Published statistics' : 'Other assumptions'} (${byTier[tier].length})`),
      byTier[tier].map((r) => registryRow(r, edits, onChange))) : null));

  mount(body, globalsSection, registry);
}

function globalRow(g, onChange) {
  const rec = globalRecordOf(g.key);
  const v = getState().globals[g.key];
  const shown = g.kind === 'pct' ? String(Math.round(v * 1e6) / 1e4) : String(v);
  const msg = el('div', { class: 'asm__note', style: 'color:var(--danger)' });
  const input = el('input', {
    class: 'inp', type: 'text', inputmode: 'decimal', value: shown, 'aria-label': g.label,
    dataset: { override: isOverridden(g.key) ? '1' : '0' },
    onchange: (e) => {
      const raw = Number(String(e.target.value).replace(/[%\s]/g, '').replace(',', '.'));
      if (!Number.isFinite(raw) || raw < g.min || raw > g.max) {
        msg.textContent = `Enter a number between ${g.min} and ${g.max}.`;
        return;
      }
      msg.textContent = '';
      setGlobal(g.key, g.kind === 'pct' ? raw / 100 : raw);
      e.target.dataset.override = isOverridden(g.key) ? '1' : '0';
      if (onChange) onChange();
    },
  });

  return el('div', { class: 'asm' },
    el('div', { class: 'asm__top' },
      el('span', { class: 'asm__label' }, g.label, g.kind === 'pct' ? el('span', { style: 'color:var(--text-muted)' }, ' %') : null),
      rec ? tierChip(rec.tier) : tierChip('assumption'),
      input,
      isOverridden(g.key) ? el('button', {
        class: 'btn btn--ghost', type: 'button', style: 'font-size:.72rem',
        onclick: () => { setGlobal(g.key, globalDefaultOf(g.key)); drawBody(onChange); if (onChange) onChange(); },
      }, 'reset') : null),
    rec && rec.note ? el('div', { class: 'asm__note' }, rec.note) : (g.note ? el('div', { class: 'asm__note' }, g.note) : null),
    rec ? sourceLine(rec) : el('div', { class: 'asm__src', style: 'color:var(--text-muted)' }, 'No source: a judgement, shipped as a default you should replace with your own.'),
    msg);
}

function registryRow(r, edits, onChange) {
  const edited = Object.prototype.hasOwnProperty.call(edits, r.id);
  const current = edited ? edits[r.id] : r.value;
  const pct = PCT_UNITS.has(r.unit);
  const msg = el('div', { class: 'asm__note', style: 'color:var(--danger)' });
  const input = el('input', {
    class: 'inp', type: 'text', inputmode: 'decimal', 'aria-label': r.label || r.id,
    value: pct ? String(Math.round(current * 1e6) / 1e4) : String(current),
    dataset: { override: edited ? '1' : '0' },
    onchange: (e) => {
      const raw = Number(String(e.target.value).replace(/[%\s]/g, '').replace(/[  ,]/g, ''));
      if (!Number.isFinite(raw)) { msg.textContent = 'Not a number.'; return; }
      const next = pct ? raw / 100 : raw;
      try {
        setAssumption(r.id, next);
        msg.textContent = '';
        e.target.dataset.override = '1';
        if (onChange) onChange();
      } catch (err) {
        // The registry validates the whole set; its reason is written for a person.
        msg.textContent = (err && (err.reason || err.message)) || 'That value was refused.';
      }
    },
  });

  return el('div', { class: 'asm' },
    el('div', { class: 'asm__top' },
      el('span', { class: 'asm__label' }, r.label || r.id,
        el('span', { style: 'color:var(--text-muted);font-size:.75rem' }, ` — ${edited ? 'yours: ' : ''}${showValue(r.unit, current)}${edited ? ` (shipped ${showValue(r.unit, r.value)})` : ''}`)),
      tierChip(r.tier),
      r.confidence && r.confidence !== 'verified' ? el('span', { class: 'chip' }, r.confidence) : null,
      input,
      edited ? el('button', {
        class: 'btn btn--ghost', type: 'button', style: 'font-size:.72rem',
        onclick: () => { clearAssumption(r.id); drawBody(onChange); if (onChange) onChange(); },
      }, 'reset') : null),
    r.note ? el('div', { class: 'asm__note' }, r.note) : null,
    sourceLine(r),
    msg);
}

function sourceLine(r) {
  const bits = [];
  if (r.asOf) bits.push(`as of ${r.asOf}`);
  if (r.nextRelease) bits.push(`next release ${r.nextRelease}`);
  const url = typeof r.sourceUrl === 'string' && r.sourceUrl.startsWith('https://') ? r.sourceUrl : null;
  let host = '';
  if (url) { try { host = new URL(url).host; } catch { host = ''; } }
  return el('div', { class: 'asm__src' },
    bits.join(' · '),
    url ? [bits.length ? ' · ' : '', el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, host || 'source')] : null);
}
