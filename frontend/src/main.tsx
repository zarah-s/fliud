import './polyfills';
import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { PrivyProvider } from '@privy-io/react-auth';
import { WalletApp } from './WalletApp';
import './styles/wallet.css';

try {
  window.localStorage.removeItem('fliud-biometric-unlock-v1');
  window.localStorage.removeItem('fliud-wallet-cache-v1');
  window.localStorage.removeItem('fliud-confirmed-recipients-v1');
  window.localStorage.removeItem('fliud-active-section-v1');
  window.localStorage.removeItem('fliud-theme');
} catch {
  // Storage can be unavailable in restricted browser contexts.
}

function errorMessage(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (value && typeof value === 'object' && 'message' in value) {
    return String((value as { message?: unknown }).message ?? '');
  }
  return '';
}

function isChunkLoadError(value: unknown): boolean {
  return /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|chunkloaderror/i.test(
    errorMessage(value),
  );
}

function reloadForFreshBundle() {
  try {
    const key = 'fliud-chunk-reload-at';
    const last = Number(window.sessionStorage.getItem(key) ?? '0');
    if (Date.now() - last < 15_000) return;
    window.sessionStorage.setItem(key, String(Date.now()));
  } catch {
    return;
  }
  window.location.reload();
}

if (import.meta.env.PROD) {
  window.addEventListener('vite:preloadError', (event) => {
    event.preventDefault();
    reloadForFreshBundle();
  });
  window.addEventListener('unhandledrejection', (event) => {
    if (!isChunkLoadError(event.reason)) return;
    event.preventDefault();
    reloadForFreshBundle();
  });
}

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js');
  });
}

function MissingPrivyConfiguration() {
  return (
    <main className="setup-screen">
      <div className="brand"><span className="brand-mark"><img src="/fliud-logo.png?v=2" alt="" width={34} height={34} /></span><span className="brand-name">fliud<span>.</span></span></div>
      <h1>Wallet setup needed</h1>
      <p>Add <code>VITE_PRIVY_APP_ID</code> to the frontend environment, then restart the app.</p>
    </main>
  );
}

const appId = (import.meta.env.VITE_PRIVY_APP_ID ?? '').trim();

type Theme = 'light' | 'dark';
const THEME_STORAGE_KEY = 'fliud-theme-choice-v1';

function readStoredThemeChoice(): Theme | null {
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
    // Fall back to the device preference when storage is unavailable.
  }
  return null;
}

function deviceTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  } catch {
    return 'light';
  }
}

function applyDocumentTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute('content', theme === 'dark' ? '#0b0b0b' : '#f4f4f3');
  }
}

const storedThemeChoice = readStoredThemeChoice();
const initialTheme = storedThemeChoice ?? deviceTheme();
applyDocumentTheme(initialTheme);

function AppRoot() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [manualTheme, setManualTheme] = useState<Theme | null>(storedThemeChoice);

  useEffect(() => {
    applyDocumentTheme(theme);
  }, [theme]);

  useEffect(() => {
    if (manualTheme || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setTheme(media.matches ? 'dark' : 'light');
    sync();
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', sync);
      return () => media.removeEventListener('change', sync);
    }
    media.addListener(sync);
    return () => media.removeListener(sync);
  }, [manualTheme]);

  function chooseTheme(nextTheme: Theme) {
    setTheme(nextTheme);
    setManualTheme(nextTheme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
    } catch {
      // Preference stays in memory when storage is unavailable.
    }
  }

  return (
    <PrivyProvider
      appId={appId}
      config={{
        loginMethods: [
          'email',
          'sms',
          'google',
          'twitter',
          'discord',
          'github',
          'linkedin',
          'apple',
          'telegram',
          'tiktok',
          'instagram',
          'farcaster',
          'passkey',
        ],
        appearance: {
          theme,
          accentColor: theme === 'dark' ? '#f5f5f4' : '#0b0b0b',
        },
      }}
    >
      <WalletApp theme={theme} onThemeChange={chooseTheme} />
    </PrivyProvider>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {appId ? <AppRoot /> : <MissingPrivyConfiguration />}
  </React.StrictMode>,
);
