#!/bin/sh
# End-to-end circuit test: build a witness from the real sample token, solve the circuit, and
# check the public outputs match what the witness generator predicts. Runs several identity /
# Stellar wallet combinations. Requires nargo on PATH.
# Usage: sh test/e2e.sh   (from circuit/)
set -e
cd "$(dirname "$0")/.."
F=test/fixtures
W1=GCRWK2JRTLTWT5L6H7V3XBBZLQVQXXAM455MUN3KLPF4VN5JKQVIW2MR
W2=GBQA5BHKSNSCC74YNPUPBGDQQGREXHPLI2HWH3ECE3H44P7FYZCGJINM
W3=GD3FY4HKO34Y3FKWSRTVMWNHHVJH3N3LDNKRCG26LPFQC6XUTFAXTI4V

check() { # $1 label, $2 expected substring, $3 haystack
  if echo "$3" | grep -q -- "$2"; then echo "  ok   $1"; else echo "  FAIL $1: expected $2"; echo "$3"; exit 1; fi
}

# Compare the decimal Field values nargo prints in `Circuit output: Struct({...})` against the
# hex outputs gen_prover.py predicts.
compare_outputs() { # $1 expected text, $2 nargo output
  python3 - "$1" "$2" <<'PY'
import re, sys
expected, actual = sys.argv[1], sys.argv[2]
assert 'successfully solved' in actual, actual[-1200:]
m = re.search(r'Circuit output: Struct\(\{([^}]*)\}\)', actual)
assert m, 'no Circuit output line in: ' + actual[-1200:]
got = {k: int(v) for k, v in re.findall(r'"(\w+)": Field\((\d+)\)', m.group(1))}
def hexval(name):
    h = re.search(rf'^\s*{name}\s*=\s*0x([0-9a-f]+)', expected, re.M)
    return int(h.group(1), 16) if h else None
def halves(name):
    h = re.search(rf'^\s*{name}_hi/lo\s*=\s*0x([0-9a-f]+)\s*/\s*0x([0-9a-f]+)', expected, re.M)
    return (int(h.group(1), 16), int(h.group(2), 16)) if h else (0, 0)
def check(name, want):
    if want is None:
        print(f'  SKIP {name} (not in expected output)')
        return
    if got.get(name) != want:
        print(f'  FAIL {name}: expected {want}, got {got.get(name)}')
        sys.exit(1)
    print(f'  ok   {name}')
for key in ('signer_x', 'signer_y', 'identity_hash', 'wallet_hash'):
    hi, lo = halves(key)
    check(key + '_hi', hi)
    check(key + '_lo', lo)
check('iat', int(re.search(r'^\s*iat\s*=\s*(\d+)', expected, re.M).group(1)))
PY
}

run_case() { # $1 label, $2 type, $3 value, $4 wallet (or "" for none)
  echo "case: $1"
  if [ -n "$4" ]; then W="--wallet $4"; else W=""; fi
  EXPECTED=$(python3 scripts/gen_prover.py \
    --jwt "$(cat $F/sample_token.jwt)" --pubkey $F/test_es256_public.pem \
    --type "$2" --value "$3" $W -o Prover.toml)
  ACTUAL=$(nargo execute e2e_witness 2>&1)
  compare_outputs "$EXPECTED" "$ACTUAL"
}

run_case "email + Stellar wallet 1/3"    email        test-9988@privy.io "$W1"
run_case "github + Stellar wallet 2/3"   github_oauth dephizee          "$W2"
run_case "github + Stellar wallet 3/3"   github_oauth dephizee          "$W3"
run_case "email, wallet slot empty"      email        test-9988@privy.io ""
run_case "Stellar wallet as the identity" wallet      "$W3"              "$W1"

# Replace the reserved public `wallet` input in Prover.toml. Written without `sed -i`, whose
# syntax differs between GNU (Linux CI) and BSD (macOS).
set_wallet() {
  sed "s/^wallet = .*/wallet = \"$1\"/" Prover.toml > Prover.toml.tmp && mv Prover.toml.tmp Prover.toml
}

# Negative: the reserved public `wallet` input must be zero on Stellar.
echo "case: non-zero reserved wallet input (must fail)"
python3 scripts/gen_prover.py --jwt "$(cat $F/sample_token.jwt)" --pubkey $F/test_es256_public.pem \
  --type email --value test-9988@privy.io --wallet "$W1" -o Prover.toml >/dev/null
set_wallet '1'
if nargo execute e2e_witness >/dev/null 2>&1; then echo "  FAIL: non-zero wallet input was accepted"; exit 1; else echo "  ok   rejected"; fi
echo "all e2e cases passed"
