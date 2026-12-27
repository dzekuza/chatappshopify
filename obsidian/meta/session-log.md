---
tags: [meta, session-log]
updated: 2026-12-27
---

# Session log

Append-only record of **what each working session changed and where it left the
project**. Newest first. Keep entries short (3–6 lines). Notable user-facing or
architectural changes also go in [[changelog]] / [[decisions-log]]; the live
snapshot lives in [[status]].

Entry format:

```
## YYYY-MM-DD HH:MM — one-line summary
- **Changed:** files / areas touched and why
- **Status:** what works now, what is half-done
- **Next:** the first thing to do next session
```

## 2026-12-27 — Editable reply email text, link to ohubo.com

- **Changed:** `reply-email-template.ts` (new), `reply-email.server.ts`, settings card, `conversation-handoff.server.ts`, chat route, migration `20261228090000_add_reply_email_template`.
- **Status:** ohubo confirmed the Resend emails work. Typecheck, lint, build and rendered samples pass. Merged to main; new text not sent live yet.
- **Next:** paste ohubo's text (in [[reply-email]]) into Settings → Email replies, test one reply.

## 2026-12-27 — Reply emails via Resend

- **Changed:** `reply-email.server.ts` + settings card (new), `conversation-handoff.server.ts`, Telegram webhook, admin conversation page, widget resume call, migration `20261227120000_add_reply_email`.
- **Status:** typecheck, lint, build and a check with fake Resend/DB pass. Merged to main; no real email sent yet.
- **Next:** enter the Resend key and From address, test one reply after leaving a chat.

## 2026-12-15 — search models separately, hide result counts

- **Changed:** `product-search.server.ts` (new), both chat routes, status step type.
- **Status:** typecheck, lint, build and a stand-in search test pass; committed
  and pushed, not tried with the real model.
- **Next:** ask about Vela and Lyra on ohubo.com.

## 2026-12-13 — Thinking steps in the chat
- **Changed:** `product-card-stream.server.ts`, chat route, widget JS/CSS.
- **Status:** checks pass, indicator seen in a headless-Chrome harness; uncommitted.
- **Next:** push, then watch on ohubo.com that steps arrive live through the app proxy.

## 2026-12-13 — Product cards persist in chat; 14px reply text
- **Changed:** widget JS/CSS, `apps.chat-widget.chat.tsx`, `product-card-stream.server.ts`.
- **Status:** typecheck, lint, build pass; uncommitted, not tried on a live store.
- **Next:** commit, push, test a recommendation on ohubo.com.

## 2026-12-13 — ohubo: widget closed after navigation, card-only / checkout-link answers
- **Changed:** widget `keepMounted` + `storefrontOrigin`; new `storefront-links.server.ts`,
  `chat-text-reply.server.ts`; both chat routes; workflow prompt.
- **Status:** typecheck, lint, build pass; widget checked on live ohubo.com with the new JS swapped
  in; server changes checked with a mock model only. Web app deployed by push; the Shopify app version (theme extension) failed in CI: it needs `[network_access] allowed_sources`.
- **Next:** Run the model chooser on ohubo.com.

## 2026-11-30 — Per-credential fallback cooldown + Gemini model/price review

- **Changed:** `withModelFallback` takes a `cooldownScope` (shop domain for own-key shops,
  `"shared-key"` otherwise) so one shop's slow key can't move other shops off their model — flagged by
  the automated security review of 234614a. Uncommitted.
- **Model review (ohubo key, chat prompt + tool call):** 3.5-flash-lite 1.3–1.7 s ($0.30/$2.50 per 1M);
  3.1-flash-lite 2.4 s / 22.8 s ($0.25/$1.50); 3.6-flash and 3.8-flash 503 overloaded ($0.75/$3.75,
  doubling 2027-01-01); 3-flash-preview called the tool 4× and returned no text; 2.5-flash-lite "no longer
  available to new users". No model change made.
- **Next:** commit + push the cooldown fix; suggest ohubo moves from 3.6-flash to 3.5-flash-lite.

## 2026-11-30 — Fallback model when Gemini is overloaded (ohubo 3-min replies)

- **Changed:** new `app/gemini-fallback.server.ts` (`withModelFallback`: 10 s first-output timeout,
  falls back to `fallbackGeminiModel()` from `gemini-model.server.ts`, 2-min cooldown on 5xx/timeouts);
  wired into `apps.chat-widget.chat.tsx` and `app.chat-widget.preview.tsx`, plus
  `timeout: { chunkMs: 30_000, totalMs: 120_000 }` on both `streamText` calls.
