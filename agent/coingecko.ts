/**
 * CoinGecko client — Solana Long Tail hackathon (Slice A).
 *
 * Free Demo tier only (api.coingecko.com, no key required for public
 * endpoints). An optional demo/pro key is supported via env so the same
 * module works when Rico claims his Analyst key later — the host and the
 * key header are env-configurable.
 *
 * Dependency-free: Node 18+ built-in fetch only.
 *
 * SECURITY: the API key value is NEVER logged, printed, or returned.
 * Logs record only whether a key is configured (true/false).
 */

export interface CoinPrice {
  id: string;
  usd: number;
  usd_24h_change: number;
}

export interface CoinMarket {
  id: string;
  symbol: string;
  name: string;
  current_price: number;
  market_cap: number;
  market_cap_rank: number;
  total_volume: number;
  high_24h: number;
  low_24h: number;
  price_change_24h: number;
  price_change_percentage_24h: number;
  last_updated: string;
}

export interface CoinGeckoConfig {
  /** Base API URL. Demo: https://api.coingecko.com/api/v3 */
  host: string;
  /** Optional API key. Never logged. */
  apiKey?: string;
  /** Header name carrying the key. Demo: x-cg-demo-api-key, Pro: x-cg-pro-api-key */
  apiKeyHeader: string;
  /** Poll interval in ms. Hard floor: 60_000 (1 min). */
  pollIntervalMs: number;
  /** Daily credit budget. Polling stops when exhausted. Demo cap: 10_000/month. */
  dailyCreditBudget: number;
  /** Max retries on 429 / 5xx before giving up. */
  maxRetries: number;
}

export const MIN_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 300_000; // 5 min
export const DEFAULT_DAILY_CREDIT_BUDGET = 10_000;

/** Read config from env, applying defaults and the poll-interval floor. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): CoinGeckoConfig {
  const rawInterval = Number(env.COINGECKO_POLL_INTERVAL_MS ?? DEFAULT_POLL_INTERVAL_MS);
  const pollIntervalMs = Number.isFinite(rawInterval)
    ? Math.max(rawInterval, MIN_POLL_INTERVAL_MS)
    : DEFAULT_POLL_INTERVAL_MS;

  const rawBudget = Number(env.COINGECKO_DAILY_CREDIT_BUDGET ?? DEFAULT_DAILY_CREDIT_BUDGET);
  const dailyCreditBudget = Number.isFinite(rawBudget) && rawBudget > 0
    ? rawBudget
    : DEFAULT_DAILY_CREDIT_BUDGET;

  return {
    host: (env.COINGECKO_HOST ?? "https://api.coingecko.com/api/v3").replace(/\/+$/, ""),
    apiKey: env.COINGECKO_API_KEY || undefined,
    apiKeyHeader: env.COINGECKO_API_KEY_HEADER ?? "x-cg-demo-api-key",
    pollIntervalMs,
    dailyCreditBudget,
    maxRetries: 3,
  };
}

/** True when a key is configured — the only key fact ever logged. */
export function hasApiKey(config: CoinGeckoConfig): boolean {
  return Boolean(config.apiKey);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface RequestOptions {
  /** Credits this call costs (default 1). Counted against the daily budget. */
  credits?: number;
}

/**
 * Daily credit tracker. One instance per process; resets on a new UTC day.
 * When the budget is exhausted, pollers must stop (see `createPoller`).
 */
export class CreditBudget {
  private used = 0;
  private day = new Date().toISOString().slice(0, 10); // UTC YYYY-MM-DD

  constructor(private readonly budget: number) {}

  get remaining(): number {
    this.rolloverIfNeeded();
    return Math.max(0, this.budget - this.used);
  }

  get spent(): number {
    this.rolloverIfNeeded();
    return this.used;
  }

  get exhausted(): boolean {
    return this.remaining <= 0;
  }

  /** Charge `credits` if affordable; returns false when it would exceed the budget. */
  charge(credits: number): boolean {
    this.rolloverIfNeeded();
    if (this.used + credits > this.budget) return false;
    this.used += credits;
    return true;
  }

  private rolloverIfNeeded(): void {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.used = 0;
    }
  }
}

export class CoinGeckoClient {
  readonly config: CoinGeckoConfig;
  readonly budget: CreditBudget;

  constructor(config?: Partial<CoinGeckoConfig>, env: NodeJS.ProcessEnv = process.env) {
    this.config = { ...loadConfig(env), ...config };
    this.budget = new CreditBudget(this.config.dailyCreditBudget);
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    // Key value is placed in the header only; it is never logged anywhere.
    if (this.config.apiKey) headers[this.config.apiKeyHeader] = this.config.apiKey;
    return headers;
  }

