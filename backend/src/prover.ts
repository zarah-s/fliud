import { config, proverConfigured } from "./config.js";

export type ProverStatus = {
  ok: boolean;
  circuitVersion: number;
  vkHash: string;
  stellarReady: boolean;
};

export type Attestation = {
  proof: string;
  publicInputs: string;
  publicWitness: string;
  proofPayload: string;
  network: "stellar";
  wallet: string | null;
  identityType: string;
  issuedAt: number;
  circuitVersion: number;
  vkHash?: string;
  kid?: string;
};

const PROOF_LEN = 388;
const PUBLIC_WITNESS_LEN = 364;
const PUBLIC_WITNESS_HEADER = 12;
const PUBLIC_INPUT_COUNT = 11;
const FIELD_LEN = 32;
const SIGNER_X_HI_INDEX = 2;
const SIGNER_X_LO_INDEX = 3;
const SIGNER_Y_HI_INDEX = 4;
const SIGNER_Y_LO_INDEX = 5;
const IAT_INDEX = 6;
const IDENTITY_HASH_HI_INDEX = 7;
const IDENTITY_HASH_LO_INDEX = 8;
const WALLET_HASH_HI_INDEX = 9;
const WALLET_HASH_LO_INDEX = 10;

let statusCache: { value: ProverStatus; expiresAt: number } | null = null;

export async function getProverStatus(force = false): Promise<ProverStatus> {
  if (!proverConfigured) {
    throw new Error("Claiming is temporarily unavailable. Please try again shortly.");
  }
  if (!force && statusCache && statusCache.expiresAt > Date.now()) {
    return statusCache.value;
  }
  let response: Response;
  try {
    response = await fetch(`${config.proverUrl}/healthz`, {
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new Error("The proof service is temporarily unavailable. Please try again shortly.");
  }
  const body = (await response.json().catch(() => null)) as {
    circuitVersion?: unknown;
    vkHash?: unknown;
    stellar?: { ready?: unknown };
  } | null;
  if (
    !body ||
    typeof body.circuitVersion !== "number" ||
    typeof body.vkHash !== "string"
  ) {
    throw new Error("The proof service is temporarily unavailable. Please try again shortly.");
  }
  if (!response.ok && response.status !== 503) {
    throw new Error("The proof service is temporarily unavailable. Please try again shortly.");
  }
  const value: ProverStatus = {
    ok: response.ok,
    circuitVersion: body.circuitVersion,
    vkHash: body.vkHash,
    stellarReady: response.ok && Boolean(body.stellar?.ready),
  };
  statusCache = { value, expiresAt: Date.now() + 30_000 };
  return value;
}

export async function requestAttestation(input: {
  identityType: string;
  identityValue: string;
  jwt: string;
  wallet: string;
}): Promise<Attestation> {
  if (!proverConfigured) {
    throw new Error("Claiming is temporarily unavailable. Please try again shortly.");
  }
  let response: Response;
  try {
    response = await fetch(`${config.proverUrl}/attestations`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.proverAuthToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        identityType: input.identityType,
        identityValue: input.identityValue,
        jwt: input.jwt,
        wallet: input.wallet,
        network: "stellar",
      }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch {
    throw new Error("The proof service could not be reached. Please try again shortly.");
  }
  const body = (await response.json().catch(() => null)) as
    | (Partial<Attestation> & { error?: string })
    | null;
  if (!response.ok) {
    if (response.status === 503) {
      throw new Error("Proof generation is busy. Please try again shortly.");
    }
    if (response.status === 400) {
      throw new Error(
        body?.error ??
          "Your Privy session did not contain the linked account needed for this proof.",
      );
    }
    throw new Error("The claim proof could not be generated right now. Please try again shortly.");
  }
  if (
    !body ||
    typeof body.proofPayload !== "string" ||
    typeof body.proof !== "string" ||
    typeof body.publicWitness !== "string" ||
    typeof body.issuedAt !== "number" ||
    typeof body.circuitVersion !== "number" ||
    typeof body.identityType !== "string" ||
    typeof body.network !== "string" ||
    (body.wallet !== null && typeof body.wallet !== "string") ||
    (body.vkHash !== undefined && typeof body.vkHash !== "string")
  ) {
    throw new Error("The claim proof could not be generated right now. Please try again shortly.");
  }
  return body as Attestation;
}

export function decodeProofPayload(payloadBase64: string): Buffer {
  const payload = Buffer.from(payloadBase64, "base64");
  if (payload.length !== PROOF_LEN + PUBLIC_WITNESS_LEN) {
    throw new Error("Proof payload has an unexpected size");
  }
  return payload;
}

export function parseProofPayloadWitness(payloadBase64: string) {
  const payload = decodeProofPayload(payloadBase64);
  return parsePublicWitness(payload.subarray(PROOF_LEN).toString("base64"));
}

export function parsePublicWitness(publicWitnessBase64: string): {
  iat: number;
  identityHash: string;
  walletHash: string;
  signerKey: string;
} {
  const witness = Buffer.from(publicWitnessBase64, "base64");
  if (witness.length !== PUBLIC_WITNESS_LEN) {
    throw new Error("Public witness has an unexpected size");
  }
  if (
    witness.readUInt32BE(0) !== PUBLIC_INPUT_COUNT ||
    witness.readBigUInt64BE(4) !== BigInt(PUBLIC_INPUT_COUNT)
  ) {
    throw new Error("Public witness header is invalid");
  }
  const field = (index: number) =>
    witness.subarray(
      PUBLIC_WITNESS_HEADER + index * FIELD_LEN,
      PUBLIC_WITNESS_HEADER + (index + 1) * FIELD_LEN,
    );
  const iatField = field(IAT_INDEX);
  if (iatField.subarray(0, 24).some((byte) => byte !== 0)) {
    throw new Error("Public witness iat is invalid");
  }
  const iat = Number(iatField.readBigUInt64BE(24));
  const joinHash = (hiIndex: number, loIndex: number) => {
    const hi = field(hiIndex);
    const lo = field(loIndex);
    if (
      hi.subarray(0, 16).some((byte) => byte !== 0) ||
      lo.subarray(0, 16).some((byte) => byte !== 0)
    ) {
      throw new Error("Public witness hash is invalid");
    }
    return Buffer.concat([hi.subarray(16), lo.subarray(16)]).toString("hex");
  };
  return {
    iat,
    identityHash: joinHash(IDENTITY_HASH_HI_INDEX, IDENTITY_HASH_LO_INDEX),
    walletHash: joinHash(WALLET_HASH_HI_INDEX, WALLET_HASH_LO_INDEX),
    signerKey:
      joinHash(SIGNER_X_HI_INDEX, SIGNER_X_LO_INDEX) +
      joinHash(SIGNER_Y_HI_INDEX, SIGNER_Y_LO_INDEX),
  };
}
