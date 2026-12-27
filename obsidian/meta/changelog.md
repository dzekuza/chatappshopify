---
tags: [meta, changelog]
updated: 2026-08-25
---

# Changelog

Chronological log of notable changes to the project. Newest first.
This is a human-curated log — not a mirror of `git log`. Record *why*, not just
*what*; the diff already covers *what*.

## 2026-12-27 — Editable reply email, chat link on the shopper's domain
- ohubo asked for its own wording, so the subject and text of the reply email are now per-shop settings with placeholders. The greeting uses the shopper's first name if it is a plain word.
- The "Continue the chat" link opens the storefront the shopper was on (ohubo.com), not the primary domain (checkout.ohubo.com). See [[reply-email]].

## 2026-12-27 — Orby emails agent replies itself (Resend)
- Shoppers who left now get the agent's reply by email from the shop's own Resend account, because Klaviyo refused transactional status. New Settings card "Email replies"; Telegram and admin say whether it was sent. Klaviyo stays as the fallback event. See [[reply-email]], ADR-0006.
- Opening the email's resume link on another device moves the conversation to a new id (closes the ADR-0005 residual risk). The original device then starts a fresh thread.

## 2026-12-24 — Telegram no longer promises an email to shoppers who left
- ohubo: Klaviyo refused transactional status for the `Orby Agent Reply` email, so shoppers not subscribed to marketing never get it. The confirmation now asks the agent to reply by email and shows the address. The Klaviyo event is still tracked.

## 2026-12-15 — Product search: one search per model, no result count

- `searchProducts` takes `queries` (one per product); a several-word search that
  finds nothing is retried word by word (`app/product-search.server.ts`). Both
  chat routes. Keyword searches now sort by relevance.
- The "Searching products" step no longer shows a result count.

## 2026-12-13 — Thinking steps while Orby replies
- The chat shows what the tools are doing (search term, result count and thumbnails, order lookup, handoff, page opening) with a running timer, in place of the three dots. Sent as `AICW_STATUS` comments in the text stream, only when the widget asks with `status: true`, so cached older widgets never see them. Storefront only.

## 2026-12-13 — Product cards stay in the chat; 14px reply text
- A reply that opened the product page lost its card when the history was re-rendered (only text is stored). The widget now keeps the cards in `localStorage` (last 10 per conversation) and restores them.
- A reply that links to or opens a product without searching now gets its card from a lookup by handle (`productHandlesIn`, `productCardsFor`). Storefront chat only, not the admin preview.
- `.aicw-message-paragraph` and `.aicw-message-list` are 14px.

## 2026-12-13 — Widget survives storefront re-renders; storefront links; no card-only replies
- ohubo reported: chat closed after Orby opened a product page; the model-chooser answer was
  sometimes only a card, or linked to `checkout.ohubo.com`. Web app deployed by push; the Shopify app version (theme extension) failed in CI: it needs `[network_access] allowed_sources`. Declared `allowed_sources = []` in both app configs.
