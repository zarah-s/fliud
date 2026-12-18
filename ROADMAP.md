# Roadmap

## Phase 0 - Scaffold
- [x] Create handlepay repo
- [x] Add base README/gitignore/roadmap
- [ ] Copy circuit baseline
- [ ] Copy http-prover baseline
- [ ] Verify baseline tooling/build

## Phase 1 - Circuit + identity model
- [ ] Rebrand copy-safe names in new code/docs
- [ ] Confirm identity type mapping vs Privy linked_accounts fields
- [ ] Confirm Stellar wallet binding (`wallet_hash` for `G...`; EVM `wallet` field 0 for non-EVM)

## Phase 2 - HTTP prover
- [ ] Adapt service/config naming for HandlePay
- [ ] Privy JWT verify + witness build for selected identity + Stellar wallet
- [ ] Proof output/API for Stellar claim flow

## Phase 3 - Stellar/Soroban contract scaffold
- [ ] Scaffold Soroban workspace (factory/vault/policy/verifier-interface)
- [ ] Define storage/events/errors for deposit/claim/refund/owner cache

## Phase 4 - Verifier/proving path
- [ ] Spike Soroban-verifiable proof path and cost
- [ ] Implement verifier contract + wire prover artifacts
- [ ] On-chain claim verifies proof and releases to bound Stellar wallet

## Phase 5 - End-to-end + hardening
- [ ] End-to-end test: fund by identity -> prove -> claim to Stellar wallet
- [ ] Refund/window/policy/admin flows
- [ ] Docs and deploy scripts
