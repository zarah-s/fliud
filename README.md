# Fliud

Fliud lets people send funds to an identity (email, handle, phone, wallet) and lets the owner claim to their wallet with a ZK proof of Privy ownership.

## Layout

- `circuit/` — Noir identity circuit, Sunspot/Groth16 build & proof scripts, and tests
- `zk-prover/` — Privy ES256 JWT verification, witness builder, and Stellar attestation API
- `backend/` — wallet API/BFF: Privy session auth, proof cache, router event indexer, Inbox API, and claim preparation, hardened with Helmet, CORS allowlisting, and rate limiting
- `stellar/` — Soroban contracts for router, vault, policy, batch claims, and BN254 Groth16 verifier
- `frontend/` — Privy wallet UI: balances, identity payments, indexed Inbox, and claim signing
- `docs/PRODUCT_ARCHITECTURE.md` — product and system architecture handoff
- `docs/IDENTITY.md` — linked-account mapping and wallet binding
- `docs/PROOF_PATH.md` — Sunspot/Groth16 proof path and Soroban verifier design
- `docs/PRIVY_CHECKS.md` — step-by-step Privy JWT/key verification checklist
- `docs/DEPLOY.md` — local and testnet deployment walkthrough
- `DESIGN.md` — Fliud's visual language, softness, motion, and voice
- `images/` — simulated product screenshots across desktop, tablet, and mobile

## Run locally

The local app needs PostgreSQL, the ZK prover, the backend wallet API, and the frontend dev
server. Start them in that order. Keep each component's local `.env` configured (never commit
`.env` files); if you are setting up a fresh checkout, copy each `.env.example` and follow
`docs/DEPLOY.md` for the required values.

Prerequisites: Node.js 22.13+, npm, Yarn 1.x, Docker, and the Sunspot/Groth16 proving artifacts
already provisioned for the ZK prover.

### 1. Start PostgreSQL

```sh
cd backend
docker compose up -d db
docker compose ps
```

The `db` service listens on `127.0.0.1:5432` by default and must be healthy before the backend
starts. If port `5432` is already in use, set `POSTGRES_PORT` in `backend/.env` and update
`DATABASE_URL` to the same port.

### 2. Start the ZK prover

```sh
cd zk-prover
yarn install
yarn build
yarn start
```

Use `yarn dev` instead of `yarn build && yarn start` when you want the prover to restart on source
changes. On startup it verifies the circuit artifacts, `version.json`, and Sunspot keys, and fails
fast if they are mismatched. Check it is ready:

```sh
curl -fsS http://127.0.0.1:8787/healthz
```

### 3. Start the backend API

```sh
cd backend
npm install
npm run dev
```

For a production-style local run, use `npm run build && npm start` instead of `npm run dev`.
Alternatively, `cd backend && docker compose up -d --build` starts both PostgreSQL and the API in
containers; do not also run the host API if you use that option. Wait until the health check
reports the database, indexer, and prover status:

```sh
curl -fsS http://127.0.0.1:8788/api/healthz
```

### 4. Start the frontend dev server

```sh
cd frontend
npm install
npm run dev
```

Open `http://localhost:5173`. Vite proxies `/api` to `http://127.0.0.1:8788`, so keep the backend
running.

### Ports and health

| Service | Address | Health check |
| --- | --- | --- |
| PostgreSQL | `127.0.0.1:5432` | `cd backend && docker compose ps` (state `healthy`) |
| ZK prover | `http://127.0.0.1:8787` | `curl -fsS http://127.0.0.1:8787/healthz` |
| Backend API | `http://127.0.0.1:8788` | `curl -fsS http://127.0.0.1:8788/api/healthz` |
| Frontend | `http://localhost:5173` | open in browser |

To stop the local stack, stop the frontend, backend, and prover with Ctrl+C, then stop PostgreSQL
with `cd backend && docker compose stop db` (data stays in the Compose volume). If you started the
API with Compose, `cd backend && docker compose down` stops the API and database together.

