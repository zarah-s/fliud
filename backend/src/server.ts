import cors from "cors";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { PrivyClient } from "@privy-io/node";
import { Asset } from "@stellar/stellar-sdk";
import { chainEnabled, config, proverConfigured } from "./config.js";
import { pool } from "./db.js";
import { initializeDatabase } from "./db.js";
import {
  discordDirectoryEntries,
  identitiesFromLinkedAccounts,
  parseDiscordHandle,
  parseLinkedAccounts,
  walletHashHex,
  type LinkedIdentity,
} from "./identity.js";
import {
  getTokenMetadataCached,
  startIndexer,
} from "./indexer.js";
import {
  isFreshAt,
  getOrGenerateProof,
  invalidateStaleProofs,
  nowSeconds,
  pruneExpiredProofs,
  ProofRateLimitError,
  warmIdentityProof,
} from "./proofs.js";
import {
  isObservedUsdPriceKey,
  lookupUsdQuotes,
  rememberUsdPriceKeys,
  stablecoinUsdFallback,
  startUsdQuotePrewarm,
  usdPriceKey,
} from "./prices.js";
import {
  NotFoundError,
  readDeposit,
  readKeySetRevision,
  readOwnerCache,
  readBatchFeePolicy,
  readPolicyFeeBps,
  readVerifierAllowed,
  type DepositRecord,
} from "./stellar.js";

if (!config.appId || !config.appSecret || !config.databaseUrl) {
  throw new Error(
    "PRIVY_APP_ID, PRIVY_APP_SECRET, and DATABASE_URL are required",
  );
}

const privy = new PrivyClient({
  appId: config.appId,
  appSecret: config.appSecret,
});
const app = express();
type PrivyUser = {
  id: string;
  linked_accounts?: unknown;
  linkedAccounts?: unknown;
};
type AuthenticatedRequest = Request & { privyUser?: PrivyUser };

type LinkedAccounts = ReturnType<typeof parseLinkedAccounts>;

function userContext(user: PrivyUser): {
  accounts: LinkedAccounts;
  identities: LinkedIdentity[];
  address: string | null;
} {
  const accounts = parseLinkedAccounts(
    user.linked_accounts ?? user.linkedAccounts,
  );
  const identities = identitiesFromLinkedAccounts(accounts);
  const stellarWallet = accounts.find(
    (account) =>
      account.type === "wallet" &&
      (account.chain_type === "stellar" ||
        account.chainType === "stellar") &&
      typeof account.address === "string" &&
      account.address.startsWith("G"),
  );
  const address =
    typeof stellarWallet?.address === "string" ? stellarWallet.address : null;
  return { accounts, identities, address };
}

function privyTokenFailureIsInvalid(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /expired|invalid|unable to parse/i.test(message);
}

async function authenticate(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  const idToken = req.header("privy-id-token");
  if (!idToken) {
    res.status(401).json({ error: "sign in with Privy to continue" });
    return;
  }
  try {
    req.privyUser = (await privy
      .users()
      .get({ id_token: idToken })) as PrivyUser;
    next();
  } catch (error) {
    if (!privyTokenFailureIsInvalid(error)) {
      console.warn("Privy token verification is temporarily unavailable");
      res.status(503).json({
        error: "Sign-in verification is temporarily unavailable. Please try again.",
      });
      return;
    }
    res.status(401).json({ error: "Privy session is invalid or expired" });
  }
}

app.disable("x-powered-by");
if (config.trustProxy !== false) {
  app.set("trust proxy", config.trustProxy);
}

const allowedCorsOrigins = new Set(config.corsOrigins);
function rateLimitHandler(message: string) {
  return (_req: Request, res: Response) => {
    res.status(429).json({ error: message });
  };
}

const apiRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: config.rateLimitMax,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: rateLimitHandler(
    "Too many requests. Please wait a moment and try again.",
  ),
});
const recipientPreviewRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: config.recipientPreviewRateLimitMax,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: rateLimitHandler(
    "Too many recipient lookups. Please wait a moment and try again.",
  ),
});
const claimPrepareRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: config.claimPrepareRateLimitMax,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: rateLimitHandler(
    "Too many claim requests. Please wait a moment and try again.",
  ),
});
const refundPrepareRateLimiter = rateLimit({
  windowMs: config.rateLimitWindowMs,
  limit: config.claimPrepareRateLimitMax,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: rateLimitHandler(
    "Too many refund requests. Please wait a moment and try again.",
  ),
});

app.use(helmet());
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedCorsOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: false,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "privy-id-token"],
    exposedHeaders: ["RateLimit", "RateLimit-Policy", "Retry-After"],
    maxAge: 600,
  }),
);
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

