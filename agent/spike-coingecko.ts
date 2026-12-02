/**
 * Spike: one batched CoinGecko poll for solana / bitcoin / ethereum.
 * Prints prices + 24h changes. No key needed (free Demo tier).
 *
 * Run:  npx tsx agent/spike-coingecko.ts
 * From: ~/workspace/solana-long-tail/
 */
import { CoinGeckoClient, loadConfig, hasApiKey } from "./coingecko.js";

const IDS = ["solana", "bitcoin", "ethereum"];

async function main(): Promise<void> {
  const config = loadConfig();
  // Key value is never printed — only whether one is configured.
  console.log(`[spike] host=${config.host} apiKeySet=${hasApiKey(config)}`);
  console.log(`[spike] pollIntervalMs=${config.pollIntervalMs} dailyCreditBudget=${config.dailyCreditBudget}`);

  const client = new CoinGeckoClient(config);

  const pingOk = await client.ping();
  console.log(`[spike] ping: ${pingOk ? "ok" : "FAILED"}`);
  if (!pingOk) process.exit(1);

  const started = Date.now();
  const prices = await client.fetchPrices(IDS);
  const elapsedMs = Date.now() - started;

  console.log(`[spike] batched /simple/price for ${IDS.length} assets in ${elapsedMs}ms (${prices.length} returned):`);
  for (const p of prices) {
    const change = p.usd_24h_change >= 0 ? `+${p.usd_24h_change.toFixed(2)}` : p.usd_24h_change.toFixed(2);
    console.log(`  ${p.id.padEnd(9)} $${p.usd.toLocaleString("en-US")}  24h ${change}%`);
  }

  const markets = await client.fetchMarkets(IDS);
  console.log(`[spike] /coins/markets returned ${markets.length} entries:`);
  for (const m of markets) {
    console.log(
      `  ${m.id.padEnd(9)} rank #${m.market_cap_rank}  mcap $${m.market_cap.toLocaleString("en-US")}  24h vol $${m.total_volume.toLocaleString("en-US")}`,
    );
  }

  console.log(`[spike] credits used this run: ${client.budget.spent} / ${config.dailyCreditBudget}`);
  console.log("[spike] OK");
}

main().catch((err: unknown) => {
  console.error(`[spike] FAILED: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
