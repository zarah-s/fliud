export type StellarNetworkName = "testnet" | "public" | "futurenet" | "local";

const DEFAULT_RPC: Record<StellarNetworkName, string> = {
  testnet: "https://soroban-testnet.stellar.org",
  public: "https://soroban-rpc.mainnet.stellar.gateway.fm",
  futurenet: "https://rpc-futurenet.stellar.org",
  local: "http://localhost:8000/soroban/rpc",
};

const DEFAULT_PASSPHRASE: Record<StellarNetworkName, string> = {
  testnet: "Test SDF Network ; September 2015",
  public: "Public Global Stellar Network ; September 2015",
  futurenet: "Test SDF Future Network ; October 2022",
  local: "Standalone Network ; February 2017",
};

function asNetwork(value: string | undefined): StellarNetworkName {
  const normalized = (value ?? "testnet").trim().toLowerCase();
  if (
    normalized === "testnet" ||
    normalized === "public" ||
    normalized === "futurenet" ||
    normalized === "local"
  ) {
    return normalized;
  }
  return "testnet";
}

const stellarNetwork = asNetwork(process.env.STELLAR_NETWORK);

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseTrustProxy(
  value: string | undefined,
): boolean | number | string {
  const raw = (value ?? "").trim();
  if (!raw) return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw.toLowerCase() === "true") return 1;
  if (raw.toLowerCase() === "false") return false;
  return raw;
}

function parseCorsOrigins(value: string | undefined): string[] {
  const raw =
    value ??
    (process.env.NODE_ENV === "production"
      ? ""
      : "http://localhost:5173,http://127.0.0.1:5173");
  return raw
    .split(",")
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

export const config = {
  port: Number(process.env.PORT ?? 8788),
  appId: process.env.PRIVY_APP_ID ?? "",
  appSecret: process.env.PRIVY_APP_SECRET ?? "",
  databaseUrl: process.env.DATABASE_URL ?? "",
  horizonUrl: (
    process.env.HORIZON_URL ?? "https://horizon-testnet.stellar.org"
  ).replace(/\/$/, ""),
  coingeckoApiUrl: (
    process.env.COINGECKO_API_URL ?? "https://api.coingecko.com/api/v3"
  ).replace(/\/$/, ""),
  stellarNetwork,
  rpcUrl: (
    process.env.SOROBAN_RPC_URL || DEFAULT_RPC[stellarNetwork]
  ).trim(),
  networkPassphrase: (
    process.env.NETWORK_PASSPHRASE ||
    DEFAULT_PASSPHRASE[stellarNetwork]
  ).trim(),
  routerId: (process.env.ROUTER_ID ?? "").trim(),
  batchId: (process.env.BATCH_ID ?? "").trim(),
  rpcSourceAccount: (process.env.RPC_SOURCE_ACCOUNT ?? "").trim(),
  proverUrl: (process.env.PROVER_URL ?? "http://localhost:8787")
    .trim()
    .replace(/\/$/, ""),
  proverAuthToken: (process.env.PROVER_AUTH_TOKEN ?? "").trim(),
  // Must match `MAX_PROOF_AGE_SECS` in stellar/crates/handlepay-types/src/lib.rs.
  proofTtlSeconds: Number(process.env.PROOF_TTL_SECONDS ?? 7 * 24 * 60 * 60),
  futureSlackSeconds: Number(process.env.PROOF_FUTURE_SLACK_SECONDS ?? 300),
  indexerPollMs: Number(process.env.INDEXER_POLL_MS ?? 5000),
  indexerStartLedger: process.env.INDEXER_START_LEDGER
    ? Number(process.env.INDEXER_START_LEDGER)
    : undefined,
  // Convenience fee for Claim all, in basis points of each claimed payout.
  bulkClaimFeeBps: Number(process.env.BULK_CLAIM_FEE_BPS ?? 10),
  // Public G.../C... address that receives the Claim all convenience fee.
  feeRecipient: (process.env.FEE_RECIPIENT ?? "").trim(),
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
  rateLimitWindowMs: positiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60_000),
  rateLimitMax: positiveInt(process.env.RATE_LIMIT_MAX, 240),
  recipientPreviewRateLimitMax: positiveInt(
    process.env.RECIPIENT_PREVIEW_RATE_LIMIT_MAX,
    30,
  ),
  claimPrepareRateLimitMax: positiveInt(
    process.env.CLAIM_PREPARE_RATE_LIMIT_MAX,
    30,
  ),
};

export const chainEnabled = Boolean(
  config.routerId && config.rpcSourceAccount && config.rpcUrl,
);
export const proverConfigured = Boolean(
  config.proverUrl && config.proverAuthToken,
);