app.get("/api/healthz", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({
      ok: true,
      privyConfigured: true,
      inboxIndexerEnabled: chainEnabled,
      proverConfigured,
      chainEnabled,
    });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.use("/api", apiRateLimiter);
app.use(express.json({ limit: "32kb" }));

type FeePolicyResponse = {
  transferFeeBps: number;
  bulkClaimFeeBps: number;
  feeRecipient: string | null;
};
let feePolicyCache: { value: FeePolicyResponse; expiresAt: number } | null =
  null;

async function getFeePolicy(): Promise<FeePolicyResponse> {
  if (feePolicyCache && feePolicyCache.expiresAt > Date.now()) {
    return feePolicyCache.value;
  }
  const transferFeeBps = await readPolicyFeeBps();
  let bulkClaimFeeBps =
    Number.isInteger(config.bulkClaimFeeBps) &&
    config.bulkClaimFeeBps >= 0 &&
    config.bulkClaimFeeBps <= 100
      ? config.bulkClaimFeeBps
      : 10;
  let feeRecipient = config.feeRecipient || null;
  if (config.batchId) {
    try {
      const batch = await readBatchFeePolicy(config.batchId);
      bulkClaimFeeBps = batch.bulkFeeBps;
      feeRecipient = batch.feeRecipient;
    } catch (error) {
      console.warn(
        "batch fee policy lookup failed:",
        error instanceof Error ? error.message : "unknown error",
      );
      feeRecipient = null;
    }
  }
  const value: FeePolicyResponse = {
    transferFeeBps,
    bulkClaimFeeBps,
    feeRecipient,
  };
  feePolicyCache = { value, expiresAt: Date.now() + 60_000 };
  return value;
}

app.get("/api/fees", authenticate, async (_req: AuthenticatedRequest, res) => {
  try {
    res.json(await getFeePolicy());
  } catch (error) {
    console.warn(
      "fee policy lookup failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    res.status(503).json({ error: "Fee quote is unavailable right now." });
  }
});

type DiscordResolution = "exact" | "resolved" | "ambiguous" | "fallback";

type RecipientPreview = {
  verifiable: boolean;
  found: boolean;
  provider: string;
  displayName: string | null;
  username: string | null;
  avatarUrl: string | null;
  bio: string | null;
  profileUrl: string | null;
  note: string;
  status: "success" | "warning" | "error";
  resolution?: DiscordResolution | null;
  resolvedIdentity?: string | null;
  resolutionMatches?: string[] | null;
};

const recipientPreviewCache = new Map<
  string,
  { value: RecipientPreview; expiresAt: number }
>();

function displayDiscordHandle(value: string): string {
  return value.replace(/#0$/, "");
}

function discordResolutionPreview(input: {
  resolution: DiscordResolution;
  baseUsername: string;
  resolvedIdentity: string | null;
  matches: string[];
  linked: boolean;
}): RecipientPreview {
  let note: string;
  if (input.resolution === "ambiguous") {
    note = `Multiple linked Fliud Discord accounts match "${input.baseUsername}". Enter the full handle: ${input.matches.join(", ")}.`;
  } else if (input.resolution === "fallback") {
    note = `No linked Fliud Discord account matched "${input.baseUsername}". This will be sent to the modern handle ${input.baseUsername}#0; for a legacy account, enter ${input.baseUsername}#N.`;
  } else if (input.linked && input.resolvedIdentity) {
    note = `Linked Fliud Discord account matched: @${displayDiscordHandle(input.resolvedIdentity)}.`;
  } else {
    note = `No linked Fliud Discord account matched @${displayDiscordHandle(input.resolvedIdentity ?? input.baseUsername)}. Double-check the exact handle before sending.`;
  }
  return {
    verifiable: false,
    found: input.linked,
    provider: "discord_oauth",
    displayName: null,
    username: null,
    avatarUrl: null,
    bio: null,
    profileUrl: null,
    note,
    status: input.linked && input.resolvedIdentity ? "success" : "warning",
    resolution: input.resolution,
    resolvedIdentity: input.resolvedIdentity,
    resolutionMatches: input.matches,
  };
}

function unsupportedPreview(type: string): RecipientPreview {
  const labels: Record<string, string> = {
    email: "Email",
    phone: "Phone",
    google_oauth: "Google",
    linkedin_oauth: "LinkedIn",
    apple_oauth: "Apple",
    twitter_oauth: "X / Twitter",
    discord_oauth: "Discord",
    telegram: "Telegram",
    tiktok_oauth: "TikTok",
    instagram_oauth: "Instagram",
    farcaster: "Farcaster",
  };
  const label = labels[type] ?? "This identity type";
  return {
    verifiable: false,
    found: false,
    provider: type,
    displayName: null,
    username: null,
    avatarUrl: null,
    bio: null,
    profileUrl: null,
    note: `${label} has no public profile lookup here, so double-check the exact identity before sending.`,
    status: "warning",
  };
}

async function lookupGithubPreview(username: string): Promise<RecipientPreview> {
  const response = await fetch(
    `https://api.github.com/users/${encodeURIComponent(username)}`,
    {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "Fliud/1.0",
        ...(process.env.GITHUB_TOKEN
          ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` }
          : {}),
      },
      signal: AbortSignal.timeout(6000),
    },
  );
  if (response.status === 404) {
    return {
      verifiable: true,
      found: false,
      provider: "github_oauth",
      displayName: null,
      username,
      avatarUrl: null,
      bio: null,
      profileUrl: null,
      note: `No public GitHub profile was found for @${username}. Double-check the username before sending.`,
      status: "warning",
    };
  }
  if (!response.ok) {
    return {
      verifiable: true,
      found: false,
      provider: "github_oauth",
      displayName: null,
      username,
      avatarUrl: null,
      bio: null,
      profileUrl: null,
      note: "GitHub profile preview is temporarily unavailable. Double-check the username before sending.",
      status: "error",
    };
  }
  const profile = (await response.json()) as {
    login?: unknown;
    name?: unknown;
    avatar_url?: unknown;
    bio?: unknown;
    html_url?: unknown;
  };
  const login =
    typeof profile.login === "string" && profile.login ? profile.login : username;
  const name =
    typeof profile.name === "string" && profile.name.trim()
      ? profile.name.trim()
      : null;
  const avatar =
    typeof profile.avatar_url === "string" &&
    profile.avatar_url.startsWith("https://")
      ? profile.avatar_url
      : null;
  const bio =
    typeof profile.bio === "string" && profile.bio.trim()
      ? profile.bio.trim()
      : null;
  const profileUrl =
    typeof profile.html_url === "string" &&
    profile.html_url.startsWith(`https://github.com/`)
      ? profile.html_url
      : `https://github.com/${encodeURIComponent(login)}`;
  return {
    verifiable: true,
    found: true,
    provider: "github_oauth",
    displayName: name,
    username: login,
    avatarUrl: avatar,
    bio,
    profileUrl,
    note: "Public GitHub profile matched. Confirm this is the person you intend to pay.",
    status: "success",
  };
}

app.get(
  "/api/recipients/preview",
  recipientPreviewRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    const type = typeof req.query.type === "string" ? req.query.type.trim() : "";
    const rawValue =
      typeof req.query.value === "string" ? req.query.value.trim() : "";
    if (!/^[a-z_]{1,32}$/.test(type) || !rawValue || rawValue.length > 254) {
      res.status(400).json({ error: "Enter a valid identity to preview." });
      return;
    }
    if (type === "wallet") {
      res.json(unsupportedPreview(type));
      return;
    }
    if (type === "discord_oauth") {
      const parsed = parseDiscordHandle(rawValue);
      if (!parsed) {
        res
          .status(400)
          .json({ error: "Enter a valid Discord username without @." });
        return;
      }
      try {
        if (parsed.discriminator !== null) {
          const result = await pool.query<{ canonical_value: string }>(
            `SELECT canonical_value
             FROM discord_identity_directory
             WHERE canonical_value = $1
             LIMIT 1`,
            [parsed.canonicalValue],
          );
          const linked = (result.rowCount ?? 0) > 0;
          res.json(
            discordResolutionPreview({
              resolution: "exact",
              baseUsername: parsed.baseUsername,
              resolvedIdentity: parsed.canonicalValue,
              matches: [],
              linked,
            }),
          );
          return;
        }
        const result = await pool.query<{ canonical_value: string }>(
          `SELECT DISTINCT canonical_value
           FROM discord_identity_directory
           WHERE base_username = $1
           ORDER BY canonical_value
           LIMIT 20`,
          [parsed.baseUsername],
        );
        const matches = result.rows.map((row) => row.canonical_value);
        if (matches.length > 1) {
          res.json(
            discordResolutionPreview({
              resolution: "ambiguous",
              baseUsername: parsed.baseUsername,
              resolvedIdentity: null,
              matches,
              linked: false,
            }),
          );
          return;
        }
        if (matches.length === 1) {
          res.json(
            discordResolutionPreview({
              resolution: "resolved",
              baseUsername: parsed.baseUsername,
              resolvedIdentity: matches[0],
              matches,
              linked: true,
            }),
          );
          return;
        }
        res.json(
          discordResolutionPreview({
            resolution: "fallback",
            baseUsername: parsed.baseUsername,
            resolvedIdentity: `${parsed.baseUsername}#0`,
            matches: [],
            linked: false,
          }),
        );
        return;
      } catch (error) {
        console.warn(
          "discord recipient lookup failed:",
          error instanceof Error ? error.message : "unknown error",
        );
        res
          .status(503)
          .json({ error: "Discord recipient lookup is unavailable right now." });
        return;
      }
    }
    if (type !== "github_oauth") {
      res.json(unsupportedPreview(type));
      return;
    }
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(rawValue)) {
      res.status(400).json({ error: "Enter a valid GitHub username without @." });
      return;
    }
    const cacheKey = `github_oauth:${rawValue.toLowerCase()}`;
    const cached = recipientPreviewCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      res.json(cached.value);
      return;
    }
    try {
      const value = await lookupGithubPreview(rawValue);
      if (recipientPreviewCache.size > 500) recipientPreviewCache.clear();
      recipientPreviewCache.set(cacheKey, {
        value,
        expiresAt: Date.now() + (value.found ? 10 * 60_000 : 2 * 60_000),
      });
      res.json(value);
    } catch {
      res.json({
        verifiable: true,
        found: false,
        provider: "github_oauth",
        displayName: null,
        username: rawValue,
        avatarUrl: null,
        bio: null,
        profileUrl: null,
        note: "GitHub profile preview is temporarily unavailable. Double-check the username before sending.",
      });
    }
  },
);

app.get("/api/me", authenticate, async (req: AuthenticatedRequest, res) => {
  const user = req.privyUser!;
  const { identities, address } = userContext(user);
  const discordEntries = discordDirectoryEntries(identities);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query(
      `INSERT INTO wallet_users (privy_user_id, stellar_address)
       VALUES ($1, $2)
       ON CONFLICT (privy_user_id) DO UPDATE
       SET stellar_address = COALESCE(EXCLUDED.stellar_address, wallet_users.stellar_address), updated_at = now()`,
      [user.id, address],
    );
    await db.query(
      "DELETE FROM linked_identity_hashes WHERE privy_user_id = $1",
      [user.id],
    );
    for (const identity of identities) {
      await db.query(
        `INSERT INTO linked_identity_hashes (privy_user_id, identity_type, identity_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [user.id, identity.type, identity.hash],
      );
    }
    await db.query(
      "DELETE FROM discord_identity_directory WHERE privy_user_id = $1",
      [user.id],
    );
    for (const entry of discordEntries) {
      await db.query(
        `INSERT INTO discord_identity_directory
           (privy_user_id, identity_hash, canonical_value, base_username, discriminator)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (privy_user_id, identity_hash) DO UPDATE
         SET canonical_value = EXCLUDED.canonical_value,
             base_username = EXCLUDED.base_username,
             discriminator = EXCLUDED.discriminator,
             updated_at = now()`,
        [
          user.id,
          entry.identityHash,
          entry.canonicalValue,
          entry.baseUsername,
          entry.discriminator,
        ],
      );
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
  await invalidateStaleProofs(user.id, identities, address);
  res.json({
    id: user.id,
    stellarAddress: address,
    linkedIdentities: identities.map(({ type, value }) => ({ type, value })),
  });
});

app.post(
  "/api/wallet",
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    const address =
      typeof req.body?.address === "string" ? req.body.address : "";
    const user = req.privyUser!;
    const context = userContext(user);
    const linked = context.accounts.some(
      (account) =>
        account.type === "wallet" &&
        (account.chain_type === "stellar" ||
          account.chainType === "stellar") &&
        account.address === address,
    );
    if (!linked) {
      res
        .status(403)
        .json({ error: "wallet is not linked to this Privy account" });
      return;
    }
    await pool.query(
      `INSERT INTO wallet_users (privy_user_id, stellar_address)
       VALUES ($1, $2)
       ON CONFLICT (privy_user_id) DO UPDATE SET stellar_address = EXCLUDED.stellar_address, updated_at = now()`,
      [user.id, address],
    );
    await invalidateStaleProofs(user.id, context.identities, address);
    res.json({ address });
  },
);

const STELLAR_ASSET_NAMES: Record<string, string> = {
  USDC: "USD Coin",
  USDT: "Tether USD",
  USDT0: "Tether USD",
  EURC: "Euro Coin",
  AQUA: "Aquarius",
  yXLM: "yXLM",
  yUSDC: "yUSDC",
  SHX: "Stronghold Token",
  SLT: "Smartlands",
};

function roundUsd(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

const STROOPS_PER_UNIT = 10_000_000n;
const BASE_RESERVE_STROOPS = 5_000_000n;

function formatStroops(stroops: bigint): string {
  const whole = stroops / STROOPS_PER_UNIT;
  const fraction = (stroops % STROOPS_PER_UNIT)
    .toString()
    .padStart(7, "0")
    .replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

const HORIZON_REQUEST_TIMEOUT_MS = 4_000;
const HORIZON_REQUEST_ATTEMPTS = 3;
const HORIZON_RETRY_BASE_MS = 300;

type HorizonJsonResult<T> =
  | { status: number; ok: true; data: T }
  | { status: number; ok: false; data: null };

function horizonStatusIsRetryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

async function fetchHorizonJson<T>(
  path: string,
  options: { attempts?: number } = {},
): Promise<HorizonJsonResult<T>> {
  const attempts = Math.max(1, options.attempts ?? HORIZON_REQUEST_ATTEMPTS);
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${config.horizonUrl}${path}`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(HORIZON_REQUEST_TIMEOUT_MS),
      });
      if (response.ok) {
        return {
          status: response.status,
          ok: true,
          data: (await response.json()) as T,
        };
      }
      if (
        !horizonStatusIsRetryable(response.status) ||
        attempt === attempts - 1
      ) {
        await response.body?.cancel().catch(() => undefined);
        return { status: response.status, ok: false, data: null };
      }
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      lastError = error;
      if (attempt === attempts - 1) {
        throw error;
      }
    }
    await new Promise((resolve) =>
      setTimeout(resolve, HORIZON_RETRY_BASE_MS * (attempt + 1)),
    );
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("Horizon request failed");
}

app.get(
  "/api/balances",
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    const user = req.privyUser!;
    const includePrices =
      req.query.prices !== "0" && req.query.prices !== "false";
    const result = await pool.query(
      "SELECT stellar_address FROM wallet_users WHERE privy_user_id = $1",
      [user.id],
    );
    const address = result.rows[0]?.stellar_address as string | undefined;
    if (!address) {
      res.json({
        address: null,
        accountExists: false,
        balances: [],
        totalUsd: 0,
        hasUnpricedBalances: false,
        pricing: { stale: false, pending: false, retryAfterMs: null },
      });
      return;
    }

    let accountResponse: HorizonJsonResult<{
      balances?: Array<Record<string, string>>;
      subentry_count?: number;
      num_sponsoring?: number;
      num_sponsored?: number;
    }>;
    try {
      accountResponse = await fetchHorizonJson(
        `/accounts/${encodeURIComponent(address)}`,
      );
    } catch (error) {
      console.warn(
        "balance lookup failed:",
        error instanceof Error ? error.message : "unknown error",
      );
      res.status(503).json({
        error: "Balance service is temporarily unavailable. Please try again shortly.",
      });
      return;
    }
    if (accountResponse.status === 404) {
      res.json({
        address,
        accountExists: false,
        balances: [],
        totalUsd: 0,
        hasUnpricedBalances: false,
        pricing: { stale: false, pending: false, retryAfterMs: null },
      });
      return;
    }
    if (!accountResponse.ok) {
      res
        .status(502)
        .json({ error: "Balance service is temporarily unavailable" });
      return;
    }
    const account = accountResponse.data;
    const reserveEntries = Math.max(
      2,
      2 +
        Math.max(0, Math.trunc(Number(account.subentry_count ?? 0))) +
        Math.max(0, Math.trunc(Number(account.num_sponsoring ?? 0))) -
        Math.max(0, Math.trunc(Number(account.num_sponsored ?? 0))),
    );
    const nativeReserve = formatStroops(
      BigInt(reserveEntries) * BASE_RESERVE_STROOPS,
    );

    const parsed = (account.balances ?? [])
      .map((balance) => {
        const isNative = balance.asset_type === "native";
        const code = isNative
          ? "XLM"
          : (balance.asset_code ?? "").trim();
        const issuer =
          isNative || !balance.asset_issuer
            ? null
            : balance.asset_issuer.trim();
        const amount = typeof balance.balance === "string" ? balance.balance : "0";
        return {
          isNative,
          code,
          issuer,
          amount,
          asset: isNative ? "XLM" : `${code}:${issuer ?? ""}`,
          name: isNative ? "Lumens" : STELLAR_ASSET_NAMES[code] ?? code,
          priceKey: usdPriceKey(code, issuer),
        };
      })
      .filter(
        (balance) =>
          balance.code.length > 0 &&
          (balance.isNative || balance.issuer !== null) &&
          Number.isFinite(Number(balance.amount)) &&
          Number(balance.amount) > 0,
      );

    const priceKeys = parsed
      .map((balance) => balance.priceKey)
      .filter((key): key is string => Boolean(key));
    rememberUsdPriceKeys(priceKeys);

    if (!includePrices) {
      const unpriced = parsed.map((balance) => ({
        asset: balance.asset,
        code: balance.code,
        issuer: balance.issuer,
        name: balance.name,
        isNative: balance.isNative,
        amount: balance.amount,
        priceUsd: null,
        change24h: null,
        valueUsd: null,
      }));
      res.json({
        address,
        accountExists: true,
        balances: unpriced,
        nativeReserve,
        totalUsd: 0,
        hasUnpricedBalances: unpriced.length > 0,
        pricing: {
          stale: false,
          pending: false,
          retryAfterMs: null,
        },
      });
      return;
    }

    const {
      quotes,
      pending: pricingPending,
      retryAfterMs: priceRetryAfterMs,
      hasStale: hasStalePrice,
    } = lookupUsdQuotes(priceKeys);

    const balances = parsed.map((balance) => {
      const resolved = balance.priceKey
        ? quotes.get(balance.priceKey)
        : undefined;
      const quote =
        resolved?.quote ?? stablecoinUsdFallback(balance.code, balance.issuer);
      const numericAmount = Number(balance.amount);
      const valueUsd = quote
        ? roundUsd(numericAmount * quote.priceUsd)
        : null;
      return {
        asset: balance.asset,
        code: balance.code,
        issuer: balance.issuer,
        name: balance.name,
        isNative: balance.isNative,
        amount: balance.amount,
        priceUsd: quote?.priceUsd ?? null,
        change24h: quote?.change24h ?? null,
        valueUsd,
      };
    });

    res.json({
      address,
      accountExists: true,
      balances,
      nativeReserve,
      totalUsd: roundUsd(
        balances.reduce((sum, balance) => sum + (balance.valueUsd ?? 0), 0),
      ),
      hasUnpricedBalances: balances.some(
        (balance) => balance.valueUsd === null,
      ),
      pricing: {
        stale: hasStalePrice,
        pending: pricingPending,
        retryAfterMs: pricingPending ? priceRetryAfterMs : null,
      },
    });
  },
);

app.get(
  "/api/balances/prices",
  authenticate,
  (req: AuthenticatedRequest, res) => {
    const rawAssets =
      typeof req.query.assets === "string" ? req.query.assets.trim() : "";
    if (rawAssets.length > 2_000) {
      res.status(400).json({ error: "Too many assets to price." });
      return;
    }
    const assets = rawAssets
      ? rawAssets.split(",").slice(0, 25).map((asset) => asset.trim())
      : [];
    const requested: Array<{
      asset: string;
      code: string;
      issuer: string | null;
      priceKey: string;
    }> = [];
    for (const asset of assets) {
      if (!asset) continue;
      let code: string;
      let issuer: string | null = null;
      if (asset === "XLM") {
        code = "XLM";
      } else {
        const separator = asset.indexOf(":");
        if (separator <= 0) continue;
        code = asset.slice(0, separator).trim();
        issuer = asset.slice(separator + 1).trim() || null;
        if (
          !/^[A-Za-z0-9]{1,12}$/.test(code) ||
          !issuer ||
          !/^G[A-Z2-7]{55}$/.test(issuer)
        ) {
          continue;
        }
      }
      const priceKey = usdPriceKey(code, issuer);
      if (!priceKey || !isObservedUsdPriceKey(priceKey)) continue;
      requested.push({ asset, code, issuer, priceKey });
    }

    const {
      quotes,
      pending,
      retryAfterMs,
      hasStale,
    } = lookupUsdQuotes(requested.map((item) => item.priceKey));
    const priceQuotes: Record<
      string,
      { priceUsd: number | null; change24h: number | null; stale: boolean }
    > = {};
    for (const item of requested) {
      const resolved = quotes.get(item.priceKey);
      const quote =
        resolved?.quote ?? stablecoinUsdFallback(item.code, item.issuer);
      priceQuotes[item.asset] = {
        priceUsd: quote?.priceUsd ?? null,
        change24h: quote?.change24h ?? null,
        stale: resolved?.stale ?? false,
      };
    }

    res.json({
      quotes: priceQuotes,
      pricing: {
        stale: hasStale,
        pending,
        retryAfterMs: pending ? retryAfterMs : null,
      },
    });
  },
);

type DepositRow = {
  deposit_id: string;
  identity_hash: string;
  identity_type: string | null;
  vault_address: string;
  verifier_address: string;
  funder_address: string;
  refunder_address: string | null;
  token_address: string;
  token_symbol: string | null;
  token_decimals: number | null;
  amount: string;
  fee_bps: number;
  fee_amount: string;
  net_amount: string;
  funded_at: string;
  refund_window: string;
  consumed: boolean;
  status: string;
  claimable: boolean;
};

function feeFor(amount: bigint, feeBps: number): bigint {
  const capped = Math.max(0, Math.min(100, Number(feeBps) || 0));
  return (amount * BigInt(capped)) / 10_000n;
}

function serializeDeposit(
  row: Record<string, unknown> & {
    token_symbol?: string | null;
    token_decimals?: number | null;
    claimable?: boolean;
  },
): DepositRow {
  const amount = BigInt(String(row.amount ?? "0"));
  const feeBps = Number(row.fee_bps ?? 0);
  const fee = feeFor(amount, feeBps);
  const consumed = Boolean(row.consumed);
  const status = String(row.status ?? (consumed ? "settled" : "funded"));
  return {
    deposit_id: String(row.deposit_id),
    identity_hash: String(row.identity_hash ?? "").trim(),
    identity_type: (row.identity_type as string | null) ?? null,
    vault_address: String(row.vault_address ?? ""),
    verifier_address: String(row.verifier_address ?? ""),
    funder_address: String(row.funder_address ?? ""),
    refunder_address: (row.refunder_address as string | null) ?? null,
    token_address: String(row.token_address ?? ""),
    token_symbol: row.token_symbol ?? null,
    token_decimals: row.token_decimals ?? null,
    amount: amount.toString(),
    fee_bps: feeBps,
    fee_amount: fee.toString(),
    net_amount: (amount - fee).toString(),
    funded_at: String(row.funded_at ?? "0"),
    refund_window: String(row.refund_window ?? "0"),
    consumed,
    status,
    claimable: !consumed && status === "funded" && row.claimable !== false,
  };
}

type InboxFilter = "all" | "unclaimed" | "window-ended";
const INBOX_FILTERS = new Set<InboxFilter>([
  "all",
  "unclaimed",
  "window-ended",
]);
const INBOX_MAX_PAGE_SIZE = 100;
const INBOX_CLAIMABLE_LIMIT = 100;

const INBOX_SELECT_COLUMNS = `d.deposit_id::text,
            BTRIM(d.identity_hash) AS identity_hash,
            (SELECT i.identity_type
               FROM linked_identity_hashes i
              WHERE i.privy_user_id = $1
                AND BTRIM(i.identity_hash) = BTRIM(d.identity_hash)
              LIMIT 1) AS identity_type,
            d.vault_address,
            d.verifier_address,
            d.funder_address,
            d.refunder_address,
            d.token_address,
            d.amount::text,
            d.funded_at::text,
            d.refund_window::text,
            d.fee_bps,
            d.consumed,
            d.status`;

function parseInboxPageParam(
  value: unknown,
  fallback: number,
  max: number,
): number | null {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) return null;
  return parsed;
}

async function readInboxCounts(userId: string): Promise<{
  all: number;
  unclaimed: number;
  windowEnded: number;
}> {
  const result = await pool.query(
    `SELECT COUNT(*)::int AS all_count,
            COUNT(*) FILTER (WHERE NOT d.consumed)::int AS unclaimed_count,
            COUNT(*) FILTER (
              WHERE NOT d.consumed
                AND d.funded_at + d.refund_window < $2::bigint
            )::int AS window_ended_count
       FROM indexed_deposits d
      WHERE EXISTS (
        SELECT 1 FROM linked_identity_hashes i
         WHERE i.privy_user_id = $1
           AND BTRIM(i.identity_hash) = BTRIM(d.identity_hash)
      )`,
    [userId, nowSeconds()],
  );
  const row = (result.rows[0] ?? {}) as Record<string, unknown>;
  return {
    all: Number(row.all_count ?? 0),
    unclaimed: Number(row.unclaimed_count ?? 0),
    windowEnded: Number(row.window_ended_count ?? 0),
  };
}

async function serializeInboxRows(
  rows: Array<Record<string, unknown>>,
): Promise<Array<ReturnType<typeof serializeDeposit>>> {
  const tokens = Array.from(
    new Set(rows.map((row) => String(row.token_address ?? ""))),
  );
  const metadata = new Map<
    string,
    { symbol: string | null; decimals: number | null }
  >();
  await Promise.all(
    tokens.map(async (token) => {
      if (!token) return;
      metadata.set(token, await getTokenMetadataCached(token));
    }),
  );
  return rows.map((row) => {
    const token = metadata.get(String(row.token_address ?? ""));
    return serializeDeposit({
      ...row,
      token_symbol: token?.symbol ?? null,
      token_decimals: token?.decimals ?? null,
    });
  });
}

function warmInboxProofs(
  deposits: Array<{
    identity_hash: string;
    verifier_address: string;
    consumed: boolean;
    claimable: boolean;
  }>,
  identities: LinkedIdentity[],
  address: string | null,
  userId: string,
  idToken: string,
) {
  if (!address) return;
  const byHash = new Map(
    identities.map((identity) => [identity.hash, identity]),
  );
  const warmed = new Set<string>();
  for (const deposit of deposits) {
    if (deposit.consumed || !deposit.claimable) continue;
    const identity = byHash.get(deposit.identity_hash);
    if (!identity || warmed.has(identity.hash)) continue;
    warmed.add(identity.hash);
    warmIdentityProof({
      userId,
      identity,
      wallet: address,
      jwt: idToken,
      verifier: deposit.verifier_address || undefined,
    });
  }
}

app.get("/api/inbox", authenticate, async (req: AuthenticatedRequest, res) => {
  const rawFilter = req.query.filter;
  const filter =
    typeof rawFilter === "string" ? rawFilter : rawFilter === undefined ? "all" : "";
  if (!INBOX_FILTERS.has(filter as InboxFilter)) {
    res.status(400).json({ error: "invalid inbox filter" });
    return;
  }
  const page = parseInboxPageParam(req.query.page, 1, 100_000);
  const pageSize = parseInboxPageParam(
    req.query.pageSize,
    20,
    INBOX_MAX_PAGE_SIZE,
  );
  if (page === null || pageSize === null) {
    res.status(400).json({ error: "invalid inbox pagination" });
    return;
  }
  if (!chainEnabled) {
    res.json({
      synced: false,
      deposits: [],
      counts: { all: 0, unclaimed: 0, windowEnded: 0 },
      pagination: { page: 1, pageSize, total: 0, pageCount: 1 },
    });
    return;
  }
  const user = req.privyUser!;
  const idToken = req.header("privy-id-token")!;
  const { identities, address } = userContext(user);
  const inboxFilter = filter as InboxFilter;

  let counts = await readInboxCounts(user.id);
  const totalFor = (value: typeof counts) =>
    inboxFilter === "unclaimed"
      ? value.unclaimed
      : inboxFilter === "window-ended"
        ? value.windowEnded
        : value.all;
  let total = totalFor(counts);
  let pageCount = Math.max(1, Math.ceil(total / pageSize));
  let currentPage = Math.min(page, pageCount);
  const pageSql = `SELECT ${INBOX_SELECT_COLUMNS}
       FROM indexed_deposits d
      WHERE EXISTS (
        SELECT 1 FROM linked_identity_hashes i
         WHERE i.privy_user_id = $1
           AND BTRIM(i.identity_hash) = BTRIM(d.identity_hash)
      )
        AND (
          $3::text = 'all'
          OR ($3::text = 'unclaimed' AND NOT d.consumed)
          OR (
            $3::text = 'window-ended'
            AND NOT d.consumed
            AND d.funded_at + d.refund_window < $2::bigint
          )
        )
      ORDER BY d.funded_at DESC, d.deposit_id DESC
      LIMIT $4 OFFSET $5`;
  const loadRows = async (targetPage: number) => {
    const result = await pool.query(pageSql, [
      user.id,
      nowSeconds(),
      inboxFilter,
      pageSize,
      (targetPage - 1) * pageSize,
    ]);
    return result.rows as Array<Record<string, unknown>>;
  };
  let rows = await loadRows(currentPage);

  const finalCounts = await readInboxCounts(user.id);
  const finalTotal = totalFor(finalCounts);
  const finalPageCount = Math.max(1, Math.ceil(finalTotal / pageSize));
  if (finalPageCount < currentPage) {
    currentPage = finalPageCount;
    rows = await loadRows(currentPage);
  }
  counts = finalCounts;
  total = finalTotal;
  pageCount = finalPageCount;

  const deposits = await serializeInboxRows(rows);
  warmInboxProofs(deposits, identities, address, user.id, idToken);

  res.json({
    synced: true,
    deposits,
    counts,
    pagination: {
      page: currentPage,
      pageSize,
      total,
      pageCount,
    },
  });
});

app.get(
  "/api/inbox/claimable",
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    if (!chainEnabled) {
      res.json({ synced: false, deposits: [] });
      return;
    }
    const user = req.privyUser!;
    const idToken = req.header("privy-id-token")!;
    const { identities, address } = userContext(user);
    const result = await pool.query(
      `SELECT ${INBOX_SELECT_COLUMNS}
         FROM indexed_deposits d
        WHERE NOT d.consumed
          AND EXISTS (
            SELECT 1 FROM linked_identity_hashes i
             WHERE i.privy_user_id = $1
               AND BTRIM(i.identity_hash) = BTRIM(d.identity_hash)
          )
        ORDER BY d.funded_at DESC, d.deposit_id DESC
        LIMIT ${INBOX_CLAIMABLE_LIMIT}`,
      [user.id],
    );
    const rows = result.rows as Array<Record<string, unknown>>;
    const deposits = (await serializeInboxRows(rows)).filter(
      (deposit) => !deposit.consumed && deposit.claimable,
    );
    warmInboxProofs(deposits, identities, address, user.id, idToken);
    res.json({ synced: true, deposits });
  },
);

