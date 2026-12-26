# Privy verification checklist (Fliud)

This checklist verifies a Privy identity token and the prover configuration before a claim is accepted. It uses copy-paste commands that do not expose secrets. Do not paste real tokens into shared logs; use local shell variables.

## 1) Find the Privy app ID and JWKS URL

In the Privy dashboard:

1. Open the app used by Fliud.
2. Copy the **App ID** from app settings.
3. Build the JWKS URL in this format:

```text
https://auth.privy.io/api/v1/apps/<APP_ID>/jwks.json
```

Confirm the prover is configured to trust that JWKS URL:

```sh
cd zk-prover
grep '^PRIVY_JWKS_URL=' .env
```

For local development only, `PRIVY_PUBLIC_KEY_PEM_FILE` may point to a test key. Real Privy tokens should be verified with `PRIVY_JWKS_URL`.

## 2) Inspect the JWT shape (no secret values logged)

Store the token in a local shell variable (do not echo it):

```sh
read -s PRIVY_JWT
export PRIVY_JWT
echo
```

Decode the three JWT segments locally:

```sh
node --input-type=module -e '
const jwt = process.env.PRIVY_JWT;
const [h, p] = jwt.split(".");
for (const [name, part] of [["header", h], ["payload", p]]) {
  const json = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  console.log(name, JSON.stringify({
    alg: json.alg,
    kid: json.kid,
    iss: json.iss,
    aud: json.aud,
    iat: json.iat,
    exp: json.exp,
    linked_accounts: Array.isArray(json.linked_accounts)
      ? json.linked_accounts.map((a) => ({ type: a.type, address: a.address, subject: a.subject }))
      : undefined,
  }));
}
'
```

Check:

- `alg` is `ES256`.
- `kid` is present and matches a key in the JWKS.
- `iat` and `exp` are present and `exp` is in the future.
- `iss` and `aud` match the expected Privy app values for this environment.
- The requested `linked_accounts` entry exists.
- The wallet entry is exact: `type` is `wallet` and `address` is the full `G...` wallet address string expected by the claim.

## 3) Confirm the JWKS contains the signing key

Fetch the JWKS and list key ids only:

```sh
curl -sS "https://auth.privy.io/api/v1/apps/<APP_ID>/jwks.json" \
  | node --input-type=module -e '
const jwks = JSON.parse(await new Response(process.stdin).text());
console.log(jwks.keys.map((k) => ({ kid: k.kid, kty: k.kty, crv: k.crv, alg: k.alg })));
'
```

The token's `kid` must correspond to a P-256 (`EC`, `P-256`) key.

## 4) Verify the ES256 signature against JWKS

Fetch the app's JWKS into a shell variable for this and the next step, then verify the ES256 signature locally using Node's `crypto` (no secret is printed):

```sh
export PRIVY_JWKS_JSON="$(curl -sS "https://auth.privy.io/api/v1/apps/<APP_ID>/jwks.json")"

node --input-type=module -e '
import { createPublicKey, verify } from "node:crypto";

const jwt = process.env.PRIVY_JWT;
const jwks = JSON.parse(process.env.PRIVY_JWKS_JSON);
const [h, p, s] = jwt.split(".");
const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
if (header.alg !== "ES256") throw new Error(`unexpected alg: ${header.alg}`);

const jwk = jwks.keys.find((k) => k.kid === header.kid);
if (!jwk) throw new Error(`kid not found in JWKS: ${header.kid}`);

const key = createPublicKey({ key: jwk, format: "jwk" });
const ok = verify(
  "sha256",
  Buffer.from(`${h}.${p}`),
  { key, dsaEncoding: "ieee-p1363" },
  Buffer.from(s, "base64url"),
);
console.log(ok ? "signature: OK" : "signature: INVALID");
process.exit(ok ? 0 : 1);
'
```

Expected output:

```text
signature: OK
```

## 5) Derive the on-chain allowed signer key (raw P-256 x||y)

The Fliud router's signer-key allowlist expects the Privy signer public key as raw uncompressed P-256 bytes without the `0x04` prefix: `x || y` (64 bytes). Set `export PRIVY_KID=<kid>` first to select a specific key; otherwise the first P-256 key is used.

```sh
node --input-type=module -e '
import { createPublicKey } from "node:crypto";
const jwks = JSON.parse(process.env.PRIVY_JWKS_JSON);
const kid = process.env.PRIVY_KID;
const jwk = kid ? jwks.keys.find((k) => k.kid === kid) : jwks.keys.find((k) => k.kty === "EC" && k.crv === "P-256");
if (!jwk) throw new Error("no matching P-256 key");
const key = createPublicKey({ key: jwk, format: "jwk" });
const spki = key.export({ format: "der", type: "spki" });
const raw = spki.subarray(spki.length - 65); // uncompressed point: 04 || x || y
if (raw[0] !== 0x04 || raw.length !== 65) throw new Error("unexpected SPKI shape");
const xy = raw.subarray(1);
console.log(JSON.stringify({
  kid: jwk.kid,
  xHex: xy.subarray(0, 32).toString("hex"),
  yHex: xy.subarray(32).toString("hex"),
  signerKeyHex: xy.toString("hex"),
  signerKeyBytes: xy.length,
}));
'
```

Check:

- `signerKeyBytes` is `64`.
- `signerKeyHex` is 128 hex chars (64 bytes) and equals `xHex || yHex`.
- This is the key registered in the Fliud router's signer-key allowlist for the target verifier (`router.set_signer_key(verifier, signerKeyBytes, true)`).

## 6) Prover/runtime checks

```sh
cd zk-prover
grep -E '^(PRIVY_JWKS_URL|PRIVY_PUBLIC_KEY_PEM_FILE|CIRCUIT_JSON|SUNSPOT_ACIR_PATH|SUNSPOT_PK_PATH|SUNSPOT_VK_PATH)=' .env
yarn test
```

The prover must trust the same Privy app keys as the on-chain router signer-key allowlist. A token signed by a key not in `PRIVY_JWKS_URL` (or not configured as an allowed signer on the router for that verifier) must be rejected.
