# Deploying Fliud

This guide covers building, deploying, wiring, and smoke-testing the Fliud wallet stack on
Stellar/Soroban. All addresses below are Stellar strkeys (`G...` accounts, `C...` contract IDs). The
default target is testnet; mainnet requires a production Groth16 ceremony key (see the last
section).

## Pinned artifacts

`circuit/version.json` and `zk-prover/circuit/version.json` are identical and pin one circuit
version across the prover, backend, frontend, and `fliud-verifier`:

| Field                                | Value                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `circuitVersion`                     | `5` (reserved `wallet` input forced to zero; `fliud.identity.v1` domain)                                                                                 |
| `vkSha256`                           | `0x6c6f145bd929a5e3a8ca1e3c875f3c0e13e7be11f71fc8ad7bbaad9ddb5e9a78` (legacy Barretenberg vk; integrity pin only, unused by the Soroban verifier)                                                        |
| `sunspotVkSha256`                    | `0x5cd6e6d2e8cea6e29dad55994aa1e91c634f91db8e96dcac0f0a83e136a890b6` (raw gnark vk embedded in `fliud-verifier`; attestation `vkHash`) |
| `sunspotCcsSha256`                   | `0xd25ea5139af7c4f5c75f28c584523184f0f6d4b5463c395231e6814d4c9e050c`                                                                       |
| `circuitHash` / `sunspotCircuitHash` | `14174780097776536311` / `14451716106811568947`                                                                                                 |
| Toolchain                            | Noir `1.0.0-beta.9` (main ACIR), `1.0.0-beta.22` (Sunspot ACIR), Sunspot gnark `v0.16.4`, `bb 5.0.0` (legacy)                              |
| Hash domain                          | `fliud.identity.v1`                                                                                                                    |

Changing the circuit or compiler produces a new VK and requires a new `circuitVersion`, new
`verifying_key.rs`, and a fresh proving key; see `docs/PROOF_PATH.md`.

## 1. Build and test

```sh
cd stellar && cargo test && stellar contract build
cd ../zk-prover && yarn test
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

The script deploys one shared `fliud_verifier`, `fliud_router`, `fliud_policy`,
and `fliud_batch`, then deploys one `fliud_vault` per requested identity type and initializes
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

## 3. Configure and start the ZK prover

Copy `zk-prover/.env.example` to `zk-prover/.env` and set:

- `AUTH_TOKEN` — strong server-side secret sent as `Authorization: Bearer <AUTH_TOKEN>`.
- `PRIVY_JWKS_URL` — the real Privy app JWKS URL(s), comma-separated for key rotation. Leave
  `PRIVY_PUBLIC_KEY_PEM_FILE` unset outside local fixture testing.
- `SUNSPOT_PK_PATH` / `SUNSPOT_VK_PATH` — paths to the pinned v5 sandbox proving/verifying keys,
  or `SUNSPOT_PK_URL` / `SUNSPOT_PK_SHA256` / `SUNSPOT_VK_URL` / `SUNSPOT_VK_SHA256` for remote keys.
  The proving key is several gigabytes and is intentionally not committed; provision it on a
  volume and verify its sha256 on startup.
- `SUNSPOT_CCS_PATH` — optional; defaults to a cached file next to the proving key named from the
  Sunspot ACIR hash and `sunspotGnark`, compiled on first start.
- `SUNSPOTD_BIN` — path to the resident `sunspotd` binary (see `circuit/scripts/sunspot-install.sh`).
- `ALLOW_HTTP_CALLBACKS=false` in production (webhook delivery uses HTTPS only).

The committed `zk-prover/circuit/` artifacts must match `circuit/version.json`; run
`cd zk-prover && sh scripts/sync-circuit.sh --all` after rebuilding the circuit. Start with
`cd zk-prover && yarn install && yarn build && yarn start` (use `yarn dev` for source watching,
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
- `BATCH_ID` — deployed `fliud-batch` contract ID used to verify/quote Claim all fees.
- `RPC_SOURCE_ACCOUNT` — funded `G...` account used only as the source for read-only Soroban
  simulations (router deposits, owner cache, verifier allowlist, token metadata).
- `PROVER_URL`, `PROVER_AUTH_TOKEN` — server-to-server ZK prover endpoint and bearer secret.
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
  requests); `RECIPIENT_PREVIEW_RATE_LIMIT_MAX` separately caps recipient preview lookups (GitHub
  and Discord) and `CLAIM_PREPARE_RATE_LIMIT_MAX` caps claim and refund preparation (default 30 per
  window each).
- `COINGECKO_API_URL` — optional override for the CoinGecko-compatible price API used by
  `/api/balances`.
- `GITHUB_TOKEN` — optional bearer token for GitHub recipient preview lookups, raising GitHub's
  unauthenticated API rate limit.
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
local host-based development, start PostgreSQL, the ZK prover, then the API, and finally the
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
VITE_NETWORK_PASSPHRASE=   # optional; default depends on VITE_STELLAR_NETWORK
VITE_VAULT_ID=<fallback vault C...>
VITE_VAULT_EMAIL_ID=<email vault C...>   # one VITE_VAULT_<TYPE>_ID per deployed type
VITE_ROUTER_ID=<router C...>
VITE_VERIFIER_ID=<verifier C...>
VITE_BATCH_ID=<batch C...>
VITE_XLM_SAC_ID=<native XLM Stellar Asset Contract ID>
VITE_AUTO_TRUST_ASSETS=   # optional CODE:ISSUER overrides; defaults to USDC on testnet, USDC+USDT on public
VITE_SITE_URL=<production origin, e.g. https://usefliud.xyz>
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
Claim all shows the calculated fee in an approval dialog and invokes `fliud-batch.claim_all`
once, which claims every deposit and transfers the fee atomically. The batch contract computes the
fee from chain state, so clients cannot bypass it. For issued assets, ensure the fee recipient
account can hold that asset (trustline) if Claim all will be used with it. The frontend preflights
this against Horizon before opening or submitting Claim all and tells the user to claim those
payments individually (which are free) when the fee account cannot receive the asset. To add the
trustline from the fee recipient's Stellar CLI identity, submit a `change-trust` transaction for
each asset Claim all may collect (for example, on testnet):

```sh
stellar tx new change-trust \
  --source-account <fee-recipient-identity> \
  --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 \
  --network testnet \
  --network-passphrase 'Test SDF Network ; September 2015'
