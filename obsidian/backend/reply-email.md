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

- The address is unverified, so the email contains no other shopper input (not
  even the name); only the agent's words, plus an "ignore this" line.
- Sent only on a human reply, never by the AI.
- Opening the resume link in another browser moves the conversation to a new id
  (`claimResumeToken`), so whoever started a chat with someone else's address
  can't read on.
