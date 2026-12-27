import { createHash, randomBytes, randomUUID } from "node:crypto";
import prisma from "./db.server";
import { isKlaviyoConfigured, trackAgentReply } from "./klaviyo.server";
import { presenceOf } from "./presence.server";
import { replyEmailConfig, sendReplyEmail } from "./reply-email.server";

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
// to Klaviyo. Short on purpose: the widget only polls while the panel is open,
// so anyone past this has closed the chat and won't see the reply in it.
// Resend emails don't wait: a reply written in that first minute would
// otherwise reach nobody.
const OFFLINE_KLAVIYO_AFTER_MS = 60 * 1000;

export type OfflineReplyOutcome =
  | "online"
  // Resend accepted the email / it failed or couldn't be confirmed.
  | "emailed"
  | "email-failed"
  // Only a Klaviyo event was tracked; whether a flow emails it is unknown.
  | "klaviyo"
  | "no-email"
  | "not-configured"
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
 *
 * Unless the claiming browser already holds the conversation
 * (`currentConversationId`), the conversation moves to a new id. The email is
 * unverified, so someone could start a chat with another person's address and
 * keep the old id; after the real owner opens the link, that id must no longer
 * read what they type. Cost: the original device starts a fresh thread.
 */
export async function claimResumeToken(
  shop: string,
  token: string,
  email: string,
  currentConversationId: string,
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
  const previousId = conversation.conversationId;
  const conversationId =
    previousId === currentConversationId ? previousId : randomUUID();
  const moved = {
    where: { shop, conversationId: previousId },
    data: { conversationId },
  };
  await prisma.$transaction([
    // Keyed on the token, so a concurrent second claim finds no row and the
    // whole transaction rolls back.
    prisma.conversation.update({
      where: { resumeTokenHash: hashResumeToken(token) },
      data: {
        conversationId,
        resumeTokenHash: null,
        resumeTokenExpiresAt: null,
      },
    }),
    ...(conversationId === previousId
      ? []
      : [
          prisma.chatMessage.updateMany(moved),
          prisma.knowledgeQuery.updateMany(moved),
          prisma.telegramMessageRef.updateMany(moved),
        ]),
  ]);
  return conversationId;
}

/**
 * Called after a human agent's reply is saved (admin reply form or Telegram).
 * When the shopper has already left the chat and gave an email, emails them
 * the reply with a link back through the shop's Resend account. Without one,
 * falls back to an "Orby Agent Reply" Klaviyo event for the merchant's flow;
 * never both, so nobody gets the reply twice. Returns what happened, so the
 * agent can be told whether the shopper will get it.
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
        storefrontOrigin: true,
      },
    }),
    prisma.widgetSettings.findUnique({
      where: { shop },
      select: {
        klaviyoApiKey: true,
        agentLabel: true,
        resendApiKey: true,
        replyFromEmail: true,
        replyToEmail: true,
        replyEmailSubject: true,
        replyEmailTemplate: true,
      },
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
  if (!goneSince) return "online";

  const emailConfig = replyEmailConfig(settings);
  if (
    !emailConfig &&
    Date.now() - goneSince.getTime() < OFFLINE_KLAVIYO_AFTER_MS
  ) {
    return "online";
  }
  if (!conversation.customerEmail) return "no-email";
  if (!emailConfig && !isKlaviyoConfigured(settings?.klaviyoApiKey)) {
    return "not-configured";
  }

  const agentLabel = settings?.agentLabel ?? "Support agent";
  const resumeUrl = await buildResumeUrl(
    shop,
    conversation.storefrontOrigin ||
      catalogSync?.storeUrl ||
      `https://${shop}`,
    conversationId,
  );

  if (emailConfig) {
    const sent = await sendReplyEmail(emailConfig, {
      to: conversation.customerEmail,
      customerName: conversation.customerName,
      reply,
      agentLabel,
      resumeUrl,
    });
    return sent ? "emailed" : "email-failed";
  }

  trackAgentReply(settings?.klaviyoApiKey, {
    email: conversation.customerEmail,
    customerName: conversation.customerName,
    reply,
    agentLabel,
    conversationId,
    resumeUrl,
  });
  return "klaviyo";
}
