# VeriOdds Agent — AI mispricing flags for Solana prediction markets

An AI agent layer on top of [VeriOdds](https://rush69.github.io/audit-market/) (a Solana
prediction-market app) that polls live **CoinGecko API** prices, scores every live VeriOdds
market for mispricing, and flags + explains the ones where the market-implied YES price
diverges from a simple price-based fair value. Built for the **Solana Long Tail hackathon**
(CoinGecko API + Superteam, **AI-agents track**), 2–15 December 2026.

Data by CoinGecko API. VeriOdds markets are read from Solana devnet — read-only demo,
no trades executed, no wallet, no funds.

## What's new — built 2–15 December 2026

This repo is the **new agent layer only**. Everything listed here was built inside the
Long Tail build window (1–15 Dec 2026) and is the work being judged:

| New in this repo | File(s) |
|---|---|
| CoinGecko client — batched price polling, credit-budget guard, 429 backoff, env-based Demo/Analyst switch | `agent/coingecko.ts`, `agent/spike-coingecko.ts` |
| Mispricing scorer — fair-value model + plain-language explanations | `agent/scorer.ts` |
| Agent loop — one full cycle, writes the flag store + market snapshot | `agent/run-agent.ts` |
| Flag store + market snapshot (generated output, re-run to refresh) | `agent/flags.json`, `agent/markets-snapshot.json` |
| VeriOdds reader — read-only devnet market decoder | `veriodds-read/markets.ts`, `veriodds-read/read-markets.ts` |
| Demo UI — flag cards + full scored-markets table | `app/index.html`, `app/app.js`, `app/style.css` (+ labelled `app/sample-*.json` fallback data) |
| Config + build files | `agent/.env.example`, `package.json`, `tsconfig.json` |

**What is NOT new work (pre-existing, not part of the judged work):** the VeriOdds
prediction-market program itself — `audit-market`, program ID
`CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs`, deployed to Solana devnet on
1 December 2026 and already submitted to the separate Solana Foundation "Perps and
Prediction Markets" hackathon. The agent only **reads** that program's on-chain state
via public RPC; it does not modify the program, its repo, or any market. The VeriOdds
app/repo lives separately and is untouched by this project.

**Eligibility note:** extending an existing project with new, clearly separate work built
inside the hackathon window is allowed for Long Tail (verified live 2 Dec 2026); judges
score the new agent-layer work listed above. This README, the submission, and the demo
video all state exactly what is new.

## How it works

1. **Read** — `veriodds-read/markets.ts` fetches all Market accounts owned by the
   VeriOdds program on devnet (`getProgramAccounts`, public RPC), decodes them (Borsh),
   and derives each market's asset (SOL/BTC/ETH), threshold price, expiry, status, and
   implied YES probability from its pools (live order flow) or share totals.
2. **Price** — `agent/coingecko.ts` polls CoinGecko `/simple/price` (one batched call
   for SOL + BTC + ETH) every 5 minutes. For ended/resolved markets it fetches the
   CoinGecko price at expiry via `/coins/{id}/market_chart/range`.