  private async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
    const credits = opts.credits ?? 1;
    if (!this.budget.charge(credits)) {
      throw new Error(
        `CoinGecko daily credit budget exhausted (${this.config.dailyCreditBudget} credits/day). Polling stopped.`,
      );
    }

    let attempt = 0;
    let delayMs = 1_000;
    for (;;) {
      const res = await fetch(`${this.config.host}${path}`, { headers: this.headers() });
      if (res.ok) return (await res.json()) as T;

      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.config.maxRetries) {
        const body = await res.text().catch(() => "");
        throw new Error(`CoinGecko ${path} failed: HTTP ${res.status} ${body.slice(0, 200)}`);
      }

      // Exponential backoff, honoring Retry-After when present.
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1_000
        : delayMs;
      console.warn(
        `[coingecko] HTTP ${res.status} on ${path}, retry ${attempt + 1}/${this.config.maxRetries} after ${waitMs}ms`,
      );
      await sleep(waitMs);
      delayMs *= 2;
      attempt += 1;
    }
  }

  /** One batched call for any number of coin ids. Returns prices + 24h change. */
  async fetchPrices(ids: string[]): Promise<CoinPrice[]> {
    if (ids.length === 0) return [];
    const params = new URLSearchParams({
      ids: ids.join(","),
      vs_currencies: "usd",
      include_24hr_change: "true",
    });
    const data = await this.request<Record<string, { usd: number; usd_24h_change: number }>>(
      `/simple/price?${params}`,
    );
    return ids
      .filter((id) => data[id])
      .map((id) => ({ id, usd: data[id].usd, usd_24h_change: data[id].usd_24h_change }));
  }

  /** Market snapshot (price, market cap, volume, 24h range) for the given ids. */
  async fetchMarkets(ids: string[]): Promise<CoinMarket[]> {
    if (ids.length === 0) return [];
    const params = new URLSearchParams({
      vs_currency: "usd",
      ids: ids.join(","),
      price_change_percentage: "24h",
    });
    return this.request<CoinMarket[]>(`/coins/markets?${params}`);
  }

  /** Liveness check — no key required. */
  async ping(): Promise<boolean> {
    try {
      const data = await this.request<{ gecko_says: string }>("/ping");
      return typeof data.gecko_says === "string";
    } catch {
      return false;
    }
  }

  /**
   * Price history for one coin over [fromSecs, toSecs] (unix seconds).
   * Returns [timestampMs, priceUsd] pairs (hourly-ish granularity on
   * the Demo tier for multi-day windows). Cost: 1 credit per call.
   * Added by Slice C for retrospective scoring — reuses request(), so
   * budget tracking and 429/5xx retries apply unchanged.
   */
  async fetchPriceHistoryRange(
    id: string,
    fromSecs: number,
    toSecs: number,
  ): Promise<Array<[number, number]>> {
    const params = new URLSearchParams({
      vs_currency: "usd",
      from: String(Math.floor(fromSecs)),
      to: String(Math.floor(toSecs)),
    });
    const data = await this.request<{ prices: Array<[number, number]> }>(
      `/coins/${id}/market_chart/range?${params}`,
    );
    return data.prices ?? [];
  }
}

export interface PollerHandle {
  stop: () => void;
  /** Resolves when the poller stops (budget exhausted or stop() called). */
  done: Promise<void>;
}

/**
 * Poll `fetchPrices` every `config.pollIntervalMs` for the given ids.
 * Stops automatically when the daily credit budget is exhausted.
 * `onPrices` receives each fresh batch; `onError` receives fetch failures.
 */
export function createPoller(
  client: CoinGeckoClient,
  ids: string[],
  onPrices: (prices: CoinPrice[]) => void | Promise<void>,
  onError?: (err: Error) => void,
): PollerHandle {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolveDone: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (client.budget.exhausted) {
      console.warn(
        `[coingecko] Daily credit budget exhausted (${client.budget.spent}/${client.config.dailyCreditBudget} used). Poller stopped.`,
      );
      stop();
      return;
    }
    try {
      const prices = await client.fetchPrices(ids);
      await onPrices(prices);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (onError) onError(error);
      else console.error(`[coingecko] poll error: ${error.message}`);
    }
    if (!stopped) timer = setTimeout(tick, client.config.pollIntervalMs);
  };

  const stop = (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
    resolveDone();
  };

  void tick();
  return { stop, done };
}
