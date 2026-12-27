---
tags: [meta, status]
updated: 2026-12-27
---

# Current status — chatappshopify

> [!info] How to use this note
> The **live snapshot** of the project. Read it first when a session starts; rewrite
> it (don't append) whenever the state changes. History belongs in [[session-log]]
> and [[changelog]], not here.

**Last updated:** 2026-12-27

## Current focus

**2026-12-27 — Editable reply email text, chat link on ohubo.com (merged to main).**
Resend emails confirmed working by ohubo. Next: paste ohubo's text
into Settings → Email replies. See [[reply-email]].

**2026-12-15 — One search per model, no result count (pushed).** Client
saw "Vela Lyra — 0 results". Next: ask about Vela and
Lyra on ohubo.com.

**2026-12-13 — Thinking steps, persistent product cards, 14px text (pushed, acc2eb0).**
Unknown until live: whether Shopify's app proxy passes the steps through as
they happen or holds them until the end (then only the timer shows).
Typecheck, lint and build pass; not tried on a live store. Next: commit and
push, then ask for a recommendation on ohubo.com and check the card shows and
stays after the product page opens.

**2026-12-13 — ohubo widget fixes (pushed).** Web app deployed by push; the Shopify app version (theme extension) failed in CI: it needs `[network_access] allowed_sources`. Chat survives the storefront's
re-render, links follow the shopper's domain, no card-only replies (see [[changelog]]). Next: run the model chooser on ohubo.com. Older items below.

**2026-11-30 — Fallback cooldown scoped per credential (uncommitted).** The
fallback (pushed in 234614a) now keys its 2-min "skip overloaded model" cooldown
by shop (own key) or `shared-key`, not by model alone. Model review: keep
`gemini-3.5-flash-lite` as default (fastest, $0.30/$2.50 per 1M tokens);
`gemini-3.6-flash` (ohubo's pick) is overloaded and doubles in price on
2027-01-01; see [[session-log]] for the full comparison.

**2026-11-30 — Gemini fallback for slow/overloaded models (pushed, 234614a).**
ohubo's chat took 2 m 44 s to answer "Hello" and never answered "Labas" (Vercel
killed it at 300 s). Cause: Google-side overload of `gemini-3.6-flash` (503
"high demand" or no tokens for minutes) and no timeout on our call. New
`app/gemini-fallback.server.ts` (`withModelFallback`) re-runs a step on
`fallbackGeminiModel()` (gemini-3.5-flash-lite) if the chosen model errors or
shows no output in 10 s, then skips the overloaded model for 2 min; both chat
routes also cap a stalled reply (`timeout: { chunkMs: 30s, totalMs: 120s }`).
Tested against ohubo's real key: 12 s, then 0.6 s and 2.3 s. **Not committed
or pushed.** Separately: the shared `GEMINI_API_KEY` in local `.env` returns
403 "billing account has an outstanding balance" — if prod uses the same key,
every shop without its own key gets no AI replies. Needs payment in Google AI
Studio; not verified against prod's env.

**2026-11-30 — Presence + resume deployed.** e3ef508 (with 41f0f65, a82506c) pushed; Vercel build applied `20261130120000_add_conversation_presence` and `20261130130000_add_conversation_resume_token`; theme extension released as `orby-ai-chat-widget-89`. Not yet tested on a live store. Merchant must build the Klaviyo flow (`backend/klaviyo-agent-reply-flow.md`) and the Klaviyo key needs `events:write`. Open risk (ADR-0005): resume link can be abused via a chat started with someone else's email; fix = new conversation id on claim, not built.

**2026-11-30 — Shopper presence + chat resume built (committed locally, not pushed).**
Admin and Telegram now show whether a shopper has the chat open ("Online" /
"Left 5 min ago"); the conversation id and contact persist 7 days in
`localStorage`; an agent reply to a shopper who left goes out as a Klaviyo
`Orby Agent Reply` event with a `?aicw=open&rt=<token>` resume link. Needs: push
(runs migrations `20261130120000_add_conversation_presence` and
`20261130130000_add_conversation_resume_token` on deploy), then
ohubo builds the Klaviyo flow ([[klaviyo-agent-reply-flow]]) and needs
`events:write` on its Klaviyo key. Not yet checked against a live store.

The DB-read batching (635c235) and storefront-origin product links are
pushed and live.

## Done recently

- **Batched the 6 per-turn DB reads into one `$transaction`
  (uncommitted).** `knowledgeEntry.findMany` / `storeAudit.findUnique` /
  `catalogProduct.findMany` / `catalogSync.findUnique` / `storePage.findMany`
  / `catalogEntry.findMany` only ever depend on `session.shop`, but were 2
  separately-awaited calls followed by a `Promise.all` of the other 4 — with
  `connection_limit=1`, `Promise.all` doesn't actually parallelize anything
  (the pool queues them on the one connection anyway), so this was 6 full
  serial network round trips to Supabase on every chat turn, worse on a
  workflow's final "recommend a product" turn which has its own extra writes
  first. Replaced with a single `prisma.$transaction([...])` array in both
  `apps.chat-widget.chat.tsx` and the admin preview route
  (`app.chat-widget.preview.tsx`), which shares the same pattern. Did not
  touch `connection_limit` itself (that's a deliberate tradeoff from a past
  pool-timeout incident — see `.env.example`) or the `searchProducts`
  Admin GraphQL query's `first: 25`/nested `variants`/`collections` cost when
  a shop has knowledge-collection scoping configured (ohubo has 2) — a
  secondary, smaller suspect, left alone since narrowing it previously
  caused the "only Mira ever recommended" regression (see the code comments
  on `usesCodeSideCollectionFilter`). Not yet confirmed to actually fix the
  reported slowness live — needs ohubo to re-test after this ships.
- **Storefront-origin product links (committed locally, not pushed).**
  `toStorefrontUrl()` in `ai-chat-widget.js` moves a `/products/` url from the
  shop's own hosts (`*.myshopify.com`, sibling subdomains like `checkout.`)
  onto `window.location.origin` before the same-origin navigate guard, and for
  product cards and in-text links. Fixes "Help me choose" ending without a page
  change on ohubo. Needs a push (Vercel web app serves `/widget/*`, which ohubo
  proxies; the CI `shopify app deploy` ships the theme-extension copy).
- **"Take over" button on the admin conversation page (uncommitted).**
  Merchant can now pause the AI immediately, without typing a reply first —
  useful to claim a conversation while composing a longer answer. New
  `intent === "takeOver"` branch in `app.activity.$conversationId.tsx`'s
  action (calls the existing `markHumanTookOver` helper, no ChatMessage
  created), a `<s-button icon="person">` in the header (right-aligned via
  `<s-stack direction="inline" justifyContent="space-between">`), shown
  whenever the conversation isn't already `aiPaused`. The shopper still
  sees the "team member joined" notice/badge within a poll cycle even
  though no reply was sent, since that's driven by the flag, not by an
  agent message existing. A Polaris-prop review found nothing to fix.
- **Sentinel-stripping regexes widened + in-thread "team member joined"
  notice** (committed & pushed, `f2e491c`). A real screenshot showed
  `<!--AICW_HANDOFF-->`
  left unstripped in a shopper-facing bubble. Fetched the actual live
  `ai-chat-widget.js` from ohubo.com and diffed it byte-for-byte against the
  repo source — identical, so it wasn't a stale-deploy issue (ruled that
  theory out directly this time instead of assuming). Real cause: all four
  client-side sentinel regexes (`PRODUCTS`/`NAVIGATE`/`WORKFLOW_OPTIONS`/
  `HANDOFF`, in `extractProductCards`) required an exact `\n\n` separator,
  but the model's own reply text can end with extra trailing whitespace,
  pushing the actual gap past exactly two newlines. Widened all four to
  `\s*` (any amount of leading whitespace, including none) — a
  widget-parity review confirmed this can't cause false-positive stripping
  elsewhere. Also added a new `appendSystemNotice()` — a centered green pill
  ("A team member has joined the conversation") inserted directly into the
  message list the moment `aiPaused` flips true, once per transition, on
  top of the existing composer-area status bar. Deliberately not
  retroactively synthesized on page-reload history restore (no "transition"
  concept there) — a reviewer agreed that's a reasonable scope limit, not a
  gap worth chasing.
