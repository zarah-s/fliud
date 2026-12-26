# Identity and wallet binding

Fliud uses a Privy identity token as the attested credential in the copied circuit/prover. The user signs in with a linked account; the prover verifies the Privy ES256 signature, builds a witness from the token, and generates a proof over the linked account value and linked wallet.

Privy app configuration is required. The app issues the identity token and exposes the public key through JWKS. The router stores each verifier's allowed signer keys via `set_signer_key`; a proof is accepted only when its signer key is in that allowlist.

## Linked account mapping

These are the account types and value keys used by `circuit/src/identity.nr` and `zk-prover/src/identity.ts`.

| Circuit id | Type            | Privy `type`                                             | Value key            | Note                                                       |
| ---------: | --------------- | -------------------------------------------------------- | -------------------- | ---------------------------------------------------------- |
|          0 | email           | `email`, `google_oauth`, `linkedin_oauth`, `apple_oauth` | `address` or `email` | Email address can be proven from any email-bearing source. |
|          1 | phone           | `phone`                                                  | `number`             | E.164 expected at protocol level.                          |
|          2 | google_oauth    | `google_oauth`                                           | `email`              | Legacy provider-specific email identity.                   |
|          3 | twitter_oauth   | `twitter_oauth`                                          | `username`           | X handle.                                                  |
|          4 | discord_oauth   | `discord_oauth`                                          | `username`           | Discord username with discriminator, if present.           |
|          5 | github_oauth    | `github_oauth`                                           | `username`           | GitHub handle.                                             |
|          6 | linkedin_oauth  | `linkedin_oauth`                                         | `email`              | Legacy provider-specific email identity.                   |
|          7 | apple_oauth     | `apple_oauth`                                            | `email`              | Legacy provider-specific email identity.                   |
|          8 | telegram        | `telegram`                                               | `username`           | Telegram username.                                         |
|          9 | tiktok_oauth    | `tiktok_oauth`                                           | `username`           | TikTok username.                                           |
|         10 | instagram_oauth | `instagram_oauth`                                        | `username`           | Instagram username.                                        |
|         11 | farcaster       | `farcaster`                                              | `username`           | Farcaster username.                                        |
|         12 | wallet          | `wallet`                                                 | `address`            | Wallet public address (`G` + 55 base32 characters).        |

Support for a social platform depends on Privy emitting that linked-account type and value field in the identity token. The circuit does not invent fields that are absent from the token.

### Discord handle directory

The circuit still hashes the exact lowercased Discord value from the Privy token, including any
`#N` suffix. Because a sender entering a bare username cannot otherwise tell whether the recipient
is `username#0` or a legacy `username#2`, the wallet BFF maintains a Discord-only directory of
linked handles: `canonical_value`, `base_username`, `discriminator`, and `identity_hash`, scoped to
`privy_user_id`. It is synced from the authenticated Privy user on `GET /api/me` and removed when
the account is unlinked; no credentials, JWTs, or proof data are stored there. `GET
/api/recipients/preview` exposes an exact, authenticated, rate-limited lookup that returns one
canonical handle when unambiguous, blocks when multiple discriminators match, and falls back to
`username#0` only when no linked handle is found. The frontend uses the resolved canonical value
for funding and re-resolves before submitting, so the deposit hash matches the proof witness.

## Wallet binding

The circuit accepts only public `G...` wallet addresses (a `G` followed by 55 RFC 4648 base32 characters) in a `wallet` linked account, and rejects any other format in-circuit.

- Public input `wallet` is reserved and pinned to zero.
- Public output `wallet_hash` commits to the linked wallet address string with the same identity hash formula and type id 12.

A claim binds the destination address by recomputing:

```text
wallet_hash = sha256("fliud.identity.v1" || byte(12) || walletAddressBytes)
```

The contract must compare that value to the attestation's `wallet_hash`, using the exact wallet string from the Privy token. A proof for one wallet address must not be usable with another destination.

The identity hash domain prefix is `fliud.identity.v1`. It is pinned to circuit version 5. Changing it requires a new circuit build, new proving keys, new verifier artifacts, and a new version.

## Implementation status

The Soroban workspace implements router, vault, policy, batch, and Groth16 verifier contracts with deposit funding, proof refresh, claim settlement, Claim all, refunds, and fee quoting. The frontend binds each wallet to its Privy identity, automatically adds configured trustlines after activation, and claims to the bound wallet. See `docs/PROOF_PATH.md` for the proof layout and `docs/PRIVY_CHECKS.md` for verifying the Privy token and signing key.
