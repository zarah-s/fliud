import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  getIdentityToken,
  useIdentityToken,
  useLinkAccount,
  useModalStatus,
  usePrivy,
  useUnlinkEmail,
  useUnlinkFarcaster,
  useUnlinkOAuth,
  useUnlinkPhone,
  useUnlinkTelegram,
  useUser,
} from '@privy-io/react-auth';
import { useCreateWallet, useSignRawHash } from '@privy-io/react-auth/extended-chains';
import { Asset, Keypair, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import type { Transaction } from '@stellar/stellar-sdk';
import { config, vaultIdForType } from './config';
import { TokenLogo } from './components/TokenLogo';
import {
  downloadReceiptPdf,
  downloadReceiptPng,
  downloadStatementCsv,
  downloadStatementPdf,
  networkDisplayName,
  shareReceiptPng,
} from './lib/documents';
import type {
  ReceiptData,
  ReceiptLine,
  StatementData,
  StatementDocumentRow,
  StatementSummaryRow,
} from './lib/documents';
import { decodeQrImageFile, makeQrDataUrl } from './lib/qr';
import {
  formatFriendlyDate,
  formatFriendlyDateTime,
  formatFriendlyDateTimeFromSeconds,
  formatFriendlyTime,
  parseUnixSeconds,
} from './lib/dates';
import {
  buildPaymentLink,
  clearPendingPaymentLink,
  parsePaymentUrl,
  readInitialLaunchLink,
} from './lib/paymentLinks';
import type { ParsedLaunchLink, ParsedPaymentLink } from './lib/paymentLinks';
import {
  IDENTITY_TYPES,
  displayIdentityValue,
  identityHashHex,
  isValidStellarPublicKey,
  normalizeIdentityValue,
  validateIdentityValue,
} from './lib/types';
import type { IdentityTypeName } from './lib/types';
import {
  assetContractId,
  base64FromBytes,
  buildChangeTrustTransactionXdr,
  buildClaimAllArgs,
  buildClaimArgs,
  buildFundArgs,
  buildPaymentTransactionXdr,
  buildRefundArgs,
  bytesFromBase64,
  ensureAccountForTransaction,
  explorerTxUrl,
  feeForAmount,
  formatAmount,
  fromHex,
  getMissingTrustlines,
  getUnsupportedFeeRecipientTokens,
  grossForNetAmount,
  MAX_REFUND_WINDOW_SECONDS,
  maxNetForGrossAmount,
  MIN_REFUND_WINDOW_SECONDS,
  networkPassphrase,
  parsePositiveAmount,
  randomReference,
  sendSignedTransaction,
  simulateContractCall,
  submitClassicPayment,
  submitClassicTransaction,
  toHex,
} from './lib/stellar';
import {
  getFeePolicy,
  getRecipientPreview,
  getWalletActivity,
  getWalletBalances,
  getWalletClaimableInbox,
  getWalletInbox,
  getWalletPrices,
  getWalletProfile,
  prepareClaim,
  prepareRefund,
  registerWallet,
} from './lib/walletApi';
import type {
  FeePolicy,
  InboxDeposit,
  InboxFilter,
  LinkedIdentityView,
  RecipientPreview,
  WalletActivity,
  WalletBalance,
  WalletBalances,
  WalletInbox,
  WalletInboxCounts,
  WalletInboxPagination,
  WalletPriceQuotes,
  WalletProfile,
} from './lib/walletApi';

const NAV_ITEMS = [
  { id: 'home', label: 'Home', icon: 'home' },
  { id: 'portfolio', label: 'Transactions', icon: 'transactions' },
  { id: 'inbox', label: 'Inbox', icon: 'inbox' },
  { id: 'send', label: 'Send', icon: 'send' },
  { id: 'receive', label: 'Receive', icon: 'receive' },
  { id: 'swap', label: 'Swap', icon: 'swap' },
  { id: 'profile', label: 'Profile', icon: 'profile' },
] as const;

const HIDDEN_AMOUNT = '••••••';
const SEND_HOLD_MS = 2000;
const SEND_HOLD_SECONDS = SEND_HOLD_MS / 1000;
const HAPTIC_START_MS = 8;
const HAPTIC_COMPLETE_MS = 14;

function triggerHaptic(durationMs: number) {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  navigator.vibrate(durationMs);
}

const DEFAULT_IDLE_LOCK_MINUTES = 10;
const IDLE_LOCK_MINUTES_STORAGE_KEY = 'fliud-idle-lock-minutes';
const LAST_ACTIVITY_STORAGE_KEY = 'fliud-last-activity-at-v1';
const SECTION_STORAGE_KEY = 'fliud-active-section-v1';
const SOCIAL_LINK_PROMPT_STORAGE_KEY = 'fliud-social-link-prompt-v1';
const RECEIVE_IDENTITY_STORAGE_KEY = 'fliud-receive-identity-type-v1';
const SOCIAL_LINK_PROMPT_DELAY_MS = 3200;
const IDLE_LOCK_OPTIONS = [1, 5, 10, 15, 30, 60] as const;
const PORTFOLIO_PAGE_SIZE = 8;
const INBOX_PAGE_SIZE = 6;

function readIdleLockMinutes() {
  try {
    const stored = Number(localStorage.getItem(IDLE_LOCK_MINUTES_STORAGE_KEY));
    if ((IDLE_LOCK_OPTIONS as readonly number[]).includes(stored)) return stored;
  } catch {
    // Fall back to the default when storage is unavailable.
  }
  return DEFAULT_IDLE_LOCK_MINUTES;
}

function readLastActivityAt() {
  try {
    const stored = Number(localStorage.getItem(LAST_ACTIVITY_STORAGE_KEY));
    return Number.isFinite(stored) && stored > 0 ? stored : null;
  } catch {
    return null;
  }
}

function writeLastActivityAt(timestamp: number) {
  try {
    localStorage.setItem(LAST_ACTIVITY_STORAGE_KEY, String(timestamp));
  } catch {
    // Persistence is best-effort when storage is unavailable.
  }
}

function clearLastActivityAt() {
  try {
    localStorage.removeItem(LAST_ACTIVITY_STORAGE_KEY);
  } catch {
    // Ignore storage access failures.
  }
}

function writeIdleLockMinutes(minutes: number) {
  try {
    localStorage.setItem(IDLE_LOCK_MINUTES_STORAGE_KEY, String(minutes));
  } catch {
    // Preference stays in memory when storage is unavailable.
  }
}

function formatIdleLockDuration(minutes: number) {
  if (minutes === 60) return '1 hour';
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

type Section = (typeof NAV_ITEMS)[number]['id'];

function readStoredSection(): Section {
  try {
    const stored = sessionStorage.getItem(SECTION_STORAGE_KEY);
    if (stored && NAV_ITEMS.some((item) => item.id === stored)) {
      return stored as Section;
    }
  } catch {
    // Fall back to Home when storage is unavailable.
  }
  return 'home';
}

function writeStoredSection(section: Section) {
  try {
    sessionStorage.setItem(SECTION_STORAGE_KEY, section);
  } catch {
    // Navigation still works in memory when storage is unavailable.
  }
}

function clearStoredSection() {
  try {
    sessionStorage.removeItem(SECTION_STORAGE_KEY);
  } catch {
    // Ignore storage failures.
  }
}

function readSocialLinkPromptSeen() {
  try {
    return localStorage.getItem(SOCIAL_LINK_PROMPT_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function writeSocialLinkPromptSeen() {
  try {
    localStorage.setItem(SOCIAL_LINK_PROMPT_STORAGE_KEY, '1');
  } catch {
    // The in-memory guard still prevents repeats for this session.
  }
}

function readStoredReceiveIdentityType(): IdentityTypeName | '' {
  try {
    const stored = localStorage.getItem(RECEIVE_IDENTITY_STORAGE_KEY);
    if (stored && IDENTITY_TYPES.some((item) => item.name === stored)) {
      return stored as IdentityTypeName;
    }
  } catch {
    // Fall back to the first linked identity when storage is unavailable.
  }
  return '';
}

function writeStoredReceiveIdentityType(type: IdentityTypeName) {
  try {
    localStorage.setItem(RECEIVE_IDENTITY_STORAGE_KEY, type);
  } catch {
    // The current selection still works when storage is unavailable.
  }
}

function useSingleFlight() {
  const lock = useRef(false);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  async function run<T>(key: string, action: () => Promise<T> | T): Promise<T | undefined> {
    if (lock.current) return undefined;
    lock.current = true;
    setActiveKey(key);
    try {
      return await action();
    } finally {
      lock.current = false;
      setActiveKey(null);
    }
  }
  return { activeKey, run };
}
type ExpiryPreset = '1d' | '3d' | '7d' | '14d' | '30d' | 'custom';
type IconName =
  | 'home'
  | 'transactions'
  | 'inbox'
  | 'send'
  | 'receive'
  | 'swap'
  | 'profile'
  | 'wallet'
  | 'copy'
  | 'check'
  | 'settings'
  | 'sun'
  | 'moon'
  | 'logout'
  | 'link'
  | 'shield'
  | 'chevron'
  | 'plus'
  | 'download'
  | 'eye'
  | 'eyeOff'
  | 'scan'
  | 'share'
  | 'qr';

function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  const props = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (name) {
    case 'home':
      return (
        <svg {...props}>
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5 9.5V21h14V9.5" />
          <path d="M9.5 21v-6h5v6" />
        </svg>
      );
    case 'transactions':
      return (
        <svg {...props}>
          <path d="M5.5 4.5h13v15.8l-2.6-1.7-2.6 1.7-2.6-1.7-2.6 1.7-2.6-1.7V4.5Z" />
          <path d="M8.5 8.5h7" />
          <path d="M8.5 12h7" />
          <path d="M8.5 15.5h4" />
        </svg>
      );
    case 'download':
      return (
        <svg {...props}>
          <path d="M12 4v11" />
          <path d="m7.5 10.5 4.5 4.5 4.5-4.5" />
          <path d="M5 20h14" />
        </svg>
      );
    case 'inbox':
      return (
        <svg {...props}>
          <rect x="3" y="5" width="18" height="14" rx="3" />
          <path d="M3 13h5l1.8 2.6h4.4L16 13h5" />
        </svg>
      );
    case 'send':
      return (
        <svg {...props}>
          <path d="M7 17 17 7" />
          <path d="M8 7h9v9" />
        </svg>
      );
    case 'receive':
      return (
        <svg {...props}>
          <path d="M17 7 7 17" />
          <path d="M16 17H7V8" />
        </svg>
      );
    case 'swap':
      return (
        <svg {...props}>
          <path d="M4 8h14" />
          <path d="m14 4 4 4-4 4" />
          <path d="M20 16H6" />
          <path d="m10 12-4 4 4 4" />
        </svg>
      );
    case 'profile':
      return (
        <svg {...props}>
          <circle cx="12" cy="8" r="4" />
          <path d="M4.5 20.5c.8-3.8 3.8-5.5 7.5-5.5s6.7 1.7 7.5 5.5" />
        </svg>
      );
    case 'wallet':
      return (
        <svg {...props}>
          <rect x="3" y="6" width="18" height="13" rx="3" />
          <path d="M3 10h18" />
          <circle cx="16.5" cy="14.5" r="1" />
        </svg>
      );
    case 'copy':
      return (
        <svg {...props}>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15V6a2 2 0 0 1 2-2h9" />
        </svg>
      );
    case 'check':
      return (
        <svg {...props}>
          <path d="m5 12 4.5 4.5L19 7" />
        </svg>
      );
    case 'settings':
      return (
        <svg {...props}>
          <path d="M4 7h10" />
          <path d="M18 7h2" />
          <circle cx="16" cy="7" r="2" />
          <path d="M4 17h2" />
          <path d="M10 17h10" />
          <circle cx="8" cy="17" r="2" />
        </svg>
      );
    case 'sun':
      return (
        <svg {...props}>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" />
        </svg>
      );
    case 'moon':
      return (
        <svg {...props}>
          <path d="M20 15.5A8.5 8.5 0 0 1 8.5 4 8.5 8.5 0 1 0 20 15.5z" />
        </svg>
      );
    case 'logout':
      return (
        <svg {...props}>
          <path d="M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4" />
          <path d="m16 17 5-5-5-5" />
          <path d="M21 12H9" />
        </svg>
      );
    case 'link':
      return (
        <svg {...props}>
          <path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1" />
          <path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1" />
        </svg>
      );
    case 'shield':
      return (
        <svg {...props}>
          <path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.4 7.5 9.5 4.4-1.1 7.5-4.9 7.5-9.5V6L12 3z" />
          <path d="m8.5 12 2.3 2.3 4.7-4.7" />
        </svg>
      );
    case 'chevron':
      return (
        <svg {...props}>
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
    case 'plus':
      return (
        <svg {...props}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'eye':
      return (
        <svg {...props}>
          <path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
    case 'eyeOff':
      return (
        <svg {...props}>
          <path d="M3.5 3.5 20.5 20.5" />
          <path d="M10.6 5.9c.5-.1.9-.1 1.4-.1 6 0 9.5 6.2 9.5 6.2a17 17 0 0 1-2.4 3.2" />
          <path d="M6.3 7.8A17 17 0 0 0 2.5 12S6 18.2 12 18.2c1.4 0 2.7-.3 3.8-.8" />
          <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
        </svg>
      );
    case 'scan':
      return (
        <svg {...props}>
          <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8" />
          <path d="M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8" />
          <path d="M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16" />
          <path d="M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16" />
          <path d="M4 12h16" />
        </svg>
      );
    case 'share':
      return (
        <svg {...props}>
          <circle cx="18" cy="5" r="2.5" />
          <circle cx="6" cy="12" r="2.5" />
          <circle cx="18" cy="19" r="2.5" />
          <path d="m8.3 10.8 7.4-4.4" />
          <path d="m8.3 13.2 7.4 4.4" />
        </svg>
      );
    case 'qr':
      return (
        <svg {...props}>
          <rect x="4" y="4" width="6" height="6" rx="1.2" />
          <rect x="14" y="4" width="6" height="6" rx="1.2" />
          <rect x="4" y="14" width="6" height="6" rx="1.2" />
          <path d="M14 14h2.5v2.5H14z" />
          <path d="M20 14v2.5h-2.5" />
          <path d="M14 20h2.5" />
          <path d="M20 20h.01" />
        </svg>
      );
    default:
      return null;
  }
}

function NavIcon({ name, size = 21 }: { name: IconName; size?: number }) {
  const props = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.85,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  switch (name) {
    case 'home':
      return (
        <svg {...props}>
          <path d="M4 10.7 12 4l8 6.7V19a1.7 1.7 0 0 1-1.7 1.7H5.7A1.7 1.7 0 0 1 4 19v-8.3Z" />
          <path d="M9.3 20.7v-5.5a1 1 0 0 1 1-1h3.4a1 1 0 0 1 1 1v5.5" />
        </svg>
      );
    case 'transactions':
      return (
        <svg {...props}>
          <path d="M5.5 4.5h13v15.8l-2.6-1.7-2.6 1.7-2.6-1.7-2.6 1.7-2.6-1.7V4.5Z" />
          <path d="M8.5 8.5h7" />
          <path d="M8.5 12h7" />
          <path d="M8.5 15.5h4" />
        </svg>
      );
    case 'inbox':
      return (
        <svg {...props}>
          <rect x="4" y="4.5" width="16" height="15" rx="3.2" />
          <path d="M4 13.2h4l1.4 2.4h5.2l1.4-2.4h4" />
        </svg>
      );
    case 'send':
      return (
        <svg {...props}>
          <path d="M20.4 3.6 3.6 10.1l6.5 3.8 3.8 6.5 6.5-16.8Z" />
          <path d="m10.1 13.9 4.6-4.6" />
        </svg>
      );
    case 'receive':
      return (
        <svg {...props}>
          <path d="M12 3.8v10.8" />
          <path d="m7.9 10.8 4.1 4.1 4.1-4.1" />
          <path d="M4.7 16.8v1.2a2.3 2.3 0 0 0 2.3 2.3h10a2.3 2.3 0 0 0 2.3-2.3v-1.2" />
        </svg>
      );
    case 'swap':
      return (
        <svg {...props}>
          <path d="M4 8h14" />
          <path d="m14 4 4 4-4 4" />
          <path d="M20 16H6" />
          <path d="m10 12-4 4 4 4" />
        </svg>
      );
    case 'profile':
      return (
        <svg {...props}>
          <circle cx="12" cy="8.1" r="3.7" />
          <path d="M4.8 20.3c.7-3.7 3.6-5.6 7.2-5.6s6.5 1.9 7.2 5.6" />
        </svg>
      );
    default:
      return null;
  }
}

type StatusTone = 'success' | 'warning' | 'error';

function StatusIcon({ status }: { status: StatusTone }) {
  const props = {
    width: 15,
    height: 15,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  if (status === 'success') {
    return (
      <svg {...props}>
        <circle cx="12" cy="12" r="9" />
        <path d="m8 12.2 2.7 2.7 5.4-5.6" />
      </svg>
    );
  }
  if (status === 'warning') {
    return (
      <svg {...props}>
        <path d="M12 3.8 21 20H3L12 3.8Z" />
        <path d="M12 9.2v4.8" />
        <path d="M12 17.2h.01" />
      </svg>
    );
  }
  return (
    <svg {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="m9 9 6 6M15 9l-6 6" />
    </svg>
  );
}

function shortAddress(address: string | null | undefined) {
  return address && address.length > 14
    ? `${address.slice(0, 7)}…${address.slice(-6)}`
    : address || '';
}

function displayIdentity(type: string) {
  return IDENTITY_TYPES.find((identity) => identity.name === type)?.label ?? type;
}

const EMAIL_IDENTITY_TYPES = new Set<IdentityTypeName>([
  'email',
  'google_oauth',
  'linkedin_oauth',
  'apple_oauth',
]);

function detectSendIdentityType(
  value: string,
  currentType: IdentityTypeName,
): IdentityTypeName | null {
  const candidate = value.trim();
  if (!candidate) return null;
  if (
    isValidStellarPublicKey(candidate) ||
    /^G[A-Z2-7]{47,}$/.test(candidate)
  ) {
    return 'wallet';
  }
  if (/^\+[1-9]\d{0,14}$/.test(candidate)) return 'phone';
  if (
    !EMAIL_IDENTITY_TYPES.has(currentType) &&
    validateIdentityValue('email', candidate) === null
  ) {
    return 'email';
  }
  return null;
}

function isSelfRecipient(
  type: IdentityTypeName,
  value: string,
  address: string | null | undefined,
  identities: LinkedIdentityView[],
): boolean {
  const trimmed = value.trim();
  if (!trimmed || validateIdentityValue(type, trimmed) !== null) return false;
  if (type === 'wallet') return Boolean(address && trimmed === address);
  const normalized = normalizeIdentityValue(type, trimmed);
  return identities.some((identity) => {
    const identityType = identity.type as IdentityTypeName;
    if (type === 'email') {
      if (!EMAIL_IDENTITY_TYPES.has(identityType)) return false;
    } else if (identity.type !== type) {
      return false;
    }
    return (
      normalizeIdentityValue(identityType, identity.value.trim()) === normalized
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function linkedStellarAddress(accounts: unknown): string | null {
  if (!Array.isArray(accounts)) return null;
  const wallet = accounts.find((value) => {
    if (!isRecord(value) || value.type !== 'wallet' || typeof value.address !== 'string') {
      return false;
    }
    const chain = value.chainType ?? value.chain_type;
    return (chain === 'stellar' || chain === undefined) && value.address.startsWith('G');
  });
  return isRecord(wallet) && typeof wallet.address === 'string' ? wallet.address : null;
}

const LINKED_ACCOUNT_VALUE_KEYS: Record<string, { keys: string[]; lower: boolean }> = {
  email: { keys: ['address', 'email'], lower: true },
  phone: { keys: ['phoneNumber', 'number'], lower: false },
  google_oauth: { keys: ['email'], lower: true },
  twitter_oauth: { keys: ['username'], lower: true },
  discord_oauth: { keys: ['username'], lower: true },
  github_oauth: { keys: ['username'], lower: true },
  linkedin_oauth: { keys: ['email'], lower: true },
  apple_oauth: { keys: ['email'], lower: true },
  telegram: { keys: ['username'], lower: true },
  tiktok_oauth: { keys: ['username'], lower: true },
  instagram_oauth: { keys: ['username'], lower: true },
  farcaster: { keys: ['username'], lower: true },
};

function asciiLower(value: string) {
  return value.replace(/[A-Z]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) + 32),
  );
}

function linkedIdentitiesFromPrivy(accounts: unknown): LinkedIdentityView[] {
  if (!Array.isArray(accounts)) return [];
  const found: LinkedIdentityView[] = [];
  const seen = new Set<string>();
  const push = (type: string, value: string, normalized: string) => {
    const key = `${type}:${normalized}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ type, value });
  };

  for (const account of accounts) {
    if (!isRecord(account) || typeof account.type !== 'string') continue;
    const spec = LINKED_ACCOUNT_VALUE_KEYS[account.type];
    if (!spec) continue;
    const value = spec.keys
      .map((key) => account[key])
      .find(
        (candidate): candidate is string =>
          typeof candidate === 'string' && candidate.length > 0,
      );
    if (!value) continue;
    const normalized = spec.lower ? asciiLower(value) : value;
    push(account.type, value, normalized);
    if (
      account.type === 'google_oauth' ||
      account.type === 'linkedin_oauth' ||
      account.type === 'apple_oauth'
    ) {
      push('email', value, normalized);
    }
  }
  return found;
}

type PrivyIdentityEntry = LinkedIdentityView & {
  account: Record<string, unknown>;
};

function privyIdentityEntries(accounts: unknown): PrivyIdentityEntry[] {
  if (!Array.isArray(accounts)) return [];
  const found: PrivyIdentityEntry[] = [];
  const seen = new Set<string>();
  for (const account of accounts) {
    if (!isRecord(account) || typeof account.type !== 'string') continue;
    if (account.type === 'wallet') continue;
    const spec = LINKED_ACCOUNT_VALUE_KEYS[account.type];
    if (!spec) continue;
    const value = spec.keys
      .map((key) => account[key])
      .find(
        (candidate): candidate is string =>
          typeof candidate === 'string' && candidate.length > 0,
      );
    if (!value) continue;
    const normalized = spec.lower ? asciiLower(value) : value;
    const key = `${account.type}:${normalized}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ type: account.type, value, account });
  }
  return found;
}

function linkedAccountTypes(accounts: unknown): Set<string> {
  const types = new Set<string>();
  if (!Array.isArray(accounts)) return types;
  for (const account of accounts) {
    if (isRecord(account) && typeof account.type === 'string') {
      types.add(account.type);
    }
  }
  return types;
}

const PROFILE_NAME_TYPES = [
  'google_oauth',
  'twitter_oauth',
  'github_oauth',
  'discord_oauth',
  'farcaster',
  'linkedin_oauth',
  'apple_oauth',
  'email',
  'phone',
  'telegram',
  'tiktok_oauth',
  'instagram_oauth',
  'twitch_oauth',
  'spotify_oauth',
  'line_oauth',
];

function firstString(account: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = account[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function accountDisplayName(account: Record<string, unknown>) {
  switch (account.type) {
    case 'google_oauth':
    case 'linkedin_oauth':
    case 'apple_oauth':
      return firstString(account, ['name', 'email']);
    case 'twitter_oauth':
    case 'github_oauth':
      return firstString(account, ['name', 'username']);
    case 'farcaster':
      return firstString(account, ['display_name', 'username']);
    case 'email':
      return firstString(account, ['address', 'email']);
    case 'phone':
      return firstString(account, ['phoneNumber', 'number']);
    case 'discord_oauth':
    case 'telegram':
    case 'tiktok_oauth':
    case 'instagram_oauth':
    case 'twitch_oauth':
    case 'spotify_oauth':
    case 'line_oauth':
      return firstString(account, ['username', 'name', 'display_name', 'email']);
    default:
      return firstString(account, ['name', 'username', 'display_name', 'email', 'address']);
  }
}

function initialsFromName(value: string) {
  const base = value.replace(/^@/, '').split('@')[0].trim();
  if (!base) return '';
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  return parts[0].slice(0, 2).toUpperCase();
}

function profileIdentityFromAccounts(accounts: unknown): {
  name: string | null;
  initials: string | null;
} {
  if (!Array.isArray(accounts)) return { name: null, initials: null };
  const entries = accounts.filter(isRecord);
  for (const type of PROFILE_NAME_TYPES) {
    const account = entries.find((candidate) => candidate.type === type);
    if (!account) continue;
    const name = accountDisplayName(account);
    if (name) {
      return { name, initials: initialsFromName(name) || null };
    }
  }
  return { name: null, initials: null };
}

const UNLINK_OAUTH_PROVIDERS: Record<
  string,
  | 'google'
  | 'discord'
  | 'twitter'
  | 'github'
  | 'spotify'
  | 'instagram'
  | 'tiktok'
  | 'linkedin'
  | 'apple'
  | 'line'
  | 'twitch'
> = {
  google_oauth: 'google',
  discord_oauth: 'discord',
  twitter_oauth: 'twitter',
  github_oauth: 'github',
  spotify_oauth: 'spotify',
  instagram_oauth: 'instagram',
  tiktok_oauth: 'tiktok',
  linkedin_oauth: 'linkedin',
  apple_oauth: 'apple',
  line_oauth: 'line',
  twitch_oauth: 'twitch',
};

function ProviderLogo({ type, size = 18 }: { type: string; size?: number }) {
  const svgProps = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    'aria-hidden': true as const,
    className: `provider-svg provider-color-${type}`,
  };
  switch (type) {
    case 'google_oauth':
      return <GoogleBrandLogo size={size} />;
    case 'twitter_oauth':
      return (
        <svg {...svgProps} fill="currentColor">
          <path d="M18.24 2.25h3.31l-7.23 8.26 8.5 11.24h-6.66l-5.21-6.82-5.97 6.82H1.67l7.73-8.84L1.25 2.25h6.83l4.71 6.23 5.45-6.23zm-1.16 17.52h1.83L7.08 4.13H5.12l11.96 15.64z" />
        </svg>
      );
    case 'github_oauth':
      return (
        <svg {...svgProps} fill="currentColor">
          <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12z" />
        </svg>
      );
    case 'discord_oauth':
      return (
        <svg {...svgProps} fill="currentColor">
          <path d="M19.3 5.3A16 16 0 0 0 15.2 4l-.5 1a13.5 13.5 0 0 0-5.4 0L8.8 4a16 16 0 0 0-4.1 1.3C2.2 9.1 1.5 12.8 1.9 16.4a16.6 16.6 0 0 0 5 2.6l1.1-1.8c-.6-.2-1.2-.5-1.7-.8.1.1.3.2.4.3a13.2 13.2 0 0 0 10.8 0c.1-.1.3-.2.4-.3-.6.3-1.1.6-1.7.8l1.1 1.8a16.6 16.6 0 0 0 5-2.6c.4-4.2-.7-7.9-2.9-11.1zM8.6 14.3c-.8 0-1.5-.8-1.5-1.7 0-.9.7-1.7 1.5-1.7.9 0 1.5.8 1.5 1.7 0 .9-.6 1.7-1.5 1.7zm6.8 0c-.8 0-1.5-.8-1.5-1.7 0-.9.7-1.7 1.5-1.7.9 0 1.5.8 1.5 1.7 0 .9-.6 1.7-1.5 1.7z" />
        </svg>
      );
    case 'farcaster':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 20V9a6 6 0 0 1 12 0v11" />
          <path d="M9 20v-6h6v6" />
        </svg>
      );
    case 'linkedin_oauth':
      return (
        <svg {...svgProps} fill="currentColor">
          <rect x="3" y="3" width="18" height="18" rx="3" opacity="0.16" />
          <path d="M7.5 9.5h2.2V17H7.5V9.5zm1.1-3.2a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6zM11.5 9.5h2.1v1c.4-.7 1.2-1.2 2.3-1.2 1.9 0 2.6 1.2 2.6 3.2V17h-2.2v-4c0-1-.3-1.5-1.1-1.5-.9 0-1.5.6-1.5 1.7V17h-2.2V9.5z" />
        </svg>
      );
    case 'apple_oauth':
      return (
        <svg {...svgProps} fill="currentColor">
          <path d="M16.4 12.8c0-2 1.6-3 1.7-3.1a3.9 3.9 0 0 0-3.1-1.7c-1.3-.1-2.5.8-3.2.8-.7 0-1.7-.8-2.8-.8A4.2 4.2 0 0 0 5.4 10c-1.5 2.6-.4 6.5 1.1 8.6.7 1 1.6 2.2 2.8 2.1 1.1 0 1.5-.7 2.8-.7s1.7.7 2.8.7c1.2 0 2-1 2.7-2 .9-1.2 1.2-2.4 1.2-2.5-.1 0-2.4-1-2.4-3.4zM14.4 6.5c.6-.7 1-1.7.9-2.7-.9 0-2 .6-2.6 1.3-.6.7-1.1 1.7-.9 2.7 1 .1 2-.5 2.6-1.3z" />
        </svg>
      );
    case 'telegram':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <path d="m21 4-3.2 15.2-5.3-4-2.7 2.4.3-4.4L19 6.5 7.2 12.5 3 10.8 21 4z" />
        </svg>
      );
    case 'tiktok_oauth': {
      const note = 'M12.53.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z';
      return (
        <svg {...svgProps}>
          <path fill="#25f4ee" transform="translate(-0.9 -0.5)" d={note} />
          <path fill="#fe2c55" transform="translate(0.9 0.5)" d={note} />
          <path fill="currentColor" d={note} />
        </svg>
      );
    }
    case 'instagram_oauth':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <rect x="4" y="4" width="16" height="16" rx="4" />
          <circle cx="12" cy="12" r="3.5" />
          <circle cx="17" cy="7" r="0.8" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'twitch_oauth':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <path d="M5 4h15v11l-4 4h-3l-3 2v-2H5V4z" />
          <path d="M10 8v4M15 8v4" />
        </svg>
      );
    case 'spotify_oauth':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M7.5 9.5c3-1 6.5-.7 9 1M8 12.5c2.5-.8 5.2-.5 7.3.9M8.7 15.3c2-.6 4-.4 5.7.7" />
        </svg>
      );
    case 'line_oauth':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 11.5c0 4-3.6 7.2-8 7.2-1.1 0-2.2-.2-3.2-.6L4 20l1.2-3.3A6.7 6.7 0 0 1 4 11.5c0-4 3.6-7.2 8-7.2s8 3.2 8 7.2z" />
          <path d="M8 10v4M8 12h2M12 10v4M15 10h2" />
        </svg>
      );
    case 'email':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="5" width="18" height="14" rx="3" />
          <path d="m4 7 8 6 8-6" />
        </svg>
      );
    case 'phone':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <path d="M6.6 3h2.2l1.4 4-2 1.4a13.6 13.6 0 0 0 7.4 7.4l1.4-2 4 1.4v2.2A2.6 2.6 0 0 1 18.4 20 15.4 15.4 0 0 1 4 5.6 2.6 2.6 0 0 1 6.6 3z" />
        </svg>
      );
    case 'whatsapp':
      return (
        <svg {...svgProps} fill="currentColor">
          <path d="M12.04 2.5a9.4 9.4 0 0 0-8.16 14.07L2.4 21.6l5.16-1.35a9.4 9.4 0 1 0 4.48-17.75zm0 1.7a7.7 7.7 0 0 1 0 15.4 7.65 7.65 0 0 1-3.9-1.06l-.28-.17-3.02.79.8-2.95-.18-.3a7.7 7.7 0 0 1 6.58-11.71zm-3.27 3.6c-.17 0-.44.07-.68.32-.24.26-.9.88-.9 2.14s.92 2.48 1.05 2.65c.13.18 1.8 2.88 4.45 3.92 2.2.87 2.65.7 3.13.65.48-.04 1.55-.63 1.77-1.24.22-.61.22-1.14.15-1.24-.06-.11-.24-.18-.5-.31-.26-.13-1.55-.76-1.79-.85-.24-.09-.41-.13-.59.13-.17.26-.68.85-.83 1.03-.15.17-.31.2-.57.06-.26-.13-1.1-.4-2.1-1.29-.78-.69-1.3-1.55-1.45-1.81-.15-.26-.02-.4.11-.53.12-.12.26-.31.39-.46.13-.15.17-.26.26-.44.09-.17.04-.33-.02-.46-.07-.13-.59-1.42-.8-1.94-.21-.51-.43-.44-.59-.45l-.5-.01z" />
        </svg>
      );
    case 'wallet':
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="6" width="18" height="13" rx="3" />
          <path d="M3 10h18" />
          <circle cx="16.5" cy="14.5" r="1" fill="currentColor" stroke="none" />
        </svg>
      );
    default:
      return (
        <svg {...svgProps} fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
          <path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1" />
          <path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1" />
        </svg>
      );
  }
}

function receiptShareSummary(receipt: ReceiptData | null) {
  if (!receipt) return 'Fliud transaction';
  if (receipt.overline.includes('CLAIM')) {
    return `Claimed ${receipt.amount} with Fliud`;
  }
  if (receipt.overline.includes('RECEIVED')) {
    return `Received ${receipt.amount} with Fliud`;
  }
  return `Sent ${receipt.amount} with Fliud`;
}

function socialShareTargets(title: string, text: string, url: string) {
  const combined = `${text}\n${url}`;
  const encodedText = encodeURIComponent(text);
  const encodedCombined = encodeURIComponent(combined);
  return [
    {
      key: 'x',
      label: 'X / Twitter',
      logo: 'twitter_oauth',
      href: `https://x.com/intent/post?text=${encodedCombined}`,
    },
    {
      key: 'telegram',
      label: 'Telegram',
      logo: 'telegram',
      href: `https://t.me/share/url?url=${encodeURIComponent(url)}&text=${encodedText}`,
    },
    {
      key: 'whatsapp',
      label: 'WhatsApp',
      logo: 'whatsapp',
      href: `https://wa.me/?text=${encodedCombined}`,
    },
    {
      key: 'email',
      label: 'Email',
      logo: 'email',
      href: `mailto:?subject=${encodeURIComponent(title)}&body=${encodedCombined}`,
    },
  ];
}

function SocialShareButton({
  title,
  text,
  url,
  onNotice,
  className = 'btn btn-ghost btn-sm',
  label = 'Share',
  note = 'Social apps open with the explorer link. Use Share PNG to post the receipt image.',
  disabled = false,
  iconOnly = false,
}: {
  title: string;
  text: string;
  url: string;
  onNotice?: (message: string) => void;
  className?: string;
  label?: string;
  note?: string;
  disabled?: boolean;
  iconOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const flight = useSingleFlight();
  const targets = socialShareTargets(title, text, url);
  const navigatorWithShare = navigator as Navigator & {
    share?: (data: ShareData) => Promise<void>;
  };
  const canNativeShare = typeof navigatorWithShare.share === 'function';

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  function copyLink() {
    void flight.run('copy', async () => {
      try {
        await copyTextToClipboard(url);
        setCopied(true);
        onNotice?.('Link copied.');
        window.setTimeout(() => setCopied(false), 2000);
      } catch {
        onNotice?.('Could not copy the link.');
      }
    });
  }

  function nativeShare() {
    if (!navigatorWithShare.share) return;
    void flight.run('share', async () => {
      try {
        await navigatorWithShare.share({ title, text: `${text}\n${url}` });
        setOpen(false);
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          onNotice?.('Could not open the share sheet.');
        }
      }
    });
  }

  return (
    <>
      <button
        type="button"
        className={className}
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={iconOnly ? label : undefined}
        title={iconOnly ? label : undefined}
        disabled={disabled || flight.activeKey !== null}
      >
        <Icon name="share" size={iconOnly ? 17 : 14} />
        {iconOnly ? null : label}
      </button>
      {open
        ? createPortal(
            <div
              className="social-share-overlay"
              role="presentation"
              onClick={(event) => {
                if (event.target === event.currentTarget) setOpen(false);
              }}
            >
              <div
                className="social-share-dialog"
                role="dialog"
                aria-modal="true"
                aria-label="Share this payment"
              >
                <button
                  type="button"
                  className="success-close"
                  onClick={() => setOpen(false)}
                  aria-label="Close share dialog"
                >
                  ×
                </button>
                <p className="overline">SOCIAL SHARE</p>
                <h3>Share this payment</h3>
                <p className="social-share-copy">{text}</p>
                <div className="social-share-grid">
                  {targets.map((target) => (
                    <a
                      key={target.key}
                      className="social-share-option"
                      href={target.href}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => setOpen(false)}
                    >
                      <span className="social-share-icon">
                        <ProviderLogo type={target.logo} size={16} />
                      </span>
                      <span>{target.label}</span>
                    </a>
                  ))}
                </div>
                <div className="social-share-footer">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={copyLink}
                    disabled={flight.activeKey !== null}
                    aria-busy={flight.activeKey === 'copy'}
                  >
                    <Icon name={copied ? 'check' : 'link'} size={14} />
                    {flight.activeKey === 'copy'
                      ? 'Copying…'
                      : copied
                        ? 'Link copied'
                        : 'Copy link'}
                  </button>
                  {canNativeShare ? (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={nativeShare}
                      disabled={flight.activeKey !== null}
                      aria-busy={flight.activeKey === 'share'}
                    >
                      <Icon name="share" size={14} />
                      {flight.activeKey === 'share' ? 'Opening…' : 'More apps'}
                    </button>
                  ) : null}
                </div>
                <p className="social-share-note">{note}</p>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function IdentityStackAvatar({
  identities,
  fallback,
}: {
  identities: Array<{ type: string }>;
  fallback: string;
}) {
  const uniqueTypes: string[] = [];
  for (const identity of identities) {
    if (identity.type === 'wallet' || uniqueTypes.includes(identity.type)) continue;
    uniqueTypes.push(identity.type);
  }
  if (!uniqueTypes.length) {
    return <span className="avatar">{fallback}</span>;
  }
  const visibleTypes =
    uniqueTypes.length > 3 ? uniqueTypes.slice(0, 2) : uniqueTypes.slice(0, 3);
  const overflowCount = uniqueTypes.length > 3 ? uniqueTypes.length - 2 : 0;
  const badgeCount = visibleTypes.length + (overflowCount > 0 ? 1 : 0);
  return (
    <span className="avatar account-avatar" aria-hidden="true">
      {fallback}
      <span className={`identity-badge${badgeCount === 1 ? ' identity-badge-single' : ''}`}>
        {visibleTypes.map((type) => (
          <span className="identity-badge-item" key={type}>
            <ProviderLogo type={type} size={7} />
          </span>
        ))}
        {overflowCount > 0 ? (
          <span className="identity-badge-item identity-badge-more">
            +{overflowCount}
          </span>
        ) : null}
      </span>
    </span>
  );
}

type AddressCopyIdentity = {
  type: string;
  value: string;
};

type AddressCopyLinkAction = {
  type: string;
  label: string;
  linked: boolean;
  onLink: () => void;
};

function AddressCopyMenu({
  address,
  identities,
  copied,
  onCopy,
  variant,
  accountLinks,
  linkingType,
  holdOpen = false,
}: {
  address: string | null | undefined;
  identities: AddressCopyIdentity[];
  copied: string;
  onCopy: (value: string, key: string) => void | Promise<void>;
  variant: 'balance' | 'address-box' | 'profile-address';
  accountLinks?: AddressCopyLinkAction[];
  linkingType?: string | null;
  holdOpen?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [scrollHints, setScrollHints] = useState({ up: false, down: false });
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  const openedByHover = useRef(false);

  const options: Array<{
    key: string;
    label: string;
    value: string;
    display: string;
    type: string;
  }> = [];
  for (const identity of identities) {
    if (identity.type === 'wallet') continue;
    const display = displayIdentityValue(identity.type, identity.value);
    if (!display) continue;
    options.push({
      key: `${variant}-${identity.type}-${identity.value}`,
      label: displayIdentity(identity.type),
      value: display,
      display,
      type: identity.type,
    });
  }
  if (address) {
    options.push({
      key: `${variant}-wallet`,
      label: 'Wallet address',
      value: address,
      display: shortAddress(address),
      type: 'wallet',
    });
  }

  const hasAccountLinks = Boolean(accountLinks?.length);
  const isBalanceAccounts = variant === 'balance' && hasAccountLinks;
  const linkBusy = hasAccountLinks && Boolean(linkingType);
  const menuLocked = linkBusy || holdOpen;

  function clearCloseTimer() {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }

  function openFromHover() {
    clearCloseTimer();
    if (!open) {
      openedByHover.current = true;
      setOpen(true);
    }
  }

  function scheduleHoverClose() {
    if (menuLocked) return;
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      openedByHover.current = false;
      setOpen(false);
    }, 160);
  }

  function toggleMenu() {
    if (menuLocked) return;
    clearCloseTimer();
    if (open && openedByHover.current) {
      openedByHover.current = false;
      return;
    }
    openedByHover.current = false;
    setOpen((current) => !current);
  }

  const identityTypes: string[] = [];
  for (const option of options) {
    if (option.type === 'wallet' || identityTypes.includes(option.type)) continue;
    identityTypes.push(option.type);
  }
  const visibleIdentityTypes =
    identityTypes.length > 4 ? identityTypes.slice(0, 3) : identityTypes.slice(0, 4);
  const identityOverflowCount = identityTypes.length - visibleIdentityTypes.length;

  const copiedIdentityTypes = new Set(identityTypes);
  const unlinkedActions = hasAccountLinks
    ? (accountLinks ?? []).filter(
        (item) => !item.linked && !copiedIdentityTypes.has(item.type),
      )
    : [];
  const accountStack = isBalanceAccounts
    ? [
        ...(accountLinks ?? []).map((item) => ({
          type: item.type,
          linked: item.linked || copiedIdentityTypes.has(item.type),
        })),
        ...identityTypes
          .filter((type) => !(accountLinks ?? []).some((item) => item.type === type))
          .map((type) => ({ type, linked: true })),
      ]
    : [];
  const busyLinkLabel = accountLinks?.find((item) => item.type === linkingType)?.label;

  function updateScrollHints() {
    const el = scrollRef.current;
    if (!el) return;
    const down = el.scrollHeight - el.scrollTop - el.clientHeight > 2;
    const up = el.scrollTop > 2;
    setScrollHints((current) =>
      current.up === up && current.down === down ? current : { up, down },
    );
  }

  function scrollMenu(direction: 'up' | 'down') {
    const el = scrollRef.current;
    if (!el) return;
    const distance = Math.max(140, Math.round(el.clientHeight * 0.7));
    el.scrollBy({ top: direction === 'down' ? distance : -distance, behavior: 'smooth' });
  }

  useEffect(
    () => () => {
      clearCloseTimer();
    },
    [],
  );

  useEffect(() => {
    if (!open) {
      setScrollHints({ up: false, down: false });
      return;
    }
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = 0;
    updateScrollHints();
    window.addEventListener('resize', updateScrollHints);
    return () => {
      window.removeEventListener('resize', updateScrollHints);
    };
  }, [open, options.length, unlinkedActions.length]);

  useEffect(() => {
    if (!menuLocked) return;
    clearCloseTimer();
    if (linkBusy) openedByHover.current = false;
  }, [menuLocked, linkBusy]);

  useEffect(() => {
    if (!open || menuLocked) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        rootRef.current &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target)
      ) {
        openedByHover.current = false;
        setOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        openedByHover.current = false;
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open, menuLocked]);

  const containerClass =
    variant === 'balance'
      ? 'address-copy-menu address-copy-menu-balance'
      : variant === 'profile-address'
        ? 'address-copy-menu address-copy-menu-profile-address'
        : 'address-copy-menu address-copy-menu-address-box';

  return (
    <div
      className={containerClass}
      ref={rootRef}
      onPointerEnter={(event) => {
        if (event.pointerType === 'mouse') openFromHover();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === 'mouse') scheduleHoverClose();
      }}
    >
      {variant === 'balance' ? (
        <button
          type="button"
          className={`balance-address address-copy-trigger${
            accountStack.length || identityTypes.length ? ' balance-social-trigger' : ''
          }`}
          onClick={toggleMenu}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={isBalanceAccounts ? 'Accounts and links' : undefined}
          title={
            isBalanceAccounts
              ? 'Copy or link accounts'
              : 'Copy wallet address or linked username'
          }
        >
          {accountStack.length ? (
            <span
              className="balance-identity-stack balance-identity-stack-all"
              aria-hidden="true"
            >
              {accountStack.map(({ type, linked }) => (
                <span
                  className={`balance-identity-icon${
                    linked ? ' is-linked' : ' is-unlinked'
                  }`}
                  key={type}
                >
                  <ProviderLogo type={type} size={13} />
                </span>
              ))}
            </span>
          ) : identityTypes.length ? (
            <span className="balance-identity-stack">
              {visibleIdentityTypes.map((type) => (
                <span className="balance-identity-icon" key={type}>
                  <ProviderLogo type={type} size={13} />
                </span>
              ))}
              {identityOverflowCount > 0 ? (
                <span className="balance-identity-icon balance-identity-more">
                  +{identityOverflowCount}
                </span>
              ) : null}
            </span>
          ) : (
            shortAddress(address)
          )}
          <Icon name="chevron" size={13} />
        </button>
      ) : (
        <button
          type="button"
          className={`${variant === 'profile-address' ? 'profile-address' : 'address-box'} address-copy-trigger`}
          onClick={toggleMenu}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={hasAccountLinks ? 'Accounts and links' : 'Copy wallet address or linked username'}
          title={hasAccountLinks ? 'Copy or link accounts' : 'Copy wallet address or linked username'}
        >
          <code>{address}</code>
          <span
            className={`icon-button address-copy-chevron${
              variant === 'profile-address' ? ' subtle' : ''
            }`}
            aria-hidden="true"
          >
            <Icon name="chevron" size={variant === 'profile-address' ? 16 : 18} />
          </span>
        </button>
      )}
      {open ? (
        <div
          className={`address-copy-popover${
            hasAccountLinks ? ' address-copy-popover-accounts' : ''
          }${linkBusy ? ' is-busy' : ''}`}
          role="menu"
          aria-label={
            hasAccountLinks
              ? 'Accounts and links'
              : 'Copy wallet address or linked username'
          }
          aria-busy={linkBusy || undefined}
        >
          <div
            className={`address-copy-popover-scroll${
              scrollHints.up || scrollHints.down ? ' is-scrollable' : ''
            }`}
            ref={scrollRef}
            onScroll={updateScrollHints}
          >
            <span className="address-copy-menu-title">Copy</span>
            {options.map((option) => (
              <button
                key={option.key}
                type="button"
                role="menuitem"
                className={`address-copy-option${
                  option.type === 'wallet' ? ' mono' : ''
                }`}
                disabled={menuLocked}
                onClick={() => void onCopy(option.value, option.key)}
              >
                <span className="address-copy-option-icon">
                  <ProviderLogo type={option.type} size={15} />
                </span>
                <span className="address-copy-option-copy">
                  <small>{option.label}</small>
                  <strong>{option.display}</strong>
                </span>
                <Icon name={copied === option.key ? 'check' : 'copy'} size={14} />
              </button>
            ))}
            {unlinkedActions.length ? (
              <>
                <span className="address-copy-menu-title address-copy-menu-title-link">
                  Link another account
                </span>
                {unlinkedActions.map((item) => (
                  <button
                    key={`link-${item.type}`}
                    type="button"
                    role="menuitem"
                    className="address-copy-option address-copy-option-link"
                    disabled={menuLocked}
                    onClick={() => {
                      if (menuLocked) return;
                      openedByHover.current = false;
                      item.onLink();
                    }}
                  >
                    <span className="address-copy-option-icon">
                      <ProviderLogo type={item.type} size={15} />
                    </span>
                    <span className="address-copy-option-copy">
                      <strong>{item.label}</strong>
                    </span>
                    <span className="address-copy-link-action">
                      <Icon name="link" size={12} />
                      <span>Link</span>
                    </span>
                  </button>
                ))}
              </>
            ) : null}
          </div>
          {!menuLocked && (scrollHints.up || scrollHints.down) ? (
            <>
              <div className="address-copy-scroll-fade" aria-hidden="true" />
              <button
                type="button"
                role="menuitem"
                className={`address-copy-scroll-hint${
                  scrollHints.down ? ' is-down' : ' is-up'
                }`}
                onClick={() => scrollMenu(scrollHints.down ? 'down' : 'up')}
                aria-label={
                  scrollHints.down
                    ? 'Scroll down for more accounts'
                    : 'Scroll up for more accounts'
                }
                title={scrollHints.down ? 'More accounts below' : 'Scroll up'}
              >
                <Icon name="chevron" size={13} />
              </button>
            </>
          ) : null}
          {linkBusy ? (
            <div
              className="account-link-busy"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <span className="apple-spinner" aria-hidden="true">
                {Array.from({ length: 8 }, (_, index) => (
                  <span key={index} />
                ))}
              </span>
              <span className="account-link-busy-label">
                {busyLinkLabel
                  ? `Opening ${busyLinkLabel}…`
                  : 'Opening secure window…'}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function formatDeadline(deposit: InboxDeposit) {
  const deadline = Number(deposit.funded_at) + Number(deposit.refund_window);
  const remaining = deadline - Math.floor(Date.now() / 1000);
  if (remaining <= 0) return 'Window ended';
  if (remaining < 60) return `${remaining}s left`;
  if (remaining < 3600) return `${Math.ceil(remaining / 60)}m left`;
  const days = Math.floor(remaining / 86400);
  const hours = Math.floor((remaining % 86400) / 3600);
  return days ? `${days}d ${hours}h left` : `${Math.max(1, hours)}h left`;
}

function depositWindowEnded(deposit: InboxDeposit) {
  const fundedAt = Number(deposit.funded_at);
  const windowSeconds = Number(deposit.refund_window);
  if (!Number.isFinite(fundedAt) || fundedAt <= 0) return false;
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return false;
  return Math.floor(Date.now() / 1000) > fundedAt + windowSeconds;
}

function normalizeWalletInbox(value: unknown): WalletInbox | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<WalletInbox>;
  if (!Array.isArray(candidate.deposits)) return null;
  const deposits = candidate.deposits;
  const all = deposits.length;
  const unclaimed = deposits.filter((deposit) => !deposit.consumed).length;
  const windowEnded = deposits.filter(
    (deposit) => !deposit.consumed && depositWindowEnded(deposit),
  ).length;
  const rawCounts = candidate.counts;
  const counts: WalletInboxCounts = {
    all:
      typeof rawCounts?.all === 'number' && Number.isFinite(rawCounts.all)
        ? rawCounts.all
        : all,
    unclaimed:
      typeof rawCounts?.unclaimed === 'number' && Number.isFinite(rawCounts.unclaimed)
        ? rawCounts.unclaimed
        : unclaimed,
    windowEnded:
      typeof rawCounts?.windowEnded === 'number' &&
      Number.isFinite(rawCounts.windowEnded)
        ? rawCounts.windowEnded
        : windowEnded,
  };
  const rawPagination = candidate.pagination;
  const pageSize =
    typeof rawPagination?.pageSize === 'number' && rawPagination.pageSize > 0
      ? rawPagination.pageSize
      : INBOX_PAGE_SIZE;
  const total =
    typeof rawPagination?.total === 'number' && Number.isFinite(rawPagination.total)
      ? rawPagination.total
      : counts.all;
  const pageCount = Math.max(
    1,
    typeof rawPagination?.pageCount === 'number' &&
    Number.isFinite(rawPagination.pageCount)
      ? rawPagination.pageCount
      : Math.ceil(total / pageSize),
  );
  const page =
    typeof rawPagination?.page === 'number' && rawPagination.page >= 1
      ? Math.min(rawPagination.page, pageCount)
      : 1;
  return {
    synced: Boolean(candidate.synced),
    deposits,
    counts,
    pagination: { page, pageSize, total, pageCount },
  };
}

function formatFeeBps(feeBps: number) {
  return `${(Math.max(0, feeBps) / 100).toFixed(2)}%`;
}

function refundWindowSecondsFor(
  preset: ExpiryPreset,
  customDays: string,
): bigint | null {
  if (preset === 'custom') {
    if (!customDays.trim()) return null;
    const days = Number(customDays);
    if (!Number.isFinite(days) || days <= 0) return null;
    const seconds = BigInt(Math.round(days * 86_400));
    if (
      seconds < MIN_REFUND_WINDOW_SECONDS ||
      seconds > MAX_REFUND_WINDOW_SECONDS
    ) {
      return null;
    }
    return seconds;
  }
  const days = { '1d': 1, '3d': 3, '7d': 7, '14d': 14, '30d': 30 }[preset];
  return BigInt(days) * 86_400n;
}

function formatExpiryDate(date: Date) {
  return formatFriendlyDateTime(date);
}

function groupClaimFees(deposits: InboxDeposit[], feeBps: number) {
  const groups = new Map<
    string,
    {
      tokenAddress: string;
      symbol: string;
      decimals: number;
      claimed: bigint;
      fee: bigint;
    }
  >();
  for (const deposit of deposits) {
    const decimals = deposit.token_decimals ?? 7;
    const claimed = BigInt(deposit.net_amount || deposit.amount || '0');
    const fee = feeForAmount(claimed, feeBps);
    const existing = groups.get(deposit.token_address);
    if (existing) {
      existing.claimed += claimed;
      existing.fee += fee;
    } else {
      groups.set(deposit.token_address, {
        tokenAddress: deposit.token_address,
        symbol: assetSymbol(deposit),
        decimals,
        claimed,
        fee,
      });
    }
  }
  return Array.from(groups.values());
}

function formatUnits(raw: string, decimals: number | null | undefined) {
  let value: bigint;
  try {
    value = BigInt(raw);
  } catch {
    return raw;
  }
  const places = Math.max(0, Math.min(18, decimals ?? 7));
  const base = 10n ** BigInt(places);
  const whole = value / base;
  const fraction = (value % base).toString().padStart(places, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

function formatReceiptDateTime(fundedAt: string) {
  return formatFriendlyDateTimeFromSeconds(fundedAt, {
    relative: false,
    year: 'always',
  });
}

function formatTokenAmount(raw: string) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return raw;
  if (value > 0 && value < 0.0000001) return '<0.0000001';
  return value.toLocaleString(undefined, { maximumFractionDigits: 7 });
}

function formatUsd(value: number) {
  if (!Number.isFinite(value)) return 'N/A';
  if (value > 0 && value < 0.0001) return '<$0.0001';
  const maximumFractionDigits =
    value !== 0 && Math.abs(value) < 1 ? 4 : 2;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits,
  }).format(value);
}

function mergeBalancesWithPreviousPrices(
  raw: WalletBalances,
  previous: WalletBalance[],
): WalletBalances {
  const previousByAsset = new Map(
    previous.map((balance) => [balance.asset, balance]),
  );
  let hasUnpricedBalances = false;
  let totalUsd = 0;
  const balances = raw.balances.map((balance) => {
    const prior = previousByAsset.get(balance.asset);
    if (balance.priceUsd !== null || !prior || prior.priceUsd === null) {
      if (balance.valueUsd === null) hasUnpricedBalances = true;
      else totalUsd += balance.valueUsd;
      return balance;
    }
    const numericAmount = Number(balance.amount);
    const valueUsd =
      prior.amount === balance.amount && prior.valueUsd !== null
        ? prior.valueUsd
        : Number.isFinite(numericAmount)
          ? Math.round(numericAmount * prior.priceUsd * 1e8) / 1e8
          : null;
    if (valueUsd === null) hasUnpricedBalances = true;
    else totalUsd += valueUsd;
    return {
      ...balance,
      priceUsd: prior.priceUsd,
      change24h: prior.change24h,
      valueUsd,
    };
  });
  return {
    ...raw,
    balances,
    totalUsd: Math.round(totalUsd * 1e8) / 1e8,
    hasUnpricedBalances,
  };
}

function pricingMetaPending(pricing: WalletBalances['pricing']) {
  if (!pricing) return false;
  if (pricing.pending !== undefined) return pricing.pending;
  return pricing.retryAfterMs != null;
}

function pricingIsPending(balances: WalletBalances) {
  return pricingMetaPending(balances.pricing);
}

function assetSymbol(deposit: { token_symbol: string | null; token_address: string }) {
  const symbol = deposit.token_symbol?.trim();
  if (
    (config.xlmSacId && deposit.token_address === config.xlmSacId) ||
    symbol?.toLowerCase() === 'native'
  ) {
    return 'XLM';
  }
  return symbol || 'token';
}

function identityTypeForVault(vaultAddress: string) {
  for (const [type, id] of Object.entries(config.vaultIdsByType)) {
    if (id === vaultAddress) return type;
  }
  return null;
}

function activityIdentityType(item: WalletActivity) {
  if (item.identity_type) return item.identity_type;
  return identityTypeForVault(item.vault_address);
}

function activityDescription(item: WalletActivity, credential?: StoredCredential | null) {
  const type = credential?.type ?? activityIdentityType(item);
  if (item.kind === 'claim') {
    if (type === 'wallet') return 'Claimed from wallet deposit';
    const label = type ? displayIdentity(type) : 'identity';
    return `Claimed via ${label}`;
  }
  if (item.kind === 'refund') {
    if (type === 'wallet') return 'Refund received';
    const label = type ? displayIdentity(type) : 'identity';
    return `Refund from ${label}`;
  }
  if (item.direction === 'received' && item.status === 'refunded') {
    return 'Payment refunded to sender';
  }
  if (item.kind === 'transfer' || type === 'wallet') {
    return item.direction === 'sent' ? 'Sent to wallet' : 'Received from wallet';
  }
  const label = type ? displayIdentity(type) : 'identity';
  return item.direction === 'sent' ? `Sent to ${label}` : `Received via ${label}`;
}

function activityDisplayAmount(item: WalletActivity) {
  return item.net_amount || item.amount;
}

function activityStatus(item: WalletActivity, address?: string | null) {
  if (item.kind === 'transfer') return 'Completed';
  if (item.kind === 'claim') return 'Claimed';
  if (item.kind === 'refund') return 'Refunded';
  if (item.direction === 'sent') {
    if (item.consumed) return item.status === 'refunded' ? 'Refunded' : 'Claimed';
    return activityIsRefundable(item, address) ? 'Refundable' : 'Sent';
  }
  return depositStatus(item);
}

function activityAmountSign(item: WalletActivity) {
  if (item.kind === 'claim' || item.kind === 'refund') return '+';
  if (item.kind === 'transfer') return item.direction === 'sent' ? '−' : '+';
  if (item.direction === 'sent') return '−';
  if (item.status === 'refunded') return '';
  return '+';
}

function activityAmountTone(item: WalletActivity) {
  const sign = activityAmountSign(item);
  if (sign === '+') return 'is-credit';
  if (sign === '−') return 'is-debit';
  return 'is-neutral';
}

function activityStatusTone(item: WalletActivity, address?: string | null) {
  const status = activityStatus(item, address);
  if (status === 'Claimable' || status === 'Refundable') return 'status-open';
  return status === 'Pending' || status === 'Sent' ? 'status-pending' : '';
}

function settledLabel(deposit: InboxDeposit) {
  if (!deposit.consumed) return '';
  if (deposit.status === 'refunded') return 'Refunded';
  if (deposit.status === 'claimed') return 'Claimed';
  return 'Settled';
}

function depositStatus(deposit: InboxDeposit) {
  if (deposit.consumed) return settledLabel(deposit) || 'Settled';
  return deposit.claimable ? 'Claimable' : 'Pending';
}

function assetSubtitle(balance: WalletBalance) {
  if (balance.isNative) return 'Lumens';
  return balance.issuer
    ? `${balance.name} · ${shortAddress(balance.issuer)}`
    : balance.name;
}

const ASSET_NAMES: Record<string, string> = {
  XLM: 'Lumens',
  USDC: 'USD Coin',
  USDT: 'Tether USD',
  USDT0: 'Tether USD',
};

function withDefaultAssetBalances(balances: WalletBalance[]): WalletBalance[] {
  const present = new Set(balances.map((balance) => balance.asset));
  const defaults: WalletBalance[] = [];
  if (!present.has('XLM')) {
    defaults.push({
      asset: 'XLM',
      code: 'XLM',
      issuer: null,
      name: ASSET_NAMES.XLM,
      isNative: true,
      amount: '0',
      priceUsd: null,
      change24h: null,
      valueUsd: 0,
    });
  }
  for (const asset of config.autoTrustAssets) {
    const assetKey = `${asset.code}:${asset.issuer}`;
    if (present.has(assetKey)) continue;
    defaults.push({
      asset: assetKey,
      code: asset.code,
      issuer: asset.issuer,
      name: ASSET_NAMES[asset.code.toUpperCase()] ?? asset.code,
      isNative: false,
      amount: '0',
      priceUsd: null,
      change24h: null,
      valueUsd: 0,
    });
  }
  return [...balances, ...defaults];
}

function isZeroBalance(balance: WalletBalance) {
  const amount = Number(balance.amount);
  return !Number.isFinite(amount) || amount <= 0;
}

function GoogleBrandLogo({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="provider-svg">
      <path fill="#4285F4" d="M21.6 12.23c0-.71-.06-1.39-.18-2.05H12v3.88h5.38a4.6 4.6 0 0 1-2 3.02v2.51h3.24c1.9-1.75 2.98-4.33 2.98-7.36z" />
      <path fill="#34A853" d="M12 22c2.7 0 4.96-.9 6.62-2.42l-3.24-2.51c-.9.6-2.04.96-3.38.96-2.6 0-4.8-1.76-5.58-4.12H3.08v2.59A9.99 9.99 0 0 0 12 22z" />
      <path fill="#FBBC05" d="M6.42 13.91A6.01 6.01 0 0 1 6.11 12c0-.66.11-1.3.31-1.91V7.5H3.08a9.99 9.99 0 0 0 0 9l3.34-2.59z" />
      <path fill="#EA4335" d="M12 5.97c1.47 0 2.79.5 3.83 1.5l2.87-2.87C16.95 2.99 14.7 2 12 2a9.99 9.99 0 0 0-8.92 5.5l3.34 2.59C7.2 7.73 9.4 5.97 12 5.97z" />
    </svg>
  );
}

function LinkedInBrandLogo({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className="provider-svg">
      <path fill="#ffffff" d="M7.5 9.5h2.2V17H7.5V9.5zm1.1-3.2a1.3 1.3 0 1 1 0 2.6 1.3 1.3 0 0 1 0-2.6zM11.5 9.5h2.1v1c.4-.7 1.2-1.2 2.3-1.2 1.9 0 2.6 1.2 2.6 3.2V17h-2.2v-4c0-1-.3-1.5-1.1-1.5-.9 0-1.5.6-1.5 1.7V17h-2.2V9.5z" />
    </svg>
  );
}

function LoginScreen({
  login,
  notice,
  busy = false,
}: {
  login: () => void;
  notice?: string;
  busy?: boolean;
}) {
  return (
    <main className="login-screen">
      <header className="login-header">
        <div className="brand">
          <span className="brand-mark"><img src="/fliud-logo.png?v=2" alt="" width={34} height={34} /></span>
          <span className="brand-name">fliud<span>.</span></span>
        </div>
      </header>
      <section className="login-copy">
        <p className="overline">IDENTITY-ADDRESSED WALLET</p>
        <h1>Your money,<br />at your handle.</h1>
        <p className="login-lead">
          Send and receive payments through the email and social accounts you
          already use. Claim everything to a wallet only you control.
        </p>
        {notice ? (
          <p className="login-notice" role="status">{notice}</p>
        ) : null}
        <button
          className="btn btn-primary btn-lg login-button"
          onClick={login}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? 'Opening sign-in…' : 'Continue to wallet'}
          <Icon name="send" size={18} />
        </button>
        <div className="login-points">
          <span><Icon name="shield" size={15} />Non-custodial</span>
          <span><Icon name="link" size={15} />Identity payments</span>
          <span><Icon name="wallet" size={15} />Claim to your wallet</span>
        </div>
      </section>
      <section className="login-visual" aria-hidden="true">
        <div className="preview-stack">
          <div className="preview-card">
            <div className="preview-card-head">
              <span>Total balance</span>
              <span>Wallet</span>
            </div>
            <div className="preview-total">$1,998.60</div>
            <div className="preview-address">G7XK…9Q2M</div>
            <div className="preview-handles">
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-google"><GoogleBrandLogo size={15} /></span>
                <span className="preview-handle-copy">
                  <strong>maya@gmail.com</strong>
                  <small>Google</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-github"><ProviderLogo type="github_oauth" size={14} /></span>
                <span className="preview-handle-copy">
                  <strong>@maya-dev</strong>
                  <small>GitHub</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-discord"><ProviderLogo type="discord_oauth" size={14} /></span>
                <span className="preview-handle-copy">
                  <strong>maya</strong>
                  <small>Discord</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-x"><ProviderLogo type="twitter_oauth" size={13} /></span>
                <span className="preview-handle-copy">
                  <strong>@mayapays</strong>
                  <small>X / Twitter</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-instagram"><ProviderLogo type="instagram_oauth" size={15} /></span>
                <span className="preview-handle-copy">
                  <strong>@maya.pays</strong>
                  <small>Instagram</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-linkedin"><LinkedInBrandLogo size={15} /></span>
                <span className="preview-handle-copy">
                  <strong>@mayapays</strong>
                  <small>LinkedIn</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-tiktok"><ProviderLogo type="tiktok_oauth" size={14} /></span>
                <span className="preview-handle-copy">
                  <strong>@mayapays</strong>
                  <small>TikTok</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-apple"><ProviderLogo type="apple_oauth" size={15} /></span>
                <span className="preview-handle-copy">
                  <strong>maya@icloud.com</strong>
                  <small>Apple</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-telegram"><ProviderLogo type="telegram" size={15} /></span>
                <span className="preview-handle-copy">
                  <strong>@mayapays</strong>
                  <small>Telegram</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-whatsapp"><ProviderLogo type="whatsapp" size={15} /></span>
                <span className="preview-handle-copy">
                  <strong>+1 555 0142</strong>
                  <small>WhatsApp</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-phone"><ProviderLogo type="phone" size={14} /></span>
                <span className="preview-handle-copy">
                  <strong>+1 555 0142</strong>
                  <small>Phone</small>
                </span>
              </div>
              <div className="preview-handle">
                <span className="preview-handle-icon preview-handle-icon-wallet"><ProviderLogo type="wallet" size={15} /></span>
                <span className="preview-handle-copy">
                  <strong>G8RD…4K7P</strong>
                  <small>External wallet</small>
                </span>
              </div>
            </div>
            <div className="preview-actions">
              <span>↗ Send</span>
              <span>↙ Receive</span>
              <span>▤ Inbox</span>
            </div>
          </div>
          <div className="preview-list">
            <div className="preview-row">
              <span className="preview-token-logo">
                <TokenLogo symbol="XLM" size={34} />
              </span>
              <div>
                <strong>XLM</strong>
                <small>Lumens</small>
              </div>
              <span>
                <strong>1,240.00</strong>
                <small>$149.20</small>
              </span>
            </div>
            <div className="preview-row">
              <span className="preview-token-logo">
                <TokenLogo symbol="USDC" size={34} />
              </span>
              <div>
                <strong>USDC</strong>
                <small>USD Coin</small>
              </div>
              <span>
                <strong>1,099.40</strong>
                <small>$1,099.40</small>
              </span>
            </div>
            <div className="preview-row">
              <span className="preview-token-logo">
                <TokenLogo symbol="USDT" size={34} />
              </span>
              <div>
                <strong>USDT</strong>
                <small>Tether USD</small>
              </div>
              <span>
                <strong>750.00</strong>
                <small>$750.00</small>
              </span>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}

function StatusScreen({ message, detail }: { message: string; detail?: string }) {
  return (
    <main className="status-screen">
      <div className="status-card">
        <div className="spinner" aria-hidden="true" />
        <p className="overline">FLIUD</p>
        <h1>{message}</h1>
        {detail ? <p>{detail}</p> : null}
      </div>
    </main>
  );
}

type SendSuccess = {
  amount: string;
  fee: string | null;
  total: string;
  symbol: string;
  identityType: IdentityTypeName;
  identityValue: string;
  txHash: string;
};

type ActionSuccess = {
  mode?: 'claim' | 'refund';
  count: number;
  txHash: string;
  groups: Array<{ symbol: string; amount: string; fee: string | null }>;
};

type ErrorDialogState = { title: string; message: string };

function receiptNetworkLabel() {
  return networkDisplayName(config.stellarNetwork);
}

function buildSendReceipt(data: SendSuccess): ReceiptData {
  const credential = shortCredentialValue(data.identityType, data.identityValue);
  const isWallet = data.identityType === 'wallet';
  const lines: ReceiptLine[] = [
    {
      label: isWallet ? 'Recipient wallet' : 'Recipient',
      value: isWallet
        ? data.identityValue
        : `${displayIdentity(data.identityType)} · ${credential}`,
      mono: isWallet,
    },
  ];
  if (data.fee) {
    lines.push({ label: 'Protocol fee', value: `${data.fee} ${data.symbol}` });
  }
  lines.push({ label: 'Total paid', value: `${data.total} ${data.symbol}` });
  lines.push({
    label: 'Date & time',
    value: formatReceiptDateTime(String(Math.floor(Date.now() / 1000))) || 'N/A',
  });
  lines.push({ label: 'Status', value: isWallet ? 'Completed' : 'Sent' });
  lines.push({ label: 'Transaction hash', value: data.txHash, mono: true });
  return {
    overline: isWallet ? 'DIRECT TRANSFER SENT' : 'PAYMENT SENT',
    amount: `${data.amount} ${data.symbol}`,
    subtitle: isWallet
      ? `Sent to ${shortAddress(data.identityValue)}`
      : `Sent to ${displayIdentity(data.identityType)} · ${credential}`,
    symbol: data.symbol,
    status: isWallet ? 'Completed' : 'Sent',
    lines,
    txHash: data.txHash,
    network: receiptNetworkLabel(),
    generatedAt: new Date(),
  };
}

function buildActionReceipt(data: ActionSuccess, walletAddress: string | null): ReceiptData {
  if (data.mode === 'refund') {
    const group = data.groups[0];
    const lines: ReceiptLine[] = [
      {
        label: 'Refunded',
        value: group ? `${group.amount} ${group.symbol}` : 'N/A',
      },
    ];
    if (walletAddress) {
      lines.push({ label: 'Wallet', value: walletAddress, mono: true });
    }
    lines.push({
      label: 'Date & time',
      value: formatReceiptDateTime(String(Math.floor(Date.now() / 1000))) || 'N/A',
    });
    lines.push({ label: 'Transaction hash', value: data.txHash, mono: true });
    return {
      overline: 'PAYMENT REFUNDED',
      amount: group ? `${group.amount} ${group.symbol}` : 'Payment refunded',
      subtitle: walletAddress
        ? `Returned to ${shortAddress(walletAddress)}`
        : 'Returned to your wallet',
      symbol: group?.symbol ?? data.groups[0]?.symbol ?? 'XLM',
      status: 'Completed',
      lines,
      txHash: data.txHash,
      network: receiptNetworkLabel(),
      generatedAt: new Date(),
    };
  }
  const single = data.groups.length === 1 ? data.groups[0] : null;
  const lines: ReceiptLine[] = data.groups.map((group) => ({
    label: data.groups.length > 1 ? `Claimed (${group.symbol})` : 'Claimed',
    value: `${group.amount} ${group.symbol}`,
  }));
  for (const group of data.groups) {
    if (group.fee) {
      lines.push({
        label: `Claim all fee (${group.symbol})`,
        value: `${group.fee} ${group.symbol}`,
      });
    }
  }
  if (walletAddress) {
    lines.push({ label: 'Wallet', value: walletAddress, mono: true });
  }
  lines.push({
    label: 'Date & time',
    value: formatReceiptDateTime(String(Math.floor(Date.now() / 1000))) || 'N/A',
  });
  lines.push({ label: 'Transaction hash', value: data.txHash, mono: true });
  return {
    overline: data.count > 1 ? 'CLAIM ALL COMPLETE' : 'PAYMENT CLAIMED',
    amount: single ? `${single.amount} ${single.symbol}` : `${data.count} payments`,
    subtitle: walletAddress
      ? `Added to ${shortAddress(walletAddress)}`
      : 'Added to your wallet',
    symbol: single?.symbol ?? data.groups[0]?.symbol ?? 'XLM',
    status: 'Completed',
    lines,
    txHash: data.txHash,
    network: receiptNetworkLabel(),
    generatedAt: new Date(),
  };
}

function buildActivityReceipt(
  item: WalletActivity,
  credential: StoredCredential | null,
  walletAddress?: string | null,
): ReceiptData | null {
  const txHash = activityTxHash(item);
  if (!txHash) return null;
  const decimals = item.token_decimals ?? 7;
  const symbol = assetSymbol(item);
  const isSent = item.direction === 'sent';
  const isClaim = item.kind === 'claim';
  const isTransfer = item.kind === 'transfer';
  const isRefund = item.kind === 'refund';
  const isRefundedDeposit = !isClaim && !isTransfer && !isRefund && item.status === 'refunded';
  const type = credential?.type ?? activityIdentityType(item) ?? 'wallet';
  const typeLabel = displayIdentity(type);
  const credentialLabel = credential
    ? shortCredentialValue(credential.type, credential.value)
    : '';
  const displayAmount = formatUnits(activityDisplayAmount(item), decimals);
  const fee =
    isSent && item.fee_amount && item.fee_amount !== '0'
      ? formatUnits(item.fee_amount, decimals)
      : null;
  const total =
    isSent && item.amount && item.amount !== activityDisplayAmount(item)
      ? formatUnits(item.amount, decimals)
      : null;

  let overline = isClaim
    ? 'PAYMENT CLAIMED'
    : isRefund
      ? 'PAYMENT REFUNDED'
      : isSent
        ? 'PAYMENT SENT'
        : 'PAYMENT RECEIVED';
  let subtitle = isClaim
    ? walletAddress
      ? `Added to ${shortAddress(walletAddress)}`
      : 'Added to your wallet'
    : isRefund
      ? walletAddress
        ? `Returned to ${shortAddress(walletAddress)}`
        : 'Returned to your wallet'
      : isTransfer
        ? isSent
          ? `Sent to ${shortAddress(item.counterparty_address ?? '')}`
          : `Received from ${shortAddress(item.counterparty_address ?? '')}`
        : isSent
          ? `Sent to ${typeLabel}${credentialLabel ? ` · ${credentialLabel}` : ''}`
          : `Received via ${typeLabel}${credentialLabel ? ` · ${credentialLabel}` : ''}`;
  if (isTransfer) {
    overline = isSent ? 'DIRECT TRANSFER SENT' : 'PAYMENT RECEIVED';
  }
  if (subtitle.endsWith(' · ')) subtitle = subtitle.slice(0, -3);

  const lines: ReceiptLine[] = [];
  if (isRefund) {
    lines.push({ label: 'Refunded', value: `${displayAmount} ${symbol}` });
    lines.push({
      label: 'Refund from',
      value: `${typeLabel}${credentialLabel ? ` · ${credentialLabel}` : ''}`,
    });
  } else if (!isRefundedDeposit) {
    if (isSent && fee) {
      lines.push({ label: 'Protocol fee', value: `${fee} ${symbol}` });
    }
    if (isSent && total) {
      lines.push({ label: 'Total paid', value: `${total} ${symbol}` });
    }
  }
  if (isTransfer) {
    lines.push({
      label: isSent ? 'Recipient wallet' : 'Sender wallet',
      value: item.counterparty_address ?? '',
      mono: true,
    });
  } else if (isClaim || isRefund) {
    lines.push({
      label: 'Wallet',
      value: walletAddress || 'Your wallet',
      mono: Boolean(walletAddress),
    });
  } else {
    lines.push({
      label: isSent ? 'Recipient' : 'Sender',
      value: isSent
        ? credential?.value ?? 'Not saved on this device'
        : shortAddress(item.funder_address),
      mono: !isSent,
    });
  }
  lines.push({
    label: 'Date & time',
    value: formatReceiptDateTime(item.funded_at) || 'N/A',
  });
  lines.push({ label: 'Status', value: activityStatus(item, walletAddress) });
  lines.push({ label: 'Transaction hash', value: txHash, mono: true });

  return {
    overline,
    amount: `${displayAmount} ${symbol}`,
    subtitle,
    symbol,
    status: activityStatus(item, walletAddress),
    lines,
    txHash,
    network: receiptNetworkLabel(),
    generatedAt: new Date(),
  };
}

function formatUserError(error: unknown, fallback: string): string {
  const raw =
    error instanceof Error
      ? error.message.trim()
      : typeof error === 'string'
        ? error.trim()
        : '';
  if (!raw) return fallback;
  if (
    /user (rejected|denied|cancelled|canceled)|rejected by user|request rejected|user canceled|user cancelled/i.test(
      raw,
    )
  ) {
    return 'The request was cancelled before it was completed. No funds were moved.';
  }
  if (/failed to fetch|networkerror|network request failed|load failed|fetch failed/i.test(raw)) {
    return 'The wallet service could not be reached. Check your internet connection and try again.';
  }
  if (
    /^Wallet service returned \d{3}$/i.test(raw) ||
    /^Proof service is unavailable \(\d{3}\)$/i.test(raw) ||
    /service (is )?(temporarily )?unavailable/i.test(raw) ||
    /\b50[234]\b/.test(raw)
  ) {
    return 'The wallet service is temporarily unavailable. Please try again shortly.';
  }
  if (/^request failed$/i.test(raw)) {
    return 'Something went wrong on our side. Please try again.';
  }
  if (/^Privy session is invalid or expired$/i.test(raw)) {
    return 'Your sign-in session expired. Refresh the page to continue.';
  }
  if (/^Proof generation failed$/i.test(raw)) {
    return 'The claim proof could not be generated right now. Please try again shortly.';
  }
  if (/account not found/i.test(raw)) {
    return 'Your account needs a small XLM balance to activate before it can send or claim.';
  }
  if (/^Transaction failed:|^Transaction submission failed:|Bad union switch|HostError|Error\(/i.test(raw)) {
    return 'The transaction could not be completed. No funds were moved. Refresh and try again.';
  }
  return raw.length > 320 ? `${raw.slice(0, 317)}…` : raw;
}

const FALLBACK_NATIVE_RESERVE = '2';
const CLASSIC_SEND_FEE_RESERVE_STROOPS = 10_000n; // 0.001 XLM
const CONTRACT_SEND_FEE_RESERVE_STROOPS = 500_000n; // 0.05 XLM

function nativeSpendableStroops(
  balanceStroops: bigint,
  nativeReserve: string,
  walletTransfer: boolean,
): bigint {
  let reserveStroops: bigint;
  try {
    reserveStroops = parsePositiveAmount(nativeReserve);
  } catch {
    reserveStroops = 20_000_000n;
  }
  const feeReserve = walletTransfer
    ? CLASSIC_SEND_FEE_RESERVE_STROOPS
    : CONTRACT_SEND_FEE_RESERVE_STROOPS;
  const locked = reserveStroops + feeReserve;
  return balanceStroops > locked ? balanceStroops - locked : 0n;
}

function spendableSendStroops(
  balance: WalletBalance,
  nativeReserve: string,
  walletTransfer: boolean,
): bigint {
  const balanceStroops = parsePositiveAmount(balance.amount);
  if (!balance.isNative) return balanceStroops;
  return nativeSpendableStroops(balanceStroops, nativeReserve, walletTransfer);
}

function sendAmountError(
  raw: string,
  balance: WalletBalance | null,
  walletTransfer: boolean,
  feeBps: number,
  feeKnown: boolean,
  nativeReserve: string,
): string | null {
  if (!balance) return 'You need a funded asset before sending.';
  if (!raw.trim()) return 'Enter an amount to send.';
  let netStroops: bigint;
  let availableStroops: bigint;
  try {
    netStroops = parsePositiveAmount(raw);
    availableStroops = parsePositiveAmount(balance.amount);
  } catch (error) {
    return error instanceof Error ? error.message : 'Enter a valid amount.';
  }
  if (balance.isNative) {
    availableStroops = nativeSpendableStroops(
      availableStroops,
      nativeReserve,
      walletTransfer,
    );
  }
  const nativeReserveNote = balance.isNative
    ? 'A small XLM reserve is kept for network fees.'
    : '';
  const availableMessage = balance.isNative
    ? `Amount exceeds your spendable XLM balance. ${nativeReserveNote}`
    : `Amount exceeds your available ${balance.code} balance.`;
  if (walletTransfer) {
    return netStroops > availableStroops ? availableMessage : null;
  }
  if (feeKnown) {
    const grossStroops = grossForNetAmount(netStroops, feeBps);
    if (grossStroops > availableStroops) {
      return balance.isNative
        ? `Amount plus the ${formatFeeBps(feeBps)} fee exceeds your spendable XLM balance. ${nativeReserveNote}`
        : `Amount plus the ${formatFeeBps(feeBps)} fee exceeds your available ${balance.code} balance.`;
    }
  } else if (netStroops > availableStroops) {
    return availableMessage;
  }
  return null;
}

type StoredCredential = { type: string; value: string };
type BeneficiaryIdentity = { type: IdentityTypeName; value: string };
type Beneficiary = {
  id: string;
  name: string;
  identities: BeneficiaryIdentity[];
  updatedAt: number;
};
type WalletCache = {
  address: string;
  network: string;
  updatedAt: number;
  balances: WalletBalances | null;
  inbox: WalletInbox | null;
  inboxFilter?: InboxFilter;
  inboxPage?: number;
  activity: WalletActivity[];
  activitySynced: boolean;
  feePolicy: FeePolicy | null;
  sentCredentials: Record<string, StoredCredential>;
  lastIdentityType?: IdentityTypeName;
  beneficiaries: Beneficiary[];
  confirmedRecipients: string[];
};

const WALLET_CACHE_KEY = 'fliud-wallet-cache-v2';
const LEGACY_WALLET_CACHE_KEY = 'fliud-wallet-cache-v1';
const WALLET_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const LEGACY_CONFIRMED_RECIPIENTS_KEY = 'fliud-confirmed-recipients-v1';
const SENT_CREDENTIAL_CACHE_LIMIT = 500;

function isIdentityTypeName(value: unknown): value is IdentityTypeName {
  return (
    typeof value === 'string' &&
    IDENTITY_TYPES.some((item) => item.name === value)
  );
}

function normalizeBeneficiaryIdentity(identity: BeneficiaryIdentity): BeneficiaryIdentity {
  const trimmed = identity.value.trim();
  return {
    type: identity.type,
    value: identity.type === 'wallet' ? trimmed : normalizeIdentityValue(identity.type, trimmed),
  };
}

function beneficiaryIdentityKey(identity: BeneficiaryIdentity) {
  const normalized = normalizeBeneficiaryIdentity(identity);
  return `${normalized.type}:${normalized.value}`;
}

const RECIPIENT_CONFIRMATIONS_LIMIT = 200;

function recipientConfirmationKey(type: IdentityTypeName, value: string) {
  return beneficiaryIdentityKey(
    normalizeBeneficiaryIdentity({ type, value }),
  );
}

function sanitizeRecipientConfirmations(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result.slice(-RECIPIENT_CONFIRMATIONS_LIMIT);
}

function beneficiaryContainsIdentity(beneficiary: Beneficiary, identity: BeneficiaryIdentity) {
  const key = beneficiaryIdentityKey(identity);
  return beneficiary.identities.some((entry) => beneficiaryIdentityKey(entry) === key);
}

function findBeneficiaryByIdentity(beneficiaries: Beneficiary[], identity: BeneficiaryIdentity) {
  return beneficiaries.find((item) => beneficiaryContainsIdentity(item, identity)) ?? null;
}

function findBeneficiaryByName(beneficiaries: Beneficiary[], name: string) {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return null;
  return (
    beneficiaries.find((item) => item.name.trim().toLowerCase() === normalized) ?? null
  );
}

function beneficiaryMatchesSearch(beneficiary: Beneficiary, rawQuery: string) {
  const query = rawQuery.trim().toLowerCase().replace(/^@/, '');
  if (!query) return true;
  const searchable = [
    beneficiary.name,
    ...beneficiary.identities.flatMap((identity) => [
      identity.type,
      displayIdentity(identity.type),
      identity.value,
      displayIdentityValue(identity.type, identity.value),
      shortCredentialValue(identity.type, identity.value),
    ]),
  ];
  return searchable.some((value) => value.toLowerCase().includes(query));
}

function beneficiarySuggestionScore(beneficiary: Beneficiary, rawQuery: string) {
  const query = rawQuery.trim().toLowerCase().replace(/^@/, '');
  if (!query) return -1;
  const candidates = [
    beneficiary.name.trim().toLowerCase(),
    ...beneficiary.identities.flatMap((identity) => [
      displayIdentityValue(identity.type, identity.value).trim().toLowerCase(),
      identity.value.trim().toLowerCase(),
      shortCredentialValue(identity.type, identity.value).trim().toLowerCase(),
    ]),
  ];
  let score = -1;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate === query) {
      score = Math.max(score, 100);
    } else if (candidate.startsWith(query)) {
      score = Math.max(score, 80);
    } else if (candidate.includes(query)) {
      score = Math.max(score, 60);
    }
  }
  return score;
}

function bestBeneficiaryIdentityForQuery(
  beneficiary: Beneficiary,
  rawQuery: string,
): BeneficiaryIdentity {
  const query = rawQuery.trim().toLowerCase().replace(/^@/, '');
  let best = beneficiary.identities[0];
  let bestScore = -1;
  for (const identity of beneficiary.identities) {
    const candidates = [
      displayIdentityValue(identity.type, identity.value).trim().toLowerCase(),
      identity.value.trim().toLowerCase(),
      shortCredentialValue(identity.type, identity.value).trim().toLowerCase(),
    ];
    let score = -1;
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (candidate === query) score = Math.max(score, 100);
      else if (candidate.startsWith(query)) score = Math.max(score, 80);
      else if (candidate.includes(query)) score = Math.max(score, 60);
    }
    if (score > bestScore) {
      best = identity;
      bestScore = score;
    }
  }
  return best;
}

type RecentRecipient = {
  type: IdentityTypeName;
  value: string;
  updatedAt: number;
};

const RECENT_RECIPIENTS_LIMIT = 12;

type RecipientSuggestion = {
  key: string;
  identity: BeneficiaryIdentity;
  beneficiary: Beneficiary | null;
  score: number;
  updatedAt: number;
};

function sanitizeRecentRecipients(value: unknown): RecentRecipient[] {
  if (!Array.isArray(value)) return [];
  const byKey = new Map<string, RecentRecipient>();
  for (const item of value) {
    if (
      !isRecord(item) ||
      !isIdentityTypeName(item.type) ||
      typeof item.value !== 'string'
    ) {
      continue;
    }
    const normalized = normalizeBeneficiaryIdentity({
      type: item.type,
      value: item.value,
    });
    if (!normalized.value) continue;
    if (
      normalized.type === 'wallet' &&
      !isValidStellarPublicKey(normalized.value)
    ) {
      continue;
    }
    const rawUpdatedAt = Number(item.updatedAt);
    const updatedAt =
      Number.isFinite(rawUpdatedAt) && rawUpdatedAt > 0 ? rawUpdatedAt : 0;
    const key = beneficiaryIdentityKey(normalized);
    const existing = byKey.get(key);
    if (!existing || updatedAt > existing.updatedAt) {
      byKey.set(key, {
        type: normalized.type,
        value: normalized.value,
        updatedAt,
      });
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, RECENT_RECIPIENTS_LIMIT);
}

function mergeRecentRecipients(
  ...lists: RecentRecipient[][]
): RecentRecipient[] {
  return sanitizeRecentRecipients(lists.flat());
}

function recentRecipientsFromActivity(
  activity: WalletActivity[],
  sentCredentials: Record<string, StoredCredential>,
  linkedIdentityHashes: Map<string, StoredCredential>,
): RecentRecipient[] {
  const seen = new Set<string>();
  const result: RecentRecipient[] = [];
  const ordered = [...activity].sort(
    (a, b) => Number(b.funded_at) - Number(a.funded_at),
  );
  for (const item of ordered) {
    if (item.direction !== 'sent' || item.kind === 'claim') continue;
    const credential = resolveActivityCredential(
      item,
      sentCredentials,
      linkedIdentityHashes,
    );
    if (!credential || !isIdentityTypeName(credential.type)) continue;
    const identity = normalizeBeneficiaryIdentity({
      type: credential.type,
      value: credential.value,
    });
    if (!identity.value) continue;
    if (identity.type === 'wallet' && !isValidStellarPublicKey(identity.value)) {
      continue;
    }
    const key = beneficiaryIdentityKey(identity);
    if (seen.has(key)) continue;
    seen.add(key);
    const fundedAt = Number(item.funded_at);
    result.push({
      type: identity.type,
      value: identity.value,
      updatedAt: Number.isFinite(fundedAt) ? fundedAt * 1000 : 0,
    });
    if (result.length >= RECENT_RECIPIENTS_LIMIT) break;
  }
  return result;
}

function recentRecipientSuggestionScore(recipient: RecentRecipient, rawQuery: string) {
  const query = rawQuery.trim().toLowerCase().replace(/^@/, '');
  if (!query) return -1;
  const candidates = [
    displayIdentityValue(recipient.type, recipient.value).trim().toLowerCase(),
    recipient.value.trim().toLowerCase(),
    shortCredentialValue(recipient.type, recipient.value).trim().toLowerCase(),
  ];
  let score = -1;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (candidate === query) score = Math.max(score, 100);
    else if (candidate.startsWith(query)) score = Math.max(score, 80);
    else if (candidate.includes(query)) score = Math.max(score, 60);
  }
  return score;
}

function buildRecipientSuggestions(
  beneficiaries: Beneficiary[],
  recentRecipients: RecentRecipient[],
  rawQuery: string,
): RecipientSuggestion[] {
  if (!rawQuery.trim()) return [];
  const savedKeys = new Set<string>();
  for (const beneficiary of beneficiaries) {
    for (const identity of beneficiary.identities) {
      savedKeys.add(beneficiaryIdentityKey(identity));
    }
  }
  const suggestions: RecipientSuggestion[] = [];
  for (const beneficiary of beneficiaries) {
    const score = beneficiarySuggestionScore(beneficiary, rawQuery);
    if (score < 0) continue;
    suggestions.push({
      key: `beneficiary:${beneficiary.id}`,
      identity: bestBeneficiaryIdentityForQuery(beneficiary, rawQuery),
      beneficiary,
      score,
      updatedAt: beneficiary.updatedAt,
    });
  }
  for (const recent of recentRecipients) {
    const identity = normalizeBeneficiaryIdentity({
      type: recent.type,
      value: recent.value,
    });
    if (savedKeys.has(beneficiaryIdentityKey(identity))) continue;
    const score = recentRecipientSuggestionScore(recent, rawQuery);
    if (score < 0) continue;
    suggestions.push({
      key: `recent:${beneficiaryIdentityKey(identity)}`,
      identity,
      beneficiary: null,
      score,
      updatedAt: recent.updatedAt,
    });
  }
  return suggestions
    .sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt)
    .slice(0, 5);
}

type BeneficiarySaveTarget = {
  target: Beneficiary | null;
  reason: 'selected' | 'identity' | 'name' | 'new';
  identityOwner: Beneficiary | null;
  alreadyContainsIdentity: boolean;
};

function resolveBeneficiarySaveTarget(
  beneficiaries: Beneficiary[],
  identity: BeneficiaryIdentity | null,
  rawName: string,
  selectedId: string | null,
): BeneficiarySaveTarget {
  const selected = selectedId
    ? beneficiaries.find((item) => item.id === selectedId) ?? null
    : null;
  const identityOwner = identity ? findBeneficiaryByIdentity(beneficiaries, identity) : null;
  if (selected) {
    return {
      target: selected,
      reason: 'selected',
      identityOwner,
      alreadyContainsIdentity: identity ? beneficiaryContainsIdentity(selected, identity) : false,
    };
  }
  if (identity && identityOwner) {
    return {
      target: identityOwner,
      reason: 'identity',
      identityOwner,
      alreadyContainsIdentity: true,
    };
  }
  const nameMatch = findBeneficiaryByName(beneficiaries, rawName);
  if (nameMatch) {
    return {
      target: nameMatch,
      reason: 'name',
      identityOwner,
      alreadyContainsIdentity: identity ? beneficiaryContainsIdentity(nameMatch, identity) : false,
    };
  }
  return { target: null, reason: 'new', identityOwner, alreadyContainsIdentity: false };
}

function sanitizeBeneficiaries(value: unknown): Beneficiary[] {
  if (!Array.isArray(value)) return [];
  const result: Beneficiary[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!id || !name || !Array.isArray(item.identities)) continue;
    const seen = new Set<string>();
    const identities: BeneficiaryIdentity[] = [];
    for (const rawIdentity of item.identities) {
      if (!isRecord(rawIdentity)) continue;
      if (!isIdentityTypeName(rawIdentity.type)) continue;
      if (typeof rawIdentity.value !== 'string' || !rawIdentity.value) continue;
      const normalized = normalizeBeneficiaryIdentity({
        type: rawIdentity.type,
        value: rawIdentity.value,
      });
      if (!normalized.value) continue;
      const key = beneficiaryIdentityKey(normalized);
      if (seen.has(key)) continue;
      seen.add(key);
      identities.push(normalized);
    }
    if (!identities.length) continue;
    result.push({
      id,
      name,
      identities,
      updatedAt: Number(item.updatedAt) || Date.now(),
    });
  }
  return result;
}

const BENEFICIARY_VAULT_STORAGE_PREFIX = 'fliud-beneficiary-vault-v1';
const BENEFICIARY_VAULT_VERSION = 1 as const;
const BENEFICIARY_VAULT_SLOT_CONTEXT = 'fliud:beneficiary-vault-slot:v1';
const BENEFICIARY_VAULT_KEY_CONTEXT = 'fliud:beneficiary-vault-key:v1';
const BENEFICIARY_VAULT_AAD_CONTEXT = 'fliud:beneficiary-vault-aad:v1';
const BENEFICIARY_VAULT_INFO = 'fliud-beneficiary-vault-v1';
const BENEFICIARY_VAULT_SALT_BYTES = 32;
const BENEFICIARY_VAULT_IV_BYTES = 12;

type EncryptedBeneficiaryVault = {
  version: 1;
  salt: string;
  iv: string;
  ciphertext: string;
};

type BeneficiaryVaultPayload = {
  version: 1;
  beneficiaries: Beneficiary[];
  recentRecipients: RecentRecipient[];
};

type BeneficiaryVaultData = {
  beneficiaries: Beneficiary[];
  recentRecipients: RecentRecipient[];
};

type BeneficiaryVaultSession = {
  identity: string;
  slot: string;
  salt: Uint8Array;
  key: CryptoKey;
};

function beneficiaryVaultIdentity(address: string, network: string) {
  return `${network}:${address}`;
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return new Uint8Array(digest);
}

async function beneficiaryVaultSlot(address: string, network: string) {
  return toHex(
    await sha256Bytes(
      `${BENEFICIARY_VAULT_SLOT_CONTEXT}|${network}|${address}`,
    ),
  );
}

async function beneficiaryVaultKeyHash(address: string, network: string) {
  return sha256Bytes(
    `${BENEFICIARY_VAULT_KEY_CONTEXT}|${network}|${address}`,
  );
}

function beneficiaryVaultStorageKey(slot: string) {
  return `${BENEFICIARY_VAULT_STORAGE_PREFIX}:${slot}`;
}

function beneficiaryVaultAad(address: string, network: string) {
  return new TextEncoder().encode(
    `${BENEFICIARY_VAULT_AAD_CONTEXT}|${BENEFICIARY_VAULT_VERSION}|${network}|${address}`,
  );
}

function sanitizeBeneficiaryVaultEnvelope(
  value: unknown,
): EncryptedBeneficiaryVault | null {
  if (!isRecord(value) || value.version !== BENEFICIARY_VAULT_VERSION) return null;
  if (
    typeof value.salt !== 'string' ||
    typeof value.iv !== 'string' ||
    typeof value.ciphertext !== 'string'
  ) {
    return null;
  }
  try {
    if (bytesFromBase64(value.salt).length !== BENEFICIARY_VAULT_SALT_BYTES) {
      return null;
    }
    if (bytesFromBase64(value.iv).length !== BENEFICIARY_VAULT_IV_BYTES) {
      return null;
    }
    if (bytesFromBase64(value.ciphertext).length < 17) return null;
  } catch {
    return null;
  }
  return {
    version: BENEFICIARY_VAULT_VERSION,
    salt: value.salt,
    iv: value.iv,
    ciphertext: value.ciphertext,
  };
}

function readBeneficiaryVaultEnvelope(slot: string): EncryptedBeneficiaryVault | null {
  try {
    const raw = localStorage.getItem(beneficiaryVaultStorageKey(slot));
    if (!raw) return null;
    return sanitizeBeneficiaryVaultEnvelope(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeBeneficiaryVaultEnvelope(
  slot: string,
  envelope: EncryptedBeneficiaryVault,
) {
  try {
    localStorage.setItem(
      beneficiaryVaultStorageKey(slot),
      JSON.stringify(envelope),
    );
  } catch {
    // Private browsing or storage quotas can reject writes; session cache remains.
  }
}

function removeBeneficiaryVaultEnvelope(slot: string) {
  try {
    localStorage.removeItem(beneficiaryVaultStorageKey(slot));
  } catch {
    // Ignore storage access failures.
  }
}

async function signBeneficiaryVaultKey(
  signRawHash: ReturnType<typeof useSignRawHash>['signRawHash'],
  address: string,
  network: string,
) {
  const keyHash = await beneficiaryVaultKeyHash(address, network);
  const result = await signRawHash({
    address,
    chainType: 'stellar',
    hash: `0x${toHex(keyHash)}`,
  });
  const signature = fromHex(result.signature);
  if (signature.length !== 64) {
    throw new Error('Unexpected beneficiary vault signature.');
  }
  const keypair = Keypair.fromPublicKey(address);
  if (!keypair.verify(Buffer.from(keyHash), Buffer.from(signature))) {
    throw new Error('Beneficiary vault signature could not be verified.');
  }
  return signature;
}

function cryptoBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return copy;
}

async function deriveBeneficiaryVaultKey(
  signature: Uint8Array,
  salt: Uint8Array,
) {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    cryptoBytes(signature),
    'HKDF',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: cryptoBytes(salt),
      info: cryptoBytes(new TextEncoder().encode(BENEFICIARY_VAULT_INFO)),
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptBeneficiaryVault(
  key: CryptoKey,
  salt: Uint8Array,
  address: string,
  network: string,
  data: BeneficiaryVaultData,
): Promise<EncryptedBeneficiaryVault> {
  const iv = crypto.getRandomValues(new Uint8Array(BENEFICIARY_VAULT_IV_BYTES));
  const payload: BeneficiaryVaultPayload = {
    version: BENEFICIARY_VAULT_VERSION,
    beneficiaries: sanitizeBeneficiaries(data.beneficiaries),
    recentRecipients: sanitizeRecentRecipients(data.recentRecipients),
  };
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: cryptoBytes(beneficiaryVaultAad(address, network)),
    },
    key,
    cryptoBytes(new TextEncoder().encode(JSON.stringify(payload))),
  );
  return {
    version: BENEFICIARY_VAULT_VERSION,
    salt: base64FromBytes(salt),
    iv: base64FromBytes(iv),
    ciphertext: base64FromBytes(new Uint8Array(ciphertext)),
  };
}

async function decryptBeneficiaryVault(
  key: CryptoKey,
  envelope: EncryptedBeneficiaryVault,
  address: string,
  network: string,
): Promise<BeneficiaryVaultData> {
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: cryptoBytes(bytesFromBase64(envelope.iv)),
      additionalData: cryptoBytes(beneficiaryVaultAad(address, network)),
    },
    key,
    cryptoBytes(bytesFromBase64(envelope.ciphertext)),
  );
  const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
  if (!isRecord(parsed) || parsed.version !== BENEFICIARY_VAULT_VERSION) {
    throw new Error('Unsupported beneficiary vault.');
  }
  return {
    beneficiaries: sanitizeBeneficiaries(parsed.beneficiaries),
    recentRecipients: sanitizeRecentRecipients(parsed.recentRecipients),
  };
}

function newBeneficiaryId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `beneficiary-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function beneficiaryNameFallback(identity: BeneficiaryIdentity) {
  return shortCredentialValue(identity.type, identity.value) || displayIdentity(identity.type);
}

function saveBeneficiaryIdentity(
  beneficiaries: Beneficiary[],
  rawName: string,
  identity: BeneficiaryIdentity,
  targetId: string | null,
): Beneficiary[] {
  const normalizedIdentity = normalizeBeneficiaryIdentity(identity);
  const trimmedName = rawName.trim();
  const now = Date.now();
  let resolvedId =
    targetId && beneficiaries.some((item) => item.id === targetId) ? targetId : null;
  let resolvedName = trimmedName;
  if (!resolvedId) {
    resolvedId = findBeneficiaryByIdentity(beneficiaries, normalizedIdentity)?.id ?? null;
  }
  if (!resolvedId) {
    const existingByName = findBeneficiaryByName(beneficiaries, trimmedName);
    if (existingByName) {
      resolvedId = existingByName.id;
      resolvedName = existingByName.name;
    }
  }
  if (!resolvedId) {
    return [
      ...beneficiaries,
      {
        id: newBeneficiaryId(),
        name: resolvedName || beneficiaryNameFallback(normalizedIdentity),
        identities: [normalizedIdentity],
        updatedAt: now,
      },
    ];
  }
  const key = beneficiaryIdentityKey(normalizedIdentity);
  return beneficiaries
    .map((item) => {
      if (item.id !== resolvedId) {
        const identities = item.identities.filter(
          (entry) => beneficiaryIdentityKey(entry) !== key,
        );
        if (identities.length === item.identities.length) return item;
        return identities.length
          ? { ...item, identities, updatedAt: now }
          : null;
      }
      const alreadyIncluded = item.identities.some(
        (entry) => beneficiaryIdentityKey(entry) === key,
      );
      return {
        ...item,
        name: resolvedName || item.name,
        identities: alreadyIncluded ? item.identities : [...item.identities, normalizedIdentity],
        updatedAt: now,
      };
    })
    .filter((item): item is Beneficiary => item !== null);
}

function sanitizeSentCredentials(value: unknown): Record<string, StoredCredential> {
  if (!isRecord(value)) return {};
  const result: Record<string, StoredCredential> = {};
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (count >= SENT_CREDENTIAL_CACHE_LIMIT) break;
    if (!key || !isRecord(raw) || !isIdentityTypeName(raw.type)) continue;
    if (typeof raw.value !== 'string') continue;
    const normalized = normalizeBeneficiaryIdentity({
      type: raw.type,
      value: raw.value,
    });
    if (!normalized.value) continue;
    result[key] = normalized;
    count += 1;
  }
  return result;
}

function readWalletCache(
  address: string,
  network: string,
): WalletCache | null {
  try {
    const raw = sessionStorage.getItem(WALLET_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WalletCache>;
    const updatedAt = Number(parsed.updatedAt);
    if (
      !isRecord(parsed) ||
      parsed.address !== address ||
      parsed.network !== network ||
      !Number.isFinite(updatedAt) ||
      updatedAt <= 0 ||
      updatedAt > Date.now() + 60_000 ||
      Date.now() - updatedAt > WALLET_CACHE_TTL_MS
    ) {
      clearWalletCache();
      return null;
    }
    const inboxFilter: InboxFilter | undefined =
      parsed.inboxFilter === 'unclaimed' ||
      parsed.inboxFilter === 'window-ended' ||
      parsed.inboxFilter === 'all'
        ? parsed.inboxFilter
        : undefined;
    return {
      address,
      network,
      updatedAt,
      balances: parsed.balances ?? null,
      inbox: normalizeWalletInbox(parsed.inbox),
      inboxFilter,
      inboxPage:
        typeof parsed.inboxPage === 'number' &&
        Number.isFinite(parsed.inboxPage) &&
        parsed.inboxPage >= 1
          ? Math.floor(parsed.inboxPage)
          : undefined,
      activity: Array.isArray(parsed.activity) ? parsed.activity : [],
      activitySynced: Boolean(parsed.activitySynced),
      feePolicy: parsed.feePolicy ?? null,
      sentCredentials: sanitizeSentCredentials(parsed.sentCredentials),
      lastIdentityType: isIdentityTypeName(parsed.lastIdentityType)
        ? parsed.lastIdentityType
        : undefined,
      beneficiaries: sanitizeBeneficiaries(parsed.beneficiaries),
      confirmedRecipients: sanitizeRecipientConfirmations(
        parsed.confirmedRecipients,
      ),
    };
  } catch {
    clearWalletCache();
    return null;
  }
}

function writeWalletCache(cache: WalletCache) {
  try {
    sessionStorage.setItem(WALLET_CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Private browsing or storage quotas can reject writes; cached UI is best-effort.
  }
}

function clearWalletCache() {
  try {
    sessionStorage.removeItem(WALLET_CACHE_KEY);
    localStorage.removeItem(LEGACY_WALLET_CACHE_KEY);
    localStorage.removeItem(LEGACY_CONFIRMED_RECIPIENTS_KEY);
  } catch {
    // Ignore storage access failures.
  }
}

type ActivityDayGroup = {
  key: string;
  label: string;
  dateLabel: string;
  items: WalletActivity[];
};

function activityDate(fundedAt: string): Date | null {
  const seconds = Number(fundedAt);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

function dayKey(date: Date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function formatActivityDayLabel(date: Date) {
  return formatFriendlyDate(date, { weekday: true });
}

function formatActivityDayDate(date: Date) {
  return formatFriendlyDate(date, { relative: false, year: 'always' });
}

function formatActivityTime(fundedAt: string) {
  const date = parseUnixSeconds(fundedAt);
  return date ? formatFriendlyTime(date) : '';
}

function formatActivityWhen(fundedAt: string) {
  return formatFriendlyDateTimeFromSeconds(fundedAt);
}

function groupActivitiesByDay(items: WalletActivity[]): ActivityDayGroup[] {
  const groups = new Map<string, { date: Date | null; items: WalletActivity[] }>();
  for (const item of items) {
    const date = activityDate(item.funded_at);
    const key = date ? dayKey(date) : 'unknown';
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(key, { date, items: [item] });
    }
  }
  return Array.from(groups.entries()).map(([key, group]) => ({
    key,
    label: group.date ? formatActivityDayLabel(group.date) : 'Unknown date',
    dateLabel: group.date ? formatActivityDayDate(group.date) : '',
    items: group.items,
  }));
}

function activityCountLabel(total: number) {
  return `${total} ${total === 1 ? 'transaction' : 'transactions'}`;
}

function shortCredentialValue(type: string, value: string) {
  if (type === 'wallet') return shortAddress(value);
  return displayIdentityValue(type, value);
}

const SENT_CREDENTIAL_HASH_PREFIX = 'hash:';
const SENT_CREDENTIAL_TX_PREFIX = 'tx:';

function normalizeCredentialLookupKey(value: string | null | undefined) {
  return (value ?? '').trim().replace(/^0x/i, '').toLowerCase();
}

function sentCredentialLookupKeys(item: WalletActivity) {
  const keys = new Set<string>();
  const addKey = (value: string | null | undefined, prefix = '') => {
    const trimmed = (value ?? '').trim();
    if (!trimmed) return;
    keys.add(`${prefix}${trimmed}`);
    const normalized = normalizeCredentialLookupKey(trimmed);
    if (normalized) keys.add(`${prefix}${normalized}`);
  };
  addKey(item.reference);
  addKey(item.identity_hash, SENT_CREDENTIAL_HASH_PREFIX);
  addKey(item.tx_hash, SENT_CREDENTIAL_TX_PREFIX);
  addKey(item.origin_tx_hash, SENT_CREDENTIAL_TX_PREFIX);
  return Array.from(keys);
}

function resolveActivityCredential(
  item: WalletActivity,
  sentCredentials: Record<string, StoredCredential>,
  linkedIdentityHashes: Map<string, StoredCredential>,
): StoredCredential | null {
  if (item.kind === 'transfer' && item.counterparty_address) {
    return { type: 'wallet', value: item.counterparty_address };
  }
  if (item.direction === 'sent' || item.kind === 'refund') {
    for (const key of sentCredentialLookupKeys(item)) {
      const sent = sentCredentials[key];
      if (sent) return sent;
    }
  }
  if (item.identity_hash) {
    const linked = linkedIdentityHashes.get(
      normalizeCredentialLookupKey(item.identity_hash),
    );
    if (linked) return linked;
  }
  return null;
}

function activityTxHash(item: WalletActivity) {
  const txHash = item.tx_hash?.trim();
  if (txHash) return txHash;
  if (item.kind === 'transfer' || item.kind === 'claim' || item.kind === 'refund') {
    return item.reference?.trim() ?? '';
  }
  return '';
}

function activityRefundDeadline(item: WalletActivity) {
  if (item.kind === 'transfer' || item.kind === 'claim' || item.kind === 'refund') {
    return null;
  }
  if (item.refund_deadline) {
    const serverDeadline = Number(item.refund_deadline);
    if (Number.isFinite(serverDeadline) && serverDeadline > 0) {
      return serverDeadline;
    }
  }
  const windowSeconds = Number(item.refund_window);
  const fundedAt = Number(item.funded_at);
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) return null;
  if (!Number.isFinite(fundedAt) || fundedAt <= 0) return null;
  return fundedAt + windowSeconds;
}

function activityRefundRecipient(item: WalletActivity) {
  if (item.kind === 'transfer' || item.kind === 'claim' || item.kind === 'refund') {
    return null;
  }
  return item.refunder_address || item.funder_address || null;
}

function activityIsRefundable(item: WalletActivity, address?: string | null) {
  if (!address) return false;
  if (item.direction !== 'sent') return false;
  if (item.kind === 'transfer' || item.kind === 'claim' || item.kind === 'refund') {
    return false;
  }
  if (item.consumed || item.status !== 'funded') return false;
  if (activityRefundRecipient(item) !== address) return false;
  const deadline = activityRefundDeadline(item);
  if (deadline === null) return false;
  return Math.floor(Date.now() / 1000) > deadline;
}

function ActivityDetail({
  item,
  credential,
  hideAmounts,
  walletAddress,
  refundingId,
  activationRequired,
  onRefund,
}: {
  item: WalletActivity;
  credential: StoredCredential | null;
  hideAmounts: boolean;
  walletAddress: string | null;
  refundingId: string | null;
  activationRequired: boolean;
  onRefund: (item: WalletActivity) => void;
}) {
  const type = credential?.type ?? activityIdentityType(item) ?? 'wallet';
  const identityLabel = displayIdentity(type);
  const identityValue =
    type === 'wallet'
      ? ''
      : credential
        ? shortCredentialValue(credential.type, credential.value)
        : '';
  const isSent = item.direction === 'sent';
  const symbol = assetSymbol(item);
  const amount = formatUnits(activityDisplayAmount(item), item.token_decimals);
  const fee =
    item.fee_amount && item.fee_amount !== '0'
      ? formatUnits(item.fee_amount, item.token_decimals)
      : null;
  const total =
    isSent &&
    item.amount &&
    item.amount !== activityDisplayAmount(item)
      ? formatUnits(item.amount, item.token_decimals)
      : null;
  const deadline = activityRefundDeadline(item);
  const refundable = activityIsRefundable(item, walletAddress);
  const txHash = activityTxHash(item);
  const receipt = buildActivityReceipt(item, credential, walletAddress);
  const [receiptNotice, setReceiptNotice] = useState('');
  const receiptFlight = useSingleFlight();
  const isRefundEvent = item.kind === 'refund';
  const counterpartyFull = isRefundEvent
    ? walletAddress ?? item.funder_address ?? ''
    : item.kind === 'transfer'
      ? item.counterparty_address ?? ''
      : isSent
        ? credential?.value ?? ''
        : item.funder_address;
  const counterpartyDisplay = isRefundEvent
    ? shortAddress(counterpartyFull)
    : item.kind === 'transfer'
      ? shortAddress(counterpartyFull)
      : isSent
        ? credential
          ? shortCredentialValue(credential.type, credential.value)
          : 'Not saved on this device'
        : shortAddress(counterpartyFull);

  function runReceiptAction(
    key: string,
    task: () => Promise<string | void>,
    failureNotice: string,
  ) {
    void receiptFlight.run(key, async () => {
      try {
        const notice = await task();
        if (typeof notice === 'string') setReceiptNotice(notice);
      } catch {
        setReceiptNotice(failureNotice);
      }
    });
  }

  return (
    <div className="activity-detail" id={`activity-detail-${item.deposit_id}`}>
      <div className="activity-detail-grid">
        <div className="activity-detail-item">
          <span>Amount</span>
          <strong>
            <TokenLogo symbol={symbol} size={14} />
            {hideAmounts ? HIDDEN_AMOUNT : amount} {symbol}
          </strong>
        </div>
        {fee && isSent && item.status !== 'refunded' ? (
          <div className="activity-detail-item">
            <span>Protocol fee</span>
            <strong>
              <TokenLogo symbol={symbol} size={14} />
              {hideAmounts ? HIDDEN_AMOUNT : fee} {symbol}
            </strong>
          </div>
        ) : null}
        {total && item.status !== 'refunded' ? (
          <div className="activity-detail-item">
            <span>Total paid</span>
            <strong>
              <TokenLogo symbol={symbol} size={14} />
              {hideAmounts ? HIDDEN_AMOUNT : total} {symbol}
            </strong>
          </div>
        ) : null}
        <div className="activity-detail-item">
          <span>Identity</span>
          <strong className="activity-detail-identity">
            <ProviderLogo type={type} size={15} />
            {identityLabel}
            {identityValue ? ` · ${identityValue}` : ''}
          </strong>
        </div>
        <div className="activity-detail-item">
          <span>{isRefundEvent ? 'Returned to' : isSent ? 'Recipient' : 'Sender'}</span>
          <strong title={counterpartyFull || undefined}>{counterpartyDisplay || 'N/A'}</strong>
        </div>
        <div className="activity-detail-item">
          <span>Date &amp; time</span>
          <strong>{formatFriendlyDateTimeFromSeconds(item.funded_at) || 'N/A'}</strong>
        </div>
        {deadline ? (
          <div className="activity-detail-item">
            <span>Refund window ends</span>
            <strong>{formatFriendlyDateTimeFromSeconds(String(deadline)) || 'N/A'}</strong>
          </div>
        ) : null}
        <div className="activity-detail-item">
          <span>Status</span>
          <strong>{activityStatus(item, walletAddress)}</strong>
        </div>
      </div>
      {refundable ? (
        <div className="activity-refund-panel">
          <div>
            <strong>Refund available</strong>
            <small>
              Return {hideAmounts ? HIDDEN_AMOUNT : amount} {symbol} to your wallet.
            </small>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={refundingId !== null || activationRequired}
            title={
              activationRequired
                ? 'Finish activating your wallet first.'
                : undefined
            }
            onClick={() => onRefund(item)}
          >
            {refundingId === item.deposit_id
              ? 'Refunding…'
              : hideAmounts
                ? 'Refund payment'
                : `Refund ${amount} ${symbol}`}
          </button>
        </div>
      ) : null}
      {deadline && !item.consumed ? (
        <p className="activity-detail-explainer">
          {refundable
            ? 'The refund window has ended. You can refund this unclaimed payment now; the recipient can still claim unless you refund it.'
            : 'Not automatic: after this time the sender can refund unclaimed funds. The recipient can still claim unless it is refunded.'}
        </p>
      ) : null}
      <div className="activity-detail-actions">
        {txHash ? (
          <a
            className="activity-detail-link"
            href={explorerTxUrl(txHash)}
            target="_blank"
            rel="noreferrer"
          >
            <Icon name="link" size={14} />
            View transaction on explorer
          </a>
        ) : (
          <span className="activity-detail-note">
            Explorer link will appear once the transaction is indexed.
          </span>
        )}
        {txHash && receipt ? (
          <div className="activity-receipt-actions">
            <SocialShareButton
              className="btn btn-ghost btn-sm"
              title="Fliud payment"
              text={
                hideAmounts
                  ? 'Fliud transaction'
                  : receiptShareSummary(receipt)
              }
              url={explorerTxUrl(txHash)}
              onNotice={setReceiptNotice}
              disabled={receiptFlight.activeKey !== null}
            />
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={receiptFlight.activeKey !== null}
              onClick={() =>
                runReceiptAction(
                  'share',
                  async () => {
                    const result = await shareReceiptPng(
                      receipt,
                      `fliud-receipt-${txHash.slice(0, 8)}.png`,
                      'Fliud receipt',
                      `${receipt.amount} · ${receipt.overline}`,
                    );
                    return result === 'downloaded'
                      ? 'Receipt image downloaded. Attach it to share it.'
                      : '';
                  },
                  'Could not create the receipt image.',
                )
              }
            >
              <Icon name="share" size={14} />
              {receiptFlight.activeKey === 'share' ? 'Preparing…' : 'Share PNG'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={receiptFlight.activeKey !== null}
              onClick={() =>
                runReceiptAction(
                  'png',
                  async () => {
                    await downloadReceiptPng(
                      receipt,
                      `fliud-receipt-${txHash.slice(0, 8)}.png`,
                    );
                    return 'PNG receipt downloaded.';
                  },
                  'Could not create the receipt image.',
                )
              }
            >
              <Icon name="download" size={14} />
              {receiptFlight.activeKey === 'png' ? 'Preparing…' : 'PNG receipt'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={receiptFlight.activeKey !== null}
              onClick={() =>
                runReceiptAction(
                  'pdf',
                  async () => {
                    await downloadReceiptPdf(
                      receipt,
                      `fliud-receipt-${txHash.slice(0, 8)}.pdf`,
                    );
                    return 'PDF receipt downloaded.';
                  },
                  'Could not create the PDF receipt.',
                )
              }
            >
              <Icon name="download" size={14} />
              {receiptFlight.activeKey === 'pdf' ? 'Preparing…' : 'PDF receipt'}
            </button>
          </div>
        ) : null}
        {receiptNotice ? (
          <span className="activity-detail-note" role="status">
            {receiptNotice}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function receiveQrTargets(address: string | null, identities: LinkedIdentityView[]) {
  const targets: {
    key: string;
    type: IdentityTypeName;
    value: string;
    label: string;
    display: string;
  }[] = [];
  const seen = new Set<string>();
  for (const identity of identities) {
    if (identity.type === 'wallet') continue;
    const spec = IDENTITY_TYPES.find((item) => item.name === identity.type);
    if (!spec) continue;
    const value = identity.value.trim();
    if (!value) continue;
    const type = spec.name;
    const canonical = normalizeIdentityValue(type, value);
    const key = `${type}:${canonical}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({
      key,
      type,
      value,
      label: spec.label,
      display: displayIdentityValue(type, value),
    });
  }
  if (address && isValidStellarPublicKey(address)) {
    targets.push({
      key: `wallet:${address}`,
      type: 'wallet',
      value: address,
      label: 'Wallet address',
      display: address,
    });
  }
  return targets;
}

function validateQrAmount(raw: string) {
  const value = raw.trim();
  if (!value) return '';
  if (value.length > 32 || !/^\d+(?:\.\d{1,7})?$/.test(value)) {
    return 'Enter a positive amount with up to 7 decimals.';
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 'Amount must be greater than zero.';
  }
  if (parsed > 1_000_000_000_000) return 'Amount is too large.';
  return '';
}

function qrAssetLabel(code: string) {
  return code.toUpperCase() === 'USDT0' ? 'USDT' : code;
}

function receiveAssetOptions() {
  return Array.from(
    new Set([
      ...['XLM', 'USDC', 'USDT'],
      ...config.autoTrustAssets.map((item) => qrAssetLabel(item.code.toUpperCase())),
    ]),
  );
}

function downloadDataUrl(dataUrl: string, filename: string) {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

async function copyTextToClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const field = document.createElement('textarea');
  field.value = value;
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('copy failed');
}

function ReceiveQrPanel({
  address,
  identities,
  accountLinks,
  linkingType,
}: {
  address: string | null;
  identities: LinkedIdentityView[];
  accountLinks: AddressCopyLinkAction[];
  linkingType: string | null;
}) {
  const targets = receiveQrTargets(address, identities);
  const targetIdentityTypes = new Set<string>(
    targets.filter((target) => target.type !== 'wallet').map((target) => target.type),
  );
  const unlinkedActions = accountLinks.filter(
    (item) => !item.linked && !targetIdentityTypes.has(item.type),
  );
  const [selectedKey, setSelectedKey] = useState('');
  const [lastIdentityType] = useState(readStoredReceiveIdentityType);
  const [amount, setAmount] = useState('');
  const [asset, setAsset] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrError, setQrError] = useState('');
  const [actionMessage, setActionMessage] = useState('');
  const [linkCopied, setLinkCopied] = useState(false);
  const [qrLinkingType, setQrLinkingType] = useState<string | null>(null);
  const linkCopiedTimer = useRef<number | null>(null);
  const actionFlight = useSingleFlight();

  const activeTarget =
    targets.find((target) => target.key === selectedKey) ??
    targets.find((target) => target.type === lastIdentityType) ??
    targets[0] ??
    null;
  const assetOptions = receiveAssetOptions();
  const amountError = validateQrAmount(amount);
  const link =
    activeTarget && !amountError
      ? buildPaymentLink({
          identityType: activeTarget.type,
          identityValue: activeTarget.value,
          amount: amount.trim() || undefined,
          asset: asset || undefined,
          network: config.stellarNetwork,
          source: 'qr',
          siteUrl: config.siteUrl || undefined,
        })
      : '';
  const qrLoading = Boolean(link) && !qrDataUrl && !qrError;
  const receiveShareText =
    amount.trim() && !amountError
      ? `Pay me ${amount.trim()}${asset ? ` ${qrAssetLabel(asset)}` : ''} on Fliud`
      : asset
        ? `Pay me in ${qrAssetLabel(asset)} on Fliud`
        : 'Pay me on Fliud';

  const qrLinkBusy = qrLinkingType !== null && linkingType === qrLinkingType;
  const qrBusyLabel = unlinkedActions.find((item) => item.type === linkingType)?.label;

  useEffect(() => {
    if (linkingType === null) setQrLinkingType(null);
  }, [linkingType]);

  useEffect(
    () => () => {
      if (linkCopiedTimer.current !== null) {
        window.clearTimeout(linkCopiedTimer.current);
      }
    },
    [],
  );

  useEffect(() => {
    setLinkCopied(false);
  }, [link]);

  useEffect(() => {
    let active = true;
    if (!link) {
      setQrDataUrl('');
      setQrError('');
      return;
    }
    setQrDataUrl('');
    setQrError('');
    makeQrDataUrl(link, 512)
      .then((url) => {
        if (active) setQrDataUrl(url);
      })
      .catch(() => {
        if (!active) return;
        setQrDataUrl('');
        setQrError('Could not generate the QR code. Try again.');
      });
    return () => {
      active = false;
    };
  }, [link]);

  function shareQrImage() {
    if (!qrDataUrl || !activeTarget) return;
    const safeValue = activeTarget.value.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 32);
    const filename = `fliud-${activeTarget.type}-${safeValue || 'qr'}.png`;
    void actionFlight.run('share', async () => {
      setActionMessage('');
      try {
        const response = await fetch(qrDataUrl);
        const blob = await response.blob();
        const file = new File([blob], filename, { type: 'image/png' });
        let canShareFile = false;
        try {
          canShareFile =
            typeof navigator.canShare === 'function' &&
            navigator.canShare({ files: [file] });
        } catch {
          canShareFile = false;
        }
        if (canShareFile) {
          await navigator.share({
            files: [file],
            title: 'Fliud payment QR',
            text: 'Scan or upload this QR to pay me on Fliud.',
          });
          setActionMessage('QR code shared.');
          return;
        }
        downloadDataUrl(qrDataUrl, filename);
        setActionMessage('QR image downloaded. Attach it to share it.');
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') return;
        setActionMessage('Could not share the QR image. Try downloading it instead.');
      }
    });
  }

  function downloadQrImage() {
    if (!qrDataUrl || !activeTarget) return;
    const safeValue = activeTarget.value.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 32);
    void actionFlight.run('download', () => {
      downloadDataUrl(
        qrDataUrl,
        `fliud-${activeTarget.type}-${safeValue || 'qr'}.png`,
      );
      setActionMessage('QR image downloaded.');
    });
  }

  function copyPaymentLink() {
    if (!link) return;
    setLinkCopied(false);
    if (linkCopiedTimer.current !== null) {
      window.clearTimeout(linkCopiedTimer.current);
      linkCopiedTimer.current = null;
    }
    void actionFlight.run('copy', async () => {
      try {
        await copyTextToClipboard(link);
        setActionMessage('Payment link copied.');
        setLinkCopied(true);
        linkCopiedTimer.current = window.setTimeout(() => {
          linkCopiedTimer.current = null;
          setLinkCopied(false);
        }, 2000);
      } catch {
        setActionMessage('Could not copy the payment link.');
      }
    });
  }

  function linkFromQr(item: AddressCopyLinkAction) {
    if (linkingType) return;
    setQrLinkingType(item.type);
    item.onLink();
  }

  return (
    <div className="receive-qr-grid">
      <div className="qr-pick-col">
        <div className="qr-card qr-pick-card">
          <div className="qr-card-head">
            <div>
              <p className="overline">RECEIVING IDENTITY</p>
              <h2>Choose where to get paid</h2>
            </div>
            <span className="qr-card-icon" aria-hidden="true">
              <Icon name="link" size={20} />
            </span>
          </div>
          <p className="qr-card-lead">
            Pick an identity to receive to, then add an optional amount or token.
          </p>

          {targets.length ? (
            <div
              className="receive-target-grid"
              role="radiogroup"
              aria-label="Receiving identity"
            >
              {targets.map((target) => {
                const selected = activeTarget?.key === target.key;
                return (
                  <button
                    key={target.key}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`receive-target ${selected ? 'active' : ''}`}
                    onClick={() => {
                      setSelectedKey(target.key);
                      writeStoredReceiveIdentityType(target.type);
                      setActionMessage('');
                    }}
                  >
                    <span className="qr-target-icon">
                      {target.type === 'wallet' ? (
                        <Icon name="wallet" size={18} />
                      ) : (
                        <ProviderLogo type={target.type} size={18} />
                      )}
                    </span>
                    <span className="qr-target-copy">
                      <strong>{target.label}</strong>
                      <small>
                        {target.type === 'wallet'
                          ? shortAddress(target.value)
                          : target.display}
                      </small>
                    </span>
                    {selected ? (
                      <span className="qr-target-check">
                        <Icon name="check" size={14} />
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="empty-state compact">
              <strong>No receiving identity yet</strong>
              <p>Finish wallet setup or link an account below to create a QR code.</p>
            </div>
          )}
        </div>

        {unlinkedActions.length ? (
          <div className={`qr-card qr-link-card${qrLinkBusy ? ' is-busy' : ''}`}>
            <div className="qr-link-head">
              <div>
                <p className="overline">MORE WAYS TO GET PAID</p>
                <h3>Link another account</h3>
              </div>
              <span className="qr-card-icon" aria-hidden="true">
                <Icon name="link" size={18} />
              </span>
            </div>
            <p className="qr-card-lead">
              Link a social account to add it as a receiving identity.
            </p>
            <div className="receive-link-grid">
              {unlinkedActions.map((item) => {
                const busy = qrLinkBusy && linkingType === item.type;
                return (
                  <button
                    key={item.type}
                    type="button"
                    className={`receive-link-button${busy ? ' is-busy' : ''}`}
                    onClick={() => linkFromQr(item)}
                    disabled={linkingType !== null}
                    aria-busy={busy || undefined}
                  >
                    <span className="receive-link-icon">
                      <ProviderLogo type={item.type} size={15} />
                    </span>
                    <span className="receive-link-label">{item.label}</span>
                    <Icon name="link" size={12} />
                  </button>
                );
              })}
            </div>
            {qrLinkBusy ? (
              <div
                className="account-link-busy"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                <span className="apple-spinner" aria-hidden="true">
                  {Array.from({ length: 8 }, (_, index) => (
                    <span key={index} />
                  ))}
                </span>
                <span className="account-link-busy-label">
                  {qrBusyLabel
                    ? `Opening ${qrBusyLabel}…`
                    : 'Opening secure window…'}
                </span>
              </div>
            ) : null}
          </div>
        ) : null}

        {activeTarget ? (
          <details className="qr-advanced">
            <summary>Advanced · request an amount or token</summary>
            <div className="qr-advanced-body">
              <label htmlFor="qr-amount">
                <span>Amount (optional)</span>
                <input
                  id="qr-amount"
                  value={amount}
                  onChange={(event) => {
                    setAmount(event.target.value);
                    setActionMessage('');
                  }}
                  inputMode="decimal"
                  placeholder="Any amount"
                  autoComplete="off"
                  aria-invalid={amountError ? true : undefined}
                />
              </label>
              <label htmlFor="qr-asset">
                <span>Token (optional)</span>
                <select
                  id="qr-asset"
                  value={asset}
                  onChange={(event) => {
                    setAsset(event.target.value);
                    setActionMessage('');
                  }}
                >
                  <option value="">Any token</option>
                  {assetOptions.map((code) => (
                    <option key={code} value={code}>
                      {qrAssetLabel(code)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {amountError ? (
              <p className="qr-field-error" role="alert">
                {amountError}
              </p>
            ) : (
              <p className="qr-advanced-note">
                These details are prefilled for the sender when they scan or upload this
                QR image. They can still edit them before sending.
              </p>
            )}
          </details>
        ) : null}
      </div>

      <div className="qr-card qr-preview-card">
        <div className="qr-card-head">
          <div>
            <p className="overline">PAYMENT QR</p>
            <h2>Scan or share</h2>
          </div>
          <span className="qr-card-icon" aria-hidden="true">
            <Icon name="qr" size={20} />
          </span>
        </div>
        <p className="qr-card-lead">
          {activeTarget
            ? activeTarget.type === 'wallet'
              ? 'Scan or share to get paid to your wallet.'
              : `Scan or share to get paid to ${activeTarget.label} ${activeTarget.display}.`
            : 'Scan the code or share the link to get paid to your selected identity.'}
        </p>

        <div className="qr-stage">
          {!activeTarget ? (
            <div className="qr-placeholder">
              <Icon name="qr" size={28} />
              <span>Choose a receiving identity to generate your QR code.</span>
            </div>
          ) : qrDataUrl ? (
            <img
              className="qr-image"
              src={qrDataUrl}
              alt={`Payment QR for ${activeTarget.label} ${activeTarget.display}`}
            />
          ) : (
            <div className="qr-placeholder">
              {amountError ? (
                <span>Fix the amount to update the QR code.</span>
              ) : qrError ? (
                <span>{qrError}</span>
              ) : (
                <>
                  <span className="spinner" aria-hidden="true" />
                  <span>{qrLoading ? 'Generating QR code…' : 'Preparing QR code…'}</span>
                </>
              )}
            </div>
          )}
        </div>

        {activeTarget ? (
          <>
            <div className="qr-summary">
              <span>Payment link</span>
              <div className="qr-link-field">
                <code>{link || 'Complete the fields above to generate a link.'}</code>
                <button
                  type="button"
                  className={`qr-link-copy${linkCopied ? ' is-copied' : ''}`}
                  onClick={copyPaymentLink}
                  disabled={
                    !link || Boolean(amountError) || actionFlight.activeKey !== null
                  }
                  aria-label={
                    actionFlight.activeKey === 'copy'
                      ? 'Copying payment link'
                      : linkCopied
                        ? 'Payment link copied'
                        : 'Copy payment link'
                  }
                  title={linkCopied ? 'Copied' : 'Copy payment link'}
                  aria-busy={actionFlight.activeKey === 'copy'}
                >
                  {actionFlight.activeKey === 'copy' ? (
                    <span className="qr-action-spinner" aria-hidden="true" />
                  ) : (
                    <Icon name={linkCopied ? 'check' : 'copy'} size={15} />
                  )}
                </button>
              </div>
            </div>

            <div
              className="receive-qr-actions"
              role="group"
              aria-label="Share payment link and QR code"
            >
              <SocialShareButton
                iconOnly
                className="qr-action-button qr-action-button-primary"
                label="Share payment link"
                title="Pay me on Fliud"
                text={receiveShareText}
                url={link}
                note="Social apps open with your Fliud payment link. Use Share QR image to send the QR picture."
                onNotice={setActionMessage}
                disabled={
                  !link || Boolean(amountError) || actionFlight.activeKey !== null
                }
              />
              <button
                type="button"
                className="qr-action-button"
                onClick={shareQrImage}
                disabled={
                  !qrDataUrl || Boolean(amountError) || actionFlight.activeKey !== null
                }
                aria-label={
                  actionFlight.activeKey === 'share'
                    ? 'Sharing QR image'
                    : 'Share QR image'
                }
                title="Share QR image"
                aria-busy={actionFlight.activeKey === 'share'}
              >
                {actionFlight.activeKey === 'share' ? (
                  <span className="qr-action-spinner" aria-hidden="true" />
                ) : (
                  <Icon name="qr" size={17} />
                )}
              </button>
              <button
                type="button"
                className="qr-action-button"
                onClick={downloadQrImage}
                disabled={
                  !qrDataUrl || Boolean(amountError) || actionFlight.activeKey !== null
                }
                aria-label={
                  actionFlight.activeKey === 'download'
                    ? 'Downloading QR image'
                    : 'Download PNG'
                }
                title="Download PNG"
                aria-busy={actionFlight.activeKey === 'download'}
              >
                {actionFlight.activeKey === 'download' ? (
                  <span className="qr-action-spinner" aria-hidden="true" />
                ) : (
                  <Icon name="download" size={17} />
                )}
              </button>
            </div>
            {actionMessage ? (
              <p className="qr-action-message" role="status">
                {actionMessage}
              </p>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}

function SendQrUpload({
  disabled = false,
  onScannedLink,
}: {
  disabled?: boolean;
  onScannedLink: (parsed: ParsedPaymentLink) => void;
}) {
  const [readerBusy, setReaderBusy] = useState(false);
  const [readerError, setReaderError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileBusyRef = useRef(false);

  async function handleQrFile(file: File | undefined) {
    if (!file || fileBusyRef.current) return;
    fileBusyRef.current = true;
    setReaderBusy(true);
    setReaderError('');
    try {
      const text = await decodeQrImageFile(file);
      const parsed = parsePaymentUrl(text);
      if (!parsed.hasAction) {
        setReaderError(
          parsed.issues[0] ?? 'This QR code does not contain a Fliud payment link.',
        );
        return;
      }
      onScannedLink(parsed);
    } catch (error) {
      setReaderError(
        error instanceof Error ? error.message : 'Could not read that QR image.',
      );
    } finally {
      fileBusyRef.current = false;
      setReaderBusy(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  return (
    <div className="send-qr-upload">
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="qr-file-input"
        tabIndex={-1}
        onChange={(event) => void handleQrFile(event.target.files?.[0])}
      />
      <button
        type="button"
        className="btn btn-secondary btn-sm send-qr-upload-button"
        onClick={() => fileInputRef.current?.click()}
        disabled={disabled || readerBusy}
      >
        <Icon name="scan" size={15} />
        {readerBusy ? 'Reading QR image…' : 'Upload payment QR'}
      </button>
      <p className="send-qr-upload-note">
        Upload a Fliud QR image to fill recipient, amount, and token.
      </p>
      {readerError ? (
        <p className="qr-reader-error" role="alert">
          {readerError}
        </p>
      ) : null}
    </div>
  );
}

export function WalletApp({
  theme,
  onThemeChange,
}: {
  theme: 'light' | 'dark';
  onThemeChange: (theme: 'light' | 'dark') => void;
}) {
  const { ready, authenticated, login, logout } = usePrivy();
  const { isOpen: privyModalOpen } = useModalStatus();
  const { user, refreshUser } = useUser();
  const { identityToken: hookIdentityToken } = useIdentityToken();
  const { createWallet } = useCreateWallet();
  const { signRawHash } = useSignRawHash();
  const {
    linkEmail,
    linkPhone,
    linkGoogle,
    linkApple,
    linkTwitter,
    linkDiscord,
    linkGithub,
    linkLinkedIn,
    linkTiktok,
    linkInstagram,
    linkTelegram,
    linkFarcaster,
    linkOAuth,
  } = useLinkAccount();
  const { unlink: unlinkEmail } = useUnlinkEmail();
  const { unlink: unlinkPhone } = useUnlinkPhone();
  const { unlink: unlinkFarcaster } = useUnlinkFarcaster();
  const { unlink: unlinkTelegram } = useUnlinkTelegram();
  const { unlink: unlinkOAuth } = useUnlinkOAuth();

  const [section, setSection] = useState<Section>(() => readStoredSection());
  const [profile, setProfile] = useState<WalletProfile | null>(null);
  const [balances, setBalances] = useState<WalletBalance[]>([]);
  const [totalUsd, setTotalUsd] = useState(0);
  const [hasUnpricedBalances, setHasUnpricedBalances] = useState(false);
  const [priceRetryAfterMs, setPriceRetryAfterMs] = useState<number | null>(null);
  const [balancesLoading, setBalancesLoading] = useState(false);
  const [balancesLoaded, setBalancesLoaded] = useState(false);
  const [pricesPending, setPricesPending] = useState(false);
  const [pricesRetrying, setPricesRetrying] = useState(false);
  const [balancesError, setBalancesError] = useState('');
  const [activityLoading, setActivityLoading] = useState(false);
  const [accountExists, setAccountExists] = useState(false);
  const [nativeReserve, setNativeReserve] = useState(FALLBACK_NATIVE_RESERVE);
  const [inbox, setInbox] = useState<InboxDeposit[]>([]);
  const [inboxSynced, setInboxSynced] = useState(false);
  const [inboxCounts, setInboxCounts] = useState<WalletInboxCounts>({
    all: 0,
    unclaimed: 0,
    windowEnded: 0,
  });
  const [inboxPagination, setInboxPagination] = useState<WalletInboxPagination>({
    page: 1,
    pageSize: INBOX_PAGE_SIZE,
    total: 0,
    pageCount: 1,
  });
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxError, setInboxError] = useState<string | null>(null);
  const [inboxFilter, setInboxFilter] = useState<InboxFilter>('unclaimed');
  const [inboxPage, setInboxPage] = useState(1);
  const [expandedActivityId, setExpandedActivityId] = useState<string | null>(null);
  const [activity, setActivity] = useState<WalletActivity[]>([]);
  const [activitySynced, setActivitySynced] = useState(false);
  const [sendSuccess, setSendSuccess] = useState<SendSuccess | null>(null);
  const [actionSuccess, setActionSuccess] = useState<ActionSuccess | null>(null);
  const [receiptMessage, setReceiptMessage] = useState('');
  const [errorDialog, setErrorDialog] = useState<ErrorDialogState | null>(null);
  const [feePolicy, setFeePolicy] = useState<FeePolicy | null>(null);
  const [claimAllOpen, setClaimAllOpen] = useState(false);
  const [claimAllTargets, setClaimAllTargets] = useState<InboxDeposit[]>([]);
  const [claimAllPreparing, setClaimAllPreparing] = useState(false);
  const [accountReadyNotice, setAccountReadyNotice] = useState<string | null>(null);
  const [pendingAccountReadyNotice, setPendingAccountReadyNotice] = useState<string | null>(null);
  const [socialLinkPromptOpen, setSocialLinkPromptOpen] = useState(false);
  const [modalLayerOpen, setModalLayerOpen] = useState(false);
  const [provisioningStatus, setProvisioningStatus] = useState<{
    message: string;
    detail: string;
  } | null>(null);
  const [fundingNoticeAddress, setFundingNoticeAddress] = useState<string | null>(null);
  const [fundingCheckLoading, setFundingCheckLoading] = useState(false);
  const [fundingCheckMessage, setFundingCheckMessage] = useState('');
  const [portfolioDirection, setPortfolioDirection] = useState<
    'all' | 'sent' | 'received' | 'refundable'
  >('all');
  const [portfolioToken, setPortfolioToken] = useState('all');
  const [portfolioDatePreset, setPortfolioDatePreset] = useState<'all' | '7d' | '30d' | '90d' | 'custom'>('all');
  const [portfolioFromDate, setPortfolioFromDate] = useState('');
  const [portfolioToDate, setPortfolioToDate] = useState('');
  const [portfolioPage, setPortfolioPage] = useState(1);
  const [statementMenuOpen, setStatementMenuOpen] = useState(false);
  const [statementPassword, setStatementPassword] = useState('');
  const [pendingLaunchLink, setPendingLaunchLink] = useState<ParsedLaunchLink | null>(
    () => readInitialLaunchLink(),
  );
  const [prefillNotice, setPrefillNotice] = useState('');
  const [pendingPrefillAsset, setPendingPrefillAsset] = useState<string | null>(null);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [profileLoading, setProfileLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [creatingWallet, setCreatingWallet] = useState(false);
  const [walletError, setWalletError] = useState('');
  const [walletAddressOverride, setWalletAddressOverride] = useState<string | null>(null);
  const [unlinkingKey, setUnlinkingKey] = useState<string | null>(null);
  const [pendingUnlink, setPendingUnlink] = useState<PrivyIdentityEntry | null>(null);
  const [pendingRefund, setPendingRefund] = useState<WalletActivity | null>(null);
  const [fallbackIdentityToken, setFallbackIdentityToken] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [copied, setCopied] = useState('');
  const [idleLocked, setIdleLocked] = useState(false);
  const [sessionCheckComplete, setSessionCheckComplete] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [linkingType, setLinkingType] = useState<string | null>(null);
  const [loginStarting, setLoginStarting] = useState(false);
  const [applyingMax, setApplyingMax] = useState(false);
  const [statementExporting, setStatementExporting] = useState<'csv' | 'pdf' | null>(null);
  const [idleLockMinutes, setIdleLockMinutes] = useState(() => readIdleLockMinutes());
  const [sendIdentityType, setSendIdentityType] = useState<IdentityTypeName>('email');
  const [lastSendIdentityType, setLastSendIdentityType] = useState<IdentityTypeName>('email');
  const [sendIdentityValue, setSendIdentityValue] = useState('');
  const [sendIdentityTouched, setSendIdentityTouched] = useState(false);
  const [beneficiaries, setBeneficiaries] = useState<Beneficiary[]>([]);
  const [vaultRecentRecipients, setVaultRecentRecipients] = useState<
    RecentRecipient[]
  >([]);
  const [beneficiaryVaultReadyFor, setBeneficiaryVaultReadyFor] = useState<string | null>(null);
  const [selectedBeneficiaryId, setSelectedBeneficiaryId] = useState<string | null>(null);
  const [beneficiaryMenuOpen, setBeneficiaryMenuOpen] = useState(false);
  const [beneficiarySuggestionsOpen, setBeneficiarySuggestionsOpen] = useState(false);
  const [expandedBeneficiaryId, setExpandedBeneficiaryId] = useState<string | null>(null);
  const [saveBeneficiary, setSaveBeneficiary] = useState(false);
  const [showBeneficiarySave, setShowBeneficiarySave] = useState(false);
  const [beneficiaryName, setBeneficiaryName] = useState('');
  const [beneficiarySearch, setBeneficiarySearch] = useState('');
  const [beneficiaryHelpOpen, setBeneficiaryHelpOpen] = useState(false);
  const [sendAmount, setSendAmount] = useState('');
  const [sendAmountTouched, setSendAmountTouched] = useState(false);
  const [sendExpiryPreset, setSendExpiryPreset] =
    useState<ExpiryPreset>('7d');
  const [sendCustomExpiryDays, setSendCustomExpiryDays] = useState('');
  const [sendExpiryTouched, setSendExpiryTouched] = useState(false);
  const [sendAdvancedOpen, setSendAdvancedOpen] = useState(false);
  const [sendAssetKey, setSendAssetKey] = useState('XLM');
  const [assetMenuOpen, setAssetMenuOpen] = useState(false);
  const [identityMenuOpen, setIdentityMenuOpen] = useState(false);
  const [sendState, setSendState] = useState('');
  const [sendHoldActive, setSendHoldActive] = useState(false);
  const [sendHoldProgress, setSendHoldProgress] = useState(0);
  const [recipientPreview, setRecipientPreview] = useState<RecipientPreview | null>(null);
  const [recipientPreviewLoading, setRecipientPreviewLoading] = useState(false);
  const [confirmedRecipientKeys, setConfirmedRecipientKeys] = useState<string[]>([]);
  const [sentCredentials, setSentCredentials] = useState<Record<string, StoredCredential>>({});
  const [linkedIdentityHashes, setLinkedIdentityHashes] = useState<Map<string, StoredCredential>>(new Map());
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [refundingId, setRefundingId] = useState<string | null>(null);
  const [hideBalances, setHideBalances] = useState(() => {
    try {
      return localStorage.getItem('fliud-hide-balances') === '1';
    } catch {
      return false;
    }
  });
  function toggleHideBalances() {
    setHideBalances((current) => {
      const next = !current;
      try {
        localStorage.setItem('fliud-hide-balances', next ? '1' : '0');
      } catch {
        // Preference stays in memory when storage is unavailable.
      }
      return next;
    });
  }

  function handleSignOut() {
    if (signingOutRef.current || signingOut) return;
    signingOutRef.current = true;
    setIdleLocked(false);
    setSigningOut(true);
    clearPendingPaymentLink();
    clearWalletCache();
    clearLastActivityAt();
    setSection('home');
    clearStoredSection();
    resetWalletState();
    setPendingLaunchLink(null);
    appliedPaymentLink.current = false;
    appliedLaunchSection.current = false;
    autoAuthPaymentLinkAttempted.current = false;
    void logout().finally(() => {
      signingOutRef.current = false;
      setSigningOut(false);
    });
  }

  function chooseIdleLockMinutes(minutes: number) {
    if (!(IDLE_LOCK_OPTIONS as readonly number[]).includes(minutes)) return;
    setIdleLockMinutes(minutes);
    writeIdleLockMinutes(minutes);
  }

  function continueWithPrivyLogin() {
    if (loginLockRef.current || privyModalOpenRef.current) return;
    loginLockRef.current = true;
    setLoginStarting(true);
    setIdleLocked(false);
    try {
      Promise.resolve(login()).catch((error: unknown) => {
        loginLockRef.current = false;
        setLoginStarting(false);
        showError(
          'Could not open sign-in',
          error,
          'Could not open the sign-in dialog. Try again.',
        );
      });
    } catch (error) {
      loginLockRef.current = false;
      setLoginStarting(false);
      showError(
        'Could not open sign-in',
        error,
        'Could not open the sign-in dialog. Try again.',
      );
      return;
    }
    if (loginResetTimer.current !== null) window.clearTimeout(loginResetTimer.current);
    loginResetTimer.current = window.setTimeout(() => {
      loginResetTimer.current = null;
      if (privyModalOpenRef.current) return;
      loginLockRef.current = false;
      setLoginStarting(false);
    }, 1500);
  }

  const autoAttemptedUser = useRef<string | null>(null);
  const copyTimer = useRef<number | null>(null);
  const activityPollTimers = useRef<number[]>([]);
  const assetMenuRef = useRef<HTMLDivElement | null>(null);
  const identityMenuRef = useRef<HTMLDivElement | null>(null);
  const beneficiaryMenuRef = useRef<HTMLDivElement | null>(null);
  const beneficiarySuggestionsRef = useRef<HTMLDivElement | null>(null);
  const beneficiaryHelpRef = useRef<HTMLSpanElement | null>(null);
  const sendHoldFrame = useRef<number | null>(null);
  const sendHoldTimeout = useRef<number | null>(null);
  const sendHoldStartedAt = useRef<number | null>(null);
  const cacheHydratedFor = useRef<string | null>(null);
  const beneficiaryVaultHydratedFor = useRef<string | null>(null);
  const beneficiaryVaultRef = useRef<BeneficiaryVaultSession | null>(null);
  const beneficiaryVaultKeyPromiseRef = useRef<{
    identity: string;
    promise: Promise<BeneficiaryVaultSession>;
  } | null>(null);
  const beneficiaryVaultWriteSeq = useRef(0);
  const beneficiaryVaultEpoch = useRef(0);
  const beneficiaryVaultSnapshot = useRef<string | null>(null);
  const appliedPaymentLink = useRef(false);
  const appliedLaunchSection = useRef(false);
  const autoAuthPaymentLinkAttempted = useRef(false);
  const trustlinesAttemptedFor = useRef<string | null>(null);
  const trustlineSync = useRef<{ address: string; promise: Promise<boolean> } | null>(null);
  const fundingPromptShownFor = useRef<string | null>(null);
  const socialLinkPromptSeenRef = useRef(readSocialLinkPromptSeen());
  const socialLinkPromptTimerRef = useRef<number | null>(null);
  const provisionRunRef = useRef(0);
  const inboxCache = useRef(
    new Map<string, { response: WalletInbox; fetchedAt: number }>(),
  );
  const inboxRef = useRef<InboxDeposit[]>([]);
  const balancesRef = useRef<WalletBalance[]>([]);
  const inboxRequestSeq = useRef(0);
  const inboxFilterRef = useRef<InboxFilter>('unclaimed');
  const inboxPageRef = useRef(1);
  const signingOutRef = useRef(false);
  const wasAuthenticatedRef = useRef(false);
  const loginLockRef = useRef(false);
  const loginResetTimer = useRef<number | null>(null);
  const linkLockRef = useRef(false);
  const linkCheckTimer = useRef<number | null>(null);
  const linkCleanupRef = useRef<(() => void) | null>(null);
  const linkOpenedModalRef = useRef(false);
  const privyModalOpenRef = useRef(privyModalOpen);
  const authenticatedRef = useRef(authenticated);
  const creatingWalletRef = useRef(false);
  const unlinkingKeyRef = useRef(false);
  const claimingIdRef = useRef(false);
  const refundingIdRef = useRef(false);
  const claimAllPreparingRef = useRef(false);
  const fundingCheckLoadingRef = useRef(false);
  const sendingRef = useRef(false);
  const applyMaxRef = useRef(false);
  const exportStatementRef = useRef(false);
  const dialogReceiptFlight = useSingleFlight();
  inboxFilterRef.current = inboxFilter;
  inboxPageRef.current = inboxPage;
  inboxRef.current = inbox;
  privyModalOpenRef.current = privyModalOpen;
  authenticatedRef.current = authenticated;
  const identityToken = hookIdentityToken ?? fallbackIdentityToken;

  const fallbackAddress = linkedStellarAddress(user?.linkedAccounts);
  const address = profile?.stellarAddress ?? walletAddressOverride ?? fallbackAddress;
  const privyIdentities = linkedIdentitiesFromPrivy(user?.linkedAccounts);
  const privyEntries = privyIdentityEntries(user?.linkedAccounts);
  const identitySeen = new Set<string>();
  const linkedIdentities: LinkedIdentityView[] = [
    ...(profile?.linkedIdentities ?? []),
    ...privyIdentities,
  ].filter((identity) => {
    if (identity.type === 'wallet') return false;
    const normalized = identity.type === 'phone' ? identity.value : asciiLower(identity.value);
    const key = `${identity.type}:${normalized}`;
    if (identitySeen.has(key)) return false;
    identitySeen.add(key);
    return true;
  });
  const linkedIdentitySignature = linkedIdentities
    .map((identity) => `${identity.type}:${identity.value}`)
    .join('\u0001');
  const trimmedSendIdentityValue = sendIdentityValue.trim();
  const sendRecipientIsSelf = isSelfRecipient(
    sendIdentityType,
    trimmedSendIdentityValue,
    address,
    linkedIdentities,
  );
  const hasPrivyAccountList = Array.isArray(user?.linkedAccounts);
  const profileIdentities: PrivyIdentityEntry[] = hasPrivyAccountList
    ? privyEntries
    : (profile?.linkedIdentities ?? [])
        .filter((identity) => identity.type !== 'wallet')
        .map((identity) => ({ ...identity, account: {} }));
  const profileIdentity = profileIdentityFromAccounts(user?.linkedAccounts);
  const currentAccountTypes = linkedAccountTypes(user?.linkedAccounts);
  if (!hasPrivyAccountList) {
    for (const identity of linkedIdentities) currentAccountTypes.add(identity.type);
  }
  const sendableBalances = balances.filter((balance) => {
    const amount = Number(balance.amount);
    return Number.isFinite(amount) && amount > 0;
  });
  const selectedSendBalance =
    sendableBalances.find((balance) => balance.asset === sendAssetKey) ??
    sendableBalances.find((balance) => balance.isNative) ??
    sendableBalances[0] ??
    null;
  const selectedSendSymbol = qrAssetLabel(selectedSendBalance?.code ?? 'XLM');

  function applyPricingMeta(pricing: WalletBalances['pricing']) {
    if (!pricing) {
      setPriceRetryAfterMs(null);
      return;
    }
    const pending = pricingMetaPending(pricing);
    setPricesPending(pending);
    if (!pending) setPricesRetrying(false);
    setPriceRetryAfterMs(pending ? (pricing.retryAfterMs ?? 5_000) : null);
  }

  function applyBalances(next: WalletBalances) {
    balancesRef.current = next.balances;
    setBalances(next.balances);
    setTotalUsd(next.totalUsd);
    setHasUnpricedBalances(next.hasUnpricedBalances);
    setAccountExists(next.accountExists);
    setNativeReserve(next.nativeReserve ?? FALLBACK_NATIVE_RESERVE);
    applyPricingMeta(next.pricing);
  }

  function applyBalanceSnapshot(next: WalletBalances) {
    applyBalances(
      pricingIsPending(next)
        ? mergeBalancesWithPreviousPrices(next, balancesRef.current)
        : next,
    );
  }

  function applyWalletPrices(next: WalletPriceQuotes) {
    const pending = pricingMetaPending(next.pricing);
    let totalUsd = 0;
    let hasUnpriced = false;
    const updated = balancesRef.current.map((balance) => {
      const quote = next.quotes[balance.asset];
      if (!quote || (quote.priceUsd === null && pending)) {
        if (balance.valueUsd === null) hasUnpriced = true;
        else totalUsd += balance.valueUsd;
        return balance;
      }
      const numericAmount = Number(balance.amount);
      const valueUsd =
        quote.priceUsd !== null && Number.isFinite(numericAmount)
          ? Math.round(numericAmount * quote.priceUsd * 1e8) / 1e8
          : null;
      if (valueUsd === null) hasUnpriced = true;
      else totalUsd += valueUsd;
      return {
        ...balance,
        priceUsd: quote.priceUsd,
        change24h: quote.change24h,
        valueUsd,
      };
    });
    balancesRef.current = updated;
    setBalances(updated);
    setTotalUsd(Math.round(totalUsd * 1e8) / 1e8);
    setHasUnpricedBalances(hasUnpriced);
    applyPricingMeta(next.pricing);
  }

  function applyInbox(next: WalletInbox) {
    const previous = new Map(
      inboxRef.current.map((deposit) => [deposit.deposit_id, deposit]),
    );
    let optimisticUnclaimed = 0;
    let optimisticWindowEnded = 0;
    const merged = next.deposits.map((deposit) => {
      const prior = previous.get(deposit.deposit_id);
      if (!prior) return deposit;
      const priorSettled =
        prior.status === 'claimed' || prior.status === 'refunded';
      if (!priorSettled) return deposit;
      if (deposit.status === 'funded' && !deposit.consumed) {
        optimisticUnclaimed += 1;
        if (depositWindowEnded(prior)) optimisticWindowEnded += 1;
        return {
          ...deposit,
          consumed: true,
          status: prior.status,
          claimable: false,
        };
      }
      if (deposit.consumed && deposit.status === 'funded') {
        return { ...deposit, status: prior.status };
      }
      return deposit;
    });
    inboxRef.current = merged;
    setInbox(merged);
    setInboxSynced(next.synced);
    setInboxCounts({
      ...next.counts,
      unclaimed: Math.max(0, next.counts.unclaimed - optimisticUnclaimed),
      windowEnded: Math.max(
        0,
        next.counts.windowEnded - optimisticWindowEnded,
      ),
    });
    setInboxPagination(next.pagination);
  }

  function applyActivity(next: WalletActivity[], synced: boolean) {
    setActivity((current) => {
      const persistedIds = new Set(next.map((item) => item.deposit_id));
      const persistedRefs = new Set(
        next
          .filter(
            (item) =>
              item.direction === 'sent' &&
              item.kind !== 'claim' &&
              item.reference !== '',
          )
          .map((item) => item.reference),
      );
      const currentById = new Map(current.map((item) => [item.deposit_id, item]));
      const mergedNext = next.map((item) => {
        const prior = currentById.get(item.deposit_id);
        if (
          prior &&
          prior.direction === 'received' &&
          prior.status === 'claimed' &&
          item.status === 'funded' &&
          item.kind !== 'claim'
        ) {
          return {
            ...item,
            consumed: true,
            status: 'claimed',
            claimable: false,
          };
        }
        if (
          prior &&
          prior.direction === 'sent' &&
          prior.status === 'refunded' &&
          item.direction === 'sent' &&
          item.kind !== 'claim'
        ) {
          return {
            ...item,
            consumed: true,
            status: 'refunded',
            claimable: false,
            refundable: false,
            tx_hash:
              item.status === 'refunded' && item.tx_hash
                ? item.tx_hash
                : prior.tx_hash ?? item.tx_hash,
          };
        }
        return item;
      });
      const pending = current.filter((item) => {
        if (
          (item.kind === 'claim' || item.kind === 'refund') &&
          item.deposit_id.startsWith(`${item.kind}-`)
        ) {
          return !persistedIds.has(item.deposit_id);
        }
        if (item.deposit_id.startsWith('pending-')) {
          return !persistedRefs.has(item.reference);
        }
        return false;
      });
      return [...pending, ...mergedNext].sort(
        (a, b) => Number(b.funded_at) - Number(a.funded_at),
      );
    });
    setActivitySynced(synced);
  }

  function applyOptimisticClaim(deposits: InboxDeposit[], txHash: string) {
    if (!deposits.length) return;
    const claimedIds = new Set(deposits.map((deposit) => deposit.deposit_id));
    const claimedAt = String(Math.floor(Date.now() / 1000));
    const expiredCount = deposits.filter(depositWindowEnded).length;
    inboxCache.current.clear();
    setInboxCounts((current) => ({
      ...current,
      unclaimed: Math.max(0, current.unclaimed - deposits.length),
      windowEnded: Math.max(0, current.windowEnded - expiredCount),
    }));
    const claimedInbox = inboxRef.current.map((deposit) =>
      claimedIds.has(deposit.deposit_id)
        ? { ...deposit, consumed: true, status: 'claimed', claimable: false }
        : deposit,
    );
    inboxRef.current = claimedInbox;
    setInbox(claimedInbox);
    setActivity((current) => {
      const updated = current.map((item) =>
        claimedIds.has(item.deposit_id)
          ? { ...item, consumed: true, status: 'claimed', claimable: false }
          : item,
      );
      const claimRows: WalletActivity[] = deposits.map((deposit) => ({
        ...deposit,
        deposit_id: `claim-${deposit.deposit_id}`,
        consumed: true,
        status: 'claimed',
        claimable: false,
        funded_at: claimedAt,
        direction: 'received',
        reference: txHash,
        kind: 'claim',
        counterparty_address: null,
        tx_hash: txHash,
      }));
      const claimIds = new Set(claimRows.map((item) => item.deposit_id));
      return [...claimRows, ...updated.filter((item) => !claimIds.has(item.deposit_id))].sort(
        (a, b) => Number(b.funded_at) - Number(a.funded_at),
      );
    });
  }

  function applyOptimisticRefund(item: WalletActivity, txHash: string) {
    const depositId = item.deposit_id;
    inboxCache.current.clear();
    const refundedInbox = inboxRef.current.map((deposit) =>
      deposit.deposit_id === depositId
        ? { ...deposit, consumed: true, status: 'refunded', claimable: false }
        : deposit,
    );
    inboxRef.current = refundedInbox;
    setInbox(refundedInbox);
    setActivity((current) => {
      const refundedAt = String(Math.floor(Date.now() / 1000));
      const refundRow: WalletActivity = {
        ...item,
        deposit_id: `refund-${depositId}`,
        funded_at: refundedAt,
        consumed: true,
        status: 'refunded',
        claimable: false,
        direction: 'received',
        kind: 'refund',
        counterparty_address: null,
        tx_hash: txHash,
        origin_tx_hash: item.tx_hash ?? null,
        refundable: false,
        refund_deadline: null,
      };
      const updated = current.map((entry) =>
        entry.deposit_id === depositId
          ? {
              ...entry,
              consumed: true,
              status: 'refunded',
              claimable: false,
              refundable: false,
            }
          : entry,
      );
      return [
        refundRow,
        ...updated.filter((entry) => entry.deposit_id !== refundRow.deposit_id),
      ].sort((a, b) => Number(b.funded_at) - Number(a.funded_at));
    });
  }

  function showError(
    title: string,
    error: unknown,
    fallback = 'Something went wrong. Please try again.',
  ) {
    setSendSuccess(null);
    setActionSuccess(null);
    setReceiptMessage('');
    setErrorDialog({ title, message: formatUserError(error, fallback) });
  }

  function clearSendSuccess() {
    setSendSuccess(null);
    setReceiptMessage('');
  }

  function clearActionSuccess() {
    setActionSuccess(null);
    setReceiptMessage('');
  }

  function runDialogReceiptAction(
    key: string,
    task: () => Promise<string | void>,
    failureNotice: string,
  ) {
    void dialogReceiptFlight.run(key, async () => {
      try {
        const notice = await task();
        if (typeof notice === 'string') setReceiptMessage(notice);
      } catch {
        setReceiptMessage(failureNotice);
      }
    });
  }

  function clearSendHoldTimers() {
    if (sendHoldFrame.current !== null) {
      cancelAnimationFrame(sendHoldFrame.current);
      sendHoldFrame.current = null;
    }
    if (sendHoldTimeout.current !== null) {
      window.clearTimeout(sendHoldTimeout.current);
      sendHoldTimeout.current = null;
    }
  }

  function cancelSendHold() {
    if (
      sendHoldStartedAt.current === null &&
      sendHoldFrame.current === null &&
      sendHoldTimeout.current === null
    ) {
      return;
    }
    clearSendHoldTimers();
    sendHoldStartedAt.current = null;
    setSendHoldActive(false);
    setSendHoldProgress(0);
  }

  function clearSocialLinkPromptTimer() {
    if (socialLinkPromptTimerRef.current !== null) {
      window.clearTimeout(socialLinkPromptTimerRef.current);
      socialLinkPromptTimerRef.current = null;
    }
  }

  function resetWalletState() {
    cancelSendHold();
    provisionRunRef.current += 1;
    creatingWalletRef.current = false;
    linkCleanupRef.current?.();
    if (linkCheckTimer.current !== null) {
      window.clearTimeout(linkCheckTimer.current);
      linkCheckTimer.current = null;
    }
    linkLockRef.current = false;
    setLinkingType(null);
    if (loginResetTimer.current !== null) {
      window.clearTimeout(loginResetTimer.current);
      loginResetTimer.current = null;
    }
    loginLockRef.current = false;
    setLoginStarting(false);
    applyMaxRef.current = false;
    setApplyingMax(false);
    exportStatementRef.current = false;
    setStatementExporting(null);
    for (const timer of activityPollTimers.current) window.clearTimeout(timer);
    activityPollTimers.current = [];
    setProfile(null);
    balancesRef.current = [];
    setBalances([]);
    setTotalUsd(0);
    setHasUnpricedBalances(false);
    setPriceRetryAfterMs(null);
    setBalancesLoading(false);
    setBalancesLoaded(false);
    setPricesPending(false);
    setPricesRetrying(false);
    setBalancesError('');
    setActivityLoading(false);
    setAccountExists(false);
    setNativeReserve(FALLBACK_NATIVE_RESERVE);
    setInbox([]);
    inboxRef.current = [];
    setInboxSynced(false);
    setInboxCounts({ all: 0, unclaimed: 0, windowEnded: 0 });
    setInboxPagination({
      page: 1,
      pageSize: INBOX_PAGE_SIZE,
      total: 0,
      pageCount: 1,
    });
    setInboxLoading(false);
    setInboxError(null);
    setInboxFilter('unclaimed');
    setInboxPage(1);
    setExpandedActivityId(null);
    setActivity([]);
    setActivitySynced(false);
    setSendSuccess(null);
    setActionSuccess(null);
    setReceiptMessage('');
    setErrorDialog(null);
    setFeePolicy(null);
    setClaimAllOpen(false);
    setClaimAllTargets([]);
    setClaimAllPreparing(false);
    setAccountReadyNotice(null);
    setPendingAccountReadyNotice(null);
    setModalLayerOpen(false);
    clearSocialLinkPromptTimer();
    setSocialLinkPromptOpen(false);
    setProvisioningStatus(null);
    setFundingNoticeAddress(null);
    setFundingCheckLoading(false);
    setFundingCheckMessage('');
    setClaimingId(null);
    setRefundingId(null);
    setPortfolioDirection('all');
    setPortfolioToken('all');
    setPortfolioDatePreset('all');
    setPortfolioFromDate('');
    setPortfolioToDate('');
    setPortfolioPage(1);
    setStatementMenuOpen(false);
    setStatementPassword('');
    setPrefillNotice('');
    setPendingPrefillAsset(null);
    setProfileLoaded(false);
    setProfileLoading(false);
    setWalletError('');
    setWalletAddressOverride(null);
    setCreatingWallet(false);
    setFallbackIdentityToken(null);
    setMessage('');
    setSendState('');
    setIdentityMenuOpen(false);
    setSendIdentityType('email');
    setLastSendIdentityType('email');
    setSendIdentityValue('');
    setSendIdentityTouched(false);
    setBeneficiaries([]);
    setVaultRecentRecipients([]);
    beneficiaryVaultEpoch.current += 1;
    beneficiaryVaultRef.current = null;
    beneficiaryVaultKeyPromiseRef.current = null;
    beneficiaryVaultWriteSeq.current += 1;
    beneficiaryVaultSnapshot.current = null;
    beneficiaryVaultHydratedFor.current = null;
    setBeneficiaryVaultReadyFor(null);
    setSelectedBeneficiaryId(null);
    setBeneficiaryMenuOpen(false);
    setBeneficiarySuggestionsOpen(false);
    setExpandedBeneficiaryId(null);
    setSaveBeneficiary(false);
    setShowBeneficiarySave(false);
    setBeneficiaryName('');
    setBeneficiarySearch('');
    setBeneficiaryHelpOpen(false);
    setSendAmountTouched(false);
    setSendExpiryTouched(false);
    setSendAdvancedOpen(false);
    setRecipientPreview(null);
    setRecipientPreviewLoading(false);
    setConfirmedRecipientKeys([]);
    setSentCredentials({});
    setLinkedIdentityHashes(new Map());
    setSection('home');
    clearStoredSection();
    autoAttemptedUser.current = null;
    cacheHydratedFor.current = null;
    trustlinesAttemptedFor.current = null;
    trustlineSync.current = null;
    fundingPromptShownFor.current = null;
    inboxCache.current.clear();
    inboxRequestSeq.current += 1;
  }

  async function ensureBeneficiaryVaultSession(
    walletAddress: string,
    network: string,
    epoch: number,
  ): Promise<BeneficiaryVaultSession> {
    const identity = beneficiaryVaultIdentity(walletAddress, network);
    const current = beneficiaryVaultRef.current;
    if (current?.identity === identity) return current;
    const pending = beneficiaryVaultKeyPromiseRef.current;
    if (pending?.identity === identity) return pending.promise;
    let promise: Promise<BeneficiaryVaultSession>;
    promise = (async () => {
      const slot = await beneficiaryVaultSlot(walletAddress, network);
      const signature = await signBeneficiaryVaultKey(
        signRawHash,
        walletAddress,
        network,
      );
      const confirmation = await signBeneficiaryVaultKey(
        signRawHash,
        walletAddress,
        network,
      );
      if (
        signature.length !== confirmation.length ||
        !signature.every((byte, index) => byte === confirmation[index])
      ) {
        throw new Error('Beneficiary vault key signature is not deterministic.');
      }
      const salt = crypto.getRandomValues(
        new Uint8Array(BENEFICIARY_VAULT_SALT_BYTES),
      );
      const key = await deriveBeneficiaryVaultKey(signature, salt);
      if (epoch !== beneficiaryVaultEpoch.current) {
        throw new Error('Beneficiary vault session expired.');
      }
      const session: BeneficiaryVaultSession = { identity, slot, salt, key };
      beneficiaryVaultRef.current = session;
      return session;
    })().finally(() => {
      if (beneficiaryVaultKeyPromiseRef.current?.promise === promise) {
        beneficiaryVaultKeyPromiseRef.current = null;
      }
    });
    beneficiaryVaultKeyPromiseRef.current = { identity, promise };
    return promise;
  }

  useEffect(() => {
    writeStoredSection(section);
  }, [section]);

  useEffect(() => {
    if (!privyModalOpen) return;
    linkOpenedModalRef.current = true;
    linkCleanupRef.current?.();
    if (linkCheckTimer.current !== null) {
      window.clearTimeout(linkCheckTimer.current);
      linkCheckTimer.current = null;
    }
    linkLockRef.current = false;
    setLinkingType(null);
    if (loginResetTimer.current !== null) {
      window.clearTimeout(loginResetTimer.current);
      loginResetTimer.current = null;
    }
    loginLockRef.current = false;
    setLoginStarting(false);
  }, [privyModalOpen]);

  useEffect(
    () => () => {
      linkCleanupRef.current?.();
      if (linkCheckTimer.current !== null) window.clearTimeout(linkCheckTimer.current);
      if (loginResetTimer.current !== null) window.clearTimeout(loginResetTimer.current);
      if (socialLinkPromptTimerRef.current !== null) {
        window.clearTimeout(socialLinkPromptTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (!ready) return;
    if (!authenticated) {
      clearLastActivityAt();
      wasAuthenticatedRef.current = false;
      setSessionCheckComplete(false);
      return;
    }
    if (wasAuthenticatedRef.current) return;
    wasAuthenticatedRef.current = true;
    const now = Date.now();
    const storedLastActivity = readLastActivityAt();
    const idleLockMs = idleLockMinutes * 60 * 1000;
    if (storedLastActivity !== null && now - storedLastActivity >= idleLockMs) {
      clearLastActivityAt();
      clearWalletCache();
      resetWalletState();
      setIdleLocked(true);
      void logout();
    } else {
      writeLastActivityAt(now);
    }
    setSessionCheckComplete(true);
  }, [ready, authenticated, idleLockMinutes, logout]);

  useEffect(() => {
    if (!ready || !authenticated || !sessionCheckComplete || idleLocked) return;
    if (
      sending ||
      claimingId !== null ||
      refundingId !== null ||
      creatingWallet ||
      claimAllPreparing ||
      unlinkingKey !== null ||
      linkingType !== null ||
      signingOut
    ) {
      return;
    }
    const idleLockMs = idleLockMinutes * 60 * 1000;
    let lastActivity = Date.now();
    writeLastActivityAt(lastActivity);
    let timeoutId: number | null = null;
    let cancelled = false;

    function lockIfIdle() {
      if (cancelled) return;
      if (Date.now() - lastActivity < idleLockMs) {
        scheduleLock();
        return;
      }
      clearLastActivityAt();
      clearWalletCache();
      resetWalletState();
      setIdleLocked(true);
      void logout();
    }

    function scheduleLock() {
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      const remaining = Math.max(0, idleLockMs - (Date.now() - lastActivity));
      timeoutId = window.setTimeout(lockIfIdle, remaining);
    }

    function markActive() {
      if (cancelled) return;
      const now = Date.now();
      if (now - lastActivity < 1000) return;
      lastActivity = now;
      writeLastActivityAt(now);
      scheduleLock();
    }

    function persistActivity() {
      writeLastActivityAt(lastActivity);
    }

    function onVisibilityChange() {
      if (document.visibilityState === 'visible') {
        lockIfIdle();
      } else {
        persistActivity();
      }
    }

    const activityEvents = [
      'pointerdown',
      'pointermove',
      'keydown',
      'wheel',
      'scroll',
      'touchstart',
      'focusin',
    ];
    for (const eventName of activityEvents) {
      window.addEventListener(eventName, markActive, { passive: true, capture: true });
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', persistActivity);
    scheduleLock();

    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
      for (const eventName of activityEvents) {
        window.removeEventListener(eventName, markActive, { capture: true });
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', persistActivity);
    };
  }, [
    ready,
    authenticated,
    sessionCheckComplete,
    idleLocked,
    logout,
    sending,
    claimingId,
    refundingId,
    creatingWallet,
    claimAllPreparing,
    unlinkingKey,
    linkingType,
    signingOut,
    idleLockMinutes,
  ]);

  useEffect(() => {
    if (!ready || !authenticated || !address || !accountExists || !identityToken) {
      return;
    }
    if (trustlinesAttemptedFor.current === address) return;
    let active = true;
    void prepareAutoTrustlines(address)
      .then(async (added) => {
        if (!active) return;
        trustlinesAttemptedFor.current = address;
        if (!added) return;
        try {
          await refreshWallet(identityToken);
        } catch {
          // Balances catch up on the next refresh.
        }
      })
      .catch(() => {
        if (active) trustlinesAttemptedFor.current = address;
      });
    return () => {
      active = false;
    };
  }, [ready, authenticated, address, accountExists, identityToken]);

  useEffect(() => {
    if (!sendSuccess) return;
    setReceiptMessage('');
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clearSendSuccess();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // clearSendSuccess only clears the current dialog state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendSuccess]);

  useEffect(() => {
    if (!actionSuccess) return;
    setReceiptMessage('');
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') clearActionSuccess();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // clearActionSuccess only clears the current dialog state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actionSuccess]);

  useEffect(() => {
    if (!errorDialog) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setErrorDialog(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [errorDialog]);

  useEffect(() => {
    if (!accountReadyNotice) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAccountReadyNotice(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [accountReadyNotice]);

  const socialPromptEligible =
    ready &&
    authenticated &&
    sessionCheckComplete &&
    Boolean(address) &&
    !signingOut &&
    !idleLocked &&
    !socialLinkPromptOpen &&
    !socialLinkPromptSeenRef.current;
  const socialPromptBlocked =
    privyModalOpen ||
    modalLayerOpen ||
    Boolean(
      accountReadyNotice ||
        pendingAccountReadyNotice ||
        sendSuccess ||
        actionSuccess ||
        errorDialog ||
        pendingUnlink ||
        pendingRefund ||
        fundingNoticeAddress ||
        claimAllOpen ||
        claimAllPreparing ||
        sending ||
        claimingId !== null ||
        refundingId !== null ||
        unlinkingKey ||
        linkingType ||
        loginStarting,
    );

  useEffect(() => {
    if (!pendingAccountReadyNotice && !socialPromptEligible) {
      setModalLayerOpen(false);
      return;
    }
    const syncModalLayer = () => {
      setModalLayerOpen(
        Boolean(
          document.querySelector(
            '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
          ),
        ),
      );
    };
    syncModalLayer();
    const observer = new MutationObserver(syncModalLayer);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [pendingAccountReadyNotice, socialPromptEligible]);

  useEffect(() => {
    if (!pendingAccountReadyNotice || accountReadyNotice) return;
    if (modalLayerOpen || privyModalOpen) return;
    if (
      document.querySelector(
        '[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"]',
      )
    ) {
      return;
    }
    setAccountReadyNotice(pendingAccountReadyNotice);
    setPendingAccountReadyNotice(null);
  }, [
    pendingAccountReadyNotice,
    accountReadyNotice,
    modalLayerOpen,
    privyModalOpen,
  ]);

  useEffect(() => {
    if (!socialPromptEligible || socialPromptBlocked) return;
    const timer = window.setTimeout(() => {
      socialLinkPromptTimerRef.current = null;
      if (socialLinkPromptSeenRef.current) return;
      if (!authenticatedRef.current || signingOutRef.current) return;
      socialLinkPromptSeenRef.current = true;
      writeSocialLinkPromptSeen();
      setSocialLinkPromptOpen(true);
    }, SOCIAL_LINK_PROMPT_DELAY_MS);
    socialLinkPromptTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (socialLinkPromptTimerRef.current === timer) {
        socialLinkPromptTimerRef.current = null;
      }
    };
  }, [socialPromptEligible, socialPromptBlocked]);

  useEffect(() => {
    if (!socialLinkPromptOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSocialLinkPromptOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [socialLinkPromptOpen]);

  useEffect(() => {
    if (config.stellarNetwork !== 'public') return;
    if (!ready || !authenticated || !balancesLoaded) return;
    if (!address || accountExists || walletError || creatingWallet) return;
    if (fundingPromptShownFor.current === address) return;
    fundingPromptShownFor.current = address;
    setFundingCheckMessage('');
    setFundingNoticeAddress(address);
  }, [
    ready,
    authenticated,
    balancesLoaded,
    address,
    accountExists,
    walletError,
    creatingWallet,
  ]);

  useEffect(() => {
    if (!accountExists) return;
    setFundingNoticeAddress(null);
    setFundingCheckLoading(false);
    setFundingCheckMessage('');
  }, [accountExists]);

  useEffect(() => {
    if (config.stellarNetwork !== 'public') return;
    if (!ready || !authenticated || !balancesLoaded) return;
    if (!identityToken || !address || accountExists || walletError || creatingWallet) return;
    let active = true;
    let polling = false;
    const pollFunding = async () => {
      if (!active || polling || document.visibilityState === 'hidden') return;
      polling = true;
      try {
        const next = await getWalletBalances(identityToken);
        if (active) applyBalanceSnapshot(next);
      } catch {
        // Transient failures retry on the next check.
      } finally {
        polling = false;
      }
    };
    if (fundingNoticeAddress) void pollFunding();
    const interval = fundingNoticeAddress
      ? window.setInterval(() => void pollFunding(), 5000)
      : null;
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'visible') void pollFunding();
    };
    document.addEventListener('visibilitychange', onFocusOrVisible);
    window.addEventListener('focus', onFocusOrVisible);
    return () => {
      active = false;
      if (interval !== null) window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.removeEventListener('focus', onFocusOrVisible);
    };
  }, [
    ready,
    authenticated,
    balancesLoaded,
    identityToken,
    address,
    accountExists,
    walletError,
    creatingWallet,
    fundingNoticeAddress,
  ]);

  const pricesPollingActive = priceRetryAfterMs !== null;

  useEffect(() => {
    if (!ready || !authenticated || !identityToken || !address) return;
    if (!pricesPollingActive) return;
    const token = identityToken;
    const baseDelay = Math.min(Math.max(priceRetryAfterMs ?? 1_500, 1_500), 60_000);
    let active = true;
    let polling = false;
    let timer: number | null = null;
    let failures = 0;
    function schedule(delay: number) {
      if (!active) return;
      if (timer !== null) window.clearTimeout(timer);
      const wait = Math.min(Math.max(delay, 1_500), 60_000);
      timer = window.setTimeout(() => {
        void pollQuotes();
      }, wait);
    }
    function scheduleFailure() {
      failures += 1;
      const delay = Math.min(
        baseDelay * 2 ** Math.min(failures - 1, 5),
        60_000,
      );
      schedule(delay);
    }
    async function pollQuotes() {
      timer = null;
      if (!active || polling || document.visibilityState === 'hidden') return;
      polling = true;
      setPricesRetrying(true);
      try {
        const assets = balancesRef.current.map((balance) => balance.asset);
        const next = await getWalletPrices(token, assets);
        if (!active) return;
        failures = 0;
        if (assets.some((asset) => !(asset in next.quotes))) {
          const full = await getWalletBalances(token);
          if (!active) return;
          applyBalanceSnapshot(full);
          if (pricingIsPending(full)) {
            setPricesPending(true);
            schedule(Math.max(full.pricing?.retryAfterMs ?? baseDelay, 3_000));
          }
          return;
        }
        applyWalletPrices(next);
        if (pricingMetaPending(next.pricing)) {
          setPricesPending(true);
          schedule(Math.max(next.pricing.retryAfterMs ?? baseDelay, 3_000));
        }
      } catch {
        if (!active) return;
        setPricesPending(true);
        scheduleFailure();
      } finally {
        polling = false;
      }
    }
    schedule(baseDelay);
    const onFocusOrVisible = () => {
      if (document.visibilityState !== 'visible' || polling) return;
      failures = 0;
      schedule(1_500);
    };
    document.addEventListener('visibilitychange', onFocusOrVisible);
    window.addEventListener('focus', onFocusOrVisible);
    return () => {
      active = false;
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      window.removeEventListener('focus', onFocusOrVisible);
    };
  }, [ready, authenticated, identityToken, address, pricesPollingActive]);

  useEffect(() => {
    if (!ready || !authenticated || !identityToken || !address) return;
    if (!balancesLoaded || !accountExists || pricesPollingActive) return;
    let active = true;
    let lastRefreshAt = Date.now();
    const refreshIfStale = () => {
      if (!active || document.visibilityState === 'hidden') return;
      if (Date.now() - lastRefreshAt < 10_000) return;
      lastRefreshAt = Date.now();
      void refreshWallet(identityToken).catch(() => undefined);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') refreshIfStale();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', refreshIfStale);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', refreshIfStale);
    };
  }, [
    ready,
    authenticated,
    identityToken,
    address,
    balancesLoaded,
    accountExists,
    pricesPollingActive,
  ]);

  useEffect(() => {
    if (!fundingNoticeAddress) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFundingNoticeAddress(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [fundingNoticeAddress]);

  useEffect(() => {
    const value = sendIdentityValue.trim();
    if (
      !identityToken ||
      !value ||
      sendRecipientIsSelf ||
      sendIdentityType === 'wallet' ||
      validateIdentityValue(sendIdentityType, value)
    ) {
      setRecipientPreview(null);
      setRecipientPreviewLoading(false);
      return;
    }
    let active = true;
    setRecipientPreview(null);
    setRecipientPreviewLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const preview = await getRecipientPreview(
          identityToken,
          sendIdentityType,
          sendIdentityType === 'discord_oauth'
            ? value
            : normalizeIdentityValue(sendIdentityType, value),
        );
        if (active) setRecipientPreview(preview);
      } catch {
        if (active) {
          setRecipientPreview({
            verifiable: false,
            found: false,
            provider: sendIdentityType,
            displayName: null,
            username: null,
            avatarUrl: null,
            bio: null,
            profileUrl: null,
            note: 'Recipient details could not be loaded right now. Double-check the identity before sending.',
            status: 'error',
            resolution: null,
            resolvedIdentity: null,
            resolutionMatches: null,
          });
        }
      } finally {
        if (active) setRecipientPreviewLoading(false);
      }
    }, 450);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [
    identityToken,
    sendIdentityType,
    sendIdentityValue,
    address,
    sendRecipientIsSelf,
  ]);

  function findSendBalanceByAssetCode(code: string | null) {
    if (!code) return null;
    const normalized = (value: string) => {
      const upper = value.trim().toUpperCase();
      if (upper === 'USDT0') return 'USDT';
      if (upper === 'NATIVE') return 'XLM';
      return upper;
    };
    const target = normalized(code);
    return (
      sendableBalances.find((balance) => normalized(balance.code) === target) ??
      sendableBalances.find((balance) => balance.isNative && target === 'XLM') ??
      null
    );
  }

  function applyPaymentLinkPrefill(parsed: ParsedPaymentLink) {
    const notices = [...parsed.issues];
    if (parsed.network && parsed.network !== config.stellarNetwork) {
      notices.push(
        `This payment link was created for ${networkDisplayName(parsed.network)}, but this wallet is on ${networkDisplayName(config.stellarNetwork)}. Check the network before sending.`,
      );
    }
    if (parsed.identityType) {
      setSendIdentityType(parsed.identityType);
      setSendIdentityValue(parsed.identityValue);
      setSendIdentityTouched(true);
      setSelectedBeneficiaryId(null);
      setIdentityMenuOpen(false);
      setBeneficiaryMenuOpen(false);
      setBeneficiarySuggestionsOpen(false);
    } else {
      setSendIdentityValue('');
      setSendIdentityTouched(true);
    }
    setSendAmount(parsed.amount ?? '');
    setSendAmountTouched(parsed.amount !== null);
    setPendingPrefillAsset(null);
    if (parsed.asset) {
      const match = findSendBalanceByAssetCode(parsed.asset);
      if (match) {
        setSendAssetKey(match.asset);
      } else if (balancesLoaded) {
        notices.push(
          `Token ${parsed.asset} is not available in your wallet. Choose a token you hold before sending.`,
        );
      } else {
        setPendingPrefillAsset(parsed.asset);
      }
    }
    setRecipientPreview(null);
    setSendState('');
    setSendAdvancedOpen(false);
    setAssetMenuOpen(false);
    setMessage('');
    setStatementMenuOpen(false);
    setSection('send');
    setPrefillNotice(
      notices.length
        ? notices.join(' ')
        : 'Payment details loaded from the QR code. Review them before sending.',
    );
    window.scrollTo({ top: 0, behavior: 'auto' });
  }

  useLayoutEffect(() => {
    if (!pendingLaunchLink || !ready || !authenticated) return;
    if (pendingLaunchLink.payment) {
      if (appliedPaymentLink.current) return;
      appliedPaymentLink.current = true;
      const parsed = pendingLaunchLink.payment;
      setPendingLaunchLink(null);
      clearPendingPaymentLink();
      applyPaymentLinkPrefill(parsed);
      return;
    }
    if (!pendingLaunchLink.section || appliedLaunchSection.current) return;
    appliedLaunchSection.current = true;
    const target = pendingLaunchLink.section;
    setPendingLaunchLink(null);
    clearPendingPaymentLink();
    setSection(target);
    window.scrollTo({ top: 0, behavior: 'auto' });
    // applyPaymentLinkPrefill closes over current balance state for immediate matches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingLaunchLink, ready, authenticated]);

  useEffect(() => {
    if (!pendingPrefillAsset) return;
    if (sendableBalances.length) {
      const match = findSendBalanceByAssetCode(pendingPrefillAsset);
      if (match) {
        setSendAssetKey(match.asset);
        setPendingPrefillAsset(null);
        return;
      }
    }
    if (!balancesLoaded) return;
    const missingAsset = pendingPrefillAsset;
    setPendingPrefillAsset(null);
    setPrefillNotice((current) =>
      [
        current,
        `Token ${missingAsset} is not available in your wallet. Choose a token you hold before sending.`,
      ]
        .filter(Boolean)
        .join(' '),
    );
    // Balance shape drives reconciliation; helper reads the same current balances.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingPrefillAsset, sendableBalances, balancesLoaded]);

  useEffect(() => {
    if (!claimAllOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && claimingId === null) {
        setClaimAllOpen(false);
        setClaimAllTargets([]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [claimAllOpen, claimingId]);

  useEffect(() => {
    if (!pendingRefund) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPendingRefund(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingRefund]);

  useEffect(() => {
    if (!ready || !authenticated || hookIdentityToken) return;
    let active = true;
    let attempts = 0;
    let retryTimer: number | null = null;
    const requestToken = async () => {
      attempts += 1;
      try {
        const token = await getIdentityToken();
        if (!active) return;
        if (token) {
          setFallbackIdentityToken(token);
          return;
        }
      } catch {
        // Fall through to retry and then surface the missing token below.
      }
      if (!active) return;
      if (attempts < 5) {
        retryTimer = window.setTimeout(() => void requestToken(), 1000);
        return;
      }
      setErrorDialog({
        title: 'Sign-in needs attention',
        message:
          'Privy is not returning an identity token. Enable "Return user data in an identity token" in the Privy dashboard, then sign out and sign back in.',
      });
    };
    void requestToken();
    return () => {
      active = false;
      if (retryTimer) window.clearTimeout(retryTimer);
    };
  }, [ready, authenticated, hookIdentityToken]);

  useEffect(() => {
    if (!ready) return;
    if (!authenticated) {
      clearWalletCache();
      resetWalletState();
      return;
    }
    if (!identityToken) return;
    let active = true;
    const isActive = () => active;
    setProfileLoading(true);
    setProfileLoaded(false);
    setBalancesLoading(true);
    setBalancesLoaded(false);
    setPricesPending(balancesRef.current.length > 0);
    setPricesRetrying(false);
    setBalancesError('');
    setActivityLoading(false);
    setMessage('');
    void (async () => {
      let nextProfile: WalletProfile;
      try {
        nextProfile = await getWalletProfile(identityToken);
      } catch (error) {
        if (!active) return;
        setProfileLoading(false);
        setProfileLoaded(true);
        setBalancesLoading(false);
        setBalancesLoaded(true);
        setPricesPending(false);
        setPricesRetrying(false);
        showError('Could not load wallet', error, 'Wallet service is unavailable.');
        return;
      }
      if (!active) return;
      setProfile(nextProfile);
      setProfileLoading(false);
      setProfileLoaded(true);
      if (!nextProfile.stellarAddress) {
        setBalancesLoading(false);
        setPricesPending(false);
        setPricesRetrying(false);
        return;
      }
      void loadBalancesStaged(identityToken, isActive);
      void loadActivityStaged(identityToken, isActive);
      void getFeePolicy(identityToken)
        .then((nextFees) => {
          if (active) setFeePolicy(nextFees);
        })
        .catch(() => {
          // Fee policy is retried when the user needs it.
        });
    })();
    return () => {
      active = false;
    };
  }, [ready, authenticated, identityToken]);

  useEffect(() => {
    if (!ready || !authenticated || !identityToken || !profileLoaded || profileLoading) {
      return;
    }
    void loadInboxPage(identityToken, inboxFilter, inboxPage);
  }, [
    ready,
    authenticated,
    identityToken,
    profileLoaded,
    profileLoading,
    inboxFilter,
    inboxPage,
  ]);

  useEffect(() => {
    if (!authenticated || !address) return;
    if (cacheHydratedFor.current === address) return;
    cacheHydratedFor.current = address;
    const cached = readWalletCache(address, config.stellarNetwork);
    if (!cached) return;
    if (!balances.length && !inbox.length && !activity.length) {
      if (cached.balances) {
        applyBalances(cached.balances);
        if (cached.balances.balances.length) {
          setPricesPending(true);
          setPricesRetrying(false);
        }
      }
      if (cached.inbox) {
        const filter = cached.inboxFilter ?? 'unclaimed';
        const page = cached.inbox.pagination.page;
        setInboxFilter(filter);
        setInboxPage(page);
        applyInbox(cached.inbox);
        inboxCache.current.set(`${filter}:${page}`, {
          response: cached.inbox,
          fetchedAt: 0,
        });
      }
      if (cached.activity.length) setActivity(cached.activity);
      setActivitySynced(cached.activitySynced);
      if (cached.feePolicy) setFeePolicy(cached.feePolicy);
      if (Object.keys(cached.sentCredentials).length) {
        setSentCredentials(cached.sentCredentials);
      }
    }
    if (cached.lastIdentityType) {
      setLastSendIdentityType(cached.lastIdentityType);
      setSendIdentityType(cached.lastIdentityType);
    }
    if (cached.beneficiaries.length) setBeneficiaries(cached.beneficiaries);
    if (cached.confirmedRecipients.length) {
      setConfirmedRecipientKeys(cached.confirmedRecipients);
    }
  }, [authenticated, address]);

  useEffect(() => {
    if (!ready || !authenticated || !address) return;
    if (
      !balances.length &&
      !inbox.length &&
      !activity.length &&
      !feePolicy &&
      !beneficiaries.length &&
      !confirmedRecipientKeys.length &&
      lastSendIdentityType === 'email'
    ) {
      return;
    }
    writeWalletCache({
      address,
      network: config.stellarNetwork,
      updatedAt: Date.now(),
      balances: {
        address,
        accountExists,
        balances,
        totalUsd,
        hasUnpricedBalances,
        nativeReserve,
      },
      inbox: { synced: inboxSynced, deposits: inbox, counts: inboxCounts, pagination: inboxPagination },
      inboxFilter,
      inboxPage,
      activity,
      activitySynced,
      feePolicy,
      sentCredentials,
      lastIdentityType: lastSendIdentityType,
      beneficiaries,
      confirmedRecipients: confirmedRecipientKeys,
    });
  }, [
    ready,
    authenticated,
    address,
    balances,
    totalUsd,
    hasUnpricedBalances,
    accountExists,
    nativeReserve,
    inbox,
    inboxSynced,
    inboxCounts,
    inboxPagination,
    inboxFilter,
    inboxPage,
    activity,
    activitySynced,
    feePolicy,
    sentCredentials,
    lastSendIdentityType,
    beneficiaries,
    confirmedRecipientKeys,
  ]);

  useEffect(() => {
    if (
      !ready ||
      !authenticated ||
      !sessionCheckComplete ||
      idleLocked ||
      !address ||
      !fallbackAddress ||
      address !== fallbackAddress
    ) {
      return;
    }
    const network = config.stellarNetwork;
    const identity = beneficiaryVaultIdentity(address, network);
    if (beneficiaryVaultHydratedFor.current === identity) return;
    beneficiaryVaultHydratedFor.current = identity;
    const epoch = beneficiaryVaultEpoch.current;
    let active = true;
    let finished = false;
    void (async () => {
      try {
        const slot = await beneficiaryVaultSlot(address, network);
        if (!active || epoch !== beneficiaryVaultEpoch.current) return;
        const envelope = readBeneficiaryVaultEnvelope(slot);
        if (!envelope) {
          finished = true;
          setBeneficiaryVaultReadyFor(identity);
          return;
        }
        let signature: Uint8Array | null = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (!active || epoch !== beneficiaryVaultEpoch.current) return;
          try {
            signature = await signBeneficiaryVaultKey(
              signRawHash,
              address,
              network,
            );
            break;
          } catch {
            if (attempt < 2) {
              await new Promise((resolve) =>
                window.setTimeout(resolve, 1000 * (attempt + 1)),
              );
            }
          }
        }
        if (!signature) {
          if (active && beneficiaryVaultHydratedFor.current === identity) {
            beneficiaryVaultHydratedFor.current = null;
          }
          return;
        }
        if (!active || epoch !== beneficiaryVaultEpoch.current) return;
        const salt = bytesFromBase64(envelope.salt);
        const key = await deriveBeneficiaryVaultKey(signature, salt);
        let restored: BeneficiaryVaultData;
        try {
          restored = await decryptBeneficiaryVault(
            key,
            envelope,
            address,
            network,
          );
        } catch {
          if (!active || epoch !== beneficiaryVaultEpoch.current) return;
          removeBeneficiaryVaultEnvelope(slot);
          beneficiaryVaultSnapshot.current = null;
          finished = true;
          setBeneficiaryVaultReadyFor(identity);
          return;
        }
        if (!active || epoch !== beneficiaryVaultEpoch.current) return;
        beneficiaryVaultRef.current = { identity, slot, salt, key };
        beneficiaryVaultSnapshot.current = JSON.stringify(restored);
        if (restored.beneficiaries.length) {
          setBeneficiaries((current) =>
            current.length ? current : restored.beneficiaries,
          );
        }
        if (restored.recentRecipients.length) {
          setVaultRecentRecipients((current) =>
            mergeRecentRecipients(current, restored.recentRecipients),
          );
        }
        if (
          !restored.beneficiaries.length &&
          !restored.recentRecipients.length
        ) {
          removeBeneficiaryVaultEnvelope(slot);
        }
        finished = true;
        setBeneficiaryVaultReadyFor(identity);
      } catch {
        if (active && beneficiaryVaultHydratedFor.current === identity) {
          beneficiaryVaultHydratedFor.current = null;
        }
      }
    })();
    return () => {
      active = false;
      if (!finished && beneficiaryVaultHydratedFor.current === identity) {
        beneficiaryVaultHydratedFor.current = null;
      }
    };
  }, [
    ready,
    authenticated,
    sessionCheckComplete,
    idleLocked,
    address,
    fallbackAddress,
    signRawHash,
  ]);

  useEffect(() => {
    if (
      !ready ||
      !authenticated ||
      !sessionCheckComplete ||
      idleLocked ||
      !address ||
      !fallbackAddress ||
      address !== fallbackAddress
    ) {
      return;
    }
    const network = config.stellarNetwork;
    const identity = beneficiaryVaultIdentity(address, network);
    if (beneficiaryVaultReadyFor !== identity) return;
    const seq = ++beneficiaryVaultWriteSeq.current;
    const epoch = beneficiaryVaultEpoch.current;
    const data: BeneficiaryVaultData = {
      beneficiaries: sanitizeBeneficiaries(beneficiaries),
      recentRecipients: mergeRecentRecipients(
        vaultRecentRecipients,
        recentRecipientsFromActivity(
          activity,
          sentCredentials,
          linkedIdentityHashes,
        ),
      ),
    };
    const snapshotKey = JSON.stringify(data);
    if (beneficiaryVaultSnapshot.current === snapshotKey) return;
    void (async () => {
      try {
        if (!data.beneficiaries.length && !data.recentRecipients.length) {
          const currentSession = beneficiaryVaultRef.current;
          const slot =
            currentSession?.identity === identity
              ? currentSession.slot
              : await beneficiaryVaultSlot(address, network);
          if (
            seq !== beneficiaryVaultWriteSeq.current ||
            epoch !== beneficiaryVaultEpoch.current
          ) {
            return;
          }
          removeBeneficiaryVaultEnvelope(slot);
          beneficiaryVaultSnapshot.current = snapshotKey;
          return;
        }
        const session = await ensureBeneficiaryVaultSession(
          address,
          network,
          epoch,
        );
        if (
          seq !== beneficiaryVaultWriteSeq.current ||
          epoch !== beneficiaryVaultEpoch.current
        ) {
          return;
        }
        const envelope = await encryptBeneficiaryVault(
          session.key,
          session.salt,
          address,
          network,
          data,
        );
        if (
          seq !== beneficiaryVaultWriteSeq.current ||
          epoch !== beneficiaryVaultEpoch.current
        ) {
          return;
        }
        writeBeneficiaryVaultEnvelope(session.slot, envelope);
        beneficiaryVaultSnapshot.current = snapshotKey;
      } catch {
        // Keep the active session cache; retry on the next vault change.
      }
    })();
  }, [
    ready,
    authenticated,
    sessionCheckComplete,
    idleLocked,
    address,
    fallbackAddress,
    beneficiaryVaultReadyFor,
    beneficiaries,
    vaultRecentRecipients,
    activity,
    sentCredentials,
    linkedIdentityHashes,
  ]);

  useEffect(() => {
    let active = true;
    const entries: Array<{ type: IdentityTypeName; value: string }> = [];
    const seen = new Set<string>();
    const addEntry = (type: string, value: string) => {
      if (!isIdentityTypeName(type)) return;
      const trimmed = value.trim();
      if (!trimmed) return;
      const key = `${type}:${trimmed.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      entries.push({ type, value: trimmed });
    };
    for (const identity of linkedIdentities) {
      addEntry(identity.type, identity.value);
    }
    for (const beneficiary of beneficiaries) {
      for (const identity of beneficiary.identities) {
        addEntry(identity.type, identity.value);
      }
    }
    for (const credential of Object.values(sentCredentials)) {
      addEntry(credential.type, credential.value);
    }
    void Promise.all(
      entries.map(async (identity) => {
        try {
          const hash = await identityHashHex(identity.type, identity.value);
          return [
            normalizeCredentialLookupKey(hash),
            { type: identity.type, value: identity.value },
          ] as const;
        } catch {
          return null;
        }
      }),
    ).then((results) => {
      if (!active) return;
      const map = new Map<string, StoredCredential>();
      for (const result of results) {
        if (result) map.set(result[0], result[1]);
      }
      setLinkedIdentityHashes(map);
    });
    return () => {
      active = false;
    };
    // linkedIdentitySignature captures the normalized linked identity set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedIdentitySignature, beneficiaries, sentCredentials]);

  async function refreshUserSafely() {
    try {
      await refreshUser();
    } catch {
      // The refreshed Privy user is best-effort; backend reconciliation still runs.
    }
  }

  async function ensureFeePolicy(token: string): Promise<FeePolicy | null> {
    if (feePolicy) return feePolicy;
    try {
      const next = await getFeePolicy(token);
      setFeePolicy(next);
      return next;
    } catch {
      return null;
    }
  }

  async function getBalancesAfterActivation(
    token: string,
    activated: boolean,
    includePrices = true,
  ) {
    let latest = await getWalletBalances(token, { includePrices });
    const retries = activated ? 10 : 3;
    for (let attempt = 0; attempt < retries && !latest.accountExists; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      latest = await getWalletBalances(token, { includePrices });
    }
    return latest;
  }

  async function provisionStellarWallet() {
    if (creatingWalletRef.current || creatingWallet) return;
    const runId = provisionRunRef.current + 1;
    provisionRunRef.current = runId;
    const isCurrentRun = () =>
      provisionRunRef.current === runId &&
      !signingOutRef.current &&
      authenticatedRef.current;
    const finishRun = () => {
      if (provisionRunRef.current !== runId) return;
      setProvisioningStatus(null);
      creatingWalletRef.current = false;
      setCreatingWallet(false);
    };
    creatingWalletRef.current = true;
    setCreatingWallet(true);
    setWalletError('');
    setMessage('');
    setBalancesLoading(true);
    setBalancesLoaded(false);
    setPricesPending(false);
    setPricesRetrying(false);
    setBalancesError('');
    setProvisioningStatus({
      message: 'Creating your wallet…',
      detail: 'Generating your secure wallet. This only takes a moment.',
    });
    let createdAddress = '';
    try {
      const { wallet } = await createWallet({ chainType: 'stellar' });
      if (!isCurrentRun()) return;
      createdAddress = wallet.address;
      setWalletAddressOverride(wallet.address);
      setProfile((current) =>
        current ? { ...current, stellarAddress: wallet.address } : current,
      );
      setProvisioningStatus(
        config.stellarNetwork === 'testnet'
          ? {
              message: 'Activating your account in the background…',
              detail:
                'Adding 10,000 test XLM to your testnet wallet. You can keep using Fliud while this finishes.',
            }
          : {
              message: 'Finishing your wallet setup…',
              detail:
                'Registering your wallet and preparing supported assets in the background.',
            },
      );
    } catch (error) {
      if (!isCurrentRun()) return;
      setWalletError(
        error instanceof Error ? error.message : 'Could not create your wallet.',
      );
      setBalancesLoading(false);
      setBalancesLoaded(true);
      finishRun();
      return;
    }

    try {
      await refreshUserSafely();
      if (!isCurrentRun()) return;
      let activated = false;
      if (config.stellarNetwork === 'testnet') {
        activated = await ensureAccountForTransaction(createdAddress).catch(() => false);
        if (!isCurrentRun()) return;
      }
      setProvisioningStatus({
        message: 'Finishing your wallet setup…',
        detail:
          'Registering your wallet and preparing supported assets in the background.',
      });
      const token =
        (await getIdentityToken().catch(() => null)) ?? identityToken;
      if (!token) {
        throw new Error('Sign in again to finish setting up your wallet.');
      }
      if (!isCurrentRun()) return;
      try {
        await registerWallet(token, createdAddress);
      } catch {
        // /api/me reconciles the linked Privy wallet below.
      }
      if (!isCurrentRun()) return;
      const nextProfile = await getWalletProfile(token).catch(() => null);
      if (!isCurrentRun()) return;
      if (nextProfile) setProfile(nextProfile);
      if (activated) {
        void prepareAutoTrustlines(createdAddress).catch(() => false);
      }
      setProvisioningStatus({
        message: 'Loading your wallet…',
        detail:
          'Fetching your balances in the background. You can keep using Fliud.',
      });
      const nextBalances = await getBalancesAfterActivation(token, activated, false);
      if (!isCurrentRun()) return;
      applyBalances(nextBalances);
      setBalancesLoading(false);
      setBalancesLoaded(true);
      setPricesPending(nextBalances.hasUnpricedBalances);
      if (activated && config.stellarNetwork === 'testnet') {
        setPendingAccountReadyNotice(createdAddress);
      }
      if (nextBalances.hasUnpricedBalances) {
        void getWalletBalances(token)
          .then((priced) => {
            if (!isCurrentRun()) return;
            applyBalanceSnapshot(priced);
          })
          .catch(() => {
            if (!isCurrentRun()) return;
            setPricesPending(true);
            setPricesRetrying(false);
            setPriceRetryAfterMs(5_000);
          });
      }
      void loadActivityStaged(token);
      void getFeePolicy(token)
        .then((nextFees) => {
          if (isCurrentRun()) setFeePolicy(nextFees);
        })
        .catch(() => {
          // Fee policy is retried when the user needs it.
        });
      inboxCache.current.clear();
      void loadInboxPage(token, inboxFilterRef.current, 1, { force: true });
    } catch (error) {
      if (!isCurrentRun()) return;
      setBalancesLoading(false);
      setBalancesLoaded(true);
      setPricesPending(false);
      setPricesRetrying(false);
      if (!balancesRef.current.length) {
        setBalancesError('Could not load your assets.');
      }
      showError(
        'Wallet created, but refresh failed',
        error,
        'Your wallet was created, but account details could not be refreshed.',
      );
    } finally {
      finishRun();
    }
  }

  useEffect(() => {
    if (!ready || !authenticated || !user?.id || !identityToken) return;
    if (!profileLoaded || profileLoading || address || creatingWallet || walletError) {
      return;
    }
    if (autoAttemptedUser.current === user.id) return;
    autoAttemptedUser.current = user.id;
    void provisionStellarWallet();
  }, [
    ready,
    authenticated,
    user?.id,
    identityToken,
    profileLoaded,
    profileLoading,
    address,
    creatingWallet,
    walletError,
  ]);

  useEffect(() => {
    if (!assetMenuOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        assetMenuRef.current &&
        event.target instanceof Node &&
        !assetMenuRef.current.contains(event.target)
      ) {
        setAssetMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAssetMenuOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [assetMenuOpen]);

  useEffect(() => {
    if (!identityMenuOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        identityMenuRef.current &&
        event.target instanceof Node &&
        !identityMenuRef.current.contains(event.target)
      ) {
        setIdentityMenuOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIdentityMenuOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [identityMenuOpen]);

  useEffect(() => {
    if (!beneficiaryMenuOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        beneficiaryMenuRef.current &&
        event.target instanceof Node &&
        !beneficiaryMenuRef.current.contains(event.target)
      ) {
        setBeneficiaryMenuOpen(false);
        setBeneficiarySearch('');
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setBeneficiaryMenuOpen(false);
        setBeneficiarySearch('');
      }
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [beneficiaryMenuOpen]);

  useEffect(() => {
    if (!beneficiarySuggestionsOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        beneficiarySuggestionsRef.current &&
        event.target instanceof Node &&
        !beneficiarySuggestionsRef.current.contains(event.target)
      ) {
        setBeneficiarySuggestionsOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBeneficiarySuggestionsOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [beneficiarySuggestionsOpen]);

  useEffect(() => {
    if (!beneficiaryHelpOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        beneficiaryHelpRef.current &&
        event.target instanceof Node &&
        !beneficiaryHelpRef.current.contains(event.target)
      ) {
        setBeneficiaryHelpOpen(false);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setBeneficiaryHelpOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [beneficiaryHelpOpen]);

  useEffect(() => {
    setAssetMenuOpen(false);
    setIdentityMenuOpen(false);
    setBeneficiaryMenuOpen(false);
    setBeneficiarySuggestionsOpen(false);
    setBeneficiarySearch('');
    setBeneficiaryHelpOpen(false);
    cancelSendHold();
  }, [section]);

  useEffect(() => {
    setPortfolioPage(1);
  }, [
    portfolioDirection,
    portfolioToken,
    portfolioDatePreset,
    portfolioFromDate,
    portfolioToDate,
  ]);

  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      clearSendHoldTimers();
    },
    [],
  );

  useEffect(() => {
    if (sendHoldActive || sending) return;
    const trimmed = sendIdentityValue.trim();
    const completed =
      sendIdentityTouched &&
      trimmed !== '' &&
      validateIdentityValue(sendIdentityType, trimmed) === null;
    setShowBeneficiarySave(completed);
  }, [
    sendIdentityTouched,
    sendIdentityType,
    sendIdentityValue,
    address,
    sendHoldActive,
    sending,
  ]);

  async function copyText(value: string, key: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(
        () => setCopied((current) => (current === key ? '' : current)),
        1600,
      );
    } catch {
      showError(
        'Could not copy',
        'Could not copy to the clipboard. Select the text manually instead.',
      );
    }
  }

  function openFundingNotice() {
    if (!address) return;
    setFundingCheckMessage('');
    setFundingNoticeAddress(address);
  }

  function walletActivationBlocked() {
    if (setupInProgress) {
      setMessage('Your account is still activating. Try again in a moment.');
      return true;
    }
    if (!mainnetNeedsFunding) return false;
    openFundingNotice();
    return true;
  }

  async function checkFundingStatus() {
    if (!identityToken || fundingCheckLoadingRef.current || fundingCheckLoading) return;
    fundingCheckLoadingRef.current = true;
    setFundingCheckLoading(true);
    setFundingCheckMessage('');
    try {
      const next = await getWalletBalances(identityToken);
      applyBalanceSnapshot(next);
      if (!next.accountExists) {
        setFundingCheckMessage(
          "No active account yet. We'll keep checking automatically. Newly funded wallets can take a few seconds to appear.",
        );
      }
    } catch (error) {
      showError(
        'Could not check wallet',
        error,
        'Could not refresh your wallet balance. Try again in a moment.',
      );
    } finally {
      fundingCheckLoadingRef.current = false;
      setFundingCheckLoading(false);
    }
  }

  function claimNeedsAutoTrustline(tokenAddress: string) {
    return config.autoTrustAssets.some((asset) => {
      try {
        return assetContractId(asset) === tokenAddress;
      } catch {
        return false;
      }
    });
  }

  function prepareAutoTrustlines(wallet: string): Promise<boolean> {
    const assets = config.autoTrustAssets;
    if (!assets.length) return Promise.resolve(false);
    const inFlight = trustlineSync.current;
    if (inFlight && inFlight.address === wallet) return inFlight.promise;
    const promise = (async () => {
      const missing = await getMissingTrustlines(wallet, assets);
      if (!missing.length) return false;
      const preparedTxXdr = await buildChangeTrustTransactionXdr({
        publicKey: wallet,
        assets: missing,
      });
      const transaction = TransactionBuilder.fromXDR(
        preparedTxXdr,
        networkPassphrase(),
      ) as Transaction;
      await authorizeTransaction(transaction, wallet);
      await submitClassicTransaction(transaction.toXDR(), 'trustline');
      return true;
    })();
    trustlineSync.current = { address: wallet, promise };
    void promise
      .catch(() => undefined)
      .finally(() => {
        if (trustlineSync.current?.promise === promise) {
          trustlineSync.current = null;
        }
      });
    return promise;
  }

  async function authorizeTransaction(transaction: Transaction, wallet: string) {
    const signatureResult = await signRawHash({
      address: wallet,
      chainType: 'stellar',
      hash: `0x${Buffer.from(transaction.hash()).toString('hex')}`,
    });
    const publicKeyBytes = StrKey.decodeEd25519PublicKey(wallet);
    const decoratedSignature = new xdr.DecoratedSignature({
      hint: Buffer.from(publicKeyBytes.subarray(28)),
      signature: Buffer.from(signatureResult.signature.slice(2), 'hex'),
    });
    transaction.addDecoratedSignature(decoratedSignature);
  }

  function scheduleActivityRefresh(token: string) {
    for (const timer of activityPollTimers.current) window.clearTimeout(timer);
    activityPollTimers.current = [4000, 9000, 16000].map((delay) =>
      window.setTimeout(() => {
        void refreshWallet(token).catch(() => {
          // The next manual refresh will reconcile delayed indexer updates.
        });
      }, delay),
    );
  }

  async function loadInboxPage(
    token: string,
    filter: InboxFilter,
    page: number,
    options: { force?: boolean } = {},
  ) {
    const key = `${filter}:${page}`;
    const cached = inboxCache.current.get(key);
    const isCurrentView = () =>
      filter === inboxFilterRef.current && page === inboxPageRef.current;
    if (cached) {
      if (isCurrentView()) {
        applyInbox(cached.response);
        setInboxError(null);
        setInboxLoading(false);
      }
      if (!options.force && Date.now() - cached.fetchedAt < 15_000) return;
    } else if (isCurrentView()) {
      setInboxLoading(true);
      setInboxError(null);
    }
    const requestSeq = ++inboxRequestSeq.current;
    try {
      const response = normalizeWalletInbox(
        await getWalletInbox(token, {
          filter,
          page,
          pageSize: INBOX_PAGE_SIZE,
        }),
      );
      if (!response) throw new Error('Invalid inbox response');
      const entry = { response, fetchedAt: Date.now() };
      inboxCache.current.set(key, entry);
      inboxCache.current.set(`${filter}:${response.pagination.page}`, entry);
      if (requestSeq !== inboxRequestSeq.current) return;
      if (!isCurrentView()) return;
      applyInbox(response);
      setInboxError(null);
      if (response.pagination.page !== inboxPageRef.current) {
        setInboxPage(response.pagination.page);
      }
    } catch {
      if (requestSeq === inboxRequestSeq.current && isCurrentView() && !cached) {
        setInboxError('Could not load this page. Check your connection and try again.');
      }
    } finally {
      if (requestSeq === inboxRequestSeq.current) {
        setInboxLoading(false);
      }
    }
  }

  async function loadBalancesStaged(
    token: string,
    isActive: () => boolean = () => true,
  ) {
    setBalancesLoading(true);
    setBalancesLoaded(false);
    setPricesPending(balancesRef.current.length > 0);
    setPricesRetrying(false);
    setBalancesError('');
    try {
      const next = await getWalletBalances(token);
      if (!isActive()) return;
      applyBalanceSnapshot(next);
      setBalancesLoading(false);
      setBalancesLoaded(true);
    } catch (error) {
      if (!isActive()) return;
      setBalancesLoading(false);
      setBalancesLoaded(true);
      setPricesPending(false);
      setPricesRetrying(false);
      setPriceRetryAfterMs(null);
      if (!balancesRef.current.length) {
        setBalancesError(
          error instanceof Error && error.message
            ? error.message
            : 'Could not load your assets.',
        );
      }
    }
  }

  async function loadActivityStaged(
    token: string,
    isActive: () => boolean = () => true,
  ) {
    setActivityLoading(true);
    try {
      const next = await getWalletActivity(token);
      if (isActive()) applyActivity(next.activity, next.synced);
    } catch {
      // Keeps cached or optimistic activity visible.
    } finally {
      if (isActive()) setActivityLoading(false);
    }
  }

  async function refreshWallet(token: string) {
    const filter = inboxFilterRef.current;
    const page = inboxPageRef.current;
    void getWalletBalances(token)
      .then((nextBalances) => applyBalanceSnapshot(nextBalances))
      .catch(() => undefined);
    void getWalletActivity(token)
      .then((nextActivity) =>
        applyActivity(nextActivity.activity, nextActivity.synced),
      )
      .catch(() => undefined);
    void getFeePolicy(token)
      .then((nextFees) => setFeePolicy(nextFees))
      .catch(() => undefined);
    void loadInboxPage(token, filter, page, { force: true }).catch(
      () => undefined,
    );
  }

  async function syncAccountState(tokenOverride?: string | null) {
    const token = tokenOverride ?? identityToken;
    if (!token) return;
    void getWalletProfile(token)
      .then((nextProfile) => setProfile(nextProfile))
      .catch(() => undefined);
    void getWalletBalances(token)
      .then((nextBalances) => applyBalanceSnapshot(nextBalances))
      .catch(() => undefined);
    void getWalletActivity(token)
      .then((nextActivity) =>
        applyActivity(nextActivity.activity, nextActivity.synced),
      )
      .catch(() => undefined);
    void getFeePolicy(token)
      .then((nextFees) => setFeePolicy(nextFees))
      .catch(() => undefined);
    inboxCache.current.clear();
    void loadInboxPage(token, inboxFilterRef.current, 1, { force: true }).catch(
      () => undefined,
    );
  }

  function confirmUnlinkIdentity() {
    const entry = pendingUnlink;
    if (!entry || unlinkingKey !== null) return;
    setPendingUnlink(null);
    void unlinkIdentity(entry);
  }

  async function unlinkIdentity(entry: PrivyIdentityEntry) {
    const account = entry.account;
    if (!account || typeof account.type !== 'string') return;
    const key = `${entry.type}:${entry.value}`;
    if (unlinkingKeyRef.current || unlinkingKey) return;
    unlinkingKeyRef.current = true;
    setUnlinkingKey(key);
    setMessage('');
    let unlinked = false;
    try {
      if (entry.type === 'email' && typeof account.address === 'string') {
        await unlinkEmail({ address: account.address });
      } else if (entry.type === 'phone' && typeof account.phoneNumber === 'string') {
        await unlinkPhone({ phoneNumber: account.phoneNumber });
      } else if (entry.type === 'farcaster' && typeof account.fid === 'number') {
        await unlinkFarcaster({ fid: account.fid });
      } else if (entry.type === 'telegram') {
        const telegramUserId =
          typeof account.telegramUserId === 'string'
            ? account.telegramUserId
            : typeof account.telegram_user_id === 'string'
              ? account.telegram_user_id
              : null;
        if (!telegramUserId) {
          throw new Error('This Telegram account cannot be unlinked from this screen.');
        }
        await unlinkTelegram({ telegramUserId });
      } else {
        const provider = UNLINK_OAUTH_PROVIDERS[entry.type];
        if (!provider || typeof account.subject !== 'string') {
          throw new Error('This account cannot be unlinked from this screen.');
        }
        await unlinkOAuth({ provider, subject: account.subject });
      }
      await refreshUserSafely();
      unlinked = true;
      setMessage(`${displayIdentity(entry.type)} account unlinked.`);
    } catch (error) {
      showError('Could not unlink account', error, 'Could not unlink this account.');
    } finally {
      unlinkingKeyRef.current = false;
      setUnlinkingKey(null);
    }
    if (unlinked) {
      void (async () => {
        const freshToken =
          (await getIdentityToken().catch(() => null)) ?? identityToken;
        if (!freshToken || signingOutRef.current || !authenticatedRef.current) return;
        await syncAccountState(freshToken);
      })().catch(() => {
        // The unlink is already complete; reconciliation retries on the next sync.
      });
    }
  }

  async function claimDeposit(deposit: InboxDeposit) {
    if (!identityToken || !address) {
      showError('Sign in required', 'Sign in and finish wallet setup first.');
      return;
    }
    if (walletActivationBlocked()) return;
    if (claimingIdRef.current || claimingId !== null) return;
    claimingIdRef.current = true;
    setClaimingId(deposit.deposit_id);
    setActionSuccess(null);
    try {
      await ensureAccountForTransaction(address);
      let trustlineError: unknown = null;
      try {
        await prepareAutoTrustlines(address);
      } catch (error) {
        trustlineError = error;
      }
      if (trustlineError && claimNeedsAutoTrustline(deposit.token_address)) {
        throw trustlineError;
      }
      const prepared = await prepareClaim(identityToken, deposit.deposit_id);
      const args = buildClaimArgs({
        id: BigInt(deposit.deposit_id),
        owner: prepared.owner,
        proofPayloadBase64: prepared.proofPayload ?? undefined,
      });
      const { preparedTxXdr } = await simulateContractCall({
        publicKey: address,
        contractId: prepared.deposit.vault_address || deposit.vault_address,
        method: 'claim',
        args,
      });
      const transaction = TransactionBuilder.fromXDR(
        preparedTxXdr,
        networkPassphrase(),
      ) as Transaction;
      await authorizeTransaction(transaction, address);
      const result = await sendSignedTransaction(transaction.toXDR());
      const received = formatUnits(
        deposit.net_amount || deposit.amount,
        deposit.token_decimals,
      );
      applyOptimisticClaim([deposit], result.txHash);
      setActionSuccess({
        count: 1,
        txHash: result.txHash,
        groups: [
          {
            symbol: assetSymbol(deposit),
            amount: received,
            fee: null,
          },
        ],
      });
      setClaimingId(null);
      try {
        await refreshWallet(identityToken);
      } catch {
        // The optimistic claim activity remains visible until the indexer catches up.
      }
      scheduleActivityRefresh(identityToken);
    } catch (error) {
      showError('Payment could not be claimed', error, 'Payment could not be claimed.');
    } finally {
      claimingIdRef.current = false;
      setClaimingId(null);
    }
  }

  function requestRefund(item: WalletActivity) {
    if (refundingIdRef.current || refundingId !== null) return;
    setPendingRefund(item);
  }

  function confirmRefund() {
    const item = pendingRefund;
    if (!item) return;
    setPendingRefund(null);
    void refundDeposit(item);
  }

  async function refundDeposit(item: WalletActivity) {
    if (!identityToken || !address) {
      showError('Sign in required', 'Sign in and finish wallet setup first.');
      return;
    }
    if (walletActivationBlocked()) return;
    if (refundingIdRef.current || refundingId !== null) return;
    if (
      item.kind === 'transfer' ||
      item.kind === 'claim' ||
      item.kind === 'refund' ||
      !/^\d+$/.test(item.deposit_id)
    ) {
      showError(
        'Refund unavailable',
        'Wait for this payment to finish indexing, then try again.',
      );
      return;
    }
    refundingIdRef.current = true;
    setRefundingId(item.deposit_id);
    setActionSuccess(null);
    try {
      const prepared = await prepareRefund(identityToken, item.deposit_id);
      if (prepared.recipient !== address) {
        throw new Error(
          'Only the sender or designated refunder can refund this payment.',
        );
      }
      if (prepared.deposit.consumed) {
        throw new Error(
          'This payment has already been claimed or refunded. Refresh to see its latest status.',
        );
      }
      await ensureAccountForTransaction(address);
      let trustlineError: unknown = null;
      try {
        await prepareAutoTrustlines(address);
      } catch (error) {
        trustlineError = error;
      }
      if (
        trustlineError &&
        claimNeedsAutoTrustline(prepared.deposit.token_address)
      ) {
        throw trustlineError;
      }
      const { preparedTxXdr } = await simulateContractCall({
        publicKey: address,
        contractId: prepared.deposit.vault_address || item.vault_address,
        method: 'refund',
        args: buildRefundArgs(BigInt(item.deposit_id)),
      });
      const transaction = TransactionBuilder.fromXDR(
        preparedTxXdr,
        networkPassphrase(),
      ) as Transaction;
      await authorizeTransaction(transaction, address);
      const result = await sendSignedTransaction(transaction.toXDR());
      const decimals = prepared.deposit.token_decimals ?? item.token_decimals ?? 7;
      const symbol = assetSymbol({
        token_symbol: prepared.deposit.token_symbol ?? item.token_symbol,
        token_address: prepared.deposit.token_address || item.token_address,
      });
      const refunded = formatUnits(prepared.deposit.net_amount, decimals);
      applyOptimisticRefund(item, result.txHash);
      setActionSuccess({
        mode: 'refund',
        count: 1,
        txHash: result.txHash,
        groups: [{ symbol, amount: refunded, fee: null }],
      });
      setRefundingId(null);
      try {
        await refreshWallet(identityToken);
      } catch {
        // The optimistic refund remains visible until the indexer catches up.
      }
      scheduleActivityRefresh(identityToken);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (/RefundNotDue|Error\(Contract,\s*#7\)/i.test(message)) {
        showError(
          'Refund not available yet',
          'The refund window has not ended yet. Try again after the deadline.',
        );
      } else if (/DepositConsumed|Error\(Contract,\s*#6\)/i.test(message)) {
        showError(
          'Payment already settled',
          'This payment has already been claimed or refunded. Refresh to see its latest status.',
        );
      } else {
        showError(
          'Payment could not be refunded',
          error,
          'Payment could not be refunded.',
        );
      }
    } finally {
      refundingIdRef.current = false;
      setRefundingId(null);
    }
  }

  async function ensureClaimAllFeeSupported(
    targets: InboxDeposit[],
    feeRecipient: string,
  ) {
    const unsupported = await getUnsupportedFeeRecipientTokens(
      feeRecipient,
      targets.map((target) => target.token_address),
    );
    if (!unsupported.length) return;
    const missing = new Set(unsupported);
    const symbols = Array.from(
      new Set(
        targets
          .filter((target) => missing.has(target.token_address))
          .map(assetSymbol),
      ),
    );
    const label = symbols.join(', ') || 'this token';
    throw new Error(
      `Claim all cannot collect its fee for ${label} because the fee account cannot receive ${symbols.length > 1 ? 'those tokens' : label}. Claim each payment individually instead. Single claims are free.`,
    );
  }

  async function openClaimAll() {
    if (!identityToken || !address) {
      showError('Sign in required', 'Sign in and finish wallet setup first.');
      return;
    }
    if (walletActivationBlocked()) return;
    if (!config.batchId) {
      showError(
        'Claim all unavailable',
        'Claim all is not available on this network yet. Individual claims are still free.',
      );
      return;
    }
    if (
      claimAllPreparingRef.current ||
      claimAllPreparing ||
      claimingIdRef.current ||
      claimingId !== null
    ) {
      return;
    }
    claimAllPreparingRef.current = true;
    setClaimAllPreparing(true);
    try {
      const claimable = await getWalletClaimableInbox(identityToken);
      const targets = claimable.deposits.filter(
        (deposit) => !deposit.consumed && deposit.claimable,
      );
      if (targets.length < 2) {
        showError('Nothing to claim all', 'There are no multiple payments to claim right now.');
        return;
      }
      const activeFees = await ensureFeePolicy(identityToken);
      if (!activeFees?.feeRecipient) {
        showError(
          'Claim all unavailable',
          'Claim all is unavailable because the fee quote could not be loaded. Individual claims are still free.',
        );
        return;
      }
      try {
        await ensureClaimAllFeeSupported(targets, activeFees.feeRecipient);
      } catch (error) {
        showError(
          'Claim all unavailable',
          error,
          'Claim all is unavailable right now. Individual claims are still free.',
        );
        return;
      }
      setClaimAllTargets(targets);
      setClaimAllOpen(true);
    } catch (error) {
      showError(
        'Could not load payments',
        error,
        'Could not load payments to claim all. Try again in a moment.',
      );
    } finally {
      claimAllPreparingRef.current = false;
      setClaimAllPreparing(false);
    }
  }

  async function claimAllDeposits() {
    if (claimingIdRef.current || claimingId !== null) return;
    claimingIdRef.current = true;
    setClaimingId('all');
    try {
    if (!identityToken || !address) {
      setClaimAllOpen(false);
      setClaimAllTargets([]);
      showError('Sign in required', 'Sign in and finish wallet setup first.');
      return;
    }
    if (walletActivationBlocked()) {
      setClaimAllOpen(false);
      setClaimAllTargets([]);
      return;
    }
    if (!config.batchId) {
      setClaimAllOpen(false);
      setClaimAllTargets([]);
      showError(
        'Claim all unavailable',
        'Claim all is not available on this network yet. Individual claims are still free.',
      );
      return;
    }
    const targets = claimAllTargets.filter(
      (deposit) => !deposit.consumed && deposit.claimable,
    );
    if (targets.length < 2) {
      setClaimAllOpen(false);
      setClaimAllTargets([]);
      showError('Nothing to claim all', 'There are no multiple payments to claim right now.');
      return;
    }
    const activeFees = feePolicy ?? (await ensureFeePolicy(identityToken));
    if (!activeFees?.feeRecipient) {
      setClaimAllOpen(false);
      setClaimAllTargets([]);
      showError(
        'Claim all unavailable',
        'Claim all is unavailable because the fee quote could not be loaded. Individual claims are still free.',
      );
      return;
    }
    try {
      await ensureClaimAllFeeSupported(targets, activeFees.feeRecipient);
    } catch (error) {
      setClaimAllOpen(false);
      setClaimAllTargets([]);
      showError(
        'Claim all unavailable',
        error,
        'Claim all is unavailable right now. Individual claims are still free.',
      );
      return;
    }
    const groups = groupClaimFees(targets, activeFees.bulkClaimFeeBps);
    setClaimingId('all');
    setClaimAllOpen(false);
    setActionSuccess(null);
    try {
      await ensureAccountForTransaction(address);
      let trustlineError: unknown = null;
      try {
        await prepareAutoTrustlines(address);
      } catch (error) {
        trustlineError = error;
      }
      if (
        trustlineError &&
        targets.some((target) => claimNeedsAutoTrustline(target.token_address))
      ) {
        throw trustlineError;
      }
      const preparedList = await Promise.all(
        targets.map((deposit) => prepareClaim(identityToken, deposit.deposit_id)),
      );
      const seenProofIdentities = new Set<string>();
      const claims = preparedList.map((prepared, index) => {
        const target = targets[index];
        if (prepared.owner !== address) {
          throw new Error('Your wallet changed. Refresh and try again.');
        }
        const identityKey =
          target.identity_hash || prepared.deposit.identity_hash;
        let proofPayload = prepared.proofPayload ?? undefined;
        if (proofPayload) {
          if (seenProofIdentities.has(identityKey)) {
            proofPayload = undefined;
          } else {
            seenProofIdentities.add(identityKey);
          }
        }
        return {
          vault: prepared.deposit.vault_address || target.vault_address,
          id: BigInt(target.deposit_id),
          proofPayloadBase64: proofPayload,
        };
      });
      const { preparedTxXdr } = await simulateContractCall({
        publicKey: address,
        contractId: config.batchId,
        method: 'claim_all',
        args: buildClaimAllArgs({ owner: address, claims }),
      });
      const transaction = TransactionBuilder.fromXDR(
        preparedTxXdr,
        networkPassphrase(),
      ) as Transaction;
      await authorizeTransaction(transaction, address);
      const result = await sendSignedTransaction(transaction.toXDR());
      applyOptimisticClaim(targets, result.txHash);
      setActionSuccess({
        count: targets.length,
        txHash: result.txHash,
        groups: groups.map((group) => ({
          symbol: group.symbol,
          amount: formatUnits(group.claimed.toString(), group.decimals),
          fee:
            group.fee > 0n
              ? formatUnits(group.fee.toString(), group.decimals)
              : null,
        })),
      });
      setClaimingId(null);
      setClaimAllTargets([]);
      try {
        await refreshWallet(identityToken);
      } catch {
        // The optimistic claim activity remains visible until the indexer catches up.
      }
      scheduleActivityRefresh(identityToken);
    } catch (error) {
      showError('Claim all failed', error, 'Payments could not be claimed.');
    } finally {
      setClaimAllTargets([]);
      setClaimingId(null);
    }
    } finally {
      claimingIdRef.current = false;
      setClaimAllTargets([]);
      setClaimingId(null);
    }
  }

  function applyBeneficiaryIdentity(
    beneficiaryId: string,
    identity: BeneficiaryIdentity,
  ) {
    setSelectedBeneficiaryId(beneficiaryId);
    setSendIdentityType(identity.type);
    setSendIdentityValue(displayIdentityValue(identity.type, identity.value));
    setSendIdentityTouched(true);
    setSendState('');
    setSaveBeneficiary(false);
    setBeneficiaryName('');
    setBeneficiarySearch('');
    setIdentityMenuOpen(false);
    setAssetMenuOpen(false);
    setBeneficiaryMenuOpen(false);
    setBeneficiarySuggestionsOpen(false);
    setExpandedBeneficiaryId(null);
  }

  function applyRecentRecipient(identity: BeneficiaryIdentity) {
    const owner = findBeneficiaryByIdentity(beneficiaries, identity);
    if (owner) {
      applyBeneficiaryIdentity(owner.id, identity);
      return;
    }
    setSelectedBeneficiaryId(null);
    setSendIdentityType(identity.type);
    setSendIdentityValue(displayIdentityValue(identity.type, identity.value));
    setSendIdentityTouched(true);
    setSendState('');
    setSaveBeneficiary(false);
    setBeneficiaryName('');
    setBeneficiarySearch('');
    setIdentityMenuOpen(false);
    setAssetMenuOpen(false);
    setBeneficiaryMenuOpen(false);
    setBeneficiarySuggestionsOpen(false);
    setExpandedBeneficiaryId(null);
  }

  function confirmRecipientPreview() {
    if (!recipientPreviewKey) return;
    setConfirmedRecipientKeys((current) => {
      if (current.includes(recipientPreviewKey)) return current;
      return [...current, recipientPreviewKey].slice(
        -RECIPIENT_CONFIRMATIONS_LIMIT,
      );
    });
    setSendState('');
  }

  function removeBeneficiary(id: string) {
    setBeneficiaries((current) => current.filter((item) => item.id !== id));
    setSelectedBeneficiaryId((current) => (current === id ? null : current));
    setExpandedBeneficiaryId((current) => (current === id ? null : current));
  }

  async function applyMaxSendAmount() {
    if (applyMaxRef.current || !selectedSendBalance || sending) return;
    applyMaxRef.current = true;
    setApplyingMax(true);
    try {
    let feeBps = sendIdentityType === 'wallet' ? 0 : feePolicy?.transferFeeBps ?? null;
    if (feeBps === null) {
      if (!identityToken) return;
      const activeFees = await ensureFeePolicy(identityToken);
      if (!activeFees) {
        showError(
          'Fee quote unavailable',
          'Could not load the protocol fee right now. Please try again.',
        );
        return;
      }
      feeBps = activeFees.transferFeeBps;
    }
    let grossStroops: bigint;
    try {
      grossStroops = spendableSendStroops(
        selectedSendBalance,
        nativeReserve,
        sendIdentityType === 'wallet',
      );
    } catch {
      return;
    }
    const maxNetStroops = maxNetForGrossAmount(grossStroops, feeBps);
    if (maxNetStroops <= 0n) {
      setSendAmountTouched(true);
      return;
    }
    setSendAmount(formatUnits(maxNetStroops.toString(), 7));
    setSendAmountTouched(true);
    setSendState('');
    } finally {
      applyMaxRef.current = false;
      setApplyingMax(false);
    }
  }

  function startSendHold() {
    if (sending || sendingRef.current || sendHoldStartedAt.current !== null) return;
    if (walletActivationBlocked()) return;
    setSendIdentityTouched(true);
    setSendAmountTouched(true);
    const trimmedIdentity = sendIdentityValue.trim();
    const identityError = validateIdentityValue(
      sendIdentityType,
      trimmedIdentity,
    );
    const amountError = sendAmountError(
      sendAmount,
      selectedSendBalance,
      sendIdentityType === 'wallet',
      feePolicy?.transferFeeBps ?? 0,
      feePolicy !== null,
      nativeReserve,
    );
    if (!address || identityError || amountError) return;
    if (recipientPreviewBlocking) return;
    if (
      sendIdentityType === 'discord_oauth' &&
      recipientPreview?.resolution === 'ambiguous'
    ) {
      return;
    }
    if (
      sendIdentityType !== 'wallet' &&
      refundWindowSecondsFor(sendExpiryPreset, sendCustomExpiryDays) === null
    ) {
      setSendExpiryTouched(true);
      setSendAdvancedOpen(true);
      return;
    }
    const duration = SEND_HOLD_MS;
    const startedAt = performance.now();
    sendHoldStartedAt.current = startedAt;
    triggerHaptic(HAPTIC_START_MS);
    setSendHoldActive(true);
    setSendHoldProgress(0);
    const complete = () => {
      if (sendHoldStartedAt.current === null) return;
      clearSendHoldTimers();
      sendHoldStartedAt.current = null;
      setSendHoldActive(false);
      setSendHoldProgress(0);
      triggerHaptic(HAPTIC_COMPLETE_MS);
      void submitIdentityPayment();
    };
    let lastShownProgress = 0;
    const tick = (now: number) => {
      if (sendHoldStartedAt.current === null) return;
      const progress = Math.min(1, (now - startedAt) / duration);
      if (progress >= 1 || progress - lastShownProgress >= 0.05) {
        lastShownProgress = progress;
        setSendHoldProgress(progress);
      }
      if (progress >= 1) {
        complete();
        return;
      }
      sendHoldFrame.current = requestAnimationFrame(tick);
    };
    sendHoldFrame.current = requestAnimationFrame(tick);
    sendHoldTimeout.current = window.setTimeout(complete, duration);
  }

  async function submitIdentityPayment() {
    if (sendingRef.current) return;
    sendingRef.current = true;
    try {
    setSendIdentityTouched(true);
    setSendAmountTouched(true);
    if (!identityToken || !address) {
      showError('Sign in required', 'Sign in and finish wallet setup first.');
      return;
    }
    if (walletActivationBlocked()) {
      setSendState('');
      return;
    }
    const trimmedIdentity = sendIdentityValue.trim();
    const isWalletTransfer = sendIdentityType === 'wallet';
    const validationError = validateIdentityValue(
      sendIdentityType,
      trimmedIdentity,
    );
    if (validationError) {
      setSendState('');
      return;
    }
    let identityValue = isWalletTransfer
      ? trimmedIdentity
      : normalizeIdentityValue(sendIdentityType, trimmedIdentity);
    if (!selectedSendBalance) {
      setSendState('');
      return;
    }
    if (!isWalletTransfer && (!config.verifierId || !vaultIdForType(sendIdentityType))) {
      showError(
        'Sending unavailable',
        'Identity payments are not configured for this network yet.',
      );
      return;
    }
    if (
      !selectedSendBalance.isNative &&
      !selectedSendBalance.issuer
    ) {
      showError(
        'Sending unavailable',
        `Sending ${selectedSendBalance.code} is not configured for this network yet.`,
      );
      return;
    }
    let tokenContractId = '';
    try {
      tokenContractId = selectedSendBalance.isNative
        ? config.xlmSacId
        : selectedSendBalance.issuer
          ? new Asset(selectedSendBalance.code, selectedSendBalance.issuer).contractId(
              networkPassphrase(),
            )
          : '';
    } catch {
      tokenContractId = '';
    }
    if (!tokenContractId) {
      showError(
        'Sending unavailable',
        `Sending ${selectedSendBalance.code} is not configured for this network yet.`,
      );
      return;
    }
    const amountError = sendAmountError(
      sendAmount,
      selectedSendBalance,
      isWalletTransfer,
      feePolicy?.transferFeeBps ?? 0,
      feePolicy !== null,
      nativeReserve,
    );
    if (amountError) {
      setSendState('');
      return;
    }
    if (!isWalletTransfer && recipientPreviewBlocking) {
      setSendState('');
      return;
    }
    let netStroops: bigint;
    let availableStroops: bigint;
    try {
      netStroops = parsePositiveAmount(sendAmount);
      availableStroops = spendableSendStroops(
        selectedSendBalance,
        nativeReserve,
        isWalletTransfer,
      );
    } catch (error) {
      showError('Invalid amount', error, 'Enter a valid amount.');
      return;
    }
    let refundWindowSeconds = 0n;
    if (!isWalletTransfer) {
      const parsedWindow = refundWindowSecondsFor(
        sendExpiryPreset,
        sendCustomExpiryDays,
      );
      if (parsedWindow === null) {
        setSendExpiryTouched(true);
        setSendAdvancedOpen(true);
        return;
      }
      refundWindowSeconds = parsedWindow;
    }
    const selectedBeneficiary = selectedBeneficiaryId
      ? beneficiaries.find((item) => item.id === selectedBeneficiaryId) ?? null
      : null;
    const finalizeSendExtras = () => {
      setLastSendIdentityType(sendIdentityType);
      if (saveBeneficiary && !saveIdentityOwner) {
        setBeneficiaries((current) => {
          const identity = { type: sendIdentityType, value: identityValue };
          const target = resolveBeneficiarySaveTarget(
            current,
            identity,
            selectedBeneficiary?.name ?? beneficiaryName,
            selectedBeneficiary?.id ?? null,
          );
          return saveBeneficiaryIdentity(
            current,
            target.target?.name ?? beneficiaryName,
            identity,
            target.target?.id ?? null,
          );
        });
      }
      setSaveBeneficiary(false);
      setBeneficiaryName('');
      setBeneficiarySearch('');
      setSelectedBeneficiaryId(null);
      setBeneficiaryMenuOpen(false);
      setExpandedBeneficiaryId(null);
      setBeneficiaryHelpOpen(false);
    };
    setSending(true);
    setAssetMenuOpen(false);
    setIdentityMenuOpen(false);
    setBeneficiaryMenuOpen(false);
    setBeneficiarySuggestionsOpen(false);
    setBeneficiaryHelpOpen(false);
    setSendState('Checking your wallet…');
    try {
      if (sendIdentityType === 'discord_oauth') {
        setSendState('Resolving Discord handle…');
        let preview: RecipientPreview;
        try {
          preview = await getRecipientPreview(
            identityToken,
            'discord_oauth',
            trimmedIdentity,
          );
        } catch {
          throw new Error(
            'Could not verify this Discord handle right now. Check your connection and try again.',
          );
        }
        if (preview.resolution === 'ambiguous') {
          const matches = preview.resolutionMatches?.length
            ? ` (${preview.resolutionMatches.join(', ')})`
            : '';
          throw new Error(
            `Multiple linked Discord accounts match this username${matches}. Enter the full handle with its discriminator.`,
          );
        }
        if (!preview.resolvedIdentity) {
          throw new Error(
            'Could not verify this Discord handle. Enter the full handle and try again.',
          );
        }
        identityValue = preview.resolvedIdentity;
      }
      const activated = await ensureAccountForTransaction(address);
      await prepareAutoTrustlines(address).catch(() => false);
      const displayAmount = formatUnits(netStroops.toString(), 7);
      setSendState(
        activated
          ? 'Wallet activated. Preparing payment…'
          : 'Preparing payment…',
      );
      if (isWalletTransfer) {
        const asset = selectedSendBalance.isNative
          ? Asset.native()
          : new Asset(selectedSendBalance.code, selectedSendBalance.issuer ?? '');
        const preparedTxXdr = await buildPaymentTransactionXdr({
          publicKey: address,
          destination: identityValue,
          asset,
          amount: displayAmount,
        });
        setSendState('Approve the payment in Privy…');
        const transaction = TransactionBuilder.fromXDR(
          preparedTxXdr,
          networkPassphrase(),
        ) as Transaction;
        await authorizeTransaction(transaction, address);
        setSendState('Submitting payment…');
        const txHash = await submitClassicPayment(transaction.toXDR());
        const optimistic: WalletActivity = {
          deposit_id: `pending-${txHash}`,
          identity_hash: '',
          identity_type: 'wallet',
          vault_address: '',
          verifier_address: '',
          funder_address: address,
          refunder_address: null,
          token_address: tokenContractId,
          token_symbol: selectedSendBalance.code,
          token_decimals: 7,
          amount: netStroops.toString(),
          fee_bps: 0,
          fee_amount: '0',
          net_amount: netStroops.toString(),
          funded_at: Math.floor(Date.now() / 1000).toString(),
          refund_window: '0',
          consumed: true,
          status: 'settled',
          claimable: false,
          direction: 'sent',
          reference: txHash,
          kind: 'transfer',
          counterparty_address: identityValue,
        };
        setSentCredentials((current) => ({
          ...current,
          [txHash]: { type: 'wallet', value: identityValue },
        }));
        setActivity((current) =>
          [optimistic, ...current.filter((item) => item.deposit_id !== optimistic.deposit_id)].sort(
            (a, b) => Number(b.funded_at) - Number(a.funded_at),
          ),
        );
        setSendSuccess({
          amount: displayAmount,
          fee: null,
          total: displayAmount,
          symbol: selectedSendBalance.code,
          identityType: 'wallet',
          identityValue,
          txHash,
        });
        setSending(false);
        setSendState('');
        setPrefillNotice('');
        setSendIdentityValue('');
        setSendAmount('');
        setSendIdentityTouched(false);
        setSendAmountTouched(false);
        setSendExpiryTouched(false);
        setSendAdvancedOpen(false);
        setRecipientPreview(null);
        setAssetMenuOpen(false);
        setIdentityMenuOpen(false);
        setBeneficiarySuggestionsOpen(false);
        finalizeSendExtras();
        try {
          await refreshWallet(identityToken);
        } catch {
          // The optimistic entry stays visible until the indexer catches up.
        }
        scheduleActivityRefresh(identityToken);
        return;
      }
      const activeFees = feePolicy ?? (await ensureFeePolicy(identityToken));
      if (!activeFees) {
        throw new Error('Fee quote is unavailable right now. Please try again.');
      }
      const grossStroops = grossForNetAmount(
        netStroops,
        activeFees.transferFeeBps,
      );
      if (grossStroops > availableStroops) {
        throw new Error(
          selectedSendBalance.isNative
            ? `Amount plus the ${formatFeeBps(activeFees.transferFeeBps)} fee exceeds your spendable XLM balance. A small XLM reserve is kept for network fees.`
            : `Amount plus the ${formatFeeBps(activeFees.transferFeeBps)} fee exceeds your available ${selectedSendBalance.code} balance.`,
        );
      }
      const feeStroops = grossStroops - netStroops;
      const reference = randomReference();
      const referenceHex = toHex(reference);
      const vaultAddress = vaultIdForType(sendIdentityType);
      if (!vaultAddress || !config.verifierId) {
        throw new Error('Identity payments are not configured for this network yet.');
      }
      const args = buildFundArgs({
        funder: address,
        token: tokenContractId,
        identityType: sendIdentityType,
        identityValue,
        verifier: config.verifierId,
        amountStroops: grossStroops,
        refundWindowSeconds,
        reference,
      });
      const { preparedTxXdr } = await simulateContractCall({
        publicKey: address,
        contractId: vaultAddress,
        method: 'fund',
        args,
      });
      const transaction = TransactionBuilder.fromXDR(
        preparedTxXdr,
        networkPassphrase(),
      ) as Transaction;
      await authorizeTransaction(transaction, address);
      const result = await sendSignedTransaction(transaction.toXDR());
      const displayFee =
        feeStroops > 0n ? formatUnits(feeStroops.toString(), 7) : null;
      const totalDisplay = formatUnits(grossStroops.toString(), 7);
      const optimistic: WalletActivity = {
        deposit_id: `pending-${result.txHash}`,
        identity_hash: '',
        identity_type: sendIdentityType,
        vault_address: vaultAddress,
        verifier_address: config.verifierId,
        funder_address: address,
        refunder_address: null,
        token_address: tokenContractId,
        token_symbol: selectedSendBalance.code,
        token_decimals: 7,
        amount: grossStroops.toString(),
        fee_bps: activeFees.transferFeeBps,
        fee_amount: feeStroops.toString(),
        net_amount: netStroops.toString(),
        funded_at: Math.floor(Date.now() / 1000).toString(),
        refund_window: refundWindowSeconds.toString(),
        consumed: false,
        status: 'funded',
        claimable: false,
        direction: 'sent',
        reference: referenceHex,
        kind: 'deposit',
        counterparty_address: null,
        tx_hash: result.txHash,
      };
      const sentCredential: StoredCredential = {
        type: sendIdentityType,
        value: identityValue,
      };
      let identityHash = '';
      try {
        identityHash = await identityHashHex(sendIdentityType, identityValue);
      } catch {
        // The reference key still resolves the credential.
      }
      setSentCredentials((current) => {
        const next: Record<string, StoredCredential> = {
          ...current,
          [referenceHex]: sentCredential,
        };
        if (identityHash) {
          next[
            `${SENT_CREDENTIAL_HASH_PREFIX}${normalizeCredentialLookupKey(identityHash)}`
          ] = sentCredential;
        }
        if (result.txHash) {
          next[
            `${SENT_CREDENTIAL_TX_PREFIX}${normalizeCredentialLookupKey(result.txHash)}`
          ] = sentCredential;
        }
        return next;
      });
      setActivity((current) =>
        [optimistic, ...current.filter((item) => item.deposit_id !== optimistic.deposit_id)].sort(
          (a, b) => Number(b.funded_at) - Number(a.funded_at),
        ),
      );
      setSendSuccess({
        amount: displayAmount,
        fee: displayFee,
        total: totalDisplay,
        symbol: selectedSendBalance.code,
        identityType: sendIdentityType,
        identityValue,
        txHash: result.txHash,
      });
      setSending(false);
      setSendState('');
      setPrefillNotice('');
      setSendIdentityValue('');
      setSendAmount('');
      setSendIdentityTouched(false);
      setSendAmountTouched(false);
      setSendExpiryTouched(false);
      setSendAdvancedOpen(false);
      setRecipientPreview(null);
      setAssetMenuOpen(false);
      setIdentityMenuOpen(false);
      setBeneficiarySuggestionsOpen(false);
      finalizeSendExtras();
      try {
        await refreshWallet(identityToken);
      } catch {
        // The optimistic entry stays visible until the indexer catches up.
      }
      scheduleActivityRefresh(identityToken);
    } catch (error) {
      setSendState('');
      showError('Payment could not be sent', error, 'Payment could not be sent.');
    } finally {
      setSending(false);
    }
    } finally {
      sendingRef.current = false;
    }
  }

  const paymentLinkPending = Boolean(pendingLaunchLink?.payment);

  useEffect(() => {
    if (!ready || authenticated) return;
    if (!pendingLaunchLink?.payment) return;
    if (autoAuthPaymentLinkAttempted.current) return;
    autoAuthPaymentLinkAttempted.current = true;
    continueWithPrivyLogin();
    // Auto-trigger only once per pending payment link; manual retry stays available.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, authenticated, pendingLaunchLink]);

  const paymentLinkAutoStarting = Boolean(
    ready && !authenticated && paymentLinkPending && privyModalOpen,
  );

  if (!ready) {
    return (
      <StatusScreen
        message="Opening Fliud"
        detail="Preparing your secure wallet session."
      />
    );
  }

  if (authenticated && !sessionCheckComplete) {
    return (
      <StatusScreen
        message="Checking your session"
        detail="Verifying your auto-lock window."
      />
    );
  }

  if (paymentLinkAutoStarting) {
    return (
      <StatusScreen
        message="Continuing your payment"
        detail="Complete secure sign-in to review and send your payment."
      />
    );
  }

  if (idleLocked) {
    if (authenticated) {
      return (
        <StatusScreen
          message="Locking wallet"
          detail="Signing you out securely."
        />
      );
    }
    const lockNotice = paymentLinkPending
      ? `Your session expired after ${formatIdleLockDuration(idleLockMinutes)} of inactivity. Sign in again to continue your payment.`
      : `For your security, you were signed out after ${formatIdleLockDuration(idleLockMinutes)} of inactivity. Sign in again to continue.`;
    return (
      <LoginScreen
        login={continueWithPrivyLogin}
        notice={lockNotice}
        busy={loginStarting}
      />
    );
  }

  if (!authenticated || signingOut) {
    return (
      <LoginScreen
        login={continueWithPrivyLogin}
        notice={paymentLinkPending ? 'Sign in to continue your payment.' : undefined}
        busy={loginStarting}
      />
    );
  }

  if (!address) {
    if (walletError) {
      return (
        <main className="status-screen">
          <div className="status-card">
            <span className="status-icon"><Icon name="wallet" size={24} /></span>
            <p className="overline">WALLET SETUP</p>
            <h1>We couldn&apos;t finish setup</h1>
            <p>{walletError}</p>
            <button
              className="btn btn-primary btn-block"
              onClick={() => void provisionStellarWallet()}
              disabled={creatingWallet}
            >
              {creatingWallet ? 'Trying again…' : 'Try again'}
            </button>
            <button
              className="btn btn-ghost btn-block"
              onClick={handleSignOut}
              disabled={signingOut}
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
          </div>
        </main>
      );
    }
    return (
      <StatusScreen
        message={
          provisioningStatus?.message ??
          (profileLoaded ? 'Creating your wallet…' : 'Loading your wallet…')
        }
        detail={
          provisioningStatus?.detail ??
          (profileLoaded
            ? 'Your wallet is generated automatically and secured by Privy.'
            : 'Connecting to your account.')
        }
      />
    );
  }

  const rawName =
    profileIdentity.name ??
    user?.email?.address ??
    user?.phone?.number ??
    linkedIdentities[0]?.value
      ? displayIdentityValue(linkedIdentities[0].type, linkedIdentities[0].value)
      : 'Wallet';
  const profileInitial =
    profileIdentity.initials || initialsFromName(rawName) || 'H';
  const pendingInboxCount = inboxCounts.unclaimed;
  const expiredInboxCount = inboxCounts.windowEnded;
  const inboxPageCount = Math.max(1, inboxPagination.pageCount);
  const inboxCurrentPage = inboxPagination.page;
  const inboxRangeStart =
    inbox.length > 0
      ? (inboxCurrentPage - 1) * inboxPagination.pageSize + 1
      : 0;
  const inboxRangeEnd = inboxRangeStart + inbox.length - 1;
  const claimAllGroups = feePolicy
    ? groupClaimFees(claimAllTargets, feePolicy.bulkClaimFeeBps)
    : [];
  const mainnetNeedsFunding =
    config.stellarNetwork === 'public' &&
    ready &&
    authenticated &&
    balancesLoaded &&
    !balancesLoading &&
    Boolean(address) &&
    !accountExists &&
    !walletError &&
    !creatingWallet;
  const backgroundSetupStatus = creatingWallet ? provisioningStatus : null;
  const setupInProgress = backgroundSetupStatus !== null;
  const activationBlocksActions = mainnetNeedsFunding || setupInProgress;
  const activationBlockedTitle = setupInProgress
    ? 'Your account is still activating. Try again in a moment.'
    : 'Activate your wallet with a small XLM balance first.';
  const activeActionLabels: string[] = [];
  if (claimAllPreparing) activeActionLabels.push('Preparing Claim all');
  if (claimingId === 'all') activeActionLabels.push('Claiming all payments');
  else if (claimingId !== null) activeActionLabels.push('Claiming payment');
  if (refundingId !== null) activeActionLabels.push('Refunding payment');
  if (sending) activeActionLabels.push('Sending payment');
  if (unlinkingKey !== null) activeActionLabels.push('Unlinking account');
  const activeActionDetail =
    activeActionLabels.length === 1 && sending && sendState
      ? sendState
      : activeActionLabels.join(' · ');
  const refundableActivity = activity.filter((item) =>
    activityIsRefundable(item, address),
  );
  const portfolioDirectionOptions: Array<
    ['all' | 'sent' | 'received' | 'refundable', string]
  > = [
    ['all', 'All'],
    ['received', 'Received'],
    ['sent', 'Sent'],
    [
      'refundable',
      refundableActivity.length
        ? `Refundable (${refundableActivity.length})`
        : 'Refundable',
    ],
  ];
  const activityTokens = Array.from(
    new Map(activity.map((item) => [item.token_address, assetSymbol(item)])).entries(),
  ).map(([address, symbol]) => ({ address, symbol }));
  const portfolioFiltered = activity.filter((item) => {
    if (portfolioDirection === 'refundable') {
      if (!activityIsRefundable(item, address)) return false;
    } else if (
      portfolioDirection !== 'all' &&
      item.direction !== portfolioDirection
    ) {
      return false;
    }
    if (portfolioToken !== 'all' && item.token_address !== portfolioToken) {
      return false;
    }
    const fundedMs = Number(item.funded_at) * 1000;
    if (portfolioDatePreset === 'custom') {
      if (portfolioFromDate) {
        const [year, month, day] = portfolioFromDate.split('-').map(Number);
        if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
          const fromMs = new Date(year, month - 1, day, 0, 0, 0, 0).getTime();
          if (fundedMs < fromMs) return false;
        }
      }
      if (portfolioToDate) {
        const [year, month, day] = portfolioToDate.split('-').map(Number);
        if (Number.isFinite(year) && Number.isFinite(month) && Number.isFinite(day)) {
          const toMs = new Date(year, month - 1, day, 23, 59, 59, 999).getTime();
          if (fundedMs > toMs) return false;
        }
      }
    } else if (portfolioDatePreset !== 'all') {
      const days = portfolioDatePreset === '7d' ? 7 : portfolioDatePreset === '30d' ? 30 : 90;
      const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
      if (fundedMs < cutoff) return false;
    }
    return true;
  });
  const portfolioPageCount = Math.max(
    1,
    Math.ceil(portfolioFiltered.length / PORTFOLIO_PAGE_SIZE),
  );
  const portfolioCurrentPage = Math.min(portfolioPage, portfolioPageCount);
  const portfolioPageStart = (portfolioCurrentPage - 1) * PORTFOLIO_PAGE_SIZE;
  const portfolioPageItems = portfolioFiltered.slice(
    portfolioPageStart,
    portfolioPageStart + PORTFOLIO_PAGE_SIZE,
  );
  const portfolioRangeStart = portfolioFiltered.length ? portfolioPageStart + 1 : 0;
  const portfolioRangeEnd = portfolioPageStart + portfolioPageItems.length;

  function buildStatementData(): StatementData {
    const statementItems: WalletActivity[] = [];
    const seen = new Set<string>();
    for (const item of portfolioFiltered) {
      if (item.kind === 'claim') continue;
      const key = `${item.direction}:${item.kind ?? 'deposit'}:${item.deposit_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      statementItems.push(item);
    }

    const rows: StatementDocumentRow[] = statementItems.map((item) => {
      const decimals = item.token_decimals ?? 7;
      const credential = resolveActivityCredential(
        item,
        sentCredentials,
        linkedIdentityHashes,
      );
      const type = credential?.type ?? activityIdentityType(item);
      const isSent = item.direction === 'sent';
      const netAmount = formatUnits(activityDisplayAmount(item), decimals);
      const feeAmount =
        isSent && item.fee_amount && item.fee_amount !== '0'
          ? formatUnits(item.fee_amount, decimals)
          : '';
      const totalAmount =
        isSent &&
        item.kind !== 'transfer' &&
        item.amount &&
        item.amount !== activityDisplayAmount(item)
          ? formatUnits(item.amount, decimals)
          : netAmount;
      const fundedAt = Number(item.funded_at);
      return {
        date: Number.isFinite(fundedAt)
          ? new Date(fundedAt * 1000).toISOString()
          : '',
        direction: isSent ? 'Sent' : 'Received',
        kind:
          item.kind === 'transfer'
            ? 'Direct transfer'
            : item.kind === 'refund'
              ? 'Refund'
              : 'Identity payment',
        asset: assetSymbol(item),
        amount: netAmount,
        fee: feeAmount,
        total: totalAmount,
        status: activityStatus(item, address),
        identityType: type ? displayIdentity(type) : '',
        credential: credential ? credential.value : '',
        txHash: activityTxHash(item),
        depositId:
          item.kind === 'transfer'
            ? ''
            : item.deposit_id.replace(/^(?:claim|refund)-/, ''),
      };
    });

    const totals = new Map<
      string,
      { asset: string; decimals: number; sent: bigint; received: bigint }
    >();
    for (const item of statementItems) {
      const symbol = assetSymbol(item);
      const decimals = Math.max(0, Math.min(18, item.token_decimals ?? 7));
      const key = `${symbol}:${decimals}`;
      const entry =
        totals.get(key) ?? { asset: symbol, decimals, sent: 0n, received: 0n };
      let rawAmount = 0n;
      try {
        rawAmount = BigInt(activityDisplayAmount(item));
      } catch {
        continue;
      }
      if (item.direction === 'sent') entry.sent += rawAmount;
      else entry.received += rawAmount;
      totals.set(key, entry);
    }
    const summary: StatementSummaryRow[] = Array.from(totals.values()).map(
      (entry) => ({
        asset: entry.asset,
        sent: formatUnits(entry.sent.toString(), entry.decimals),
        received: formatUnits(entry.received.toString(), entry.decimals),
      }),
    );

    const filters: string[] = [];
    filters.push(
      portfolioDirection === 'all'
        ? 'All directions'
        : portfolioDirection === 'sent'
          ? 'Sent only'
          : portfolioDirection === 'received'
            ? 'Received only'
            : 'Refundable only',
    );
    filters.push(
      portfolioToken === 'all'
        ? 'All assets'
        : activityTokens.find((token) => token.address === portfolioToken)?.symbol ??
            'Selected asset',
    );
    if (portfolioDatePreset === 'all') {
      filters.push('All time');
    } else if (portfolioDatePreset === 'custom') {
      filters.push(
        `${portfolioFromDate || 'start'} to ${portfolioToDate || 'today'}`,
      );
    } else {
      filters.push(
        portfolioDatePreset === '7d'
          ? 'Last 7 days'
          : portfolioDatePreset === '30d'
            ? 'Last 30 days'
            : 'Last 90 days',
      );
    }

    return {
      walletAddress: address ?? '',
      filterSummary: filters.join(' · '),
      generatedAt: new Date(),
      rows,
      summary,
    };
  }

  const hasStatementRows = portfolioFiltered.some((item) => item.kind !== 'claim');

  function exportStatementCsv() {
    if (exportStatementRef.current) return;
    exportStatementRef.current = true;
    setStatementExporting('csv');
    try {
      const data = buildStatementData();
      const stamp = data.generatedAt.toISOString().slice(0, 10);
      downloadStatementCsv(data, `fliud-statement-${stamp}.csv`);
      setStatementMenuOpen(false);
    } finally {
      exportStatementRef.current = false;
      setStatementExporting(null);
    }
  }

  async function exportStatementPdf() {
    if (exportStatementRef.current) return;
    exportStatementRef.current = true;
    setStatementExporting('pdf');
    try {
      const data = buildStatementData();
      const stamp = data.generatedAt.toISOString().slice(0, 10);
      await downloadStatementPdf(
        data,
        `fliud-statement-${stamp}.pdf`,
        statementPassword.trim() || undefined,
      );
      setStatementPassword('');
      setStatementMenuOpen(false);
    } catch (error) {
      showError(
        'Statement could not be created',
        error,
        'Could not create the PDF statement. Please try again.',
      );
    } finally {
      exportStatementRef.current = false;
      setStatementExporting(null);
    }
  }
  const displayBalances = withDefaultAssetBalances(balances);
  const totalDisplay = hideBalances
    ? HIDDEN_AMOUNT
    : !balances.length
      ? '$0.00'
      : hasUnpricedBalances && totalUsd === 0
        ? 'N/A'
        : `${hasUnpricedBalances ? '~' : ''}${formatUsd(totalUsd)}`;
  const balanceDisplay = hideBalances
    ? HIDDEN_AMOUNT
    : balancesLoading && !balances.length
      ? '...'
      : totalDisplay;
  const showPriceLoader =
    pricesPending && balances.some((balance) => balance.priceUsd === null);
  const balanceSizeClass =
    balanceDisplay.length > 18
      ? ' is-xlong'
      : balanceDisplay.length > 15
        ? ' is-long'
        : '';
  const sendAmountNumber = Number(sendAmount);
  const selectedSendPrice = selectedSendBalance?.priceUsd ?? null;
  const sendUsdValue =
    selectedSendPrice !== null && Number.isFinite(sendAmountNumber) && sendAmountNumber > 0
      ? sendAmountNumber * selectedSendPrice
      : null;
  const isDirectWalletSend = sendIdentityType === 'wallet';
  const selectedBeneficiary = selectedBeneficiaryId
    ? beneficiaries.find((item) => item.id === selectedBeneficiaryId) ?? null
    : null;
  const beneficiarySearchActive = beneficiarySearch.trim() !== '';
  const visibleBeneficiaries = beneficiarySearchActive
    ? beneficiaries.filter((item) => beneficiaryMatchesSearch(item, beneficiarySearch))
    : beneficiaries;
  let beneficiarySaveIdentity: BeneficiaryIdentity | null = null;
  const selfRecipientWarning = sendRecipientIsSelf
    ? isDirectWalletSend
      ? "You're sending to your own wallet address. This will be a self-transfer."
      : "You're sending to an identity linked to your account. This will be a self-payment."
    : null;
  const recentRecipients = mergeRecentRecipients(
    vaultRecentRecipients,
    recentRecipientsFromActivity(
      activity,
      sentCredentials,
      linkedIdentityHashes,
    ),
  );
  const recipientSuggestions =
    beneficiarySuggestionsOpen && trimmedSendIdentityValue && !sending
      ? buildRecipientSuggestions(
          beneficiaries,
          recentRecipients,
          trimmedSendIdentityValue,
        )
      : [];
  if (
    trimmedSendIdentityValue &&
    !validateIdentityValue(sendIdentityType, trimmedSendIdentityValue)
  ) {
    let value =
      sendIdentityType === 'wallet'
        ? trimmedSendIdentityValue
        : normalizeIdentityValue(sendIdentityType, trimmedSendIdentityValue);
    if (sendIdentityType === 'discord_oauth') {
      const resolved = recipientPreview?.resolvedIdentity?.trim() ?? '';
      const inputLower = trimmedSendIdentityValue.toLowerCase();
      const resolvedLower = resolved.toLowerCase();
      const matchesPreview =
        resolvedLower !== '' &&
        (inputLower.includes('#')
          ? resolvedLower === inputLower
          : resolvedLower === inputLower || resolvedLower.startsWith(`${inputLower}#`));
      value = matchesPreview
        ? resolved
        : normalizeIdentityValue('discord_oauth', trimmedSendIdentityValue);
    }
    beneficiarySaveIdentity = { type: sendIdentityType, value };
  }
  const beneficiarySaveTarget = resolveBeneficiarySaveTarget(
    beneficiaries,
    beneficiarySaveIdentity,
    beneficiaryName,
    selectedBeneficiaryId,
  );
  const saveTarget = beneficiarySaveTarget.target;
  const saveIdentityOwner = beneficiarySaveTarget.identityOwner;
  const saveTargetAlreadyHasIdentity = Boolean(
    saveTarget &&
      beneficiarySaveIdentity &&
      beneficiaryContainsIdentity(saveTarget, beneficiarySaveIdentity),
  );
  const saveTargetTone: StatusTone | null = saveTargetAlreadyHasIdentity
    ? 'success'
    : beneficiarySaveTarget.reason === 'name'
      ? 'success'
      : null;
  const recipientPreviewKey =
    !isDirectWalletSend && !sendRecipientIsSelf && recipientPreview
      ? recipientConfirmationKey(
          sendIdentityType,
          sendIdentityType === 'discord_oauth' &&
            recipientPreview.resolvedIdentity
            ? recipientPreview.resolvedIdentity
            : trimmedSendIdentityValue,
        )
      : null;
  const recipientPreviewIsConfirmed = Boolean(
    recipientPreviewKey &&
      (confirmedRecipientKeys.includes(recipientPreviewKey) || saveIdentityOwner),
  );
  const recipientPreviewNeedsConfirmation = Boolean(
    recipientPreview &&
      !sendRecipientIsSelf &&
      recipientPreview.status === 'warning' &&
      recipientPreview.resolution !== 'ambiguous' &&
      recipientPreviewKey,
  );
  const recipientPreviewAwaitingConfirmation =
    recipientPreviewNeedsConfirmation && !recipientPreviewIsConfirmed;
  const recipientIdentityValid =
    trimmedSendIdentityValue !== '' &&
    validateIdentityValue(sendIdentityType, trimmedSendIdentityValue) === null;
  const recipientPreviewBlocking =
    !isDirectWalletSend &&
    !sendRecipientIsSelf &&
    recipientIdentityValid &&
    (recipientPreviewLoading || recipientPreviewAwaitingConfirmation);
  let sendNetStroops = 0n;
  try {
    if (sendAmount.trim()) sendNetStroops = parsePositiveAmount(sendAmount);
  } catch {
    sendNetStroops = 0n;
  }
  const sendFeeBps = isDirectWalletSend ? 0 : (feePolicy?.transferFeeBps ?? 0);
  const sendGrossStroops =
    sendNetStroops > 0n
      ? isDirectWalletSend
        ? sendNetStroops
        : grossForNetAmount(sendNetStroops, sendFeeBps)
      : 0n;
  const sendFeeStroops =
    sendGrossStroops > sendNetStroops
      ? sendGrossStroops - sendNetStroops
      : 0n;
  let selectedSendSpendableStroops = 0n;
  try {
    if (selectedSendBalance) {
      selectedSendSpendableStroops = spendableSendStroops(
        selectedSendBalance,
        nativeReserve,
        isDirectWalletSend,
      );
    }
  } catch {
    selectedSendSpendableStroops = 0n;
  }
  const maxSendableNetStroops = maxNetForGrossAmount(
    selectedSendSpendableStroops,
    sendFeeBps,
  );
  const maxSendDisabled = sending || applyingMax || !selectedSendBalance || maxSendableNetStroops <= 0n;
  const identityValidationError = sendIdentityTouched
    ? validateIdentityValue(sendIdentityType, sendIdentityValue)
    : null;
  const sendAmountCheck = sendAmountError(
    sendAmount,
    selectedSendBalance,
    isDirectWalletSend,
    feePolicy?.transferFeeBps ?? 0,
    feePolicy !== null,
    nativeReserve,
  );
  const sendAmountValidationError = sendAmountTouched ? sendAmountCheck : null;
  let sendAmountUsesAlmostAllBalance = false;
  if (
    selectedSendBalance &&
    sendNetStroops > 0n &&
    !sendAmountCheck &&
    (isDirectWalletSend || feePolicy !== null)
  ) {
    if (sendGrossStroops <= selectedSendSpendableStroops) {
      const remainingStroops =
        selectedSendSpendableStroops - sendGrossStroops;
      sendAmountUsesAlmostAllBalance =
        remainingStroops * 20n <= selectedSendSpendableStroops;
    }
  }
  const portfolioGrouped = groupActivitiesByDay(portfolioPageItems);
  const sendRefundWindowSeconds = refundWindowSecondsFor(
    sendExpiryPreset,
    sendCustomExpiryDays,
  );
  const sendRefundExpiryDate =
    sendRefundWindowSeconds !== null
      ? new Date(Date.now() + Number(sendRefundWindowSeconds) * 1000)
      : null;
  const sendExpiryError =
    sendExpiryTouched && !isDirectWalletSend && sendRefundWindowSeconds === null
      ? 'Choose a claim window between 1 day and 30 days.'
      : null;
  function runLinkAction(
    type: string,
    label: string,
    action: () => void | Promise<unknown>,
  ) {
    if (linkLockRef.current) return;
    linkCleanupRef.current?.();
    linkLockRef.current = true;
    linkOpenedModalRef.current = false;
    setLinkingType(type);
    const startedHref = window.location.href;
    const navigationTarget = (window as Window & { navigation?: EventTarget }).navigation;
    let settled = false;

    function cleanup() {
      if (linkCheckTimer.current !== null) {
        window.clearTimeout(linkCheckTimer.current);
        linkCheckTimer.current = null;
      }
      window.removeEventListener('pagehide', handleLeave);
      window.removeEventListener('beforeunload', handleLeave);
      window.removeEventListener('blur', handleLeave);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pageshow', handlePersistedReturn);
      navigationTarget?.removeEventListener('navigate', handleLeave);
    }

    function cancel() {
      settled = true;
      cleanup();
      if (linkCleanupRef.current === cancel) linkCleanupRef.current = null;
    }

    function release() {
      if (settled) return;
      settled = true;
      cleanup();
      if (linkCleanupRef.current === cancel) linkCleanupRef.current = null;
      linkLockRef.current = false;
      setLinkingType(null);
    }

    function fail(error: unknown) {
      if (settled) return;
      settled = true;
      cleanup();
      if (linkCleanupRef.current === cancel) linkCleanupRef.current = null;
      linkLockRef.current = false;
      setLinkingType(null);
      showError(
        `Could not link ${label}`,
        error,
        `${label} is not available right now. Enable ${label} in the Privy dashboard, then try again.`,
      );
    }

    function handleLeave() {
      release();
    }

    function handleVisibilityChange() {
      if (document.visibilityState === 'hidden') release();
    }

    function handlePersistedReturn(event: PageTransitionEvent) {
      if (event.persisted) release();
    }

    window.addEventListener('pagehide', handleLeave);
    window.addEventListener('beforeunload', handleLeave);
    window.addEventListener('blur', handleLeave);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pageshow', handlePersistedReturn);
    navigationTarget?.addEventListener('navigate', handleLeave);
    linkCleanupRef.current = cancel;

    let result: void | Promise<unknown>;
    try {
      result = action();
    } catch (error) {
      fail(error);
      return;
    }

    Promise.resolve(result)
      .then(() => {
        if (settled) return;
        if (linkCheckTimer.current !== null) {
          window.clearTimeout(linkCheckTimer.current);
        }
        linkCheckTimer.current = window.setTimeout(() => {
          linkCheckTimer.current = null;
          if (settled) return;
          if (
            window.location.href !== startedHref ||
            document.visibilityState !== 'visible' ||
            privyModalOpenRef.current ||
            linkOpenedModalRef.current
          ) {
            release();
            return;
          }
          fail(
            `${label} sign-in is not configured in the Privy dashboard yet, or the sign-in window was blocked. Enable ${label}, then try again.`,
          );
        }, 2000);
      })
      .catch(fail);
  }
  function linkTelegramAccount() {
    return (async () => {
      try {
        await linkTelegram();
      } catch {
        await linkOAuth({ provider: 'telegram' });
      }
    })();
  }
  const allLinkActions: Array<{
    type: string;
    action: () => void | Promise<unknown>;
    label: string;
  }> = [
    { type: 'email', action: linkEmail, label: 'Email' },
    { type: 'phone', action: linkPhone, label: 'Phone' },
    { type: 'google_oauth', action: linkGoogle, label: 'Google' },
    { type: 'twitter_oauth', action: linkTwitter, label: 'X / Twitter' },
    { type: 'discord_oauth', action: linkDiscord, label: 'Discord' },
    { type: 'github_oauth', action: linkGithub, label: 'GitHub' },
    { type: 'linkedin_oauth', action: linkLinkedIn, label: 'LinkedIn' },
    { type: 'apple_oauth', action: linkApple, label: 'Apple' },
    { type: 'telegram', action: linkTelegramAccount, label: 'Telegram' },
    { type: 'tiktok_oauth', action: linkTiktok, label: 'TikTok' },
    { type: 'instagram_oauth', action: linkInstagram, label: 'Instagram' },
    { type: 'farcaster', action: linkFarcaster, label: 'Farcaster' },
  ];
  const linkActions = allLinkActions.filter(
    ({ type }) => !currentAccountTypes.has(type),
  );
  const accountLinks: AddressCopyLinkAction[] = allLinkActions.map(
    ({ type, label, action }) => ({
      type,
      label,
      linked: currentAccountTypes.has(type),
      onLink: () => runLinkAction(type, label, action),
    }),
  );
  const linkedIdentityTypes = new Set(linkedIdentities.map((identity) => identity.type));
  const receiveLinkActions = accountLinks.filter(
    (item) => !item.linked && !linkedIdentityTypes.has(item.type),
  );
  const actionIsRefund = actionSuccess?.mode === 'refund';
  const pendingRefundCredential = pendingRefund
    ? resolveActivityCredential(pendingRefund, sentCredentials, linkedIdentityHashes)
    : null;
  const pendingRefundType =
    pendingRefundCredential?.type ??
    (pendingRefund ? activityIdentityType(pendingRefund) : null) ??
    'wallet';
  const pendingRefundIdentityValue =
    pendingRefundCredential && pendingRefundType !== 'wallet'
      ? shortCredentialValue(
          pendingRefundCredential.type,
          pendingRefundCredential.value,
        )
      : '';
  const pendingRefundSymbol = pendingRefund ? assetSymbol(pendingRefund) : '';
  const pendingRefundAmount = pendingRefund
    ? formatUnits(
        activityDisplayAmount(pendingRefund),
        pendingRefund.token_decimals ?? 7,
      )
    : '';

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <button
          className="brand brand-button"
          onClick={() => setSection('home')}
          aria-label="Go to home"
        >
          <span className="brand-mark"><img src="/fliud-logo.png?v=2" alt="" width={34} height={34} /></span>
          <span className="brand-name">fliud<span>.</span></span>
        </button>
        <nav className="side-nav" aria-label="Wallet navigation">
          {NAV_ITEMS.map((item) => (
            <button
              key={item.id}
              className={`nav-item ${section === item.id ? 'active' : ''}`}
              onClick={() => setSection(item.id)}
              aria-current={section === item.id ? 'page' : undefined}
            >
              <span className="nav-icon">
                <NavIcon name={item.icon} size={21} />
                {item.id === 'inbox' && pendingInboxCount > 0 ? (
                  <span className="nav-badge">
                    {pendingInboxCount > 9 ? '9+' : pendingInboxCount}
                  </span>
                ) : null}
              </span>
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-footer">
          <button
            className="account-card"
            onClick={() => setSection('profile')}
            aria-label="Open profile"
          >
            <IdentityStackAvatar
              identities={profileIdentities}
              fallback={profileInitial}
            />
            <span className="account-copy">
              <strong>{rawName}</strong>
              <small>{shortAddress(address)}</small>
            </span>
            <Icon name="chevron" size={16} />
          </button>
        </div>
      </aside>

      <div className="app-main">
        <header className="mobile-topbar">
          <button
            className="brand brand-button"
            onClick={() => setSection('home')}
            aria-label="Go to home"
          >
            <span className="brand-mark"><img src="/fliud-logo.png?v=2" alt="" width={34} height={34} /></span>
            <span className="brand-name">fliud<span>.</span></span>
          </button>
          <div className="mobile-top-right">
            <button
              className="avatar avatar-button"
              onClick={() => setSection('profile')}
              aria-label="Open profile"
            >
              {profileInitial}
            </button>
          </div>
        </header>

        <main className="page">
          {backgroundSetupStatus ? (
            <div
              className="account-activation-progress"
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              <span className="account-activation-spinner" aria-hidden="true" />
              <span className="account-activation-copy">
                <strong>{backgroundSetupStatus.message}</strong>
                <small>{backgroundSetupStatus.detail}</small>
              </span>
            </div>
          ) : null}

          {message ? (
            <div className="banner" role="status">
              <span>{message}</span>
              <button onClick={() => setMessage('')} aria-label="Dismiss message">×</button>
            </div>
          ) : null}

          {mainnetNeedsFunding && !fundingNoticeAddress ? (
            <div className="banner funding-banner" role="status">
              <span>
                Your wallet isn&apos;t activated yet. Add XLM to activate it before
                sending or claiming.
              </span>
              <button
                type="button"
                className="funding-banner-action"
                onClick={openFundingNotice}
              >
                Fund wallet
              </button>
            </div>
          ) : null}

          {section === 'home' ? (
            <section className="view">
              <div className="balance-card">
                <div className="balance-card-head">
                  <span className="balance-caption">Balance</span>
                </div>
                <button
                  type="button"
                  className={`balance-total${balanceSizeClass}`}
                  onClick={toggleHideBalances}
                  aria-label={hideBalances ? 'Show balances' : 'Hide balances'}
                  title={hideBalances ? 'Show balances' : 'Hide balances'}
                >
                  {balanceDisplay}
                </button>
                <div className="balance-footer">
                  <AddressCopyMenu
                    address={address}
                    identities={profileIdentities}
                    copied={copied}
                    onCopy={copyText}
                    variant="balance"
                    accountLinks={accountLinks}
                    linkingType={linkingType}
                    holdOpen={privyModalOpen}
                  />
                </div>
              </div>

              <div className="action-grid">
                <button className="action-button" onClick={() => setSection('send')}>
                  <span className="action-icon"><Icon name="send" size={19} /></span>
                  <span>Send</span>
                </button>
                <button className="action-button" onClick={() => setSection('receive')}>
                  <span className="action-icon"><Icon name="receive" size={19} /></span>
                  <span>Receive</span>
                </button>
                <button className="action-button" onClick={() => setSection('inbox')}>
                  <span className="action-icon">
                    <Icon name="inbox" size={19} />
                    {pendingInboxCount > 0 ? (
                      <span className="action-dot" aria-label={`${pendingInboxCount} pending`} />
                    ) : null}
                  </span>
                  <span>Inbox</span>
                </button>
                <button className="action-button" disabled title="Swap is coming soon">
                  <span className="action-icon"><Icon name="swap" size={19} /></span>
                  <span>Swap</span>
                </button>
              </div>

              {expiredInboxCount || refundableActivity.length ? (
                <div className="home-callouts">
                  {expiredInboxCount ? (
                    <div className="refund-callout" role="status">
                      <div className="refund-callout-copy">
                        <strong>
                          {expiredInboxCount}{' '}
                          {expiredInboxCount === 1
                            ? 'payment is past its refund window'
                            : 'payments are past their refund window'}
                        </strong>
                        <small>
                          You can still claim{' '}
                          {expiredInboxCount === 1 ? 'it' : 'them'}, but the
                          sender can now refund unclaimed funds. Claim soon in your
                          Inbox.
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setInboxFilter('window-ended');
                          setInboxPage(1);
                          setSection('inbox');
                          window.scrollTo({ top: 0, behavior: 'smooth' });
                        }}
                      >
                        Claim in Inbox
                      </button>
                    </div>
                  ) : null}
                  {refundableActivity.length ? (
                    <div className="refund-callout" role="status">
                      <div className="refund-callout-copy">
                        <strong>
                          {refundableActivity.length}{' '}
                          {refundableActivity.length === 1
                            ? 'payment is refundable'
                            : 'payments are refundable'}
                        </strong>
                        <small>
                          Unclaimed payments past their refund window can be returned to
                          your wallet.
                        </small>
                      </div>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => {
                          setPortfolioDirection('refundable');
                          setPortfolioPage(1);
                          setExpandedActivityId(null);
                          setSection('portfolio');
                        }}
                      >
                        Review refunds
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="section-head">
                <h2>Assets</h2>
                {balancesLoading ? (
                  <span className="section-status" role="status" aria-live="polite">
                    <span className="section-spinner" aria-hidden="true" />
                    Fetching assets…
                  </span>
                ) : showPriceLoader ? (
                  <span className="section-status" role="status" aria-live="polite">
                    <span className="section-spinner" aria-hidden="true" />
                    {pricesRetrying
                      ? 'Retrying price estimates…'
                      : 'Estimating prices…'}
                  </span>
                ) : null}
              </div>
              <div className="list-card">
                {balancesLoading && !balances.length ? (
                  <>
                    <div className="skeleton-row" />
                    <div className="skeleton-row" />
                  </>
                ) : balancesError && !balances.length ? (
                  <div className="empty-state compact">
                    <span className="empty-icon"><Icon name="wallet" size={20} /></span>
                    <strong>Could not load assets</strong>
                    <p>{balancesError}</p>
                    <div className="empty-actions">
                      <button
                        className="btn btn-secondary btn-sm"
                        disabled={!identityToken}
                        onClick={() => {
                          if (identityToken) void loadBalancesStaged(identityToken);
                        }}
                      >
                        Try again
                      </button>
                    </div>
                  </div>
                ) : displayBalances.length ? (
                  displayBalances.map((balance) => (
                    <div
                      className={`asset-row${isZeroBalance(balance) ? ' is-zero' : ''}`}
                      key={balance.asset}
                    >
                      <span className="asset-avatar token-avatar">
                        <TokenLogo symbol={balance.code} size={40} />
                      </span>
                      <div className="asset-info">
                        <strong>{qrAssetLabel(balance.code)}</strong>
                        <small>{assetSubtitle(balance)}</small>
                      </div>
                      <div className="asset-figures">
                        <strong>
                          {hideBalances ? HIDDEN_AMOUNT : formatTokenAmount(balance.amount)}
                        </strong>
                        <small>
                          {hideBalances
                            ? HIDDEN_AMOUNT
                            : balance.valueUsd !== null
                              ? formatUsd(balance.valueUsd)
                              : 'N/A'}
                        </small>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="empty-state compact">
                    <span className="empty-icon"><Icon name="wallet" size={20} /></span>
                    <strong>No assets yet</strong>
                    <p>
                      {accountExists
                        ? 'Receive XLM or another token to see it here.'
                        : 'Your account activates when you receive XLM.'}
                    </p>
                    <div className="empty-actions">
                      <button
                        className="btn btn-secondary btn-sm"
                        onClick={() => setSection('receive')}
                      >
                        Receive
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="section-head">
                <h2>Recent transactions</h2>
                <button className="section-link" onClick={() => setSection('portfolio')}>
                  View transactions
                </button>
              </div>
              <div className="list-card">
                {activityLoading && !activity.length ? (
                  <>
                    <div className="skeleton-row" />
                    <div className="skeleton-row" />
                  </>
                ) : activity.length ? (
                  activity.slice(0, 4).map((item) => {
                    const credential = resolveActivityCredential(
                      item,
                      sentCredentials,
                      linkedIdentityHashes,
                    );
                    const expanded = expandedActivityId === item.deposit_id;
                    return (
                      <div
                        className={`activity-entry${expanded ? ' expanded' : ''}`}
                        key={item.deposit_id}
                      >
                        <button
                          type="button"
                          className="activity-row"
                          onClick={() =>
                            setExpandedActivityId((current) =>
                              current === item.deposit_id ? null : item.deposit_id,
                            )
                          }
                          aria-expanded={expanded}
                          aria-controls={`activity-detail-${item.deposit_id}`}
                        >
                          <span className="activity-avatar">
                            <ProviderLogo
                              type={credential?.type ?? activityIdentityType(item) ?? 'wallet'}
                              size={17}
                            />
                          </span>
                          <span className="activity-info">
                            <strong
                              className={`token-amount ${activityAmountTone(item)}`}
                            >
                              <TokenLogo symbol={assetSymbol(item)} size={15} />
                              <span>
                                {activityAmountSign(item)}
                                {hideBalances
                                  ? HIDDEN_AMOUNT
                                  : formatUnits(activityDisplayAmount(item), item.token_decimals)}{' '}
                                {assetSymbol(item)}
                              </span>
                            </strong>
                            <small className="activity-credential-line">
                              {activityDescription(item, credential)}
                              {credential
                                ? ` · ${shortCredentialValue(credential.type, credential.value)}`
                                : ''}
                            </small>
                            <small className="activity-when">
                              {formatActivityWhen(item.funded_at)}
                            </small>
                          </span>
                          <span
                            className={`status-pill ${activityStatusTone(item, address)}`}
                          >
                            {activityStatus(item, address)}
                          </span>
                          <span className="activity-chevron">
                            <Icon name="chevron" size={15} />
                          </span>
                        </button>
                        {expanded ? (
                          <ActivityDetail
                            item={item}
                            credential={credential}
                            hideAmounts={hideBalances}
                            walletAddress={address}
                            refundingId={refundingId}
                            activationRequired={activationBlocksActions}
                            onRefund={requestRefund}
                          />
                        ) : null}
                      </div>
                    );
                  })
                ) : (
                  <div className="empty-state compact">
                    <strong>No transactions yet</strong>
                    <p>Payments you send or receive will show up here.</p>
                  </div>
                )}
              </div>
            </section>
          ) : null}

          {section === 'portfolio' ? (
            <section className="view">
              <div className="view-head">
                <div>
                  <p className="overline">PAYMENT HISTORY &amp; STATEMENTS</p>
                  <h1>Transactions</h1>
                  <p className="view-subtitle">
                    Review payments you sent and received, filter by date or asset, and
                    download a statement.
                  </p>
                </div>
              </div>

              <div className="portfolio-toolbar">
                <div className="portfolio-filter">
                  <span className="filter-label">Direction</span>
                  <div className="segmented">
                    {portfolioDirectionOptions.map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={portfolioDirection === value ? 'active' : ''}
                        onClick={() => setPortfolioDirection(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="portfolio-filter">
                  <label className="filter-label" htmlFor="portfolio-token">
                    Asset
                  </label>
                  <select
                    id="portfolio-token"
                    className="filter-select"
                    value={portfolioToken}
                    onChange={(event) => setPortfolioToken(event.target.value)}
                  >
                    <option value="all">All assets</option>
                    {activityTokens.map((token) => (
                      <option key={token.address} value={token.address}>
                        {token.symbol}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="portfolio-filter">
                  <label className="filter-label" htmlFor="portfolio-date">
                    Date
                  </label>
                  <select
                    id="portfolio-date"
                    className="filter-select"
                    value={portfolioDatePreset}
                    onChange={(event) =>
                      setPortfolioDatePreset(
                        event.target.value as 'all' | '7d' | '30d' | '90d' | 'custom',
                      )
                    }
                  >
                    <option value="all">All time</option>
                    <option value="7d">Last 7 days</option>
                    <option value="30d">Last 30 days</option>
                    <option value="90d">Last 90 days</option>
                    <option value="custom">Custom range</option>
                  </select>
                </div>
                {portfolioDatePreset === 'custom' ? (
                  <div className="portfolio-date-range">
                    <div className="portfolio-filter">
                      <label className="filter-label" htmlFor="portfolio-from">
                        From
                      </label>
                      <input
                        id="portfolio-from"
                        type="date"
                        className="filter-input"
                        value={portfolioFromDate}
                        max={portfolioToDate || undefined}
                        onChange={(event) => setPortfolioFromDate(event.target.value)}
                      />
                    </div>
                    <div className="portfolio-filter">
                      <label className="filter-label" htmlFor="portfolio-to">
                        To
                      </label>
                      <input
                        id="portfolio-to"
                        type="date"
                        className="filter-input"
                        value={portfolioToDate}
                        min={portfolioFromDate || undefined}
                        onChange={(event) => setPortfolioToDate(event.target.value)}
                      />
                    </div>
                  </div>
                ) : null}
                <div className="statement-export">
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm portfolio-download"
                    onClick={() => setStatementMenuOpen((open) => !open)}
                    aria-expanded={statementMenuOpen}
                    aria-controls="statement-export-panel"
                    disabled={!hasStatementRows}
                  >
                    <Icon name="download" size={15} />
                    Download statement
                  </button>
                  {statementMenuOpen ? (
                    <div className="statement-export-panel" id="statement-export-panel">
                      <div className="statement-export-head">
                        <strong>Export statement</strong>
                        <small>Clean rows, one entry per payment.</small>
                      </div>
                      <div className="statement-export-formats">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={exportStatementCsv}
                          disabled={!hasStatementRows || statementExporting !== null}
                        >
                          <Icon name="download" size={14} />
                          {statementExporting === 'csv' ? 'Preparing…' : 'CSV'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => void exportStatementPdf()}
                          disabled={!hasStatementRows || statementExporting !== null}
                        >
                          <Icon name="download" size={14} />
                          {statementExporting === 'pdf' ? 'Preparing…' : 'PDF'}
                        </button>
                      </div>
                      <label className="statement-password-field" htmlFor="statement-password">
                        <span>PDF password (optional)</span>
                        <input
                          id="statement-password"
                          type="password"
                          value={statementPassword}
                          onChange={(event) => setStatementPassword(event.target.value)}
                          placeholder="No password"
                          maxLength={64}
                          autoComplete="new-password"
                        />
                      </label>
                      <small className="statement-export-note">
                        Password protection applies to PDF downloads. CSV exports stay
                        unencrypted for spreadsheets.
                      </small>
                    </div>
                  ) : null}
                </div>
              </div>

              {!activitySynced && !activityLoading ? (
                <div className="banner subtle">
                  <span>
                    Transaction sync is being connected. Payments will appear here once the
                    indexer is ready.
                  </span>
                </div>
              ) : null}

              {activityLoading && !activity.length ? (
                <div className="list-card">
                  <div className="skeleton-row" />
                  <div className="skeleton-row" />
                  <div className="skeleton-row" />
                </div>
              ) : portfolioFiltered.length ? (
                <>
                  <div className="activity-days">
                    {portfolioGrouped.map((group) => (
                    <div className="activity-day" key={group.key}>
                      <div className="activity-day-head">
                        <div className="activity-day-title">
                          <strong>{group.label}</strong>
                          {group.dateLabel &&
                          (group.label === 'Today' || group.label === 'Yesterday') ? (
                            <span>{group.dateLabel}</span>
                          ) : null}
                        </div>
                        <span className="count-pill">
                          {activityCountLabel(group.items.length)}
                        </span>
                      </div>
                      <div className="list-card portfolio-list">
                        {group.items.map((item) => {
                          const credential = resolveActivityCredential(
                            item,
                            sentCredentials,
                            linkedIdentityHashes,
                          );
                          const expanded = expandedActivityId === item.deposit_id;
                          return (
                            <div
                              className={`activity-entry${expanded ? ' expanded' : ''}`}
                              key={item.deposit_id}
                            >
                              <button
                                type="button"
                                className="activity-row"
                                onClick={() =>
                                  setExpandedActivityId((current) =>
                                    current === item.deposit_id ? null : item.deposit_id,
                                  )
                                }
                                aria-expanded={expanded}
                                aria-controls={`activity-detail-${item.deposit_id}`}
                              >
                                <span className="activity-avatar">
                                  <ProviderLogo
                                    type={credential?.type ?? activityIdentityType(item) ?? 'wallet'}
                                    size={17}
                                  />
                                </span>
                                <span className="activity-info">
                                  <strong
                                    className={`token-amount ${activityAmountTone(item)}`}
                                  >
                                    <TokenLogo symbol={assetSymbol(item)} size={15} />
                                    <span>
                                      {activityAmountSign(item)}
                                      {hideBalances
                                        ? HIDDEN_AMOUNT
                                        : formatUnits(activityDisplayAmount(item), item.token_decimals)}{' '}
                                      {assetSymbol(item)}
                                    </span>
                                  </strong>
                                  <small className="activity-credential-line">
                                    {activityDescription(item, credential)}
                                    {credential ? (
                                      <>
                                        {' · '}
                                        <span title={displayIdentityValue(credential.type, credential.value)}>
                                          {shortCredentialValue(credential.type, credential.value)}
                                        </span>
                                      </>
                                    ) : null}
                                  </small>
                                </span>
                                <span className="activity-side">
                                  <span className="activity-time">
                                    {formatActivityTime(item.funded_at)}
                                  </span>
                                  <span
                                    className={`status-pill ${activityStatusTone(item, address)}`}
                                  >
                                    {activityStatus(item, address)}
                                  </span>
                                  <span className="activity-chevron">
                                    <Icon name="chevron" size={15} />
                                  </span>
                                </span>
                              </button>
                              {expanded ? (
                                <ActivityDetail
                                  item={item}
                                  credential={credential}
                                  hideAmounts={hideBalances}
                                  walletAddress={address}
                                  refundingId={refundingId}
                                  activationRequired={activationBlocksActions}
                                  onRefund={requestRefund}
                                />
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                    ))}
                  </div>
                  {portfolioPageCount > 1 ? (
                    <div className="portfolio-pagination">
                      <span className="portfolio-pagination-summary">
                        Showing {portfolioRangeStart} to {portfolioRangeEnd} of{' '}
                        {portfolioFiltered.length}
                      </span>
                      <div className="portfolio-pagination-controls">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={portfolioCurrentPage <= 1}
                          onClick={() => {
                            setPortfolioPage(portfolioCurrentPage - 1);
                            setExpandedActivityId(null);
                          }}
                        >
                          Previous
                        </button>
                        <span className="portfolio-page-status">
                          Page {portfolioCurrentPage} of {portfolioPageCount}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={portfolioCurrentPage >= portfolioPageCount}
                          onClick={() => {
                            setPortfolioPage(portfolioCurrentPage + 1);
                            setExpandedActivityId(null);
                          }}
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : (
                <div className="empty-card">
                  <span className="empty-icon big"><Icon name="transactions" size={24} /></span>
                  <h2>{activity.length ? 'No matching transactions' : 'No transactions yet'}</h2>
                  <p>
                    {activity.length
                      ? 'Try widening the date range or choosing a different asset or direction.'
                      : 'Send a payment or receive one to your identities and it will show up here.'}
                  </p>
                  {activity.length ? (
                    <button
                      className="btn btn-secondary"
                      onClick={() => {
                        setPortfolioDirection('all');
                        setPortfolioToken('all');
                        setPortfolioDatePreset('all');
                        setPortfolioFromDate('');
                        setPortfolioToDate('');
                      }}
                    >
                      Clear filters
                    </button>
                  ) : (
                    <button className="btn btn-secondary" onClick={() => setSection('send')}>
                      Send a payment
                    </button>
                  )}
                </div>
              )}
            </section>
          ) : null}

          {section === 'inbox' ? (
            <section className="view">
              <div className="view-head">
                <div>
                  <p className="overline">PAYMENTS TO YOUR IDENTITIES</p>
                  <h1>Inbox</h1>
                  <p className="view-subtitle">
                    Claim payments sent to your email, socials, and other linked identities.
                  </p>
                </div>
              </div>

              {!inboxSynced && !inboxLoading ? (
                <div className="banner subtle">
                  <span>
                    Inbox sync is being connected. Payments to your linked identities will
                    appear here once the indexer is ready.
                  </span>
                </div>
              ) : null}

              {inboxError ? (
                <div className="empty-card" role="alert">
                  <span className="empty-icon big"><Icon name="inbox" size={24} /></span>
                  <h2>Couldn't load payments</h2>
                  <p>{inboxError}</p>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      if (identityToken) {
                        void loadInboxPage(identityToken, inboxFilter, inboxPage, {
                          force: true,
                        });
                      }
                    }}
                  >
                    Try again
                  </button>
                </div>
              ) : inboxCounts.all > 0 || inbox.length > 0 ? (
                <>
                  <div className="inbox-toolbar">
                    <div className="segmented" role="group" aria-label="Inbox filter">
                      <button
                        type="button"
                        className={inboxFilter === 'unclaimed' ? 'active' : ''}
                        onClick={() => {
                          setInboxFilter('unclaimed');
                          setInboxPage(1);
                        }}
                        aria-pressed={inboxFilter === 'unclaimed'}
                      >
                        Unclaimed
                        <span className="inbox-tab-count">{inboxCounts.unclaimed}</span>
                      </button>
                      <button
                        type="button"
                        className={inboxFilter === 'window-ended' ? 'active' : ''}
                        onClick={() => {
                          setInboxFilter('window-ended');
                          setInboxPage(1);
                        }}
                        aria-pressed={inboxFilter === 'window-ended'}
                      >
                        Window ended
                        <span className="inbox-tab-count">
                          {inboxCounts.windowEnded}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={inboxFilter === 'all' ? 'active' : ''}
                        onClick={() => {
                          setInboxFilter('all');
                          setInboxPage(1);
                        }}
                        aria-pressed={inboxFilter === 'all'}
                      >
                        All
                        <span className="inbox-tab-count">{inboxCounts.all}</span>
                      </button>
                    </div>
                    {inboxCounts.unclaimed > 1 ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm inbox-claim-all"
                        onClick={() => void openClaimAll()}
                        disabled={
                          claimingId !== null ||
                          !address ||
                          claimAllPreparing ||
                          activationBlocksActions
                        }
                        title={
                          activationBlocksActions
                            ? activationBlockedTitle
                            : undefined
                        }
                      >
                        {claimingId === 'all' ? (
                          'Claiming all…'
                        ) : claimAllPreparing ? (
                          'Preparing…'
                        ) : (
                          <>
                            <Icon name="wallet" size={14} />
                            Claim all ({inboxCounts.unclaimed})
                          </>
                        )}
                      </button>
                    ) : null}
                  </div>
                  {inboxLoading ? (
                    <div className="empty-card" role="status">
                      <span className="empty-icon big"><Icon name="inbox" size={24} /></span>
                      <h2>Loading payments…</h2>
                      <p>Fetching this page from your inbox.</p>
                    </div>
                  ) : inbox.length ? (
                    <div className="deposit-list">
                      {inbox.map((deposit) => {
                    const symbol = assetSymbol(deposit);
                    const settled = settledLabel(deposit);
                    const linkedCredential = deposit.identity_hash
                      ? linkedIdentityHashes.get(deposit.identity_hash.trim().toLowerCase()) ?? null
                      : null;
                    const credentialText = linkedCredential
                      ? shortCredentialValue(linkedCredential.type, linkedCredential.value)
                      : '';
                    return (
                      <article
                        className={`deposit-card${deposit.consumed ? ' is-settled' : ''}`}
                        key={deposit.deposit_id}
                      >
                        <div className="deposit-top">
                          <span className="asset-avatar identity-avatar"><ProviderLogo type={deposit.identity_type ?? 'wallet'} size={18} /></span>
                          <div className="deposit-info">
                            <div className="deposit-title-row">
                              <strong className="token-amount">
                                <TokenLogo symbol={symbol} size={16} />
                                <span>
                                  {hideBalances
                                    ? HIDDEN_AMOUNT
                                    : formatUnits(
                                        deposit.net_amount || deposit.amount,
                                        deposit.token_decimals,
                                      )}{' '}
                                  {symbol}
                                </span>
                              </strong>
                              <div className="deposit-figures">
                                <strong>{deposit.consumed ? settled : formatDeadline(deposit)}</strong>
                              </div>
                            </div>
                            <small className="deposit-subtitle">
                              {deposit.identity_type
                                ? `${displayIdentity(deposit.identity_type)} payment`
                                : 'Payment'}
                              {credentialText ? ` · ${credentialText}` : ''}
                              {' '}· from {shortAddress(deposit.funder_address)}
                            </small>
                          </div>
                        </div>
                        <div className="deposit-bottom">
                          <div className="deposit-meta">
                            <span>{formatFriendlyDateTimeFromSeconds(deposit.funded_at)}</span>
                            <span>
                              {credentialText
                                ? credentialText
                                : deposit.identity_type
                                  ? displayIdentity(deposit.identity_type)
                                  : 'Identity payment'}
                            </span>
                          </div>
                          {deposit.consumed ? (
                            <span className="status-pill">{settled}</span>
                          ) : (
                            <button
                              className="btn btn-primary btn-sm deposit-claim-button"
                              onClick={() => void claimDeposit(deposit)}
                              disabled={
                                claimingId !== null ||
                                !address ||
                                !deposit.claimable ||
                                activationBlocksActions
                              }
                              title={
                                activationBlocksActions
                                  ? activationBlockedTitle
                                  : !deposit.claimable
                                    ? 'Checking this payment on-chain…'
                                    : undefined
                              }
                            >
                              {claimingId === deposit.deposit_id
                                ? 'Claiming…'
                                : 'Claim payment'}
                            </button>
                          )}
                        </div>
                      </article>
                    );
                      })}
                    </div>
                  ) : (
                    <div className="empty-card">
                      <span className="empty-icon big"><Icon name="inbox" size={24} /></span>
                      <h2>
                        {inboxFilter === 'window-ended'
                          ? 'No ended-window payments'
                          : inboxFilter === 'all'
                            ? 'No payments found'
                            : 'No unclaimed payments'}
                      </h2>
                      <p>
                        {inboxFilter === 'window-ended'
                          ? 'Unclaimed payments past their refund window will appear here while they can still be claimed.'
                          : inboxFilter === 'all'
                            ? 'No payments were found for this filter.'
                            : "You're all caught up. Claimed payments are available under All."}
                      </p>
                      {inboxFilter !== 'all' ? (
                        <button
                          className="btn btn-secondary"
                          onClick={() => {
                            setInboxFilter('all');
                            setInboxPage(1);
                          }}
                        >
                          View all payments
                        </button>
                      ) : null}
                    </div>
                  )}
                  {!inboxLoading && inboxPageCount > 1 ? (
                    <div className="portfolio-pagination">
                      <span className="portfolio-pagination-summary">
                        Showing {inboxRangeStart} to {inboxRangeEnd} of {inboxPagination.total}
                      </span>
                      <div className="portfolio-pagination-controls">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={inboxCurrentPage <= 1}
                          onClick={() => setInboxPage(inboxCurrentPage - 1)}
                        >
                          Previous
                        </button>
                        <span className="portfolio-page-status">
                          Page {inboxCurrentPage} of {inboxPageCount}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={inboxCurrentPage >= inboxPageCount}
                          onClick={() => setInboxPage(inboxCurrentPage + 1)}
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : inboxLoading ? (
                <div className="empty-card" role="status">
                  <span className="empty-icon big"><Icon name="inbox" size={24} /></span>
                  <h2>Loading payments…</h2>
                  <p>Fetching your inbox.</p>
                </div>
              ) : (
                <div className="empty-card">
                  <span className="empty-icon big"><Icon name="inbox" size={24} /></span>
                  <h2>No payments yet</h2>
                  <p>
                    When someone sends a payment to one of your linked identities, it will
                    show up here ready to claim.
                  </p>
                  <button className="btn btn-secondary" onClick={() => setSection('receive')}>
                    View your identities
                  </button>
                </div>
              )}
            </section>
          ) : null}

          {section === 'send' ? (
            <section className="view send-view">
              <div className="view-head">
                <div>
                  <p className="overline">SEND</p>
                  <h1>Send a payment</h1>
                  <p className="view-subtitle">
                    Pay someone by an identity, or send directly to a wallet
                    address for free.
                  </p>
                </div>
              </div>
              <form className="form-card" onSubmit={(event) => event.preventDefault()}>
                <SendQrUpload
                  disabled={sending}
                  onScannedLink={applyPaymentLinkPrefill}
                />
                {prefillNotice ? (
                  <div className="send-prefill-banner" role="status">
                    <span>{prefillNotice}</span>
                    <button
                      type="button"
                      className="send-prefill-dismiss"
                      onClick={() => setPrefillNotice('')}
                      aria-label="Dismiss payment link notice"
                    >
                      ×
                    </button>
                  </div>
                ) : null}
                <div className="form-group">
                  <div className="field-head">
                    <label htmlFor="send-recipient">Recipient</label>
                    {beneficiaries.length ? (
                      <div className="beneficiary-picker-wrap">
                        <div
                          className={`asset-picker beneficiary-picker ${
                            beneficiaryMenuOpen ? 'open' : ''
                          }`}
                          ref={beneficiaryMenuRef}
                        >
                          <button
                            type="button"
                            className="asset-picker-trigger beneficiary-picker-trigger"
                            onClick={() => {
                              if (sending) return;
                              const next = !beneficiaryMenuOpen;
                              setBeneficiaryMenuOpen(next);
                              setBeneficiarySuggestionsOpen(false);
                              setBeneficiarySearch('');
                              setAssetMenuOpen(false);
                              setIdentityMenuOpen(false);
                              if (next) {
                                setExpandedBeneficiaryId(
                                  selectedBeneficiaryId ??
                                    (beneficiaries.length === 1
                                      ? beneficiaries[0].id
                                      : null),
                                );
                              }
                            }}
                            aria-haspopup="listbox"
                            aria-expanded={beneficiaryMenuOpen}
                            aria-label={
                              selectedBeneficiary
                                ? `Saved beneficiaries, selected ${selectedBeneficiary.name}`
                                : 'Saved beneficiaries'
                            }
                            disabled={sending}
                          >
                            <Icon name="profile" size={14} />
                            <span>
                              {selectedBeneficiary ? selectedBeneficiary.name : 'Beneficiaries'}
                            </span>
                            <span className="beneficiary-picker-count">
                              {beneficiaries.length}
                            </span>
                            <Icon name="chevron" size={13} />
                          </button>
                          {beneficiaryMenuOpen ? (
                            <div
                              className="asset-picker-menu beneficiary-picker-menu"
                              aria-label="Saved beneficiaries"
                            >
                              <div className="beneficiary-search-wrap" role="search">
                                <input
                                  type="search"
                                  className="beneficiary-search-input"
                                  value={beneficiarySearch}
                                  onChange={(event) => setBeneficiarySearch(event.target.value)}
                                  placeholder="Search saved beneficiaries…"
                                  aria-label="Search saved beneficiaries"
                                  autoComplete="off"
                                  disabled={sending}
                                />
                              </div>
                              <div
                                className="beneficiary-menu-list"
                                role="listbox"
                                aria-label="Saved beneficiaries"
                              >
                              {visibleBeneficiaries.length ? (
                                visibleBeneficiaries.map((beneficiary) => {
                                const expanded =
                                  expandedBeneficiaryId === beneficiary.id ||
                                  (beneficiarySearchActive && beneficiary.identities.length > 1);
                                return (
                                  <div
                                    className="beneficiary-menu-group"
                                    key={beneficiary.id}
                                    role="group"
                                    aria-label={beneficiary.name}
                                  >
                                    <div className="beneficiary-menu-row">
                                      <button
                                        type="button"
                                        className={`asset-picker-option beneficiary-menu-option ${
                                          expanded ? 'active' : ''
                                        }`}
                                        onClick={() => {
                                          if (beneficiary.identities.length === 1) {
                                            applyBeneficiaryIdentity(
                                              beneficiary.id,
                                              beneficiary.identities[0],
                                            );
                                            return;
                                          }
                                          setExpandedBeneficiaryId(
                                            expanded ? null : beneficiary.id,
                                          );
                                        }}
                                        aria-expanded={
                                          beneficiary.identities.length > 1
                                            ? expanded
                                            : undefined
                                        }
                                      >
                                        <span className="identity-picker-icon">
                                          <ProviderLogo
                                            type={
                                              beneficiary.identities[0]?.type ?? 'wallet'
                                            }
                                            size={16}
                                          />
                                        </span>
                                        <span className="asset-picker-option-copy">
                                          <strong>{beneficiary.name}</strong>
                                          <small>
                                            {beneficiary.identities.length}{' '}
                                            {beneficiary.identities.length === 1
                                              ? 'identity'
                                              : 'identities'}
                                          </small>
                                        </span>
                                        <Icon name="chevron" size={13} />
                                      </button>
                                      <button
                                        type="button"
                                        className="beneficiary-remove"
                                        aria-label={`Remove ${beneficiary.name}`}
                                        onClick={() => removeBeneficiary(beneficiary.id)}
                                        disabled={sending}
                                      >
                                        ×
                                      </button>
                                    </div>
                                    {expanded ? (
                                      <div className="beneficiary-identities">
                                        {beneficiary.identities.map((identity) => {
                                          const normalizedValue =
                                            identity.type === 'wallet'
                                              ? sendIdentityValue.trim()
                                              : normalizeIdentityValue(
                                                  sendIdentityType,
                                                  sendIdentityValue.trim(),
                                                );
                                          const matches =
                                            sendIdentityType === identity.type &&
                                            normalizedValue !== '' &&
                                            normalizedValue === identity.value;
                                          return (
                                            <button
                                              key={`${identity.type}:${identity.value}`}
                                              type="button"
                                              role="option"
                                              aria-selected={matches}
                                              className={`asset-picker-option beneficiary-identity-option ${
                                                matches ? 'active' : ''
                                              }`}
                                              onClick={() =>
                                                applyBeneficiaryIdentity(
                                                  beneficiary.id,
                                                  identity,
                                                )
                                              }
                                              disabled={sending}
                                            >
                                              <span className="identity-picker-icon">
                                                <ProviderLogo
                                                  type={identity.type}
                                                  size={16}
                                                />
                                              </span>
                                              <span className="asset-picker-option-copy">
                                                <strong>
                                                  {displayIdentity(identity.type)}
                                                </strong>
                                                <small>
                                                  {shortCredentialValue(
                                                    identity.type,
                                                    identity.value,
                                                  )}
                                                </small>
                                              </span>
                                              {matches ? (
                                                <Icon name="check" size={14} />
                                              ) : null}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    ) : null}
                                  </div>
                                );
                                })
                              ) : (
                                <p className="beneficiary-menu-empty" role="status">
                                  No saved beneficiary matches “{beneficiarySearch.trim()}”.
                                </p>
                              )}
                              </div>
                            </div>
                          ) : null}
                        </div>
                        {selectedBeneficiary ? (
                          <button
                            type="button"
                            className="beneficiary-clear-link"
                            onClick={() => setSelectedBeneficiaryId(null)}
                            disabled={sending}
                          >
                            Clear
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="recipient-input-wrap" ref={beneficiarySuggestionsRef}>
                  <div
                    className={`amount-field recipient-field${
                      sendRecipientIsSelf ? ' is-self-recipient' : ''
                    }`}
                  >
                    <input
                      id="send-recipient"
                      value={sendIdentityValue}
                      onChange={(event) => {
                        const next = event.target.value;
                        setSendIdentityValue(next);
                        setBeneficiarySuggestionsOpen(next.trim() !== '');
                        setSelectedBeneficiaryId(null);
                        setBeneficiaryName('');
                        if (sendState) setSendState('');
                        const detected = detectSendIdentityType(
                          next,
                          sendIdentityType,
                        );
                        if (detected && detected !== sendIdentityType) {
                          setSendIdentityType(detected);
                          setIdentityMenuOpen(false);
                        }
                      }}
                      onFocus={() => {
                        if (sendIdentityValue.trim()) setBeneficiarySuggestionsOpen(true);
                      }}
                      onBlur={() => setSendIdentityTouched(true)}
                      onKeyDown={(event) => {
                        if (event.key === 'Tab') setBeneficiarySuggestionsOpen(false);
                      }}
                      placeholder={
                        IDENTITY_TYPES.find((item) => item.name === sendIdentityType)
                          ?.placeholder
                      }
                      maxLength={254}
                      autoComplete="off"
                      role="combobox"
                      aria-autocomplete="list"
                      aria-expanded={recipientSuggestions.length > 0}
                      aria-controls="send-beneficiary-suggestions"
                      aria-invalid={identityValidationError ? true : undefined}
                      disabled={sending}
                      required
                    />
                    <div
                      className={`asset-picker identity-picker ${
                        identityMenuOpen ? 'open' : ''
                      }`}
                      ref={identityMenuRef}
                    >
                      <button
                        type="button"
                        className="asset-picker-trigger"
                        onClick={() => {
                          if (sending) return;
                          setBeneficiarySuggestionsOpen(false);
                          setIdentityMenuOpen((open) => !open);
                          setAssetMenuOpen(false);
                          setBeneficiaryMenuOpen(false);
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={identityMenuOpen}
                        aria-label={`Select recipient type, currently ${displayIdentity(sendIdentityType)}`}
                        disabled={sending}
                      >
                        <ProviderLogo type={sendIdentityType} size={15} />
                        <span>{displayIdentity(sendIdentityType)}</span>
                        <Icon name="chevron" size={13} />
                      </button>
                      {identityMenuOpen ? (
                        <div
                          className="asset-picker-menu identity-picker-menu"
                          role="listbox"
                          aria-label="Recipient identity types"
                        >
                          {IDENTITY_TYPES.map((item) => (
                            <button
                              key={item.name}
                              type="button"
                              role="option"
                              aria-selected={item.name === sendIdentityType}
                              className={`asset-picker-option identity-picker-option ${
                                item.name === sendIdentityType ? 'active' : ''
                              }`}
                              disabled={sending}
                              onClick={() => {
                                setSendIdentityType(item.name);
                                setSelectedBeneficiaryId(null);
                                setBeneficiaryName('');
                                setBeneficiarySuggestionsOpen(false);
                                setIdentityMenuOpen(false);
                                setSendState('');
                                setSendIdentityTouched(false);
                              }}
                            >
                              <span className="identity-picker-icon">
                                <ProviderLogo type={item.name} size={16} />
                              </span>
                              <span className="asset-picker-option-copy">
                                <strong>{item.label}</strong>
                                <small>{item.placeholder}</small>
                              </span>
                              {item.name === sendIdentityType ? (
                                <Icon name="check" size={14} />
                              ) : null}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  {recipientSuggestions.length ? (
                    <div
                      className="beneficiary-suggestion-menu"
                      id="send-beneficiary-suggestions"
                      role="region"
                      aria-label="Recipient suggestions"
                    >
                      {recipientSuggestions.map((suggestion) => {
                        if (!suggestion.beneficiary) {
                          const identity = suggestion.identity;
                          return (
                            <div
                              className="beneficiary-suggestion recent"
                              key={suggestion.key}
                            >
                              <button
                                type="button"
                                className="beneficiary-suggestion-main"
                                onClick={() => applyRecentRecipient(identity)}
                                disabled={sending}
                                aria-label={`Use recent recipient ${displayIdentity(identity.type)} ${shortCredentialValue(identity.type, identity.value)}`}
                              >
                                <span className="beneficiary-suggestion-avatar">
                                  <ProviderLogo type={identity.type} size={16} />
                                </span>
                                <span className="beneficiary-suggestion-copy">
                                  <strong>
                                    {shortCredentialValue(identity.type, identity.value)}
                                  </strong>
                                  <small>
                                    Recent recipient · {displayIdentity(identity.type)}
                                  </small>
                                </span>
                                <span className="beneficiary-suggestion-action">Use</span>
                              </button>
                            </div>
                          );
                        }
                        const { beneficiary, identity } = suggestion;
                        return (
                          <div className="beneficiary-suggestion" key={suggestion.key}>
                            <button
                              type="button"
                              className="beneficiary-suggestion-main"
                              onClick={() =>
                                applyBeneficiaryIdentity(beneficiary.id, identity)
                              }
                              disabled={sending}
                            >
                              <span className="beneficiary-suggestion-avatar">
                                <ProviderLogo type={identity.type} size={16} />
                              </span>
                              <span className="beneficiary-suggestion-copy">
                                <strong>{beneficiary.name}</strong>
                                <small>
                                  {beneficiary.identities
                                    .map((item) => displayIdentity(item.type))
                                    .join(' · ')}
                                </small>
                              </span>
                              <span className="beneficiary-suggestion-action">Use</span>
                            </button>
                            <div className="beneficiary-suggestion-chips">
                              {beneficiary.identities.map((item) => (
                                <button
                                  key={`${item.type}:${item.value}`}
                                  type="button"
                                  className="beneficiary-suggestion-chip"
                                  onClick={() =>
                                    applyBeneficiaryIdentity(beneficiary.id, item)
                                  }
                                  disabled={sending}
                                  aria-label={`Use ${beneficiary.name}'s ${displayIdentity(item.type)} identity ${shortCredentialValue(item.type, item.value)}`}
                                >
                                  <ProviderLogo type={item.type} size={13} />
                                  <span>{displayIdentity(item.type)}</span>
                                  <small>
                                    {shortCredentialValue(item.type, item.value)}
                                  </small>
                                </button>
                              ))}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  </div>
                  <div className="field-meta recipient-field-meta">
                    <span>
                      {isDirectWalletSend
                        ? 'Direct wallet transfer with no protocol fee'
                        : `Paid to a ${displayIdentity(sendIdentityType).toLowerCase()} identity`}
                    </span>
                    <span>
                      {isDirectWalletSend
                        ? 'Arrives immediately'
                        : 'Recipient claims to their wallet'}
                    </span>
                  </div>
                  {identityValidationError ? (
                    <p className="field-error" role="alert">
                      <StatusIcon status="error" />
                      <span>{identityValidationError}</span>
                    </p>
                  ) : null}
                  {selfRecipientWarning ? (
                    <p className="field-warning" role="status">
                      <StatusIcon status="warning" />
                      <span>{selfRecipientWarning}</span>
                    </p>
                  ) : null}
                  {!isDirectWalletSend &&
                  !sendRecipientIsSelf &&
                  (recipientPreviewLoading || recipientPreview) ? (
                    recipientPreviewLoading ? (
                      <p className="recipient-preview-loading">Checking recipient details…</p>
                    ) : recipientPreview ? (
                      recipientPreview.verifiable && recipientPreview.found ? (
                        <div className="recipient-preview-card">
                          {recipientPreview.avatarUrl ? (
                            <img
                              src={recipientPreview.avatarUrl}
                              alt=""
                              className="recipient-preview-avatar"
                              referrerPolicy="no-referrer"
                            />
                          ) : (
                            <span className="recipient-preview-avatar fallback">
                              <ProviderLogo type={sendIdentityType} size={18} />
                            </span>
                          )}
                          <div className="recipient-preview-copy">
                            <strong>
                              {recipientPreview.profileUrl ? (
                                <a
                                  href={recipientPreview.profileUrl}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  {recipientPreview.displayName ||
                                    (recipientPreview.username
                                      ? `@${recipientPreview.username}`
                                      : 'Public profile')}
                                </a>
                              ) : (
                                recipientPreview.displayName ||
                                (recipientPreview.username
                                  ? `@${recipientPreview.username}`
                                  : 'Public profile')
                              )}
                            </strong>
                            <small>
                              {displayIdentity(recipientPreview.provider)}
                              {recipientPreview.username
                                ? ` · @${recipientPreview.username}`
                                : ''}
                            </small>
                            {recipientPreview.bio ? (
                              <p>{recipientPreview.bio}</p>
                            ) : null}
                          </div>
                          <span className="recipient-preview-badge">Public profile</span>
                        </div>
                      ) : recipientPreviewNeedsConfirmation &&
                        recipientPreviewIsConfirmed ? null : recipientPreviewAwaitingConfirmation ? (
                        <div
                          className={`recipient-preview-note ${recipientPreview.status} has-action`}
                          role="status"
                        >
                          <StatusIcon status={recipientPreview.status} />
                          <span className="recipient-preview-note-copy">
                            {recipientPreview.note ||
                              'Recipient details could not be verified. Double-check the identity before sending.'}
                          </span>
                          <button
                            type="button"
                            className="recipient-confirm-button"
                            onClick={confirmRecipientPreview}
                            disabled={sending}
                          >
                            Confirm recipient
                          </button>
                        </div>
                      ) : (
                        <p
                          className={`recipient-preview-note ${recipientPreview.status}`}
                          role={recipientPreview.status === 'error' ? 'alert' : 'status'}
                        >
                          <StatusIcon status={recipientPreview.status} />
                          <span>
                            {recipientPreview.note ||
                              'Recipient details could not be verified. Double-check the identity before sending.'}
                          </span>
                        </p>
                      )
                    ) : null
                  ) : null}
                </div>
                <div className="form-group">
                  <label htmlFor="send-amount">
                    {isDirectWalletSend ? 'Amount to send' : 'Amount recipient receives'}
                  </label>
                  <div
                    className={`amount-field${
                      sendAmountUsesAlmostAllBalance ? ' is-using-almost-all' : ''
                    }`}
                  >
                    <input
                      id="send-amount"
                      inputMode="decimal"
                      value={sendAmount}
                      onChange={(event) => {
                        setSendAmount(event.target.value);
                        if (sendState) setSendState('');
                      }}
                      onBlur={() => setSendAmountTouched(true)}
                      placeholder="0.00"
                      maxLength={48}
                      disabled={sending}
                      aria-invalid={sendAmountValidationError ? true : undefined}
                      required
                    />
                    <button
                      type="button"
                      className="amount-max-button"
                      onClick={() => void applyMaxSendAmount()}
                      disabled={maxSendDisabled}
                      aria-busy={applyingMax}
                      aria-label={`Use maximum sendable ${selectedSendSymbol} amount`}
                    >
                      {applyingMax ? '…' : 'Max'}
                    </button>
                    <div
                      className={`asset-picker ${assetMenuOpen ? 'open' : ''}`}
                      ref={assetMenuRef}
                    >
                      <button
                        type="button"
                        className="asset-picker-trigger"
                        onClick={() => {
                          if (sending) return;
                          setAssetMenuOpen((open) => !open);
                          setIdentityMenuOpen(false);
                          setBeneficiaryMenuOpen(false);
                        }}
                        aria-haspopup="listbox"
                        aria-expanded={assetMenuOpen}
                        aria-label={`Select asset to send, currently ${selectedSendSymbol}`}
                        disabled={sending}
                      >
                        <TokenLogo symbol={selectedSendSymbol} size={17} />
                        <span>{selectedSendSymbol}</span>
                        <Icon name="chevron" size={13} />
                      </button>
                      {assetMenuOpen ? (
                        <div
                          className="asset-picker-menu"
                          role="listbox"
                          aria-label="Available assets"
                        >
                          {sendableBalances.length ? (
                            sendableBalances.map((balance) => (
                              <button
                                key={balance.asset}
                                type="button"
                                role="option"
                                aria-selected={balance.asset === selectedSendBalance?.asset}
                                className={`asset-picker-option ${
                                  balance.asset === selectedSendBalance?.asset ? 'active' : ''
                                }`}
                                disabled={sending}
                                onClick={() => {
                                  setSendAssetKey(balance.asset);
                                  setPendingPrefillAsset(null);
                                  setAssetMenuOpen(false);
                                  setSendState('');
                                }}
                              >
                                <span className="asset-avatar small token-avatar">
                                  <TokenLogo symbol={balance.code} size={34} />
                                </span>
                                <span className="asset-picker-option-copy">
                                  <strong>{qrAssetLabel(balance.code)}</strong>
                                  <small>{assetSubtitle(balance)}</small>
                                </span>
                                <span className="asset-picker-option-balance">
                                  <strong>
                                    {hideBalances
                                      ? HIDDEN_AMOUNT
                                      : formatTokenAmount(balance.amount)}
                                  </strong>
                                  <small>
                                    {hideBalances
                                      ? HIDDEN_AMOUNT
                                      : balance.valueUsd !== null
                                        ? formatUsd(balance.valueUsd)
                                        : 'N/A'}
                                  </small>
                                </span>
                              </button>
                            ))
                          ) : (
                            <div className="asset-picker-empty">
                              No funded assets available.
                            </div>
                          )}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <div className="field-meta amount-field-meta">
                    <span className="amount-meta-usd">
                      {sendUsdValue !== null
                        ? `≈ ${formatUsd(sendUsdValue)}`
                        : selectedSendPrice === null && pricesPending
                          ? pricesRetrying
                            ? 'Retrying price estimates…'
                            : 'Estimating prices…'
                          : 'USD value unavailable'}
                    </span>
                    <span className="amount-meta-available">
                      <span className="amount-meta-label-full">
                        Available to send:{' '}
                      </span>
                      <span className="amount-meta-label-short">Available: </span>
                      {hideBalances
                        ? HIDDEN_AMOUNT
                        : formatTokenAmount(
                            formatUnits(
                              selectedSendSpendableStroops.toString(),
                              7,
                            ),
                          )}{' '}
                      {selectedSendSymbol}
                    </span>
                  </div>
                  {sendAmountUsesAlmostAllBalance && !sendAmountValidationError ? (
                    <p className="field-warning" role="status">
                      <StatusIcon status="warning" />
                      <span>
                        You&apos;re sending almost your entire {selectedSendSymbol} balance.
                        Double-check the amount before sending.
                      </span>
                    </p>
                  ) : null}
                  {sendAmountValidationError ? (
                    <p className="field-error" role="alert">
                      <StatusIcon status="error" />
                      <span>{sendAmountValidationError}</span>
                    </p>
                  ) : null}
                </div>
                {showBeneficiarySave && !saveIdentityOwner ? (
                  <div className="beneficiary-save-block">
                    <div className="beneficiary-save-row">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={saveBeneficiary}
                        className="beneficiary-toggle"
                        onClick={() => setSaveBeneficiary((open) => !open)}
                        disabled={sending}
                      >
                        <span className="toggle-track" aria-hidden="true">
                          <span className="toggle-thumb" />
                        </span>
                        <span>Save as beneficiary</span>
                      </button>
                      <span className="help-tip-wrap" ref={beneficiaryHelpRef}>
                        <button
                          type="button"
                          className="help-tip"
                          aria-label="About saved beneficiaries"
                          aria-expanded={beneficiaryHelpOpen}
                          aria-describedby={
                            beneficiaryHelpOpen ? 'beneficiary-help-tip' : undefined
                          }
                          onClick={() => setBeneficiaryHelpOpen((open) => !open)}
                        >
                          ?
                        </button>
                        {beneficiaryHelpOpen ? (
                          <span
                            className="help-tip-bubble"
                            id="beneficiary-help-tip"
                            role="tooltip"
                          >
                            Saved for next time and stored only locally on this device.
                          </span>
                        ) : null}
                      </span>
                    </div>
                    {saveBeneficiary ? (
                      beneficiarySaveTarget.reason === 'new' ||
                      beneficiarySaveTarget.reason === 'name' ? (
                        <div className="beneficiary-name-field">
                          <label htmlFor="beneficiary-name">Beneficiary name</label>
                          <input
                            id="beneficiary-name"
                            value={beneficiaryName}
                            onChange={(event) => setBeneficiaryName(event.target.value)}
                            placeholder="e.g. Alex"
                            maxLength={40}
                            autoComplete="off"
                            disabled={sending}
                          />
                          {beneficiarySaveTarget.reason === 'name' &&
                          beneficiarySaveTarget.target ? (
                            <p className="beneficiary-name-hint success" role="status">
                              <StatusIcon status="success" />
                              <span>
                                Existing beneficiary{' '}
                                <strong>{beneficiarySaveTarget.target.name}</strong>{' '}
                                matched. This identity will be added there.
                              </span>
                            </p>
                          ) : beneficiarySaveIdentity ? (
                            <p className="beneficiary-name-hint">
                              Leave blank to save as{' '}
                              {beneficiaryNameFallback(beneficiarySaveIdentity)}.
                            </p>
                          ) : null}
                        </div>
                      ) : saveTarget ? (
                        <div
                          className={`beneficiary-save-target${
                            saveTargetTone ? ` ${saveTargetTone}` : ''
                          }`}
                        >
                          <span className="beneficiary-save-message">
                            {saveTargetTone ? (
                              <StatusIcon status={saveTargetTone} />
                            ) : null}
                            <span>
                              {beneficiarySaveTarget.reason === 'identity' ||
                              saveTargetAlreadyHasIdentity ? (
                                <>
                                  Already saved to <strong>{saveTarget.name}</strong>. No
                                  duplicate will be created.
                                </>
                              ) : (
                                <>
                                  Saving this identity to{' '}
                                  <strong>{saveTarget.name}</strong>.
                                </>
                              )}
                            </span>
                          </span>
                          {beneficiarySaveTarget.reason === 'selected' &&
                          !saveTargetAlreadyHasIdentity ? (
                            <button
                              type="button"
                              className="beneficiary-clear-link"
                              onClick={() => {
                                setSelectedBeneficiaryId(null);
                                setBeneficiaryName('');
                              }}
                              disabled={sending}
                            >
                              Save as new instead
                            </button>
                          ) : null}
                        </div>
                      ) : null
                    ) : null}
                  </div>
                ) : null}
                <div className="fee-breakdown" aria-live="polite">
                  <div>
                    <span>Recipient gets exactly</span>
                    <strong className="token-amount">
                      <TokenLogo symbol={selectedSendSymbol} size={14} />
                      <span>
                        {formatUnits(sendNetStroops.toString(), 7)} {selectedSendSymbol}
                      </span>
                    </strong>
                  </div>
                  <div>
                    <span>
                      {isDirectWalletSend
                        ? 'Protocol fee'
                        : `Protocol fee (added on top)${
                            feePolicy ? ` · ${formatFeeBps(sendFeeBps)}` : ''
                          }`}
                    </span>
                    <strong className="token-amount">
                      {isDirectWalletSend ? (
                        'Free'
                      ) : feePolicy ? (
                        <>
                          <TokenLogo symbol={selectedSendSymbol} size={14} />
                          <span>
                            {formatUnits(sendFeeStroops.toString(), 7)} {selectedSendSymbol}
                          </span>
                        </>
                      ) : (
                        'N/A'
                      )}
                    </strong>
                  </div>
                  <div className="fee-breakdown-total">
                    <span>You pay in total</span>
                    <strong className="token-amount">
                      <TokenLogo symbol={selectedSendSymbol} size={14} />
                      <span>
                        {formatUnits(sendGrossStroops.toString(), 7)} {selectedSendSymbol}
                      </span>
                    </strong>
                  </div>
                </div>
                <p className="form-note fee-note">
                  {isDirectWalletSend
                    ? 'Address-to-address transfers are free and settle immediately. The network base fee still applies.'
                    : `${
                        feePolicy ? formatFeeBps(sendFeeBps) : 'The protocol fee'
                      } is added on top of the amount you enter, so the recipient receives exactly what you type.`}
                  {selectedSendBalance?.isNative
                    ? ' Max keeps a small XLM reserve for network fees.'
                    : ''}
                </p>
                {!isDirectWalletSend ? (
                  <div className="send-advanced">
                    <button
                      type="button"
                      className="send-advanced-toggle"
                      onClick={() => setSendAdvancedOpen((open) => !open)}
                      aria-expanded={sendAdvancedOpen}
                      aria-controls="send-advanced-panel"
                      disabled={sending}
                    >
                      <span>Advanced</span>
                      <small>
                        {sendAdvancedOpen
                          ? 'Hide claim window'
                          : sendRefundWindowSeconds !== null
                            ? `Claim window · ${
                                sendExpiryPreset === 'custom'
                                  ? `${sendCustomExpiryDays.trim() || 'Custom'} day${sendCustomExpiryDays.trim() === '1' ? '' : 's'}`
                                  : `${sendExpiryPreset.slice(0, -1)} day${sendExpiryPreset === '1d' ? '' : 's'}`
                              }`
                            : 'Claim window'}
                      </small>
                      <Icon name="chevron" size={13} />
                    </button>
                    {sendAdvancedOpen ? (
                      <div className="form-group send-advanced-panel" id="send-advanced-panel">
                        <p className="send-advanced-intro">
                          Choose how long the recipient has to claim this payment before
                          you can refund it.
                        </p>
                        <label htmlFor="send-expiry">Claim window</label>
                        <select
                          id="send-expiry"
                          value={sendExpiryPreset}
                          onChange={(event) => {
                            setSendExpiryPreset(event.target.value as ExpiryPreset);
                            setSendExpiryTouched(false);
                          }}
                          disabled={sending}
                        >
                          <option value="1d">1 day</option>
                          <option value="3d">3 days</option>
                          <option value="7d">7 days</option>
                          <option value="14d">14 days</option>
                          <option value="30d">30 days</option>
                          <option value="custom">Custom</option>
                        </select>
                        {sendExpiryPreset === 'custom' ? (
                          <input
                            id="send-expiry-custom"
                            type="number"
                            inputMode="decimal"
                            min="1"
                            max="30"
                            step="1"
                            value={sendCustomExpiryDays}
                            onChange={(event) => {
                              setSendCustomExpiryDays(event.target.value);
                            }}
                            onBlur={() => setSendExpiryTouched(true)}
                            placeholder="Number of days"
                            aria-label="Custom claim window in days"
                            aria-invalid={sendExpiryError ? true : undefined}
                            disabled={sending}
                          />
                        ) : null}
                        {sendExpiryError ? (
                          <p className="field-error" role="alert">
                            <StatusIcon status="error" />
                            <span>{sendExpiryError}</span>
                          </p>
                        ) : null}
                        <p className="form-note">
                          {sendRefundExpiryDate
                            ? `Recipient can claim anytime. After ${formatExpiryDate(sendRefundExpiryDate)}, unclaimed funds can be refunded to you.`
                            : 'Enter a custom claim window between 1 day and 30 days.'}
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {setupInProgress ? (
                  <p className="form-note funding-action-note" role="status">
                    {config.stellarNetwork === 'testnet'
                      ? 'Your account is activating in the background. Sending will be available in a moment.'
                      : 'Your wallet is finishing setup. Sending will be available in a moment.'}
                  </p>
                ) : mainnetNeedsFunding ? (
                  <p className="form-note funding-action-note" role="status">
                    Add XLM to activate your wallet before sending.{' '}
                    <button
                      type="button"
                      className="inline-link"
                      onClick={openFundingNotice}
                    >
                      Fund wallet
                    </button>
                  </p>
                ) : null}
                <button
                  className={`btn btn-primary btn-block btn-lg send-hold-button ${
                    sendHoldActive ? 'holding' : ''
                  }`}
                  type="button"
                  disabled={
                    sending ||
                    !address ||
                    activationBlocksActions ||
                    recipientPreviewBlocking ||
                    (sendIdentityType === 'discord_oauth' &&
                      recipientPreview?.resolution === 'ambiguous') ||
                    (sendIdentityTouched && Boolean(identityValidationError)) ||
                    (sendAmountTouched && Boolean(sendAmountValidationError))
                  }
                  title={
                    activationBlocksActions
                      ? activationBlockedTitle
                      : undefined
                  }
                  onPointerDown={(event) => {
                    if (event.pointerType === 'mouse' && event.button !== 0) return;
                    startSendHold();
                  }}
                  onPointerUp={cancelSendHold}
                  onPointerLeave={cancelSendHold}
                  onPointerCancel={cancelSendHold}
                  onKeyDown={(event) => {
                    if (event.repeat) return;
                    if (event.key === ' ' || event.key === 'Enter') {
                      event.preventDefault();
                      startSendHold();
                    }
                  }}
                  onKeyUp={(event) => {
                    if (event.key === ' ' || event.key === 'Enter') {
                      event.preventDefault();
                      cancelSendHold();
                    }
                  }}
                  onContextMenu={(event) => event.preventDefault()}
                  aria-busy={sending}
                  aria-label={
                    sending
                      ? 'Sending payment'
                      : sendHoldActive
                        ? 'Keep holding to send payment'
                        : `Hold for ${SEND_HOLD_SECONDS} seconds to send payment`
                  }
                >
                  <span
                    className="send-hold-fill"
                    style={{ transform: `scaleX(${sendHoldProgress})` }}
                    aria-hidden="true"
                  />
                  <span className="send-hold-label">
                    {sending
                      ? 'Sending…'
                      : sendHoldActive
                        ? `Keep holding… ${Math.max(1, Math.ceil(SEND_HOLD_SECONDS - sendHoldProgress * SEND_HOLD_SECONDS))}s`
                        : `Hold ${SEND_HOLD_SECONDS}s to send payment`}
                  </span>
                </button>
              </form>
            </section>
          ) : null}

          {section === 'receive' ? (
            <section className="view">
              <div className="view-head">
                <div>
                  <p className="overline">RECEIVE</p>
                  <h1>Receive payments</h1>
                  <p className="view-subtitle">
                    Share a linked identity to get paid, or share your wallet address.
                  </p>
                </div>
              </div>

              <div className="section-head receive-identities-head">
                <h2>Get paid by identity</h2>
                <button className="section-link" onClick={() => setSection('profile')}>
                  Manage links
                </button>
              </div>
              <div className="list-card receive-identity-list">
                {linkedIdentities.map((identity) => {
                  const copyKey = `identity-${identity.type}-${identity.value}`;
                  const displayValue = displayIdentityValue(
                    identity.type,
                    identity.value,
                  );
                  const copiedNow = copied === copyKey;
                  return (
                    <div
                      className="identity-row"
                      key={`${identity.type}:${identity.value}`}
                    >
                      <span className="asset-avatar provider-logo">
                        <ProviderLogo type={identity.type} />
                      </span>
                      <div className="identity-info">
                        <strong>{displayIdentity(identity.type)}</strong>
                        <small>{displayValue}</small>
                      </div>
                      <button
                        type="button"
                        className={`btn btn-secondary btn-sm identity-copy-button${
                          copiedNow ? ' is-copied' : ''
                        }`}
                        onClick={() => void copyText(displayValue, copyKey)}
                        aria-label={`Copy ${displayIdentity(identity.type)} ${displayValue}`}
                      >
                        <Icon name={copiedNow ? 'check' : 'copy'} size={14} />
                        <span>{copiedNow ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  );
                })}
                {!linkedIdentities.length ? (
                  <div className="identity-empty-note">
                    <strong>No linked identities yet</strong>
                    <span>Link a social below to receive by that identity.</span>
                  </div>
                ) : null}
                {address ? (
                  <div className="identity-row identity-wallet-row">
                    <span className="asset-avatar provider-logo identity-wallet-icon">
                      <Icon name="wallet" size={17} />
                    </span>
                    <div className="identity-info">
                      <strong>Wallet address</strong>
                      <small>{shortAddress(address)}</small>
                    </div>
                    <button
                      type="button"
                      className={`btn btn-secondary btn-sm identity-copy-button${
                        copied === 'receive-wallet' ? ' is-copied' : ''
                      }`}
                      onClick={() => void copyText(address, 'receive-wallet')}
                      aria-label="Copy wallet address"
                    >
                      <Icon
                        name={copied === 'receive-wallet' ? 'check' : 'copy'}
                        size={14}
                      />
                      <span>{copied === 'receive-wallet' ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                ) : null}
                {receiveLinkActions.length ? (
                  <div className="identity-link-panel">
                    <span className="identity-link-title">Link another account</span>
                    <div className="identity-link-grid">
                      {receiveLinkActions.map((item) => {
                        const busy = linkingType === item.type;
                        return (
                          <button
                            key={item.type}
                            type="button"
                            className={`identity-link-button${busy ? ' is-busy' : ''}`}
                            onClick={() => {
                              if (!linkingType) item.onLink();
                            }}
                            disabled={linkingType !== null}
                            aria-busy={busy || undefined}
                          >
                            <span className="identity-link-icon">
                              <ProviderLogo type={item.type} size={14} />
                            </span>
                            <span className="identity-link-label">{item.label}</span>
                            {busy ? (
                              <span className="link-spinner" aria-hidden="true" />
                            ) : (
                              <Icon name="link" size={12} />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
              <p className="page-note">
                Payments sent to an identity wait in your Inbox until you claim them to this
                wallet.
              </p>

              <div className="receive-card">
                <div className="receive-card-head">
                  <span className="asset-avatar native" aria-hidden="true">
                    <Icon name="wallet" size={18} />
                  </span>
                  <div>
                    <small>WALLET</small>
                    <strong>Your receiving address</strong>
                  </div>
                </div>
                <AddressCopyMenu
                  address={address}
                  identities={profileIdentities}
                  copied={copied}
                  onCopy={copyText}
                  variant="address-box"
                  accountLinks={accountLinks}
                  linkingType={linkingType}
                  holdOpen={privyModalOpen}
                />
                <p className="card-note">
                  Send XLM or any supported asset to this address.
                </p>
              </div>

              <ReceiveQrPanel
                address={address}
                identities={linkedIdentities}
                accountLinks={accountLinks}
                linkingType={linkingType}
              />
            </section>
          ) : null}

          {section === 'swap' ? (
            <section className="view">
              <div className="view-head">
                <div>
                  <p className="overline">SWAP</p>
                  <h1>Swap assets</h1>
                </div>
              </div>
              <div className="empty-card tall">
                <span className="empty-icon big"><Icon name="swap" size={26} /></span>
                <h2>Swap is coming soon</h2>
                <p>
                  Token swaps aren&apos;t available yet. Your assets will work here
                  when swaps launch.
                </p>
                <button className="btn btn-secondary" onClick={() => setSection('home')}>
                  Back to wallet
                </button>
              </div>
            </section>
          ) : null}

          {section === 'profile' ? (
            <section className="view">
              <div className="view-head">
                <div>
                  <p className="overline">ACCOUNT</p>
                  <h1>Profile</h1>
                </div>
              </div>

              <div className="profile-card">
                <span className="avatar large">{profileInitial}</span>
                <div className="profile-copy">
                  <strong>{rawName}</strong>
                  <small>{shortAddress(address)}</small>
                  <AddressCopyMenu
                    address={address}
                    identities={profileIdentities}
                    copied={copied}
                    onCopy={copyText}
                    variant="profile-address"
                    accountLinks={accountLinks}
                    linkingType={linkingType}
                    holdOpen={privyModalOpen}
                  />
                </div>
              </div>

              <div className="section-head">
                <h2>Linked accounts</h2>
                <span className="section-count">{profileIdentities.length} linked</span>
              </div>
              <div className="list-card">
                {profileIdentities.length ? (
                  profileIdentities.map((identity) => {
                    const canUnlink = typeof identity.account.type === 'string';
                    const unlinkKey = `${identity.type}:${identity.value}`;
                    return (
                      <div className="identity-row" key={unlinkKey}>
                        <span className="asset-avatar provider-logo">
                          <ProviderLogo type={identity.type} />
                        </span>
                        <div className="identity-info">
                          <strong>{displayIdentity(identity.type)}</strong>
                          <small>{displayIdentityValue(identity.type, identity.value)}</small>
                        </div>
                        {canUnlink ? (
                          <button
                            className="unlink-button"
                            onClick={() => setPendingUnlink(identity)}
                            disabled={unlinkingKey !== null}
                            aria-label={`Unlink ${displayIdentity(identity.type)}`}
                          >
                            {unlinkingKey === unlinkKey ? 'Unlinking…' : 'Unlink'}
                          </button>
                        ) : null}
                      </div>
                    );
                  })
                ) : (
                  <div className="empty-state compact">
                    <strong>No identities linked</strong>
                    <p>Link another account below to start receiving identity payments.</p>
                  </div>
                )}
              </div>

              {linkActions.length ? (
                <>
                  <div className="section-head"><h2>Link another account</h2></div>
                  <div className="link-grid">
                    {linkActions.map(({ type, action, label }) => {
                      const busy = linkingType === type;
                      return (
                        <button
                          key={label}
                          className={`link-button ${busy ? 'active' : ''}`}
                          onClick={() => runLinkAction(type, label, action)}
                          disabled={linkingType !== null}
                          aria-busy={busy || undefined}
                        >
                          <span className="link-plus">
                            <ProviderLogo type={type} size={14} />
                          </span>
                          <span>{label}</span>
                        </button>
                      );
                    })}
                  </div>
                  {linkingType ? (
                    <p className="link-status" role="status" aria-live="polite">
                      <span className="link-spinner" aria-hidden="true" />
                      <span>
                        {`Opening ${
                          linkActions.find((item) => item.type === linkingType)?.label ??
                          'sign-in'
                        }…`}
                      </span>
                    </p>
                  ) : null}
                </>
              ) : null}
              <p className="page-note">
                Linked identities let people send you payments without your wallet address.
              </p>

              <div className="section-head"><h2>Security</h2></div>
              <div className="settings-card">
                <div className="setting-row">
                  <div>
                    <strong>Auto-lock</strong>
                    <small>Sign out after inactivity</small>
                  </div>
                  <select
                    className="settings-select"
                    aria-label="Auto-lock inactivity timer"
                    value={idleLockMinutes}
                    onChange={(event) => chooseIdleLockMinutes(Number(event.target.value))}
                  >
                    {IDLE_LOCK_OPTIONS.map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {formatIdleLockDuration(minutes)}
                        {minutes === DEFAULT_IDLE_LOCK_MINUTES ? ' (default)' : ''}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="section-head"><h2>Appearance</h2></div>
              <div className="settings-card">
                <div className="setting-row">
                  <div>
                    <strong>Theme</strong>
                    <small>Monochrome light or dark</small>
                  </div>
                  <div className="segmented">
                    <button
                      className={theme === 'light' ? 'active' : ''}
                      onClick={() => onThemeChange('light')}
                    >
                      <Icon name="sun" size={15} />Light
                    </button>
                    <button
                      className={theme === 'dark' ? 'active' : ''}
                      onClick={() => onThemeChange('dark')}
                    >
                      <Icon name="moon" size={15} />Dark
                    </button>
                  </div>
                </div>
              </div>

              <button
                className="signout-button"
                onClick={handleSignOut}
                disabled={signingOut}
              >
                <Icon name="logout" size={16} />
                {signingOut ? 'Signing out…' : 'Sign out'}
              </button>
            </section>
          ) : null}
        </main>
      </div>

      {createPortal(
        <nav className="mobile-tabbar" aria-label="Wallet navigation">
          {NAV_ITEMS.filter((item) => item.id !== 'swap').map((item) => (
            <button
              key={item.id}
              className={section === item.id ? 'active' : ''}
              onClick={() => setSection(item.id)}
              aria-label={
                item.id === 'inbox' && pendingInboxCount > 0
                  ? `${item.label}, ${pendingInboxCount} unclaimed`
                  : item.label
              }
              aria-current={section === item.id ? 'page' : undefined}
            >
              <span className="tab-icon">
                <NavIcon name={item.icon} size={21} />
                {item.id === 'inbox' && pendingInboxCount > 0 ? (
                  <i className="tab-badge" aria-hidden="true">
                    {pendingInboxCount > 9 ? '9+' : pendingInboxCount}
                  </i>
                ) : null}
              </span>
              <span className="tab-label">{item.label}</span>
            </button>
          ))}
        </nav>,
        document.body,
      )}

      {activeActionLabels.length > 0 ? (
        <div
          className="action-progress"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          <span className="action-progress-bar" aria-hidden="true" />
          <span className="action-progress-spinner" aria-hidden="true" />
          <span className="action-progress-copy">
            <strong>
              {activeActionLabels.length === 1
                ? 'Performing 1 action'
                : `Performing ${activeActionLabels.length} actions`}
            </strong>
            <small>{activeActionDetail}</small>
          </span>
        </div>
      ) : null}

      {pendingRefund ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={() => setPendingRefund(null)}
        >
          <div
            className="success-dialog claim-confirm-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="refund-confirm-title"
            aria-describedby="refund-confirm-description"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={() => setPendingRefund(null)}
              aria-label="Close"
            >
              ×
            </button>
            <p className="overline">REFUND PAYMENT</p>
            <h2 id="refund-confirm-title">
              {hideBalances
                ? 'Refund this payment?'
                : `Refund ${pendingRefundAmount} ${pendingRefundSymbol}?`}
            </h2>
            <p className="success-recipient" id="refund-confirm-description">
              Return this unclaimed payment to your wallet. The recipient will no longer be
              able to claim it.
            </p>
            <div className="success-details claim-confirm-details">
              <div>
                <span>Refund amount</span>
                <strong className="token-amount">
                  <TokenLogo symbol={pendingRefundSymbol} size={14} />
                  {hideBalances ? HIDDEN_AMOUNT : pendingRefundAmount}{' '}
                  {pendingRefundSymbol}
                </strong>
              </div>
              <div>
                <span>Recipient</span>
                <strong>
                  {displayIdentity(pendingRefundType)}
                  {pendingRefundIdentityValue ? ` · ${pendingRefundIdentityValue}` : ''}
                </strong>
              </div>
              {address ? (
                <div>
                  <span>Return to</span>
                  <strong>{shortAddress(address)}</strong>
                </div>
              ) : null}
            </div>
            <div className="success-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setPendingRefund(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={confirmRefund}
              >
                {hideBalances
                  ? 'Refund payment'
                  : `Refund ${pendingRefundAmount} ${pendingRefundSymbol}`}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {pendingUnlink ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={() => setPendingUnlink(null)}
        >
          <div
            className="success-dialog claim-confirm-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="unlink-confirm-title"
            aria-describedby="unlink-confirm-description"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={() => setPendingUnlink(null)}
              aria-label="Close"
            >
              ×
            </button>
            <p className="overline">UNLINK ACCOUNT</p>
            <h2 id="unlink-confirm-title">
              Unlink {displayIdentity(pendingUnlink.type)}?
            </h2>
            <p className="success-recipient" id="unlink-confirm-description">
              People won’t be able to send you new payments with this account. You can
              link it again later.
            </p>
            <div className="success-details claim-confirm-details">
              <div>
                <span>Account</span>
                <strong>{displayIdentity(pendingUnlink.type)}</strong>
              </div>
              <div>
                <span>Handle</span>
                <strong>
                  {displayIdentityValue(pendingUnlink.type, pendingUnlink.value)}
                </strong>
              </div>
            </div>
            <div className="success-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setPendingUnlink(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={confirmUnlinkIdentity}
              >
                Unlink account
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {claimAllOpen && feePolicy && claimAllTargets.length > 1 ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={() => {
            if (claimingId === 'all') return;
            setClaimAllOpen(false);
            setClaimAllTargets([]);
          }}
        >
          <div
            className="success-dialog claim-confirm-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="claim-all-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={() => {
                if (claimingId === 'all') return;
                setClaimAllOpen(false);
                setClaimAllTargets([]);
              }}
              disabled={claimingId === 'all'}
              aria-label="Close"
            >
              ×
            </button>
            <p className="overline">CLAIM ALL</p>
            <h2 id="claim-all-title">Approve Claim all?</h2>
            <p className="success-recipient">
              Claim {claimAllTargets.length} payments in one transaction. Single claims
              are always free; Claim all includes a {formatFeeBps(feePolicy.bulkClaimFeeBps)}{' '}
              convenience fee.
            </p>
            <div className="success-details claim-confirm-details">
              {claimAllGroups.map((group) => (
                <Fragment key={group.tokenAddress}>
                  <div>
                    <span>Claim amount ({group.symbol})</span>
                    <strong className="token-amount">
                      <TokenLogo symbol={group.symbol} size={14} />
                      {formatUnits(group.claimed.toString(), group.decimals)}{' '}
                      {group.symbol}
                    </strong>
                  </div>
                  <div>
                    <span>
                      Claim all fee ({formatFeeBps(feePolicy.bulkClaimFeeBps)})
                    </span>
                    <strong className="token-amount">
                      <TokenLogo symbol={group.symbol} size={14} />
                      {group.fee > 0n
                        ? `${formatUnits(group.fee.toString(), group.decimals)} ${group.symbol}`
                        : `0 ${group.symbol}`}
                    </strong>
                  </div>
                </Fragment>
              ))}
              <div>
                <span>Payout wallet</span>
                <strong>{shortAddress(address)}</strong>
              </div>
              {feePolicy.feeRecipient ? (
                <div>
                  <span>Fee recipient</span>
                  <strong>{shortAddress(feePolicy.feeRecipient)}</strong>
                </div>
              ) : null}
            </div>
            <p className="form-note claim-confirm-note">
              The fee is charged only if you approve Claim all. It is collected from your
              wallet by the batch contract in the same atomic transaction as the claims.
            </p>
            <div className="success-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setClaimAllOpen(false);
                  setClaimAllTargets([]);
                }}
                disabled={claimingId === 'all'}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void claimAllDeposits()}
                disabled={claimingId !== null}
              >
                {claimingId === 'all'
                  ? 'Claiming…'
                  : `Approve & claim ${claimAllTargets.length}`}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {sendSuccess ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={clearSendSuccess}
        >
          <div
            className="success-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="send-success-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={clearSendSuccess}
              aria-label="Close"
            >
              ×
            </button>
            <div className="success-emblem" aria-hidden="true">
              <span className="success-ring ring-one" />
              <span className="success-ring ring-two" />
              <span className="success-spark spark-one" />
              <span className="success-spark spark-two" />
              <span className="success-spark spark-three" />
              <span className="success-spark spark-four" />
              <span className="success-badge">
                <svg viewBox="0 0 48 48" fill="none">
                  <path className="success-check" d="M14.5 25.5 21.5 32.5 34 19" />
                </svg>
              </span>
            </div>
            <p className="overline">PAYMENT SENT</p>
            <h2 id="send-success-title" className="success-token-heading">
              <TokenLogo symbol={sendSuccess.symbol} size={24} />
              <span>
                {sendSuccess.amount} {sendSuccess.symbol} sent
              </span>
            </h2>
            <p className="success-recipient">
              to {displayIdentity(sendSuccess.identityType)} ·{' '}
              {shortCredentialValue(sendSuccess.identityType, sendSuccess.identityValue)}
            </p>
            <div className="success-details">
              {sendSuccess.fee ? (
                <>
                  <div>
                    <span>Protocol fee (added on top)</span>
                    <strong className="token-amount">
                      <TokenLogo symbol={sendSuccess.symbol} size={13} />
                      {sendSuccess.fee} {sendSuccess.symbol}
                    </strong>
                  </div>
                  <div>
                    <span>Total paid</span>
                    <strong className="token-amount">
                      <TokenLogo symbol={sendSuccess.symbol} size={13} />
                      {sendSuccess.total} {sendSuccess.symbol}
                    </strong>
                  </div>
                </>
              ) : null}
              <div>
                <span>Transaction</span>
                <strong>{shortAddress(sendSuccess.txHash)}</strong>
              </div>
            </div>
            <a
              className="btn btn-ghost btn-sm success-link"
              href={explorerTxUrl(sendSuccess.txHash)}
              target="_blank"
              rel="noreferrer"
            >
              View transaction
            </a>
            <div className="receipt-actions">
              <SocialShareButton
                className="btn btn-secondary btn-sm"
                title="Fliud payment"
                text={receiptShareSummary(buildSendReceipt(sendSuccess))}
                url={explorerTxUrl(sendSuccess.txHash)}
                onNotice={setReceiptMessage}
                disabled={dialogReceiptFlight.activeKey !== null}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dialogReceiptFlight.activeKey !== null}
                onClick={() =>
                  runDialogReceiptAction(
                    'send-share',
                    async () => {
                      const receipt = buildSendReceipt(sendSuccess);
                      const base = `fliud-receipt-${sendSuccess.txHash.slice(0, 8)}`;
                      const result = await shareReceiptPng(
                        receipt,
                        `${base}.png`,
                        'Fliud receipt',
                        `${receipt.amount} · ${receipt.overline}`,
                      );
                      return result === 'downloaded'
                        ? 'Receipt image downloaded. Attach it to share it.'
                        : '';
                    },
                    'Could not create the receipt image.',
                  )
                }
              >
                <Icon name="share" size={14} />
                {dialogReceiptFlight.activeKey === 'send-share'
                  ? 'Preparing…'
                  : 'Share PNG'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dialogReceiptFlight.activeKey !== null}
                onClick={() =>
                  runDialogReceiptAction(
                    'send-png',
                    async () => {
                      const receipt = buildSendReceipt(sendSuccess);
                      await downloadReceiptPng(
                        receipt,
                        `fliud-receipt-${sendSuccess.txHash.slice(0, 8)}.png`,
                      );
                      return 'PNG receipt downloaded.';
                    },
                    'Could not create the receipt image.',
                  )
                }
              >
                <Icon name="download" size={14} />
                {dialogReceiptFlight.activeKey === 'send-png'
                  ? 'Preparing…'
                  : 'Download PNG'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dialogReceiptFlight.activeKey !== null}
                onClick={() =>
                  runDialogReceiptAction(
                    'send-pdf',
                    async () => {
                      const receipt = buildSendReceipt(sendSuccess);
                      await downloadReceiptPdf(
                        receipt,
                        `fliud-receipt-${sendSuccess.txHash.slice(0, 8)}.pdf`,
                      );
                      return 'PDF receipt downloaded.';
                    },
                    'Could not create the PDF receipt.',
                  )
                }
              >
                <Icon name="download" size={14} />
                {dialogReceiptFlight.activeKey === 'send-pdf'
                  ? 'Preparing…'
                  : 'PDF receipt'}
              </button>
            </div>
            {receiptMessage ? (
              <p className="receipt-message" role="status">
                {receiptMessage}
              </p>
            ) : null}
            <div className="success-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  clearSendSuccess();
                  setSection('portfolio');
                }}
              >
                View transactions
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={clearSendSuccess}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {actionSuccess ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={clearActionSuccess}
        >
          <div
            className="success-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="action-success-title"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={clearActionSuccess}
              aria-label="Close"
            >
              ×
            </button>
            <div className="success-emblem" aria-hidden="true">
              <span className="success-ring ring-one" />
              <span className="success-ring ring-two" />
              <span className="success-spark spark-one" />
              <span className="success-spark spark-two" />
              <span className="success-spark spark-three" />
              <span className="success-spark spark-four" />
              <span className="success-badge">
                <svg viewBox="0 0 48 48" fill="none">
                  <path className="success-check" d="M14.5 25.5 21.5 32.5 34 19" />
                </svg>
              </span>
            </div>
            <p className="overline">
              {actionIsRefund
                ? 'PAYMENT REFUNDED'
                : actionSuccess.count > 1
                  ? 'CLAIM ALL COMPLETE'
                  : 'PAYMENT CLAIMED'}
            </p>
            <h2
              id="action-success-title"
              className={
                actionSuccess.count > 1 && !actionIsRefund
                  ? undefined
                  : 'success-token-heading'
              }
            >
              {actionIsRefund ? (
                <>
                  <TokenLogo symbol={actionSuccess.groups[0]?.symbol ?? 'XLM'} size={24} />
                  <span>
                    {actionSuccess.groups[0]?.amount ?? ''}{' '}
                    {actionSuccess.groups[0]?.symbol ?? ''} refunded
                  </span>
                </>
              ) : actionSuccess.count > 1 ? (
                `${actionSuccess.count} payments claimed`
              ) : (
                <>
                  <TokenLogo symbol={actionSuccess.groups[0]?.symbol ?? 'XLM'} size={24} />
                  <span>
                    {actionSuccess.groups[0]?.amount ?? ''}{' '}
                    {actionSuccess.groups[0]?.symbol ?? ''} claimed
                  </span>
                </>
              )}
            </h2>
            <p className="success-recipient">
              {actionIsRefund ? 'Returned to your wallet' : 'Added to your wallet'}
              {address ? ` · ${shortAddress(address)}` : ''}.
            </p>
            <div className="success-details">
              {actionSuccess.groups.map((group, index) => (
                <Fragment key={`${group.symbol}-${index}`}>
                  <div>
                    <span>
                      {actionIsRefund
                        ? actionSuccess.groups.length > 1
                          ? `Refunded (${group.symbol})`
                          : 'Refunded'
                        : actionSuccess.groups.length > 1
                          ? `Claimed (${group.symbol})`
                          : 'Claimed'}
                    </span>
                    <strong className="token-amount">
                      <TokenLogo symbol={group.symbol} size={13} />
                      {group.amount} {group.symbol}
                    </strong>
                  </div>
                  {group.fee && !actionIsRefund ? (
                    <div>
                      <span>Claim all fee ({group.symbol})</span>
                      <strong className="token-amount">
                        <TokenLogo symbol={group.symbol} size={13} />
                        {group.fee} {group.symbol}
                      </strong>
                    </div>
                  ) : null}
                </Fragment>
              ))}
              <div>
                <span>Transaction</span>
                <strong>{shortAddress(actionSuccess.txHash)}</strong>
              </div>
            </div>
            <a
              className="btn btn-ghost btn-sm success-link"
              href={explorerTxUrl(actionSuccess.txHash)}
              target="_blank"
              rel="noreferrer"
            >
              View transaction
            </a>
            <div className="receipt-actions">
              <SocialShareButton
                className="btn btn-secondary btn-sm"
                title="Fliud payment"
                text={receiptShareSummary(buildActionReceipt(actionSuccess, address))}
                url={explorerTxUrl(actionSuccess.txHash)}
                onNotice={setReceiptMessage}
                disabled={dialogReceiptFlight.activeKey !== null}
              />
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dialogReceiptFlight.activeKey !== null}
                onClick={() =>
                  runDialogReceiptAction(
                    'action-share',
                    async () => {
                      const receipt = buildActionReceipt(actionSuccess, address);
                      const base = `fliud-receipt-${actionSuccess.txHash.slice(0, 8)}`;
                      const result = await shareReceiptPng(
                        receipt,
                        `${base}.png`,
                        'Fliud receipt',
                        `${receipt.amount} · ${receipt.overline}`,
                      );
                      return result === 'downloaded'
                        ? 'Receipt image downloaded. Attach it to share it.'
                        : '';
                    },
                    'Could not create the receipt image.',
                  )
                }
              >
                <Icon name="share" size={14} />
                {dialogReceiptFlight.activeKey === 'action-share'
                  ? 'Preparing…'
                  : 'Share PNG'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dialogReceiptFlight.activeKey !== null}
                onClick={() =>
                  runDialogReceiptAction(
                    'action-png',
                    async () => {
                      const receipt = buildActionReceipt(actionSuccess, address);
                      await downloadReceiptPng(
                        receipt,
                        `fliud-receipt-${actionSuccess.txHash.slice(0, 8)}.png`,
                      );
                      return 'PNG receipt downloaded.';
                    },
                    'Could not create the receipt image.',
                  )
                }
              >
                <Icon name="download" size={14} />
                {dialogReceiptFlight.activeKey === 'action-png'
                  ? 'Preparing…'
                  : 'Download PNG'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={dialogReceiptFlight.activeKey !== null}
                onClick={() =>
                  runDialogReceiptAction(
                    'action-pdf',
                    async () => {
                      const receipt = buildActionReceipt(actionSuccess, address);
                      await downloadReceiptPdf(
                        receipt,
                        `fliud-receipt-${actionSuccess.txHash.slice(0, 8)}.pdf`,
                      );
                      return 'PDF receipt downloaded.';
                    },
                    'Could not create the PDF receipt.',
                  )
                }
              >
                <Icon name="download" size={14} />
                {dialogReceiptFlight.activeKey === 'action-pdf'
                  ? 'Preparing…'
                  : 'PDF receipt'}
              </button>
            </div>
            {receiptMessage ? (
              <p className="receipt-message" role="status">
                {receiptMessage}
              </p>
            ) : null}
            <div className="success-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  clearActionSuccess();
                  setSection('portfolio');
                }}
              >
                View transactions
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={clearActionSuccess}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {accountReadyNotice ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={() => setAccountReadyNotice(null)}
        >
          <div
            className="success-dialog account-ready-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="account-ready-title"
            aria-describedby="account-ready-description"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={() => setAccountReadyNotice(null)}
              aria-label="Close"
            >
              ×
            </button>
            <div className="success-emblem" aria-hidden="true">
              <span className="success-ring ring-one" />
              <span className="success-ring ring-two" />
              <span className="success-spark spark-one" />
              <span className="success-spark spark-two" />
              <span className="success-spark spark-three" />
              <span className="success-spark spark-four" />
              <span className="success-badge">
                <svg viewBox="0 0 48 48" fill="none">
                  <path className="success-check" d="M14.5 25.5 21.5 32.5 34 19" />
                </svg>
              </span>
            </div>
            <p className="overline">TESTNET WALLET READY</p>
            <h2 id="account-ready-title">Your wallet is activated</h2>
            <p className="success-recipient" id="account-ready-description">
              We automatically activated your wallet with 10,000 test XLM so you
              can try sending and claiming right away. This is testnet only.
            </p>
            <div className="success-details">
              <div>
                <span>Status</span>
                <strong>Activated &amp; funded</strong>
              </div>
              <div>
                <span>Test funds</span>
                <strong>10,000 test XLM</strong>
              </div>
              <div>
                <span>Wallet</span>
                <strong>{shortAddress(accountReadyNotice)}</strong>
              </div>
            </div>
            <div className="success-actions single-action">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setAccountReadyNotice(null)}
              >
                Start using Fliud
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {socialLinkPromptOpen ? (
        <div
          className="social-nudge-overlay"
          role="presentation"
          onClick={() => setSocialLinkPromptOpen(false)}
        >
          <div
            className="social-nudge-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="social-nudge-title"
            aria-describedby="social-nudge-copy"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={() => setSocialLinkPromptOpen(false)}
              aria-label="Close"
            >
              ×
            </button>
            <div className="social-nudge-visual" aria-hidden="true">
              <span className="social-nudge-halo" />
              <div className="social-nudge-icons">
                <span className="social-nudge-icon">
                  <ProviderLogo type="twitter_oauth" size={18} />
                </span>
                <span className="social-nudge-icon">
                  <ProviderLogo type="discord_oauth" size={19} />
                </span>
                <span className="social-nudge-icon">
                  <ProviderLogo type="github_oauth" size={18} />
                </span>
                <span className="social-nudge-icon">
                  <ProviderLogo type="instagram_oauth" size={18} />
                </span>
                <span className="social-nudge-icon">
                  <ProviderLogo type="telegram" size={18} />
                </span>
              </div>
            </div>
            <p className="overline">SOCIAL ACCOUNTS</p>
            <h2 id="social-nudge-title">Make it easier to get paid</h2>
            <p className="social-nudge-copy" id="social-nudge-copy">
              Link a social account so people can send to your handle instead of
              your wallet address.
            </p>
            <div className="social-nudge-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setSocialLinkPromptOpen(false);
                  setSection('profile');
                }}
              >
                Open profile
              </button>
            </div>
            <p className="social-nudge-note">You can change this anytime.</p>
          </div>
        </div>
      ) : null}

      {fundingNoticeAddress ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={() => setFundingNoticeAddress(null)}
        >
          <div
            className="success-dialog funding-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="funding-title"
            aria-describedby="funding-description"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={() => setFundingNoticeAddress(null)}
              aria-label="Close"
            >
              ×
            </button>
            <div className="funding-emblem" aria-hidden="true">
              <Icon name="wallet" size={38} />
            </div>
            <p className="overline">MAINNET WALLET SETUP</p>
            <h2 id="funding-title">Fund your wallet to activate it</h2>
            <p className="success-recipient" id="funding-description">
              Send XLM to your wallet address from another wallet or exchange. We
              detect it automatically while this dialog is open, then Fliud adds
              your USDC and USDT trustlines for you.
            </p>
            <div className="funding-address-box">
              <span>Your wallet address</span>
              <code>{fundingNoticeAddress}</code>
            </div>
            <div className="success-details">
              <div>
                <span>Recommended</span>
                <strong>2 XLM or more</strong>
              </div>
              <div>
                <span>Covers</span>
                <strong>Account + trustlines</strong>
              </div>
              <div>
                <span>Status</span>
                <strong>Checking automatically</strong>
              </div>
            </div>
            <p className="funding-note">
              The network requires a small XLM balance to open a wallet. 2 XLM
              covers the account reserve and the 0.5 XLM reserve for each token
              trustline; network fees are fractions of a cent. We check
              automatically while this dialog is open; you can close it and reopen
              it anytime from the activation banner.
            </p>
            {fundingCheckMessage ? (
              <p className="funding-check-message" role="status">
                {fundingCheckMessage}
              </p>
            ) : null}
            <div className="success-actions">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  void copyText(fundingNoticeAddress, 'funding-copy')
                }
              >
                {copied === 'funding-copy' ? 'Copied' : 'Copy address'}
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setFundingNoticeAddress(null)}
              >
                I&apos;ll fund it later
              </button>
            </div>
            <button
              type="button"
              className="funding-check-link"
              disabled={fundingCheckLoading}
              onClick={() => void checkFundingStatus()}
            >
              {fundingCheckLoading ? 'Checking…' : 'Already funded? Check now'}
            </button>
          </div>
        </div>
      ) : null}

      {errorDialog ? (
        <div
          className="success-overlay"
          role="presentation"
          onClick={() => setErrorDialog(null)}
        >
          <div
            className="success-dialog error-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="error-dialog-title"
            aria-describedby="error-dialog-message"
            onClick={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="success-close"
              onClick={() => setErrorDialog(null)}
              aria-label="Close"
            >
              ×
            </button>
            <div className="error-emblem" aria-hidden="true">
              <span className="error-badge">
                <svg viewBox="0 0 48 48" fill="none">
                  <path d="M24 14v14" stroke="currentColor" strokeWidth="3.6" strokeLinecap="round" />
                  <circle cx="24" cy="34" r="2.2" fill="currentColor" />
                </svg>
              </span>
            </div>
            <p className="overline">SOMETHING WENT WRONG</p>
            <h2 id="error-dialog-title">{errorDialog.title}</h2>
            <p className="error-dialog-message" id="error-dialog-message">
              {errorDialog.message}
            </p>
            <div className="success-actions single-action">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setErrorDialog(null)}
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
