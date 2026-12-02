/**
 * Agent loop — Solana Long Tail hackathon (Slice C).
 *
 * One full agent cycle:
 *   1. Fetch live CoinGecko prices for solana/bitcoin/ethereum
 *      (ONE batched call, 1 credit).
 *   2. Fetch live VeriOdds markets from devnet (read-only RPC).
 *   3. Score every market: LIVE mode for open markets (live price vs
 *      threshold), RETROSPECTIVE mode for ended/resolved markets
 *      (CoinGecko price at expiry from /market_chart/range — at most
 *      ONE history call per asset per cycle, cached for the life of
 *      the process so --loop costs 1 credit/cycle after the first).
 *   4. Write agent/flags.json (flagged markets only, |divergence|
 *      >= 0.20) and agent/markets-snapshot.json (every scored market).
 *
 * Usage (from ~/workspace/solana-long-tail/):
 *   COINGECKO_DAILY_CREDIT_BUDGET=300 npx tsx agent/run-agent.ts --once
 *   COINGECKO_DAILY_CREDIT_BUDGET=300 npx tsx agent/run-agent.ts --loop
 *
 * Env:
 *   VERIODDS_RPC — devnet RPC (default https://api.devnet.solana.com)
 *   COINGECKO_*  — see agent/.env.example (Demo tier, no key needed)
 *
 * Cost per cycle: <= 3 credits on the first run (1 price + up to 2
 * history calls — SOL + BTC; ETH only if an ETH market exists), then
 * 1 credit/cycle in --loop (history is cached; past prices don't move).
 * The loop stops when the daily credit budget is exhausted.
 *
 * Read-only: no transactions, no signatures, no wallets, no funds.
 */

import { writeFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import { Connection } from "@solana/web3.js";
import {
  CoinGeckoClient,
  hasApiKey,
  loadConfig,
  type CoinPrice,
} from "./coingecko.js";
import {
  ASSET_TO_COINGECKO_ID,
  FLAG_DIVERGENCE_THRESHOLD,
  scoreMarket,
  scoreMarketRetrospective,
  toFlagEntry,
  type FlagEntry,
  type MarketScore,
} from "./scorer.js";
import {
  DEVNET_RPC,
  DEVNET_RPC_FALLBACK,
  fetchMarkets,
  type VeriOddsMarket,
} from "../veriodds-read/markets.js";

const AGENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const FLAGS_PATH = path.join(AGENT_DIR, "flags.json");
const SNAPSHOT_PATH = path.join(AGENT_DIR, "markets-snapshot.json");

const COIN_IDS = ["solana", "bitcoin", "ethereum"];
const HISTORY_TOLERANCE_MS = 2 * 3_600_000; // accept a point within 2h of the target

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One history series, cached per coin for the life of the process. */
interface HistoryCacheEntry {
  fromSecs: number;
  toSecs: number;
  points: Array<[number, number]>;
}
const historyCache = new Map<string, HistoryCacheEntry>();

/**
 * CoinGecko price at an exact timestamp, linearly interpolated between
 * the two bracketing points. Falls back to the nearest point within
 * HISTORY_TOLERANCE_MS at the edges; null when the series does not
 * cover the timestamp at all.
 */
function priceAtTime(
  points: Array<[number, number]>,
  targetMs: number,
): number | null {
  if (points.length === 0) return null;
  if (points.length === 1) {
    return Math.abs(points[0][0] - targetMs) <= HISTORY_TOLERANCE_MS
      ? points[0][1]
      : null;
  }
  if (targetMs <= points[0][0]) {
    return points[0][0] - targetMs <= HISTORY_TOLERANCE_MS ? points[0][1] : null;
  }
  const last = points[points.length - 1];
  if (targetMs >= last[0]) {
    return targetMs - last[0] <= HISTORY_TOLERANCE_MS ? last[1] : null;
  }
  for (let i = 1; i < points.length; i++) {
    const [t0, p0] = points[i - 1];
    const [t1, p1] = points[i];
    if (targetMs >= t0 && targetMs <= t1) {
      if (t1 === t0) return p0;
      const frac = (targetMs - t0) / (t1 - t0);
      return p0 + frac * (p1 - p0);
    }
  }
  return null;
}

/** 24h % change ending at `expiryMs`, from the history series. */
function change24hAtExpiry(
  points: Array<[number, number]>,
  expiryMs: number,
): number | null {
  const atExpiry = priceAtTime(points, expiryMs);
  const dayBefore = priceAtTime(points, expiryMs - 24 * 3_600_000);
  if (atExpiry === null || dayBefore === null || dayBefore <= 0) return null;
  return ((atExpiry - dayBefore) / dayBefore) * 100;
}

/** Fetch (or reuse the cached) history covering [fromSecs, toSecs]. */
async function getHistory(
  client: CoinGeckoClient,
  coinId: string,
  fromSecs: number,
  toSecs: number,
): Promise<Array<[number, number]>> {
  const cached = historyCache.get(coinId);
  if (cached && cached.fromSecs <= fromSecs && cached.toSecs >= toSecs) {
    console.log(`[agent] history ${coinId}: cached (${cached.points.length} points, 0 credits)`);
    return cached.points;
  }
  const points = await client.fetchPriceHistoryRange(coinId, fromSecs, toSecs);
  historyCache.set(coinId, { fromSecs, toSecs, points });
  console.log(`[agent] history ${coinId}: fetched ${points.length} points (1 credit)`);
  return points;
}

async function connectWithFallback(urls: string[]): Promise<Connection> {
  let lastError: unknown;
  for (const url of urls) {
    try {
      const connection = new Connection(url, "confirmed");
      await connection.getSlot();
      console.log(`[agent] RPC OK: ${url}`);
      return connection;
    } catch (e) {
      lastError = e;
      console.warn(
        `[agent] RPC unreachable: ${url} (${e instanceof Error ? e.message : String(e)})`,
      );
    }
  }
  throw new Error(
    `all RPC endpoints unreachable: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
  );
}

interface UnscoredMarket {
  market: string;
  asset: string;
  status: string;
  scored: false;
  skipReason: string;
}

interface CycleResult {
  generatedAt: string;
  prices: Record<string, { usd: number; usd_24h_change: number }>;
  scored: MarketScore[];
  unscored: UnscoredMarket[];
  flags: FlagEntry[];
}

/** Run one full agent cycle. Throws on fatal errors (RPC down, budget out). */
async function runCycle(
  client: CoinGeckoClient,
  connection: Connection,
): Promise<CycleResult> {
  const generatedAt = new Date().toISOString();
  const nowMs = Date.now();

  // 1. Live prices — one batched call for all three assets.
  const livePrices = await client.fetchPrices(COIN_IDS);
  const priceById = new Map<string, CoinPrice>(livePrices.map((p) => [p.id, p]));
  const prices: Record<string, { usd: number; usd_24h_change: number }> = {};
  for (const p of livePrices) {
    prices[p.id] = { usd: p.usd, usd_24h_change: p.usd_24h_change };
  }
  console.log("[agent] live prices:");
  for (const p of livePrices) {
    const ch = p.usd_24h_change >= 0 ? `+${p.usd_24h_change.toFixed(2)}` : p.usd_24h_change.toFixed(2);
    console.log(`  ${p.id.padEnd(9)} $${p.usd.toLocaleString("en-US")}  24h ${ch}%`);
  }
  for (const id of COIN_IDS) {
    if (!priceById.has(id)) console.warn(`[agent] WARNING: no live price for ${id}`);
  }

  // 2. Live VeriOdds markets (devnet, read-only).
  const { markets, failures } = await fetchMarkets(connection);
  console.log(`[agent] ${markets.length} market(s) on devnet, ${failures.length} decode failure(s)`);
  for (const f of failures) console.warn(`[agent] decode failure ${f.pubkey}: ${f.reason}`);

  // 3a. Retrospective history: one range call per asset that has
  // ended/resolved markets. Window covers every expiry in the set.
  const historyByCoin = new Map<string, Array<[number, number]>>();
  const retroMarkets = markets.filter((m) => m.status !== "open");
  const assetsNeedingHistory = new Set<string>();
  for (const m of retroMarkets) {
    const coinId = ASSET_TO_COINGECKO_ID[m.asset];
    if (coinId) assetsNeedingHistory.add(coinId);
  }
  for (const coinId of assetsNeedingHistory) {
    const expiries = retroMarkets
      .filter((m) => ASSET_TO_COINGECKO_ID[m.asset] === coinId)
      .map((m) => m.expiry);
    const fromSecs = Math.min(...expiries) - 24 * 3_600;
    const toSecs = Math.min(Math.max(...expiries) + 3_600, Math.floor(nowMs / 1000));
    try {
      historyByCoin.set(coinId, await getHistory(client, coinId, fromSecs, toSecs));
    } catch (e) {
      console.warn(
        `[agent] history fetch failed for ${coinId}: ${e instanceof Error ? e.message : String(e)} — its ended/resolved markets will be unscored`,
      );
    }
  }

  // 3b. Score every market in the applicable mode.
  const scored: MarketScore[] = [];
  const unscored: UnscoredMarket[] = [];
  for (const m of markets) {
    const coinId = ASSET_TO_COINGECKO_ID[m.asset];
    if (!coinId) {
      unscored.push({ market: m.pubkey, asset: m.asset, status: m.status, scored: false, skipReason: `no CoinGecko feed for asset ${m.asset}` });
      continue;
    }
    if (!(m.thresholdUsd > 0)) {
      unscored.push({ market: m.pubkey, asset: m.asset, status: m.status, scored: false, skipReason: `non-positive threshold $${m.thresholdUsd}` });
      continue;
    }
    if (m.status === "open") {
      const price = priceById.get(coinId);
      if (!price) {
        unscored.push({ market: m.pubkey, asset: m.asset, status: m.status, scored: false, skipReason: `no live price for ${coinId}` });
        continue;
      }
      scored.push(scoreMarket(m, price, nowMs));
    } else {
      const points = historyByCoin.get(coinId);
      if (!points) {
        unscored.push({ market: m.pubkey, asset: m.asset, status: m.status, scored: false, skipReason: `no price history for ${coinId}` });
        continue;
      }
      const expiryMs = m.expiry * 1000;
      const priceAtExpiry = priceAtTime(points, expiryMs);
      const change24h = change24hAtExpiry(points, expiryMs);
      if (priceAtExpiry === null || change24h === null) {
        unscored.push({ market: m.pubkey, asset: m.asset, status: m.status, scored: false, skipReason: "price history does not cover expiry (±24h)" });
        continue;
      }
      scored.push(scoreMarketRetrospective(m, priceAtExpiry, change24h));
    }
  }

  const flags = scored
    .filter((s) => s.divergence >= FLAG_DIVERGENCE_THRESHOLD)
    .map(toFlagEntry);

  return { generatedAt, prices, scored, unscored, flags };
}

function writeOutputs(result: CycleResult): void {
  const live = result.scored.filter((s) => s.mode === "live").length;
  const retro = result.scored.filter((s) => s.mode === "retrospective").length;
  const summary = {
    total: result.scored.length,
    flagged: result.flags.length,
    live,
    retrospective: retro,
  };

  const flagsDoc = {
    generatedAt: result.generatedAt,
    prices: result.prices,
    flags: result.flags,
    summary,
  };
  writeFileSync(FLAGS_PATH, `${JSON.stringify(flagsDoc, null, 2)}\n`);

  const snapshotDoc = {
    generatedAt: result.generatedAt,
    prices: result.prices,
    summary: { ...summary, unscored: result.unscored.length },
    markets: result.scored,
    unscored: result.unscored,
  };
  writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshotDoc, null, 2)}\n`);
}

function printSummary(result: CycleResult, creditsSpent: number, budget: number): void {
  const live = result.scored.filter((s) => s.mode === "live").length;
  const retro = result.scored.filter((s) => s.mode === "retrospective").length;
  console.log();
  console.log(`[agent] cycle done at ${result.generatedAt}`);
  console.log(
    `[agent] scored ${result.scored.length} market(s) ` +
      `(${live} live, ${retro} retrospective), ` +
      `${result.unscored.length} unscored, ` +
      `${result.flags.length} flagged (|divergence| >= ${FLAG_DIVERGENCE_THRESHOLD})`,
  );
  if (result.flags.length > 0) {
    console.log("[agent] FLAGS:");
    for (const f of result.flags) {
      console.log(
        `  [${f.direction}] ${f.asset} $${f.thresholdUsd.toFixed(2)} ` +
          `(${f.mode}, ${f.status}) ${f.market.slice(0, 8)}… ` +
          `implied ${(f.impliedYes * 100).toFixed(0)}% vs fair ${(f.fairYes * 100).toFixed(0)}% ` +
          `div ${f.divergence.toFixed(2)}`,
      );
      console.log(`      ${f.explanation}`);
    }
  } else {
    console.log("[agent] no flags this cycle.");
  }
  console.log(`[agent] credits used: ${creditsSpent} / ${budget} (daily budget)`);
  console.log(`[agent] wrote ${FLAGS_PATH}`);
  console.log(`[agent] wrote ${SNAPSHOT_PATH}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const loop = args.includes("--loop");
  if (args.some((a) => a !== "--once" && a !== "--loop")) {
    console.error("[agent] usage: run-agent.ts [--once|--loop]");
    process.exit(1);
  }

  const config = loadConfig();
  console.log(
    `[agent] host=${config.host} apiKeySet=${hasApiKey(config)} ` +
      `pollIntervalMs=${config.pollIntervalMs} dailyCreditBudget=${config.dailyCreditBudget}`,
  );
  const client = new CoinGeckoClient(config);
  const primary = process.env.VERIODDS_RPC ?? DEVNET_RPC;
  const connection = await connectWithFallback([primary, DEVNET_RPC_FALLBACK]);

  let cycle = 0;
  for (;;) {
    cycle += 1;
    if (client.budget.exhausted) {
      console.warn(
        `[agent] daily credit budget exhausted (${client.budget.spent}/${config.dailyCreditBudget} used). Stopping.`,
      );
      break;
    }
    console.log(`[agent] --- cycle ${cycle} (${loop ? "loop" : "once"}) ---`);
    try {
      const result = await runCycle(client, connection);
      writeOutputs(result);
      printSummary(result, client.budget.spent, config.dailyCreditBudget);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`[agent] cycle ${cycle} FAILED: ${msg}`);
      if (client.budget.exhausted || msg.includes("budget exhausted")) {
        console.warn("[agent] stopping: credit budget exhausted.");
        break;
      }
      if (!loop) process.exit(1);
      // In loop mode a transient failure (RPC blip, 429) does not kill
      // the agent; the next tick retries.
    }
    if (!loop) break;
    await sleep(config.pollIntervalMs);
  }
  console.log("[agent] done.");
}

main().catch((e) => {
  console.error(`[agent] fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
