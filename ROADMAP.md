# Fliud Roadmap

Production-standard Fliud wallet with zero-knowledge identity claims on Stellar/Soroban.

## Phase 0 - Scaffold
- [x] Create fliud repo
- [x] Add base README/gitignore/roadmap
- [x] Copy circuit baseline
- [x] Copy zk-prover baseline
- [x] Verify baseline tooling/build

## Phase 1 - Brand, Circuit & Prover Artifacts
- [x] Rebrand `fliud` across code, scripts, tests, and docs (circuit, prover, contracts, frontend, docs)
- [x] Confirm identity type mapping vs Privy `linked_accounts` fields (`docs/IDENTITY.md`)
- [x] Confirm wallet binding (`wallet_hash` for `G...` addresses with CRC16-XModem validation; reserved `wallet` public input pinned to zero)
- [x] Add and build resident `zk-prover/sunspotd/main.go`
- [x] Rebuild v5 Fliud circuit (`fliud.identity.v1` domain; `nargo 1.0.0-beta.9` + `beta.22`) and sandbox Sunspot CCS/PK/VK
- [x] Sync `circuit/version.json`, `zk-prover/circuit/`, and `stellar/contracts/fliud-verifier/src/verifying_key.rs`
- [x] Verify circuit tests (`e2e.sh`, `adversarial.sh`, `email_sources.sh`, `structure-audit.mjs`) and `zk-prover` tests

## Phase 2 - ZK Prover
- [x] Adapt service/config naming for Fliud
- [x] Privy ES256 JWT verification + witness build for selected identity + wallet
- [x] Proof output API (`proof`, `publicWitness`, `proofPayload`) + async SQLite outbox + dedup
- [x] End-to-end live proving test against `sunspotd` with real sandbox proving key

## Phase 3 - Soroban Contracts & Hardening
- [x] Scaffold Soroban workspace (`router`, `vault`, `policy`, `verifier`, `fliud-types`, `fliud-test-fixtures`)
- [x] Implement BN254 Groth16 + BSB22 Pedersen verifier contract
- [x] Wire deposit funding, proof refresh, claim settlement, refunds, and fee quoting
- [x] End-to-end claim with real Sunspot proof payload from zk-prover
- [x] Enforce identity normalization on-chain (ASCII lowercase all types except `phone` and `wallet`)
- [x] Decide and finalize `identity_type` vault model (one vault instance per identity type, shared router/policy/verifier)
- [x] Fix `sweep_untracked` access control (authority + owner auth, allowed verifier, current proof-backed cache only)
- [x] Add P-256 on-curve check for `set_signer_key`
- [x] Add refund-window bounds and checked timestamp arithmetic; clean up dead `SignerKeyNotFound` branch
- [x] Enforce 7-day maximum proof age (`MAX_PROOF_AGE_SECS`) on vault proofs and router owner cache (`StaleProof` / `ProofExpired`)
- [x] Verify `cargo test` and `stellar contract build` pass cleanly

## Phase 4 - End-to-End Verification
- [x] End-to-end claim test with real Sunspot proof payload from `zk-prover` -> `fliud-verifier` -> `fliud-vault` -> `fliud-router`
- [x] Test refund, replay protection, stale proof, wrong wallet, and signer-key revocation flows
- [x] Test against real Privy app JWKS and identity token

