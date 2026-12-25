# HandlePay Wallet: Product and Architecture Handoff

This document describes the intended user experience and end-to-end architecture for HandlePay. It is a product target and implementation guide, not a statement that every feature is already implemented.

## Product in One Sentence

HandlePay is a non-custodial Stellar wallet experience where a person signs in with Privy, receives payments addressed to their linked identities, and claims escrowed funds to their own Privy-associated Stellar wallet.

The app should feel like a simple consumer wallet, not a developer console. The default experience is a balance and recent activity, with an obvious Inbox for identity-addressed payments. Proof generation and contract details stay behind the scenes.

## Product Principles

- Privy is the authentication and linked-identity experience. Do not ask users to paste JWTs, enter contract IDs, or manually construct proof payloads.
- The destination of a claim is the user's authenticated Stellar wallet associated with their Privy account. A claim must never be redirectable to an arbitrary address.
- The backend may index deposits and cache proofs, but must never hold a general-purpose key that can withdraw user deposits.
- Never persist raw Privy identity tokens. Obtain a current token through the Privy client when needed and send it over TLS to the authenticated prover API.
- Prefer generating a proof once per identity and wallet, then reusing the on-chain owner cache. Avoid paying the proof-generation cost for each deposit claim.
- The interface is monochrome: black, white, and neutral grays. Use typography, spacing, hierarchy, and restrained motion for polish; no colored brand accents or busy dashboards.
- Clearly distinguish shipped capabilities from network/indexer features that are not yet available.

## Navigation and Screens

### App Shell

- Header: HandlePay mark, active network, and compact account/avatar control.
- Desktop: quiet side navigation. Mobile: compact bottom navigation.
- Main app routes: **Home**, **Inbox**, **Send**, **Receive**, **Swap**, and **Profile**.
- Start with a Privy sign-in screen if unauthenticated. Do not show the wallet shell or manual forms before sign-in.
- On first login, create or connect the Privy-associated Stellar wallet and confirm its public address. Do not block opening the wallet on proof generation; proofs are warmed lazily only for identities with claimable deposits.
- Light and dark themes are user-selectable in Profile. Follow system preference initially and persist the user's choice locally.

### Home

- Show the authenticated user's Stellar wallet address and total available balance, with asset rows beneath it.
- Balance means assets currently spendable in the wallet. Escrowed inbox deposits are shown separately and must not be added to spendable balance before claim settlement.
- Primary actions: **Send**, **Receive**, and **Swap**. Swap is visible but disabled with a concise “Coming soon” state.
- Show a short recent-activity list with links into the relevant Inbox or transaction detail.
- Refresh balances after a successful claim, send, or relevant account/network event.

### Inbox

List identity-addressed deposits associated with any linked identity in the signed-in user's Privy account. Each row should show only the useful facts:

- Amount and asset
- Sender address (shortened, with copy/open details affordance)
- Date funded
- Time remaining until the refund window ends, or “Refund window ended”
- A single **Claim** button when claimable
- A **Claim all** action when multiple payments are claimable, with a confirmation dialog that shows the count and bulk convenience fee before approval
- A clear claimed/refunded/expired state when no longer claimable

Selecting **Claim** should submit the cached proof when needed, trigger on-chain verification/settlement, show pending/confirmed/error states, and refresh the wallet balance and inbox state. Individual claims should not charge the recipient an extra platform fee; bulk Claim all charges a small percentage convenience fee that scales with the claimed payouts, shown for approval before submission and enforced on-chain by the `handlepay-batch` contract. Do not surface proof bytes, hashes, verifier IDs, RPC URLs, or raw contract arguments in normal UI.

Inbox discovery is not available from the current contracts alone. It requires an event indexer that watches `DepositCreated`, `DepositSettled`, and `DepositRefunded`, reads deposit records, and matches each deposit's `identity_hash` against the user's linked identity hashes. The on-chain identity hash is not reversible; the server must compute the same hashes from identities supplied by the authenticated Privy session. Do not claim that Inbox is complete until this indexer and authenticated query API exist.

### Send

- Recipient field accepts a supported identity type and value: email, phone, social handle, or Stellar address.
- Amount and asset selector; show the recipient amount, percentage protocol fee charged to the sender, and total debit where available. Percentage-based fees are asset-agnostic across XLM and issued Stellar assets.
- Claim window / refund expiry is selectable (presets plus custom, bounded 1 minute to 30 days). Explain that an unclaimed payment can be refunded after that window, minus the protocol fee; the window is not an independent claim cutoff.
- Confirm screen summarizes recipient identity, recipient amount, fee, total paid, asset, and expiry before asking the sender to authorize the transaction.
- Senders use their own wallet authorization. Never collect sender seed phrases or secret keys.

