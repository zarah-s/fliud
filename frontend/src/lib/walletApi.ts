export type LinkedIdentityView = { type: string; value: string };

export type WalletProfile = {
  id: string;
  stellarAddress: string | null;
  linkedIdentities: LinkedIdentityView[];
};

export type WalletBalance = {
  asset: string;
  code: string;
  issuer: string | null;
  name: string;
  isNative: boolean;
  amount: string;
  priceUsd: number | null;
  change24h: number | null;
  valueUsd: number | null;
};

export type WalletPricingMeta = {
  stale: boolean;
  retryAfterMs: number | null;
};

export type WalletBalances = {
  address: string | null;
  accountExists: boolean;
  balances: WalletBalance[];
  totalUsd: number;
  hasUnpricedBalances: boolean;
  nativeReserve?: string;
  pricing?: WalletPricingMeta;
};

export type InboxDeposit = {
  deposit_id: string;
  identity_hash: string;
  identity_type: string | null;
  vault_address: string;
  verifier_address: string;
  funder_address: string;
  refunder_address: string | null;
  token_address: string;
  token_symbol: string | null;
  token_decimals: number | null;
  amount: string;
  fee_bps: number;
  fee_amount: string;
  net_amount: string;
  funded_at: string;
  refund_window: string;
  consumed: boolean;
  status: string;
  claimable: boolean;
};

export type InboxFilter = 'unclaimed' | 'window-ended' | 'all';

export type WalletInboxCounts = {
  all: number;
  unclaimed: number;
  windowEnded: number;
};

export type WalletInboxPagination = {
  page: number;
  pageSize: number;
  total: number;
  pageCount: number;
};

export type WalletInbox = {
  synced: boolean;
  deposits: InboxDeposit[];
  counts: WalletInboxCounts;
  pagination: WalletInboxPagination;
};

export type WalletClaimableInbox = {
  synced: boolean;
  deposits: InboxDeposit[];
};

export type WalletActivity = InboxDeposit & {
  direction: 'sent' | 'received';
  reference: string;
  kind?: 'deposit' | 'transfer' | 'claim';
  counterparty_address?: string | null;
  tx_hash?: string | null;
  refundable?: boolean;
  refund_deadline?: string | null;
};

export type RecipientPreview = {
  verifiable: boolean;
  found: boolean;
  provider: string;
  displayName: string | null;
  username: string | null;
  avatarUrl: string | null;
  bio: string | null;
  profileUrl: string | null;
  note: string;
  status: 'success' | 'warning' | 'error';
  resolution?: 'exact' | 'resolved' | 'ambiguous' | 'fallback' | null;
  resolvedIdentity?: string | null;
  resolutionMatches?: string[] | null;
};

export type WalletActivityResponse = { synced: boolean; activity: WalletActivity[] };

export type FeePolicy = {
  transferFeeBps: number;
  bulkClaimFeeBps: number;
  feeRecipient: string | null;
};

export type PreparedClaimDeposit = {
  deposit_id: string;
  identity_hash: string;
  vault_address: string;
  verifier_address: string;
  funder_address: string;
  refunder_address: string | null;
  token_address: string;
  token_symbol: string | null;
  token_decimals: number | null;
  amount: string;
  fee_bps: number;
  fee_amount: string;
  net_amount: string;
  funded_at: string;
  refund_window: string;
  reference: string;
  consumed: boolean;
  status: string;
};

export type PreparedClaim = {
  deposit: PreparedClaimDeposit;
  owner: string;
  proofPayload: string | null;
  proofSource: 'owner_cache' | 'proof_cache';
  expiresAt?: number;
};

export type PreparedRefund = {
  deposit: PreparedClaimDeposit;
  recipient: string;
};

async function request<T>(
  path: string,
  identityToken: string,
  init?: RequestInit,
): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  let response: Response;
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`/api${path}`, {
        ...init,
        headers: {
          'privy-id-token': identityToken,
          ...(init?.body ? { 'content-type': 'application/json' } : {}),
          ...init?.headers,
        },
      });
      break;
    } catch (error) {
      if (method !== 'GET' || attempt >= 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 600));
    }
  }
  const result = await response.json().catch(() => null) as { error?: string } | null;
  if (!response.ok) throw new Error(result?.error ?? `Wallet service returned ${response.status}`);
  return result as T;
}

export const getWalletProfile = (token: string) => request<WalletProfile>('/me', token);
export const getFeePolicy = (token: string) => request<FeePolicy>('/fees', token);
export const registerWallet = (token: string, address: string) =>
  request<{ address: string }>('/wallet', token, {
    method: 'POST',
    body: JSON.stringify({ address }),
  });
export const getWalletBalances = (token: string) => request<WalletBalances>('/balances', token);
export const getWalletInbox = (
  token: string,
  params?: { filter?: InboxFilter; page?: number; pageSize?: number },
) => {
  const search = new URLSearchParams();
  if (params?.filter) search.set('filter', params.filter);
  if (params?.page) search.set('page', String(params.page));
  if (params?.pageSize) search.set('pageSize', String(params.pageSize));
  const query = search.toString();
  return request<WalletInbox>(`/inbox${query ? `?${query}` : ''}`, token);
};
export const getWalletClaimableInbox = (token: string) =>
  request<WalletClaimableInbox>('/inbox/claimable', token);
export const getWalletActivity = (token: string) =>
  request<WalletActivityResponse>('/activity', token);
export const getRecipientPreview = (token: string, type: string, value: string) =>
  request<RecipientPreview>(
    `/recipients/preview?type=${encodeURIComponent(type)}&value=${encodeURIComponent(value)}`,
    token,
  );
export const prepareClaim = (token: string, depositId: string) =>
  request<PreparedClaim>('/claims/prepare', token, {
    method: 'POST',
    body: JSON.stringify({ depositId }),
  });
export const prepareRefund = (token: string, depositId: string) =>
  request<PreparedRefund>('/refunds/prepare', token, {
    method: 'POST',
    body: JSON.stringify({ depositId }),
  });
