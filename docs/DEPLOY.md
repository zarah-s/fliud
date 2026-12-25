# Deploying HandlePay on Stellar

This guide covers building, deploying, wiring, and smoke-testing the Stellar-only HandlePay MVP.
All addresses below are Stellar strkeys (`G...` accounts, `C...` contract IDs). The default target
is testnet; mainnet requires a production Groth16 ceremony key (see the last section).

## Pinned artifacts

`circuit/version.json` and `http-prover/circuit/version.json` are identical and pin one circuit
version across the prover, backend, frontend, and `handlepay-verifier`:

| Field                                | Value                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `circuitVersion`                     | `4` (Stellar-only; reserved `wallet` input forced to zero)                                                                                 |
| `vkSha256`                           | `0x6c6f145bd929a5e3a8ca1e3c875f3c0e13e7be11f71fc8ad7bbaad9ddb5e9a78` (legacy Barretenberg vk; integrity pin only, unused on Stellar)                                                        |
| `sunspotVkSha256`                    | `0x648ac5a788d8bbaff726e7a46385abcea498bb201e2ffcdc34d019a13f3f337f` (raw gnark vk embedded in `handlepay-verifier`; attestation `vkHash`) |
| `sunspotCcsSha256`                   | `0xe66cf1d74390db3bfbc0fbea16ff4776cec775af031937aae9d7afb0a7e1c47d`                                                                       |
| `circuitHash` / `sunspotCircuitHash` | `14237875726188105556` / `9403612958254989444`                                                                                                 |
| Toolchain                            | Noir `1.0.0-beta.9` (main ACIR), `1.0.0-beta.22` (Sunspot ACIR), Sunspot gnark `v0.16.4`, `bb 5.0.0` (legacy)                              |
| Hash domain                          | `handlepay.identity.v1`                                                                                                                    |

Changing the circuit or compiler produces a new VK and requires a new `circuitVersion`, new
`verifying_key.rs`, and a fresh proving key; see `docs/PROOF_PATH.md`.

## 1. Build and test

```sh
cd stellar && cargo test && stellar contract build
cd ../http-prover && yarn test
cd ../circuit && sh test/e2e.sh && sh test/adversarial.sh && sh test/email_sources.sh && node test/structure-audit.mjs
cd ../backend && npm run typecheck && npm run build
cd ../frontend && npm run typecheck && npm run build
```

`stellar contract build` (not plain `cargo build`) is required for deployable WASM; see
`stellar/AGENTS.md`. Artifacts land in `stellar/target/wasm32v1-none/release/*.wasm`.

## 2. Deploy contracts

Prerequisites: Stellar CLI, a funded source identity (for example a named account `alice`), and
the wasm build above.

```sh
stellar/scripts/deploy-testnet.sh --source alice --network testnet \
  --identity-types 0,1,2,3,4,5,6,7,8,9,10,11,12 --fee-bps 50 \
  --bulk-fee-bps 10 --fee-recipient <G... fee recipient> \
  --signer-key <128-hex-chars> --signer-key <128-hex-chars>
```

The script deploys one shared `handlepay_verifier`, `handlepay_router`, `handlepay_policy`,
and `handlepay_batch`, then deploys one `handlepay_vault` per requested identity type and initializes
everything in an order that breaks the router/policy/vault address cycle:

1. `policy.initialize(authority, router, fee_bps)`
2. `vault.initialize(authority, router, factory, identity_type)` for every requested vault
3. `router.initialize(authority, vault_implementation, policy, default_verifier)` using the first
   vault as the initial vault implementation
4. `router.set_vault(vault, true)` for every additional vault
5. `batch.initialize(authority, router, fee_recipient, bulk_fee_bps)`
6. `router.set_signer_key(verifier, signer_key, true)` for every `--signer-key` provided

**One vault per identity type.** Each vault instance is initialized with a single `identity_type`
(0 = email, 1 = phone, ..., 12 = wallet; see `frontend/src/lib/types.ts`). Pass every type you want
to accept in one invocation, using either `--identity-types 0,1,...` or repeated
`--identity-type <n>`. Do not run the script once per type: every run deploys a brand-new shared
router/verifier/policy. Record the resulting vault IDs; the router, policy, and verifier are
shared. Claims cannot succeed until the active Privy P-256 signer key is registered through
`set_signer_key`.

The `--signer-key` value is the uncompressed Privy ES256 P-256 public key `x || y` as 64 bytes
(128 hex characters, optionally `0x`-prefixed). Repeat `--signer-key` for every key in the Privy
app JWKS so key rotation works. The router validates that the point lies on the P-256 curve and
increments `key_set_revision` on allow/deny, invalidating proof-backed owner-cache entries so a
revoked key cannot keep claiming. Proofs and owner-cache entries older than
`MAX_PROOF_AGE_SECS` (7 days) are rejected by the vault and router (`StaleProof` / `ProofExpired`).

