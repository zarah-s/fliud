import { config } from "./config.js";
import { pool } from "./db.js";
import { walletHashHex, type LinkedIdentity } from "./identity.js";
import {
  decodeProofPayload,
  getProverStatus,
  parseProofPayloadWitness,
  parsePublicWitness,
  requestAttestation,
} from "./prover.js";
import { readSignerAllowed } from "./stellar.js";

export type StoredProof = {
  identityType: string;
  identityHash: string;
  walletAddress: string;
  circuitVersion: number;
  vkHash: string;
  issuedAt: number;
  expiresAt: number;
  kid: string | null;
  proofPayload: string;
  signerKey: string;
};

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function isFreshAt(
  issuedAt: number,
  now = nowSeconds(),
): boolean {
  return (
    issuedAt <= now + config.futureSlackSeconds &&
    now - issuedAt <= config.proofTtlSeconds
  );
}

export async function getCachedProof(input: {
  userId: string;
  identity: LinkedIdentity;
  wallet: string;
  circuitVersion: number;
  vkHash: string;
}): Promise<StoredProof | null> {
  const result = await pool.query(
    `SELECT identity_type, identity_hash, wallet_address, circuit_version, vk_hash,
            issued_at::text, expires_at::text, kid, proof_payload
       FROM proof_cache
      WHERE privy_user_id = $1
        AND identity_type = $2
        AND identity_hash = $3
        AND wallet_address = $4
        AND circuit_version = $5
        AND vk_hash = $6
        AND expires_at > $7
      LIMIT 1`,
    [
      input.userId,
      input.identity.type,
      input.identity.hash,
      input.wallet,
      input.circuitVersion,
      input.vkHash,
      nowSeconds(),
    ],
  );
  const row = result.rows[0];
  if (!row) return null;
  const issuedAt = Number(row.issued_at);
  if (!isFreshAt(issuedAt)) return null;
  let witness: ReturnType<typeof parsePublicWitness>;
  try {
    witness = parseProofPayloadWitness(row.proof_payload as string);
  } catch {
    return null;
  }
  if (
    witness.iat !== issuedAt ||
    witness.identityHash !== input.identity.hash ||
    witness.walletHash !== walletHashHex(input.wallet)
  ) {
    return null;
  }
  return {
    identityType: row.identity_type as string,
    identityHash: witness.identityHash,
    walletAddress: row.wallet_address as string,
    circuitVersion: Number(row.circuit_version),
    vkHash: row.vk_hash as string,
    issuedAt,
    expiresAt: Number(row.expires_at),
    kid: (row.kid as string | null) ?? null,
    proofPayload: row.proof_payload as string,
    signerKey: witness.signerKey,
  };
}

export class ProofRateLimitError extends Error {}

const generationTimestamps = new Map<string, number[]>();
const MAX_GENERATIONS_PER_MINUTE = 12;

function reserveGeneration(userId: string): void {
  const now = Date.now();
  const recent = (generationTimestamps.get(userId) ?? []).filter(
    (time) => now - time < 60_000,
  );
  if (recent.length >= MAX_GENERATIONS_PER_MINUTE) {
    generationTimestamps.set(userId, recent);
    throw new ProofRateLimitError(
      "Too many proof requests. Please wait a moment and try again.",
    );
  }
  recent.push(now);
  generationTimestamps.set(userId, recent);
}

