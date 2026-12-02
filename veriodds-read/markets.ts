/**
 * VeriOdds read path — Solana Long Tail hackathon (Slice B).
 *
 * Read-only devnet reader for the `audit-market` program
 * (CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs).
 *
 * Layout source (READ-ONLY, never modified):
 *   ~/workspace/solana-perps-prediction/audit-market/target/idl/audit_market.json
 *   ~/workspace/solana-perps-prediction/audit-market/app/src/lib/{solana,constants}.ts
 *
 * Market account (Borsh, Anchor):
 *   discriminator  8 bytes  [219, 190, 213, 55, 0, 227, 198, 154]
 *   authority      32 bytes pubkey (creator; collects fees)
 *   market_id      u64      creator-chosen nonce (part of PDA seeds)
 *   question       string   u32 len + UTF-8 bytes (max 128 chars)
 *   end_timestamp  i64      unix seconds — buying closes, resolving opens
 *   pyth_feed      32 bytes pubkey of the Pyth receiver feed account
 *   threshold_price i64     raw Pyth price; YES wins at/above it
 *   status         u8 enum  0 = Open, 1 = ResolvedYes, 2 = ResolvedNo
 *   fee_bps        u16      max 1000
 *   total_yes_shares u64
 *   total_no_shares  u64
 *   yes_pool       u64 lamports (net of fees)
 *   no_pool        u64 lamports (net of fees)
 *   fees_collected u64 lamports
 *   total_paid_out u64 lamports
 *   claimed_winning_shares u64
 *   bump           u8
 * Account space is a fixed 288 bytes: 8 + 32 + 8 + (4 + 128) + 8 + 32 + 8
 * + 1 + 2 + 7*8 + 1. The bytes after the Borsh fields are ZERO PADDING
 * (question shorter than 128 chars) — the decoder tolerates them and
 * warns if any padding byte is nonzero.
 *
 * Asset mapping (from app/src/lib/constants.ts):
 *   pyth_feed == 7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE -> SOL/USD
 *   pyth_feed == CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM -> BTC/USD
 *   a CompositeFeed record exists for the market                 -> ETH
 *     (base leg is BTC/USD, quote leg ETH/BTC 5JwbqPPMNpzE2jVAdobWo6m5gkhsDhRdGBo3FYbSfmaK;
 *      ETH/USD = ETH/BTC x BTC/USD; the ETH/BTC leg is stale on devnet
 *      since 2024, so no composite ETH market can settle live today)
 *   anything else -> "UNKNOWN" (never silently mislabelled)
 * All three feeds use exponent -8, so thresholdUsd = thresholdRaw / 1e8.
 *
 * 1 share = 0.01 SOL = 10_000_000 lamports. Feature C: the creator is
 * seeded with 10 shares per side at creation, so a fresh market's
 * implied YES probability is 0.5 by construction.
 *
 * READ-ONLY: no transactions, no signatures, no wallets, no funds.
 * Uses plain HTTPS JSON-RPC (getProgramAccounts); no WebSocket.
 */

import bs58 from "bs58";
import { Connection, PublicKey } from "@solana/web3.js";

export const PROGRAM_ID = new PublicKey(
  "CcWqqUbEEiVEjFivCseF8jJHsYeZYP3AnDQsBjXdfTYs"
);
export const DEVNET_RPC = "https://api.devnet.solana.com";
export const DEVNET_RPC_FALLBACK = "https://devnet.rpcpool.com";

/** Anchor discriminator of the `Market` account. */
export const MARKET_DISCRIMINATOR = Buffer.from([
  219, 190, 213, 55, 0, 227, 198, 154,
]);
/** Anchor discriminator of the `CompositeFeed` account. */
export const COMPOSITE_DISCRIMINATOR = Buffer.from([
  158, 81, 100, 118, 104, 188, 205, 237,
]);

export const SOL_USD_FEED = new PublicKey(
  "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE"
);
export const BTC_USD_FEED = new PublicKey(
  "CQanas4srymHLigVyu56ynJhKZzKYJvBa45VAsTgXSvM"
);
export const ETH_BTC_FEED = new PublicKey(
  "5JwbqPPMNpzE2jVAdobWo6m5gkhsDhRdGBo3FYbSfmaK"
);

/** Pyth exponent for all three settlement feeds. */
export const PRICE_EXPONENT = -8;
export const PRICE_SCALE = 10 ** 8;
/** 1 share = 0.01 SOL, always. */
export const SHARE_PRICE_LAMPORTS = 10_000_000;
export const LAMPORTS_PER_SOL = 1_000_000_000;
/** Feature-C creator seed: 10 shares per side at creation. */
export const CREATOR_SEED_SHARES_PER_SIDE = 10;

