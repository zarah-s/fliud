# HandlePay

HandlePay lets people send funds to an identity (email, handle, phone, wallet) and lets the owner claim to their Stellar wallet with a proof.

## Layout

- `circuit/` — copied Noir circuit and tests
- `http-prover/` — attestation API, witness builder, and proof generation
- `stellar/` — Soroban contracts for router, vault, policy, and verifier
- `docs/IDENTITY.md` — linked-account mapping and Stellar wallet binding
- `docs/PROOF_PATH.md` — Sunspot/Groth16 proof path and Soroban verifier design

## Status

Early scaffold. The copied prover is standalone and its baseline tests pass. The Soroban verifier checks Sunspot/Groth16 proofs, and the vault/router claim path is wired with deposit consumption and owner-cache freshness checks. Remaining work is end-to-end prover-to-contract claim flow and policy/refund hardening.