export async function generateAndStoreProof(input: {
  userId: string;
  identity: LinkedIdentity;
  wallet: string;
  jwt: string;
}): Promise<StoredProof> {
  reserveGeneration(input.userId);
  const status = await getProverStatus();
  if (!status.stellarReady) {
    throw new Error("Proof service is still warming up. Please try again shortly.");
  }
  const attestation = await requestAttestation({
    identityType: input.identity.type,
    identityValue: input.identity.value,
    jwt: input.jwt,
    wallet: input.wallet,
  });
  if (attestation.circuitVersion !== status.circuitVersion) {
    throw new Error("Proof service returned a proof for a different circuit version");
  }
  if (!attestation.vkHash || attestation.vkHash !== status.vkHash) {
    throw new Error("Proof service returned a proof for a different verifying key");
  }
  if (
    attestation.network !== "stellar" ||
    attestation.wallet !== input.wallet ||
    attestation.identityType !== input.identity.type
  ) {
    throw new Error("Proof service returned a proof for a different claim");
  }
  const payload = decodeProofPayload(attestation.proofPayload);
  const proof = Buffer.from(attestation.proof, "base64");
  const witness = Buffer.from(attestation.publicWitness, "base64");
  if (!Buffer.concat([proof, witness]).equals(payload)) {
    throw new Error("Proof payload does not match its proof and public witness");
  }
  const parsed = parsePublicWitness(attestation.publicWitness);
  const expectedWalletHash = walletHashHex(input.wallet);
  if (
    parsed.iat !== attestation.issuedAt ||
    parsed.identityHash !== input.identity.hash ||
    parsed.walletHash !== expectedWalletHash
  ) {
    throw new Error("Proof does not match the requested identity and wallet");
  }
  if (!isFreshAt(parsed.iat)) {
    throw new Error("Your Privy session is too old to issue a fresh proof. Sign in again.");
  }
  const expiresAt = parsed.iat + config.proofTtlSeconds;
  await pool.query(
    `INSERT INTO proof_cache (
        privy_user_id, identity_type, identity_hash, wallet_address,
        circuit_version, vk_hash, issued_at, expires_at, kid, proof_payload, generated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
      ON CONFLICT (privy_user_id, identity_type, identity_hash, wallet_address, circuit_version, vk_hash)
      DO UPDATE SET
        issued_at = GREATEST(proof_cache.issued_at, EXCLUDED.issued_at),
        expires_at = GREATEST(proof_cache.expires_at, EXCLUDED.expires_at),
        kid = EXCLUDED.kid,
        proof_payload = CASE
          WHEN EXCLUDED.issued_at >= proof_cache.issued_at THEN EXCLUDED.proof_payload
          ELSE proof_cache.proof_payload
        END,
        generated_at = now()`,
    [
      input.userId,
      input.identity.type,
      input.identity.hash,
      input.wallet,
      attestation.circuitVersion,
      attestation.vkHash,
      parsed.iat,
      expiresAt,
      attestation.kid ?? null,
      attestation.proofPayload,
    ],
  );
  return {
    identityType: input.identity.type,
    identityHash: input.identity.hash,
    walletAddress: input.wallet,
    circuitVersion: attestation.circuitVersion,
    vkHash: attestation.vkHash,
    issuedAt: parsed.iat,
    expiresAt,
    kid: attestation.kid ?? null,
    proofPayload: attestation.proofPayload,
    signerKey: parsed.signerKey,
  };
}

export async function getOrGenerateProof(input: {
  userId: string;
  identity: LinkedIdentity;
  wallet: string;
  jwt: string;
  verifier: string;
}): Promise<StoredProof> {
  const status = await getProverStatus();
  const cached = await getCachedProof({
    userId: input.userId,
    identity: input.identity,
    wallet: input.wallet,
    circuitVersion: status.circuitVersion,
    vkHash: status.vkHash,
  });
  if (cached) {
    const allowed = await readSignerAllowed(
      input.verifier,
      cached.signerKey,
    ).catch(() => false);
    if (allowed) return cached;
  }
  return generateAndStoreProof(input);
}

const inFlight = new Map<string, Promise<void>>();
const failedUntil = new Map<string, number>();

export function warmIdentityProof(input: {
  userId: string;
  identity: LinkedIdentity;
  wallet: string;
  jwt: string;
  verifier?: string;
}): void {
  const key = `${input.userId}:${input.identity.hash}:${input.wallet}`;
  if (inFlight.has(key)) return;
  if ((failedUntil.get(key) ?? 0) > Date.now()) return;
  const task = (async () => {
    try {
      const status = await getProverStatus();
      const cached = await getCachedProof({
        userId: input.userId,
        identity: input.identity,
        wallet: input.wallet,
        circuitVersion: status.circuitVersion,
        vkHash: status.vkHash,
      });
      if (cached) {
        if (!input.verifier) return;
        const allowed = await readSignerAllowed(
          input.verifier,
          cached.signerKey,
        ).catch(() => false);
        if (allowed) return;
      }
      await generateAndStoreProof(input);
    } catch (error) {
      failedUntil.set(key, Date.now() + 60_000);
      console.warn(
        "proof warm-up skipped:",
        error instanceof Error ? error.message : "unknown error",
      );
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, task);
}

export async function invalidateStaleProofs(
  userId: string,
  identities: LinkedIdentity[],
  wallet: string | null,
): Promise<void> {
  if (!wallet) {
    await pool.query("DELETE FROM proof_cache WHERE privy_user_id = $1", [
      userId,
    ]);
    return;
  }
  if (identities.length === 0) {
    await pool.query("DELETE FROM proof_cache WHERE privy_user_id = $1", [
      userId,
    ]);
    return;
  }
  const hashes = identities.map((identity) => identity.hash);
  await pool.query(
    `DELETE FROM proof_cache
      WHERE privy_user_id = $1
        AND (wallet_address <> $2 OR NOT (identity_hash::text = ANY($3::text[])))`,
    [userId, wallet, hashes],
  );
}

export async function pruneExpiredProofs(): Promise<number> {
  const result = await pool.query(
    "DELETE FROM proof_cache WHERE expires_at <= $1",
    [nowSeconds()],
  );
  return result.rowCount ?? 0;
}
