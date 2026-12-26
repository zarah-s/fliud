import {
  IDENTITY_TYPES,
  displayIdentityValue,
  normalizeIdentityValue,
  validateIdentityValue,
  type IdentityTypeName,
} from './types';

export type PaymentLinkInput = {
  identityType: IdentityTypeName;
  identityValue: string;
  amount?: string;
  asset?: string;
  network?: string;
  source?: string;
  siteUrl?: string;
};

export const PAYMENT_LINK_VERSION = 1;

const LAUNCH_SECTIONS = [
  'home',
  'portfolio',
  'inbox',
  'send',
  'receive',
  'swap',
  'profile',
] as const;
export type LaunchSection = (typeof LAUNCH_SECTIONS)[number];

export type ParsedPaymentLink = {
  identityType: IdentityTypeName | null;
  identityValue: string;
  amount: string | null;
  asset: string | null;
  version: number;
  source: string | null;
  network: string | null;
  issues: string[];
  hasAction: boolean;
};

export type ParsedLaunchLink = {
  payment: ParsedPaymentLink | null;
  section: LaunchSection | null;
  version: number;
  source: string | null;
  network: string | null;
  issues: string[];
};

const MAX_VALUE_LENGTH = 254;
const MAX_AMOUNT_LENGTH = 32;
const MAX_TYPE_LENGTH = 32;
const MAX_VERSION_LENGTH = 8;
const MAX_SOURCE_LENGTH = 24;
const MAX_NETWORK_LENGTH = 12;
const MAX_OPEN_LENGTH = 16;
const ASSET_PATTERN = /^[A-Za-z0-9]{1,12}$/;
const AMOUNT_PATTERN = /^\d+(?:\.\d{1,7})?$/;
const SOURCE_PATTERN = /^[a-z0-9_-]{1,24}$/;
const NETWORK_PATTERN = /^[a-z0-9_-]{1,12}$/;
const PENDING_PAYMENT_STORAGE_KEY = 'fliud-pending-payment-v1';
const PENDING_PAYMENT_TTL_MS = 30 * 60 * 1000;

type PendingLaunchRecord = {
  savedAt: number;
  pay: string;
  type: string;
  value: string;
  amount: string;
  asset: string;
  v: string;
  src: string;
  net: string;
  open: string;
};

let memoryPendingPayment: string | null = null;

function clearStoredPendingPayment() {
  memoryPendingPayment = null;
  try {
    window.sessionStorage.removeItem(PENDING_PAYMENT_STORAGE_KEY);
  } catch {
    // Storage can be unavailable in restricted browser modes.
  }
}

function writeStoredPendingPayment(record: PendingLaunchRecord) {
  const serialized = JSON.stringify(record);
  memoryPendingPayment = serialized;
  try {
    window.sessionStorage.setItem(PENDING_PAYMENT_STORAGE_KEY, serialized);
  } catch {
    // The in-memory copy still survives re-renders in this tab.
  }
}

function readStoredPendingPayment() {
  try {
    const stored = window.sessionStorage.getItem(PENDING_PAYMENT_STORAGE_KEY);
    if (stored) return stored;
  } catch {
    // Fall back to the in-memory copy below.
  }
  return memoryPendingPayment;
}

function rememberPendingPayment(params: URLSearchParams) {
  const record: PendingLaunchRecord = {
    savedAt: Date.now(),
    pay: params.get('pay') ?? '',
    type: params.get('type') ?? '',
    value: params.get('value') ?? '',
    amount: params.get('amount') ?? '',
    asset: params.get('asset') ?? '',
    v: params.get('v') ?? '',
    src: params.get('src') ?? '',
    net: params.get('net') ?? '',
    open: params.get('open') ?? '',
  };
  if (
    record.pay.length > 4 ||
    record.type.length > MAX_TYPE_LENGTH ||
    record.value.length > MAX_VALUE_LENGTH ||
    record.amount.length > MAX_AMOUNT_LENGTH ||
    record.asset.length > 12 ||
    record.v.length > MAX_VERSION_LENGTH ||
    record.src.length > MAX_SOURCE_LENGTH ||
    record.net.length > MAX_NETWORK_LENGTH ||
    record.open.length > MAX_OPEN_LENGTH
  ) {
    return;
  }
  writeStoredPendingPayment(record);
}

