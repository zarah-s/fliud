# Proof path

The Soroban verifier checks Sunspot/gnark Groth16 proofs over BN254 directly. The prover must be
called with `network: 'stellar'` so it emits a raw 388-byte proof plus the serialized public witness;
the `zk-prover/circuit/vk` Barretenberg key is legacy circuit-artifact material and is not used by the Soroban verifier.

Version 5 pins wallet handling for this deployment: the reserved `wallet` public input is forced to zero
and wallet identities must be valid `G...` addresses. It uses the `fliud.identity.v1` hash domain
and the same 11 public inputs. A circuit change is a new version with a new CCS hash, proving key,
verifying key, and `stellar/contracts/fliud-verifier/src/verifying_key.rs`.

The identity hash domain prefix is `fliud.identity.v1` and must match across circuit, prover, frontend, and contracts.

Version 5 changes the hash domain from earlier versions, so it produces different identity and
wallet hashes. Deposits created with an earlier version or deployment remain claimable only through
that deployment or an explicit migration; do not point a v5 client at old contracts or artifacts.
The testnet deployment in `deployments/testnet.json` uses this v5 circuit and its new contract IDs.

## Artifacts

`circuit/version.json` pins the Sunspot CCS hash and constraint count. Use the pinned `sunspot` binary
that reproduces that CCS hash; a mismatched `sunspot` binary must not be used.

A local single-party setup was used only to generate a development key and valid fixture:

- `fliud_identity.vk`: 1680 bytes, sha256 `0x5cd6e6d2e8cea6e29dad55994aa1e91c634f91db8e96dcac0f0a83e136a890b6` (pinned as `sunspotVkSha256` in `circuit/version.json`)
- `fliud_identity.ccs`: sha256 `0xd25ea5139af7c4f5c75f28c584523184f0f6d4b5463c395231e6814d4c9e050c`
- `sample-proof.proof` (sample fixture): 388 bytes, sha256 `52b1bc50a62aa252a41644c365d2e7dfc0edd2ab9d76ef51bda7db4dbed40c90`
- `sample-proof.pw` (sample fixture): 364 bytes, sha256 `e74d39719e152a38c5b599cc5df3ba1bd0bd5a2bd0c1b50a79c9056de328fba5`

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

The Soroban implementation lives in `stellar/contracts/fliud-verifier/src/lib.rs`; the key
constants are generated into `stellar/contracts/fliud-verifier/src/verifying_key.rs`. The
contract enforces field canonicality, half-width public inputs, layout lengths, point validity via
the host BN254 host functions, and both pairing checks before returning a decoded `Attestation`.

The focused Rust test uses the development proof/witness fixture and asserts the returned signer
key, identity hash, wallet hash, and `iat`. It also covers wrong lengths and a tampered proof.