## Status

The circuit, prover, contracts, wallet API/indexer, and frontend are wired for the claim path: fund an identity-bound deposit, discover it in the indexed Inbox, prove Privy ownership with a Sunspot Groth16 proof (or reuse a fresh router owner cache), verify on-chain, and claim to the bound wallet. Identity sends use a sender-paid percentage fee added on top of the recipient's exact amount, with a claim window (collapsed under an Advanced toggle, default 7 days, 1–30 days); unclaimed deposits can be refunded to the sender/refunder after the window, minus the protocol fee already earned. Home and Transactions surface refundable payments, and the sender signs the vault refund through Privy after the backend's read-only `/api/refunds/prepare` checks recipient, deadline, and live deposit state. Expired-window deposits also surface on Home for the receiver with a shortcut into Inbox **Window ended**. Direct sends to a raw wallet `G...` address submit a free classic payment that arrives immediately and is merged into Transactions/activity from Horizon. Single claims are free, while Claim all uses the on-chain batch contract to claim multiple deposits and collect its convenience fee atomically; the frontend preflights the configured fee recipient's ability to hold each claimed token and directs users to free individual claims when needed. Claims show a success dialog and appear as activity entries; errors and input validation surface in formatted dialogs.

On testnet, unfunded embedded wallets are activated automatically via Friendbot, refreshed without a manual reload, and introduced with a wallet-ready dialog. On mainnet, an unfunded wallet shows a funding dialog after Privy authentication with its full address, copy action, recommended 2 XLM balance, and a check-again action; it closes automatically once active. The operator does not automatically fund mainnet wallets. After activation, the app adds missing automatic trustlines through Privy: USDC on testnet; USDC and USDT (the public network's USDT0 asset) on mainnet, configurable through `VITE_AUTO_TRUST_ASSETS`. Each trustline reserves 0.5 XLM in the user's account, so 2 XLM covers the base account reserve plus USDC and USDT trustlines.

Sign-in uses Privy's login modal, including passkeys/biometrics when enabled, with configurable idle auto-lock (default 10 minutes, enforced even after closing and reopening the tab). Saved beneficiaries and recent recipients survive idle auto-lock in an AES-256-GCM browser vault keyed from a deterministic Privy wallet signature and HKDF, stored per wallet and network under `fliud-beneficiary-vault-v1:<hash>` with authenticated wallet/network binding; the derived key stays in memory only and no Privy token is stored. Receive lists linked identities before the wallet address, defaults the QR selector to the first linked identity, and remembers only the last chosen identity type locally. GitHub recipients show a public profile preview in Send, while Discord recipients are resolved against the linked Fliud Discord directory (blocking ambiguous discriminators); other identity types have no public lookup and show a verification note that requires local Confirm recipient approval. Send auto-detects raw wallet `G...` addresses, international phone numbers, and email addresses; when the recipient matches the signed-in wallet or a linked identity, it shows a warning and skips recipient preview and confirmation. Send includes QR image upload that validates and prefills recipient, amount, and token; Receive offers a compact two-card QR/share flow for the wallet or any linked identity with a collapsed optional amount/token request. Payment links navigate directly to Send when authenticated and prefill after sign-in using tab-scoped session storage with a 30-minute expiry. The mobile layout uses fixed bottom navigation with custom icons and an Inbox badge. Transactions statements export deduplicated CSV or designed PDF (optional PDF password), and Send/Claim/Activity flows can share the transaction hash or PNG/PDF receipts. The landing preview includes XLM, USDC, and USDT with real token logos. Proofs and owner caches expire after 7 days; the backend caches proofs without storing Privy identity tokens and sends prover requests server-side. The embedded Groth16 key is a development key from a single-party setup; a ceremony-generated key is required before mainnet. Testnet deployment IDs are recorded in `deployments/testnet.json`.

## License

Licensed under the [Apache License, Version 2.0](LICENSE).
