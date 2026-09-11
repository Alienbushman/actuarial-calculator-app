// Charts, hand-rolled as inline SVG.
//
// No chart library, and not only because of the zero-dependency rule: every
// chart here is a line, a band or a bar, and a library would be more code than
// the charts. What a library would give us free — accessibility — is done
// explicitly instead, because doing it badly is worse than not having it:
// every chart carries a <title>, a <desc> that is a real sentence, and a
// visually-hidden data table, so the numbers are reachable without sight and
// without a mouse.

import { svg, el } from './dom.js';
import { formatZARCompact } from '../lib/format.js';

const W = 640;
const H = 260;
const PAD = { top: 14, right: 16, bottom: 26, left: 58 };

function scale(domainMin, domainMax, rangeMin, rangeMax) {
  const span = domainMax - domainMin;
  // A flat series would divide by zero; pin it to the middle of the range
  // rather than emitting NaN coordinates that silently blank the chart.
  if (span === 0) return () => (rangeMin + rangeMax) / 2;
  return (v) => rangeMin + ((v - domainMin) / span) * (rangeMax - rangeMin);
}

/** Round tick values to something a human would have chosen. */
export function niceTicks(min, max, count) {
  const n = count || 5;
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0];
  if (min === max) return [min];
  const raw = (max - min) / n;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const step = (norm >= 5 ? 10 : norm >= 2 ? 5 : norm >= 1 ? 2 : 1) * mag;
  const out = [];
  for (let t = Math.ceil(min / step) * step; t <= max + step * 1e-9; t += step) {
    out.push(Math.abs(t) < step * 1e-9 ? 0 : t);
  }
  return out;
}

function pathFrom(points) {
  let d = '';
  for (let i = 0; i < points.length; i++) {
    d += (i === 0 ? 'M' : 'L') + points[i][0].toFixed(2) + ' ' + points[i][1].toFixed(2);
  }
  return d;
}

/**
 * A line chart with optional shaded bands.
 *
 * series: [{ key, label, values: number[], className, dash }]
 * bands:  [{ lower: number[], upper: number[], className }]
 * x:      { values: number[], label, format }
 * marks:  [{ x, label, className }]  vertical rules, e.g. retirement age
 */
export function lineChart(spec) {
  const { x, series, bands = [], marks = [], yFormat = formatZARCompact, desc, caption, zeroLine } = spec;

  const xs = x.values;
  const all = [];
  for (const s of series) for (const v of s.values) if (Number.isFinite(v)) all.push(v);
  for (const b of bands) {
    for (const v of b.lower) if (Number.isFinite(v)) all.push(v);
    for (const v of b.upper) if (Number.isFinite(v)) all.push(v);
  }
  if (all.length === 0) all.push(0);

  let yMin = Math.min(0, Math.min(...all));
  let yMax = Math.max(...all);
  if (yMax === yMin) yMax = yMin + 1;
  const ticks = niceTicks(yMin, yMax, 5);
  yMin = Math.min(yMin, ticks[0]);
  yMax = Math.max(yMax, ticks[ticks.length - 1]);

  const sx = scale(xs[0], xs[xs.length - 1], PAD.left, W - PAD.right);
  const sy = scale(yMin, yMax, H - PAD.bottom, PAD.top);

  const kids = [];

  for (const t of ticks) {
    const y = sy(t);
    kids.push(svg('line', { class: 'grid', x1: PAD.left, x2: W - PAD.right, y1: y.toFixed(2), y2: y.toFixed(2) }));
    kids.push(svg('text', { class: 'axlabel', x: PAD.left - 7, y: (y + 3.5).toFixed(2), 'text-anchor': 'end', text: yFormat(t) }));
  }

  if (zeroLine && yMin < 0) {
    kids.push(svg('line', { class: 'zero', x1: PAD.left, x2: W - PAD.right, y1: sy(0).toFixed(2), y2: sy(0).toFixed(2) }));
  }

  for (const b of bands) {
    const up = b.upper.map((v, i) => [sx(xs[i]), sy(v)]);
    const dn = b.lower.map((v, i) => [sx(xs[i]), sy(v)]).reverse();
    kids.push(svg('path', { class: b.className || 'band', d: pathFrom(up.concat(dn)) + 'Z' }));
  }

  for (const m of marks) {
    const mx = sx(m.x);
    kids.push(svg('line', { class: m.className || 'rule', x1: mx.toFixed(2), x2: mx.toFixed(2), y1: PAD.top, y2: H - PAD.bottom }));
    kids.push(svg('text', { class: 'axlabel', x: (mx + 4).toFixed(2), y: PAD.top + 9, text: m.label }));
  }

  const xTicks = niceTicks(xs[0], xs[xs.length - 1], 6).filter((t) => t >= xs[0] && t <= xs[xs.length - 1]);
  for (const t of xTicks) {
    kids.push(svg('text', {
      class: 'axlabel', x: sx(t).toFixed(2), y: H - PAD.bottom + 15,
      'text-anchor': 'middle', text: x.format ? x.format(t) : String(Math.round(t)),
    }));
  }
  kids.push(svg('line', { class: 'ax', x1: PAD.left, x2: W - PAD.right, y1: H - PAD.bottom, y2: H - PAD.bottom }));

  for (const s of series) {
    const pts = [];
    for (let i = 0; i < s.values.length; i++) {
      if (Number.isFinite(s.values[i])) pts.push([sx(xs[i]), sy(s.values[i])]);
    }
    if (pts.length < 2) continue;
    kids.push(svg('path', { class: 'serie ' + (s.className || ''), d: pathFrom(pts) }));
    // Label at the right-hand endpoint rather than in a legend box: faster to
    // read, cheaper to draw, and it cannot be mismatched to the wrong line.
    const last = pts[pts.length - 1];
    if (s.label) {
      kids.push(svg('text', {
        class: 'axlabel', x: (last[0] - 3).toFixed(2), y: (last[1] - 6).toFixed(2),
        'text-anchor': 'end', text: s.label,
      }));
    }
  }

  const node = svg('svg', {
    viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet',
    role: 'img', 'aria-label': desc || caption || 'chart',
  },
    svg('title', { text: caption || 'Chart' }),
    svg('desc', { text: desc || '' }),
    ...kids);

  return wrap(node, caption, () => dataTable(x, series));
}