- **`<s-scroll-box>` replaced with plain CSS overflow divs, everywhere in
  Activity** (committed & pushed, `cc61c0d`). First fix (table → `<s-stack>`
  of rows, see
  below) still left `<s-scroll-box maxBlockSize="...">` in place as the
  outer scroll container for both the conversation list and the message
  thread — and it _still_ didn't clip/scroll correctly: a live screenshot
  showed the reply `<Form>` (a sibling right after the scroll-box in the
  DOM) visually overlapping earlier message bubbles, meaning the scroll
  box's children were painting past its assigned height instead of being
  clipped. Same failure mode as the table, just one layer deeper. Both
  scroll regions in `app/routes/app.activity.tsx` and
  `app.activity.$conversationId.tsx` now use a plain `<div>` with real CSS
  `overflow-y: auto` + `max-height` (`.scrollRegionList` 640px /
  `.scrollRegionThread` 480px in the renamed
  `app/styles/activity.module.css`, formerly
  `activity-conversation-list.module.css`) instead of trusting the Polaris
  component. Each div carries `role="region"` + `aria-label` +
  `tabIndex={0}` (WAI-ARIA's scrollable-region pattern — needed so keyboard
  users can actually focus/scroll the region, since `<s-scroll-box>`
  apparently handled that internally and jsx-a11y's default
  `no-noninteractive-tabindex` role allowlist doesn't include `"region"`, so
  both spots carry a narrow, commented `eslint-disable-next-line` for it —
  a widget-parity-style review flagged the missing tabIndex before this was
  added). Invoked via the `polaris-ui-expert` skill, which also confirmed
  the diagnosis and that mixing plain HTML containers into the Polaris tree
  is already an established pattern in both these files (`<Form>`,
  `<Outlet />`, the `<a>` row from the first fix).
