import '../polyfills';
import {
  Address,
  Asset,
  Contract,
  Networks,
  Operation,
  TransactionBuilder,
  BASE_FEE,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import { config, type AutoTrustAsset } from '../config';
import {
  isValidStellarPublicKey,
  normalizeIdentityValue,
  type DepositRecord,
  type IdentityTypeName,
} from './types';

export const server = new rpc.Server(config.rpcUrl, { allowHttp: config.rpcUrl.startsWith('http://') });

export function networkPassphrase(): string {
  if (config.networkPassphrase) return config.networkPassphrase;
  if (config.stellarNetwork === 'public') return Networks.PUBLIC;
  if (config.stellarNetwork === 'futurenet') return Networks.FUTURENET;
  return Networks.TESTNET;
}

export function randomReference(): Uint8Array {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.trim().replace(/^0x/, '');
  if (clean.length % 2 !== 0) throw new Error('Hex value must have an even length.');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error('Invalid hex value.');
    out[i] = byte;
  }
  return out;
}

export function bytesFromBase64(base64: string): Uint8Array {
  const clean = base64.trim();
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function base64FromBytes(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function parsePositiveAmount(raw: string): bigint {
  const value = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(value)) throw new Error('Amount must be a positive decimal number.');
  const [whole, frac = ''] = value.split('.');
  if (frac.length > 7) throw new Error('Token amounts support at most 7 decimal places.');
  const stroops = BigInt(whole) * 10_000_000n + BigInt((frac + '0000000').slice(0, 7));
  if (stroops <= 0n) throw new Error('Amount must be greater than zero.');
  return stroops;
}

export function formatAmount(stroops: bigint): string {
  const sign = stroops < 0n ? '-' : '';
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
}

export const MIN_REFUND_WINDOW_SECONDS = 24n * 60n * 60n;
export const MAX_REFUND_WINDOW_SECONDS = 30n * 24n * 60n * 60n;
export const DEFAULT_REFUND_WINDOW_SECONDS = 7n * 24n * 60n * 60n;

export function feeForAmount(amountStroops: bigint, feeBps: number): bigint {
  if (amountStroops <= 0n) return 0n;
  const capped = Math.max(0, Math.min(100, Math.trunc(feeBps)));
  return (amountStroops * BigInt(capped)) / 10_000n;
}

/** Finds the gross amount whose post-fee net equals the requested recipient amount. */
export function grossForNetAmount(netStroops: bigint, feeBps: number): bigint {
  if (netStroops <= 0n) return 0n;
  const capped = Math.max(0, Math.min(100, Math.trunc(feeBps)));
  if (capped === 0) return netStroops;
  const denominator = 10_000n - BigInt(capped);
  let gross = (netStroops * 10_000n + denominator - 1n) / denominator;
  while (gross - feeForAmount(gross, capped) < netStroops) gross += 1n;
  while (
    gross > 0n &&
    gross - 1n - feeForAmount(gross - 1n, capped) >= netStroops
  ) {
    gross -= 1n;
  }
  return gross;
}

/** Largest recipient amount that can be funded from the full gross balance. */
export function maxNetForGrossAmount(grossStroops: bigint, feeBps: number): bigint {
  if (grossStroops <= 0n) return 0n;
  const fee = feeForAmount(grossStroops, feeBps);
  return grossStroops > fee ? grossStroops - fee : 0n;
}

/** Polls Horizon until a newly activated account is indexed for balance reads. */
export async function waitForHorizonAccount(
  publicKey: string,
  timeoutMs = 12_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const response = await fetch(
        `${config.horizonUrl}/accounts/${encodeURIComponent(publicKey)}`,
      );
      if (response.ok) return true;
      if (response.status !== 404 && response.status < 500) return false;
    } catch {
      // Retry transient network failures while activation propagates.
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
}

/** Activates an unfunded testnet wallet via Friendbot before it becomes a tx source. */
export async function ensureAccountForTransaction(publicKey: string): Promise<boolean> {
  try {
    await server.getAccount(publicKey);
    return false;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/not found/i.test(message)) throw error;
  }
  if (config.stellarNetwork !== 'testnet') {
    throw new Error(
      'Your wallet needs a small XLM balance to activate before it can send or claim. Add XLM to the account, then try again.',
    );
  }
  const response = await fetch(
    `https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`,
  );
  if (!response.ok) {
    throw new Error('Could not activate your wallet. Please try again shortly.');
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    try {
      await server.getAccount(publicKey);
      await waitForHorizonAccount(publicKey);
      return true;
    } catch {
      // Friendbot usually creates the account within a couple of seconds.
    }
  }
  throw new Error(
    'Your wallet activation is taking longer than expected. Try again in a moment.',
  );
}

