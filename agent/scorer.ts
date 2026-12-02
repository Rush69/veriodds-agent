/**
 * Mispricing scorer — Solana Long Tail hackathon (Slice C).
 *
 * Scores VeriOdds markets (Slice B reader) against CoinGecko prices
 * (Slice A client) and flags markets whose implied YES price is far
 * from a fair value.
 *
 * =====================================================================
 * MODEL — v1 fair-value HEURISTIC (not a pricing-model claim)
 * =====================================================================
 * A VeriOdds market pays YES when the asset price is at/above a USD
 * threshold at expiry. The fair YES probability is modelled as a
 * logistic function of how far the price sits from the threshold,
 * measured in units of a volatility proxy:
 *
 *   distance = (price - threshold) / threshold        (e.g. +0.08)
 *   sigma    = clamp(|24h change|, 0.01, 0.20)        (volatility proxy,
 *                                                      floored at 1%,
 *                                                      capped at 20%)
 *   z        = distance / sigma
 *              + 0.25 * (24h change) / sigma          (momentum nudge,
 *                                                      damped so it can
 *                                                      never dominate)
 *   z       *= 1 / sqrt(1 + hoursToExpiry / 12)       (time decay: far
 *                                                      from expiry the
 *                                                      price has time to
 *                                                      cross back, so the
 *                                                      signal shrinks
 *                                                      toward 0)
 *   fairYes  = 1 / (1 + exp(-z)), clamped to [0.01, 0.99]
 *
 * Why this shape: near expiry the price distance dominates (a price 8%
 * above the threshold with 10 minutes left is nearly certain YES);
 * far from expiry the same distance means little (fair regresses to
 * 0.5); the 24h move is the only volatility proxy the free CoinGecko
 * tier gives us, so a market in a -20% crash day needs a much bigger
 * lead to look mispriced than one on a calm day. The 0.25 momentum
 * weight and the 12-hour time constant are judgement calls, documented
 * here so they can be tuned — the model is deliberately transparent.
 *
 * TWO MODES
 * ---------
 * LIVE: for open markets. price = live CoinGecko price, hoursToExpiry
 * from the market's end timestamp, 24h change = live 24h change.
 *
 * RETROSPECTIVE: for ended / resolved markets. price = CoinGecko price
 * at the market's expiry (interpolated from /market_chart/range),
 * 24h change = price move over the 24h before expiry, hoursToExpiry
 * = 0. The fair value is what the market *should* have priced at
 * expiry, compared with what it *did* price (see impliedYes below).
 *
 * IMPLIED YES — pools first, shares fallback
 * -------------------------------------------
 * Slice B's impliedYesProbability reads the pools (yes / (yes+no)).
 * That is the right source for LIVE markets. But after a market
 * resolves, payouts are claimed and the pools are swept to 0 — on
 * devnet today every market's pools are 0 except one 0.10/0.10 SOL
 * seed. The share totals (total_yes_shares / total_no_shares) DO
 * survive resolution, so for ended/resolved markets the implied price
 * is reconstructed from shares instead. Caveat, stated plainly: share
 * counts are a reconstruction, not a live quote — they accumulate over
 * the market's whole life (not just at expiry), and post-resolution
 * claiming may have altered them. Retrospective flags are therefore
 * "worth a look" signals, not proven mispricings. Markets with no
 * trades at all (0/0 shares, or only the 10/10 creator seed) price at
 * the 50% seed level; the explanation says so.
 *
 * A market is flagged when |implied - fair| >= 0.20 (default).
 */

import {
  CREATOR_SEED_SHARES_PER_SIDE,
  SHARE_PRICE_LAMPORTS,
  impliedYesProbability,
  type MarketStatus,
  type VeriOddsMarket,
} from "../veriodds-read/markets.js";
import type { CoinPrice } from "./coingecko.js";

/** Flag when |implied - fair| reaches this (20 points). */
export const FLAG_DIVERGENCE_THRESHOLD = 0.20;

export type ScoreDirection = "YES_OVERPRICED" | "YES_UNDERPRICED" | "FAIR";
export type ScoreMode = "live" | "retrospective";