- **Activity conversation list no longer uses `<s-table>`** (committed &
  pushed, `03d0240`). `<s-scroll-box maxBlockSize="640px">` wrapping
  `<s-table>` never actually constrained/scrolled it — the list just grew
  and the whole admin page scrolled past it (seen live, screenshot).
  `TableProps$1` has no `overflow`/size props at all (it's designed for
  pagination, not ancestor-constrained scrolling — confirmed via
  @shopify/polaris-types). Replaced with a plain `<s-stack>` of rows, each
  a real `<a>` (not `<s-link>`, which has no block/card layout props).
- **AI sends a short holding reply once a human's been requested**
  (committed & pushed, `5149708`). New `NEEDS_HUMAN_HOLDING_MESSAGE` constant +
  early-return branch in `apps.chat-widget.chat.tsx`, right after the
  `aiPaused` check: once `conversationRecord.needsHuman` is true (shopper
  asked for a human on an _earlier_ turn) and no one's joined yet
  (`aiPaused` still false), every further message gets the same short
  "I've flagged this for our team…" reply instead of a full AI turn with
  tool calls — the turn that actually _requests_ the handoff still gets a
  full reply, since `conversationRecord` reflects pre-turn state.
  `HANDOFF_TOOL_INSTRUCTION` reworded to stop telling the model to promise
  ongoing full help it won't actually give. Requested by ohubo after
  confusingly getting full AI answers each time while waiting for a reply.
  Part of a wider QA pass on the handoff flow — see [[session-log]] for the
  full item-by-item verdict (most of ohubo's other reports turned out to be
  them testing in a ~15-minute window before that day's deploys had gone
  live; items 4 (email fallback) and 5 (plan gating) were answered without
  needing a code change).
- **Storefront widget: handoff status UI** (committed & pushed, `1692c6e`).
  When the AI calls `requestHumanHandoff`, the widget shows a "Connecting
  you with a team member…" loader immediately (a flag-only `AICW_HANDOFF`
  sentinel on the reply stream), then switches to a green "A team member
  has joined" badge once `aiPaused` is confirmed true via the existing
  `apps.chat-widget.messages.tsx` poll (which now also returns
  `needsHuman`/`aiPaused`, so the status resyncs correctly across a page
  reload). New `renderHandoffStatus()` + `.aicw-handoff-status` in
  `ai-chat-widget.js`/`.css`. Admin preview deliberately untouched — it has
  no persisted Conversation row, so there's no handoff state for it to show.
