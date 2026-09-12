# Actuarial Calculator

Retirement, savings, drawdown, debt, South African tax and life-contingency
calculators — in one self-contained web page with no dependencies.

It answers questions like:

- *If I put R20 000 a month away for 20 years, what is that worth in today's money?*
- *If I have R250 000 today and add R20 000 a month for 20 years, what monthly income will it pay?*
- *How long will my money last? What are the odds it runs out while I'm alive?*
- *What does my bond cost, and should I pay it down or invest?*
- *What tax do I pay on a retirement lump sum, or a two-pot withdrawal?*
- *Same money, after tax: retirement annuity, tax-free savings account, unit trusts, an endowment, cash, or paying down the bond — which ends up ahead? And does a geared buy-to-let beat the same rands in a portfolio?*

Live at **[alienbushman.com/actuarial/](https://alienbushman.com/actuarial/)**.

## What makes it different

- **Today's money first.** Every projected figure is shown in today's buying power,
  with the nominal figure beside it — never the other way round.
- **Every assumption is dated and sourced.** Figures come in three kinds: *law*
  (a gazette or SARS table behind it), *published* (a statistic that goes stale on a
  known schedule) and *assumption* (no source at all — a guess). The app shows which
  is which, links the source, and lets you edit every one.
- **It refuses rather than guesses.** "9% a year" is ambiguous between effective and
  nominal-compounded-monthly; a payout with no term is not an answer; there is no
  published South African mortality table here. Where an answer would need a guess,
  the app says what is missing instead of inventing a number.
- **Every result carries its basis** — the rates, the timing convention, the fee
  treatment — so it can be checked in a spreadsheet, and a sensitivity strip shows
  how much it moves if an assumption is one point out.
- **Money reconciles to the cent.** Schedules run in integer cents, and the columns
  sum exactly.

Nothing here is financial advice. Projections are projections.

## Run it

No install step — there are no dependencies.

```bash
node scripts/build.js        # writes dist/index.html
```

Then either double-click `dist/index.html`, or:

```bash
node scripts/serve.js        # http://127.0.0.1:8123/
```

## Test

```bash
node --test
```

(Not `node --test test/` — on Node 25 that resolves `test/` as a module and fails.)

The suite covers the maths against independently derived worked examples
(`test/golden/*.json`, each citing where its expected value came from), property
checks, every calculator run on its own defaults, and the build's single-file
guarantee.

## Deploy

The `Dockerfile` runs the tests, builds the page with the commit stamped in, and
serves it from nginx. It is mounted at `/actuarial/` by
[alienbushman-website](https://github.com/Alienbushman/alienbushman-website), whose
`update.sh` pulls this repo, rebuilds, and checks the served page carries the commit
it just pulled.

The page has no subresources at all — every script, style and icon is inlined — so it
works unchanged at any path, including from `file://`.

## Layout

```
src/lib/     the maths — pure functions, no DOM, tested in Node
src/ui/      the page: shell, styles, and the calculator catalogue (src/ui/calcs/)
scripts/     build (the inliner), a static server, the name guard
test/        node --test suites and golden worked examples
```

## Contributing

Run `./scripts/install-hooks.sh` once per clone. It enables the pre-push name guard.