- **Why:** Vercel logs showed the 14:08 UTC chat POST killed at 300 s and the 14:09 one finishing at
  14:12; direct tests showed `gemini-3.6-flash` hanging 120 s+ or 503 "high demand" on ohubo's key, while
  `gemini-3.5-flash-lite` answered in <1 s.
- **Status:** typecheck + lint clean; tested with ohubo's real key (12 s, then 0.6 s / 2.3 s). Not committed.
  Also found the shared `GEMINI_API_KEY` in local `.env` gets 403 "outstanding balance".
- **Next:** commit + push; pay the Google AI Studio balance (and confirm prod uses that key).

## 2026-11-30 — Presence + resume pushed and deployed

- **Changed:** pushed 41f0f65, a82506c, e3ef508 to origin/main.
- **Status:** Vercel prod build applied both migrations; Shopify CI released `orby-ai-chat-widget-89`. Live store and Klaviyo email untested.
- **Next:** test on ohubo (Online badge, resume on same device, offline reply email); merchant creates Klaviyo flow; decide on the new-id-on-claim fix.

## 2026-11-30 — Built shopper presence, chat resume and offline agent-reply email

- **Changed:** migration `20261130120000_add_conversation_presence`; new `app/presence.server.ts`;
  messages route (heartbeat + beacon `action`); `conversation-handoff.server.ts`
  (`notifyOfflineShopper`, `buildResumeUrl`); `klaviyo.server.ts` (`trackAgentReply`); admin
  conversation page + list badges; Telegram reply confirmation; widget storage, resume link, beacon.
  Docs: ADR-0005, [[klaviyo-agent-reply-flow]].
- **Status:** typecheck + lint pass; widget checked in a browser test page with mocked endpoints
  (resume link, gate → history, close/pagehide beacon, reload restore, legacy sessionStorage
  adoption); presence rules unit-checked. Committed locally, not pushed.
- **Next:** push, check on ohubo.com (admin badge, Telegram note, Klaviyo event), then ohubo builds the flow.

## 2026-11-27 — Batched per-turn DB reads to fix slow "suggest a product" replies

- **Changed:** `app/routes/apps.chat-widget.chat.tsx` and `app/routes/app.chat-widget.preview.tsx` —
  the 6 shop-scoped reads (`knowledgeEntry`, `storeAudit`, `catalogProduct`, `catalogSync`,
  `storePage`, `catalogEntry`) were 2 sequential `await`s + a `Promise.all` of 4, which under
  `DATABASE_URL`'s `connection_limit=1` (db.server.ts, intentional) is 6 full serial Supabase round
  trips before Gemini is even called. Replaced with one `prisma.$transaction([...])` in both routes.
- **Status:** typecheck clean. Uncommitted, not pushed, not verified against a live deploy (no way
  to measure real Supabase latency locally). Left the `searchProducts` Admin GraphQL query's
  `first: 25` cost (triggered when a shop has knowledge-collection scoping, as ohubo does) alone as
  a secondary suspect — narrowing it previously caused a known regression, see code comments.
- **Next:** commit, push, have ohubo re-test the Buyer's Guide recommendation turn for latency.

## 2026-11-27 — Storefront-origin product links (ohubo "Help me choose" navigation)

- **Changed:** `extensions/ai-chat-widget/assets/ai-chat-widget.js` — new `toStorefrontUrl()` /
  `isSameShopHost()`; used by `navigateToProduct`, `renderProductCards` and `appendSafeLink`.
- **Status:** typecheck + lint pass; helper unit-checked in Node against ohubo, myshopify, foreign and
  `javascript:` urls. Committed locally on `main`, not pushed (push = prod deploy).
- **Next:** push to deploy (Vercel serves `/widget/*` that ohubo proxies), then check "Help me choose"
  on ohubo.com lands on `https://ohubo.com/products/<handle>`.

## 2026-11-03 — "Take over" button for the admin conversation page

- **Changed:** ohubo asked for a button to take over a conversation
  outright. New `intent === "takeOver"` action branch in
  app.activity.$conversationId.tsx calling the existing
  `markHumanTookOver` helper directly (no reply message required), and a
  `<s-button icon="person">` "Take over" in the conversation header
  (right-aligned, hidden once already `aiPaused`). The shopper sees the
  "team member joined" notice within a poll cycle regardless of whether an
  actual reply exists, since that's poll/flag-driven.