Record the router deployment ledger for `INDEXER_START_LEDGER`, the vault IDs for the frontend,
and the batch contract ID for `VITE_BATCH_ID` / `BATCH_ID`.
The current testnet wiring is recorded in `deployments/testnet.json`; the generated local `.env`
files are ignored by git.

## 3. Configure and start the HTTP prover

Copy `http-prover/.env.example` to `http-prover/.env` and set:

- `AUTH_TOKEN` — strong server-side secret sent as `Authorization: Bearer <AUTH_TOKEN>`.
- `PRIVY_JWKS_URL` — the real Privy app JWKS URL(s), comma-separated for key rotation. Leave
  `PRIVY_PUBLIC_KEY_PEM_FILE` unset outside local fixture testing.
- `SUNSPOT_PK_PATH` / `SUNSPOT_VK_PATH` — paths to the pinned v4 sandbox proving/verifying keys,
  or `SUNSPOT_PK_URL` / `SUNSPOT_PK_SHA256` / `SUNSPOT_VK_URL` / `SUNSPOT_VK_SHA256` for remote keys.
  The proving key is several gigabytes and is intentionally not committed; provision it on a
  volume and verify its sha256 on startup.
- `SUNSPOT_CCS_PATH` — optional; defaults to a cached file next to the proving key named from the
  Sunspot ACIR hash and `sunspotGnark`, compiled on first start.
- `SUNSPOTD_BIN` — path to the resident `sunspotd` binary (see `circuit/scripts/sunspot-install.sh`).
- `ALLOW_HTTP_CALLBACKS=false` in production (webhook delivery uses HTTPS only).

The committed `http-prover/circuit/` artifacts must match `circuit/version.json`; run
`cd http-prover && sh scripts/sync-circuit.sh --all` after rebuilding the circuit. Start with
`cd http-prover && yarn install && yarn build && yarn start` (use `yarn dev` for source watching,
or your process manager / Docker image). Startup checks the
committed circuit artifacts, their hashes against `version.json`, and the Sunspot key; a mismatch
fails fast rather than serving invalid proofs. Confirm readiness with
`curl -fsS http://127.0.0.1:8787/healthz`, which also reports `inFlight` and `queued` proof counts.
Requests must send
`{ identityType, identityValue, jwt, wallet, network: "stellar" }`.

## 4. Configure and start the wallet BFF

Copy `backend/.env.example` to `backend/.env` and set:

- `PRIVY_APP_ID`, `PRIVY_APP_SECRET` — used to verify Privy session ID tokens server-side.
- `DATABASE_URL`, `POSTGRES_PASSWORD` — PostgreSQL connection for the proof cache, indexer state,
  and token metadata cache. The schema is created automatically on startup.
- `STELLAR_NETWORK`, `SOROBAN_RPC_URL`, `HORIZON_URL` (optional `NETWORK_PASSPHRASE`).
- `ROUTER_ID` — deployed router contract ID.
- `BATCH_ID` — deployed `handlepay-batch` contract ID used to verify/quote Claim all fees.
- `RPC_SOURCE_ACCOUNT` — funded `G...` account used only as the source for read-only Soroban
  simulations (router deposits, owner cache, verifier allowlist, token metadata).
- `PROVER_URL`, `PROVER_AUTH_TOKEN` — server-to-server HTTP prover endpoint and bearer secret.
  Keep the token on the backend only; never expose it to the browser.
- `PROOF_TTL_SECONDS=604800` and `PROOF_FUTURE_SLACK_SECONDS=300` — must match the contract
  freshness policy (`MAX_PROOF_AGE_SECS` / `FUTURE_SLACK_SECS`).
- `INDEXER_POLL_MS=5000`, `INDEXER_START_LEDGER=<router deployment ledger>` — router event
  indexer start point.
- `CORS_ORIGINS` — comma-separated browser origins allowed to call the API cross-origin. When the
  frontend and `/api` share an origin, this can stay empty; production defaults to no cross-origin
  access while local development defaults to the two Vite dev origins.
- `TRUST_PROXY` — Express trust-proxy setting used by rate limiting behind Cloudflare Tunnel or a
  reverse proxy. Set the hop count (usually `1`) so clients are limited by real IP, not the proxy IP.
- `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX` — general per-IP API limit (default 60 seconds, 240
  requests); `RECIPIENT_PREVIEW_RATE_LIMIT_MAX` and `CLAIM_PREPARE_RATE_LIMIT_MAX` separately cap
  GitHub recipient lookups and claim preparation (default 30 per window each).
