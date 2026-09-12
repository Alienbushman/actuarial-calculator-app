// The full retirement plan page (#/retire).
//
// One screen, both questions answered above the fold, and the chain from
// saving into drawing an income visible rather than implied. Inputs are told in
// the order a person tells the story: today, while contributing, in retirement.
// Every input that implies another number shows it beside itself, greyed — the
// "until age 55" echo is cheap and prevents the commonest misread on the page.

import { el, mount } from './dom.js';
import { computePlan, planValues, setPlan, planWith, incomeToday, PLAN_INPUTS, PLAN_GLOBALS } from './plan.js';
import { getState, setGlobal, globalMeta } from './store.js';
import { kindOf } from './calcpage.js';
import { resultCard, refusalCard, ledgerFor } from './card.js';
import { formatZAR, formatPercent } from '../lib/format.js';

function R(v) { return Number.isFinite(v) ? formatZAR(v, { decimals: 0 }) : '—'; }
function P(v, d) { return Number.isFinite(v) ? formatPercent(v, { decimals: d == null ? 2 : d }) : '—'; }

export function renderPlan() {
  const out = el('div');
  const echoes = new Map();

  function refresh() {
    const v = planValues();
    const plan = computePlan(v);
    for (const [key, node] of echoes) mount(node, echoText(key, plan));
    mount(out, answers(plan, v, getState().view));
  }

  function row(spec, isGlobal) {
    const kind = kindOf(spec.kind === 'int' ? 'num' : spec.kind);
    const v = planValues()[spec.key];
    const id = `plan-${spec.key}`;

    if (spec.kind === 'enum') {
      return el('div', { class: 'field' },
        el('label', { for: id }, spec.label),
        el('select', {
          class: 'inp', id,
          onchange: (e) => { setPlan(spec.key, e.target.value, { silent: true }); refresh(); },
        }, spec.options.map(([val, label]) => el('option', { value: val, selected: val === v }, label))));
    }

    const echo = el('div', { class: 'field__echo' });
    if (['yrs', 'dyrs', 'age'].includes(spec.key)) echoes.set(spec.key, echo);

    const input = el('input', {
      class: 'inp', type: 'text', id, inputmode: 'decimal', autocomplete: 'off',
      value: kind.print(v),
      oninput: (e) => {
        const parsed = kind.parse(e.target.value);
        const lo = isGlobal && spec.kind === 'pct' ? spec.min / 100 : spec.min;
        const hi = isGlobal && spec.kind === 'pct' ? spec.max / 100 : spec.max;
        if (parsed == null || parsed < lo || parsed > hi) { e.target.classList.add('inp--invalid'); return; }
        e.target.classList.remove('inp--invalid');
        if (isGlobal) setGlobal(spec.key, parsed, { silent: true });
        else setPlan(spec.key, parsed, { silent: true });
        refresh();
      },
    });

    return el('div', { class: 'field' },
      el('label', { for: id }, spec.label,
        spec.suffix ? el('span', { style: 'color:var(--text-muted)' }, ` (${spec.suffix})`) : null,
        spec.kind === 'pct' ? el('span', { style: 'color:var(--text-muted)' }, ' %') : null),
      input, echo);
  }

  const local = (key) => PLAN_INPUTS.find((i) => i.key === key);
  const glob = (key) => ({ ...globalMeta(key), key });

  const form = el('div', { class: 'panel' },
    el('fieldset', {}, el('legend', {}, 'Today'),
      row(glob('age'), true), row(local('pot'), false)),
    el('fieldset', {}, el('legend', {}, 'Contributing'),
      row(local('mon'), false), row(local('shape'), false), row(local('tim'), false), row(local('yrs'), false)),
    el('fieldset', {}, el('legend', {}, 'In retirement'),
      row(local('dyrs'), false), row(glob('ret2'), true), row(glob('iesc'), true)),
    el('fieldset', {}, el('legend', {}, 'Assumptions'),
      row(glob('ret'), true), row(glob('inf'), true), row(glob('fee'), true),
      el('div', { class: 'field__echo' }, 'Shared with every calculator. The drawer shows where each default comes from.')));

  refresh();

  return el('div', {},
    el('div', { class: 'page__head' },
      el('div', { class: 'eyebrow' }, 'Plan'),
      el('h1', {}, 'Plan my retirement'),
      el('p', {}, 'Your savings today, what you add each month, and the income it turns into — all in today\'s money, with the nominal figures beside them.')),
    el('div', { class: 'grid2' }, form, out),
    el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem' },
      el('a', { class: 'btn', href: '#/income-from-pot' }, 'Income from a pot I already have'),
      el('a', { class: 'btn', href: '#/money-last' }, 'How long will my money last?'),
      el('a', { class: 'btn', href: '#/monte-carlo-drawdown' }, 'What are the odds it runs out?'),
      el('a', { class: 'btn', href: '#/wrapper-compare' }, 'RA, tax-free account, or just invest?')),
    el('p', { class: 'foot' },
      'Projections, not forecasts. Returns are not guaranteed, nothing here is financial advice, and every figure is before tax unless a calculator says otherwise.'));
}

function echoText(key, plan) {
  if (key === 'yrs') return `until age ${plan.retireAge}`;
  if (key === 'dyrs') return `from age ${plan.retireAge} to ${plan.endAge}`;
  if (key === 'age') return `retiring at ${plan.retireAge}`;
  return '';
}

