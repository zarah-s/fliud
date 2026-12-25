# HandlePay Roadmap (Stellar MVP)

Production-standard HandlePay strictly on Stellar/Soroban.

## Phase 0 - Scaffold
- [x] Create handlepay repo
- [x] Add base README/gitignore/roadmap
- [x] Copy circuit baseline
- [x] Copy http-prover baseline
- [x] Verify baseline tooling/build

## Phase 1 - Brand, Circuit & Prover Artifacts
- [x] Rebrand `handlepay` across code, scripts, tests, and docs (Stellar-only naming)
- [x] Confirm identity type mapping vs Privy `linked_accounts` fields (`docs/IDENTITY.md`)
- [x] Confirm Stellar wallet binding (`wallet_hash` for `G...` strkeys with CRC16-XModem validation; reserved `wallet` public input pinned to zero)
- [x] Add and build resident `http-prover/sunspotd/main.go`
- [x] Rebuild v4 Stellar-only circuit (`nargo 1.0.0-beta.9` + `beta.22`) and sandbox Sunspot CCS/PK/VK
- [x] Sync `circuit/version.json`, `http-prover/circuit/`, and `stellar/contracts/handlepay-verifier/src/verifying_key.rs`
- [x] Verify circuit tests (`e2e.sh`, `adversarial.sh`, `email_sources.sh`, `structure-audit.mjs`) and `http-prover` tests

## Phase 2 - HTTP Prover
- [x] Adapt service/config naming for HandlePay
- [x] Privy ES256 JWT verification + witness build for selected identity + Stellar wallet
- [x] Proof output API (`proof`, `publicWitness`, `proofPayload`) + async SQLite outbox + dedup
- [x] End-to-end live proving test against `sunspotd` with real sandbox proving key

## Phase 3 - Soroban Contracts & Hardening
- [x] Scaffold Soroban workspace (`router`, `vault`, `policy`, `verifier`, `handlepay-types`, `handlepay-test-fixtures`)
- [x] Implement BN254 Groth16 + BSB22 Pedersen verifier contract
- [x] Wire deposit funding, proof refresh, claim settlement, refunds, and fee quoting
- [x] End-to-end claim with real Sunspot proof payload from http-prover
- [x] Enforce identity normalization on-chain (ASCII lowercase all types except `phone` and Stellar `wallet`)
- [x] Decide and finalize `identity_type` vault model (one vault instance per identity type, shared router/policy/verifier)
- [x] Fix `sweep_untracked` access control (authority + owner auth, allowed verifier, current proof-backed cache only)
- [x] Add P-256 on-curve check for `set_signer_key`
- [x] Add refund-window bounds and checked timestamp arithmetic; clean up dead `SignerKeyNotFound` branch
- [x] Enforce 7-day maximum proof age (`MAX_PROOF_AGE_SECS`) on vault proofs and router owner cache (`StaleProof` / `ProofExpired`)
- [x] Verify `cargo test` and `stellar contract build` pass cleanly

## Phase 4 - End-to-End Verification
- [x] End-to-end claim test with real Sunspot proof payload from `http-prover` -> `handlepay-verifier` -> `handlepay-vault` -> `handlepay-router`
- [x] Test refund, replay protection, stale proof, wrong wallet, and signer-key revocation flows
- [ ] Test against real Privy app JWKS and identity token

## Phase 5 - Wallet BFF, Inbox & Claim UX
- [x] Replace developer console with Privy sign-in, automatic embedded Stellar wallet provisioning, monochrome wallet UI (Home/Send/Receive/Profile), USD portfolio pricing, token balances, and PWA shell
- [x] Build wallet BFF (`backend/`) with Privy session auth, server-side prover calls, proof cache, rate limiting, and cache invalidation on identity/wallet changes and signer revocation
- [x] Lazy proof warm-up only for identities with claimable deposits, with in-flight dedupe and failure cooldown
- [x] Build router event indexer and authenticated Inbox API with on-chain reconciliation and token metadata cache
- [x] Implement end-to-end Claim UX using owner cache or proof payload, Privy transaction signing, and balance/inbox refresh
- [x] Remove browser-side prover token path; keep prover bearer secret server-side
- [x] Verify backend/frontend `typecheck` and `build` pass cleanly

## Phase 6 - Testnet Deploy & Production Readiness
- [x] Add `docs/DEPLOY.md` and update `stellar/README.md` / `http-prover/README.md` version docs
- [x] Deploy shared contracts and all 13 identity vaults to Stellar testnet using account alias `alice`; record in `deployments/testnet.json`
- [x] Register active Privy P-256 signer keys on testnet router
- [ ] Verify live testnet fund -> prove -> claim -> refund flow
- [ ] (Pre-mainnet) Run multi-party phase-2 trusted setup ceremony for production Groth16 keys and record production circuit version
- [ ] (Testnet) Redeploy router and all 13 vaults for fee-retaining refund semantics; vaults bind their router immutably, and existing deposits do not migrate automatically
- [ ] (Pre-mainnet) Optional governance hardening: two-step authority transfer, timelocked verifier/policy/signer changes, alpha attestation gate, screening constraints

## Deferred / Future Features

- [ ] **Email notifications (deferred):** opt-in emails to sender and recipient for sends, claims, and refunds, using the Privy account email or a user-supplied address; not implemented yet.
- [ ] **Auto-refund and auto-claim (future):** per-user settings toggles backed by scheduled jobs/cron. These will charge a higher percentage fee than manual actions to cover server and scheduling cost; not implemented yet.
- [ ] **(Pre-production) Key rotation:** testnet intentionally reuses the existing Privy app/secret and development signing keys. Rotate Privy credentials, contract authority, signer keys, and deployment keys before production deployment.
- [ ] See `docs/PRODUCT_ARCHITECTURE.md` Platforms for the planned Flutter live camera scanner, Chrome extension, optional sponsored relayer (no withdrawal authority), disabled Swap, and production governance hardening.
