# Proof path

The Soroban verifier checks Sunspot/gnark Groth16 proofs over BN254 directly. The prover must be
called with `network: 'solana'` so it emits a raw 388-byte proof plus the serialized public witness;
the EVM `http-prover/circuit/vk` is a Barretenberg/UltraHonk key and is not used on Stellar.

The circuit is unchanged. Reuse `p2id.identity.v1`, the copied circuit version 2 artifacts, and the
same 11 public inputs. A circuit change is a new version with a new CCS hash, proving key, verifying
key, and `stellar/contracts/handlepay-verifier/src/verifying_key.rs`.

## Artifacts

`circuit/version.json` pins Sunspot CCS hash `3cb84d345426f67ec493023530c26678600f8de98ca9bb75f091a118f6c37604`
with `6_364_853` constraints. The pinned `sunspot` binary at
`/Users/victorsamuel/Documents/other/p2id/.tools/sunspot/go/sunspot` reproduces that CCS hash. The
system `sunspot` does not and must not be used.

A local single-party setup was used only to generate a development key and valid fixture:

- `pvium_identity.vk`: 1680 bytes, sha256 `3b5b099e5043a5c26a0fec89daae061dcefd771d2aaf71b93053cae1e43b59cc`
- `pvium_identity.proof`: 388 bytes, sha256 `7404ae7e349516e45fb359f119aa533eeebb74989d9d2eb1c95e80de0a7e895e`
- `pvium_identity.pw`: 364 bytes, sha256 `538f454758141a0cf70784ef183843383e5312a05daa383b20e48768a375ec3c`

Production requires a ceremony-generated key and a circuit-version hash recorded in the prover,
SDK, and contract. The current embedded key is development-only.

## Byte layouts

The proof is gnark's uncompressed raw encoding, big-endian:

| Offset | Length | Field |
| ---: | ---: | --- |
| 0 | 64 | `Ar`, G1 |
| 64 | 128 | `Bs`, G2 |
| 192 | 64 | `Krs`, G1 |
| 256 | 4 | commitment count, currently 1 |
| 260 | 64 | Pedersen commitment, G1 |
| 324 | 64 | commitment proof of knowledge, G1 |

The public witness has a 12-byte header (`u32` count, `u64` count, big-endian) followed by 11
32-byte big-endian field elements. Coordinates and hashes are split into 128-bit halves because a
256-bit value does not fit in one BN254 scalar field:

| Index | Field |
| ---: | --- |
| 2/3 | signer public key X high/low |
| 4/5 | signer public key Y high/low |
| 6 | `iat` |
| 7/8 | `identity_hash` high/low |
| 9/10 | `wallet_hash` high/low |

The verifying key has 13 `IC` points: `IC[0]` for the constant one, 11 for the circuit public
inputs, and one for the commitment. It also carries one Pedersen key (`G`, `G^(-sigma)`) and an
empty `publicAndCommitmentCommitted` entry for that commitment.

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