3. **Score** — `agent/scorer.ts` computes a fair YES probability (see "The scorer
   model" below) and flags markets where `|implied − fair| ≥ 0.20` (20 points),
   with a two-sentence plain-language explanation citing the actual numbers.
4. **Show** — `app/` renders the flags and the full scored-markets table. The UI
   reads `agent/flags.json` + `agent/markets-snapshot.json` when they exist, falls
   back to clearly-labelled sample data otherwise, and never executes a trade.

### File map

```
solana-long-tail/
├── README.md                  # this file
├── package.json               # scripts + deps (@solana/web3.js, bs58, tsx, typescript)
├── tsconfig.json              # strict, NodeNext
├── agent/
│   ├── .env.example           # config template — NO real key, ever
│   ├── coingecko.ts           # CoinGecko client + credit budget + backoff
│   ├── scorer.ts              # fair-value model + flag rules + explanations
│   ├── run-agent.ts           # agent loop: --once (default) / --loop
│   ├── spike-coingecko.ts     # one-shot CoinGecko connectivity spike
│   ├── flags.json             # generated flag store (24 flags, 2 Dec 2026 run)
│   └── markets-snapshot.json  # generated snapshot of all 31 scored markets
├── veriodds-read/
│   ├── markets.ts             # read-only devnet market reader/decoder
│   └── read-markets.ts        # CLI: print all live markets as a table
├── app/
│   ├── index.html / app.js / style.css   # static demo UI (no build step)
│   └── sample-flags.json / sample-markets-snapshot.json  # labelled sample data
└── phase0/ phase1/           # build log: rules, eligibility, per-slice reports
```

## How to run

```bash
cd solana-long-tail
npm install

# 1. One agent cycle (reads devnet + CoinGecko, writes agent/flags.json
#    and agent/markets-snapshot.json):
npm run agent
#    or: npx tsx agent/run-agent.ts --once
#    Continuous polling every 5 min: npm run agent-loop

# 2. Just the market reader:
npm run read-markets

# 3. Serve the demo UI — from the PROJECT ROOT (not from app/):
python3 -m http.server 8123
#    then open http://127.0.0.1:8123/app/index.html
#    (file:// will NOT work — the page fetches ../agent/*.json over HTTP)
```

### Configuration

Copy `agent/.env.example` to `agent/.env` for local runs and fill in values there.
**Never commit a real API key.** The only secret-adjacent setting is
`COINGECKO_API_KEY`; leave it blank for keyless Demo-tier access.

| Variable | Default | Notes |
|---|---|---|
| `COINGECKO_HOST` | `https://api.coingecko.com/api/v3` | Analyst/Pro: `https://pro-api.coingecko.com/api/v3` |
| `COINGECKO_API_KEY` | _(blank)_ | Optional on Demo; required for Analyst/Pro |
| `COINGECKO_API_KEY_HEADER` | `x-cg-demo-api-key` | Pro: `x-cg-pro-api-key` |
| `COINGECKO_POLL_INTERVAL_MS` | `300000` (5 min) | Hard floor 60000 (1 min) |
| `COINGECKO_DAILY_CREDIT_BUDGET` | `10000` (code default) | **Set to `300` on Demo** — see credit notes |
| `VERIODDS_RPC` | `https://api.devnet.solana.com` | Fallback: `https://devnet.rpcpool.com` |

## CoinGecko credit notes

- One batched `/simple/price` poll (all 3 assets) = **1 credit**. A full agent cycle
  costs **3 credits** (1 price poll + up to 2 history calls for retrospective
  markets); in `--loop` mode, history is cached per process, so steady state is
  **1 credit/cycle**.
- At 5-minute polling: 288 credits/day = **8,640 credits/month**, inside the free
  **Demo tier cap of 10,000/month** — with only ~15% headroom. Do not poll faster
  than 5 minutes on Demo.
- ⚠️ The code default daily budget is 10,000 — that would burn the whole monthly
  Demo cap in one day. `agent/.env.example` sets the safe operating value of
  **300/day**; keep it at 300 on Demo and raise it only on a paid/Analyst plan.
- **Demo → Analyst switch:** free Analyst plan for registered builders (500k
  credits/mo, 500/min, REST + WebSocket, free until 31 Dec 2026) is claimed via the
  CoinGecko form — see the checklist below. Switching is a config change only:
  `COINGECKO_HOST` + `COINGECKO_API_KEY_HEADER` + key in local `.env`. After
  31 Dec the key falls back to Demo limits (whether it downgrades or dies on
  1 Jan is unverified — the agent is designed for the Demo fallback).

## The scorer model (v1 heuristic — not a pricing claim)

A VeriOdds market pays YES when the asset price is at/above a USD threshold at
expiry. Fair YES probability is a logistic function of the price's distance from
the threshold, measured in units of a volatility proxy: the 24h price change
(floored at 1%, capped at 20%) is the only volatility proxy the free CoinGecko tier
provides, with a damped momentum nudge and a time-decay factor so the same price
lead means less with 7 days left than with 10 minutes left. A market is flagged
when the implied YES price (from pools, else share totals, else the 50% seed)
diverges from fair value by ≥ 20 points. Retrospective flags (ended/resolved
markets scored against the CoinGecko price at expiry) are "worth a look" signals,
not proven mispricings — share totals accumulate over a market's whole life and
pools are swept to zero after payouts are claimed.

## Live results so far (2 Dec 2026)

- **31 VeriOdds markets** read from devnet (0 open, 15 ended, 16 resolved),
  **31/31 scored, 0 unscored**. **24 flags** (8 YES_OVERPRICED, 16 YES_UNDERPRICED).
- **3 CoinGecko credits per agent cycle.** Sharpest flag: SOL market `AbFLsXJD…`,
  $80.70 threshold, implied 100% vs fair 4% (96 points).
- **Caveat:** 0 open markets exist on devnet right now, so LIVE mode has only been
  verified synthetically — the 24 flags are retrospective. A fresh open market is
  needed for a true end-to-end live-mode check and for the strongest demo footage.
- Resolution cross-check: for 14 of 16 resolved markets the CoinGecko price at
  expiry agrees with the on-chain resolution; the 2 disagreements are sub-$0.10
  near-threshold cases (Pyth settlement vs CoinGecko hourly price).

## Track note

**Default track: AI agents** — the agent researches, monitors, and acts (flags +
explains) on live CoinGecko data. The alternative is **Trading and financial
markets** (natural fit for a prediction-market tool); the track choice is
**undecided, defaulting to AI-agents** — one project, one track.

## Attribution

**Data by CoinGecko API** — shown in the demo UI footer and wherever CoinGecko
data appears. VeriOdds market data is read from the Solana devnet program
`CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs`.

---

## Submission checklist (Superteam Earn — Long Tail)

Status as of 2 Dec 2026. Items marked **TODO / needs Rico** are not done and must
not be presented as done.

| # | Submission item | Status |
|---|---|---|
| 1 | Public GitHub repo with this code | **TODO — needs Rico** (repo not created yet; see below) |
| 2 | Project name | **TODO — needs Rico** (working name: "VeriOdds Agent"; confirm final name) |
| 3 | Demo video ≤ 3 minutes | **TODO — NOT YET MADE — biggest remaining item** |
| 4 | Role of the CoinGecko API (written explanation) | **DONE (draft)** — CoinGecko prices are core: the agent's polling + scoring + explanations all depend on them; see "How it works" above |
| 5 | How the project uses Solana | **DONE (draft)** — reads VeriOdds market state from the Solana devnet program `CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs`; read-only, no transactions |
| 6 | Team X handles | **TODO — needs Rico** |
| 7 | "Data by CoinGecko API" attribution | **DONE** — in the demo UI footer + this README |
| 8 | No leaked API keys | **DONE** — secret sweep clean (see Repo hygiene, 2 Dec); `.env.example` has a blank key; no real `.env` exists |
| 9 | Working product using Solana + CoinGecko | **DONE** — agent loop + UI verified live 2 Dec (see "Live results") |
| 10 | Track selection | **TODO — needs Rico** — default AI-agents; confirm, or switch to Trading & financial markets |
| 11 | CoinGecko API-access form (Analyst key) | **TODO — needs Rico** — by **12 Dec 23:59 UTC** (see below) |

**Deadlines:** submissions close **15 Dec 2026, 23:59 UTC = Wednesday 16 Dec 2026,
06:59 WIB**. Results announced **22 Dec 2026, 12:00 UTC = 19:00 WIB**.

### Rico must do himself (exact steps)

1. **Superteam Earn profile** — go to <https://superteam.fun> on your phone,
   sign in / create your profile (Google / wallet / email — follow the flow there).
   Needed before the API form (it asks for your Earn profile link) and before
   submitting.
2. **CoinGecko API-access form — by 12 Dec 23:59 UTC** — open
   <https://tally.so/r/4arjxO> and fill it with: your email, your name, your
   Superteam Earn profile link, your country of residence (required), X handle
   (optional), GitHub (optional). The Analyst key is emailed to you, free until
   31 Dec 2026. This form is **not** the project submission. Paste the key into a
   local `agent/.env` only — never into the repo, never into chat.
3. **Create the public GitHub repo + push this folder** — create a new public repo
   on GitHub, then from this folder:
   `git init && git add . && git commit -m "VeriOdds Agent — Long Tail hackathon" && git push`.
   The `.gitignore` in this folder already excludes `node_modules/` and `.env`.
   (Optional but recommended: create one fresh open VeriOdds market on devnet
   before recording, so the demo shows a live flag, not only retrospective ones.)
4. **Record the demo video (≤ 3 minutes)** — screen-record the UI at
   `http://127.0.0.1:8123/app/index.html` with real agent output, show the agent
   running (`npm run agent`), and say on camera/on screen: what is new in this
   repo vs the pre-existing VeriOdds program, that CoinGecko prices drive the
   scoring, and that the agent is read-only on Solana devnet.
5. **Submit on the Long Tail Earn listing** — open
   <https://superteam.fun/earn/hackathon/long-tail/>, fill in the project name,
   repo link, demo video link, role of the CoinGecko API, how it uses Solana,
   team X handles, and track — **before Wed 16 Dec 06:59 WIB**.

### Repo hygiene (verified 2 Dec 2026)

- Secret sweep of the whole folder: no `x-cg-*` key values, no `api_key = "..."`
  assignments, no 88-char base58 strings, no Solana keypair arrays, no
  password/secret/token values — **clean**. `.env.example` has a blank
  `COINGECKO_API_KEY`; no real `.env` file exists anywhere in the folder.
- `npx tsc --noEmit -p .` — **passes clean** (strict).
- The VeriOdds repo (`~/workspace/solana-perps-prediction/audit-market/`) was
  **not modified** by this build — `git status` shows no tracked-file changes
  (only pre-existing untracked files).
- `agent/flags.json` + `agent/markets-snapshot.json` exist, are valid JSON, and
  carry the expected top-level keys (`generatedAt`, `prices`, `flags[]` /
  `markets[]`, `summary`).
- Full hygiene report: `phase1/slice-E-readme-2026-12-02.md`.
