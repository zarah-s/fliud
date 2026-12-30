import { getIdentityToken } from '@privy-io/react-auth';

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
  pending?: boolean;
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

export type WalletPriceQuote = {
  priceUsd: number | null;
  change24h: number | null;
  stale: boolean;
};

export type WalletPriceQuotes = {
  quotes: Record<string, WalletPriceQuote>;
  pricing: WalletPricingMeta;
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

export type WalletActivityKind = 'deposit' | 'transfer' | 'claim' | 'refund';

export type WalletActivity = InboxDeposit & {
  direction: 'sent' | 'received';
  reference: string;
  kind?: WalletActivityKind;
  counterparty_address?: string | null;
  tx_hash?: string | null;
  origin_tx_hash?: string | null;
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

function errorMessageFrom(value: unknown): string | null {
  if (typeof value === 'string') {
    const message = value.trim();
    return message && !/^\d{3}$/.test(message) ? message : null;
  }
  if (value && typeof value === 'object' && 'message' in value) {
    return errorMessageFrom((value as { message?: unknown }).message);
  }
  return null;
}

function statusFallbackMessage(status: number): string {
  if (status === 429) return 'Too many requests. Please wait a moment and try again.';
  if (status === 400 || status === 422) {
    return 'That request could not be completed. Please check the details and try again.';
  }
  if (status === 401 || status === 403) {
    return 'Your session is no longer valid. Please sign in again.';
  }
  if (status === 404) return 'That item could not be found. Refresh and try again.';
  if (status === 409) return 'That action is no longer available. Refresh and try again.';
  if (status >= 500) {
    return 'The wallet service is temporarily unavailable. Please try again shortly.';
  }
  return 'The wallet service could not complete that request. Please try again.';
}

async function request<T>(
  path: string,
  identityToken: string,
  init?: RequestInit,
): Promise<T> {
  const method = (init?.method ?? 'GET').toUpperCase();
  let activeToken = identityToken;
  let authRetried = false;
  let attempt = 0;
  let response: Response;
  for (;;) {
    const controller =
      method === 'GET' && !init?.signal ? new AbortController() : null;
    const timeoutId = controller
      ? window.setTimeout(() => controller.abort(), 24_000)
      : null;
    try {
      response = await fetch(`/api${path}`, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
        headers: {
          'privy-id-token': activeToken,
          ...(init?.body ? { 'content-type': 'application/json' } : {}),
          ...init?.headers,
        },
      });
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      if (response.status === 401 && !authRetried) {
        authRetried = true;
        await response.body?.cancel().catch(() => undefined);
        const freshToken = await getIdentityToken().catch(() => null);
        if (freshToken && freshToken !== activeToken) {
          activeToken = freshToken;
          attempt = 0;
          continue;
        }
      }
      if (
        method === 'GET' &&
        (response.status === 408 ||
          response.status === 429 ||
          response.status >= 500) &&
        attempt < 1
      ) {
        await response.body?.cancel().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 600));
        attempt += 1;
        continue;
      }
      break;
    } catch (error) {
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      if (method !== 'GET' || attempt >= 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 600));
      attempt += 1;
    }
  }
  const text = await response.text().catch(() => '');
  let result: unknown = null;
  if (text) {
    try {
      result = JSON.parse(text);
    } catch {
      result = null;
    }
  }
  if (!response.ok) {
    const body = result && typeof result === 'object' ? result as {
      error?: unknown;
      message?: unknown;
    } : null;
    const message =
      errorMessageFrom(body?.error) ??
      errorMessageFrom(body?.message) ??
      statusFallbackMessage(response.status);
    throw new Error(message);
  }
  return result as T;
}

export const getWalletProfile = (token: string) => request<WalletProfile>('/me', token);
export const getFeePolicy = (token: string) => request<FeePolicy>('/fees', token);
export const registerWallet = (token: string, address: string) =>
  request<{ address: string }>('/wallet', token, {
    method: 'POST',
    body: JSON.stringify({ address }),
  });
export const getWalletBalances = (
  token: string,
  options?: { includePrices?: boolean },
) =>
  request<WalletBalances>(
    `/balances${options?.includePrices === false ? '?prices=0' : ''}`,
    token,
  );
export const getWalletPrices = (token: string, assets: string[]) =>
  request<WalletPriceQuotes>(
    `/balances/prices${
      assets.length ? `?assets=${encodeURIComponent(assets.join(','))}` : ''
    }`,
    token,
  );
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