/** VeriOdds asset -> CoinGecko coin id. */
export const ASSET_TO_COINGECKO_ID: Record<string, string> = {
  SOL: "solana",
  BTC: "bitcoin",
  ETH: "ethereum",
};

export interface FairValueInputs {
  /** USD price: live price, or CoinGecko price at expiry (retrospective). */
  price: number;
  thresholdUsd: number;
  /** 24h % change: live, or over the 24h before expiry (retrospective). */
  change24hPct: number;
  /** Hours left to expiry; 0 at expiry (retrospective). */
  hoursToExpiry: number;
}

/**
 * v1 fair YES probability. Returns 0.5 for degenerate inputs
 * (non-positive price/threshold) rather than throwing.
 */
export function fairYesProbability(input: FairValueInputs): number {
  const { price, thresholdUsd, change24hPct, hoursToExpiry } = input;
  if (!(price > 0) || !(thresholdUsd > 0)) return 0.5;
  if (!Number.isFinite(price) || !Number.isFinite(change24hPct)) return 0.5;

  const distance = (price - thresholdUsd) / thresholdUsd;
  const sigma = Math.min(Math.max(Math.abs(change24hPct) / 100, 0.01), 0.2);
  let z = distance / sigma;
  // Momentum nudge, damped to 0.25 sigma.
  z += 0.25 * (change24hPct / 100) / sigma;
  // Time decay: 0h -> 1.0, 12h -> ~0.71, 7d -> ~0.26.
  const timeFactor = 1 / Math.sqrt(1 + Math.max(0, hoursToExpiry) / 12);
  z *= timeFactor;

  const fair = 1 / (1 + Math.exp(-z));
  return Math.min(0.99, Math.max(0.01, fair));
}

export type ImpliedSource = "pools" | "shares" | "seed-fallback";

/**
 * Implied YES probability: pools when they hold value (live order
 * flow), else shares (the only record that survives resolution),
 * else the 0.5 seed fallback when the market never traded.
 */
export function impliedYes(market: VeriOddsMarket): {
  value: number;
  source: ImpliedSource;
} {
  const yesPool = Number(market.yesPoolLamports);
  const noPool = Number(market.noPoolLamports);
  if (yesPool + noPool > 0) {
    return { value: impliedYesProbability(market), source: "pools" };
  }
  const yes = Number(market.yesShares);
  const no = Number(market.noShares);
  if (yes + no > 0) return { value: yes / (yes + no), source: "shares" };
  return { value: 0.5, source: "seed-fallback" };
}

/** Creator seed pools: 10 shares/side x 0.01 SOL. Pools at exactly this
 * level mean "untouched seed", not trading. */
const SEED_POOL_LAMPORTS_TOTAL = 2 * CREATOR_SEED_SHARES_PER_SIDE * SHARE_PRICE_LAMPORTS;

/** True when real buys happened beyond the creator's 10/10 seed
 * (share counts, or pools above the untouched seed level). */
export function marketTraded(market: VeriOddsMarket): boolean {
  const totalShares = Number(market.yesShares) + Number(market.noShares);
  const totalPools = Number(market.yesPoolLamports) + Number(market.noPoolLamports);
  return (
    totalShares > 2 * CREATOR_SEED_SHARES_PER_SIDE ||
    totalPools > SEED_POOL_LAMPORTS_TOTAL
  );
}

export function classifyDirection(
  implied: number,
  fair: number,
  threshold: number = FLAG_DIVERGENCE_THRESHOLD,
): ScoreDirection {
  const divergence = Math.abs(implied - fair);
  if (divergence < threshold) return "FAIR";
  return implied > fair ? "YES_OVERPRICED" : "YES_UNDERPRICED";
}