- **Widget:** a React storefront with a failed hydration (#418) re-renders the document and left an
  empty `#ai-chat-widget-root`. The widget now moves its live nodes into the new element.
- **Links:** the widget sends `storefrontOrigin`; product, collection, page, blog and policy links on
  the primary (checkout) domain are re-homed onto it before the model sees them
  (`app/storefront-links.server.ts`).
- **Text:** the last model step cannot call tools, and a reply with no text is asked for once more
  (`app/chat-text-reply.server.ts`), in both chat routes.

## 2026-11-30 — Shopper presence, chat resume, and emailing agent replies to shoppers who left
- ohubo asked whether they can see a shopper left the chat, and whether a shopper can continue
  later. See ADR-0005 and [[klaviyo-agent-reply-flow]].
- **Presence:** new `Conversation.lastSeenAt` / `leftAt` (migration
  `20261130120000_add_conversation_presence`). The widget's messages poll writes `lastSeenAt`
  (throttled to ~30 s); panel close, tab hidden and `pagehide` send a beacon that sets `leftAt`.
  Admin conversation page shows "Online" / "Left 5 min ago"; the list shows "Online". The Telegram
  confirmation after a swipe-reply now says whether the shopper has the chat open or will get it by
  email (and escapes the customer name, which went into HTML-mode messages unescaped before).
- **Resume:** `aicw-conversation-id` and `aicw-contact` now live in `localStorage` for 7 days
  (sliding), with old `sessionStorage` values adopted once. A `?aicw=open&rt=<token>` link reopens a given
  conversation via a single-use 7-day token (the raw id never goes in a URL), but only once the server confirms the shopper's email matches it. Agent replies no
  longer render twice when history and the first poll race (polls now wait for the history).
- **Email:** an agent reply to a shopper gone for over a minute tracks a Klaviyo
  `Orby Agent Reply` event (reply text + resume link) when the shop has Klaviyo connected and the
  shopper gave an email. The merchant builds the flow once.

## 2026-11-27 — Product links from the shop's checkout/myshopify host open on the storefront
- ohubo reported that "Help me choose" ended with "taking you to the product page now" and the page
  never changed. Shopify's `Product.onlineStoreUrl` points at the shop's primary domain, which on
  ohubo is `checkout.ohubo.com` (Hydrogen serves `ohubo.com`). The widget's `navigateToProduct`
  same-origin guard rightly refused that host, so nothing happened.
- `ai-chat-widget.js` gained `toStorefrontUrl()`: a `/products/…` url whose host is plainly the same
  shop (`*.myshopify.com`, or a sibling subdomain of the current host such as `checkout.`) is moved
  onto `window.location.origin`, keeping path, query and hash. Applied to the navigate target, product
  card hrefs and links inside chat text. Unrelated hosts are left untouched, and the same-origin
  guard still runs after the rewrite, so model output can never send the shopper off-site.
- Known edge: on a two-label public suffix (e.g. `.co.uk`) a `/products/` link to another shop on
  the same suffix is also moved onto the current store (lands on this store, never off-site).

## 2026-11-03 — Starting a chat can now create a Shopify customer and/or a Klaviyo profile
- Until now, the name/email/phone a shopper gives to start a chat (`apps.chat-widget.chat.tsx`'s
  contact gate) was written only to this app's own `Conversation` table — never synced anywhere else.
  Asked by the project owner; see ADR-0002 for the reasoning.
- New `app/shopify-customer-sync.server.ts`: looks up a Shopify customer by email, `customerCreate`s
  one (tagged `"AI Chat Widget"`) if not found. **Opt-in per shop** — a "Create a Shopify customer for
  each new chat" switch in the new Settings "Customer sync" card, off by default
  (`WidgetSettings.syncCustomersToShopify`). Needs the new `write_customers` scope (added to both
  `shopify.app.*.toml` configs).
- New `app/klaviyo.server.ts`: `POST /api/profiles/` (plain create, not the upsert `/api/profile-import/`
  endpoint — see ADR-0004 for why), treating a 409 as "already exists, skip". No-ops unless the shop
  has set a Klaviyo private API key in the same "Customer sync" card
  (`WidgetSettings.klaviyoApiKey`).
- **Deliberately create-only on both sides, never update an existing match** — the chat widget is a
  public, unauthenticated form, so updating on a match would let anyone type a real customer's email
  alongside a fake name/phone and have it silently overwrite that customer's real record. Caught by a
  background security review and fixed same-session, before production ever saw the unsafe version —
  see ADR-0003 and ADR-0004 (the latter also closes a subtler identity-check gap on the Klaviyo side,
  and adds the Shopify opt-in toggle).
- Both syncs run fire-and-forget via `waitUntil` (same `background()` pattern as
  `telegram.server.ts`'s notifications) — a sync failure or Klaviyo being unreachable never blocks or
  fails the shopper's chat. Each retries once without the phone number if the receiving API rejects it
  specifically for its format, since the widget collects phone as unvalidated free text.

## 2026-08-25 — video timestamps on knowledge entries

- A knowledge entry with an attached video can now carry a start/end time, so
  the assistant can say "that's shown from 0:10 to 0:15" and hand the shopper a
  player that opens at 0:10 and stops at 0:15.
- The range travels as a `#t=start,end` media fragment on the URL, because the
  model's reply text is the only channel between the server and the players —
  there is no structured media payload in the stream.
- Both chat backends (`apps.chat-widget.chat.tsx`, `app.chat-widget.preview.tsx`)
  and all three players (storefront widget, admin preview, activity transcript)
  had to change together; the widget is vanilla JS and shares no code with the
  React side by design.

## 2026-08-25 — vault initialised

- Project brain scaffolded from the shared `.project-brain` template: vault,
  root shims (`AGENTS.md` / `CLAUDE.md` / `.cursorrules`), and the three Claude
  Code hooks that keep this vault in sync.