- `CLOUDFLARE_TUNNEL_TOKEN` — optional, for the `tunnel` compose profile.

The API applies Helmet security headers, an explicit CORS allowlist, `no-store` caching headers,
JSON-only error bodies for malformed/oversized requests, and per-IP rate limits. Request bodies are
capped at 32 KB.

Start the API on the host with `cd backend && npm install && npm run dev` (or production-style:
`npm run build && npm start`; the `start` script loads `backend/.env` with Node's `--env-file`
flag), or with Docker Compose:

```sh
cd backend && docker compose up -d --build
```

The Compose `db` service maps to `127.0.0.1:${POSTGRES_PORT:-5432}:5432` on the host. If port 5432
is already taken, set `POSTGRES_PORT=5433` and update `DATABASE_URL` to match when running the API
on the host. `POSTGRES_IMAGE` can override the database image if needed.

The API listens on port `8788` (`/api/healthz` reports database, indexer, and prover status). For
local host-based development, start PostgreSQL, the HTTP prover, then the API, and finally the
frontend dev server; the root README's **Run locally** section has the complete startup order and
health checks. If you start the API with Compose, do not also run the host API. It
authenticates every user request with the Privy ID token, stores no raw ID tokens or JWTs,
generates/reuses proofs through the server-side prover, warms proofs lazily only for identities
with claimable deposits, and invalidates cached proofs on wallet/identity changes, signer-key
revision changes, circuit version changes, and expiry.

## 5. Configure the frontend

Copy `frontend/.env.example` to `frontend/.env`:

```dotenv
VITE_PRIVY_APP_ID=<Privy app ID>
VITE_STELLAR_NETWORK=testnet
VITE_RPC_URL=https://soroban-testnet.stellar.org
VITE_HORIZON_URL=https://horizon-testnet.stellar.org   # optional; default depends on VITE_STELLAR_NETWORK
VITE_VAULT_ID=<fallback vault C...>
VITE_VAULT_EMAIL_ID=<email vault C...>   # one VITE_VAULT_<TYPE>_ID per deployed type
VITE_ROUTER_ID=<router C...>
VITE_VERIFIER_ID=<verifier C...>
VITE_BATCH_ID=<batch C...>
VITE_XLM_SAC_ID=<native XLM Stellar Asset Contract ID>
```

The frontend calls only the relative `/api` wallet BFF endpoints; there is no browser prover URL
or prover token. Serve the built frontend from the same origin as the API (or reverse-proxy `/api`
to the backend); Vite's dev server already proxies `/api` to `http://127.0.0.1:8788`. For local
development, start it after the backend:

```sh
cd frontend && npm install && npm run dev
```

Open `http://localhost:5173`.

The BFF also serves `GET /api/fees`, reading the sender-paid percentage transfer fee from the
on-chain policy. When `BATCH_ID` is set, it reads the enforced Claim all fee rate and recipient from
the batch contract; `FEE_RECIPIENT` and `BULK_CLAIM_FEE_BPS` (default `10`, i.e. 0.10% per claimed
payout) remain fallbacks when no batch contract is configured. Individual claims remain free;
Claim all shows the calculated fee in an approval dialog and invokes `handlepay-batch.claim_all`
once, which claims every deposit and transfers the fee atomically. The batch contract computes the
fee from chain state, so clients cannot bypass it. For issued assets, ensure the fee recipient
account can hold that asset (trustline) if Claim all will be used with it.

The frontend normalizes identity values client-side to match `circuit/src/identity.nr` and
`handlepay-types::normalize_identity_value` (ASCII-lowercase for all types except `phone` and
`wallet`), enforces valid Stellar strkeys for wallet identities, and bounds refund windows to
60..2,592,000 seconds. Discord linked-account values from Privy use the legacy `username#0`
suffix for modern usernames. The BFF stores only the linked Discord handle metadata (canonical
`username#N`, base username, discriminator, and identity hash) in `discord_identity_directory`,
syncing it on `GET /api/me` and clearing it when the account is unlinked. `GET
/api/recipients/preview` resolves an unsuffixed Discord username to an exact linked handle from
that directory, returns an ambiguous result when multiple discriminators match, and falls back to
`username#0` only when no linked handle exists. The send path re-resolves before building the fund
transaction so the hashed value always matches the exact Privy linked-account value used by the
proof; the UI displays `#0` handles without the suffix while preserving nonzero discriminators.

## 6. Testnet smoke flow

1. In the Privy dashboard, enable the login methods you want (email OTP plus any social providers;
   social providers require their OAuth client credentials) and allow the frontend origin. The
   frontend requests `email`, `google`, `twitter`, `discord`, `github`, and `farcaster` from Privy.
   The shared OAuth callback is `https://auth.privy.io/api/v1/oauth/callback`.
