# Fliud Wallet: Product and Architecture Handoff

This document describes the intended user experience and end-to-end architecture for Fliud. Most
of the flows below are implemented in this repository; "Current Repository State and Gaps" lists
what remains.

## Product in One Sentence

Fliud is a non-custodial wallet where a person signs in with Privy, receives payments addressed to
their linked identities, and claims escrowed funds to their own Privy-associated wallet.

The app should feel like a simple consumer wallet, not a developer console. The default experience
is a balance and recent activity, with an obvious Inbox for identity-addressed payments. Proof
generation and contract details stay behind the scenes.

## Product Principles

- Privy is the authentication and linked-identity experience. Do not ask users to paste JWTs, enter
  contract IDs, or manually construct proof payloads. Passkeys and biometric login are handled by
  Privy's own login modal when enabled in the Privy dashboard.
- The destination of a claim is the authenticated wallet associated with the user's Privy account.
  A claim must never be redirectable to an arbitrary address.
- The backend may index deposits and cache proofs, but must never hold a general-purpose key that
  can withdraw user deposits.
- Never persist raw Privy identity tokens. Obtain a current token through the Privy client when
  needed and send it over TLS to the authenticated wallet API.
- Prefer generating a proof once per identity and wallet, then reusing the on-chain owner cache.
  Avoid paying the proof-generation cost for each deposit claim.
- The interface is monochrome: black, white, and neutral grays. Use typography, spacing, hierarchy,
  and restrained motion for polish; no colored brand accents or busy dashboards.
- Clearly distinguish shipped capabilities from network/indexer features that are not yet available.
- Keep product copy framed around "wallet"; use network and contract names only where the technical
  detail matters.

## Navigation and Screens

### App Shell

- Header: Fliud mark, active network, and compact account/avatar control.
- Desktop: quiet side navigation. Mobile: fixed floating bottom navigation with custom icons and an
  Inbox badge.
- Main app routes: **Home**, **Transactions**, **Inbox**, **Send**, **Receive**, **Swap**, and
  **Profile**. Swap appears in desktop navigation but is disabled; mobile navigation shows the six
  active destinations.
- Start with a Privy sign-in screen if unauthenticated. Do not show the wallet shell or manual forms
  before sign-in.
- On first login, create the Privy-associated embedded wallet and confirm its public address. Do not
  block opening the wallet on proof generation; proofs are warmed lazily only for identities with
  claimable deposits.
- On testnet, activate and fund new wallets automatically through Friendbot, refresh balances
  without a manual reload, and show a wallet-ready dialog. On mainnet, show a funding dialog after
  Privy authentication when the wallet is not yet active, with the full address and instructions to
  fund it; see **Mainnet Activation** below.
- Light and dark themes are user-selectable in Profile and persisted locally.
- Sign out automatically after a configurable idle period (default 10 minutes). The login screen
  explains why the session ended.

### Home

- Show the authenticated user's wallet address and total available balance, with asset rows beneath
  it. XLM, USDC, and USDT/USDT0 use their token marks; other assets fall back to an initial letter.
- Balance means assets currently spendable in the wallet. Escrowed inbox deposits are shown
  separately and must not be added to spendable balance before claim settlement.
- Primary actions: **Send**, **Receive**, and **Swap** (disabled with a concise "Coming soon"
  state). An eye control toggles a persisted privacy mode that masks amounts across the app.
