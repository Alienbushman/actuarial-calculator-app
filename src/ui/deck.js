// The Answer Deck — what a cold load shows.
//
// Not a directory of forty tiles. Two live cards that ARE the user's two
// questions, with the numbers inside the sentences as editable inputs: the user
// edits the question, not a form. Both cards are views onto the one plan in
// plan.js, so editing R20 000 in one changes the other — the two questions are
// the accumulation and drawdown halves of a single plan, and the page must
// never let them drift apart.

import { el, mount } from './dom.js';
import { computePlan, planValues, setPlan, planWith, incomeToday, contributionsToday } from './plan.js';
import { setGlobal, getState } from './store.js';
import { kindOf } from './calcpage.js';
import { formatZAR, formatZARCents, formatPercent } from '../lib/format.js';

function R(v) { return Number.isFinite(v) ? formatZAR(v, { decimals: 0 }) : '—'; }
/** Integer cents, formatted from their exact digits rather than via a float. */
function RC(c) { return Number.isInteger(c) ? formatZARCents(c, { decimals: 0 }) : R(c / 100); }
function P(v) { return Number.isFinite(v) ? formatPercent(v, { decimals: 1 }) : '—'; }

const LIMITS = {
  mon: [0, 1e8], yrs: [1, 70], pot: [0, 1e10], dyrs: [1, 60],
  ret: [-0.2, 0.4], inf: [-0.05, 0.3], ret2: [-0.2, 0.4],
};

const GLOBAL_KEYS = new Set(['ret', 'inf', 'ret2']);

const LABELS = {
  mon: 'monthly contribution in rands', yrs: 'years of contributions', pot: 'lump sum you have today',
  dyrs: 'years of income', ret: 'return before retirement, percent a year',
  inf: 'inflation, percent a year', ret2: 'return after retirement, percent a year',
};

export function renderDeck() {
  const bound = new Map();
  const outA = el('div');
  const outB = el('div');
  const v0 = planValues();

  function refresh() {
    const v = planValues();
    const plan = computePlan(v);
    const view = getState().view;
    mount(outA, answerA(plan, v, view));
    mount(outB, answerB(plan, v, view));
  }

  /** An input inside a sentence. Every copy of the same key stays in step. */
  function inl(key, kindName, cls) {
    const kind = kindOf(kindName);
    const input = el('input', {
      class: 'inl ' + (cls || ''), type: 'text', inputmode: 'decimal',
      autocomplete: 'off', spellcheck: 'false', 'aria-label': LABELS[key],
      value: kind.print(v0[key]),
      oninput: (e) => {
        const p = kind.parse(e.target.value);
        const [lo, hi] = LIMITS[key];
        if (p == null || p < lo || p > hi) {
          e.target.style.color = 'var(--danger)';
          e.target.setAttribute('aria-invalid', 'true');
          return;
        }
        e.target.style.color = '';
        e.target.removeAttribute('aria-invalid');
        if (GLOBAL_KEYS.has(key)) setGlobal(key, p, { silent: true });
        else setPlan(key, p, { silent: true });
        for (const other of bound.get(key)) if (other !== e.target) other.value = kind.print(p);
        refresh();
      },
    });
    if (!bound.has(key)) bound.set(key, []);
    bound.get(key).push(input);
    return input;
  }

  const shape = el('select', {
    class: 'inl', style: 'width:auto;text-align:left', 'aria-label': 'whether the contribution rises',
    onchange: (e) => { setPlan('shape', e.target.value, { silent: true }); refresh(); },
  },
    el('option', { value: 'level', selected: v0.shape !== 'rising' }, 'the same rands every month'),
    el('option', { value: 'rising', selected: v0.shape === 'rising' }, 'rising with inflation each year'));

  const cardA = el('article', { class: 'qcard', id: 'card-accumulate' },
    el('div', { class: 'eyebrow' }, 'Question 1 · what will it be worth'),
    el('p', { class: 'qcard__q' },
      'If I put R', inl('mon', 'money', 'inl--wide'), ' a month away for ',
      inl('yrs', 'num', 'inl--narrow'), ' years — ', shape, ' — earning ',
      inl('ret', 'pct', 'inl--pct'), '% a year while inflation runs at ',
      inl('inf', 'pct', 'inl--pct'), '%, what is that in today\'s money?'),
    outA);

  const cardB = el('article', { class: 'qcard', id: 'card-income' },
    el('div', { class: 'eyebrow' }, 'Question 2 · what will it pay me'),
    el('p', { class: 'qcard__q' },
      'If I have R', inl('pot', 'money', 'inl--wide'), ' today and add R',
      inl('mon', 'money', 'inl--wide'), ' a month for ', inl('yrs', 'num', 'inl--narrow'),
      ' years, then draw an income for ', inl('dyrs', 'num', 'inl--narrow'),
      ' years while the pot earns ', inl('ret2', 'pct', 'inl--pct'), '%, what does it pay each month?'),
    outB);

  refresh();

  return el('div', {},
    el('div', { class: 'page__head' },
      el('div', { class: 'eyebrow' }, 'Actuarial calculator'),
      el('h1', {}, 'What will my money be worth — and what will it pay me?'),
      el('p', {}, 'Change any underlined number. Everything is in today\'s money unless it says otherwise, and every assumption is shown, dated and editable.')),
    el('div', { class: 'deck' }, cardA, cardB),
    el('div', { style: 'display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem' },
      el('a', { class: 'btn btn--accent', href: '#/retire' }, 'Open the full plan →'),
      el('a', { class: 'btn', href: '#/income-from-pot' }, 'Income from a pot I already have'),
      el('a', { class: 'btn', href: '#/money-last' }, 'How long will my money last?'),
      el('a', { class: 'btn', href: '#/monte-carlo-drawdown' }, 'What are the odds it runs out?')),
    el('p', { class: 'foot' },
      'Projections, not forecasts. Returns are not guaranteed, nothing here is financial advice, and every figure is before tax unless a calculator says otherwise.'));
}

