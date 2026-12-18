# Identity and Stellar wallet binding

HandlePay uses a Privy identity token as the attested credential in the copied circuit/prover. The user signs in with a linked account; the prover verifies the Privy ES256 signature, builds a witness from the token, and generates a proof over the linked account value and linked wallet.

Privy app configuration is required. The app issues the identity token and exposes the public key through JWKS. The verifier trusts only signer keys accepted in the contract/verifier config.

## Linked account mapping

These are the account types and value keys used by `circuit/src/identity.nr` and `http-prover/src/identity.ts`.

| Circuit id | Type | Privy `type` | Value key | Note |
| ---: | --- | --- | --- | --- |
| 0 | email | `email`, `google_oauth`, `linkedin_oauth`, `apple_oauth` | `address` or `email` | Email address can be proven from any email-bearing source. |
| 1 | phone | `phone` | `number` | E.164 expected at protocol level. |
| 2 | google_oauth | `google_oauth` | `email` | Legacy provider-specific email identity. |
| 3 | twitter_oauth | `twitter_oauth` | `username` | X handle. |
| 4 | discord_oauth | `discord_oauth` | `username` | Discord username with discriminator, if present. |
| 5 | github_oauth | `github_oauth` | `username` | GitHub handle. |
| 6 | linkedin_oauth | `linkedin_oauth` | `email` | Legacy provider-specific email identity. |
| 7 | apple_oauth | `apple_oauth` | `email` | Legacy provider-specific email identity. |
| 8 | telegram | `telegram` | `username` | Telegram username. |
| 9 | tiktok_oauth | `tiktok_oauth` | `username` | TikTok username. |
| 10 | instagram_oauth | `instagram_oauth` | `username` | Instagram username. |
| 11 | farcaster | `farcaster` | `username` | Farcaster username. |
| 12 | wallet | `wallet` | `address` | EVM or non-EVM wallet address. |

Support for a social platform depends on Privy emitting that linked-account type and value field in the identity token. The circuit does not invent fields that are absent from the token.

## Stellar wallet binding

The copied circuit has two wallet representations:

- Public input `wallet` is only an EVM `0x` address. For a non-EVM wallet such as a Stellar `G...` strkey, this field is zero.
- Public output `wallet_hash` commits to the linked wallet value with the same identity hash formula and type id 12. This works for a Stellar address string.

A Stellar claim must bind the destination address by recomputing:

```text
wallet_hash = sha256("p2id.identity.v1" || byte(12) || stellarAddressBytes)
```

The contract must compare that value to the attestation's `wallet_hash`, using the exact wallet string from the Privy token. A proof for one Stellar address must not be usable with another destination.

The identity hash domain prefix is currently `p2id.identity.v1` because the copied circuit and proof artifacts use that value. Changing the prefix requires a new circuit build, new proving keys, new verifier artifacts, and a new version. Do not change only the contract-side prefix.

## Current scaffold status

The Soroban workspace defines the shared types and storage/error layout for router, vault, policy, and verifier contracts. Business methods are stubs until the proof verification path is selected and implemented.
