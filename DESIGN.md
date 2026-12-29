# Fliud Design Language

Fliud is a private payment wallet. The design is built around one feeling: money should feel calm
to be near. No alarm colors, no ticking charts, no pressure to act. Just a clear balance, a quiet
list, and controls that explain themselves before you touch them.

## The Feeling

Most finance interfaces are designed to hold attention. They stack badges, gradients, and motion
until the balance feels like a dashboard to monitor. Fliud goes the other way. The balance is set
in generous type on open space. Receipts read like notes. Modals settle in instead of snapping.
You should be able to open the app, understand where your money is, and close it without a second
thought.

Softness here is not decoration. It shows up as room around numbers, low-contrast borders that
guide instead of fence, rounded surfaces that feel held rather than hard, and motion that never
makes you wait. The interface stays confident enough to be trusted with value and gentle enough
that checking it does not feel like work.

## Visual Principles

1. **Monochrome first, color with meaning.** The product is built from black, white, and neutral
   grays. Color appears only where a human meaning needs it: a success confirmation, an expiring
   claim window, an error, or a provider mark the user recognizes. Nothing is colored to compete
   for attention.
2. **Quiet hierarchy.** One primary focus per screen. The balance dominates Home. The recipient
   field leads Send. The next action is always obvious from spacing and weight before color.
3. **Soft edges, soft contrast.** Cards use 18px to 26px radii, 1px hairline borders, and shallow
   shadows. Raised surfaces feel lifted by air, not by hard borders or dark drop shadows.
4. **One idea per surface.** Each card holds a single job. Cards never nest deep or become a wall of
   controls. Secondary options fold away under Advanced or into a popover.
5. **Identity as the first detail.** Earnings and recipients are presented by the identity people
   already use, with the wallet address as the technical anchor at the end. Linked identities lead.
   The wallet address stays last so the human layer comes first.
6. **Calm state changes.** Hover lifts one pixel. Presses darken gently. Dialogs fade and rise over
   300 to 440ms with a soft ease-out. Loading is a quiet inline spinner or skeleton, never a
   flashing overlay. Reduced-motion preferences are respected.
7. **Clear consequences.** Sending uses a deliberate press-and-hold. Claim all shows its fee in a
   confirmation dialog. Unlocking or unlinking something important asks first. The interface never
   hides a cost or a boundary behind vague copy.

## Color

Color tokens are defined once in `frontend/src/styles/wallet.css` and used through CSS variables.

| Role | Light | Dark |
| --- | --- | --- |
| Paper | `#f4f4f3` | `#0b0b0b` |
| Surface | `#ffffff` | `#141414` |
| Raised surface | `#fafaf9` | `#191919` |
| Ink | `#0b0b0b` | `#f5f5f4` |
| Muted ink | `#6b6b68` | `#a1a19e` |
| Hairline | `#e5e5e2` | `#272726` |
| Strong hairline | `#d1d1cc` | `#363634` |
| Wash | `#efefed` | `#1e1e1d` |
| Success | `#256b3f` | `#7bc99a` |
| Warning | `#8a5a0f` | `#e1b866` |
| Error | `#aa3d36` | `#e68a82` |

Status colors always pair with a tinted background and a matching hairline, and are reserved for
real state. Monetary credits and debits use a muted green and clay red. Provider marks keep their
recognizable brand colors, but only for accounts that are linked. Unlinked provider icons sit at a
soft 0.6 opacity and rise to 0.86 on hover or focus, present enough to invite connection without
shouting.

Both themes are first-class. Dark mode is not an inverted light mode: surfaces step up from a near
black paper, borders stay faint, and shadows deepen so cards still float without glow.

## Typography

- **Plus Jakarta Sans** carries headings, body copy, labels, and controls. It is rounded enough to
  feel friendly and tight enough for dense transaction rows.
- **IBM Plex Mono** is reserved for overlines, small uppercase captions, technical metadata, and
  addresses. Used sparingly, it gives the product a precise, reassuring edge without turning the
  interface into a terminal.

Numbers use tabular figures and tight tracking, especially the Home balance. Copy is short, spoken,
and direct. We avoid dash separators in visible copy and let plain sentences do the work. We say
wallet, payment, identity, claim, and refund. We do not expose network or contract vocabulary in
normal UI.

## Shape and Space

- Cards: 18px to 26px radii, 1px borders, generous internal padding, shallow layered shadow.
- Buttons and inputs: 12px to 18px radii, tall enough to feel calm on touch.
- Pills and status chips: fully rounded, small type, quiet fills.
- Spacing follows an 8px rhythm with 12px, 16px, 18px, 24px, and 28px steps used most.
- Desktop uses a narrow side rail, a centered content column, and open space around the primary
  card. Tablet swaps the rail for the top bar and floating bottom navigation while widening the
  content comfortably. Mobile stacks cards in one column and keeps the action that matters within
  reach.
