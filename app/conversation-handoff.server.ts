import { createHash, randomBytes } from "node:crypto";
import prisma from "./db.server";
import { isKlaviyoConfigured, trackAgentReply } from "./klaviyo.server";
import { presenceOf } from "./presence.server";

// Called whenever a human agent sends a message into a conversation — from
// the admin reply form (app.activity_.$conversationId.tsx) or a Telegram
// reply (telegram.webhook.tsx). Pauses the AI so it stops answering this
// shopper once a real person has taken over; apps.chat-widget.chat.tsx
// checks the flag and skips the model call while it's set. It's never
// cleared automatically — only the merchant's explicit "Resume AI" action
// turns it back on, since the agent may keep replying over several messages.
export async function markHumanTookOver(shop: string, conversationId: string) {
  await prisma.conversation.update({
    where: { shop_conversationId: { shop, conversationId } },
    data: { needsHuman: false, aiPaused: true },
  });
}

// How long a shopper must have been gone before an agent reply is also sent
// by email. Short on purpose: the widget only polls while the panel is open,
// so anyone past this has closed the chat and won't see the reply in it.
const OFFLINE_EMAIL_AFTER_MS = 60 * 1000;

export type OfflineReplyOutcome =
  | "online"
  | "emailed"
  | "no-email"
  | "no-klaviyo"
  | "unknown";

const RESUME_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function hashResumeToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Builds the link in the reply email: `?aicw=open&rt=<token>`. The token is
 * random, single-use and expires in 7 days; only its hash is stored. The
 * widget exchanges it (plus the shopper's email) for the conversation via
 * the messages route's `event: "resume"` — see claimResumeToken. The raw
 * conversationId never appears in a URL, since it is the key the history
 * endpoint accepts and landing-page URLs end up in analytics and logs.
 * Each new email replaces the previous token, so only the latest link works.
 */
export async function buildResumeUrl(
  shop: string,
  storeBase: string,
  conversationId: string,
) {
  const token = randomBytes(24).toString("base64url");
  await prisma.conversation.update({
    where: { shop_conversationId: { shop, conversationId } },
    data: {
      resumeTokenHash: hashResumeToken(token),
      resumeTokenExpiresAt: new Date(Date.now() + RESUME_TOKEN_TTL_MS),
    },
  });
  const url = new URL("/", storeBase);
  url.searchParams.set("aicw", "open");
  url.searchParams.set("rt", token);
  return url.toString();
}

/**
 * Exchanges a resume token for its conversationId, if the token is current
 * and `email` is the conversation's own. Consumes the token on success.
 * Returns null otherwise, without saying which check failed.
 */
export async function claimResumeToken(
  shop: string,
  token: string,
  email: string,
): Promise<string | null> {
  if (!token || !email) return null;
  const conversation = await prisma.conversation.findUnique({
    where: { resumeTokenHash: hashResumeToken(token) },
    select: {
      shop: true,
      conversationId: true,
      customerEmail: true,
      resumeTokenExpiresAt: true,
    },
  });
  if (
    !conversation ||
    conversation.shop !== shop ||
    !conversation.resumeTokenExpiresAt ||
    conversation.resumeTokenExpiresAt.getTime() < Date.now() ||
    conversation.customerEmail?.trim().toLowerCase() !== email.trim().toLowerCase()
  ) {
    return null;
  }
  await prisma.conversation.update({
    where: { shop_conversationId: { shop, conversationId: conversation.conversationId } },
    data: { resumeTokenHash: null, resumeTokenExpiresAt: null },
  });
  return conversation.conversationId;
}

/**
 * Called after a human agent's reply is saved (admin reply form or Telegram).
 * When the shopper has already left the chat and gave an email, tracks an
 * "Orby Agent Reply" Klaviyo event so the merchant's flow can email them the
 * reply with a link back. Returns what happened, so the Telegram
 * confirmation can say whether the shopper will see it live or by email.
 */
export async function notifyOfflineShopper(
  shop: string,
  conversationId: string,
  reply: string,
): Promise<OfflineReplyOutcome> {
  const [conversation, settings, catalogSync] = await prisma.$transaction([
    prisma.conversation.findUnique({
      where: { shop_conversationId: { shop, conversationId } },
      select: {
        customerName: true,
        customerEmail: true,
        lastSeenAt: true,
        leftAt: true,
      },
    }),
    prisma.widgetSettings.findUnique({
      where: { shop },
      select: { klaviyoApiKey: true, agentLabel: true },
    }),
    prisma.catalogSync.findUnique({
      where: { shop },
      select: { storeUrl: true },
    }),
  ]);

  if (!conversation) return "unknown";

  const presence = presenceOf(conversation);
  const goneSince =
    presence.state === "left"
      ? presence.since
      : presence.state === "unknown"
        ? new Date(0)
        : null;
  if (!goneSince || Date.now() - goneSince.getTime() < OFFLINE_EMAIL_AFTER_MS) {
    return "online";
  }
  if (!conversation.customerEmail) return "no-email";
  if (!isKlaviyoConfigured(settings?.klaviyoApiKey)) return "no-klaviyo";

  trackAgentReply(settings?.klaviyoApiKey, {
    email: conversation.customerEmail,
    customerName: conversation.customerName,
    reply,
    agentLabel: settings?.agentLabel ?? "Support agent",
    conversationId,
    resumeUrl: await buildResumeUrl(
      shop,
      catalogSync?.storeUrl || `https://${shop}`,
      conversationId,
    ),
  });
  return "emailed";
}