function restorePendingLaunch(raw: string): ParsedLaunchLink | null {
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object') return null;
  const candidate = record as Partial<PendingLaunchRecord>;
  if (
    typeof candidate.savedAt !== 'number' ||
    !Number.isFinite(candidate.savedAt) ||
    typeof candidate.type !== 'string' ||
    typeof candidate.value !== 'string' ||
    typeof candidate.amount !== 'string' ||
    typeof candidate.asset !== 'string'
  ) {
    return null;
  }
  const age = Date.now() - candidate.savedAt;
  if (age < 0 || age > PENDING_PAYMENT_TTL_MS) return null;
  const optional = (value: unknown) => (typeof value === 'string' ? value : '');
  const restored: PendingLaunchRecord = {
    savedAt: candidate.savedAt,
    pay: optional(candidate.pay),
    type: candidate.type,
    value: candidate.value,
    amount: candidate.amount,
    asset: candidate.asset,
    v: optional(candidate.v),
    src: optional(candidate.src),
    net: optional(candidate.net),
    open: optional(candidate.open),
  };
  if (
    restored.pay.length > 4 ||
    restored.type.length > MAX_TYPE_LENGTH ||
    restored.value.length > MAX_VALUE_LENGTH ||
    restored.amount.length > MAX_AMOUNT_LENGTH ||
    restored.asset.length > 12 ||
    restored.v.length > MAX_VERSION_LENGTH ||
    restored.src.length > MAX_SOURCE_LENGTH ||
    restored.net.length > MAX_NETWORK_LENGTH ||
    restored.open.length > MAX_OPEN_LENGTH
  ) {
    return null;
  }
  const params = new URLSearchParams();
  if (restored.pay) params.set('pay', restored.pay);
  if (restored.type) params.set('type', restored.type);
  if (restored.value) params.set('value', restored.value);
  if (restored.amount) params.set('amount', restored.amount);
  if (restored.asset) params.set('asset', restored.asset);
  if (restored.v) params.set('v', restored.v);
  if (restored.src) params.set('src', restored.src);
  if (restored.net) params.set('net', restored.net);
  if (restored.open) params.set('open', restored.open);
  return parseLaunchParams(params);
}

export function clearPendingPaymentLink() {
  if (typeof window === 'undefined') return;
  clearStoredPendingPayment();
}

