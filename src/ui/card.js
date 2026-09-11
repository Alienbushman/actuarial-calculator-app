// The result card. One component, used by every calculator, so its shape is
// learned once.
//
// The parts are not decoration. In order: the number, the number it is NOT
// (nominal beside real, or vice versa), a sentence that restates the inputs so
// a shared link is self-explanatory, a sensitivity strip that makes the
// projection's fragility visible, and a BASIS line.
//
// The basis line is the single thing that most makes this read as an actuarial
// tool rather than a form. Actuaries never quote a number without its basis;
// consumer calculators almost never show one, which is why two of them disagree
// by 5% and nobody can say why.
//
// Everything here renders from PLAIN DATA (see calcs/common.js for the
// contract). compute() never builds DOM, so it can be tested without a browser.

import { el, copyText } from './dom.js';
import { lineChart, splitBar } from './chart.js';
import { formatPercent, formatZARCompact } from '../lib/format.js';
import { permalink, getState, globalRecordOf, globalMeta, setGlobal, assumptionSet } from './store.js';
import { activeHash } from '../lib/assumptions.js';

export function resultCard(result, options) {
  const opts = options || {};
  const kids = [];

  if (result.label) kids.push(el('div', { class: 'result__label' }, result.label));

  kids.push(el('div', { class: 'result__headline' },
    result.headline,
    result.unit ? el('span', { class: 'result__unit' }, ' ' + result.unit) : null));

  if (result.secondary) kids.push(el('div', { class: 'result__secondary' }, result.secondary));

  if (result.verdict) {
    kids.push(el('div', { class: 'result__verdict result__verdict--' + (result.verdict.tone || 'ok') },
      result.verdict.text));
  }

  if (result.sentence) kids.push(el('p', { class: 'result__sentence' }, result.sentence));

  for (const n of result.notes || []) {
    kids.push(el('div', { class: 'note' + (n.tone === 'warn' ? ' note--warn' : n.tone === 'danger' ? ' note--danger' : '') }, n.text));
  }

  for (const spec of result.charts || []) {
    const node = renderChart(spec);
    if (node) kids.push(node);
  }

  if (result.table) kids.push(renderTable(result.table));

  if (result.sensitivity && result.sensitivity.cells && result.sensitivity.cells.length) {
    kids.push(sensitivityStrip(result.sensitivity));
  }

  if (result.basis && result.basis.length) kids.push(basisLine(result.basis));

  if (result.assumptions && result.assumptions.length) {
    kids.push(assumptionLedger(result.assumptions, result.method));
  } else if (result.method) {
    kids.push(el('div', { class: 'led__method' }, result.method));
  }

  kids.push(el('div', { class: 'result__actions' },
    el('button', {
      class: 'btn', type: 'button',
      onclick: () => copyText(permalink()),
      title: 'The link contains your numbers — think before pasting it into a group chat',
    }, 'Copy link'),
    el('button', {
      class: 'btn', type: 'button',
      onclick: () => copyText(String(result.headline)),
    }, 'Copy number')));

  return el('article', {
    class: 'result' + (opts.flagship ? ' result--flag' : '') + (opts.small ? ' result--sm' : ''),
  }, kids);
}

/**
 * A card that says why it cannot answer.
 *
 * A first-class refusal state, not an error toast. Where the data cannot
 * support an answer, saying so is the answer — a fabricated number would be
 * indistinguishable from a real one, and this app's whole claim is that its
 * numbers can be checked.
 */
export function refusalCard(title, reason, detail) {
  return el('article', { class: 'result' },
    el('div', { class: 'refusal' },
      el('h3', {}, title),
      el('p', { style: 'margin:0' }, reason),
      detail ? el('p', { style: 'font-size:0.8rem;color:var(--text-muted);margin:0.5rem 0 0;font-family:var(--mono)' }, detail) : null));
}

const X_FORMATS = {
  age: (t) => String(Math.round(t)),
  year: (t) => `yr ${Math.round(t)}`,
  int: (t) => String(Math.round(t)),
};

function renderChart(spec) {
  try {
    if (spec.type === 'split') {
      const tones = { accent: 'var(--accent)', muted: 'var(--text-muted)', warn: 'var(--warn)', ok: 'var(--ok)', danger: 'var(--danger)' };
      return splitBar(spec.segments.map((s) => ({
        label: s.label, value: s.value, colour: tones[s.tone] || tones.accent,
        opacity: s.tone === 'muted' ? 0.45 : 0.8,
      })), spec.caption);
    }
    const yFormat = spec.yFormat === 'pct'
      ? (t) => formatPercent(t, { decimals: 0 })
      : (t) => formatZARCompact(t);
    return lineChart({
      x: { values: spec.x.values, label: spec.x.label, format: X_FORMATS[spec.x.format] || X_FORMATS.int },
      series: spec.series || [],
      bands: spec.bands || [],
      marks: spec.marks || [],
      zeroLine: Boolean(spec.zeroLine),
      yFormat,
      caption: spec.caption,
      desc: spec.desc,
    });
  } catch (err) {
    // A chart that cannot be drawn must not take the answer down with it. The
    // number above it is the product; the chart is a view of it.
    return el('div', { class: 'note note--warn' }, `Chart unavailable: ${err && err.message ? err.message : err}`);
  }
}

