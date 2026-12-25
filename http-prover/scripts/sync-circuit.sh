#!/bin/sh
# Copy compiled circuit artifacts from ../circuit into ./circuit.
#   Always: version.json and, when built, the Sunspot artifact handlepay_identity.sunspot.json
#           (compiled with the Noir release Sunspot reads), which noir_js executes for witnesses
#           and sunspotd compiles into the constraint system at startup.
#   --all:  also copy the main handlepay_identity.json ACIR (and the legacy Barretenberg vk when
#           a rebuilt one is present). The Barretenberg vk is unused on Stellar; its sha256 is
#           pinned by version.json for artifact integrity.
# Every synced artifact is checked against version.json and the script fails on a mismatch.
set -e
cd "$(dirname "$0")/.."
all=0
for arg in "$@"; do
  case "$arg" in
    --all) all=1 ;;
    *) echo "usage: $0 [--all]" >&2; exit 2 ;;
  esac
done
mkdir -p circuit
cp ../circuit/version.json circuit/version.json
if [ "$all" = 1 ]; then
  cp ../circuit/target/handlepay_identity.json circuit/handlepay_identity.json.new
  if [ -f ../circuit/target/proof_email/vk ]; then
    cp ../circuit/target/proof_email/vk circuit/vk.new
  fi
else
  echo "legacy circuit artifact and vk left as committed (pass --all to sync them)"
fi
if [ -f ../circuit/target/sunspot/handlepay_identity.json ]; then
  cp ../circuit/target/sunspot/handlepay_identity.json circuit/handlepay_identity.sunspot.json
else
  echo "no Sunspot ACIR at ../circuit/target/sunspot/handlepay_identity.json (circuit/scripts/sunspot-build.sh); Stellar artifact not synced" >&2
fi
ALL_SYNCED="$all" python3 - <<'PY2'
import gzip, hashlib, json, os, re, sys
version = json.load(open('circuit/version.json'))
failed = []
def circuit_hash(path):
    m = re.search(r'"hash"\s*:\s*"?(\d+)"?', open(path).read())
    return m.group(1) if m else None
def check(what, actual, expected):
    if actual != expected:
        failed.append(f"{what}: {actual}, but version.json pins {expected} for circuit version {version['circuitVersion']}")
def strip(src, dst, extra):
    d = json.load(open(src))
    slim = {k: d[k] for k in ('noir_version', 'hash', 'abi', 'bytecode')}
    slim.update(extra)
    raw = json.dumps(slim, separators=(',', ':')).encode()
    gz = gzip.compress(raw, 9)
    with open(dst, 'wb') as f:
        f.write(gz)
    print(f"{dst}: {len(raw) / 1048576:.1f} MB stripped -> {len(gz) / 1048576:.1f} MB gzipped ({d['noir_version']})")
if os.environ.get('ALL_SYNCED') == '1':
    check('circuit hash', circuit_hash('circuit/handlepay_identity.json.new'), version['circuitHash'])
    has_new_vk = os.path.exists('circuit/vk.new')
    if has_new_vk:
        check('legacy vk sha256', '0x' + hashlib.sha256(open('circuit/vk.new', 'rb').read()).hexdigest(), version['vkSha256'])
    check('legacy vk sha256', '0x' + hashlib.sha256(open('circuit/vk', 'rb').read()).hexdigest(), version['vkSha256'])
    if failed:
        os.remove('circuit/handlepay_identity.json.new')
        if has_new_vk: os.remove('circuit/vk.new')
    else:
        os.replace('circuit/handlepay_identity.json.new', 'circuit/handlepay_identity.json')
        if has_new_vk: os.replace('circuit/vk.new', 'circuit/vk')
        strip('circuit/handlepay_identity.json', 'circuit/handlepay_identity.json.gz', {})
else:
    committed = gzip.open('circuit/handlepay_identity.json.gz').read().decode()
    check('committed circuit hash', re.search(r'"hash"\s*:\s*"?(\d+)"?', committed).group(1), version['circuitHash'])
if os.path.exists('circuit/handlepay_identity.sunspot.json'):
    check('Sunspot circuit hash', circuit_hash('circuit/handlepay_identity.sunspot.json'), version['sunspotCircuitHash'])
    if not failed:
        strip('circuit/handlepay_identity.sunspot.json', 'circuit/handlepay_identity.sunspot.json.gz', {'debug_symbols': '', 'file_map': {}})
if failed:
    print("sync refused, the artifacts do not match version.json:", file=sys.stderr)
    for f in failed:
        print("  " + f, file=sys.stderr)
    sys.exit(1)
PY2
echo "synced circuit artifacts"