function amountToStroops(value: string): string {
  const clean = value.trim();
  if (!/^\d+(\.\d+)?$/.test(clean)) throw new Error("invalid amount");
  const [whole, frac = ""] = clean.split(".");
  return (
    BigInt(whole || "0") * 10_000_000n +
    BigInt((frac + "0000000").slice(0, 7))
  ).toString();
}

async function fetchHorizonTransfers(
  address: string,
): Promise<Array<Record<string, unknown>>> {
  try {
    const response = await fetchHorizonJson<{
      _embedded?: { records?: Array<Record<string, unknown>> };
    }>(
      `/accounts/${encodeURIComponent(address)}/payments?order=desc&limit=100&include_failed=false`,
      { attempts: 1 },
    );
    if (!response.ok) return [];
    const payload = response.data;
    const records = payload._embedded?.records ?? [];
    const transfers: Array<Record<string, unknown>> = [];
    for (const record of records) {
      const type = typeof record.type === "string" ? record.type : "";
      if (
        type !== "payment" &&
        type !== "create_account" &&
        !type.startsWith("path_payment")
      ) {
        continue;
      }
      const from =
        typeof record.from === "string"
          ? record.from
          : type === "create_account" && typeof record.funder === "string"
            ? record.funder
            : "";
      const to =
        typeof record.to === "string"
          ? record.to
          : type === "create_account" && typeof record.account === "string"
            ? record.account
            : "";
      if (from !== address && to !== address) continue;
      const direction = from === address ? "sent" : "received";
      let stroops = "0";
      try {
        stroops = amountToStroops(
          typeof record.amount === "string" ? record.amount : "0",
        );
      } catch {
        continue;
      }
      if (stroops === "0") continue;
      const assetType =
        typeof record.asset_type === "string" ? record.asset_type : "native";
      const code =
        assetType === "native"
          ? "XLM"
          : typeof record.asset_code === "string"
            ? record.asset_code
            : "";
      const issuer =
        assetType === "native"
          ? null
          : typeof record.asset_issuer === "string"
            ? record.asset_issuer
            : null;
      let tokenAddress = "";
      try {
        tokenAddress =
          assetType === "native"
            ? Asset.native().contractId(config.networkPassphrase)
            : new Asset(code, issuer ?? "").contractId(config.networkPassphrase);
      } catch {
        tokenAddress = assetType === "native" ? "native" : `${code}:${issuer ?? ""}`;
      }
      const createdAt =
        typeof record.created_at === "string" ? record.created_at : "";
      const createdMs = Date.parse(createdAt);
      const fundedAt = Number.isFinite(createdMs)
        ? Math.floor(createdMs / 1000)
        : 0;
      const txHash =
        typeof record.transaction_hash === "string"
          ? record.transaction_hash
          : "";
      transfers.push({
        deposit_id: `transfer-${String(record.id ?? `${txHash}-${createdAt}`)}`,
        identity_hash: "",
        identity_type: "wallet",
        vault_address: "",
        verifier_address: "",
        funder_address: from,
        refunder_address: null,
        token_address: tokenAddress,
        token_symbol: code,
        token_decimals: 7,
        amount: stroops,
        fee_bps: 0,
        fee_amount: "0",
        net_amount: stroops,
        funded_at: String(fundedAt),
        refund_window: "0",
        consumed: true,
        status: "settled",
        claimable: false,
        direction,
        reference: txHash,
        kind: "transfer",
        counterparty_address: direction === "sent" ? to : from,
        tx_hash: txHash || null,
      });
    }
    return transfers;
  } catch {
    return [];
  }
}