/** Full scored record (superset of the flags.json entry). */
export interface MarketScore {
  market: string;
  asset: "SOL" | "BTC" | "ETH";
  question: string;
  thresholdUsd: number;
  mode: ScoreMode;
  status: MarketStatus;
  /** ISO-8601 expiry (UTC). */
  endsAt: string;
  impliedYes: number;
  /** Where the implied value came from (pools / shares / seed 0.5). */
  impliedSource: ImpliedSource;
  /** True when buys beyond the creator seed were recorded. */
  traded: boolean;
  fairYes: number;
  /** |impliedYes - fairYes|. */
  divergence: number;
  direction: ScoreDirection;
  /** Plain-language explanation with the actual numbers. */
  explanation: string;
  /** Price the fair value was computed from (live, or at expiry). */
  priceUsed: number;
  /** 24h % change the fair value was computed from. */
  change24hPctUsed: number;
  /** Hours to expiry at scoring time (live mode); 0 in retrospective. */
  hoursToExpiry: number;
  /** On-chain resolution, when the market resolved (1 = YES won). */
  resolvedOutcome: 1 | 0 | null;
  /**
   * Whether the CoinGecko price at expiry agrees with the on-chain
   * resolution (null for ended/unresolved markets). A disagreement
   * means Pyth settlement and CoinGecko's hourly price differed —
   * the retrospective fair value is then less certain.
   */
  priceAgreesWithResolution: boolean | null;
}

/** flags.json entry — exactly the schema Slice D builds against. */
export interface FlagEntry {
  market: string;
  asset: "SOL" | "BTC" | "ETH";
  thresholdUsd: number;
  mode: ScoreMode;
  impliedYes: number;
  fairYes: number;
  divergence: number;
  direction: ScoreDirection;
  explanation: string;
  status: MarketStatus;
  endsAt: string;
}

export function toFlagEntry(score: MarketScore): FlagEntry {
  return {
    market: score.market,
    asset: score.asset,
    thresholdUsd: score.thresholdUsd,
    mode: score.mode,
    impliedYes: score.impliedYes,
    fairYes: score.fairYes,
    divergence: score.divergence,
    direction: score.direction,
    explanation: score.explanation,
    status: score.status,
    endsAt: score.endsAt,
  };
}

// ---- formatting helpers (explanations cite real numbers) ----

function fmtUsd(n: number): string {
  return `$${n.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function fmtPct(n: number): string {
  const sign = n >= 0 ? "+" : "";
  return `${sign}${n.toFixed(1)}%`;
}

function fmtPoints(n: number): string {
  return `${Math.round(n * 100)} points`;
}

/** "10 minutes", "3.5 hours", "2 days" — for time-left phrasing. */
export function fmtDuration(hours: number): string {
  if (hours < 1) {
    const mins = Math.max(1, Math.round(hours * 60));
    return `${mins} minute${mins === 1 ? "" : "s"}`;
  }
  if (hours < 48) {
    const h = Math.round(hours * 10) / 10;
    return `${h} hour${h === 1 ? "" : "s"}`;
  }
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"}`;
}

function shareClause(market: VeriOddsMarket): string {
  return `(${market.yesShares} YES shares vs ${market.noShares} NO shares)`;
}

function noTradeClause(market: VeriOddsMarket): string {
  const yes = Number(market.yesShares);
  const no = Number(market.noShares);
  if (yes === 0 && no === 0) {
    return "Nobody traded this market (0 YES / 0 NO shares), so it sat at its 50% seed price. ";
  }
  if (
    yes === CREATOR_SEED_SHARES_PER_SIDE &&
    no === CREATOR_SEED_SHARES_PER_SIDE
  ) {
    return (
      `Only the creator's seed shares were recorded ` +
      `(${yes} YES / ${no} NO shares, no buys beyond the seed), so it sat at its 50% seed price. `
    );
  }
  // Odd counts below the seed (e.g. 1 YES / 0 NO): the share-implied
  // price is NOT 50%, so never claim the market "sat at 50%".
  return (
    `Only ${yes} YES / ${no} NO shares were ever recorded ` +
    `(no buys beyond the creator seed), so the implied price rests on very thin evidence. `
  );
}

function verdictClause(
  direction: ScoreDirection,
  divergence: number,
): string {
  if (direction === "FAIR") {
    return `That is close to the market's price, so no mispricing flag.`;
  }
  const side = direction === "YES_OVERPRICED" ? "too high" : "too low";
  return (
    `That is ${fmtPoints(divergence)} ${side} — YES looks ` +
    `${direction === "YES_OVERPRICED" ? "overpriced" : "underpriced"}.`
  );
}