/** Returns issued token contract IDs the fee recipient account cannot hold. */
export async function getUnsupportedFeeRecipientTokens(
  feeRecipient: string,
  tokenAddresses: string[],
): Promise<string[]> {
  const unique = Array.from(new Set(tokenAddresses.filter(Boolean)));
  if (!unique.length || !isValidStellarPublicKey(feeRecipient)) return [];
  const nativeSacId =
    config.xlmSacId || Asset.native().contractId(networkPassphrase());
  const issued = unique.filter((token) => token !== nativeSacId);
  if (!issued.length) return [];
  const response = await fetch(
    `${config.horizonUrl}/accounts/${encodeURIComponent(feeRecipient)}`,
  );
  if (!response.ok) {
    throw new Error(
      'Could not verify the Claim all fee recipient right now. Try again in a moment.',
    );
  }
  const account = (await response.json()) as {
    balances?: Array<Record<string, unknown>>;
  };
  const supported = new Set<string>([nativeSacId]);
  for (const balance of account.balances ?? []) {
    if (balance.asset_type === 'native') continue;
    const code = typeof balance.asset_code === 'string' ? balance.asset_code : '';
    const issuer =
      typeof balance.asset_issuer === 'string' ? balance.asset_issuer : '';
    if (!code || !issuer) continue;
    try {
      supported.add(new Asset(code, issuer).contractId(networkPassphrase()));
    } catch {
      // Ignore malformed balance entries from external responses.
    }
  }
  return issued.filter((token) => !supported.has(token));
}

function requireContractId(id: string, label: string): string {
  const value = id.trim();
  if (!value) throw new Error(`${label} is not configured.`);
  return value;
}

export async function getAccount(publicKey: string) {
  return server.getAccount(publicKey);
}

export type SimulationResult = {
  preparedTxXdr: string;
  simulation: rpc.Api.SimulateTransactionResponse;
};

export async function simulateContractCall(params: {
  publicKey: string;
  contractId: string;
  method: string;
  args: xdr.ScVal[];
}): Promise<SimulationResult> {
  const account = await getAccount(params.publicKey);
  const contract = new Contract(requireContractId(params.contractId, 'Contract ID'));
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(),
  })
    .addOperation(contract.call(params.method, ...params.args))
    .setTimeout(60)
    .build();

  const simulation = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(simulation.error || 'Soroban simulation failed.');
  }
  const prepared = rpc.assembleTransaction(tx, simulation).build();
  return { preparedTxXdr: prepared.toXDR(), simulation };
}

export async function getMissingTrustlines(
  publicKey: string,
  assets: AutoTrustAsset[],
): Promise<AutoTrustAsset[]> {
  if (!assets.length) return [];
  const response = await fetch(
    `${config.horizonUrl}/accounts/${encodeURIComponent(publicKey)}`,
  );
  if (response.status === 404) {
    throw new Error('Your wallet account is not active yet.');
  }
  if (!response.ok) {
    throw new Error('Could not check your wallet assets right now.');
  }
  const account = (await response.json()) as {
    balances?: Array<Record<string, unknown>>;
  };
  const existing = new Set(
    (account.balances ?? []).map((balance) => {
      const code = typeof balance.asset_code === 'string' ? balance.asset_code : '';
      const issuer =
        typeof balance.asset_issuer === 'string' ? balance.asset_issuer : '';
      return `${code}:${issuer}`;
    }),
  );
  return assets.filter((asset) => !existing.has(`${asset.code}:${asset.issuer}`));
}

