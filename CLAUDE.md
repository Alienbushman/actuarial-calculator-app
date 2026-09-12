# Actuarial Calculator — Agent Guide

A single self-contained web page of actuarial and personal-finance calculators,
South African by default. Mounted at `/actuarial/` on alienbushman.com by the
sibling `alienbushman-website` orchestrator.

The two questions it exists to answer, in the user's words — treat them as
acceptance tests:

- "if I put 20,000 a month away for 20 years given x interest rate and y rate of
  inflation what is that in today's money"
- "if I have x lumpsum today, and I contribute X per month for the next 20 years,
  what will the monthly payout be"

Both live in `src/ui/plan.js` as ONE model (accumulation then drawdown). The plan
page (`planview.js`) is the landing view; both of its answer cards render from that
one model and must never compute separately.

## Non-negotiables

### 1. Name guard
Applies to every alienbushman.com sub-app. The operator's real name, address and
erf number are forbidden in any committed file, filename or commit message. The
strings live only in the untracked `.nameguard`; `scripts/nameguard.sh` checks
contents, filenames and commit metadata including bodies; `.githooks/pre-push`
enforces it. Run `./scripts/install-hooks.sh` once per clone. Commit author:
`Alienbushman <Alienbushman@users.noreply.github.com>`. There is no CI, on purpose
— see the header of `scripts/nameguard.sh`. If history ever contains a forbidden
string, flag it; never rewrite history autonomously.

### 2. Never present a number as authoritative that cannot be sourced
Every statutory or "typical" figure lives in `src/lib/assumptions.js` as
`{value, unit, asOf, sourceUrl, tier, confidence, note}`. Tiers: `law`,
`statistic` (goes stale on a known schedule — CPI, repo), `assumption` (no source:
returns, fees, volatility, "typical" drawdown). Never hardcode one in a formula or
a calculator; read it through the active set (`ctx.set` in a calculator). Figures
were verified against primary sources on 2026-09-10 for the 2026/27 tax year —
re-verify every 1 March and after every MPC/CPI release.

### 3. Refuse rather than guess
The lib throws typed errors carrying a plain-English `reason`, and the UI renders
them as refusal cards. Do not "fix" a refusal by supplying a default. In
particular:
- An ANNUAL rate is never a bare number. `rates.annualEffective()` /
  `annualNominal(v, m)` tag it; `perPeriod()` is the only way out. This kills the
  i/12 trap (9% effective vs 9% nominal-monthly is R580k over 20 years on R20k/m).
- Volatility is tagged too (`risk.simpleAnnualSd` / `logAnnualSd`).
- Timing (`arrear` / `advance`) and escalation frequency are always explicit.
- A payout carries its term. A life-contingent number carries its mortality basis,
  and the only basis shipped is an ILLUSTRATIVE Makeham — never present it as a quote.

### 4. Money is integer cents at every boundary
Schedules accumulate in integer cents and reconcile exactly (`strictEqual`, no
tolerance); the final row absorbs the residue and says so. Closed forms round
once, at the end. Rounding is half away from zero with a 15-significant-digit
pre-round (`money.roundMoney`).

### 5. Today's money is primary
Real is the big number and nominal secondary, everywhere, unless the user flips
the header toggle. The exact Fisher relation, never `nominal − inflation`.

### 6. The investment comparison is like-for-like or it is refused
`src/lib/invest.js` (wrappers: RA, TFSA, discretionary, endowment, cash, bond
prepayment) and `src/lib/property.js` (a geared buy-to-let) compare the SAME cash
flows after tax and fees in today's money. The rules that keep that honest: one
shared gross return, stamped as such; the RA is always a BRACKET (after-tax cash
only, and cash plus the PV of the compulsory income) with the refund fork shown,
never one number; a TFSA leg whose contributions exceed the caps diverts the
excess to a taxable side account rather than pricing the 40% penalty as if it
were the wrapper's tax; CGT timing is bracketed (held to the end vs realised
annually), never a guessed turnover; the interest exemption and CGT exclusion are
credited only by `assumption.allowances.shareAvailable` (default 0); dividends are
split local / REIT / foreign because each is taxed differently; s20A ring-fencing
is modelled with its three-of-five trigger and the (unverified) top-bracket gate;
property IRR runs on the MONTHLY investor cash flows. Owner-occupied buy-vs-rent
is owned by a sibling project and is refused by name, not approximated. The
endowment leg refuses until `endowment.dividendsTaxApplies` has a sourced record.

## Architecture

- `src/lib/` — pure maths. No DOM, no `Date`, no `Math.random` (a seeded PRNG is
  passed in), no network. Enforced by `test/build.test.js`.
- `src/ui/` — the page. `calcs/*.js` are calculator DESCRIPTORS whose `compute()`
  returns plain data (see the contract at the top of `calcs/common.js`); `card.js`
  renders it. That split is what lets `test/registry.test.js` run every calculator
  headless.
- `scripts/build.js` inlines everything into ONE `dist/index.html` with zero
  subresources, as a classic `<script>` (module scripts fail on `file://`). The
  page is therefore correct at any mount point and knows nothing about
  `/actuarial/`. `assertSelfContained()` refuses to write a page that references
  anything by URL.

### The inliner dialect
The build is a line-preserving transform over a strict subset of ESM, and fails
loudly outside it:
- imports: one per line, single-quoted, relative, `.js`, all at the top —
  `import { a, b as c } from './x.js';` or `import * as ns from './x.js';`
- no multi-line import braces, default imports/exports, `export *`,
  `export … from`, dynamic imports, top-level `await`, `export let`/`var`
- never write `import(` anywhere, even in a comment

## Commands

```bash
node --test                 # NOT `node --test test/` (fails on Node 25)
node scripts/build.js       # dist/index.html (gitignored)
node scripts/serve.js       # http://127.0.0.1:8123/
./scripts/nameguard.sh      # the name guard, by hand
```

## Deploy

`alienbushman-website` builds this repo's `Dockerfile` as service `actuarial`,
proxies `/actuarial/` to it with the prefix stripped, and `update.sh` asserts the
served `<meta name="x-actuarial-build">` stamp equals the commit it just pulled.
The root nginx resolves this upstream per request, so if this container is down
only `/actuarial/` fails. Do not rebuild or restart the shared stack yourself —
that is the operator's `bash update.sh`.
