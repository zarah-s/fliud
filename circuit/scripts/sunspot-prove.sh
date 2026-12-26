#!/usr/bin/env bash
# Make one Sunspot/Groth16 proof with an environment's proving key and check it against its
# verifier, then print a JSON attestation the prover signs.
#
# It reads the witness values from a Prover.toml (the shape scripts/gen_prover.py writes), executes
# the canonical Sunspot ACIR through @noir-lang/noir_js to produce a witness, then runs
# `sunspot prove` + `sunspot verify`. Needs `source .tools/env.sh` and the environment built by
# scripts/sunspot-build.sh (the .ccs/.pk/.vk).
#
# Defaults build the sample token (test/fixtures) as an email proof for the linked test address
# with its linked Stellar wallet.
#
# Usage:
#   sunspot-prove.sh sandbox [--name NAME] [--jwt FILE --pubkey FILE --type TYPE --value VALUE [--wallet G...]]
#   sunspot-prove.sh sandbox          # sample-token demo (needs test/fixtures)

set -euo pipefail

usage() { sed -n '2,17p' "$0"; exit 2; }
ENVIRONMENT=${1:-}
case "$ENVIRONMENT" in sandbox|production) ;; *) usage ;; esac
shift

CIRCUIT=$(cd "$(dirname "$0")/.." && pwd)
NAME=fliud_identity
OUT=$CIRCUIT/target/sunspot
ENV_OUT=$OUT/$ENVIRONMENT
STAGE=${FLIUD_TOOLS_DIR:-$CIRCUIT/../.tools}/stage/$NAME
PROOF_NAME=sample-proof
JWT_FILE=$CIRCUIT/test/fixtures/sample_token.jwt
PUBKEY=$CIRCUIT/test/fixtures/test_es256_public.pem
TYPE=email
VALUE=test-9988@privy.io
WALLET=GCRWK2JRTLTWT5L6H7V3XBBZLQVQXXAM455MUN3KLPF4VN5JKQVIW2MR
while [ $# -gt 0 ]; do
  case "$1" in
    --name) PROOF_NAME=$2; shift 2 ;;
    --jwt) JWT_FILE=$2; shift 2 ;;
    --pubkey) PUBKEY=$2; shift 2 ;;
    --type) TYPE=$2; shift 2 ;;
    --value) VALUE=$2; shift 2 ;;
    --wallet) WALLET=$2; shift 2 ;;
    *) usage ;;
  esac
done
: "${NARGO_SUNSPOT:?source .tools/env.sh first}"
: "${SUNSPOT_BIN:?source .tools/env.sh first}"
for f in "$OUT/$NAME.json" "$OUT/$NAME.ccs" "$ENV_OUT/$NAME.pk" "$ENV_OUT/$NAME.vk" "$STAGE/Nargo.toml"; do
  [ -e "$f" ] || { echo "missing $f: run sunspot-build.sh $ENVIRONMENT first" >&2; exit 1; }
done

PROOFS=$ENV_OUT/proofs
mkdir -p "$PROOFS"

# 1. Witness inputs from the token, then the execution witness against the canonical ACIR.
# nargo recompilation is not byte-identical for the same source, so execute with @noir-lang/noir_js
# against the canonical ACIR built by sunspot-build.sh (OUT/$NAME.json), not a recompiled artifact.
prover=Prover_$PROOF_NAME
gen_out=$(python3 "$CIRCUIT/scripts/gen_prover.py" --jwt "$(tr -d '\r\n' < "$JWT_FILE")" --pubkey "$PUBKEY" \
  --type "$TYPE" --value "$VALUE" ${WALLET:+--wallet "$WALLET"} -o "$STAGE/$prover.toml")
echo "$gen_out" | grep -E "identity_hash |wallet_hash |iat " || true
identity_hash=$(echo "$gen_out" | sed -n 's/^ *identity_hash *= *//p' | head -1)
wallet_hash=$(echo "$gen_out" | sed -n 's/^ *wallet_hash *= *//p' | head -1)
iat=$(echo "$gen_out" | sed -n 's/^ *iat *= *//p' | head -1)
NOIR_JS="${NOIR_JS_ENTRY:-$CIRCUIT/../zk-prover/node_modules/@noir-lang/noir_js}"
if [ ! -e "$NOIR_JS" ]; then
  echo "missing @noir-lang/noir_js at $NOIR_JS (set NOIR_JS_ENTRY or run yarn in zk-prover)" >&2
  exit 1
fi
node "$CIRCUIT/scripts/execute-witness.mjs" "$OUT/$NAME.json" "$STAGE/$prover.toml" "$PROOFS/$PROOF_NAME.witness.gz" "$NOIR_JS" >/dev/null
rm -f "$STAGE/$prover.toml"

# 2. Prove, then verify. Sunspot names its outputs after the CCS, so prove against a per-proof link.
work=$(mktemp -d)
ln -s "$OUT/$NAME.ccs" "$work/$PROOF_NAME.ccs"
"$SUNSPOT_BIN" prove "$OUT/$NAME.json" "$PROOFS/$PROOF_NAME.witness.gz" "$work/$PROOF_NAME.ccs" "$ENV_OUT/$NAME.pk"
mv "$work/$PROOF_NAME.proof" "$PROOFS/$PROOF_NAME.proof"
mv "$work/$PROOF_NAME.pw" "$PROOFS/$PROOF_NAME.pw"
rm -rf "$work"
"$SUNSPOT_BIN" verify "$ENV_OUT/$NAME.vk" "$PROOFS/$PROOF_NAME.proof" "$PROOFS/$PROOF_NAME.pw"

# 3. The verifier call's inputs, as the ZK prover's attestation carries them.
python3 - "$PROOFS/$PROOF_NAME" "$ENVIRONMENT" "$TYPE" "$WALLET" "$identity_hash" "$wallet_hash" "$iat" "$ENV_OUT/$NAME.vk" "$CIRCUIT/version.json" <<'EOF'
import base64, hashlib, json, sys
base, env, typ, wallet, identity_hash, wallet_hash, iat, vk, version_path = sys.argv[1:]
circuit_version = json.load(open(version_path))["circuitVersion"]
proof = open(base + ".proof", "rb").read()
pw = open(base + ".pw", "rb").read()
doc = {
    "network": "stellar",
    "environment": env,
    "circuitVersion": circuit_version,
    "identityType": typ,
    "wallet": wallet or None,
    "identityHash": identity_hash or None,
    "walletHash": wallet_hash or None,
    "iat": int(iat) if iat else None,
    "vkHash": "0x" + hashlib.sha256(open(vk, "rb").read()).hexdigest(),
    "proof": base64.b64encode(proof).decode(),
    "publicWitness": base64.b64encode(pw).decode(),
    "publicInputs": base64.b64encode(pw).decode(),
    "proofPayload": base64.b64encode(proof + pw).decode(),
}
json.dump(doc, open(base + ".json", "w"), indent=2)
print(f"proof {len(proof)} bytes, public witness {len(pw)} bytes -> {base}.json")
EOF
