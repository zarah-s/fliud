import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { config } from "./config.js";

const RPC_REQUEST_TIMEOUT_MS = 8_000;
rpc.AxiosClient.defaults.timeout = RPC_REQUEST_TIMEOUT_MS;

export const server = new rpc.Server(config.rpcUrl, {
  allowHttp: config.rpcUrl.startsWith("http://"),
});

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

export type OwnerCacheRecord = {
  verifier: string;
  identityHash: string;
  walletHash: string;
  iat: bigint;
  keySetRevision: bigint;
};

function toHex(value: unknown): string {
  if (Buffer.isBuffer(value)) return value.toString("hex");
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (typeof value === "string") return value.replace(/^0x/, "").toLowerCase();
  return "";
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Address) return value.toString();
  if (value && typeof value === "object" && "toString" in value) {
    const text = String(value);
    if (!text.startsWith("[object")) return text;
  }
  return "";
}

function asBigInt(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  return 0n;
}

function isNotFound(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /Error\(Contract, #12\)|NotFound/.test(message);
}

export class NotFoundError extends Error {}

async function simulateReadOnly(
  contractId: string,
  method: string,
  args: xdr.ScVal[],
): Promise<unknown> {
  if (!config.rpcSourceAccount) {
    throw new Error("RPC_SOURCE_ACCOUNT is not configured");
  }
  const account = await server.getAccount(config.rpcSourceAccount);
  const contract = new Contract(contractId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: config.networkPassphrase,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) {
    if (isNotFound(simulation.error)) {
      throw new NotFoundError(simulation.error || "contract entry not found");
    }
    throw new Error(simulation.error || `${method} simulation failed`);
  }
  if (!rpc.Api.isSimulationSuccess(simulation)) {
    throw new Error(`${method} did not return a result`);
  }
  if (!simulation.result?.retval) {
    throw new Error(`${method} returned no value`);
  }
  return scValToNative(simulation.result.retval);
}

function normalizeDeposit(raw: Record<string, unknown>): DepositRecord {
  return {
    id: asBigInt(raw.id),
    funder: asString(raw.funder),
    vault: asString(raw.vault),
    verifier: asString(raw.verifier),
    identityHash: toHex(raw.identity_hash),
    token: asString(raw.token),
    amount: asBigInt(raw.amount),
    feeBps: Number(raw.fee_bps ?? 0),
    fundedAt: asBigInt(raw.funded_at),
    refundWindow: asBigInt(raw.refund_window),
    refunder:
      raw.refunder === null || raw.refunder === undefined
        ? null
        : asString(raw.refunder),
    reference: toHex(raw.reference),
    consumed: Boolean(raw.consumed),
  };
}

export async function readDeposit(id: bigint): Promise<DepositRecord> {
  if (!config.routerId) throw new Error("ROUTER_ID is not configured");
  try {
    const raw = (await simulateReadOnly(
      config.routerId,
      "deposit",
      [nativeToScVal(id, { type: "u64" })],
    )) as Record<string, unknown>;
    return normalizeDeposit(raw);
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw new NotFoundError(`deposit ${id} was not found`);
    }
    throw error;
  }
}

export async function readOwnerCache(
  verifier: string,
  identityHashHex: string,
): Promise<OwnerCacheRecord | null> {
  if (!config.routerId) throw new Error("ROUTER_ID is not configured");
  const raw = await simulateReadOnly(config.routerId, "owner_cache", [
    nativeToScVal(Address.fromString(verifier), { type: "address" }),
    nativeToScVal(Buffer.from(identityHashHex, "hex"), { type: "bytes" }),
  ]);
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).length === 0) return null;
  return {
    verifier: asString(record.verifier),
    identityHash: toHex(record.identity_hash),
    walletHash: toHex(record.wallet_hash),
    iat: asBigInt(record.iat),
    keySetRevision: asBigInt(record.key_set_revision),
  };
}

export async function readPolicyFeeBps(): Promise<number> {
  if (!config.routerId) throw new Error("ROUTER_ID is not configured");
  const policyRaw = await simulateReadOnly(config.routerId, "policy", []);
  const policy = asString(policyRaw);
  if (!policy) throw new Error("router policy address was not returned");
  const feeRaw = await simulateReadOnly(policy, "fee_bps", []);
  const feeBps = Number(asBigInt(feeRaw));
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new Error("policy returned an unexpected fee rate");
  }
  return feeBps;
}

export type BatchFeePolicy = {
  bulkFeeBps: number;
  feeRecipient: string;
};