function renderTable(t) {
  const head = el('tr', {}, t.columns.map((c) => el('th', {}, c)));
  const rows = t.rows.map((r, i) => el('tr', { dataset: { final: t.finalRow === i ? '1' : '0' } },
    r.map((c) => el('td', {}, c == null ? '—' : String(c)))));
  return el('details', { class: 'led' },
    el('summary', {}, t.caption || `Show the table (${t.rows.length} rows)`),
    el('div', { class: 'tablewrap', style: 'max-height:420px;overflow:auto' },
      el('table', {}, el('thead', {}, head), el('tbody', {}, rows))));
}

function sensitivityStrip(sens) {
  const cells = sens.cells.map((c) => el('button', {
    class: 'sens__cell', type: 'button',
    dataset: { base: c.base ? '1' : '0' },
    onclick: c.set ? () => setGlobal(c.set.key, c.set.value) : null,
    title: c.set ? 'Apply this as your assumption' : 'The answer as currently assumed',
  },
    el('span', { class: 'sens__k' }, c.k),
    el('span', { class: 'sens__v' }, c.v),
    c.delta ? el('span', { class: 'sens__d' }, c.delta) : null));

  return el('div', { class: 'sens' },
    el('div', { class: 'eyebrow', style: 'margin-bottom:.35rem' }, 'If the assumptions are wrong'),
    el('div', { class: 'sens__grid' }, cells),
    el('div', { class: 'sens__cap' }, sens.caption ||
      'Small changes in assumptions move this a lot — which is why it is a projection, not a forecast.'));
}

/**
 * The signature under every number: the rates, the conventions, the date, and a
 * short hash of the shipped assumption registry — so a screenshot taken today
 * can be reconciled against the app a year from now.
 */
function basisLine(parts) {
  let hash = '';
  try { hash = activeHash(assumptionSet()); } catch { hash = ''; }
  const bits = parts.map((p) => (p.k ? `${p.k} ${p.v}` : p.v));
  return el('div', { class: 'basis' },
    el('b', {}, 'Basis: '),
    bits.join('  ·  '),
    hash ? `  ·  registry ${hash}` : '');
}

function assumptionLedger(list, method) {
  const overridden = list.filter((a) => a.overridden).length;
  const dl = el('dl', { class: 'led__dl' });
  for (const a of list) {
    dl.appendChild(el('dt', {}, a.label));
    dl.appendChild(el('dd', {},
      a.overridden && a.was != null ? el('s', {}, a.was) : null,
      a.value,
      ' ',
      a.tier ? el('span', { class: 'chip chip--' + a.tier }, tierLabel(a.tier)) : null,
      a.overridden ? el('span', { class: 'chip chip--override', style: 'margin-left:.25rem' }, 'yours') : null));
  }
  return el('details', { class: 'led' },
    el('summary', {}, `Used ${list.length} assumption${list.length === 1 ? '' : 's'}${overridden ? ` · ${overridden} of them yours` : ''}`),
    dl,
    method ? el('div', { class: 'led__method' }, method) : null);
}

function tierLabel(tier) {
  if (tier === 'law') return 'law';
  if (tier === 'statistic') return 'published';
  return 'assumption';
}

/**
 * Ledger rows for the globals a calculation used, followed by any extra rows
 * the calculator supplies (a tax table, a mortality basis).
 */
export function ledgerFor(keys, extra) {
  const state = getState();
  const out = [];
  for (const key of keys) {
    const meta = globalMeta(key);
    if (!meta) continue;
    const rec = globalRecordOf(key);
    const v = state.globals[key];
    const show = meta.kind === 'pct' ? formatPercent(v, { decimals: 2 }) : String(v);
    const was = state.overridden.has(key)
      ? (rec ? (meta.kind === 'pct' ? formatPercent(rec.value, { decimals: 2 }) : String(rec.value))
        : (meta.dflt != null ? (meta.kind === 'pct' ? formatPercent(meta.dflt, { decimals: 2 }) : String(meta.dflt)) : null))
      : null;
    out.push({
      label: meta.label,
      value: show,
      tier: rec ? rec.tier : 'assumption',
      overridden: state.overridden.has(key),
      was,
    });
  }
  for (const row of extra || []) out.push(row);
  return out;
}
