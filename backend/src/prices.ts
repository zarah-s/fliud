import { Asset } from "@stellar/stellar-sdk";
import { config } from "./config.js";

export type UsdQuote = {
  priceUsd: number;
  change24h: number | null;
};

export type UsdQuoteResolution = {
  quote: UsdQuote | null;
  stale: boolean;
  retryAfterMs: number | null;
};

export type UsdQuoteSnapshot = {
  quotes: Map<string, UsdQuoteResolution>;
  refreshKeys: string[];
};

export type UsdQuoteLookup = {
  quotes: Map<string, UsdQuoteResolution>;
  pending: boolean;
  retryAfterMs: number | null;
  hasStale: boolean;
};

type QuoteCacheEntry = {
  quote: UsdQuote | null;
  fetchedAt: number;
  stale: boolean;
  failures: number;
  cooldownMs: number;
};

type QuoteRequestResult = {
  data: Record<string, unknown> | null;
  retryAfterMs: number | null;
};

const CACHE_TTL_MS = 2 * 60_000;
const PREWARM_INTERVAL_MS = CACHE_TTL_MS + 10_000;
const QUOTE_REFRESH_RETRY_MS = 1_500;
const RETRY_BASE_MS = 8_000;
const RETRY_MAX_MS = 60_000;
const RETRY_AFTER_MAX_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_OBSERVED_PRICE_KEYS = 1_000;
const quoteCache = new Map<string, QuoteCacheEntry>();
const inFlightRequests = new Map<string, Promise<QuoteRequestResult>>();
const observedPriceKeys = new Set<string>();
let prewarmTimer: NodeJS.Timeout | null = null;

function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseQuote(value: unknown): UsdQuote | null {
  if (!isRecord(value)) return null;
  const usd =
    typeof value.usd === "number" ? value.usd : Number(value.usd ?? NaN);
  if (!Number.isFinite(usd) || usd < 0) return null;
  const changeRaw = value.usd_24h_change;
  const change =
    typeof changeRaw === "number" ? changeRaw : Number(changeRaw ?? NaN);
  return {
    priceUsd: usd,
    change24h: Number.isFinite(change) ? change : null,
  };
}

const KNOWN_STABLECOINS: Record<string, Set<string>> = {
  USDC: new Set([
    "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
  ]),
  USDT0: new Set([
    "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q",
  ]),
};

export function stablecoinUsdFallback(
  code: string,
  issuer: string | null,
): UsdQuote | null {
  if (!issuer) return null;
  const issuers = KNOWN_STABLECOINS[code.trim().toUpperCase()];
  if (!issuers?.has(issuer)) return null;
  return { priceUsd: 1, change24h: null };
}

export function usdPriceKey(
  code: string,
  issuer: string | null,
): string | null {
  if (!code) return null;
  if (code === "XLM" && !issuer) return "id:stellar";
  if (!issuer) return null;
  try {
    const contractId = new Asset(code, issuer).contractId(
      config.networkPassphrase,
    );
    return `contract:${contractId}`;
  } catch {
    return null;
  }
}

function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, RETRY_AFTER_MAX_MS);
  }
  const date = Date.parse(value);
  if (Number.isFinite(date)) {
    return Math.min(Math.max(0, date - Date.now()), RETRY_AFTER_MAX_MS);
  }
  return null;
}

function requestQuoteMap(url: string): Promise<QuoteRequestResult> {
  const existing = inFlightRequests.get(url);
  if (existing) return existing;
  const request = (async (): Promise<QuoteRequestResult> => {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        const retryAfterMs =
          response.status === 429 || response.status === 503
            ? parseRetryAfterMs(response.headers.get("retry-after"))
            : null;
        console.warn(`CoinGecko quote request failed (${response.status})`);
        await response.body?.cancel().catch(() => undefined);
        return { data: null, retryAfterMs };
      }
      const body: unknown = await response.json();
      return {
        data: isRecord(body) ? body : null,
        retryAfterMs: null,
      };
    } catch (error) {
      console.warn(
        "CoinGecko quote request failed:",
        error instanceof Error ? error.name : "unknown error",
      );
      return { data: null, retryAfterMs: null };
    }
  })().finally(() => {
    inFlightRequests.delete(url);
  });
  inFlightRequests.set(url, request);
  return request;
}

