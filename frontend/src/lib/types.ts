export const IDENTITY_TYPES = [
  { id: 0, name: "email", label: "Email", placeholder: "person@example.com" },
  { id: 1, name: "phone", label: "Phone", placeholder: "+15551234567" },
  {
    id: 2,
    name: "google_oauth",
    label: "Google",
    placeholder: "person@example.com",
  },
  { id: 3, name: "twitter_oauth", label: "X / Twitter", placeholder: "handle" },
  { id: 4, name: "discord_oauth", label: "Discord", placeholder: "username" },
  { id: 5, name: "github_oauth", label: "GitHub", placeholder: "username" },
  {
    id: 6,
    name: "linkedin_oauth",
    label: "LinkedIn",
    placeholder: "person@example.com",
  },
  {
    id: 7,
    name: "apple_oauth",
    label: "Apple",
    placeholder: "person@example.com",
  },
  { id: 8, name: "telegram", label: "Telegram", placeholder: "username" },
  { id: 9, name: "tiktok_oauth", label: "TikTok", placeholder: "username" },
  {
    id: 10,
    name: "instagram_oauth",
    label: "Instagram",
    placeholder: "username",
  },
  { id: 11, name: "farcaster", label: "Farcaster", placeholder: "username" },
  { id: 12, name: "wallet", label: "Wallet", placeholder: "G..." },
] as const;

export type IdentityTypeName = (typeof IDENTITY_TYPES)[number]["name"];

export type AsyncState = "idle" | "loading" | "success" | "error";

export type DepositRecord = {
  id: bigint;
  funder: string;
  vault: string;
  verifier: string;
  identityHash: string;
  token: string;
  amount: bigint;
  feeBps: number;
  fundedAt: bigint;
  refundWindow: bigint;
  refunder: string | null;
  reference: string;
  consumed: boolean;
};

export function identityTypeByName(name: string) {
  return IDENTITY_TYPES.find((t) => t.name === name) ?? IDENTITY_TYPES[0];
}

export const IDENTITY_DOMAIN_PREFIX = "fliud.identity.v1";
export const MIN_REFUND_WINDOW = 24n * 60n * 60n;
export const MAX_REFUND_WINDOW = 30n * 24n * 60n * 60n;

/** Match circuit/src/identity.nr and fliud-types::normalize_identity_value. */
export function normalizeIdentityValue(
  type: IdentityTypeName,
  value: string,
): string {
  if (type === "phone" || type === "wallet") return value;
  const lowered = value.replace(/[A-Z]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) + 32),
  );
  // Privy stores modern Discord usernames as legacy `username#0` values, and proofs
  // bind that exact linked-account value. Canonicalize unsuffixed input to match it.
  if (type === "discord_oauth" && !lowered.includes("#")) {
    return `${lowered}#0`;
  }
  return lowered;
}

export function displayIdentityValue(type: string, value: string): string {
  if (type === "discord_oauth") return value.replace(/#0$/, "");
  return value;
}

/** sha256("fliud.identity.v1" || type_id || normalized_value), matching the circuit and contract. */
export async function identityHashHex(
  type: IdentityTypeName,
  value: string,
): Promise<string> {
  const prefix = new TextEncoder().encode(IDENTITY_DOMAIN_PREFIX);
  const id = identityTypeByName(type).id;
  const normalized = new TextEncoder().encode(
    normalizeIdentityValue(type, value),
  );
  const preimage = new Uint8Array(prefix.length + 1 + normalized.length);
  preimage.set(prefix, 0);
  preimage[prefix.length] = id;
  preimage.set(normalized, prefix.length + 1);
  const digest = await crypto.subtle.digest("SHA-256", preimage);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function isValidStellarPublicKey(value: string): boolean {
  const s = value.trim();
  if (s.length !== 56 || s[0] !== "G" || /[^A-Z2-7]/.test(s)) return false;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of s) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const data = new Uint8Array(35);
  for (let i = 0; i < 35; i++)
    data[i] = Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  if (data[0] !== 48) return false;
  let crc = 0;
  for (const b of data.subarray(0, 33)) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc === (data[33] | (data[34] << 8));
}

export function validateIdentityValue(
  type: IdentityTypeName,
  raw: string,
): string | null {
  const value = raw.trim();
  if (!value) return "Enter the recipient's identity value.";
  const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  switch (type) {
    case "email":
    case "google_oauth":
    case "linkedin_oauth":
    case "apple_oauth":
      return value.length <= 254 && email.test(value)
        ? null
        : "Enter a valid email address.";
    case "phone":
      return /^\+[1-9]\d{6,14}$/.test(value)
        ? null
        : "Enter a phone number in international format, e.g. +15551234567.";
    case "twitter_oauth":
      return /^[A-Za-z0-9_]{1,15}$/.test(value)
        ? null
        : "Enter an X / Twitter handle without @ (letters, numbers, underscores; max 15).";
    case "discord_oauth":
      return /^[A-Za-z0-9_.]{2,32}(?:#\d{1,4})?$/.test(value)
        ? null
        : "Enter a Discord username without @ (2 to 32 letters, numbers, dots, or underscores), optionally with #discriminator.";
    case "github_oauth":
      return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(value)
        ? null
        : "Enter a GitHub username without @ (letters, numbers, or hyphens).";
    case "telegram":
      return /^[A-Za-z0-9_]{2,32}$/.test(value)
        ? null
        : "Enter a Telegram username without @ (2 to 32 letters, numbers, or underscores).";
    case "tiktok_oauth":
      return /^[A-Za-z0-9_.]{2,24}$/.test(value)
        ? null
        : "Enter a TikTok username without @ (2 to 24 letters, numbers, dots, or underscores).";
    case "instagram_oauth":
      return /^[A-Za-z0-9_.]{1,30}$/.test(value)
        ? null
        : "Enter an Instagram username without @ (letters, numbers, dots, or underscores).";
    case "farcaster":
      return /^[A-Za-z0-9][A-Za-z0-9._-]{0,15}$/.test(value)
        ? null
        : "Enter a Farcaster username without @ (max 16 characters).";
    case "wallet":
      return isValidStellarPublicKey(value)
        ? null
        : "Enter a valid wallet address starting with G.";
  }
}
