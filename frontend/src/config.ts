export type StellarNetworkName = "testnet" | "public" | "futurenet" | "local";

import {
  IDENTITY_TYPES,
  isValidStellarPublicKey,
  type IdentityTypeName,
} from "./lib/types";

export type AutoTrustAsset = { code: string; issuer: string };

export type AppConfig = {
  privyAppId: string;
  stellarNetwork: StellarNetworkName;
  rpcUrl: string;
  horizonUrl: string;
  networkPassphrase: string;
  vaultId: string;
  vaultIdsByType: Partial<Record<IdentityTypeName, string>>;
  routerId: string;
  verifierId: string;
  batchId: string;
  xlmSacId: string;
  autoTrustAssets: AutoTrustAsset[];
  siteUrl: string;
};

const DEFAULT_AUTO_TRUST_ASSETS: Record<StellarNetworkName, AutoTrustAsset[]> = {
  testnet: [
    {
      code: "USDC",
      issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    },
  ],
  public: [
    {
      code: "USDC",
      issuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    },
    {
      // USDT0 is the network's canonical USDT asset.
      code: "USDT0",
      issuer: "GATISXX6BZ6NC7IKQBY37CJD4SOZL3CYZJWXEDG6JVIY4WBS6KXJHN6Q",
    },
  ],
  futurenet: [],
  local: [],
};

function parseAutoTrustAssets(
  raw: string | undefined,
  network: StellarNetworkName,
): AutoTrustAsset[] {
  const value = (raw ?? "").trim();
  if (!value) return DEFAULT_AUTO_TRUST_ASSETS[network];
  const assets: AutoTrustAsset[] = [];
  for (const entry of value.split(",")) {
    const [code, issuer] = entry.split(":").map((part) => part.trim());
    if (!code || !issuer || !isValidStellarPublicKey(issuer)) continue;
    assets.push({ code, issuer });
  }
  return assets;
}

const DEFAULT_RPC: Record<StellarNetworkName, string> = {
  testnet: "https://soroban-testnet.stellar.org",
  public: "https://soroban-rpc.mainnet.stellar.gateway.fm",
  futurenet: "https://rpc-futurenet.stellar.org",
  local: "http://localhost:8000/soroban/rpc",
};

const DEFAULT_HORIZON: Record<StellarNetworkName, string> = {
  testnet: "https://horizon-testnet.stellar.org",
  public: "https://horizon.stellar.org",
  futurenet: "https://horizon-futurenet.stellar.org",
  local: "http://localhost:8000",
};

const DEFAULT_PASSPHRASE: Record<StellarNetworkName, string> = {
  testnet: "Test SDF Network ; September 2015",
  public: "Public Global Stellar Network ; September 2015",
  futurenet: "Test SDF Future Network ; October 2022",
  local: "Standalone Network ; February 2017",
};

function asNetwork(value: string | undefined): StellarNetworkName {
  const normalized = (value ?? "testnet").trim().toLowerCase();
  if (
    normalized === "testnet" ||
    normalized === "public" ||
    normalized === "futurenet" ||
    normalized === "local"
  ) {
    return normalized;
  }
  return "testnet";
}

const stellarNetwork = asNetwork(import.meta.env.VITE_STELLAR_NETWORK);

const vaultIdsByType: Partial<Record<IdentityTypeName, string>> = {};
for (const type of IDENTITY_TYPES) {
  const value = (
    import.meta.env[`VITE_VAULT_${type.name.toUpperCase()}_ID`] || ""
  ).trim();
  if (value) vaultIdsByType[type.name] = value;
}

export const config: AppConfig = {
  privyAppId: (import.meta.env.VITE_PRIVY_APP_ID || "").trim(),
  stellarNetwork,
  rpcUrl: (import.meta.env.VITE_RPC_URL || DEFAULT_RPC[stellarNetwork]).trim(),
  horizonUrl: (
    import.meta.env.VITE_HORIZON_URL || DEFAULT_HORIZON[stellarNetwork]
  ).trim(),
  networkPassphrase: (
    import.meta.env.VITE_NETWORK_PASSPHRASE ||
    DEFAULT_PASSPHRASE[stellarNetwork]
  ).trim(),
  vaultId: (import.meta.env.VITE_VAULT_ID || "").trim(),
  vaultIdsByType,
  routerId: (import.meta.env.VITE_ROUTER_ID || "").trim(),
  verifierId: (import.meta.env.VITE_VERIFIER_ID || "").trim(),
  batchId: (import.meta.env.VITE_BATCH_ID || "").trim(),
  xlmSacId: (import.meta.env.VITE_XLM_SAC_ID || "").trim(),
  autoTrustAssets: parseAutoTrustAssets(
    import.meta.env.VITE_AUTO_TRUST_ASSETS,
    stellarNetwork,
  ),
  siteUrl: (import.meta.env.VITE_SITE_URL || "").trim().replace(/\/+$/, ""),
};

/** Each vault is initialized for a single identity type; fall back to the default vault. */
export function vaultIdForType(type: IdentityTypeName): string {
  return config.vaultIdsByType[type] || config.vaultId;
}

export function configWarnings(): string[] {
  const warnings: string[] = [];
  if (!config.vaultId && Object.keys(config.vaultIdsByType).length === 0) {
    warnings.push(
      "VITE_VAULT_ID is not set. Fund/claim actions will need a contract ID.",
    );
  }
  if (!config.routerId)
    warnings.push(
      "VITE_ROUTER_ID is not set. Wallet API reads and claims are disabled.",
    );
  if (!config.batchId)
    warnings.push(
      "VITE_BATCH_ID is not set. Claim all is disabled; single claims remain available.",
    );
  return warnings;
}