function cachedResolution(
  entry: QuoteCacheEntry,
  now: number,
): UsdQuoteResolution | null {
  const elapsed = now - entry.fetchedAt;
  if (entry.failures > 0) {
    const cooldown = Math.max(retryDelayMs(entry.failures), entry.cooldownMs);
    if (elapsed >= cooldown) return null;
    return {
      quote: entry.quote,
      stale: entry.stale,
      retryAfterMs: cooldown - elapsed,
    };
  }
  if (elapsed >= CACHE_TTL_MS) return null;
  return { quote: entry.quote, stale: entry.stale, retryAfterMs: null };
}

export function peekUsdQuotes(keys: string[]): UsdQuoteSnapshot {
  const unique = Array.from(new Set(keys.filter(Boolean)));
  const quotes = new Map<string, UsdQuoteResolution>();
  const refreshKeys: string[] = [];
  const now = Date.now();

  for (const key of unique) {
    const entry = quoteCache.get(key);
    if (!entry) {
      refreshKeys.push(key);
      continue;
    }
    const elapsed = now - entry.fetchedAt;
    if (entry.failures > 0) {
      const cooldown = Math.max(retryDelayMs(entry.failures), entry.cooldownMs);
      if (elapsed < cooldown) {
        quotes.set(key, {
          quote: entry.quote,
          stale: entry.stale,
          retryAfterMs: cooldown - elapsed,
        });
      } else {
        quotes.set(key, {
          quote: entry.quote,
          stale: entry.quote !== null,
          retryAfterMs: null,
        });
        refreshKeys.push(key);
      }
      continue;
    }
    if (elapsed >= CACHE_TTL_MS) {
      quotes.set(key, {
        quote: entry.quote,
        stale: entry.quote !== null,
        retryAfterMs: null,
      });
      refreshKeys.push(key);
      continue;
    }
    quotes.set(key, {
      quote: entry.quote,
      stale: entry.stale,
      retryAfterMs: null,
    });
  }

  return { quotes, refreshKeys };
}

export function refreshUsdQuotes(keys: string[]): void {
  if (!keys.length) return;
  void getUsdQuotes(keys).catch((error) => {
    console.warn(
      "CoinGecko quote refresh failed:",
      error instanceof Error ? error.name : "unknown error",
    );
  });
}

export function rememberUsdPriceKeys(keys: string[]): void {
  for (const key of keys) {
    if (!key || observedPriceKeys.has(key)) continue;
    if (observedPriceKeys.size >= MAX_OBSERVED_PRICE_KEYS) {
      const oldest = observedPriceKeys.values().next().value;
      if (oldest !== undefined) observedPriceKeys.delete(oldest);
    }
    observedPriceKeys.add(key);
  }
}

export function isObservedUsdPriceKey(key: string): boolean {
  return observedPriceKeys.has(key);
}

export function lookupUsdQuotes(keys: string[]): UsdQuoteLookup {
  const unique = Array.from(new Set(keys.filter(Boolean)));
  const { quotes, refreshKeys } = peekUsdQuotes(unique);
  if (refreshKeys.length) refreshUsdQuotes(refreshKeys);

  let pending = refreshKeys.length > 0;
  let retryAfterMs: number | null = refreshKeys.length
    ? QUOTE_REFRESH_RETRY_MS
    : null;
  let hasStale = false;

  for (const key of unique) {
    const resolved = quotes.get(key);
    if (resolved?.stale) hasStale = true;
    if (resolved?.retryAfterMs != null) {
      pending = true;
      retryAfterMs =
        retryAfterMs === null
          ? resolved.retryAfterMs
          : Math.min(retryAfterMs, resolved.retryAfterMs);
    }
  }

  return {
    quotes,
    pending,
    retryAfterMs: pending
      ? (retryAfterMs ?? QUOTE_REFRESH_RETRY_MS)
      : null,
    hasStale,
  };
}