export type Asset = "SOL" | "BTC" | "ETH" | "UNKNOWN";
export type OnChainStatus = "Open" | "ResolvedYes" | "ResolvedNo";
/** Derived status: an Open market past its end timestamp is "ended". */
export type MarketStatus = "open" | "ended" | "resolvedYes" | "resolvedNo";

export interface VeriOddsMarket {
  pubkey: string;
  /** Creator-chosen nonce, decimal string (u64 — too large for a JS number). */
  marketId: string;
  asset: Asset;
  question: string;
  /** Raw Pyth threshold (i64, feed scale). */
  thresholdRaw: bigint;
  /** thresholdRaw / 1e8 (exponent -8). */
  thresholdUsd: number;
  exponent: number;
  /** End timestamp, unix seconds. */
  expiry: number;
  /** ISO-8601 expiry (UTC). */
  expiryDate: string;
  yesPoolLamports: bigint;
  noPoolLamports: bigint;
  yesShares: bigint;
  noShares: bigint;
  status: MarketStatus;
  onChainStatus: OnChainStatus;
  /** Market authority = creator (fee recipient). */
  creator: string;
  pythFeed: string;
  feeBps: number;
  /** True when a CompositeFeed record exists (ETH ratio oracle). */
  isComposite: boolean;
}

export interface MarketFetchFailure {
  pubkey: string;
  reason: string;
}

export interface FetchMarketsResult {
  markets: VeriOddsMarket[];
  /** Accounts whose discriminator matched but whose data failed to decode. */
  failures: MarketFetchFailure[];
}

/**
 * Implied YES probability from the pools: yes / (yes + no).
 * 0.5 when both pools are empty — which is exactly the state of a
 * fresh feature-C market (10 seeded shares per side, 0.1 SOL each).
 */
export function impliedYesProbability(market: VeriOddsMarket): number {
  const yes = Number(market.yesPoolLamports);
  const no = Number(market.noPoolLamports);
  const total = yes + no;
  if (total === 0) return 0.5;
  return yes / total;
}

function readU64(view: DataView, offset: number): bigint {
  return view.getBigUint64(offset, true);
}
function readI64(view: DataView, offset: number): bigint {
  return view.getBigInt64(offset, true);
}
function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

/**
 * Decode one Market account's raw bytes. Throws on a bad discriminator,
 * a truncated buffer, an out-of-range question length, or an unknown
 * status byte. Trailing zero padding (fixed 288-byte account space) is
 * tolerated; nonzero padding only warns via the returned `warnings`.
 */
