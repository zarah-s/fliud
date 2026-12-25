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
};

export type ParsedPaymentLink = {
  identityType: IdentityTypeName | null;
  identityValue: string;
  amount: string | null;
  asset: string | null;
  issues: string[];
  hasAction: boolean;
};

const MAX_VALUE_LENGTH = 254;
const MAX_AMOUNT_LENGTH = 32;
const ASSET_PATTERN = /^[A-Za-z0-9]{1,12}$/;
const AMOUNT_PATTERN = /^\d+(?:\.\d{1,7})?$/;

function validAmount(raw: string) {
  const value = raw.trim();
  if (!value) return null;
  if (value.length > MAX_AMOUNT_LENGTH || !AMOUNT_PATTERN.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  if (parsed > 1_000_000_000_000) return null;
  return value;
}

export function buildPaymentLink({
  identityType,
  identityValue,
  amount,
  asset,
}: PaymentLinkInput) {
  const url = new URL(window.location.origin);
  url.pathname = window.location.pathname || '/';
  url.search = '';
  url.hash = '';
  url.searchParams.set('pay', '1');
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
  return url.toString();
}

export function parsePaymentParams(params: URLSearchParams): ParsedPaymentLink {
  const issues: string[] = [];
  const hasAction =
    params.get('pay') === '1' ||
    (params.has('type') && params.has('value'));
  if (!hasAction) {
    return {
      identityType: null,
      identityValue: '',
      amount: null,
      asset: null,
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
    issues,
    hasAction: true,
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
        issues: ['This QR code does not contain a HandlePay payment link.'],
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
      issues: ['This QR code does not contain a HandlePay payment link.'],
      hasAction: false,
    };
  }
  const parsed = parsePaymentParams(url.searchParams);
  if (!parsed.hasAction) {
    return {
      ...parsed,
      issues: ['This QR code does not contain a HandlePay payment link.'],
    };
  }
  return parsed;
}

export function readInitialPaymentLink() {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  if (!params.has('pay') && !params.has('type') && !params.has('value')) {
    return null;
  }
  const parsed = parsePaymentParams(params);
  if (!parsed.hasAction) return null;
  params.delete('pay');
  params.delete('type');
  params.delete('value');
  params.delete('amount');
  params.delete('asset');
  const query = params.toString();
  const nextUrl = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`;
  window.history.replaceState(null, '', nextUrl);
  return parsed;
}