- **Status:** typecheck/lint/build clean; a Polaris-prop review found
  nothing to fix. Not committed, not pushed.
- **Next:** Commit, push, have ohubo re-test the full flow.

## 2026-11-03 — Widget sentinel leak fix + in-thread "team member joined" notice

- **Changed:** Third round of live ohubo feedback. (1) A screenshot showed
  `<!--AICW_HANDOFF-->` left as raw visible text in a chat bubble. Fetched
  the live ai-chat-widget.js from ohubo.com and diffed it byte-for-byte
  against the repo source to rule out a stale deploy (identical — ruled out
  directly, not assumed). Real cause: the client's four sentinel-stripping
  regexes in extractProductCards required an exact `\n\n` before the
  literal, but the model's own text can end with extra trailing whitespace,
  pushing the gap past exactly two newlines. Widened all four to `\s*`. (2)
  User also wanted an in-thread indicator, not just the composer-area
  status bar, when a human joins — added `appendSystemNotice()`, a centered
  green pill inserted into the message list once per transition into
  `aiPaused`.
- **Status:** typecheck/lint/build clean; a widget-parity review confirmed
  no false-positive stripping risk from the regex widening, the forward
  references inside appendSystemNotice are safe (same pattern as existing
  appendMessage), and agreed not synthesizing the notice during
  restoreHistory() is a reasonable scope limit. Not committed, not pushed.
- **Next:** Commit, push, have ohubo do one full end-to-end re-test.

## 2026-11-03 — `<s-scroll-box>` replaced entirely with plain CSS overflow divs

- **Changed:** User sent a second live screenshot: after the table→list fix
  below, the reply composer in app.activity.$conversationId.tsx was now
  visually overlapping message bubbles. Root cause: `<s-scroll-box
maxBlockSize="...">` itself — not just `<s-table>` inside it — doesn't
  actually clip/scroll its content in this app; its children paint past its
  assigned height instead, so the `<Form>` sibling right after it in the DOM
  started overlapping. Ran the `polaris-ui-expert` skill per the user's
  request; it confirmed plain HTML containers mixed into the Polaris tree
  are already an established pattern here. Replaced both Activity scroll
  regions (conversation list, message thread) with plain `<div>`s using real
  `overflow-y: auto` + `max-height` in the renamed app/styles/activity.
  module.css (was activity-conversation-list.module.css). Added
  `role="region"` + `aria-label` + `tabIndex={0}` to each (WAI-ARIA's
  scrollable-region pattern — a background review caught that this was
  missing at first; jsx-a11y's default `no-noninteractive-tabindex` role
  allowlist doesn't include "region", so both carry a narrow commented
  `eslint-disable-next-line`, placed carefully since the directive only
  covers the literal next source line, not the next JSX-rendered line).
- **Status:** typecheck/lint/build clean. Not committed, not pushed.
- **Next:** Commit, push, have ohubo re-verify — this is the third pass at
  the same underlying Activity layout bug.

## 2026-11-03 — Activity conversation list didn't actually scroll (table → plain list)

- **Changed:** User sent a live screenshot showing the left Activity
  conversation list overflowing the whole admin page instead of scrolling
  inside its `<s-scroll-box maxBlockSize="640px">`. Root cause (confirmed
  via @shopify/polaris-types): `<s-table>` has no `overflow`/size props at
  all — it's built for pagination, not ancestor-constrained scrolling, so
  wrapping it in a scroll box was never going to clip it. Replaced the
  table with a plain `<s-stack>` of rows in app/routes/app.activity.tsx,
  each a real `<a>` (not `<s-link>`, which has no block/card layout props)
  styled via new app/styles/activity-conversation-list.module.css.
- **Status:** typecheck/lint/build clean; a Polaris-prop review confirmed
  the new markup is clean and backed the table diagnosis. Not committed,
  not pushed.
- **Next:** Commit and push together with the holding-reply fix below.

## 2026-11-03 — Real client QA on handoff flow + AI holding-reply fix

