# HandlePay

HandlePay lets people send funds to an identity (email, handle, phone, wallet) and lets the owner claim to their Stellar wallet with a proof.

## Layout

- `circuit/` — copied Noir circuit and tests
- `http-prover/` — attestation API, witness builder, and proof generation
- `stellar/` — Soroban contracts for router, vault, policy, and verifier
- `docs/IDENTITY.md` — linked-account mapping and Stellar wallet binding

## Status

Early scaffold. The copied prover is standalone and its baseline tests pass. The Soroban workspace contains types, storage keys, events, errors, and stubbed business methods.
