# Roadmap

## Phase 0 - Scaffold
- [x] Create handlepay repo
- [x] Add base README/gitignore/roadmap
- [x] Copy circuit baseline
- [x] Copy http-prover baseline
- [x] Verify baseline tooling/build

## Phase 1 - Circuit + identity model
- [x] Rebrand copy-safe names in new code/docs
- [x] Confirm identity type mapping vs Privy linked_accounts fields (`docs/IDENTITY.md`)
- [x] Confirm Stellar wallet binding (`wallet_hash` for `G...`; EVM `wallet` field 0 for non-EVM)

Note: the copied circuit and proof artifacts still use `p2id.identity.v1` as the hash domain prefix. Changing it requires a new circuit version and regenerated proof artifacts.

## Phase 2 - HTTP prover
- [x] Adapt service/config naming for HandlePay
- [ ] Privy JWT verify + witness build for selected identity + Stellar wallet
- [ ] Proof output/API for Stellar claim flow

## Phase 3 - Stellar/Soroban contract scaffold
- [x] Scaffold Soroban workspace (router/vault/policy/verifier + shared types)
- [x] Define storage/events/errors for deposit/claim/refund/owner cache
- [x] Verify `cargo test` and `stellar contract build` pass cleanly

Note: the vault funds deposits and routes refresh/claim/refund through the router. The verifier returns a decoded `Attestation`.

## Phase 4 - Verifier/proving path
- [x] Spike Soroban-verifiable proof path and cost (`docs/PROOF_PATH.md`)
- [x] Implement verifier contract + wire prover artifacts
- [x] Wire on-chain claim path (verify attestation, bind Stellar wallet hash, settle, consume deposit, cache freshness)
- [ ] End-to-end claim with real Sunspot proof payload from http-prover

Note: the embedded Groth16 key is a development key from a local single-party setup. Production needs a ceremony-generated key and a recorded circuit version before mainnet.

## Phase 5 - End-to-end + hardening
- [ ] End-to-end test: fund by identity -> prove -> claim to Stellar wallet
- [ ] Refund/window/policy/admin flows
- [ ] Docs and deploy scripts
