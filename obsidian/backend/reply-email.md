---
tags: [backend, email, merchant-setup]
updated: 2026-12-27
---

# Reply emails: Orby emails shoppers who left (Resend)

When a human agent replies (Telegram or the admin conversation page) and the
shopper is not in the chat, `notifyOfflineShopper`
(`app/conversation-handoff.server.ts`) sends the reply through the shop's own
Resend account (`app/reply-email.server.ts`). See ADR-0006 in [[decisions-log]].

## Setup (Settings → Email replies, per shop)

1. In Resend, verify the sending domain (DNS records) and create an API key with
   Sending access.
2. Fill in **Resend API key** and **Send from** (an address on that domain).
   **Shopper replies go to** is optional; blank = the From address.

Stored in `WidgetSettings.resendApiKey` / `replyFromEmail` / `replyToEmail`. No
env vars. Blank key = off.

## Email text (per shop)

**Subject** and **Email text** on the same card (`replyEmailSubject` /
`replyEmailTemplate`; null = defaults in `app/reply-email-template.ts`).
Placeholders: `{reply}` (required), `{name}` (first name or "there"),
`{chat_link}`, `{agent}`. No HTML; blank lines separate paragraphs. Shop
details such as a phone number belong here, never in code (multi-tenant).

ohubo's version, subject `Your question on ohubo.com`:

```
Hi {name},

{reply}

Want to keep chatting? {chat_link}
Or just reply to this email, or call or text (888) 474-9876 (Mon–Fri, 9am–6pm ET).

ohubo team

OHUBO Inc. · 241 Rutgers Rd, Piscataway, NJ 08854 · ohubo.com
Didn't start this chat? You can ignore this email.
```

## Which domain the chat link uses

The storefront the shopper chatted on (`Conversation.storefrontOrigin`,
reported by the widget and checked by `resolveShopperStorefront`), else the
shop's primary domain. For ohubo the primary domain is `checkout.ohubo.com`,
while the saved chat lives in the browser storage of `ohubo.com`.

## Behaviour

| Case | Telegram says |
| --- | --- |
| Chat open | they'll see it right away; no email |
| Left, Resend accepted | emailed it to them |
| Left, Resend error or 8 s timeout | couldn't confirm; reply by email yourself |
| Left over 60 s ago, only Klaviyo connected | reply by email yourself (event still tracked, see [[klaviyo-agent-reply-flow]]) |
| Left, gave no email | nothing is sent; they see it if they reopen the chat on that device |
| Left over 60 s ago, neither connected | reply by email yourself, or set up Email replies |

- Sent as soon as presence says "left" (switching tabs counts); the 60 s wait
  applies to Klaviyo only. Each agent message is one email.
- With Resend on, the Klaviyo event is not tracked, so nobody gets two emails.
- "Accepted" is not "delivered": bounces show only in Resend.
- Answers to the email go to the inbox, not back into Orby.

## Safeguards

- The address is unverified, so the only shopper input in the email is a first
  name, and only if it is one short word of letters (`greetingName`); links and
  numbers become "there". Keep an "ignore this" line in the text.
- Sent only on a human reply, never by the AI.
- Opening the resume link in another browser moves the conversation to a new id
  (`claimResumeToken`), so whoever started a chat with someone else's address
  can't read on.