- **Changed:** ohubo (real merchant) reported 5 issues after testing the
  handoff flow by hand (translated from Lithuanian): AI doesn't go quiet
  after a human replies; AI should give a short notice instead of fully
  answering while waiting for a human; no "team member joined" message;
  can a reply also go by email if the shopper's left the site; does
  Telegram/Activity need a paid plan. Investigated with a direct read-only
  query against the live production DB for their actual test conversation
  (`28529b47-...`) plus `gh run list` deploy timestamps — their test window
  (17:19–17:22 UTC) was _before_ that day's AI-pause deploy finished
  (17:25), so items 1 and (partly) 3 were already fixed, just not live yet
  at test time. Confirmed via grep that Telegram/Activity have zero plan
  gating (item 5: works fully on Free). Confirmed via grep that there's no
  email-sending code anywhere in the repo (item 4: real feature, not a
  tweak). Item 2 was genuinely missing and got fixed: new
  `NEEDS_HUMAN_HOLDING_MESSAGE` + early-return in apps.chat-widget.chat.tsx
  — once a human's been requested (`needsHuman`) but hasn't joined
  (`aiPaused` still false), every further shopper message gets a short
  canned holding reply instead of a full AI turn with tool calls.
  `HANDOFF_TOOL_INSTRUCTION` reworded to match (stop telling the model to
  promise ongoing full help).
- **Status:** typecheck/lint/build clean. Not committed, not pushed.
- **Next:** Commit, push, have ohubo re-test everything fresh.

## 2026-11-03 — Storefront widget shows live human-handoff status

- **Changed:** `requestHumanHandoff` (apps.chat-widget.chat.tsx) now sets a
  `handoffRequested` flag, which `textStreamWithProductCardsAndNavigation`
  (product-card-stream.server.ts) turns into a new flag-only
  `AICW_HANDOFF` sentinel on the reply stream. The widget
  (ai-chat-widget.js/.css) parses it in `extractProductCards` and shows a
  "Connecting you with a team member…" loader via a new
  `renderHandoffStatus()` / `.aicw-handoff-status` element between the
  message list and composer. `apps.chat-widget.messages.tsx`'s existing 5s
  poll now also returns `needsHuman`/`aiPaused`, so once a human agent
  actually replies (aiPaused — see the AI-pause session below) the banner
  switches to a "A team member has joined" badge, styled to match
  `.aicw-message-agent`'s existing green exactly (a widget-parity review
  caught a slightly-off shade on the first pass, fixed).
- **Status:** typecheck/lint/build clean; widget-parity review confirmed the
  admin chat preview needs no change (it has no persisted Conversation row,
  so no handoff state to show — its stream helper never gets the sentinel
  param). Not committed, not pushed.
- **Next:** Commit and push.

## 2026-11-03 — Activity rebuilt as a two-column inbox page

- **Changed:** Reworked the admin Activity section from separate list/detail
  pages into one two-column page. `app.activity.tsx` is now a layout route
  (left: conversation list in a `<s-scroll-box>` + `<s-table>`; right:
  `<Outlet />`). Renamed `app.activity_.$conversationId.tsx` →
  `app.activity.$conversationId.tsx` (dropped the trailing underscore so it
  nests under the layout per the flat-routes dot convention) and stripped it
  down to content-only (no `<s-page>`/`<s-section>`). Added
  `app.activity._index.tsx` for the right panel's empty state. Removed the
  child route's own 5s poll since the parent's poll already revalidates the
  whole tree once both panels share a page.
- **Status:** `npx react-router routes` confirms the nesting; `npm run
typecheck`/`lint`/`build` all clean; a background Polaris-prop review of
  all three files found no issues. Not committed, not pushed — no DB changes
  needed for this one.
- **Next:** Commit and push.

## 2026-11-03 — Admin live-polling + AI pauses when a human agent takes over

- **Changed:** Admin Activity pages (`app.activity.tsx`,
  `app.activity_.$conversationId.tsx`) didn't revalidate after first load —
  added a 5s `useRevalidator` poll to both. Added `Conversation.aiPaused`
  (migration `20261103130000_add_ai_paused`, **not yet applied** — run
  `npx prisma migrate deploy`) and `app/conversation-handoff.server.ts`
  (`markHumanTookOver`), called from the admin reply action and
  `telegram.webhook.tsx` so the AI stops replying to a shopper once a human
  agent sends a message. `apps.chat-widget.chat.tsx` checks `aiPaused` and
  returns an empty reply instead of calling Gemini; `ai-chat-widget.js`
  drops the empty assistant bubble instead of showing a blank one. Admin
  conversation page shows an "AI replies paused" banner with a "Resume AI"
  button that clears the flag (never cleared automatically).
- **Status:** `npm run typecheck`/`lint` clean. Not committed, not pushed,
  migration not applied to any database.
- **Next:** Apply the migration, commit, and verify in a real embedded
  admin session (couldn't exercise this in-session — needs an authenticated
  Shopify admin + a live Telegram-linked shop to see the full handoff path).

