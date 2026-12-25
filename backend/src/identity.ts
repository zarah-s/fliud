import { createHash } from "node:crypto";

const DOMAIN = Buffer.from("handlepay.identity.v1", "utf8");

const identityTypes = [
  {
    id: 0,
    name: "email",
    key: "address",
    alternatives: ["email"],
    lower: true,
  },
  { id: 1, name: "phone", key: "number", alternatives: [], lower: false },
  { id: 2, name: "google_oauth", key: "email", alternatives: [], lower: true },
  {
    id: 3,
    name: "twitter_oauth",
    key: "username",
    alternatives: [],
    lower: true,
  },
  {
    id: 4,
    name: "discord_oauth",
    key: "username",
    alternatives: [],
    lower: true,
  },
  {
    id: 5,
    name: "github_oauth",
    key: "username",
    alternatives: [],
    lower: true,
  },
  {
    id: 6,
    name: "linkedin_oauth",
    key: "email",
    alternatives: [],
    lower: true,
  },
  { id: 7, name: "apple_oauth", key: "email", alternatives: [], lower: true },
  { id: 8, name: "telegram", key: "username", alternatives: [], lower: true },
  {
    id: 9,
    name: "tiktok_oauth",
    key: "username",
    alternatives: [],
    lower: true,
  },
  {
    id: 10,
    name: "instagram_oauth",
    key: "username",
    alternatives: [],
    lower: true,
  },
  { id: 11, name: "farcaster", key: "username", alternatives: [], lower: true },
  { id: 12, name: "wallet", key: "address", alternatives: [], lower: false },
] as const;

export type LinkedIdentity = { type: string; value: string; hash: string };

export type DiscordHandle = {
  baseUsername: string;
  discriminator: string | null;
  canonicalValue: string;
};

export type DiscordDirectoryEntry = DiscordHandle & { identityHash: string };

type LinkedAccount = Record<string, unknown> & { type?: string };

export function parseLinkedAccounts(value: unknown): LinkedAccount[] {
  if (Array.isArray(value)) return value.filter(isObject) as LinkedAccount[];
  if (typeof value !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? (parsed.filter(isObject) as LinkedAccount[])
      : [];
  } catch {
    return [];
  }
}

export function identitiesFromLinkedAccounts(
  accounts: LinkedAccount[],
): LinkedIdentity[] {
  const found: LinkedIdentity[] = [];
  const seen = new Set<string>();
  const push = (type: string, value: string, normalized: string) => {
    const hash = identityHash(identityTypeId(type), normalized);
    const key = `${type}:${hash}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ type, value, hash });
  };

  for (const account of accounts) {
    const spec = identityTypes.find(
      (candidate) => candidate.name === account.type,
    );
    if (!spec) continue;
    const value = [spec.key, ...spec.alternatives]
      .map((key) => account[key])
      .find(
        (candidate): candidate is string =>
          typeof candidate === "string" && candidate.length > 0,
      );
    if (!value) continue;
    push(spec.name, value, spec.lower ? asciiLower(value) : value);

    // The circuit can prove an email identity from a Google, LinkedIn, or Apple
    // account carrying the same address, so deposits addressed to that email
    // must match those accounts too.
    if (
      spec.name === "google_oauth" ||
      spec.name === "linkedin_oauth" ||
      spec.name === "apple_oauth"
    ) {
      push("email", value, asciiLower(value));
    }
  }
  return found;
}

export function parseDiscordHandle(raw: string): DiscordHandle | null {
  const normalized = asciiLower(raw.trim());
  const match = /^([a-z0-9_.]{2,32})(?:#(\d{1,4}))?$/.exec(normalized);
  if (!match) return null;
  const baseUsername = match[1];
  const discriminator = match[2] ?? null;
  return {
    baseUsername,
    discriminator,
    canonicalValue:
      discriminator === null ? baseUsername : `${baseUsername}#${discriminator}`,
  };
}

export function discordDirectoryEntries(
  identities: LinkedIdentity[],
): DiscordDirectoryEntry[] {
  const entries: DiscordDirectoryEntry[] = [];
  for (const identity of identities) {
    if (identity.type !== "discord_oauth") continue;
    const parsed = parseDiscordHandle(identity.value);
    if (!parsed || parsed.canonicalValue !== asciiLower(identity.value)) {
      continue;
    }
    entries.push({ ...parsed, identityHash: identity.hash });
  }
  return entries;
}

export function identityTypeId(name: string): number {
  const spec = identityTypes.find((candidate) => candidate.name === name);
  if (!spec) throw new Error(`unknown identity type ${name}`);
  return spec.id;
}

export function identityHash(typeId: number, normalizedValue: string): string {
  return createHash("sha256")
    .update(DOMAIN)
    .update(Buffer.from([typeId]))
    .update(Buffer.from(normalizedValue, "utf8"))
    .digest("hex");
}

export function walletHashHex(address: string): string {
  return identityHash(12, address);
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) + 32),
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