app.get("/api/activity", authenticate, async (req: AuthenticatedRequest, res) => {
  if (!chainEnabled) {
    res.json({ synced: false, activity: [] });
    return;
  }
  const user = req.privyUser!;
  const { address } = userContext(user);
  const transfersPromise = address ? fetchHorizonTransfers(address) : Promise.resolve([]);
  const result = await pool.query(
    `SELECT d.deposit_id::text,
            BTRIM(d.identity_hash) AS identity_hash,
            CASE
              WHEN $2::text IS NOT NULL
               AND (d.funder_address = $2 OR d.refunder_address = $2) THEN 'sent'
              ELSE 'received'
            END AS direction,
            (SELECT i.identity_type
               FROM linked_identity_hashes i
              WHERE i.privy_user_id = $1
                AND BTRIM(i.identity_hash) = BTRIM(d.identity_hash)
              LIMIT 1) AS identity_type,
            d.vault_address,
            d.verifier_address,
            d.funder_address,
            d.refunder_address,
            d.token_address,
            d.amount::text,
            d.funded_at::text,
            d.refund_window::text,
            d.fee_bps,
            d.consumed,
            d.status,
            BTRIM(d.reference) AS reference,
            d.fund_tx_hash,
            d.claim_tx_hash,
            d.refund_tx_hash,
            EXTRACT(EPOCH FROM d.claimed_at)::bigint::text AS claimed_at,
            EXTRACT(EPOCH FROM d.refunded_at)::bigint::text AS refunded_at,
            EXTRACT(EPOCH FROM d.updated_at)::bigint::text AS updated_at
       FROM indexed_deposits d
      WHERE ($2::text IS NOT NULL
             AND (d.funder_address = $2 OR d.refunder_address = $2))
         OR EXISTS (
           SELECT 1 FROM linked_identity_hashes i
            WHERE i.privy_user_id = $1
              AND BTRIM(i.identity_hash) = BTRIM(d.identity_hash)
         )
      ORDER BY d.funded_at DESC
      LIMIT 500`,
    [user.id, address],
  );
  const rows = result.rows as Array<Record<string, unknown>>;

  const tokens = Array.from(
    new Set(rows.map((row) => String(row.token_address ?? ""))),
  );
  const metadata = new Map<
    string,
    { symbol: string | null; decimals: number | null }
  >();
  await Promise.all(
    tokens.map(async (token) => {
      if (!token) return;
      metadata.set(token, await getTokenMetadataCached(token));
    }),
  );

  const transfers = await transfersPromise;
  const depositActivity: Array<Record<string, unknown>> = [];
  const now = nowSeconds();
  for (const row of rows) {
    const direction = row.direction === "sent" ? "sent" : "received";
    const token = metadata.get(String(row.token_address ?? ""));
    const serialized = serializeDeposit({
      ...row,
      token_symbol: token?.symbol ?? null,
      token_decimals: token?.decimals ?? null,
      claimable: direction === "received" && !row.consumed,
    });
    const reference = String(row.reference ?? "").trim();
    const fundTxHash =
      typeof row.fund_tx_hash === "string" ? row.fund_tx_hash.trim() : "";
    const claimTxHash =
      typeof row.claim_tx_hash === "string" ? row.claim_tx_hash.trim() : "";
    const refundTxHash =
      typeof row.refund_tx_hash === "string" ? row.refund_tx_hash.trim() : "";
    const refundRecipient =
      serialized.refunder_address || serialized.funder_address || null;
    const fundedAt = Number(serialized.funded_at);
    const refundWindow = Number(serialized.refund_window);
    const refundDeadline =
      Number.isFinite(fundedAt) &&
      fundedAt > 0 &&
      Number.isFinite(refundWindow) &&
      refundWindow > 0
        ? fundedAt + refundWindow
        : null;
    const refundable =
      direction === "sent" &&
      Boolean(address) &&
      refundRecipient === address &&
      !serialized.consumed &&
      serialized.status === "funded" &&
      refundDeadline !== null &&
      now > refundDeadline;
    depositActivity.push({
      ...serialized,
      direction,
      reference,
      kind: "deposit",
      counterparty_address: null,
      refundable,
      refund_deadline: refundDeadline === null ? null : String(refundDeadline),
      tx_hash: fundTxHash || claimTxHash || refundTxHash || null,
    });
    if (
      direction === "received" &&
      serialized.status === "claimed" &&
      claimTxHash
    ) {
      const claimedAt = Number(row.claimed_at);
      depositActivity.push({
        ...serialized,
        deposit_id: `claim-${serialized.deposit_id}`,
        funded_at: String(
          Number.isFinite(claimedAt) && claimedAt > 0
            ? claimedAt
            : Number(serialized.funded_at),
        ),
        consumed: true,
        status: "claimed",
        claimable: false,
        direction: "received",
        reference: claimTxHash,
        kind: "claim",
        counterparty_address: null,
        refundable: false,
        refund_deadline: null,
        tx_hash: claimTxHash,
        origin_tx_hash: fundTxHash || null,
      });
    }
    if (
      direction === "sent" &&
      serialized.status === "refunded" &&
      Boolean(address) &&
      refundRecipient === address &&
      refundTxHash
    ) {
      const refundedAt = Number(row.refunded_at);
      const updatedAt = Number(row.updated_at);
      depositActivity.push({
        ...serialized,
        deposit_id: `refund-${serialized.deposit_id}`,
        funded_at: String(
          Number.isFinite(refundedAt) && refundedAt > 0
            ? refundedAt
            : Number.isFinite(updatedAt) && updatedAt > 0
              ? updatedAt
              : Number(serialized.funded_at),
        ),
        consumed: true,
        status: "refunded",
        claimable: false,
        direction: "received",
        reference,
        kind: "refund",
        counterparty_address: null,
        refundable: false,
        refund_deadline: null,
        tx_hash: refundTxHash,
        origin_tx_hash: fundTxHash || null,
      });
    }
  }
  const activity = [...depositActivity, ...transfers]
    .sort((a, b) => Number(b.funded_at) - Number(a.funded_at))
    .slice(0, 500);

  res.json({ synced: true, activity });
});