```

The frontend normalizes identity values client-side to match `circuit/src/identity.nr` and
`fliud-types::normalize_identity_value` (ASCII-lowercase for all types except `phone` and
`wallet`), enforces valid Stellar strkeys for wallet identities, and bounds refund windows to
86,400..2,592,000 seconds (1 to 30 days). Discord linked-account values from Privy use the legacy `username#0`
suffix for modern usernames. The BFF stores only the linked Discord handle metadata (canonical
`username#N`, base username, discriminator, and identity hash) in `discord_identity_directory`,
syncing it on `GET /api/me` and clearing it when the account is unlinked. `GET
/api/recipients/preview` resolves an unsuffixed Discord username to an exact linked handle from
that directory, returns an ambiguous result when multiple discriminators match, and falls back to
`username#0` only when no linked handle exists. The send path re-resolves before building the fund
transaction so the hashed value always matches the exact Privy linked-account value used by the
proof; the UI displays `#0` handles without the suffix while preserving nonzero discriminators.

## 6. Testnet smoke flow

1. In the Privy dashboard, enable the login methods you want (email OTP, SMS, passkeys/biometrics, and any social providers;
   social providers require their OAuth client credentials) and allow the frontend origin. The
   frontend requests `email`, `sms`, `google`, `twitter`, `discord`, `github`, `linkedin`, `apple`, `telegram`, `tiktok`, `instagram`, `farcaster`, and `passkey` from Privy. Passkey
   prompts are handled by Privy's login modal when passkeys are enabled in the dashboard. The shared OAuth callback is
   `https://auth.privy.io/api/v1/oauth/callback`.
2. Sign in with Privy in the frontend. After the authenticated profile loads, the frontend
   automatically creates the Privy embedded wallet, registers its `G...` address with the
   BFF, activates and funds it automatically on testnet (Friendbot), waits for Horizon to show the
   new account, refreshes balances without a manual reload, adds the USDC trustline, and shows a
   testnet-only wallet-ready dialog (10,000 test XLM via Friendbot). On mainnet/public, an
   inactive wallet shows a funding dialog after Privy authentication with its full address, copy
   action, and recommended 2 XLM balance; the dialog polls automatically, includes a "Check now"
   action, closes once active, then adds the USDC and USDT (USDT0) trustlines automatically. The
   operator does not fund mainnet wallets.
3. **Balances and pricing:** Home loads `/api/balances`, which returns all Stellar account balances
   (XLM and issued assets) plus cached CoinGecko USD quotes and an aggregate `totalUsd`. Unpriced
   assets still appear with their token amount and show no USD value. `COINGECKO_API_URL` can
   override the CoinGecko-compatible price endpoint.
