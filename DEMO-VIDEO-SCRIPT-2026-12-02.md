# Long Tail demo video — narration script (≤3 min)

Prepared 2026-12-02 ~13:45 WIB for the Solana Long Tail submission.
Target length ~2:40. All numbers are from Phase 1 (verified live 2026-12-02):
31/31 devnet markets decoded, 24 flagged (8 YES_OVERPRICED, 16 YES_UNDERPRICED),
sharpest divergence 0.96. No secrets in this file — the CoinGecko key stays
in Rico's email only and is never shown on screen.

## Narration (English, ~300 words, ~150 wpm ≈ 2:00 + pauses)

**[0:00–0:15 — Hook, over the demo UI]**
Prediction markets are only as good as their prices. When the crowd's price
drifts away from what the market should be worth, somebody is leaving money
on the table — and nobody notices until it's too late. This agent notices.

**[0:15–0:45 — What it is, over the agent running]**
This is an AI agent layer on top of VeriOdds, my Solana prediction market.
Every five minutes it polls CoinGecko for live SOL, BTC and ETH prices,
reads every market live on Solana devnet, and scores each one for
mispricing — then flags it and explains why, in plain language.

**[0:45–1:30 — Demo walkthrough, over the flag cards]**
Here it is running. Thirty-one markets read, zero failures, twenty-four
flagged. Eight where YES is overpriced, sixteen where YES is underpriced.
Take this one: SOL above $73.33. The market implies a 92% chance of YES —
but against the live price, fair value is 59%. That's a 33-point gap.
And the sharpest flag in the whole set: a market priced at 100% YES when
fair value is 4%. A 96-point divergence, caught automatically.

**[1:30–2:05 — How the scoring works, over the scorer code]**
The score is a fair-value heuristic: a logistic curve of price versus
threshold, nudged by 24-hour momentum, and decayed over time so stale
markets count for less. Every flag comes with its reasoning — implied
probability, fair value, divergence — so a trader can check the agent's
work instead of trusting a black box. It costs nothing to run: three
CoinGecko credits per cycle, inside the free tier.

**[2:05–2:30 — Honest caveat, over the markets table]**
One honest note: right now there are no open markets on devnet, so these
twenty-four flags are retrospective — the agent re-scored markets that
already resolved. The scoring, the live-price polling and the UI are all
verified live; the moment a fresh market opens, the same loop flags it
in real time.

**[2:30–2:40 — Close, over the README "What's new" section]**
Built 2–15 December 2026 as a new agent layer on VeriOdds. Code, demo and
write-up are linked below. Thanks for watching.

## Shot list (screen-record on Rico's laptop or phone)

1. Demo UI open at `app/index.html` — scroll through the 24 flag cards,
   pause on the SOL $73.33 card ("Implied YES 92% / Fair YES 59% /
   Divergence: 33%").
2. Terminal: `npx tsx agent/run-agent.ts --once` — show it finishing and
   rewriting `flags.json`.
3. `agent/scorer.ts` open — highlight the logistic + momentum + time-decay
   lines, no scrolling through the whole file.
4. Markets table — show the 31 rows and the "retrospective" badges.
5. README "What's new — built 2–15 Dec 2026" section, 3 seconds.
6. NEVER on screen: the CoinGecko API key, any `.env` file, any wallet
   keypair or seed phrase. The demo UI shows "Data by CoinGecko API"
   attribution already — that stays in frame.

## Recording notes

- Voiceover first, then cut the screen recording to match — the narration
  above is timed to the shots, not the other way round.
- Keep it under 3:00 hard limit (submission rule). If the take runs long,
  cut the 1:30–2:05 scorer section first, never the demo walkthrough.
- Upload waits for Rico's word "Upload" — same as videos 9/10.