### Receive

- Show the user's Stellar wallet address with copy and QR actions.
- Show linked Privy identities that can receive an identity-addressed payment, with a share/copy action for each.
- Explain simply that identity-addressed payments are held for the recipient to claim; do not imply that this is a direct Stellar payment to an email/social provider.

### Swap

- Present a disabled, restrained placeholder. No quote, approval, or transaction controls until a swap provider and risk model are selected.

### Profile and Settings

- Privy profile and linked-account management for social/email/phone credentials, using Privy's account-linking UI/SDK.
- Wallet address, network, and account security status.
- Light/dark/system appearance setting.
- Privacy and support links, and sign-out.
- Adding/removing an identity should trigger identity-hash refresh and proof-cache invalidation/recomputation as appropriate. Never treat a removed identity as still verified just because an old database record exists.

## End-to-End Flows

### Sign-In and Wallet Setup

1. User signs in through Privy (email/social/passkey options configured for the product).
2. The frontend obtains the Privy user session through the official Privy SDK; no custom JWT input is exposed.
3. Ensure the user's Stellar wallet exists and is associated with that Privy account. Display its public address. Use the Privy embedded-wallet signer only if the supported SDK can securely sign Stellar/Soroban transactions; otherwise use a supported external Stellar wallet as an explicit fallback.
4. Read the wallet's Stellar balances from a reliable Stellar data source.
5. Obtain the Privy identity token only in memory when the prover needs it. Never write the token to localStorage, IndexedDB, logs, analytics, or the database.
6. When claimable indexed deposits appear for a linked identity, warm that identity's proof for the exact Stellar destination wallet asynchronously; do not block opening the wallet while proofs are generated and do not eagerly warm every linked identity.

**Integration gate:** The existing code expects a JWT payload with a stringified `linked_accounts` claim containing the documented Privy account shapes, and a linked `wallet` entry with the exact Stellar `G...` address. Verify that the selected Privy product/API and Stellar wallet integration actually provide these claims and signing capabilities before committing to the UX. Adapt the witness builder only against the real, documented Privy token format.

### Proof Warm-Up and Reuse

1. Backend authenticates the app session and obtains a short-lived Privy token from the frontend request; it verifies signature, issuer, audience, expiry, key ID, and required linked-account claims.
2. Lazily, for identities that have claimable indexed deposits, the backend asks the prover to create a proof binding that identity to the user's current Stellar wallet. It does not eagerly warm proofs for every linked identity.
3. Persist the proof and minimum metadata in a protected proof cache. Do not persist the JWT. A cache entry is scoped to the exact user, identity hash/type, Stellar wallet, circuit version, verifying-key hash, signer key/key-set revision, and token `iat`.
4. Proof generation runs asynchronously when a claimable deposit is discovered (with in-flight dedupe and a failure cooldown), and on-demand during claim preparation. The UI can show “Checking this payment…” or “Preparing claim access” without exposing technical details.
5. When a proof successfully updates the router's owner cache, later deposits for that identity and wallet can generally be claimed without generating another proof: the current vault supports a claim with no proof when a valid owner cache exists.
6. If the owner cache is absent/invalid, a signer key was revoked, the destination wallet changed, the circuit version changed, or the cached proof is below the accepted freshness policy, obtain a fresh token and regenerate. Never silently claim to a changed wallet.

Important distinction: proof generation is the expensive off-chain step. Soroban still verifies a proof on-chain when one is submitted, which consumes network resources and transaction fees. Once the router has a valid owner cache, the current contract design allows subsequent claims without resubmitting a proof.

Current cache behavior to preserve or consciously change:

- Router cache is keyed by verifier and identity hash, and stores wallet hash, `iat`, and signer-key-set revision; it does not store the proof bytes.
- A proof with a lower `iat` cannot replace a newer cache. A proof with the same `iat` cannot change the destination wallet.
- Removing a signer key bumps the revision and invalidates caches tied to the previous revision.
- Contracts enforce future-time slack (300 seconds) and a 7-day maximum proof age (`MAX_PROOF_AGE_SECS = 604800`): vault proofs older than the limit fail with `StaleProof`, and router owner-cache claims fail with `ProofExpired`. Backend proof TTL (`PROOF_TTL_SECONDS`) matches 604800 seconds.

### Inbox Discovery