export function assetContractId(asset: AutoTrustAsset): string {
  return new Asset(asset.code, asset.issuer).contractId(networkPassphrase());
}

export async function buildChangeTrustTransactionXdr(input: {
  publicKey: string;
  assets: AutoTrustAsset[];
}): Promise<string> {
  if (!input.assets.length) throw new Error('No assets to add.');
  const account = await getAccount(input.publicKey);
  const builder = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(),
  });
  for (const asset of input.assets) {
    builder.addOperation(
      Operation.changeTrust({ asset: new Asset(asset.code, asset.issuer) }),
    );
  }
  return builder.setTimeout(60).build().toXDR();
}

export async function buildPaymentTransactionXdr(input: {
  publicKey: string;
  destination: string;
  asset: Asset;
  amount: string;
}): Promise<string> {
  const account = await getAccount(input.publicKey);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(),
  })
    .addOperation(
      Operation.payment({
        destination: input.destination,
        asset: input.asset,
        amount: input.amount,
      }),
    )
    .setTimeout(60)
    .build();
  return tx.toXDR();
}

export async function submitClassicTransaction(
  signedTxXdr: string,
  action: 'payment' | 'trustline' = 'payment',
): Promise<string> {
  const response = await fetch(`${config.horizonUrl}/transactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tx: signedTxXdr }).toString(),
  });
  const result = (await response.json().catch(() => null)) as {
    hash?: string;
    successful?: boolean;
    title?: string;
    detail?: string;
    extras?: {
      result_codes?: { transaction?: string; operations?: string[] };
    };
  } | null;
  if (!response.ok || !result || result.successful === false) {
    const codes = result?.extras?.result_codes;
    const rawCodes = codes
      ? [codes.transaction, ...(codes.operations ?? [])].filter(Boolean)
      : [];
    const codeSet = new Set(rawCodes);
    if (
      codeSet.has('tx_insufficient_balance') ||
      codeSet.has('op_underfunded')
    ) {
      throw new Error(
        action === 'trustline'
          ? 'Could not add the asset trustline: not enough XLM for the account reserve.'
          : 'Payment failed: insufficient spendable balance. A small XLM reserve is kept in your account.',
      );
    }
    if (
      codeSet.has('op_no_destination') ||
      codeSet.has('op_no_trust') ||
      codeSet.has('op_not_authorized')
    ) {
      throw new Error(
        action === 'trustline'
          ? 'Could not add the asset trustline: this asset issuer is not available for this wallet.'
          : 'Payment failed: the recipient account is not ready for this asset. For an unfunded wallet send at least 1 XLM, or make sure the recipient has a trustline for issued assets.',
      );
    }
    if (action === 'trustline' && codeSet.has('op_no_issuer')) {
      throw new Error(
        'Could not add the asset trustline: this asset issuer is not available on this network.',
      );
    }
    const detail = rawCodes.join(': ');
    throw new Error(
      detail
        ? `${action === 'trustline' ? 'Trustline setup failed' : 'Payment failed'}: ${detail}`
        : action === 'trustline'
          ? `Trustline setup could not be submitted (${response.status}).`
          : `Payment could not be submitted (${response.status}).`,
    );
  }
  if (!result.hash) throw new Error('Transaction submitted without a transaction hash.');
  return result.hash;
}

export async function submitClassicPayment(signedTxXdr: string): Promise<string> {
  return submitClassicTransaction(signedTxXdr, 'payment');
}

export async function sendSignedTransaction(signedTxXdr: string): Promise<rpc.Api.GetTransactionResponse> {
  const tx = TransactionBuilder.fromXDR(signedTxXdr, networkPassphrase());
  const send = await server.sendTransaction(tx);
  if (send.status === 'ERROR') {
    throw new Error('The network rejected the transaction. Refresh the page and try again.');
  }

  const hash = send.hash;
  for (let i = 0; i < 30; i++) {
    const result = await server.getTransaction(hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return result;
    if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error('The transaction failed. No funds were moved.');
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`Transaction ${hash} was submitted but not confirmed before timeout.`);
}

export function buildFundArgs(input: {
  funder: string;
  token: string;
  identityType: IdentityTypeName;
  identityValue: string;
  verifier: string;
  amountStroops: bigint;
  refundWindowSeconds: bigint;
  refunder?: string;
  reference: Uint8Array;
}): xdr.ScVal[] {
  return [
    nativeToScVal(Address.fromString(input.funder), { type: 'address' }),
    nativeToScVal(Address.fromString(input.token), { type: 'address' }),
    nativeToScVal(new TextEncoder().encode(normalizeIdentityValue(input.identityType, input.identityValue)), { type: 'bytes' }),
    nativeToScVal(Address.fromString(input.verifier), { type: 'address' }),
    nativeToScVal(input.amountStroops, { type: 'i128' }),
    nativeToScVal(input.refundWindowSeconds, { type: 'u64' }),
    input.refunder
      ? nativeToScVal(Address.fromString(input.refunder), { type: 'address' })
      : xdr.ScVal.scvVoid(),
    nativeToScVal(input.reference, { type: 'bytes' }),
  ];
}

export function buildClaimArgs(input: {
  id: bigint;
  owner: string;
  proofPayloadBase64?: string;
}): xdr.ScVal[] {
  // Soroban encodes Option<T> as scvVoid for None and the bare T ScVal for Some.
  const proof = input.proofPayloadBase64?.trim()
    ? nativeToScVal(bytesFromBase64(input.proofPayloadBase64), { type: 'bytes' })
    : xdr.ScVal.scvVoid();
  return [
    nativeToScVal(input.id, { type: 'u64' }),
    nativeToScVal(Address.fromString(input.owner), { type: 'address' }),
    proof,
  ];
}

export function buildRefreshArgs(input: {
  verifier: string;
  identityType: IdentityTypeName;
  identityValue: string;
  owner: string;
  proofPayloadBase64: string;
}): xdr.ScVal[] {
  return [
    nativeToScVal(Address.fromString(input.verifier), { type: 'address' }),
    nativeToScVal(new TextEncoder().encode(normalizeIdentityValue(input.identityType, input.identityValue)), { type: 'bytes' }),
    nativeToScVal(Address.fromString(input.owner), { type: 'address' }),
    nativeToScVal(bytesFromBase64(input.proofPayloadBase64), { type: 'bytes' }),
  ];
}

export function buildRefundArgs(id: bigint): xdr.ScVal[] {
  return [nativeToScVal(id, { type: 'u64' })];
}

export type BatchClaim = {
  vault: string;
  id: bigint;
  proofPayloadBase64?: string;
};

export function buildClaimAllArgs(input: {
  owner: string;
  claims: BatchClaim[];
}): xdr.ScVal[] {
  const claims = input.claims.map((claim) => {
    const proof = claim.proofPayloadBase64?.trim()
      ? nativeToScVal(bytesFromBase64(claim.proofPayloadBase64), { type: 'bytes' })
      : xdr.ScVal.scvVoid();
    return xdr.ScVal.scvVec([
      nativeToScVal(Address.fromString(claim.vault), { type: 'address' }),
      nativeToScVal(claim.id, { type: 'u64' }),
      proof,
    ]);
  });
  return [
    nativeToScVal(Address.fromString(input.owner), { type: 'address' }),
    xdr.ScVal.scvVec(claims),
  ];
}

export type OwnerCacheRecord = {
  verifier: string;
  identityHash: string;
  walletHash: string;
  iat: bigint;
  keySetRevision: bigint;
};

async function simulateReadOnly(contractId: string, method: string, args: xdr.ScVal[]) {
  const account = await getAccount(await requiredPublicKey());
  const contract = new Contract(requireContractId(contractId, 'Contract ID'));
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(),
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error || `${method} simulation failed.`);
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`${method} did not return a result.`);
  if (!sim.result?.retval) throw new Error(`${method} returned no value.`);
  return scValToNative(sim.result.retval) as Record<string, unknown>;
}

// Read-only simulations need a source account; the connected wallet address is supplied by the UI.
let readOnlyPublicKey = '';
export function setReadOnlyPublicKey(publicKey: string) {
  readOnlyPublicKey = publicKey;
}
async function requiredPublicKey(): Promise<string> {
  if (!readOnlyPublicKey) throw new Error('Connect a wallet first.');
  return readOnlyPublicKey;
}

export async function readOwnerCacheFor(
  verifier: string,
  identityHashHex: string,
): Promise<OwnerCacheRecord | null> {
  const raw = await simulateReadOnly(
    requireContractId(config.routerId, 'VITE_ROUTER_ID'),
    'owner_cache',
    [
      nativeToScVal(Address.fromString(requireContractId(verifier, 'Verifier contract ID')), { type: 'address' }),
      nativeToScVal(fromHex(identityHashHex), { type: 'bytes' }),
    ],
  );
  if (!raw || Object.keys(raw).length === 0) return null;
  return {
    verifier: asString(raw.verifier),
    identityHash: asBytesHex(raw.identity_hash),
    walletHash: asBytesHex(raw.wallet_hash),
    iat: asBigInt(raw.iat),
    keySetRevision: asBigInt(raw.key_set_revision),
  };
}

export async function readVaultIdentityType(vaultId: string): Promise<number> {
  const raw = await simulateReadOnly(requireContractId(vaultId, 'Vault contract ID'), 'identity_type', []);
  return Number(raw);
}


export async function readDepositFor(publicKey: string, depositId: bigint): Promise<DepositRecord> {
  const routerId = requireContractId(config.routerId, 'VITE_ROUTER_ID');
  const account = await getAccount(publicKey);
  const contract = new Contract(routerId);
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: networkPassphrase(),
  })
    .addOperation(contract.call('deposit', nativeToScVal(depositId, { type: 'u64' })))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error || 'Deposit lookup simulation failed.');
  if (!rpc.Api.isSimulationSuccess(sim)) throw new Error('Deposit lookup did not return a result.');
  const retval = sim.result?.retval;
  if (!retval) throw new Error('Deposit lookup returned no value.');
  const native = scValToNative(retval) as Record<string, unknown>;
  return normalizeDeposit(native);
}

function asString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Address) return value.toString();
  if (value && typeof value === 'object' && 'toString' in value) return String(value);
  return '';
}

function asBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(value);
  if (typeof value === 'string') return BigInt(value);
  return 0n;
}

function asBytesHex(value: unknown): string {
  if (value instanceof Uint8Array) return toHex(value);
  if (value instanceof Buffer) return toHex(new Uint8Array(value));
  if (typeof value === 'string') return value;
  return '';
}

function normalizeDeposit(raw: Record<string, unknown>): DepositRecord {
  return {
    id: asBigInt(raw.id),
    funder: asString(raw.funder),
    vault: asString(raw.vault),
    verifier: asString(raw.verifier),
    identityHash: asBytesHex(raw.identity_hash),
    token: asString(raw.token),
    amount: asBigInt(raw.amount),
    feeBps: Number(raw.fee_bps ?? 0),
    fundedAt: asBigInt(raw.funded_at),
    refundWindow: asBigInt(raw.refund_window),
    refunder: raw.refunder ? asString(raw.refunder) : null,
    reference: asBytesHex(raw.reference),
    consumed: Boolean(raw.consumed),
  };
}

export function explorerTxUrl(hash: string): string {
  const base = config.stellarNetwork === 'public'
    ? 'https://stellar.expert/explorer/public/tx/'
    : `https://stellar.expert/explorer/${config.stellarNetwork}/tx/`;
  return `${base}${hash}`;
}