- Show a short recent-activity list with links into the relevant Inbox or transaction detail.
- Show callouts when sent payments pass their refund window unclaimed (shortcut to Transactions **Refundable** filter) and separately when received payments pass their window unclaimed
  (shortcut to Inbox's **Window ended** filter).
- Refresh balances after a successful claim, send, refund, trustline update, or relevant
  account/network event.

### Transactions

- Unified sent, received, and claimed activity grouped by day, with direction, asset, and date
  filters, searchable detail expansion, refund status, and receipt/share actions.
- Direction filters include **All**, **Received**, **Sent**, and **Refundable**.
- Statements export the current filtered view as deduplicated CSV or designed PDF; PDFs support
  optional password protection with print-only permission, while CSV stays unencrypted.

### Inbox

List identity-addressed deposits associated with any linked identity in the signed-in user's Privy
account. Each row should show only the useful facts:

- Amount and asset
- Sender address (shortened, with copy/open details affordance)
- Date funded
- Time remaining until the refund window ends, or "Refund window ended"
- A single **Claim** button when claimable
- A **Claim all** action when multiple payments are claimable, with a confirmation dialog that shows
  the count and bulk convenience fee before approval
- A clear claimed/refunded/expired state when no longer claimable

Default to the **Unclaimed** filter with **Window ended** and **All** tabs, each showing counts and
pagination. Selecting **Claim** submits the cached proof when needed, triggers on-chain
verification/settlement, shows pending/confirmed/error states, and refreshes the wallet balance and
inbox state. Individual claims are free; bulk Claim all charges a small percentage convenience fee
that scales with the claimed payouts, shown for approval before submission and enforced on-chain by
`fliud-batch`. Before opening Claim all, the frontend checks whether the configured fee recipient
can receive each involved token; when it cannot, the UI explains that those payments should be
claimed individually. Do not surface proof bytes, hashes, verifier IDs, RPC URLs, or raw contract
arguments in normal UI.

Inbox discovery is not available from the contracts alone. The event indexer watches
`DepositCreated`, `DepositSettled`, and `DepositRefunded`, reads deposit records, and matches each
deposit's `identity_hash` against the user's linked identity hashes. The on-chain identity hash is
not reversible; the server computes the same hashes from identities supplied by the authenticated
Privy session.

### Send

- Recipient field accepts a supported identity type and value: email, phone, social handle, or wallet
  address (`G...`).
- The recipient field auto-detects raw wallet `G...` addresses (Wallet), international phone
  numbers (Phone), and email addresses (Email). If the recipient matches the signed-in wallet or a
  linked identity, the UI shows a warning and skips recipient preview and confirmation; other
  social identities use the BFF preview, and warning previews require local **Confirm recipient**
  approval unless saved as a beneficiary.
- **Upload payment QR** sits at the top of Send. It reads a Fliud payment QR image, validates its
  parameters, and prefills Send; invalid or unavailable values remain editable with an explanation.
  Receive QR codes encode versioned payment links (`?v=1&pay=1&...`) that open the browser, navigate
  immediately to Send when authenticated, and prefill after sign-in when a session is pending.
- Amount and asset selector show funded balances with token icons, the recipient amount, percentage
  protocol fee charged to the sender, and total debit. Percentage-based fees are asset-agnostic
  across XLM and issued assets.
- Claim/refund window is selectable under a collapsed **Advanced** panel: presets from 1 to 30 days,
  defaulting to 7 days. Explain that an unclaimed payment can be refunded after that window, minus
  the protocol fee; the window is not an independent claim cutoff.
- Sending requires a deliberate 2-second press-and-hold, with subtle haptic start/completion pulses
  on devices that support the Web Vibration API (suppressed when reduced motion is preferred).
  Senders use their own wallet authorization. Never collect sender seed phrases or secret keys.
- Direct wallet-address sends bypass the vault and policy, settle immediately, and show no protocol
  fee; network base fees still apply.
- Saved beneficiaries and recent recipients are kept in an encrypted browser vault per wallet and
  network and prefill the recipient field. The vault survives idle auto-lock and sign-out at rest;
  decrypting it requires a fresh deterministic signature from the user's Privy embedded wallet. See
  **Encrypted Browser Vault** below. GitHub recipients show a public profile preview; Discord
  usernames resolve against the linked-handle directory, blocking ambiguous discriminators.

### Receive

- Show the user's wallet address with copy actions and a compact two-card QR section: one card picks
  the target identity (or wallet) and holds a collapsed **Advanced** amount/token request; the second
  card shows the QR preview, payment link, and share/download/copy actions.
- Show linked Privy identities that can receive an identity-addressed payment, with a share/copy
  action for each. Linked identities are listed before the wallet address, and the wallet address is
  last.
- The QR selector defaults to the first linked social identity rather than the wallet address, then
  remembers the last chosen identity type. The stored preference is only the provider type name
  (for example `twitter_oauth`), never the handle or address. The wallet is used only when it is the
  sole available target or the stored type is no longer linked.
- Explain simply that identity-addressed payments are held for the recipient to claim; do not imply
  that this is a direct payment to an email/social provider.
- QR codes use the versioned launch link schema so a phone camera opens the link and prefills Send.
  The planned native app can add live camera scanning and Universal/App Links for the same schema.

### Swap

- Present a disabled, restrained placeholder. No quote, approval, or transaction controls until a
  swap provider and risk model are selected.

### Profile and Settings

- Privy profile and linked-account management for social/email/phone credentials, using Privy's
  account-linking UI/SDK.
- Wallet address, network, automatic session lock interval, and appearance setting.
- Privacy/support links and sign-out.
- Adding/removing an identity should trigger identity-hash refresh and proof-cache invalidation or
  recomputation as appropriate. Never treat a removed identity as still verified just because an old
  database record exists.

## End-to-End Flows

### Sign-In and Wallet Setup

1. User signs in through Privy (email, SMS, social providers, or passkeys configured for the
   product). Passkey/biometric prompts are owned by Privy's modal; Fliud does not keep a separate
   biometric credential store.
2. The frontend obtains the Privy user session through the official Privy SDK; no custom JWT input is
   exposed.
3. Ensure the user's Privy embedded wallet exists and is associated with that Privy account.
   Display its public address.
4. Read wallet balances from the wallet API, which reads live account data. Never block wallet
   opening on proof generation.
5. Obtain the Privy identity token only in memory when calling the API. Never write the token to
   localStorage, IndexedDB, logs, analytics, or the database.
6. When claimable indexed deposits appear for a linked identity, warm that identity's proof for the
   exact destination wallet asynchronously; do not block opening the wallet while proofs are
   generated and do not eagerly warm every linked identity.

**Integration gate:** The prover expects a JWT payload with a stringified `linked_accounts` claim
containing the documented Privy account shapes and a linked `wallet` entry with the exact `G...`
address. Adapt the witness builder only against the real, documented Privy token format.

### Asset Trustlines and Activation

- Issued assets require an explicit trustline before an account can hold them. Funding a token does
  not create a trustline.
- On testnet, new wallets are activated automatically through Friendbot.
- On mainnet, a new wallet is activated by its first XLM deposit. After Privy authentication, if the
  wallet is not active, Fliud shows a funding dialog with the full address, copy action, recommended
  amount (2 XLM or more), and a "Check now" action. It polls automatically and closes once active.
- After activation and sign-in, Fliud checks configured auto-trust assets and signs a `changeTrust`
  transaction through Privy for any missing trustline, then retries before sends, claims, and
  refunds. Defaults: USDC on testnet; USDC and USDT on mainnet (issued as USDT0) on the public
  network; configurable through `VITE_AUTO_TRUST_ASSETS`.
- Each trustline reserves 0.5 XLM in the user's own account, and the base account reserve is 1 XLM.
  The mainnet funding dialog recommends at least 2 XLM so the account plus USDC and USDT trustlines
  can activate. The network fee is negligible. An external raw-address recipient must still add
  their own trustline because only that account can sign for it.
- Fliud does not automatically fund mainnet wallets. Operator-sponsored activation is intentionally
  not enabled because it creates a Sybil/abuse drain; see **Mainnet Activation and Sponsorship**.

### Mainnet Activation and Sponsorship

The shipped flow asks the user to fund their own address. If sponsored activation is reconsidered
later, it should remain narrowly scoped:

- Sponsor only account activation with a tightly capped XLM amount and a global sponsorship budget.
- Rate-limit per Privy user, device, IP, and time window, and add abuse resistance such as CAPTCHA,
  proof-of-work, invitation, or another cost signal.
- Keep sponsor keys server-side and isolated, never grant withdrawal authority, and monitor spend
  and failure rates with automatic shutdown.

### Proof Warm-Up and Reuse

1. Backend authenticates the app session and verifies the Privy token signature, issuer, audience,
   expiry, key ID, and required linked-account claims.
2. Lazily, for identities that have claimable indexed deposits, the backend asks the prover to create
   a proof binding that identity to the user's current wallet. It does not eagerly warm proofs for
   every linked identity.
3. Persist the proof and minimum metadata in a protected proof cache. Do not persist the JWT. A cache
   entry is scoped to the exact user, identity hash/type, wallet, circuit version, verifying-key
   hash, signer key/key-set revision, and token `iat`.
4. Proof generation runs asynchronously when a claimable deposit is discovered (with in-flight
   dedupe and a failure cooldown), and on-demand during claim preparation. The UI can show "Checking
   this payment..." or "Preparing claim access" without exposing technical details.
5. When a proof successfully updates the router's owner cache, later deposits for that identity and
   wallet can generally be claimed without generating another proof: the current vault supports a
   claim with no proof when a valid owner cache exists.
6. If the owner cache is absent/invalid, a signer key was revoked, the destination wallet changed,
   the circuit version changed, or the cached proof is below the accepted freshness policy, obtain a
   fresh token and regenerate. Never silently claim to a changed wallet.

Important distinction: proof generation is the expensive off-chain step. Soroban still verifies a
proof on-chain when one is submitted, which consumes network resources and transaction fees. Once
the router has a valid owner cache, the current contract design allows subsequent claims without
resubmitting a proof.

Current cache behavior to preserve or consciously change:

- Router cache is keyed by verifier and identity hash, and stores wallet hash, `iat`, and
  signer-key-set revision; it does not store the proof bytes.
- A proof with a lower `iat` cannot replace a newer cache. A proof with the same `iat` cannot change
  the destination wallet.
- Removing a signer key bumps the revision and invalidates caches tied to the previous revision.
- Contracts enforce future-time slack (300 seconds) and a 7-day maximum proof age
  (`MAX_PROOF_AGE_SECS = 604800`): vault proofs older than the limit fail with `StaleProof`, and
  router owner-cache claims fail with `ProofExpired`. Backend proof TTL (`PROOF_TTL_SECONDS`) matches
  604800 seconds.

### Inbox Discovery

1. Indexer watches router events and records deposit IDs, identity hashes, sender, vault, token,
   amount, fund time, refund window, and consumed status.
2. After Privy authentication, the API derives the user's currently linked identity hashes with the
   same `fliud.identity.v1` normalization/domain as the circuit and contracts.
3. API returns only deposits matching those hashes. Do not return other users' deposits or accept a
   client-supplied user ID as authorization.
4. API rechecks on-chain state before presenting a deposit as claimable and before a claim attempt;
   indexer state can lag or be reorganized.
5. After settlement/refund events, indexer updates the record and the UI refreshes.

Because email/handle hashes may be guessable, identity hashes and the mapping between hashes and
Privy users are sensitive linkable metadata even though they are not raw identity tokens. Restrict
access, minimize retention, encrypt sensitive database fields, avoid logging them, and protect APIs
against enumeration.

### Claim

1. User taps **Claim** on an inbox item. The frontend obtains the authenticated session and selects
   a cached proof matching the deposit identity and the user's current wallet.
2. If the router's owner cache is already current, submit `claim(id, owner, None)`; otherwise submit
   `claim(id, owner, Some(proofPayload))` through the correct vault recorded for the deposit.
3. A proof-backed claim is verified by the Soroban verifier. Vault checks identity hash, wallet hash,
   and future-time bounds; router checks allowed verifier/signer, cache ordering/revision, wallet
   binding, unconsumed deposit, and sends net funds to the bound owner.
4. The user authorizes the transaction with the Privy embedded wallet. On testnet, an unfunded
   embedded wallet is activated through Friendbot before claim simulation; on mainnet the account
   must be funded first, and the funding dialog guides the user. Correct auto-trustlines are added
   before claiming an issued asset.
5. On confirmation, refresh wallet balances, transaction activity, and Inbox status. Display the net
   received amount separately from the sender-paid fee. Claim all invokes `fliud-batch` once, which
   claims each deposit through its vault and transfers the approved bulk fee from the owner to the
   configured fee recipient atomically; the batch contract computes and enforces the fee per claimed
   payout from its configured basis points.

The proof fixes the payout wallet. If another party submits a valid proof-backed claim, the contract
must still pay only that bound wallet. Refund remains available to the funder/designated refunder
after the configured window, so the UX must show the deadline and explain that an unclaimed deposit
is not guaranteed forever.

### Refund

- After the refund window ends unclaimed, the sender (or designated refunder) opens the payment from
  Home/Transactions and requests a refund. `POST /api/refunds/prepare` performs an authenticated,
  rate-limited, read-only check that the signed-in wallet is the refund recipient, the deposit is
  unconsumed, and the window has ended.
- The frontend simulates and submits `refund(id)` to the deposit's vault and signs through Privy.
  The router retains the protocol fee, returns the net amount, and marks the deposit consumed. First
  action wins: a claimed deposit cannot be refunded and a refunded deposit cannot be claimed.
- The receiver sees expired-window deposits in Inbox **Window ended** and from the Home callout.

## System Architecture

```text
Privy Web SDK
  | login, linked accounts, identity token, embedded wallet signer
  v
Fliud Web/PWA (React)
  | authenticated session + token only for API/proof requests
  +----> Wallet API / BFF ----> Privy token verification
  |             |              proof cache + inbox API + indexer
  |             v
  |         ZK Prover ----> witness builder ----> Sunspot Groth16 prover
  |             |                                  (JWT never persisted)
  |             v
  +---- Soroban RPC <---- signed claim/fund/trustline tx ---- Privy wallet signer
                |
         Router / Vault / Batch / Verifier / Policy
                |
         Stellar event indexer ----> protected inbox database
         Stellar account data ------> wallet balances/activity
```

### Components

- **Frontend:** Consumer wallet UI, Privy login/account linking, embedded-wallet transaction
  signing, balance reads, inbox rendering, QR/payment-link flows, and transaction states. Same React
  app serves web and installable PWA.
- **Wallet API/BFF:** Authenticates Privy sessions, maps session to user, exposes profile/inbox/
  balances/activity/refund-prepare/claim-prepare endpoints, validates ownership, rate-limits work,
  hides the prover's shared bearer secret, and never holds user withdrawal keys.
- **ZK prover:** Verifies Privy token claims and signature, builds circuit witness, generates
  Sunspot proof, and returns proof metadata/payload. `AUTH_TOKEN` is service-to-service
  authentication, not user authentication; browser calls go through the BFF and never receive this
  secret.
- **Proof cache/database:** Stores proof payload and versioned metadata, not raw JWTs. Protect at
  rest and in transit; enforce per-user access and a bounded retention/freshness policy.
- **Indexer:** Watches contract events and reconciles records against chain state.
- **Soroban contracts:** Vault accepts funds and claim/refund calls; router tracks deposits and
  owner cache, enforces signer/verifier configuration, pays recipient/refunder, and applies fees;
  batch contract executes Claim all atomically; verifier checks Groth16 proof; policy controls fee
  rules.
- **Stellar data provider:** Reads account balances and transaction details. Treat this as a
  separate read model from escrowed inbox amounts.

## Suggested Data Model

**User**

- Internal random user ID
- Privy subject/user ID (unique, access-controlled)
- Current wallet public address and wallet status
- Created/updated timestamps; no Privy token field

**LinkedIdentityIndex**

- User ID, identity type, normalized identity hash, link state, updated time
- Optional encrypted display value only if needed for UI; prefer reading current linked labels from
  Privy
- Treat the hash-to-user mapping as sensitive personal/linkage data

**DepositIndex**

- On-chain deposit ID, identity hash, vault/verifier, funder, token, amount, funded time, refund
  window, refunder, reference, consumed state, last reconciled ledger
- Source of truth remains chain state, not the database

**ProofCache**

- User ID, identity type/hash, exact wallet address, proof payload, issued-at, generated-at, circuit
  version, VK hash, signer `kid`/key fingerprint, key-set revision if known, status,
  expires/refresh-after time
- Unique key scoped to user + identity + wallet + circuit/VK version
- No raw JWT, access token, private key, seed phrase, or reusable Privy session secret

## Security and Custody Boundaries

- Funds stay in Soroban router escrow until a valid claim or permitted refund. The proof/database
  service does not custody the escrow.
- Backend credentials may request proofs and read/index deposits; they must not be contract authority
  credentials or wallet signing keys.
- Contract authority can affect verifier/vault/signer/policy configuration. Production governance,
  authority key custody, upgradeability, and emergency powers must be documented and constrained.
- Never bundle the prover bearer token into browser JavaScript. Keep the prover bearer secret behind
  the wallet backend BFF.
- Do not log JWTs, linked identity values, proof payloads, or full identity hashes. Minimize IP and
  wallet-address retention.
- Use authenticated, per-user endpoints; validate ownership on every request; rate-limit proof
  generation; use origin protection appropriate to the auth model.
- Proof cache invalidation must respond to unlinking identities, wallet changes, signer revocation/
  key-set revision, verifier changes, circuit/VK changes, and freshness expiry.
- Refunds are a defined protocol path, not an admin withdrawal. The UI must show the refund window
  and avoid promising indefinite claimability. A refund retains the protocol fee and returns the
  remaining net amount to the funder/designated refunder.
- `sweep_untracked` requires both router authority and owner authorization, an allowed verifier, and
  a current proof-backed owner cache. Keep that multi-party authorization and its tests; do not add
  an admin-only withdrawal path.
- Test that claims can only pay the wallet hash in the proof, that callers cannot redirect, that a
  deposit cannot be claimed/refunded twice, and that replay/stale/revoked-key cases fail as intended.
- Session idle auto-lock signs users out after inactivity, including when a closed tab is reopened
  after the configured window, and clears cached wallet data; no custom biometric secret or
  credential is stored locally.

### Encrypted Browser Vault

Saved beneficiaries and recent recipients are the only recipient data Fliud intentionally keeps
across browser sessions. They are encrypted in `localStorage` and can be decrypted only by the bound
wallet.

- **Location and slot:** one envelope per wallet and network at
  `fliud-beneficiary-vault-v1:<slot>`, where `slot` is
  `SHA-256("fliud:beneficiary-vault-slot:v1|<network>|<wallet address>")`. The raw address is not
  part of the storage key.
- **Envelope:** `{ version: 1, salt, iv, ciphertext }`, with a random 32-byte salt, a fresh random
  12-byte IV per write, and base64-encoded AES-GCM ciphertext. The plaintext is a versioned JSON
  payload containing sanitized beneficiaries and recent recipients.
- **Key derivation:** the browser asks Privy to sign the raw SHA-256 hash of
  `fliud:beneficiary-vault-key:v1|<network>|<wallet address>`, verifies the 64-byte signature against
  the wallet public key, and on first creation signs twice to confirm determinism. The signature is
  used as HKDF input key material with SHA-256, the envelope salt, and info
  `fliud-beneficiary-vault-v1` to derive a non-extractable AES-256-GCM key. The private key never
  leaves Privy.
- **Authenticated binding:** AES-GCM additional authenticated data is
  `fliud:beneficiary-vault-aad:v1|1|<network>|<wallet address>`, so an envelope cannot be replayed
  across wallets, networks, or versions. Tampered or undecryptable envelopes are discarded.
- **Session behavior:** the derived key and salt live in memory only and are never written to
  storage. Writes are serialized so stale async writes cannot overwrite newer data. On reload,
  unlock, or returning after idle auto-lock, the vault is decrypted in the background using a fresh
  Privy signature and restores beneficiaries and recent recipients. If the account has no vault yet,
  it is created on first save. An empty vault removes its envelope. Explicit sign-out and idle lock
  clear the in-memory key, the session cache, and wallet UI state; the encrypted envelope remains on
  disk and is unreadable without the wallet signature.
- **What is not in the vault:** no Privy identity token, no private key, no balances, and no proof
  payload. The session-scoped UI cache below is separate and cleared on lock or sign-out.

### Browser Storage Summary

- **`sessionStorage` (`fliud-wallet-cache-v2`):** short-lived UI cache for balances, Inbox,
  activity, last send identity type, sent credential labels, beneficiaries, and confirmed
  recipients. It has a 24-hour TTL, is scoped to the active wallet and network, and is cleared on
  sign-out, idle auto-lock, or unauthenticated state. It never stores Privy tokens.
- **`localStorage`:** encrypted beneficiary/recent-recipient vault, theme choice, idle-lock interval,
  last activity timestamp, hide-balances flag, one-time social-link prompt flag, and the Receive
  last-used identity type (`fliud-receive-identity-type-v1`, provider type only).
- **Legacy keys:** startup removes older plaintext storage keys left by earlier builds
  (`fliud-wallet-cache-v1`, `fliud-confirmed-recipients-v1`, `fliud-biometric-unlock-v1`,
  `fliud-active-section-v1`, `fliud-theme`).
- **Service worker:** caches the static app shell only. Authenticated API responses and tokens are
  never cached.

## Platforms

- **Web:** Primary platform. Responsive React app with desktop side navigation and mobile bottom
  navigation.
- **PWA:** Manifest, icons, install metadata, and static app-shell caching. Balances, inbox, proof
  requests, and transactions require network. Never cache identity tokens or authenticated API
  responses in the service worker.
- **Native mobile:** Planned. The versioned payment-link schema and `?open=...` section launches are
  ready for Universal/App Links and live camera scanning.
- **Chrome extension:** Not implemented yet. A separate Manifest V3 build needs extension-specific
  OAuth redirect/origin configuration, secure session storage, popup sizing/navigation, permission
  review, CSP/build changes, and confirmation that Privy embedded signing works in that context.
- **Apps tab / in-wallet browser:** Not implemented yet. Planned in-wallet launcher where users open
  supported apps/dapps inside Fliud and approve/sign transactions directly with their embedded
  wallet. Needs a curated app directory, decoded transaction approval UI, origin/session isolation,
  CSP and iframe-embedding review (many apps block iframes and may require a companion extension or
  approval bridge), and rate-limited signing. Never persist Privy tokens or expose prover secrets to
  apps.
- **Swap:** Keep disabled until an aggregator/DEX, quote policy, slippage controls, asset allowlist,
  and transaction simulation/risk model are selected.

### Self-Hosted Backend

- Use Docker Compose to run the HTTP API (including its event indexer), the separate ZK prover, and
  PostgreSQL with persistent volumes. Publish only the API through `cloudflared`; the prover keeps
  its SQLite callback outbox.
- Keep PostgreSQL on a private Compose network with no published host port. Publish only the API
  through `cloudflared` using an outbound Cloudflare Tunnel; do not tunnel or expose the database
  port.
- Store prover keys, Privy/JWKS configuration, database credentials, and tunnel credentials as
  host-managed secrets, not in the image or repository. Back up PostgreSQL and the large
  proving-key/CCS volume separately and test restores.
- Prefer an always-on Linux host with automatic security updates, monitoring, restart policies, and
  off-host backups. Cloudflare Tunnel avoids inbound port forwarding; it does not provide
  application authentication, database backups, or high availability.

## Current Repository State and Gaps

Implemented:

- Noir v5 circuit proves a Privy-signed linked identity and optional linked wallet, uses the
  `fliud.identity.v1` hash domain, pins the reserved `wallet` input to zero, and enforces valid
  `G...` wallet addresses.
- ZK prover verifies signatures, builds witnesses, and generates Sunspot proofs; asynchronous
  jobs/outbox exist.
- Soroban router/vault/batch/verifier/policy implement deposit, proof verification, owner cache,
  claim, Claim all, refund, and fee paths, with 7-day proof freshness and signer-revocation cache
  invalidation.
- Frontend provides Privy sign-in including passkeys/biometrics via the Privy modal, automatic
  embedded wallet provisioning, testnet Friendbot activation with a ready dialog, mainnet funding
  dialog, automatic USDC/USDT trustlines, idle auto-lock, Home balances with USD pricing and token
  rows, Transactions with CSV/PDF statements, Send with QR upload and payment-link prefill, Inbox with
  Claim/Claim all, refund flows, Receive QR/share flows, Profile, light/dark, and a static app-shell
  PWA. Beneficiaries and recent recipients persist in an encrypted browser vault keyed from a
  deterministic Privy wallet signature and HKDF; session UI cache is cleared on lock or sign-out.
- Wallet backend authenticates Privy identity tokens, keeps the prover bearer secret server-side,
  caches proofs keyed by user/identity/wallet/circuit/VK, lazily warms claimable identity proofs,
  rate-limits and invalidates caches on identity/wallet changes or signer revocation, normalizes
  linked identities, indexes router events, reconciles deposits on-chain, and prepares claims and
  refunds.
- Tests cover identity normalization/hash parity, contract verification, stale proofs, wrong wallet,
  replay/refund, Claim all, and signer-key revocation. Backend/frontend typecheck and build pass.

Remaining gaps and deferred work:

- Shared contracts and all 13 identity vaults are deployed on testnet for circuit v5 and recorded in
  `deployments/testnet.json`. Mainnet still requires the production ceremony key and deployment.
- Mainnet wallet activation is user-funded through the funding dialog; operator-sponsored activation
  is not implemented. Any future sponsorship needs strict caps, rate limits, and abuse controls.
- Testnet reuses existing development Privy/signing keys; rotate all Privy, authority, signer, and
  deployment keys before production.
- The embedded Groth16 key is a development single-party setup; production needs a ceremony-generated
  key and new circuit version.
- Email notifications are deferred; auto-refund and auto-claim are future opt-in settings with a
  higher percentage fee for scheduled server cost.
- Governance hardening (two-step authority transfer and timelocked verifier/policy/signer-key
  changes) remains open.
- Automated backend integration tests against PostgreSQL/RPC/prover are still needed before
  production hardening.
- Swap and external-wallet fallback are intentionally not implemented.
- The Apps tab / in-wallet browser and companion dapp approval bridge are planned future work; see
  Platforms.

## Production Readiness Priorities

1. **Ceremony and key rotation:** Run the multi-party phase-2 ceremony, pin the production circuit
   version, and rotate Privy, authority, signer, and deployment keys.
2. **Governance hardening:** Two-step authority transfer and timelocked verifier/policy/signer-key
   changes.
3. **Mainnet activation decision:** Keep user-funded activation unless a capped, rate-limited,
   abuse-resistant sponsorship design is approved; never grant withdrawal authority.
4. **Automated integration coverage:** Exercise live Privy tokens, PostgreSQL, RPC, and the resident
   prover in CI-like integration runs.
5. **Deferred product features:** Email notifications, opt-in auto-refund/auto-claim, native mobile
   deep links/scanner, Chrome extension, and Swap after provider selection.

## Acceptance Criteria

- A user signs in with Privy and never sees a raw JWT, prover token, contract-ID form, or proof
  payload.
- Home displays the signed-in user's actual wallet and current spendable balances; escrowed deposits
  are distinct.
- Inbox lists every indexed, unconsumed deposit matching any currently linked identity, with sender,
  asset/amount, sent date, refund deadline, status, and Claim action.
- Claim always pays the wallet bound to the user's proof/session. Backend or database operators
  cannot redirect or withdraw funds.
- Proof generation is performed asynchronously/cached per identity + exact wallet; repeated claims
  reuse the router owner cache when valid and do not regenerate proofs unnecessarily.
- Missing/stale/revoked/version-mismatched proof states recover through fresh Privy token acquisition
  and a new proof without asking users to paste credentials.
- Successful claims update on-chain state, Inbox status, activity, and Home balance.
- Send and Receive are usable; Swap is visibly disabled; Profile supports linked identities,
  idle-lock preference, and light/dark settings.
- Web and PWA work responsively. Chrome extension is a separately validated target, not assumed by
  PWA support.
- Tests cover identity normalization/hash parity, private API authorization, cache invalidation,
  event-indexer reconciliation, claim destination binding, replay, refund race, and signer
  revocation.
