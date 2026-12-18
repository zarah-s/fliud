# HandlePay Soroban contracts

This workspace contains the Stellar/Soroban contracts for HandlePay.

- `contracts/handlepay-router` — owns accounts, deposits, settlements, refunds, and owner cache
- `contracts/handlepay-vault` — user-facing fund, proof refresh, and claim instructions
- `contracts/handlepay-policy` — fee rate and fee receipt
- `contracts/handlepay-verifier` — verifier interface placeholder
- `crates/handlepay-types` — shared identity hashes, attestations, deposits, and owner cache types

Build and test from this directory:

```sh
stellar contract build
cargo test
```

Business methods are intentionally stubbed until the proof path is selected.