function serializeChainDeposit(
  deposit: DepositRecord,
  token: { symbol: string | null; decimals: number | null },
) {
  const fee = feeFor(deposit.amount, deposit.feeBps);
  return {
    deposit_id: deposit.id.toString(),
    identity_hash: deposit.identityHash,
    vault_address: deposit.vault,
    verifier_address: deposit.verifier,
    funder_address: deposit.funder,
    refunder_address: deposit.refunder,
    token_address: deposit.token,
    token_symbol: token.symbol,
    token_decimals: token.decimals,
    amount: deposit.amount.toString(),
    fee_bps: deposit.feeBps,
    fee_amount: fee.toString(),
    net_amount: (deposit.amount - fee).toString(),
    funded_at: deposit.fundedAt.toString(),
    refund_window: deposit.refundWindow.toString(),
    reference: deposit.reference,
    consumed: deposit.consumed,
    status: deposit.consumed ? "settled" : "funded",
  };
}

app.post(
  "/api/claims/prepare",
  claimPrepareRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    const rawId = req.body?.depositId;
    const idText = typeof rawId === "number" ? String(rawId) : String(rawId ?? "");
    if (!/^\d+$/.test(idText)) {
      res.status(400).json({ error: "A valid payment ID is required." });
      return;
    }
    let depositId: bigint;
    try {
      depositId = BigInt(idText);
      if (depositId > (1n << 64n) - 1n) throw new Error("overflow");
    } catch {
      res.status(400).json({ error: "A valid payment ID is required." });
      return;
    }
    if (!chainEnabled) {
      res.status(503).json({ error: "Claiming is not configured yet." });
      return;
    }
    const user = req.privyUser!;
    const idToken = req.header("privy-id-token")!;
    const { identities, address } = userContext(user);
    if (!address) {
      res.status(400).json({ error: "Create a wallet first." });
      return;
    }

    let deposit: DepositRecord;
    try {
      deposit = await readDeposit(depositId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({ error: "Payment was not found." });
        return;
      }
      throw error;
    }
    if (deposit.consumed) {
      res
        .status(409)
        .json({ error: "This payment has already been settled or refunded." });
      return;
    }
    const identity = identities.find(
      (candidate) => candidate.hash === deposit.identityHash,
    );
    if (!identity) {
      res.status(403).json({
        error: "This payment is not addressed to a linked identity in your account.",
      });
      return;
    }

    const walletHash = walletHashHex(address);
    const now = nowSeconds();
    const [cache, revision, verifierAllowed] = await Promise.all([
      readOwnerCache(deposit.verifier, deposit.identityHash),
      readKeySetRevision(deposit.verifier),
      readVerifierAllowed(deposit.verifier),
    ]);
    if (!verifierAllowed) {
      res.status(409).json({
        error: "Claiming is temporarily unavailable for this payment.",
      });
      return;
    }
    const cacheCurrent = Boolean(
      cache &&
        cache.verifier === deposit.verifier &&
        cache.identityHash === deposit.identityHash &&
        cache.walletHash === walletHash &&
        cache.keySetRevision === revision &&
        isFreshAt(Number(cache.iat), now),
    );
    const token = await getTokenMetadataCached(deposit.token);
    const serialized = serializeChainDeposit(deposit, token);
    if (cacheCurrent) {
      res.json({
        deposit: serialized,
        owner: address,
        proofPayload: null,
        proofSource: "owner_cache",
      });
      return;
    }

    try {
      const proof = await getOrGenerateProof({
        userId: user.id,
        identity,
        wallet: address,
        jwt: idToken,
        verifier: deposit.verifier,
      });
      res.json({
        deposit: serialized,
        owner: address,
        proofPayload: proof.proofPayload,
        proofSource: "proof_cache",
        expiresAt: proof.expiresAt,
      });
    } catch (error) {
      if (error instanceof ProofRateLimitError) {
        res.status(429).json({ error: error.message });
        return;
      }
      console.warn(
        "claim preparation failed:",
        error instanceof Error ? error.message : "unknown error",
      );
      res.status(502).json({
        error:
          error instanceof Error && error.message
            ? error.message
            : "Could not prepare this claim. Please try again.",
      });
    }
  },
);