2. Sign in with Privy in the frontend. After the authenticated profile loads, the frontend
   automatically creates the Privy embedded Stellar wallet, registers its `G...` address with the
   BFF, and displays it in Home/Profile. On testnet, use **Add testnet XLM** (Friendbot) or fund the
   account externally.
3. **Balances and pricing:** Home loads `/api/balances`, which returns all Stellar account balances
   (XLM and issued assets) plus cached CoinGecko USD quotes and a portfolio `totalUsd`. Unpriced
   assets still appear with their token amount and show no USD value. `COINGECKO_API_URL` can
   override the CoinGecko-compatible price endpoint.
4. **Pay:** in Send, enter a recipient in the unified recipient field. A raw Stellar `G...` address auto-selects Wallet and submits a free classic Horizon payment directly to that account; other identity values are validated by type and fund a deposit in the matching vault (`fund(...)`). For identity sends, the protocol fee is added on top so the recipient receives the exact entered amount. The claim window is under the collapsed **Advanced** toggle. For GitHub recipients, `GET /api/recipients/preview` returns the public GitHub profile (name, avatar, bio, profile link) when available; Discord usernames are resolved against the linked-handle directory (blocking ambiguous discriminators); other identity types return an explicit unsupported note because they have no unauthenticated public lookup. The router emits `deposit_created`; note the deposit ID or wait for the indexer. Direct wallet transfers are merged into Portfolio/activity from Horizon. The BFF's `HORIZON_URL` must point at the matching network's Horizon for direct transfers to appear.
5. **Inbox:** open the Inbox. The indexer reconciles router events; `/api/inbox` lazily warms proofs only for identities linked to the signed-in user that have claimable deposits. Payments show the matching linked credential when available. Claimed deposits persist the claim transaction hash and ledger close time from `deposit_settled`, and `/api/activity` emits a separate `kind: "claim"` received row so claims appear in Recent activity and Portfolio after indexer catch-up (the UI also inserts an optimistic claim row).
6. **Claim:** prepare the claim through the BFF (`POST /api/claims/prepare`). The BFF returns the
   owner wallet and either `proofSource: "owner_cache"` (fresh, revision-matching cache) or a
   `proofPayload` (752 bytes: 388-byte Groth16 proof + 364-byte public witness). The frontend
   builds the vault `claim` transaction, signs the transaction hash with the Privy embedded wallet,
   and submits it. On testnet, an unfunded embedded wallet is activated via Friendbot automatically
   during wallet provisioning and before sending/claiming if it is still missing; on mainnet the
   wallet needs a small XLM account reserve to activate, and the UI explains that before failing.
   A completed single claim or Claim all shows a success dialog and adds a claim entry to activity.
   The verifier returns `(signer_key, iat, identity_hash, wallet_hash)`; the router checks the signer-key allowlist,
   freshness, and owner binding, then settles the net amount to the bound wallet.
7. **Second claim / Claim all:** fund another deposit to the same identity and claim again; a
   fresh proof-backed owner cache lets the vault settle with `proof = None`. `Claim all` invokes
   the batch contract in a single transaction to claim all selected deposits and collect its
   on-chain-calculated convenience fee.
8. **Refresh / refund:** `refresh_proof(...)` revalidates the cache after key rotation or a
   wallet change; after the deposit's chosen claim/refund window (default 7 days, customizable
   from 1 minute to 30 days at funding) has elapsed, `refund(id)` can return funds to the
   refunder (or funder), authorized by that refund recipient. Expiry is not an automatic sweep:
   funds are not reversed on their own, and the recipient can still claim until the deposit is
   claimed or refunded. Replaying a consumed deposit fails.
9. Inspect on-chain state with the router getters (`deposit(id)`, `owner_cache(verifier,
   identity_hash)`, `verifier_allowed`, `signer_allowed`, `key_set_revision`) or the BFF's
   `/api/healthz` and `/api/inbox`.

## Mainnet blockers

- The embedded v4 Groth16 key is a development single-party setup. Before mainnet, run a
  multi-party phase-2 ceremony, generate a production key, bump `circuitVersion`, and redeploy
  `handlepay-verifier`.
- Governance hardening is still optional/open: two-step authority transfer and timelocked
  verifier/policy/signer-key changes.
- Confirm that the active Privy Stellar linked-wallet `wallet.address` matches Soroban
  `Address::to_string()` for the intended accounts before registering the signer key.
- Live integration (real Privy JWKS/session tokens, PostgreSQL, and the resident Sunspot prover)
  is wired locally but has not yet been exercised end-to-end on testnet; complete the browser Privy
  login to verify a live identity token and the full fund -> prove -> claim -> refund flow.