export async function readBatchFeePolicy(
  batchId: string,
): Promise<BatchFeePolicy> {
  const feeRaw = await simulateReadOnly(batchId, "bulk_fee_bps", []);
  const bulkFeeBps = Number(asBigInt(feeRaw));
  if (!Number.isInteger(bulkFeeBps) || bulkFeeBps < 0 || bulkFeeBps > 100) {
    throw new Error("batch contract returned an unexpected fee rate");
  }
  const recipientRaw = await simulateReadOnly(batchId, "fee_recipient", []);
  const feeRecipient = asString(recipientRaw);
  if (!feeRecipient) {
    throw new Error("batch contract returned no fee recipient");
  }
  return { bulkFeeBps, feeRecipient };
}

export async function readKeySetRevision(verifier: string): Promise<bigint> {
  if (!config.routerId) throw new Error("ROUTER_ID is not configured");
  const raw = await simulateReadOnly(config.routerId, "key_set_revision", [
    nativeToScVal(Address.fromString(verifier), { type: "address" }),
  ]);
  return asBigInt(raw);
}

export async function readVerifierAllowed(verifier: string): Promise<boolean> {
  if (!config.routerId) throw new Error("ROUTER_ID is not configured");
  const raw = await simulateReadOnly(config.routerId, "verifier_allowed", [
    nativeToScVal(Address.fromString(verifier), { type: "address" }),
  ]);
  return Boolean(raw);
}

export async function readSignerAllowed(
  verifier: string,
  signerKeyHex: string,
): Promise<boolean> {
  if (!config.routerId) throw new Error("ROUTER_ID is not configured");
  const signerKey = Buffer.from(signerKeyHex, "hex");
  if (signerKey.length !== 64) {
    throw new Error("signer key has an unexpected size");
  }
  const raw = await simulateReadOnly(config.routerId, "signer_allowed", [
    nativeToScVal(Address.fromString(verifier), { type: "address" }),
    nativeToScVal(signerKey, { type: "bytes" }),
  ]);
  return Boolean(raw);
}

const nativeSacId = Asset.native().contractId(config.networkPassphrase);

export function normalizeTokenMetadata(
  token: string,
  metadata: { symbol: string | null; decimals: number | null },
): { symbol: string | null; decimals: number | null } {
  const isNative =
    token === nativeSacId || metadata.symbol?.trim().toLowerCase() === "native";
  if (!isNative) return metadata;
  return { symbol: "XLM", decimals: metadata.decimals ?? 7 };
}

export async function readTokenMetadata(
  token: string,
): Promise<{ symbol: string | null; decimals: number | null }> {
  try {
    const [symbolRaw, decimalsRaw] = await Promise.all([
      simulateReadOnly(token, "symbol", []),
      simulateReadOnly(token, "decimals", []),
    ]);
    const symbol =
      typeof symbolRaw === "string" && symbolRaw.length > 0
        ? symbolRaw
        : null;
    const decimals =
      typeof decimalsRaw === "number"
        ? decimalsRaw
        : Number(asBigInt(decimalsRaw));
    return normalizeTokenMetadata(token, {
      symbol,
      decimals: Number.isFinite(decimals) ? decimals : null,
    });
  } catch {
    return { symbol: null, decimals: null };
  }
}

export async function getLatestLedger(): Promise<number> {
  const latest = await server.getLatestLedger();
  return latest.sequence;
}

export async function getContractEvents(params: {
  contractIds: string[];
  cursor?: string;
  startLedger?: number;
  limit?: number;
}) {
  const filters = [
    {
      type: "contract" as const,
      contractIds: params.contractIds,
    },
  ];
  if (params.cursor) {
    return server.getEvents({
      filters,
      cursor: params.cursor,
      limit: params.limit ?? 100,
    });
  }
  return server.getEvents({
    filters,
    startLedger: params.startLedger,
    limit: params.limit ?? 100,
  });
}

export type EventRecord = {
  ledger: number;
  cursor: string;
  topic: string;
  data: Record<string, unknown>;
  txHash: string;
  ledgerClosedAt: string;
};

export function parseContractEvent(event: {
  topic: xdr.ScVal[];
  value: xdr.ScVal;
  ledger: number;
  pagingToken: string;
  txHash?: string;
  ledgerClosedAt?: string;
}): EventRecord | null {
  if (!event.topic.length) return null;
  const topic = scValToNative(event.topic[0]);
  if (typeof topic !== "string") return null;
  const value = scValToNative(event.value);
  if (!value || typeof value !== "object") return null;
  return {
    ledger: event.ledger,
    cursor: event.pagingToken,
    topic,
    data: value as Record<string, unknown>,
    txHash: typeof event.txHash === "string" ? event.txHash : "",
    ledgerClosedAt:
      typeof event.ledgerClosedAt === "string" ? event.ledgerClosedAt : "",
  };
}

export function eventHex(value: unknown): string {
  return toHex(value);
}

export function eventBigInt(value: unknown): bigint {
  return asBigInt(value);
}
