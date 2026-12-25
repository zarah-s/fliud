#!/usr/bin/env bash
# Deploy HandlePay contracts to a Soroban network and wire them together.
#
# Usage:
#   stellar/scripts/deploy-testnet.sh --source <identity> [--network testnet] \
#     [--identity-type <n>]... [--identity-types <n,n,...>] [--fee-bps 50] \
#     [--bulk-fee-bps 10] [--fee-recipient G...] \
#     [--signer-key <128 hex chars>]...
#
# Each vault instance is initialized for a single identity_type; pass one or more types
# (for example --identity-types 0,1,...,12) to deploy the shared verifier/router/policy and
# one registered vault per type, then set VITE_VAULT_<TYPE>_ID in the frontend.
# --signer-key is the uncompressed Privy P-256 public key x || y as 128 hex chars. It may be
# repeated to allow every key in the Privy app JWKS.
#
# `--source` is any Stellar CLI identity (e.g. a named account in ~/.config/stellar/).
# Prerequisites: `stellar contract build`, a funded source account, and the Stellar CLI.
#
# Deploy order breaks the router/policy/vault address cycle:
#   router WASM (uninitialized) -> policy -> vaults -> router initialize.
# Re-running creates new contracts and a new deployment.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WASM=$ROOT/stellar/target/wasm32v1-none/release
SOURCE=
NETWORK=testnet
IDENTITY_TYPES=
FEE_BPS=50
BULK_FEE_BPS=10
FEE_RECIPIENT=
SIGNER_KEYS=

while [ $# -gt 0 ]; do
  case "$1" in
    --source) SOURCE=$2; shift 2 ;;
    --network) NETWORK=$2; shift 2 ;;
    --identity-type) IDENTITY_TYPES="${IDENTITY_TYPES:+$IDENTITY_TYPES,}$2"; shift 2 ;;
    --identity-types) IDENTITY_TYPES="${IDENTITY_TYPES:+$IDENTITY_TYPES,}$2"; shift 2 ;;
    --fee-bps) FEE_BPS=$2; shift 2 ;;
    --bulk-fee-bps) BULK_FEE_BPS=$2; shift 2 ;;
    --fee-recipient) FEE_RECIPIENT=$2; shift 2 ;;
    --signer-key) SIGNER_KEYS="${SIGNER_KEYS:+$SIGNER_KEYS }$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
: "${SOURCE:?--source is required}"
SOURCE_ADDRESS=$(stellar keys address "$SOURCE")
FEE_RECIPIENT=${FEE_RECIPIENT:-$SOURCE_ADDRESS}
IDENTITY_TYPES=${IDENTITY_TYPES:-0}
IFS=',' read -r -a TYPES <<< "$IDENTITY_TYPES"
TYPE_NAMES=(email phone google_oauth twitter_oauth discord_oauth github_oauth linkedin_oauth apple_oauth telegram tiktok_oauth instagram_oauth farcaster wallet)
for i in "${!TYPES[@]}"; do
  t=${TYPES[$i]}
  case "$t" in
    ''|*[!0-9]*) echo "identity type must be an integer 0..12: $t" >&2; exit 2 ;;
  esac
  if [ "$t" -lt 0 ] || [ "$t" -gt 12 ]; then
    echo "identity type must be 0..12: $t" >&2
    exit 2
  fi
  for ((j = 0; j < i; j++)); do
    if [ "${TYPES[$j]}" = "$t" ]; then
      echo "duplicate identity type: $t" >&2
      exit 2
    fi
  done
done
for name in handlepay_verifier handlepay_policy handlepay_router handlepay_vault handlepay_batch; do
  [ -f "$WASM/$name.wasm" ] || { echo "missing $WASM/$name.wasm; run 'stellar contract build' first" >&2; exit 1; }
done

upper() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]'; }

invoke() {
  local id=$1; shift
  stellar contract invoke --id "$id" --source-account "$SOURCE" --network "$NETWORK" -- "$@"
}
deploy() {
  local name=$1
  local alias=$2
  echo "Deploying $name ($alias)..." >&2
  stellar contract deploy \
    --wasm "$WASM/$name.wasm" \
    --source-account "$SOURCE" \
    --network "$NETWORK" \
    --alias "$alias"
}

