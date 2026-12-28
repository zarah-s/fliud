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

type QuoteCacheEntry = {
  quote: UsdQuote | null;
  fetchedAt: number;
  stale: boolean;
  failures: number;
};

const CACHE_TTL_MS = 2 * 60_000;
const RETRY_BASE_MS = 8_000;
const RETRY_MAX_MS = 60_000;
const REQUEST_TIMEOUT_MS = 4_000;
const quoteCache = new Map<string, QuoteCacheEntry>();
const inFlightRequests = new Map<
  string,
  Promise<Record<string, unknown> | null>
>();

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

function requestQuoteMap(
  url: string,
): Promise<Record<string, unknown> | null> {
  const existing = inFlightRequests.get(url);
  if (existing) return existing;
  const request = (async () => {
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      return isRecord(body) ? body : null;
    } catch {
      return null;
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
    const cooldown = retryDelayMs(entry.failures);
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

  const [simplePrices, tokenPrices] = await Promise.all([
    ids.length
      ? requestQuoteMap(
          `${config.coingeckoApiUrl}/simple/price?ids=${encodeURIComponent(ids.join(","))}&vs_currencies=usd&include_24hr_change=true`,
        )
      : Promise.resolve(null),
    contracts.length
      ? requestQuoteMap(
          `${config.coingeckoApiUrl}/simple/token_price/stellar?contract_addresses=${encodeURIComponent(contracts.join(","))}&vs_currencies=usd&include_24hr_change=true`,
        )
      : Promise.resolve(null),
  ]);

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
    const providerErrored = key.startsWith("id:")
      ? !simplePrices
      : !tokenPrices;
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
      };
      quoteCache.set(key, entry);
      result.set(key, { quote: fresh, stale: false, retryAfterMs: null });
      continue;
    }

    if (providerErrored) {
      const failures = (previous?.failures ?? 0) + 1;
      const entry: QuoteCacheEntry = {
        quote: previousQuote,
        fetchedAt: completedAt,
        stale: previousQuote !== null,
        failures,
      };
      quoteCache.set(key, entry);
      result.set(key, {
        quote: previousQuote,
        stale: entry.stale,
        retryAfterMs: retryDelayMs(failures),
      });
      continue;
    }

    const entry: QuoteCacheEntry = {
      quote: previousQuote,
      fetchedAt: completedAt,
      stale: previousQuote !== null,
      failures: 0,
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