export function startUsdQuotePrewarm(): void {
  if (prewarmTimer) return;
  const keys = new Set<string>();
  const xlmKey = usdPriceKey("XLM", null);
  if (xlmKey) keys.add(xlmKey);
  for (const [code, issuers] of Object.entries(KNOWN_STABLECOINS)) {
    for (const issuer of issuers) {
      const key = usdPriceKey(code, issuer);
      if (key) keys.add(key);
    }
  }
  if (!keys.size) return;

  const priceKeys = Array.from(keys);
  const warm = () => {
    const { refreshKeys } = peekUsdQuotes(priceKeys);
    if (refreshKeys.length) refreshUsdQuotes(refreshKeys);
  };
  warm();
  prewarmTimer = setInterval(warm, PREWARM_INTERVAL_MS);
  prewarmTimer.unref();
}

export async function getUsdQuotes(
  keys: string[],
): Promise<Map<string, UsdQuoteResolution>> {
  const unique = Array.from(new Set(keys.filter(Boolean)));
  const result = new Map<string, UsdQuoteResolution>();
  const missing: string[] = [];
  const now = Date.now();

  for (const key of unique) {
    const cached = quoteCache.get(key);
    const resolution = cached ? cachedResolution(cached, now) : null;
    if (resolution) {
      result.set(key, resolution);
    } else {
      missing.push(key);
    }
  }
  if (!missing.length) return result;

  const ids = missing
    .filter((key) => key.startsWith("id:"))
    .map((key) => key.slice(3));
  const contracts = missing
    .filter((key) => key.startsWith("contract:"))
    .map((key) => key.slice(9));

  const emptyResult: QuoteRequestResult = { data: null, retryAfterMs: null };
  const [simpleResult, tokenResult] = await Promise.all([
    ids.length
      ? requestQuoteMap(
          `${config.coingeckoApiUrl}/simple/price?ids=${encodeURIComponent(ids.join(","))}&vs_currencies=usd&include_24hr_change=true`,
        )
      : Promise.resolve(emptyResult),
    contracts.length
      ? requestQuoteMap(
          `${config.coingeckoApiUrl}/simple/token_price/stellar?contract_addresses=${encodeURIComponent(contracts.join(","))}&vs_currencies=usd&include_24hr_change=true`,
        )
      : Promise.resolve(emptyResult),
  ]);
  const simplePrices = simpleResult.data;
  const tokenPrices = tokenResult.data;

  const tokenQuotes = new Map<string, UsdQuote | null>();
  if (tokenPrices) {
    for (const [contract, value] of Object.entries(tokenPrices)) {
      tokenQuotes.set(contract.toUpperCase(), parseQuote(value));
    }
  }

  const completedAt = Date.now();
  for (const key of missing) {
    const previous = quoteCache.get(key);
    const previousQuote = previous?.quote ?? null;
    const providerResult = key.startsWith("id:")
      ? simpleResult
      : tokenResult;
    const providerErrored = providerResult.data === null;
    let fresh: UsdQuote | null = null;
    if (key.startsWith("id:")) {
      fresh = simplePrices ? parseQuote(simplePrices[key.slice(3)]) : null;
    } else if (key.startsWith("contract:")) {
      fresh = tokenQuotes.get(key.slice(9).toUpperCase()) ?? null;
    }

    if (fresh) {
      const entry: QuoteCacheEntry = {
        quote: fresh,
        fetchedAt: completedAt,
        stale: false,
        failures: 0,
        cooldownMs: 0,
      };
      quoteCache.set(key, entry);
      result.set(key, { quote: fresh, stale: false, retryAfterMs: null });
      continue;
    }

    if (providerErrored) {
      const failures = (previous?.failures ?? 0) + 1;
      const cooldownMs = Math.max(
        retryDelayMs(failures),
        providerResult.retryAfterMs ?? 0,
      );
      const entry: QuoteCacheEntry = {
        quote: previousQuote,
        fetchedAt: completedAt,
        stale: previousQuote !== null,
        failures,
        cooldownMs,
      };
      quoteCache.set(key, entry);
      result.set(key, {
        quote: previousQuote,
        stale: entry.stale,
        retryAfterMs: cooldownMs,
      });
      continue;
    }

    const entry: QuoteCacheEntry = {
      quote: previousQuote,
      fetchedAt: completedAt,
      stale: previousQuote !== null,
      failures: 0,
      cooldownMs: 0,
    };
    quoteCache.set(key, entry);
    result.set(key, {
      quote: previousQuote,
      stale: entry.stale,
      retryAfterMs: null,
    });
  }

  return result;
}