export function decodeMarket(
  pubkey: string,
  data: Buffer,
  opts: { isComposite?: boolean; nowSecs?: number } = {}
): { market: VeriOddsMarket; warnings: string[] } {
  const warnings: string[] = [];
  if (data.length < 8 || !data.subarray(0, 8).equals(MARKET_DISCRIMINATOR)) {
    throw new Error("discriminator mismatch — not a Market account");
  }
  // Minimum Borsh length with an empty question string.
  const MIN_LEN = 8 + 32 + 8 + 4 + 8 + 32 + 8 + 1 + 2 + 7 * 8 + 1;
  if (data.length < MIN_LEN) {
    throw new Error(`truncated Market account: ${data.length} bytes < ${MIN_LEN}`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let o = 8;
  const creator = new PublicKey(data.subarray(o, o + 32)).toBase58();
  o += 32;
  const marketId = readU64(view, o);
  o += 8;
  const qlen = view.getUint32(o, true);
  o += 4;
  if (qlen > 128) {
    throw new Error(`question length ${qlen} exceeds the 128-char cap`);
  }
  if (o + qlen + 8 + 32 + 8 + 1 + 2 + 7 * 8 + 1 > data.length) {
    throw new Error("truncated Market account inside question/fields");
  }
  const question = data.subarray(o, o + qlen).toString("utf8");
  o += qlen;
  const endTimestamp = readI64(view, o);
  o += 8;
  const pythFeed = new PublicKey(data.subarray(o, o + 32));
  o += 32;
  const thresholdRaw = readI64(view, o);
  o += 8;
  const statusByte = data[o];
  o += 1;
  if (statusByte > 2) {
    throw new Error(`unknown status byte ${statusByte}`);
  }
  const onChainStatus: OnChainStatus =
    statusByte === 0 ? "Open" : statusByte === 1 ? "ResolvedYes" : "ResolvedNo";
  const feeBps = readU16(view, o);
  o += 2;
  const yesShares = readU64(view, o);
  o += 8;
  const noShares = readU64(view, o);
  o += 8;
  const yesPoolLamports = readU64(view, o);
  o += 8;
  const noPoolLamports = readU64(view, o);
  o += 8;
  // fees_collected, total_paid_out, claimed_winning_shares — read for
  // completeness (not exposed yet; kept in the layout walk).
  o += 8 * 3;
  o += 1; // bump

  // Fixed 288-byte account space: anything past the Borsh fields must
  // be zero padding from the short question string.
  if (o < data.length) {
    const tail = data.subarray(o);
    if (!tail.every((b) => b === 0)) {
      warnings.push(
        `${pubkey}: ${tail.length} trailing bytes are not all zero — ` +
          "account layout may have changed; fields above were still decoded"
      );
    }
  }

  const nowSecs = opts.nowSecs ?? Math.floor(Date.now() / 1000);
  const expiry = Number(endTimestamp);
  let status: MarketStatus;
  if (onChainStatus === "ResolvedYes") status = "resolvedYes";
  else if (onChainStatus === "ResolvedNo") status = "resolvedNo";
  else status = nowSecs >= expiry ? "ended" : "open";

  const isComposite = opts.isComposite ?? false;
  let asset: Asset;
  if (isComposite) asset = "ETH";
  else if (pythFeed.equals(SOL_USD_FEED)) asset = "SOL";
  else if (pythFeed.equals(BTC_USD_FEED)) asset = "BTC";
  else asset = "UNKNOWN";

  return {
    market: {
      pubkey,
      marketId: marketId.toString(),
      asset,
      question,
      thresholdRaw,
      thresholdUsd: Number(thresholdRaw) / PRICE_SCALE,
      exponent: PRICE_EXPONENT,
      expiry,
      expiryDate: new Date(expiry * 1000).toISOString(),
      yesPoolLamports,
      noPoolLamports,
      yesShares,
      noShares,
      status,
      onChainStatus,
      creator,
      pythFeed: pythFeed.toBase58(),
      feeBps,
      isComposite,
    },
    warnings,
  };
}

/** CompositeFeed layout: discriminator 8 + market pubkey 32 + quote_feed 32 + bump 1. */
function compositeMarketOf(data: Buffer): string | null {
  if (data.length < 40 || !data.subarray(0, 8).equals(COMPOSITE_DISCRIMINATOR)) {
    return null;
  }
  return new PublicKey(data.subarray(8, 40)).toBase58();
}

/**
 * Fetch every Market account owned by the audit-market program and
 * decode it. Two RPC calls: one for markets (memcmp discriminator
 * filter), one for CompositeFeed records (same filter) so ETH markets
 * are labelled correctly. Decoding failures are collected in
 * `failures` and warned about — they never crash the fetch.
 */
export async function fetchMarkets(
  connection: Connection,
  opts: { nowSecs?: number } = {}
): Promise<FetchMarketsResult> {
  const marketAccounts = await connection.getProgramAccounts(PROGRAM_ID, {
    filters: [
      {
        memcmp: {
          offset: 0,
          bytes: bs58.encode(MARKET_DISCRIMINATOR),
        },
      },
    ],
  });

  // Composite records: market -> record exists (=> ETH ratio oracle).
  const compositeByMarket = new Set<string>();
  try {
    const compositeAccounts = await connection.getProgramAccounts(PROGRAM_ID, {
      filters: [
        {
          memcmp: {
            offset: 0,
            bytes: bs58.encode(COMPOSITE_DISCRIMINATOR),
          },
        },
      ],
    });
    for (const { account } of compositeAccounts) {
      const market = compositeMarketOf(account.data as Buffer);
      if (market) compositeByMarket.add(market);
    }
  } catch (e) {
    // Composite labelling is best-effort: a failure here must not lose
    // the markets themselves (they fall back to their base-feed asset).
    console.warn(
      `[veriodds-read] composite-feed lookup failed, ETH labelling may be wrong: ${
        e instanceof Error ? e.message : String(e)
      }`
    );
  }

  const markets: VeriOddsMarket[] = [];
  const failures: MarketFetchFailure[] = [];
  for (const { pubkey, account } of marketAccounts) {
    const key = pubkey.toBase58();
    try {
      const { market, warnings } = decodeMarket(key, account.data as Buffer, {
        isComposite: compositeByMarket.has(key),
        nowSecs: opts.nowSecs,
      });
      for (const w of warnings) console.warn(`[veriodds-read] ${w}`);
      markets.push(market);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.warn(`[veriodds-read] skipping undecodable market ${key}: ${reason}`);
      failures.push({ pubkey: key, reason });
    }
  }
  // Newest first (market_id is a creation nonce).
  markets.sort((a, b) => (BigInt(b.marketId) > BigInt(a.marketId) ? 1 : -1));
  return { markets, failures };
}
