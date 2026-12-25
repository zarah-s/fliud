import './polyfills';
import React from 'react';
import ReactDOM from 'react-dom/client';
import { PrivyProvider } from '@privy-io/react-auth';
import { WalletApp } from './WalletApp';
import './styles/wallet.css';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js');
  });
}

function MissingPrivyConfiguration() {
  return (
    <main className="setup-screen">
      <div className="brand"><span className="brand-mark"><img src="/handlepay-logo.png?v=2" alt="" width={34} height={34} /></span><span className="brand-name">handlepay<span>.</span></span></div>
      <h1>Wallet setup needed</h1>
      <p>Add <code>VITE_PRIVY_APP_ID</code> to the frontend environment, then restart the app.</p>
    </main>
  );
}

const appId = (import.meta.env.VITE_PRIVY_APP_ID ?? '').trim();
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {appId ? (
      <PrivyProvider
        appId={appId}
        config={{
          loginMethods: ['email', 'google', 'twitter', 'discord', 'github', 'farcaster'],
          appearance: { theme: 'light', accentColor: '#171717' },
        }}
      >
        <WalletApp />
      </PrivyProvider>
    ) : <MissingPrivyConfiguration />}
  </React.StrictMode>,
);