function validAmount(raw: string) {
  const value = raw.trim();
  if (!value) return null;
  if (value.length > MAX_AMOUNT_LENGTH || !AMOUNT_PATTERN.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  if (parsed > 1_000_000_000_000) return null;
  return value;
}

function parseLinkMetadata(params: URLSearchParams, issues: string[]) {
  const rawVersion = (params.get('v') ?? '').trim();
  let version = PAYMENT_LINK_VERSION;
  if (rawVersion) {
    if (/^\d{1,3}$/.test(rawVersion) && Number(rawVersion) >= 1) {
      version = Number(rawVersion);
      if (version > PAYMENT_LINK_VERSION) {
        issues.push(
          'This payment link was created with a newer Fliud version. Review the details carefully before sending.',
        );
      }
    } else {
      issues.push(
        'The payment link version is invalid. Review the details carefully before sending.',
      );
    }
  }
  const rawSource = (params.get('src') ?? '').trim().toLowerCase();
  const source = rawSource && SOURCE_PATTERN.test(rawSource) ? rawSource : null;
  const rawNetwork = (params.get('net') ?? '').trim().toLowerCase();
  let network: string | null = null;
  if (rawNetwork) {
    if (NETWORK_PATTERN.test(rawNetwork)) {
      network = rawNetwork;
    } else {
      issues.push('The payment link network is not valid.');
    }
  }
  return { version, source, network };
}

export function buildPaymentLink({
  identityType,
  identityValue,
  amount,
  asset,
  network,
  source = 'qr',
  siteUrl,
}: PaymentLinkInput) {
  let url: URL;
  const base = siteUrl?.trim();
  if (base) {
    try {
      url = new URL(base);
    } catch {
      url = new URL(window.location.origin);
      url.pathname = window.location.pathname || '/';
    }
  } else {
    url = new URL(window.location.origin);
    url.pathname = window.location.pathname || '/';
  }
  url.search = '';
  url.hash = '';
  url.searchParams.set('v', String(PAYMENT_LINK_VERSION));
  url.searchParams.set('pay', '1');
  url.searchParams.set('open', 'send');
  url.searchParams.set('type', identityType);
  const normalizedValue = normalizeIdentityValue(identityType, identityValue.trim());
  url.searchParams.set('value', displayIdentityValue(identityType, normalizedValue));
  const cleanAmount = amount?.trim();
  if (cleanAmount && validAmount(cleanAmount)) {
    url.searchParams.set('amount', cleanAmount);
  }
  const cleanAsset = asset?.trim().toUpperCase();
  if (cleanAsset && ASSET_PATTERN.test(cleanAsset)) {
    url.searchParams.set('asset', cleanAsset);
  }
  const cleanNetwork = network?.trim().toLowerCase();
  if (cleanNetwork && NETWORK_PATTERN.test(cleanNetwork)) {
    url.searchParams.set('net', cleanNetwork);
  }
  const cleanSource = source.trim().toLowerCase();
  if (cleanSource && SOURCE_PATTERN.test(cleanSource)) {
    url.searchParams.set('src', cleanSource);
  }
  return url.toString();
}

export function parsePaymentParams(params: URLSearchParams): ParsedPaymentLink {
  const issues: string[] = [];
  const metadata = parseLinkMetadata(params, issues);
  const hasAction =
    params.get('pay') === '1' ||
    (params.has('type') && params.has('value'));
  if (!hasAction) {
    return {
      identityType: null,
      identityValue: '',
      amount: null,
      asset: null,
      ...metadata,
      issues,
      hasAction: false,
    };
  }

  const rawType = (params.get('type') ?? '').trim().toLowerCase();
  const rawValue = (params.get('value') ?? '').trim();
  const rawAmount = (params.get('amount') ?? '').trim();
  const rawAsset = (params.get('asset') ?? '').trim().toUpperCase();

  let identityType: IdentityTypeName | null = null;
  if (rawType) {
    const match = IDENTITY_TYPES.find((item) => item.name === rawType);
    if (match) {
      identityType = match.name;
    } else {
      issues.push('The QR code uses an unsupported identity type.');
    }
  } else {
    issues.push('The QR code is missing an identity type.');
  }

  let identityValue = '';
  if (rawValue) {
    if (rawValue.length > MAX_VALUE_LENGTH) {
      issues.push('The QR code identity value is too long.');
    } else {
      identityValue = rawValue;
      if (identityType) {
        const valueError = validateIdentityValue(identityType, rawValue);
        if (valueError) {
          issues.push(`The QR code identity value needs attention: ${valueError}`);
        }
      }
    }
  } else {
    issues.push('The QR code is missing an identity value.');
  }

  let amount: string | null = null;
  if (rawAmount) {
    amount = validAmount(rawAmount);
    if (!amount) {
      issues.push('The QR code amount is not a valid positive amount. Enter it again.');
    }
  }

  let asset: string | null = null;
  if (rawAsset) {
    if (ASSET_PATTERN.test(rawAsset)) {
      asset = rawAsset.toUpperCase();
    } else {
      issues.push('The QR code token symbol is not valid. Choose a token again.');
    }
  }

  return {
    identityType,
    identityValue,
    amount,
    asset,
    ...metadata,
    issues,
    hasAction: true,
  };
}

function parseLaunchParams(params: URLSearchParams): ParsedLaunchLink | null {
  const payment = parsePaymentParams(params);
  const rawOpen = (params.get('open') ?? '').trim().toLowerCase();
  let section: LaunchSection | null = null;
  if ((LAUNCH_SECTIONS as readonly string[]).includes(rawOpen)) {
    section = rawOpen as LaunchSection;
  }
  if (payment.hasAction) {
    section = 'send';
  }
  if (!payment.hasAction && !section) return null;
  return {
    payment: payment.hasAction ? payment : null,
    section,
    version: payment.version,
    source: payment.source,
    network: payment.network,
    issues: payment.issues,
  };
}

export function parsePaymentUrl(raw: string): ParsedPaymentLink {
  const text = raw.trim();
  if (!text) {
    return {
      identityType: null,
      identityValue: '',
      amount: null,
      asset: null,
      version: PAYMENT_LINK_VERSION,
      source: null,
      network: null,
      issues: ['The QR code is empty.'],
      hasAction: false,
    };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    try {
      url = new URL(text, window.location.origin);
    } catch {
      return {
        identityType: null,
        identityValue: '',
        amount: null,
        asset: null,
        version: PAYMENT_LINK_VERSION,
        source: null,
        network: null,
        issues: ['This QR code does not contain a Fliud payment link.'],
        hasAction: false,
      };
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return {
      identityType: null,
      identityValue: '',
      amount: null,
      asset: null,
      version: PAYMENT_LINK_VERSION,
      source: null,
      network: null,
      issues: ['This QR code does not contain a Fliud payment link.'],
      hasAction: false,
    };
  }
  const parsed = parsePaymentParams(url.searchParams);
  if (!parsed.hasAction) {
    return {
      ...parsed,
      issues: ['This QR code does not contain a Fliud payment link.'],
    };
  }
  return parsed;
}

export function readInitialLaunchLink(): ParsedLaunchLink | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  if (
    params.has('pay') ||
    params.has('type') ||
    params.has('value') ||
    params.has('open')
  ) {
    const parsed = parseLaunchParams(params);
    if (parsed) {
      rememberPendingPayment(params);
      for (const key of [
        'v',
        'pay',
        'open',
        'type',
        'value',
        'amount',
        'asset',
        'src',
        'net',
      ]) {
        params.delete(key);
      }
      const query = params.toString();
      const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
      window.history.replaceState(null, '', nextUrl);
      return parsed;
    }
  }
  const stored = readStoredPendingPayment();
  if (!stored) return null;
  const restored = restorePendingLaunch(stored);
  if (!restored) clearStoredPendingPayment();
  return restored;
}