## 2026-11-03 — Committed, deployed prod scope config, and fixed a second security review round

- **Changed:** Committed and pushed the chat-sync feature + ADR-0003 fix (`a828464`). A background
  review of that push flagged two more issues before production: `app/klaviyo.server.ts` switched from
  a `GET /api/profiles/?filter=equals(email,…)` pre-check + `POST /api/profile-import/` to a direct
  `POST /api/profiles/` (plain create), treating its 409 as "exists, skip" — closes a gap where the
  email-only pre-check couldn't see Klaviyo's phone-based identity matching. Error logging now strips
  `detail`/raw body everywhere (kept only `code`/`title`). Added
  `WidgetSettings.syncCustomersToShopify` (`Boolean @default(false)`, new migration) and a Settings
  toggle — the Shopify customer sync (previously unconditional for every shop) is now opt-in, same as
  Klaviyo already was structurally.
- **Status:** Fixed and verified (`npm run typecheck`/`lint`/`build` all clean) before any further
  deploy — see ADR-0004 in [[decisions-log]]. Pushed to `main`; the prod `deploy-prod.yml` CI run for
  the first commit (`a828464`) had already completed successfully
  (`shopify app deploy --config ai-chat-app`, run 41549980653) by the time this second review landed,
  so the fixed code's Vercel deploy supersedes whatever briefly went out — real-world exposure window
  was effectively nil (brand-new, unannounced endpoint behavior).
- **Next:** still need `npm run deploy -- --config dev` for the dev Shopify config (CI only covers
  prod). The rate-limiting gap ADR-0004 flagged is unresolved — see [[status]]'s blockers.

## 2026-11-03 — Fixed unauthenticated-overwrite bug in the chat-sync feature below

- **Changed:** `app/shopify-customer-sync.server.ts` (deleted `updateCustomer`; a matched email now
  returns/skips instead of updating) and `app/klaviyo.server.ts` (added `profileExistsByEmail` lookup;
  `/api/profile-import/` is now only called when it returns false). Both syncs are create-only now.
- **Status:** A background security review of the chat-sync feature below correctly flagged that
  `customerUpdate`/`profile-import`-on-a-match let anyone type a real customer's email into the
  (unauthenticated, public) chat widget alongside an arbitrary name/phone and have it silently
  overwritten in Shopify/Klaviyo. Fixed same-session, before any deploy — see ADR-0003 in
  [[decisions-log]]. `npm run typecheck`/`npm run lint` clean after the fix.
- **Next:** none for this fix. If "update an existing customer from chat" is wanted later, it needs
  `logged_in_customer_id` verification (see ADR-0003's consequences), not a reversion to this bug's
  shape.

## 2026-11-03 — Chat-start sync to Shopify customers + Klaviyo

- **Changed:** new `app/shopify-customer-sync.server.ts` (find-by-email then
  customerUpdate/customerCreate, tag `"AI Chat Widget"`) and `app/klaviyo.server.ts`
  (`POST /api/profile-import/`), both wired into `app/routes/apps.chat-widget.chat.tsx`'s
  conversation-creation block. New `WidgetSettings.klaviyoApiKey` field
  (`prisma/migrations/20261102235532_add_klaviyo_api_key`, migration applied to the dev DB), new
  `app/components/settings/klaviyo-section.tsx` + wiring in `app/routes/app.settings.tsx`. Added
  `write_customers` to `scopes` in both `shopify.app.ai-chat-app.toml` and `shopify.app.dev.toml`.
- **Status:** `npm run typecheck`, `npm run lint`, `npm run build` all clean. Not manually verified in
  a live embedded-admin session (would need a tunnel + installed dev store — out of reach here).
  **The scope change is not deployed** — `shopify app deploy` wasn't run for either config, so
  `admin.graphql` customer mutations will 403/no-op in production until it is, and existing merchants
  need to re-approve the new scope afterward (Shopify's `app/scopes_update` reconsent flow, already
  wired in this app).
- **Next:** deploy the scope change (`npm run deploy -- --config ai-chat-app` and
  `-- --config dev`), then verify a real chat conversation actually creates a Shopify customer and
  (with a test Klaviyo key set) a Klaviyo profile.

## 2026-11-03 — vault initialised

- **Changed:** project brain scaffolded (vault, shims, hooks).
- **Status:** skeleton only — architecture notes and catalogs still empty.
- **Next:** fill [[status]] and the architecture notes from the real codebase.