1. Indexer watches router events and records deposit IDs, identity hashes, sender, vault, token, amount, fund time, refund window, and consumed status.
2. After Privy authentication, the API derives the user's currently linked identity hashes with the same `handlepay.identity.v1` normalization/domain as the circuit and contracts.
3. API returns only deposits matching those hashes. Do not return other users' deposits or accept a client-supplied user ID as authorization.
4. API rechecks on-chain state before presenting a deposit as claimable and before a claim attempt; indexer state can lag or be reorganized.
5. After settlement/refund events, indexer updates the record and the UI refreshes.

Because email/handle hashes may be guessable, identity hashes and the mapping between hashes and Privy users are sensitive linkable metadata even though they are not raw identity tokens. Restrict access, minimize retention, encrypt sensitive database fields, avoid logging them, and protect APIs against enumeration.

### Claim

1. User taps **Claim** on an inbox item. The frontend obtains the authenticated session and selects a cached proof matching the deposit identity and the user's current wallet.
2. If the router's owner cache is already current, submit `claim(id, owner, None)`; otherwise submit `claim(id, owner, Some(proofPayload))` through the correct vault recorded for the deposit.
3. A proof-backed claim is verified by the Soroban verifier. Vault checks identity hash, wallet hash, and future-time bounds; router checks allowed verifier/signer, cache ordering/revision, wallet binding, unconsumed deposit, and sends net funds to the bound owner.
4. The user authorizes the transaction with the Privy Stellar wallet if supported. On testnet, an unfunded embedded wallet is activated via Friendbot before claim simulation; on mainnet the account must already be activated, or future sponsored activation must be added without granting withdrawal authority. A sponsored relayer is an optional future design; it must not gain withdrawal authority and must rate-limit fee sponsorship.
5. On confirmation, refresh Stellar balances, transaction activity, and Inbox status. Display the net received amount separately from the sender-paid fee. Claim all invokes the `handlepay-batch` contract once, which claims each deposit through its vault and transfers the approved bulk fee from the owner to the configured fee recipient atomically; the batch contract computes and enforces the fee per claimed payout from its configured basis points.

The proof fixes the payout wallet. If another party submits a valid proof-backed claim, the contract must still pay only that bound wallet; permissionless submission can be acceptable, but this property needs explicit contract tests. Refund remains available to the funder/designated refunder after the configured window, so the UX must show the deadline and explain that an unclaimed deposit is not guaranteed forever.

## System Architecture

```text
Privy Web SDK
  | login, linked accounts, short-lived identity token, embedded wallet signer (if supported)
  v
HandlePay Web/PWA (React)
  | authenticated session + token only for proof requests
  +----> Wallet API / BFF ----> Privy token verification
  |             |              proof cache + inbox API
  |             v
  |         HTTP Prover ----> witness builder ----> Sunspot Groth16 prover
  |             |                                  (JWT never persisted)
  |             v
  +---- Soroban RPC <---- signed claim/fund tx ---- Privy wallet signer
                |
         Router / Vault / Batch / Verifier / Policy
                |
         Stellar event indexer ----> protected inbox database
         Stellar account data ------> wallet balances/activity
```

### Components

- **Frontend:** Consumer wallet UI, Privy login/account linking, embedded-wallet transaction signing, balance reads, inbox rendering, and transaction states. Same React app can serve web and installable PWA.
- **Wallet API/BFF:** Authenticates Privy sessions, maps session to user, exposes inbox and proof-cache endpoints, validates ownership, rate-limits work, hides the prover's shared bearer secret, and never holds user withdrawal keys.
- **HTTP prover:** Verifies Privy token claims and signature, builds circuit witness, generates Sunspot proof, and returns proof metadata/payload. Existing `AUTH_TOKEN` is service-to-service authentication, not user authentication; production browser calls need a BFF and must not bundle this secret.
- **Proof cache/database:** Stores proof payload and versioned metadata, not raw JWTs. Protect at rest and in transit; enforce per-user access and a bounded retention/freshness policy. Proofs are not private credentials, but can reveal that an identity/wallet association was attested and can be replayable for their exact statement until policy/key state prevents use.
- **Indexer:** Watches contract events and reconciles records against chain state. Enables Inbox; current router exposes `deposit(id)` but has no user-indexed list operation.
- **Soroban contracts:** Vault accepts funds and claim/refund calls; router tracks deposits and owner cache, enforces signer/verifier configuration, pays recipient/refunder, and applies fees; verifier checks Groth16 proof; policy controls fee rules.
- **Stellar data provider:** Reads account balances and transaction details. Treat this as a separate read model from escrowed inbox amounts.

## Suggested Data Model

**User**

- Internal random user ID
- Privy subject/user ID (unique, access-controlled)
- Current Stellar public address and wallet status
- Created/updated timestamps; no Privy token field