VERIFIER=$(deploy handlepay_verifier "handlepay_verifier_${NETWORK}")
ROUTER=$(deploy handlepay_router "handlepay_router_${NETWORK}")
POLICY=$(deploy handlepay_policy "handlepay_policy_${NETWORK}")
BATCH=$(deploy handlepay_batch "handlepay_batch_${NETWORK}")
VAULT_IDS=()
for i in "${!TYPES[@]}"; do
  t=${TYPES[$i]}
  VAULT_IDS[$i]=$(deploy handlepay_vault "handlepay_vault_${t}_${NETWORK}")
done

echo "Initializing policy..." >&2
invoke "$POLICY" initialize --authority "$SOURCE_ADDRESS" --router "$ROUTER" --fee-bps "$FEE_BPS"
for i in "${!TYPES[@]}"; do
  t=${TYPES[$i]}
  echo "Initializing vault (identity_type=$t)..." >&2
  invoke "${VAULT_IDS[$i]}" initialize --authority "$SOURCE_ADDRESS" --router "$ROUTER" --factory "$ROUTER" --identity-type "$t"
done
echo "Initializing router..." >&2
invoke "$ROUTER" initialize --authority "$SOURCE_ADDRESS" --vault-implementation "${VAULT_IDS[0]}" --policy "$POLICY" --default-verifier "$VERIFIER"
for i in "${!TYPES[@]}"; do
  if [ "$i" -eq 0 ]; then continue; fi
  t=${TYPES[$i]}
  echo "Registering vault (identity_type=$t)..." >&2
  invoke "$ROUTER" set_vault --vault "${VAULT_IDS[$i]}" --allowed true
done
echo "Initializing batch..." >&2
invoke "$BATCH" initialize --authority "$SOURCE_ADDRESS" --router "$ROUTER" --fee-recipient "$FEE_RECIPIENT" --bulk-fee-bps "$BULK_FEE_BPS"

for key in $SIGNER_KEYS; do
  echo "Allowing Privy signer key ${key:0:8}..." >&2
  invoke "$ROUTER" set_signer_key --verifier "$VERIFIER" --signer-key "$key" --allowed true
done

cat <<EOF

Deployed on $NETWORK:
  AUTHORITY=$SOURCE_ADDRESS
  VERIFIER=$VERIFIER
  ROUTER=$ROUTER
  POLICY=$POLICY
  BATCH=$BATCH
EOF
for i in "${!TYPES[@]}"; do
  t=${TYPES[$i]}
  echo "  VAULT_${t}_$(upper "${TYPE_NAMES[$t]}")=${VAULT_IDS[$i]}"
done
cat <<EOF

Set in frontend/.env:
  VITE_STELLAR_NETWORK=$NETWORK
  VITE_VAULT_ID=${VAULT_IDS[0]}                 # fallback vault
EOF
for i in "${!TYPES[@]}"; do
  t=${TYPES[$i]}
  echo "  VITE_VAULT_$(upper "${TYPE_NAMES[$t]}")_ID=${VAULT_IDS[$i]}"
done
cat <<EOF
  VITE_ROUTER_ID=$ROUTER
  VITE_VERIFIER_ID=$VERIFIER
  VITE_BATCH_ID=$BATCH
  VITE_XLM_SAC_ID=<native XLM Stellar Asset Contract ID>

Set in backend/.env:
  ROUTER_ID=$ROUTER
  BATCH_ID=$BATCH
  RPC_SOURCE_ACCOUNT=<funded G... account for read-only simulations>
  PROVER_URL=<http-prover URL>
  PROVER_AUTH_TOKEN=<http-prover AUTH_TOKEN>
  PRIVY_APP_ID / PRIVY_APP_SECRET / DATABASE_URL

The browser talks only to the wallet backend; never put PROVER_AUTH_TOKEN in frontend
environment variables. See docs/DEPLOY.md.

The verifier embeds the Groth16 key generated for the pinned circuit version
(circuit/version.json). The router allows only the Privy P-256 keys registered with
set_signer_key; claims cannot succeed until the active Privy key is registered.
EOF