app.post(
  "/api/refunds/prepare",
  refundPrepareRateLimiter,
  authenticate,
  async (req: AuthenticatedRequest, res) => {
    const rawId = req.body?.depositId;
    const idText =
      typeof rawId === "number" ? String(rawId) : String(rawId ?? "");
    if (!/^\d+$/.test(idText)) {
      res.status(400).json({ error: "A valid payment ID is required." });
      return;
    }
    let depositId: bigint;
    try {
      depositId = BigInt(idText);
      if (depositId > (1n << 64n) - 1n) throw new Error("overflow");
    } catch {
      res.status(400).json({ error: "A valid payment ID is required." });
      return;
    }
    if (!chainEnabled) {
      res.status(503).json({ error: "Refunds are not configured yet." });
      return;
    }
    const user = req.privyUser!;
    const { address } = userContext(user);
    if (!address) {
      res.status(400).json({ error: "Create a wallet first." });
      return;
    }

    let deposit: DepositRecord;
    try {
      deposit = await readDeposit(depositId);
    } catch (error) {
      if (error instanceof NotFoundError) {
        res.status(404).json({ error: "Payment was not found." });
        return;
      }
      throw error;
    }
    const recipient = deposit.refunder ?? deposit.funder;
    if (recipient !== address) {
      res.status(403).json({
        error: "Only the sender or designated refunder can refund this payment.",
      });
      return;
    }
    if (deposit.consumed) {
      res
        .status(409)
        .json({ error: "This payment has already been claimed or refunded." });
      return;
    }
    const deadline = deposit.fundedAt + deposit.refundWindow;
    if (BigInt(nowSeconds()) <= deadline) {
      res.status(409).json({
        error: "The refund window has not ended yet.",
        refundDeadline: deadline.toString(),
      });
      return;
    }
    const token = await getTokenMetadataCached(deposit.token);
    res.json({
      deposit: serializeChainDeposit(deposit, token),
      recipient,
    });
  },
);

app.use("/api", (_req: Request, res: Response) => {
  res.status(404).json({ error: "Not found" });
});

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const errorType =
    typeof error === "object" && error !== null && "type" in error
      ? (error as { type?: unknown }).type
      : null;
  const errorStatus =
    typeof error === "object" && error !== null && "status" in error
      ? Number((error as { status?: unknown }).status)
      : 0;
  if (errorType === "entity.too.large" || errorStatus === 413) {
    res.status(413).json({ error: "Request body is too large." });
    return;
  }
  if (
    errorType === "entity.parse.failed" ||
    (error instanceof SyntaxError && errorStatus === 400)
  ) {
    res.status(400).json({ error: "Request body must be valid JSON." });
    return;
  }
  console.error(
    "wallet api error",
    error instanceof Error ? error.message : "unknown",
  );
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

await initializeDatabase();
startIndexer();
startUsdQuotePrewarm();
setInterval(() => {
  void pruneExpiredProofs().catch(() => undefined);
}, 5 * 60_000).unref();
app.listen(config.port, "0.0.0.0", () =>
  console.log(`Fliud wallet API listening on ${config.port}`),
);
