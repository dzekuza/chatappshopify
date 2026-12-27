---
tags: [backend, klaviyo, merchant-setup]
updated: 2026-11-30
---

# Klaviyo flow: email agent replies to shoppers who left

> Fallback only: this event is not tracked when the shop has set up [[reply-email]].

When a human agent replies (admin conversation
page or Telegram) and the shopper has **left the chat for more than ~1 minute**,
`notifyOfflineShopper` in `app/conversation-handoff.server.ts` tracks a Klaviyo
event on the shopper's profile. A flow the merchant builds in Klaviyo turns that
event into the email. See [[decisions-log]] ADR-0005 for why it works this way.

## When the event fires

All of these must hold:

- the shop connected a Klaviyo **private** API key in Settings → Customer sync
  (`WidgetSettings.klaviyoApiKey`; needs the `events:write` scope, plus
  `profiles:write` which the chat-start sync already uses);
- the shopper gave an email in the chat gate;
- presence says they are gone: no widget poll for 75 s, a "left" beacon, or no
  presence recorded at all (conversations from before 2026-11-30), and that
  was more than 60 s ago (see [[presence]] below).

The Telegram confirmation tells the agent which case applied ("They have the
chat open…", "…reply to them by email: <address>", "…gave no email"). All cases: [[reply-email]].

## Event

- **Metric name:** `Orby Agent Reply`
- **Profile:** identified by email only (never phone — see ADR-0004).
- **Properties:**

| Property          | Example                                  | Use in the email                          |
| ----------------- | ---------------------------------------- | ----------------------------------------- |
| `reply`           | "Yes, the Lyra ships flat-packed…"       | the agent's message                       |
| `agent_label`     | "Support agent"                          | sender line (`WidgetSettings.agentLabel`) |
| `customer_name`   | "Jonas"                                  | greeting                                  |
| `conversation_id` | "3f2c…"                                  | reference only                            |
| `resume_url`      | `https://ohubo.com/?aicw=open&rt=Xk9…` | the "Continue the chat" button            |

`resume_url` uses the storefront the last catalog sync found
(`CatalogSync.storeUrl`), falling back to `https://<shop>.myshopify.com`. Run
a catalog sync on a headless shop so the link points at the real storefront.

## Flow the merchant creates (one time)

1. Klaviyo → **Flows → Create flow → Build your own**. Name: "Orby – agent replied".
2. **Trigger:** Metric → `Orby Agent Reply`. (It appears after the first event;
   send a test reply to a conversation you left to create it.)
3. **Flow filters:** none needed. Optional: "has not received this flow in the
   last 5 minutes" if agents send several short messages in a row.
4. Add an **Email** action, no delay. Suggested content:
   - Subject: `{{ event.agent_label }} replied to your question`
   - Body: `Hi {{ event.customer_name }},` then `{{ event.reply }}`, then a
     button linking to `{{ event.resume_url }}` labelled "Continue the chat".
5. Mark the email **transactional** if the account allows it (it is a direct
   answer to the shopper's own question); otherwise only subscribed profiles
   receive it.
6. Set the flow **Live**.

## Presence

Shopper presence (`Conversation.lastSeenAt` / `leftAt`, `app/presence.server.ts`)
means "has the chat panel open", because the widget only polls while it is open:

- the 5 s messages poll writes `lastSeenAt` at most every 30 s and clears `leftAt`;
- closing the panel, hiding the tab or unloading the page sends a `sendBeacon`
  POST to the same messages route (`event: "left"`), which sets `leftAt`;
- Online = seen within 75 s and no newer `leftAt`. Shown as a badge on the
  admin conversation page ("Online" / "Left 5 min ago") and in the
  conversation list ("Online").

## Resume link in the widget

`ai-chat-widget.js` reads `?aicw=open&rt=<token>` on load, strips it from the
address bar and opens the panel. The token is random, single-use, expires after
7 days and only its SHA-256 hash is stored (`Conversation.resumeTokenHash`); each
new reply email replaces it, so only the latest link works. The messages route
(`event: "resume"`) exchanges it for the conversation id only when the shopper's
email (stored, or entered at the gate) is the conversation's `customerEmail`, and moves it to a new id unless that browser already holds it.
The raw conversation id never appears in a URL, because it is the key the
history endpoint accepts and landing-page URLs end up in analytics and logs.
Recommended flow filter: Smart Sending on, or "has not been in this flow in the
last 5 minutes", so one address can't be emailed in bursts. On the same
device the thread shows at once (contact is in `localStorage` for 7 days); on
another device the shopper re-enters name and email first, then the thread loads.