/** A single horizontal 100% stacked bar. The cheapest chart here, and the one
 *  that most often changes what someone does. */
export function splitBar(segments, caption) {
  const total = segments.reduce((a, s) => a + Math.max(0, s.value), 0) || 1;
  const kids = [];
  let x = 0;
  for (const s of segments) {
    const w = (Math.max(0, s.value) / total) * W;
    kids.push(svg('rect', { x: x.toFixed(2), y: 0, width: Math.max(0, w - 2).toFixed(2), height: 42, rx: 4, class: s.className || 'band', style: `fill:${s.colour || 'var(--accent)'};opacity:${s.opacity || 0.8}` }));
    if (w > 130) {
      kids.push(svg('text', {
        class: 'axlabel', x: (x + 10).toFixed(2), y: 25,
        style: 'fill:var(--text);font-size:11.5px',
        text: `${s.label} ${formatZARCompact(s.value)} (${Math.round((s.value / total) * 100)}%)`,
      }));
    }
    x += w;
  }
  const node = svg('svg', {
    viewBox: `0 0 ${W} 44`, preserveAspectRatio: 'xMidYMid meet', role: 'img',
    'aria-label': caption || 'split',
  }, svg('title', { text: caption || 'Split' }), ...kids);

  const legend = el('div', { class: 'chart__cap' },
    segments.map((s) => `${s.label}: ${formatZARCompact(s.value)} (${Math.round((s.value / total) * 100)}%)`).join('  ·  '));

  return el('div', { class: 'chart' }, node, legend);
}

function wrap(node, caption, tableFn) {
  const box = el('div', { class: 'chart' }, node);
  if (caption) box.appendChild(el('div', { class: 'chart__cap' }, caption));
  const details = el('details', { class: 'led' },
    el('summary', {}, 'Show the numbers'),
    tableFn());
  box.appendChild(details);
  return box;
}

function dataTable(x, series) {
  const head = el('tr', {}, el('th', {}, x.label || 'x'), series.map((s) => el('th', {}, s.label || s.key)));
  const rows = [];
  const step = Math.max(1, Math.ceil(x.values.length / 60)); // keep the table readable
  for (let i = 0; i < x.values.length; i += step) {
    rows.push(el('tr', {},
      el('td', {}, x.format ? x.format(x.values[i]) : String(x.values[i])),
      series.map((s) => el('td', {}, Number.isFinite(s.values[i]) ? formatZARCompact(s.values[i]) : '—'))));
  }
  return el('div', { class: 'tablewrap' },
    el('table', {}, el('thead', {}, head), el('tbody', {}, rows)));
}
