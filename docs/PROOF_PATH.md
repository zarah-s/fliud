# Proof path

The Soroban verifier checks Sunspot/gnark Groth16 proofs over BN254 directly. The prover must be
called with `network: 'stellar'` so it emits a raw 388-byte proof plus the serialized public witness;
the `http-prover/circuit/vk` Barretenberg key is legacy circuit-artifact material and is not used on Stellar.

Version 4 is Stellar-only: the reserved `wallet` public input is forced to zero and wallet
identities must be valid Stellar `G...` strkeys. It uses the `handlepay.identity.v1` hash domain
and the same 11 public inputs. A circuit change is a new version with a new CCS hash, proving key,
verifying key, and `stellar/contracts/handlepay-verifier/src/verifying_key.rs`.

The identity hash domain prefix is `handlepay.identity.v1` and must match across circuit, prover, frontend, and contracts.

Version 4 produces different identity and wallet hashes from version 3. Any deposits created with a
version 3 deployment must remain claimable through that deployment or have an explicit migration;
do not point a v4 client at v3 contracts/artifacts. The roadmap currently has no testnet deployment,
so this version bump should happen before the first deployment.

## Artifacts

`circuit/version.json` pins the Sunspot CCS hash and constraint count. Use the pinned `sunspot` binary
that reproduces that CCS hash; a mismatched `sunspot` binary must not be used.

A local single-party setup was used only to generate a development key and valid fixture:

- `handlepay_identity.vk`: 1680 bytes, sha256 `0x648ac5a788d8bbaff726e7a46385abcea498bb201e2ffcdc34d019a13f3f337f` (pinned as `sunspotVkSha256` in `circuit/version.json`)
- `handlepay_identity.ccs`: sha256 `0xe66cf1d74390db3bfbc0fbea16ff4776cec775af031937aae9d7afb0a7e1c47d`
- `handlepay_identity.proof` (sample fixture): 388 bytes, sha256 `174364d05774f3f1d99e1be2279979f17df3ec61623bbc4495bdfddfeeda0352`
- `handlepay_identity.pw` (sample fixture): 364 bytes, sha256 `c6ad97f0b72d335d94d948f9426d1db75ee7dd63026f2dfa13e354bd416fbabf`

Production requires a ceremony-generated key and a circuit-version hash recorded in the prover,
SDK, and contract. The current embedded key is development-only.

## Byte layouts

The proof is gnark's uncompressed raw encoding, big-endian:

| Offset | Length | Field                             |
| -----: | -----: | --------------------------------- |
|      0 |     64 | `Ar`, G1                          |
|     64 |    128 | `Bs`, G2                          |
|    192 |     64 | `Krs`, G1                         |
|    256 |      4 | commitment count, currently 1     |
|    260 |     64 | Pedersen commitment, G1           |
|    324 |     64 | commitment proof of knowledge, G1 |

The public witness has a 12-byte header (`u32` count, `u64` count, big-endian) followed by 11
32-byte big-endian field elements. Coordinates and hashes are split into 128-bit halves because a
256-bit value does not fit in one BN254 scalar field:

| Index | Field                        |
| ----: | ---------------------------- |
|   2/3 | signer public key X high/low |
|   4/5 | signer public key Y high/low |
|     6 | `iat`                        |
|   7/8 | `identity_hash` high/low     |
|  9/10 | `wallet_hash` high/low       |

The verifying key has 13 `IC` points: `IC[0]` for the constant one, 11 for the circuit public
inputs, and one for the commitment. It also carries one Pedersen key (`G`, `G^(-sigma)`) and an
empty `publicAndCommitmentCommitted` entry for that commitment. In gnark v0.16.4's raw VK encoding,
the Pedersen key writes `G` first and `G^(-sigma)` second; `circuit/scripts/vk-to-soroban.py`
maps them to `PEDERSEN_G` and `PEDERSEN_G_SIGMA` respectively, which the Soroban verifier pairs as
`e(commitment, PEDERSEN_G_SIGMA) * e(commitmentPok, PEDERSEN_G) = 1`.

## Verification

The circuit uses one BSB22 Pedersen commitment. Its public scalar is
`hash_to_fr(commitment_bytes, 'bsb22-commitment')`, using gnark's SHA-256 `expand_message_xmd`
to Fr. The Groth16 statement is:

```text
kx = IC[0] + sum(public_input[i] * IC[i+1]) + commitment
e(Ar, Bs) * e(-alpha, beta) * e(kx, -gamma) * e(Krs, -delta) = 1
```

The commitment proof of knowledge is:

```text
e(commitment, G^(-sigma)) * e(commitmentPok, G) = 1
```

The Soroban implementation lives in `stellar/contracts/handlepay-verifier/src/lib.rs`; the key
constants are generated into `stellar/contracts/handlepay-verifier/src/verifying_key.rs`. The
contract enforces field canonicality, half-width public inputs, layout lengths, point validity via
the host BN254 host functions, and both pairing checks before returning a decoded `Attestation`.

The focused Rust test uses the development proof/witness fixture and asserts the returned signer
key, identity hash, wallet hash, and `iat`. It also covers wrong lengths and a tampered proof.