function refusal(err) {
  return el('div', { class: 'refusal', style: 'margin-top:.6rem' },
    el('h3', {}, 'No answer for these numbers'),
    el('p', { style: 'margin:0' }, (err && (err.reason || err.message)) || 'The inputs do not describe a calculation this can do.'));
}

function answerA(plan, v, view) {
  if (plan.contributionsError) return refusal(plan.contributionsError);
  const c = plan.contributions;
  const other = v.shape === 'rising' ? plan.level : plan.rising;
  const today = c.todaysMoneyCents / 100;
  const nominal = c.nominalCents / 100;
  const paid = c.contributions.totalNominalCents / 100;
  const paidToday = c.contributions.totalTodaysMoneyCents / 100;
  const lo = contributionsToday(planWith(v, { ret: v.ret - 0.01 }));
  const hi = contributionsToday(planWith(v, { ret: v.ret + 0.01 }));

  const big = view === 'nom' ? nominal : today;
  const bigUnit = view === 'nom' ? ' nominal' : ' in today\'s money';
  const small = view === 'nom'
    ? `${R(today)} in today's money`
    : `${R(nominal)} in the rands of ${plan.years} years from now`;

  const otherLine = v.shape === 'rising'
    ? `Kept at the same R${formatZAR(v.mon, { decimals: 0 }).replace(/^R\s?/, '')} every month instead, it would come to ${RC(other.todaysMoneyCents)} in today's money.`
    : `If the contribution rose with inflation each year instead, it would come to ${RC(other.todaysMoneyCents)} in today's money.`;

  return el('div', {},
    el('div', { class: 'result__headline', style: 'font-size:clamp(1.8rem,4.5vw,2.5rem)' }, R(big), el('span', { class: 'result__unit' }, bigUnit)),
    el('div', { class: 'result__secondary' }, small),
    el('p', { class: 'result__sentence' },
      `You would pay in ${R(paid)} over ${plan.years} years — ${R(paidToday)} in today's money — so growth after ${P(v.fee)} fees adds ${R(today - paidToday)} of real buying power. ${otherLine}`),
    el('div', { class: 'sens__cap' },
      `${R(lo)} to ${R(hi)} if the return is one percentage point lower or higher.`));
}

function answerB(plan, v, view) {
  if (plan.payoutError) return refusal(plan.payoutError);
  const p = plan.payout;
  const inc = p.payout.income;
  const first = inc.firstPayment;
  const loPlan = planWith(v, { ret: v.ret - 0.01, ret2: v.ret2 - 0.01 });
  const hiPlan = planWith(v, { ret: v.ret + 0.01, ret2: v.ret2 + 0.01 });

  const big = view === 'nom' ? first.nominal.rands : first.today.rands;
  const bigUnit = view === 'nom' ? ' / month, nominal' : ' / month in today\'s money';

  return el('div', {},
    el('div', { class: 'result__headline', style: 'font-size:clamp(1.8rem,4.5vw,2.5rem)' }, R(big), el('span', { class: 'result__unit' }, bigUnit)),
    el('div', { class: 'result__secondary' },
      view === 'nom'
        ? `${R(first.today.rands)} a month in today's money — the first payment`
        : `The first payment: ${R(first.nominal.rands)} a month in the rands of ${plan.years} years from now, then rising ${P(inc.escalationAnnual)} a year`),
    el('p', { class: 'result__sentence' },
      `After ${plan.years} years the pot is ${R(p.accumulation.potInTodaysMoney.rands)} in today's money (${R(p.accumulation.potNominalAtRetirement.rands)} nominal). Drawn down over ${plan.drawYears} years it pays this until the pot is spent.`),
    el('div', { class: 'note note--warn', style: 'margin:.6rem 0 0' },
      `Before tax. Not guaranteed, and not for life — a ${plan.drawYears}-year drawdown that ends at R0. `,
      el('a', { href: '#/lifetime-income' }, 'An income for life'), ' is a different calculation.'),
    el('div', { class: 'sens__cap' },
      `${R(incomeToday(loPlan))} to ${R(incomeToday(hiPlan))} a month if returns are one percentage point lower or higher throughout.`));
}
