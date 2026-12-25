# HandlePay Soroban contracts

This workspace contains the Stellar/Soroban contracts for HandlePay.

- `contracts/handlepay-router` — owns deposits, settlements, refunds, signer-key allowlist, and proof-backed owner cache
- `contracts/handlepay-vault` — user-facing `fund`, `claim`, `refresh_proof`, and `refund` instructions; one instance per `identity_type`
- `contracts/handlepay-policy` — frozen fee rate and fee receipt
- `contracts/handlepay-verifier` — embedded v4 Sunspot/gnark Groth16 + BSB22 Pedersen BN254 verifier
- `crates/handlepay-types` — shared identity hashes, attestations, deposits, and owner cache types
- `crates/handlepay-test-fixtures` — real v4 Sunspot proof, public witness, and expected outputs for host tests
- `scripts/deploy-testnet.sh` — deploy and wire all contracts on a Soroban network

Build and test from this directory:

```sh
stellar contract build
cargo test
```

`stellar contract build` is required for deployable WASM (see `AGENTS.md`). On-chain identity
normalization, refund-window bounds, P-256 signer-key curve checks, and proof-backed owner-cache
freshness are enforced in the contracts. See `../docs/DEPLOY.md` for deployment and
`../docs/PROOF_PATH.md` for the proof format and pinned VK.
