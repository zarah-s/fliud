// Structural parsing regression checks for the Stellar-only circuit, using only the public
// throwaway fixture key. These decoys used to be accepted by earlier circuit versions; v4 checks
// top-level claim depth and direct array membership so they are rejected.
// Run: node test/structure-audit.mjs
import { createHash, createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const key = createPrivateKey(
  readFileSync(join(root, "test/fixtures/test_es256_private.pem")),
);
const pub = join(root, "test/fixtures/test_es256_public.pem");
const wallet = "GCRWK2JRTLTWT5L6H7V3XBBZLQVQXXAM455MUN3KLPF4VN5JKQVIW2MR";
const victim = "victim@example.com";
const accounts = [
  { type: "email", address: victim },
  { type: "wallet", address: wallet },
];
const iat = 1788916490;
const n = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const work = mkdtempSync(join(tmpdir(), "handlepay-circuit-structure-"));

function token(raw) {
  const payload = Buffer.from(raw);
  const input = Buffer.from(
    Buffer.from('{"alg":"ES256","typ":"JWT"}').toString("base64url") +
      "." +
      payload.toString("base64url"),
  );
  const signature = sign("sha256", input, { key, dsaEncoding: "ieee-p1363" });
  const s = BigInt("0x" + signature.subarray(32).toString("hex"));
  if (s > n / 2n)
    Buffer.from((n - s).toString(16).padStart(64, "0"), "hex").copy(
      signature,
      32,
    );
  return input.toString() + "." + signature.toString("base64url");
}

function witness(name, raw, mutate = null) {
  const path = join(root, `ProverStructureAudit_${name}.toml`);
  const jwt = token(raw);
  const gen = spawnSync(
    "python3",
    [
      "scripts/gen_prover.py",
      "--jwt",
      jwt,
      "--pubkey",
      pub,
      "--type",
      "email",
      "--value",
      victim,
      "--wallet",
      wallet,
      "-o",
      path,
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  );
  if (gen.status !== 0) {
    try {
      unlinkSync(path);
    } catch {
      /* already absent */
    }
    return null; // generator itself rejected the malformed token
  }
  let toml = readFileSync(path, "utf8");
  if (mutate) toml = mutate(toml);
  writeFileSync(path, toml);
  return path;
}

function run(name, tomlPath, accepted) {
  if (tomlPath === null) {
    assert.equal(accepted, false, name + " unexpectedly refused by generator");
    console.log("REJECTED by generator:", name);
    return;
  }
  const witnessName = "structure_audit_" + name;
  let result;
  try {
    result = spawnSync(
      "nargo",
      ["execute", "-p", "ProverStructureAudit_" + name, witnessName],
      { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
  } finally {
    unlinkSync(tomlPath);
  }
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  writeFileSync(join(work, name + ".log"), output);
  if (accepted) {
    assert.equal(result.status, 0, output.slice(-2000));
    const m = output.match(/Circuit output: Struct\(\{([^}]*)\}\)/);
    assert(m, output.slice(-2000));
    const fields = Object.fromEntries(
      [...m[1].matchAll(/"(\w+)": Field\((\d+)\)/g)].map(([, k, v]) => [
        k,
        BigInt(v),
      ]),
    );
    assert.equal(fields.iat, BigInt(iat), `iat mismatch in ${name}`);
    const hash = createHash("sha256")
      .update(
        Buffer.concat([
          Buffer.from("handlepay.identity.v1"),
          Buffer.from([0]),
          Buffer.from(victim),
        ]),
      )
      .digest("hex");
    assert.equal(fields.identity_hash_hi, BigInt("0x" + hash.slice(0, 32)));
    assert.equal(fields.identity_hash_lo, BigInt("0x" + hash.slice(32)));
    console.log("ACCEPTED:", name);
  } else {
    assert.notEqual(result.status, 0, name + " unexpectedly accepted");
    assert(
      /Assertion failed|invalid ES256 signature|wallet public input must be zero on Stellar/i.test(
        output,
      ),
      output.slice(-2000),
    );
    console.log("REJECTED:", name);
  }
}

const honest = JSON.stringify({
  iat,
  linked_accounts: JSON.stringify(accounts),
});
run("honest", witness("honest", honest), true);

const nestedClaims = JSON.stringify({
  custom_metadata: {
    iat: iat + 100,
    linked_accounts: JSON.stringify(accounts),
  },
  iat,
  linked_accounts: "[]",
});
run("nested_claims", witness("nested_claims", nestedClaims), false);

const nestedTime = JSON.stringify({
  custom_metadata: { iat: iat + 200 },
  iat,
  linked_accounts: JSON.stringify(accounts),
});
run("nested_iat", witness("nested_iat", nestedTime), false);

const nestedAccount = JSON.stringify({
  iat,
  linked_accounts: JSON.stringify([
    { type: "custom_jwt", metadata: accounts[0] },
    accounts[1],
  ]),
});
run("nested_account", witness("nested_account", nestedAccount), false);

const duplicateRaw = JSON.stringify({
  iat,
  linked_accounts:
    '[{"type":"email","address":"' +
    victim +
    '","type":"custom_jwt"},' +
    JSON.stringify(accounts[1]) +
    "]",
});
// JSON's first-key-wins duplicate member behavior: the first `type` is used.
run("duplicate_type", witness("duplicate_type", duplicateRaw), true);

run(
  "tampered_signature",
  witness("tampered_signature", honest, (t) =>
    t.replace(
      /signature = \[(\d+), /,
      (_, first) => `signature = [${Number(first) ^ 1}, `,
    ),
  ),
  false,
);

run(
  "nonzero_reserved_wallet",
  witness("nonzero_reserved_wallet", honest, (t) =>
    t.replace(/^wallet = .*$/m, "wallet = '2'"),
  ),
  false,
);

console.log("all structure-audit cases passed");