// ---- scoring ----

function buildScore(
  market: VeriOddsMarket,
  mode: ScoreMode,
  priceUsed: number,
  change24hPctUsed: number,
  hoursToExpiry: number,
): MarketScore {
  const implied = impliedYes(market);
  const fair = fairYesProbability({
    price: priceUsed,
    thresholdUsd: market.thresholdUsd,
    change24hPct: change24hPctUsed,
    hoursToExpiry,
  });
  const divergence = Math.abs(implied.value - fair);
  const direction = classifyDirection(implied.value, fair);
  const traded = marketTraded(market);

  const resolvedOutcome =
    market.status === "resolvedYes"
      ? 1
      : market.status === "resolvedNo"
        ? 0
        : null;
  const priceAgreesWithResolution =
    resolvedOutcome === null
      ? null
      : resolvedOutcome === 1
        ? priceUsed >= market.thresholdUsd
        : priceUsed < market.thresholdUsd;

  const distancePct = ((priceUsed - market.thresholdUsd) / market.thresholdUsd) * 100;
  const asset = market.asset as "SOL" | "BTC" | "ETH";

  let explanation: string;
  if (mode === "live") {
    const timeLeft = fmtDuration(hoursToExpiry);
    explanation =
      `${asset} is ${fmtUsd(priceUsed)}, ${fmtPct(distancePct)} vs the ` +
      `${fmtUsd(market.thresholdUsd)} threshold with ${timeLeft} left ` +
      `(24h ${fmtPct(change24hPctUsed)}), so a fair YES price is about ` +
      `${Math.round(fair * 100)}%. The market prices YES at ` +
      `${Math.round(implied.value * 100)}% ${shareClause(market)}. ` +
      verdictClause(direction, divergence);
  } else {
    const expiryShort = market.expiryDate.slice(0, 16).replace("T", " ");
    const tradeNote = traded ? "" : noTradeClause(market);
    const tradedClause = traded
      ? `The market had priced YES at ${Math.round(implied.value * 100)}% ${shareClause(market)}. `
      : "";
    explanation =
      `${tradeNote}At expiry (${expiryShort} UTC) ${asset} was ` +
      `${fmtUsd(priceUsed)}, ${fmtPct(distancePct)} vs the ` +
      `${fmtUsd(market.thresholdUsd)} threshold (24h ${fmtPct(change24hPctUsed)}), ` +
      `so a fair YES price at expiry was about ${Math.round(fair * 100)}%. ` +
      `${tradedClause}` +
      verdictClause(direction, divergence);
  }

  return {
    market: market.pubkey,
    asset,
    question: market.question,
    thresholdUsd: market.thresholdUsd,
    mode,
    status: market.status,
    endsAt: market.expiryDate,
    impliedYes: implied.value,
    impliedSource: implied.source,
    traded,
    fairYes: fair,
    divergence,
    direction,
    explanation,
    priceUsed,
    change24hPctUsed,
    hoursToExpiry,
    resolvedOutcome,
    priceAgreesWithResolution,
  };
}

/**
 * Score an OPEN market against the live CoinGecko price.
 * Caller must pass the price for the market's asset.
 */
export function scoreMarket(
  market: VeriOddsMarket,
  price: CoinPrice,
  nowMs: number = Date.now(),
): MarketScore {
  const hoursToExpiry = Math.max(0, (market.expiry * 1000 - nowMs) / 3_600_000);
  return buildScore(market, "live", price.usd, price.usd_24h_change, hoursToExpiry);
}

/**
 * Score an ENDED / RESOLVED market against the CoinGecko price at its
 * expiry. priceAtExpiry / change24hAtExpiry come from /market_chart/range.
 */
export function scoreMarketRetrospective(
  market: VeriOddsMarket,
  priceAtExpiry: number,
  change24hAtExpiryPct: number,
): MarketScore {
  return buildScore(market, "retrospective", priceAtExpiry, change24hAtExpiryPct, 0);
}