## Phase 5 - Wallet BFF, Inbox & Claim UX
- [x] Replace developer console with Privy sign-in, automatic embedded wallet provisioning, monochrome wallet UI (Home/Transactions/Inbox/Send/Receive/Profile), USD pricing, token balances, and PWA shell
- [x] Build wallet BFF (`backend/`) with Privy session auth, server-side prover calls, proof cache, rate limiting, and cache invalidation on identity/wallet changes and signer revocation
- [x] Lazy proof warm-up only for identities with claimable deposits, with in-flight dedupe and failure cooldown
- [x] Build router event indexer and authenticated Inbox API with on-chain reconciliation and token metadata cache
- [x] Implement end-to-end Claim UX using owner cache or proof payload, Privy transaction signing, and balance/inbox refresh
- [x] Remove browser-side prover token path; keep prover bearer secret server-side
- [x] Verify backend/frontend `typecheck` and `build` pass cleanly
- [x] Add passkey/biometric login through Privy's modal, remove custom biometric UI, and add configurable idle auto-lock that persists across tab closes
- [x] Add automatic trustlines (USDC on testnet; USDC and USDT on mainnet via the USDT0 asset) with configurable `VITE_AUTO_TRUST_ASSETS` and reserve guidance
- [x] Add testnet auto-activation ready dialog and mainnet funding dialog with automatic activation polling, address copy, 2 XLM guidance, balance check, and action gating
- [x] Add QR upload in Send, compact two-card Receive QR/share flow, versioned payment links with instant Send navigation and prefill, refundable callouts for sender and receiver, Claim all fee-recipient preflight, and mobile fixed bottom nav/layout fixes
- [x] Add GitHub and Discord recipient previews, local recipient confirmation for unsupported or warning recipients, saved beneficiaries, and self-recipient handling
- [x] Auto-detect wallet, phone, and email recipients, and add subtle start/completion haptics on hold-to-send
- [x] Rename Portfolio to Transactions, add server-paginated Inbox and paginated activity, and add receipt sharing plus CSV/PDF statements
- [x] Add AES-256-GCM browser vault for beneficiaries and recent recipients keyed from a deterministic Privy wallet signature and HKDF, with session-scoped UI cache cleared on lock/sign-out
- [x] Make Receive list linked identities before the wallet address, default the QR selector to the first linked identity, and remember only the last chosen identity type
- [x] Add `DESIGN.md` with visual language and `images/` with simulated desktop, tablet, and mobile product screenshots

## Phase 6 - Testnet Deploy & Production Readiness
- [x] Add `docs/DEPLOY.md` and update `stellar/README.md` / `zk-prover/README.md` version docs
- [x] Deploy shared contracts and all 13 identity vaults to Stellar testnet using account alias `alice`; record in `deployments/testnet.json`
- [x] Register active Privy P-256 signer keys on testnet router
- [x] Verify live testnet fund -> prove -> claim -> refund flow
- [x] Cross-check documentation, environment examples, and build/test commands against current code and scripts
- [ ] (Pre-mainnet) Run multi-party phase-2 trusted setup ceremony for production Groth16 keys and record production circuit version
- [x] (Testnet) Redeployed router and all 13 vaults for the v5 circuit and fee-retaining refund semantics; vaults bind their router immutably, and existing deposits do not migrate automatically
- [ ] (Pre-mainnet) Optional governance hardening: two-step authority transfer, timelocked verifier/policy/signer changes, alpha attestation gate, screening constraints
- [ ] (Optional) Sponsored mainnet activation with strict caps, rate limits, and abuse controls; never grant withdrawal authority. Current mainnet UX asks the user to fund their own address.

## Deferred / Future Features

- [ ] **Email notifications (deferred):** opt-in emails to sender and recipient for sends, claims, and refunds, using the Privy account email or a user-supplied address; not implemented yet.
- [ ] **Auto-refund and auto-claim (future):** per-user settings toggles backed by scheduled jobs/cron. These will charge a higher percentage fee than manual actions to cover server and scheduling cost; not implemented yet.
- [ ] **Apps tab / in-wallet browser (future):** add an Apps section where users can launch supported dapps from Fliud and approve/sign transactions directly with their wallet, alongside a companion extension approval bridge. Not implemented yet; see `docs/PRODUCT_ARCHITECTURE.md` Platforms.
- [ ] **(Pre-production) Key rotation:** testnet intentionally reuses the existing Privy app/secret and development signing keys. Rotate Privy credentials, contract authority, signer keys, and deployment keys before production deployment.
- [ ] See `docs/PRODUCT_ARCHITECTURE.md` Platforms for the planned Flutter live camera scanner, Chrome extension, optional sponsored relayer (no withdrawal authority), disabled Swap, and production governance hardening.