- Popovers and sheets use a subtle fade and a floating scroll cue when more content sits below, so
  a long account list never feels like it ends abruptly.

## Motion

Motion explains cause and effect and then gets out of the way.

- Micro transitions run 150 to 180ms.
- Dialog entrances run 300 to 440ms with a soft ease-out and a small rise.
- The balance can be tapped to hide or reveal it, masking amounts across the app with a gentle
  update.
- The Send action requires a two-second hold with a progress ring, plus optional haptic pulses on
  supported devices, so a payment is never one accidental tap away.
- Spinners and busy overlays are small and centered, and the interface stays visible beneath them.
- `prefers-reduced-motion` removes non-essential movement while preserving state feedback.

## Icons and Marks

Provider icons come from familiar logos so users recognize their own accounts at a glance. The
wallet mark, navigation icons, and token marks share a rounded 1.7px stroke language. The Fliud
logo is a simple lowercase wordmark with a period, matching the tone: personal, unforced, complete.

## The Emotional Goal

Fliud should feel like a place where money is handled carefully on your behalf. You should feel:

- **Relaxed:** nothing flashes or pressures you. The balance is readable at a glance, and errors are
  explained in plain language with a way forward.
- **Respected:** the interface does not pretend money is a game. It shows fees, windows, and
  confirmations before you commit.
- **Private:** identity comes first, technical addresses stay secondary, and sensitive recipient
  data is encrypted in the browser with keys only your wallet can derive.
- **In control:** claims pay only your bound wallet, bulk actions show their cost, and destructive
  account actions ask before they run.

Softness is how that care looks. The product should lower your shoulders, not raise your guard.

## Screenshot Gallery

The `images/` folder contains simulated product captures across desktop, tablet, and mobile. They
are built from the real stylesheet and component structure to stay faithful to the shipped design,
with sample names, balances, and activity added for realism. They are design references, not live
account data.

### Desktop

![Home in light mode with balance, stacked account marks, and asset list](images/home-desktop-light.png)

*Home: quiet balance, stacked identity marks, actions, assets, and recent activity.*

![Account popover with copy rows and link actions](images/home-account-menu-desktop-light.png)

*Account popover: linked identities first, wallet address last, then link actions.*

![Send form with recipient preview, amount, and fee breakdown](images/send-desktop-light.png)

*Send: recipient preview, exact amount, fee breakdown, and press-and-hold confirmation.*

![Receive page with linked identities, QR selector, and payment link](images/receive-desktop-light.png)

*Receive: linked identities before the wallet, QR selector, and shareable payment link.*

![Inbox with unclaimed identity payments](images/inbox-desktop-light.png)

*Inbox: unclaimed payments with claim windows and clear claim actions.*

![Transactions grouped by day with filters and statement export](images/transactions-desktop-light.png)

*Transactions: grouped activity, filters, status pills, and statement export.*

![Profile with linked accounts and settings](images/profile-desktop-light.png)

*Profile: linked accounts, account linking, auto-lock, appearance, and sign out.*

![Home in dark mode](images/home-desktop-dark.png)

*Home in dark mode: stepped surfaces, faint hairlines, and soft elevation.*

![Claim success dialog with receipt actions](images/claim-success-desktop-light.png)

*Claim confirmation: the payment arrives, the receipt stays shareable.*

![Wallet ready activation dialog](images/activation-modal-desktop-light.png)

*Wallet ready dialog: activation explained in one calm step.*

![Payment link prefilled in Send](images/payment-link-event-desktop-light.png)

*Payment link event: recipient, amount, and token prefilled for review.*

### Tablet

![Home on tablet](images/home-tablet-light.png)

*Home at tablet width with the floating bottom navigation.*

![Send on tablet](images/send-tablet-light.png)

*Send at tablet width.*

![Receive on tablet](images/receive-tablet-light.png)

*Receive at tablet width: identity list, address, picker, QR, and link actions flow in one column.*

![Inbox on tablet](images/inbox-tablet-light.png)

*Inbox at tablet width.*

### Mobile

| Home | Home dark | Inbox |
| --- | --- | --- |
| ![Home on mobile in light mode](images/home-mobile-light.png) | ![Home on mobile in dark mode](images/home-mobile-dark.png) | ![Inbox on mobile](images/inbox-mobile-light.png) |

| Send | Receive | Receive dark |
| --- | --- | --- |
| ![Send on mobile](images/send-mobile-light.png) | ![Receive on mobile with identity picker above the QR preview](images/receive-mobile-light.png) | ![Receive on mobile in dark mode](images/receive-mobile-dark.png) |

| Claim success | Account menu |
| --- | --- |
| ![Claim success dialog on mobile](images/claim-success-mobile-light.png) | ![Account popover on mobile](images/account-menu-mobile-light.png) |

*Mobile moves navigation to a floating bottom bar, stacks cards in one column, and keeps the
picker directly above the QR preview.*
