# circuit — `handlepay_identity`

Noir circuit proving that a [Privy identity token](https://docs.privy.io) contains a linked account
(email, GitHub handle, wallet, …) whose value hashes to a public commitment, without revealing the
token or the value.

The committed version is pinned in [`version.json`](version.json). Every consumer of a proof
must pin the same version, ACIR hashes, proving key, and verifying key. Recompiling the source
produces new bytecode because the dependency crates come from git without a lock file, so a rebuild
is a new version with new keys, never a refresh.

Toolchain: `nargo 1.0.0-beta.9` for the main ACIR and `bb 5.0.0` for the legacy witness check.
The Sunspot path compiles the same source with `nargo 1.0.0-beta.22`, the release Sunspot reads;
`scripts/sunspot-install.sh` and `scripts/sunspot-build.sh` handle it.

## Fixtures

`test/fixtures/sample_token.jwt` is an expired ES256 token built from `sample_payload.json` with the
throwaway `test_es256_private.pem` key; `test_es256_public.pem` is its matching public key. The
payload contains a linked email and three Stellar `G...` wallet accounts. Use a real Privy token
and the app's matching JWKS key for anything other than local tests.

Regenerate the witness inputs with:

```sh
python3 scripts/gen_prover.py --jwt "$(cat test/fixtures/sample_token.jwt)" --pubkey test/fixtures/test_es256_public.pem --type email --value test-9988@privy.io
```

## Two accounts per proof: identity + wallet

Besides the identity account, the proof can carry a second, optional `wallet` account from the same
token (`--wallet <address>` in the witness script; `wallet_value_len = 0` leaves it empty). Both
objects must sit inside the same signed `linked_accounts` string, so the proof states "identity X
and wallet W belong to the same Privy user". `wallet_hash` uses the identity-hash formula with type
12, and is zero when unused.

The linked wallet address must be a valid Stellar public strkey (`G` plus 55 RFC 4648 base32
characters with a valid CRC16-XModem checksum). On Stellar the public `wallet` field is forced to
zero, and `wallet_hash` alone binds the destination.

## What is proven

Given a JWT signing input `base64url(header) "." base64url(payload)`:

1. `jwt_hash = sha256(signing_input)` — the exact digest Privy signed with ES256 — and
   `ecdsa_secp256r1::verify_signature(signer_x, signer_y, signature, jwt_hash)` holds.
   The signer's raw public key is exposed as public outputs so a verifier compares it against
   the key it trusts; the digest itself stays private.
2. The payload segment base64url-decodes to JSON. A string-boundary scan (escape-aware) marks
   every byte as inside or outside a JSON string; `"iat":<n>` must be a top-level claim, so a decoy
   inside a stringified claim such as `custom_metadata` cannot be used.
3. The `linked_accounts` string contains one flat object `{…}` with
   `\"type\":\"<type>\"` and `\"<key>\":\"<value>\"`, where `<type>`/`<key>` are fixed by
   `identity_type` (see the table in [`src/identity.nr`](src/identity.nr)).

4. `identity_hash = sha256("handlepay.identity.v1" || identity_type_byte || normalize(value))`, where
   `normalize` is ASCII lowercase for every type except `phone` and `wallet` (Stellar strkeys are
   left as-is). Changing the prefix requires a new circuit version and regenerated keys.

Only member-boundary matches count: each key must be preceded by `{` or `,`, and escaped-quote
patterns can only occur inside the `linked_accounts` string, so a value cannot be forged from
another claim. Nested braces are rejected so type and value must come from the same account.

## Interface

| Name                                                                                              | Kind                 | Meaning                                                                             |
| ------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------- |
| `identity_type`                                                                                   | public input (u8)    | Id from `identity.nr`.                                                              |
| `wallet`                                                                                          | public input (Field) | Reserved on Stellar: forced to zero; `wallet_hash` binds the linked Stellar wallet. |
| `signature`                                                                                       | private              | ES256 `r ‖ s` from the token, normalised to low-s.                                  |
| `signer_x`, `signer_y`                                                                            | private              | P-256 public key coordinates the token was signed with.                             |
| `signer_x_hi/lo`, `signer_y_hi/lo`                                                                | public output        | Those coordinates, each split into two 128-bit halves.                              |
| `iat`                                                                                             | public output (u64)  | Token issued-at; freshness policy belongs to the verifier.                          |
| `identity_hash_hi/lo`                                                                             | public output        | Commitment to (type, value), split into two 128-bit halves.                         |
| `linked_accounts_idx`                                                                             | private              | Index of the top-level `"linked_accounts":"` key.                                   |
| `wallet_acct_start`, `wallet_acct_end`, `wallet_type_idx`, `wallet_value_idx`, `wallet_value_len` | private              | Offsets of the optional wallet account; all zero when unused.                       |
| `wallet_hash_hi/lo`                                                                               | public output        | `sha256(prefix ‖ 12 ‖ normalize(address))` for that wallet, or zero.                |

Public inputs are ordered `identity_type, wallet, signer_x_hi, signer_x_lo, signer_y_hi,
signer_y_lo, iat, identity_hash_hi, identity_hash_lo, wallet_hash_hi, wallet_hash_lo` (11 fields).

## Limits

| Constant             | Value | Notes                                                |
| -------------------- | ----- | ---------------------------------------------------- |
| `MAX_B64_LEN`        | 8000  | base64url payload chars.                             |
| `MAX_PAYLOAD_LEN`    | 6000  | decoded payload bytes.                               |
| `MAX_HEADER_B64_LEN` | 128   | Privy's header (`alg`, `typ`, `kid`) encodes to 106. |
| `MAX_VALUE_LEN`      | 128   | identity value bytes.                                |

## Build, run, prove

```sh
nargo compile
nargo test
sh test/e2e.sh
sh test/adversarial.sh

python3 scripts/gen_prover.py --jwt "$PRIVY_ID_TOKEN" --pubkey privy_verification_key.pem --type email --value you@example.com --wallet GYourLinkedStellarWallet
nargo execute witness
```

For the Stellar proof path:

```sh
source ../.tools/env.sh
sh scripts/sunspot-build.sh sandbox
sh scripts/sunspot-prove.sh sandbox
```

The prove script writes a `proof`, a 364-byte `publicWitness`, and a `proofPayload` that is the
concatenation of those two byte strings. The Soroban vault accepts `proofPayload` as one `Bytes`
argument and splits it at the 388-byte proof boundary.

## Anchoring

Every prover-supplied offset is checked against the string-boundary scan:

- `linked_accounts_idx` must be outside any string and read `"linked_accounts":"`.
- Every byte from the start of that string value through `acct_end` must be inside a string, so
  the account object cannot come from any other claim.
- `iat_idx` must be outside every string and at JSON depth 1.

`test/adversarial.sh` signs payloads with the fixture key that carry decoy account objects and
decoy `iat` values inside `custom_metadata` and nested objects; each must fail to solve.

## Low-s signatures

ECDSA signatures are malleable: `(r, s)` and `(r, n - s)` are both valid. The in-circuit verifier
accepts only the low-s form (`s <= n/2`), and JWT libraries do not normalise, so every prover must
replace `s` with `n - s` when `s > n/2` before building the witness. `gen_prover.py` does this in
`normalize_low_s`; the TypeScript prover does the same.

## Verifier-side checks (outside the circuit)

- Compare `(signer_x, signer_y)` against the Privy app's verification key.
- Enforce a maximum age on `iat`: the circuit reports when Privy attested the claim and enforces
  nothing.
- Pay or bind the wallet whose hash equals `wallet_hash`; both come from the signed token.
- Derive the vault identity from `identity_hash` with the same formula and prefix on the payer side.
