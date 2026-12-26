import './polyfills';
import React, { useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { PrivyProvider } from '@privy-io/react-auth';
import { WalletApp } from './WalletApp';
import { consumeOAuthHistoryReturn } from './lib/oauthHistory';
import './styles/wallet.css';

consumeOAuthHistoryReturn();
try {
  window.localStorage.removeItem('fliud-biometric-unlock-v1');
} catch {
  // Storage can be unavailable in restricted browser contexts.
}
window.addEventListener('pageshow', (event) => {
  // bfcache can restore the pre-login document without rerunning React.
  if (event.persisted && consumeOAuthHistoryReturn()) {
    window.location.reload();
  }
});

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

function readStoredTheme(): Theme {
  try {
    return window.localStorage.getItem('fliud-theme') === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

const initialTheme = readStoredTheme();
document.documentElement.dataset.theme = initialTheme;

function AppRoot() {
  const [theme, setTheme] = useState<Theme>(initialTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem('fliud-theme', theme);
    } catch {
      // Preference stays in memory when storage is unavailable.
    }
  }, [theme]);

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
      <WalletApp theme={theme} onThemeChange={setTheme} />
    </PrivyProvider>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {appId ? <AppRoot /> : <MissingPrivyConfiguration />}
  </React.StrictMode>,
);