- **Activity is now a two-column single page** (committed & pushed,
  `244de74`). `app/routes/app.activity.tsx` is a layout route: left column
  (conversation list) + `<Outlet />` right column. `app.activity_.$conversationId.tsx` → `app.activity.$conversationId.tsx`
  (dropped the trailing underscore so it nests per React Router's
  flat-routes convention) now renders content-only for the right panel; a
  new `app.activity._index.tsx` covers the empty state when nothing's
  selected. One 5s live-poll in the parent covers both panels.
- **AI pause on human takeover** (committed & pushed, `cb2b80d`). New
  `Conversation.aiPaused` column, `app/conversation-handoff.server.ts`
  (`markHumanTookOver`) called from the admin reply action and
  `telegram.webhook.tsx` so the AI stops replying once a human agent sends
  a message. Admin conversation page shows an "AI replies paused" banner
  with a "Resume AI" button (never cleared automatically). Admin Activity
  pages also started polling live in this same commit.
- Starting a chat can create a Shopify customer (opt-in, off by default —
  `WidgetSettings.syncCustomersToShopify`) and/or a Klaviyo profile (opt-in
  via connecting an API key). Both create-only, never update an existing
  match. Two rounds of background security review caught and got fixed
  same-session, before any unsafe version reached production — see
  [[changelog]] 2026-11-03 and ADR-0002 through ADR-0004 in
  [[decisions-log]]. New `app/shopify-customer-sync.server.ts` and
  `app/klaviyo.server.ts`, new "Customer sync" Settings-page card, new
  `write_customers` scope.
- Video timestamps on knowledge entries — see [[changelog]] 2026-08-25.
- Vault initialised.

## In progress

- The "Take over" button above is finished and verified (typecheck/lint/
  build clean, a Polaris-prop review found nothing to fix) but **not
  committed, not pushed**. No database/migration changes needed.
- The DB-batching fix above is typecheck-clean but **not committed, not
  pushed, and not verified against a live Vercel deploy** (can't measure
  real Supabase round-trip latency locally).

## Next up

- Commit and push the DB-batching fix, then have ohubo re-test whether the
  Buyer's Guide / "suggest a product" turn still feels slow.
- Commit and push the Take over button, then have ohubo re-test the whole
  handoff flow end to end — AI pause, status badge/notice, holding reply,
  sentinel stripping, Take over, and Activity's scrolling (which took three
  attempts to actually fix) — now that everything should finally be live
  and correct at once.
- **Email fallback for shoppers who've left the site before an agent
  replies** (ohubo asked for this) — there's no email-sending
  infrastructure anywhere in this repo at all. This would be a new feature
  (provider, sending domain, template, send-timing logic) on the scale of
  the Telegram integration, not a quick fix. Needs a real scoping decision
  before starting.
- **Deploy the `shopify.app.dev.toml` config** — the `write_customers` scope
  change (and everything since) only went out for the prod config
  (`shopify app deploy --config ai-chat-app`, via `deploy-prod.yml` CI).
  The dev app/config has no CI step — still needs `npm run deploy --
config dev` by hand.
- Fill the rest of the architecture/backend vault notes
  (`obsidian/architecture/*`, `obsidian/backend/*`) from the real codebase —
  still mostly unfilled `wip` templates from the vault scaffold.

## Blockers & open questions

- **No rate limiting on conversation creation.** Flagged by the second
  security review (ADR-0004) and deliberately not solved there: an opted-in
  shop's Shopify/Klaviyo sync could still be spammed by scripted requests
  using unique fake emails each time, creating junk records (and, for
  Klaviyo specifically, inflating the merchant's bill — Klaviyo prices by
  profile count). The free-plan monthly conversation cap
  (`countConversationsThisMonth`) only bounds this on free-plan shops; paid
  plans have unlimited conversations. Needs a real decision (a distributed
  rate limiter like Upstash is a new dependency) before treating this as
  closed.

## Environment

- **Run:** `npm run dev` (`shopify app dev` — local dev, tunnel, injects
  Shopify env vars, runs `prisma migrate deploy` first)
- **Deploy:** `git push` to `main` triggers Vercel (web app) + GitHub Actions
  (`shopify app deploy --config ai-chat-app`, prod Shopify config only); the
  dev app/config needs a manual deploy — see CLAUDE.md's "Deploying" section.
- **Known issues:** the dev-config scope deploy gap, the rate-limiting
  question above, and the missing email-fallback feature are the open items.