4. **Pay:** in Send, upload a Fliud payment QR image to prefill recipient, amount, and token, or enter a recipient in the unified recipient field. The field auto-detects a raw wallet `G...` address (Wallet), an international phone number (Phone), and an email address (Email); if the recipient matches the signed-in wallet or a linked identity, it shows a warning and skips recipient preview and confirmation. A raw wallet `G...` address submits a free classic Horizon payment directly to that account; other identity values are validated by type and fund a deposit in the matching vault (`fund(...)`). For identity sends, the protocol fee is added on top so the recipient receives the exact entered amount. The claim window is under the collapsed **Advanced** toggle (default 7 days, 1–30 days). Payment links navigated from QR codes open Send immediately when authenticated and prefill after sign-in. For GitHub recipients, `GET /api/recipients/preview` returns the public GitHub profile (name, avatar, bio, profile link) when available; Discord usernames are resolved against the linked-handle directory (blocking ambiguous discriminators); other identity types return an explicit unsupported note because they have no unauthenticated public lookup, and warning previews require local Confirm recipient approval unless the recipient is a saved beneficiary. The router emits `deposit_created`; note the deposit ID or wait for the indexer. Direct wallet transfers are merged into Transactions/activity from Horizon. The BFF's `HORIZON_URL` must point at the matching network's Horizon for direct transfers to appear.
5. **Inbox:** open the Inbox. The indexer reconciles router events; `/api/inbox` lazily warms proofs only for identities linked to the signed-in user that have claimable deposits. Payments show the matching linked credential when available. Claimed deposits persist the claim transaction hash and ledger close time from `deposit_settled`, and `/api/activity` emits a separate `kind: "claim"` received row so claims appear in Recent activity and Transactions after indexer catch-up (the UI also inserts an optimistic claim row).
6. **Claim:** prepare the claim through the BFF (`POST /api/claims/prepare`). The BFF returns the
   owner wallet and either `proofSource: "owner_cache"` (fresh, revision-matching cache) or a
   `proofPayload` (752 bytes: 388-byte Groth16 proof + 364-byte public witness). The frontend
   builds the vault `claim` transaction, signs the transaction hash with the Privy embedded wallet,
   and submits it. On testnet, an unfunded embedded wallet is activated via Friendbot automatically
   during wallet provisioning and before sending/claiming if it is still missing; on mainnet the
   wallet needs a small XLM account reserve to activate, and the funding dialog polls for activation
   with a manual check action. Missing automatic trustlines for USDC/USDT are added before claiming
   or refunding.
   A completed single claim or Claim all shows a success dialog and adds a claim entry to activity.
   The verifier returns `(signer_key, iat, identity_hash, wallet_hash)`; the router checks the signer-key allowlist,
   freshness, and owner binding, then settles the net amount to the bound wallet.
7. **Second claim / Claim all:** fund another deposit to the same identity and claim again; a
   fresh proof-backed owner cache lets the vault settle with `proof = None`. `Claim all` invokes
   the batch contract in a single transaction to claim all selected deposits and collect its
   on-chain-calculated convenience fee. The frontend preflights the fee recipient's trustlines for
   each involved token and advises free individual claims when the fee recipient cannot hold one.
8. **Refresh / refund:** `refresh_proof(...)` revalidates the cache after key rotation or a
   wallet change; after the deposit's chosen claim/refund window (default 7 days, customizable
   from 1 day to 30 days at funding) has elapsed, `refund(id)` can return funds to the
   refunder (or funder), authorized by that refund recipient. Expiry is not an automatic sweep:
   funds are not reversed on their own, and the recipient can still claim until the deposit is
   claimed or refunded. Replaying a consumed deposit fails.
9. Inspect on-chain state with the router getters (`deposit(id)`, `owner_cache(verifier,
   identity_hash)`, `verifier_allowed`, `signer_allowed`, `key_set_revision`) or the BFF's
   `/api/healthz` and `/api/inbox`.

## Mainnet blockers

- The embedded v5 Groth16 key is a development single-party setup. Before mainnet, run a
  multi-party phase-2 ceremony, generate a production key, bump `circuitVersion`, and redeploy
  `fliud-verifier`.
- Governance hardening is still optional/open: two-step authority transfer and timelocked
  verifier/policy/signer-key changes.
- Confirm that the active Privy linked-wallet `wallet.address` matches Soroban
  `Address::to_string()` for the intended accounts before registering the signer key.
- Mainnet wallet activation is user-funded through the funding dialog (recommended 2 XLM to cover
  the base account reserve plus USDC and USDT trustlines). Operator-sponsored activation is not
  implemented; if added later, cap the sponsorship budget, rate-limit per user/IP/time window, add
  abuse controls, and never grant withdrawal authority.
- Live integration (real Privy JWKS/session tokens, PostgreSQL, and the resident Sunspot prover) has
  been exercised on testnet for the main send/claim/refund flows; record a repeatable clean
  end-to-end smoke run and complete the production ceremony/key rotation before mainnet.