**LinkedIdentityIndex**

- User ID, identity type, normalized identity hash, link state, updated time
- Optional encrypted display value only if needed for UI; prefer reading current linked labels from Privy
- Treat the hash-to-user mapping as sensitive personal/linkage data

**DepositIndex**

- On-chain deposit ID, identity hash, vault/verifier, funder, token, amount, funded time, refund window, refunder, reference, consumed state, last reconciled ledger
- Source of truth remains chain state, not the database

**ProofCache**

- User ID, identity type/hash, exact Stellar wallet, proof payload, issued-at, generated-at, circuit version, VK hash, signer `kid`/key fingerprint, key-set revision if known, status, expires/refresh-after time
- Unique key scoped to user + identity + wallet + circuit/VK version
- No raw JWT, access token, private key, seed phrase, or reusable Privy session secret

## Security and Custody Boundaries

- Funds stay in Soroban router escrow until a valid claim or permitted refund. The proof/database service does not custody the escrow.
- Backend credentials may request proofs and read/index deposits; they must not be contract authority credentials or wallet signing keys.
- Contract authority can currently affect verifier/vault/signer/policy configuration. Production governance, authority key custody, upgradeability, and emergency powers must be documented and constrained.
- Never bundle the prover bearer token into browser JavaScript. Keep the prover bearer secret behind the wallet backend BFF.
- Do not log JWTs, linked identity values, proof payloads, or full identity hashes. Minimize IP and wallet-address retention.
- Use authenticated, per-user inbox/proof endpoints; validate ownership on every request; rate-limit proof generation; use CSRF/origin protection appropriate to the auth model.
- Proof cache invalidation must respond to unlinking identities, wallet changes, signer revocation/key-set revision, verifier changes, circuit/VK changes, and freshness expiry.
- Refunds are a defined protocol path, not an admin withdrawal. The UI must show the refund window and avoid promising indefinite claimability. A refund retains the protocol fee (the deposit's frozen `fee_bps`) and returns the remaining net amount to the funder/designated refunder.
- `sweep_untracked` currently requires both router authority and owner authorization, an allowed verifier, and a current proof-backed owner cache. Keep that multi-party authorization and its tests; do not add an admin-only withdrawal path.
- Test that claims can only pay the wallet hash in the proof, that callers cannot redirect, that a deposit cannot be claimed/refunded twice, and that replay/stale/revoked-key cases fail as intended.

## Platforms

- **Web:** Primary platform. Build a responsive React app with desktop side navigation and mobile bottom navigation.
- **PWA:** Straightforward packaging of the web app with manifest, icons, install prompt, and static app-shell caching. The app can open offline, but balances, inbox, proof requests, and transactions require network. Never cache identity tokens or authenticated API responses in the service worker.
- **Chrome extension:** Possible as a separate Manifest V3 build reusing UI/domain code, but not just a PWA toggle. Needs extension-specific OAuth redirect/origin configuration, secure session storage, popup sizing/navigation, permission review, CSP/build changes, and confirmation that Privy embedded Stellar signing works in an extension context. Do this after web/PWA auth and wallet signing are proven.
- **Swap:** Keep disabled until an aggregator/DEX, quote policy, slippage controls, asset allowlist, and transaction simulation/risk model are selected.

### Self-Hosted Backend

- Use Docker Compose to run the HTTP API (including its router event indexer), the separate HTTP prover, and PostgreSQL with persistent volumes. Publish only the API through `cloudflared`; the prover keeps its SQLite callback outbox.
- Keep PostgreSQL on a private Compose network with no published host port. Publish only the API through `cloudflared` using an outbound Cloudflare Tunnel; do not tunnel or expose the database port.
- Store prover keys, Privy/JWKS configuration, database credentials, and tunnel credentials as host-managed secrets, not in the image or repository. Back up PostgreSQL and the large proving-key/CCS volume separately and test restores.
- A spare laptop can host an MVP/testnet service, but uptime depends on power, sleep settings, cooling, disk health, and residential internet. For a service handling real claims, prefer an always-on Linux host, automatic security updates, monitoring, restart policies, and off-host backups. Cloudflare Tunnel avoids inbound port forwarding; it does not provide application authentication, database backups, or high availability.

## Current Repository State and Gaps

Implemented foundations:

- Noir v4 circuit proves a Privy-signed linked identity and optional linked Stellar wallet, uses the `handlepay.identity.v1` hash domain, pins the reserved `wallet` input to zero, and enforces Stellar `G...` wallet strkeys.
- HTTP prover verifies signatures, builds witnesses, and generates Stellar Sunspot proofs; asynchronous jobs/outbox exist.
- Soroban router/vault/verifier/policy implement deposit, proof verification, owner cache, claim, refund, and fee paths, with 7-day proof freshness and signer-revocation cache invalidation.
- Frontend provides Privy sign-in with automatic embedded Stellar wallet provisioning, Home balances with USD pricing and token rows, Send, Inbox, Claim, Receive, Profile, light/dark, and a static app-shell PWA; from the user flow it hides proof bytes, hashes, verifier IDs, RPC URLs, and contract forms.
- Wallet backend (`backend/`) authenticates Privy identity tokens, keeps the prover bearer secret server-side, caches proofs keyed by user/identity/wallet/circuit/VK, lazily warms claimable identity proofs, rate-limits and invalidates caches on identity/wallet changes or signer revocation, normalizes linked identities, indexes router events, reconciles deposits on-chain, and prepares claims.
- Tests cover identity normalization/hash parity, contract verification, stale proofs, wrong wallet, replay/refund, and signer-key revocation. Backend/frontend typecheck and build pass.

Remaining gaps:

- Shared contracts and all 13 identity vaults are recorded in `deployments/testnet.json`, but the testnet router/vaults predate the fee-retaining refund changes and need redeployment before live refund verification. The live testnet fund -> prove -> claim -> refund flow is not yet verified end to end.
- Email notifications are deferred; auto-refund and auto-claim are future opt-in settings with a higher percentage fee for scheduled server cost. Neither is implemented yet.
- Testnet reuses existing development Privy/signing keys; rotate all Privy, authority, signer, and deployment keys before production.
- The embedded Groth16 key is a development single-party setup; production needs a ceremony-generated key and new circuit version.
- Frontend has no swap implementation by design, and no external-wallet fallback.
- Automated backend integration tests against Postgres/RPC/prover are still needed before production hardening.

## Recommended Build Order

1. **Validate provider capabilities:** Confirm Privy token claims contain the linked accounts needed by the circuit and confirm Privy can provision/sign for Stellar/Soroban. Decide external-wallet fallback only if required.
2. **Lock contract invariants:** Fix or disable unsafe `sweep_untracked`; settle vault-per-identity-type behavior; define max proof age, refund bounds, authority model, and wallet-change semantics.
3. **Implement Privy auth and wallet shell:** Replace developer console as default route with sign-in and Home; connect balance reads and authenticated transaction signing.
4. **Build BFF and proof cache:** Authenticate sessions, keep prover secret server-side, warm proofs asynchronously for linked identities + current wallet, store no JWT, and reuse on-chain owner cache.
5. **Build event indexer and Inbox API:** Index deposit lifecycle events, match hashes to the authenticated user's linked identities, reconcile with chain, and add privacy/anti-enumeration controls.
6. **Implement claim UX end to end:** Claim one indexed deposit using cache/proof, validate wallet binding, show pending/confirmed/refunded/expired states, and refresh balances.
7. **Implement Send and Receive:** Identity-based funding, visible refund terms, address/identity share and QR flows.
8. **Add Profile, themes, and PWA polish:** Privy linking/settings, appearance preferences, offline shell, accessibility, responsive/browser testing.
9. **Package Chrome extension separately:** Only after Privy authentication and Stellar signing are proven in extension context.
10. **Add Swap only after provider and security decisions.**

## Acceptance Criteria for the Intended MVP

- A user signs in with Privy and never sees a raw JWT, prover token, contract-ID form, or proof payload.
- Home displays the signed-in user's actual Stellar wallet and current spendable balances; escrowed deposits are distinct.
- Inbox lists every indexed, unconsumed deposit matching any currently linked identity, with sender, asset/amount, sent date, refund deadline, status, and Claim action.
- Claim always pays the Stellar wallet bound to the user's proof/session. Backend or database operators cannot redirect or withdraw funds.
- Proof generation is performed asynchronously/cached per identity + exact wallet; repeated claims reuse the router owner cache when valid and do not regenerate proofs unnecessarily.
- Missing/stale/revoked/version-mismatched proof states recover through fresh Privy token acquisition and a new proof without asking users to paste credentials.
- Successful claims update on-chain state, Inbox status, activity, and Home balance.
- Send and Receive are usable; Swap is visibly disabled; Profile supports linked identities and light/dark settings.
- Web and PWA work responsively. Chrome extension is a separately validated target, not assumed by PWA support.
- Tests cover identity normalization/hash parity, private API authorization, cache invalidation, event-indexer reconciliation, claim destination binding, replay, refund race, and signer revocation.
