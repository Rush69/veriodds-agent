/**
 * Reader: print every live VeriOdds market on devnet as a table.
 *
 * Run:  npx tsx veriodds-read/read-markets.ts
 * From: ~/workspace/solana-long-tail/
 *
 * Env:
 *   VERIODDS_RPC  — RPC endpoint (default https://api.devnet.solana.com)
 *
 * Read-only: one getProgramAccounts call for markets + one for
 * CompositeFeed records. No transactions, no wallets, no funds.
 */
import { Connection } from "@solana/web3.js";
import {
  DEVNET_RPC,
  DEVNET_RPC_FALLBACK,
  LAMPORTS_PER_SOL,
  fetchMarkets,
  impliedYesProbability,
  type VeriOddsMarket,
} from "./markets.js";

/** The two markets the 1 Dec verification already pinned down. */
const KNOWN_MARKETS = [
  {
    pubkey: "6c1GnSVtc8LPPjfAHcXSiAubDps3cATK2Ejnw357FV8T",
    label: "market 2 (smoke test)",
    expect: { asset: "SOL", thresholdUsd: 73.33, status: "resolvedYes" },
  },
  {
    pubkey: "7JL13Rt86MKDCZbgF4kJmHbFyTXtFoPudj7p3MHthkFt",
    label: "proof market (feature-C seed)",
    expect: { asset: "SOL", thresholdUsd: 66.02, status: "resolvedYes" },
  },
] as const;

function sol(lamports: bigint): string {
  return (Number(lamports) / LAMPORTS_PER_SOL).toFixed(2);
}

function row(m: VeriOddsMarket): string {
  const p = impliedYesProbability(m);
  return [
    m.marketId.slice(-6).padStart(6, " "),
    m.pubkey.slice(0, 8),
    m.asset.padEnd(4, " "),
    `$${m.thresholdUsd.toFixed(2)}`.padStart(11, " "),
    m.expiryDate.slice(0, 16).replace("T", " "),
    m.status.padEnd(11, " "),
    `${m.yesShares}`.padStart(4, " "),
    `${m.noShares}`.padStart(4, " "),
    sol(m.yesPoolLamports).padStart(8, " "),
    sol(m.noPoolLamports).padStart(8, " "),
    `${(p * 100).toFixed(1)}%`.padStart(6, " "),
    m.question.slice(0, 44),
  ].join("  ");
}

async function connectWithFallback(urls: string[]): Promise<Connection> {
  let lastError: unknown;
  for (const url of urls) {
    try {
      const connection = new Connection(url, "confirmed");
      await connection.getSlot();
      console.log(`[read-markets] RPC OK: ${url}`);
      return connection;
    } catch (e) {
      lastError = e;
      console.warn(
        `[read-markets] RPC unreachable: ${url} (${e instanceof Error ? e.message : String(e)})`
      );
    }
  }
  throw new Error(
    `all RPC endpoints unreachable: ${lastError instanceof Error ? lastError.message : String(lastError)}`
  );
}

async function main(): Promise<void> {
  const primary = process.env.VERIODDS_RPC ?? DEVNET_RPC;
  const connection = await connectWithFallback([primary, DEVNET_RPC_FALLBACK]);

  const { markets, failures } = await fetchMarkets(connection);
  const now = new Date().toISOString();
  console.log(`[read-markets] fetched at ${now}`);
  console.log(
    `[read-markets] ${markets.length} market(s), ${failures.length} decode failure(s)`
  );
  for (const f of failures) {
    console.log(`[read-markets] FAILED ${f.pubkey}: ${f.reason}`);
  }
  console.log();
  console.log(
    "  id      pk        asset   threshold  expiry (UTC)      status       yesS  noS  yesPool  noPool   YES%  question"
  );
  console.log("-".repeat(150));
  for (const m of markets) console.log(row(m));
  console.log("-".repeat(150));

  const counts = markets.reduce<Record<string, number>>((acc, m) => {
    acc[m.status] = (acc[m.status] ?? 0) + 1;
    return acc;
  }, {});
  const open = markets.filter((m) => m.status === "open");
  console.log(`[read-markets] by status: ${JSON.stringify(counts)}`);
  console.log(
    `[read-markets] open markets (scorable by the agent): ${open.length}`
  );
  if (open.length === 0) {
    console.log(
      "[read-markets] NOTE: no open market exists on devnet right now — " +
        "the mispricing scorer has nothing live to score until a new market is created."
    );
  }
  console.log();

  // Cross-check the two markets pinned down on 1 Dec 2026.
  console.log("[read-markets] known-market cross-checks:");
  for (const known of KNOWN_MARKETS) {
    const m = markets.find((x) => x.pubkey === known.pubkey);
    if (!m) {
      console.log(`  FAIL ${known.label} ${known.pubkey}: not returned by RPC`);
      continue;
    }
    const okAsset = m.asset === known.expect.asset;
    const okThreshold = Math.abs(m.thresholdUsd - known.expect.thresholdUsd) < 0.005;
    const okStatus = m.status === known.expect.status;
    const verdict = okAsset && okThreshold && okStatus ? "PASS" : "FAIL";
    console.log(
      `  ${verdict} ${known.label} ${known.pubkey}\n` +
        `       asset=${m.asset} (expect ${known.expect.asset}) ` +
        `threshold=$${m.thresholdUsd.toFixed(2)} (expect $${known.expect.thresholdUsd.toFixed(2)}) ` +
        `status=${m.status} (expect ${known.expect.status}) ` +
        `yesShares=${m.yesShares} noShares=${m.noShares} ` +
        `creator=${m.creator}`
    );
  }
}

main().catch((e) => {
  console.error(`[read-markets] fatal: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