function answers(plan, v, view) {
  const nodes = [];

  // ── Card 1: the pot ──────────────────────────────────────────────────────
  if (plan.payoutError) {
    nodes.push(refusalCard('The plan cannot be priced', plan.payoutError.reason || plan.payoutError.message));
    return nodes;
  }
  const acc = plan.payout.accumulation;
  const potToday = acc.potInTodaysMoney.rands;
  const potNom = acc.potNominalAtRetirement.rands;
  const paidNom = plan.contributions ? plan.contributions.contributions.totalNominalCents / 100 : NaN;
  const growth = potNom - v.pot - paidNom;

  const rows = plan.path ? plan.path.rows : [];
  const ages = [v.age, ...rows.map((r) => v.age + r.year)];
  const realSeries = [v.pot, ...rows.map((r) => r.closingTodaysMoneyCents / 100)];
  const nomSeries = [v.pot, ...rows.map((r) => r.closingCents / 100)];
  const paidReal = [v.pot, ...rows.map((r) => v.pot / Math.pow(1 + v.inf, r.year) + r.contributedToDateTodaysMoneyCents / 100)];

  nodes.push(resultCard({
    label: `At ${plan.retireAge} you have`,
    headline: R(view === 'nom' ? potNom : potToday),
    unit: view === 'nom' ? 'nominal' : 'in today\'s money',
    secondary: view === 'nom' ? `${R(potToday)} in today's money` : `${R(potNom)} nominal, in ${plan.years} years`,
    sentence: `Starting from ${R(v.pot)} and adding ${R(v.mon)} a month${v.shape === 'rising' ? ', rising with inflation' : ''} for ${plan.years} years at ${P(v.ret, 1)} a year less ${P(v.fee, 1)} fees, with inflation at ${P(v.inf, 1)}.`,
    charts: [
      {
        type: 'line',
        caption: 'The pot while you save — today\'s money (solid) against nominal rands (dashed)',
        desc: `The pot grows from ${R(v.pot)} at age ${v.age} to ${R(potToday)} in today's money at ${plan.retireAge}; the nominal figure reaches ${R(potNom)}.`,
        x: { values: ages, label: 'Age', format: 'age' },
        series: [
          { key: 'real', label: 'today\'s money', values: realSeries, className: 'serie--real' },
          { key: 'nom', label: 'nominal', values: nomSeries, className: 'serie--nominal' },
        ],
        bands: [{ lower: ages.map(() => 0), upper: paidReal, className: 'band--contrib' }],
      },
      {
        type: 'split',
        caption: 'Where the pot comes from (nominal rands)',
        segments: [
          { label: 'Already saved', value: v.pot, tone: 'muted' },
          { label: 'Your contributions', value: paidNom, tone: 'muted' },
          { label: 'Growth', value: Math.max(0, growth), tone: 'accent' },
        ],
      },
    ],
  }, { flagship: true }));

  // ── Card 2: the income ───────────────────────────────────────────────────
  const inc = plan.payout.payout.income;
  const first = inc.firstPayment;
  const sensCells = [{ k: 'As assumed', v: R(first.today.rands), base: true }];
  for (const [key, label] of [['ret', 'Return before'], ['ret2', 'Return after'], ['inf', 'Inflation']]) {
    for (const d of [-0.01, 0.01]) {
      const val = incomeToday(planWith(v, { [key]: v[key] + d }));
      sensCells.push({
        k: `${label} ${P(v[key] + d, 1)}`,
        v: R(val),
        delta: Number.isFinite(val) ? signed((val - first.today.rands) / first.today.rands) : '',
        set: { key, value: v[key] + d },
      });
    }
  }

  nodes.push(resultCard({
    label: 'That pays you',
    headline: R(view === 'nom' ? first.nominal.rands : first.today.rands),
    unit: view === 'nom' ? '/ month, nominal' : '/ month in today\'s money',
    secondary: `First payment. ${R(first.nominal.rands)} a month in the rands of age ${plan.retireAge}, rising ${P(inc.escalationAnnual, 1)} a year.`,
    sentence: `Drawn down over ${plan.drawYears} years — to age ${plan.endAge} — with the pot earning ${P(v.ret2, 1)} a year less fees, the income starts at ${R(first.today.rands)} a month in today's money and the pot is spent at the end.`,
    notes: [
      { tone: 'warn', text: `Before tax. Not guaranteed and not for life: if you live past ${plan.endAge} this income stops. Returns are assumed, not promised.` },
    ],
    sensitivity: {
      cells: sensCells,
      caption: 'One percentage point either way. Click a cell to adopt it. Small changes in assumptions move this a lot — which is why it is a projection.',
    },
    basis: [
      { k: 'return', v: P(v.ret) }, { k: 'in retirement', v: P(v.ret2) }, { k: 'CPI', v: P(v.inf) },
      { k: 'fees', v: P(v.fee) }, { k: 'income escalation', v: P(v.iesc) },
      { k: 'contributions', v: plan.timing === 'advance' ? 'start of month' : 'end of month' },
      { k: 'income', v: 'start of month, stepping annually' },
    ],
    assumptions: ledgerFor(PLAN_GLOBALS.filter((k) => k !== 'age')),
    method: 'Fees are netted off the annual return as (1+i)(1−f)−1 before converting to a monthly rate. Today\'s money deflates by CPI compounded annually. The income is a fixed-term drawdown: level-escalating payments whose present value equals the pot.',
  }, { flagship: true }));

  return nodes;
}

function signed(f) {
  if (!Number.isFinite(f)) return '';
  if (Math.abs(f) < 0.0005) return '± 0%';
  return `${f > 0 ? '▲' : '▼'} ${Math.abs(f * 100).toFixed(Math.abs(f) < 0.1 ? 1 : 0)}%`;
}
