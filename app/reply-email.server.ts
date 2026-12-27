// Emails a human agent's reply to a shopper who already left the chat, sent
// by the app itself through the shop's own Resend account. The key is
// per-shop (WidgetSettings.resendApiKey), never shared: under one shared
// account any merchant could send from another merchant's verified domain.
//
// The recipient address is unverified shopper input, so the email never
// contains anything else the shopper typed (their name in particular) —
// otherwise the chat gate could be used to send a stranger attacker-written
// text from the store's domain. Only the agent's own words go in.

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const TIMEOUT_MS = 8000;
const EMAIL_PATTERN = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export function isEmailAddress(value: string) {
  return value.length <= 254 && EMAIL_PATTERN.test(value);
}

type ReplyEmailSettings = {
  resendApiKey: string | null;
  replyFromEmail: string | null;
  replyToEmail: string | null;
};

export type ReplyEmailConfig = {
  apiKey: string;
  from: string;
  replyTo: string;
};

/** Null unless the shop has both a Resend key and a sender address. */
export function replyEmailConfig(
  settings: ReplyEmailSettings | null | undefined,
): ReplyEmailConfig | null {
  if (!settings?.resendApiKey || !settings.replyFromEmail) return null;
  return {
    apiKey: settings.resendApiKey,
    from: settings.replyFromEmail,
    replyTo: settings.replyToEmail || settings.replyFromEmail,
  };
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

type ReplyEmail = {
  to: string;
  reply: string;
  agentLabel: string;
  resumeUrl: string;
};

const INTRO = "Hi, here is the answer to your question in our chat:";
const FOOTER =
  "You can also just reply to this email. If you didn't start this chat, please ignore this message.";

export function buildReplyEmail(config: ReplyEmailConfig, email: ReplyEmail) {
  const label =
    email.agentLabel
      .replace(/["\\<>]/g, "")
      .replace(/\s+/g, " ")
      .trim() || "Support agent";

  return {
    from: `"${label}" <${config.from}>`,
    to: [email.to],
    reply_to: [config.replyTo],
    subject: `${label} replied to your question`,
    text: [
      INTRO,
      email.reply,
      `Continue the chat: ${email.resumeUrl}`,
      FOOTER,
    ].join("\n\n"),
    html: [
      `<p>${INTRO}</p>`,
      `<p>${escapeHtml(email.reply).replace(/\r?\n/g, "<br>")}</p>`,
      `<p><a href="${escapeHtml(email.resumeUrl)}">Continue the chat</a></p>`,
      `<p><small>${FOOTER}</small></p>`,
    ].join("\n"),
  };
}

/**
 * Awaited, unlike the Klaviyo event, so the agent can be told whether the
 * email really went out. Never throws: a reply that is already saved must not
 * fail because of email. Resolves true once Resend accepted the message
 * (accepted, not delivered). Not retried — after a timeout it may have been
 * sent, and the agent is asked to follow up instead.
 */
export async function sendReplyEmail(
  config: ReplyEmailConfig,
  email: ReplyEmail,
): Promise<boolean> {
  // The chat gate accepts looser addresses than this.
  if (!isEmailAddress(email.to)) return false;
  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        "Content-Type": "application/json",
        // Resend answers 403 to requests without one.
        "User-Agent": "orby-chat/1.0",
      },
      body: JSON.stringify(buildReplyEmail(config, email)),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return true;

    // Only the error's name: the message can echo addresses back.
    const body = (await response.json().catch(() => null)) as {
      name?: unknown;
    } | null;
    console.error(`Resend reply email failed (${response.status}):`, body?.name);
    return false;
  } catch (error) {
    console.error(
      "Resend reply email failed:",
      error instanceof Error ? error.name : "unknown error",
    );
    return false;
  }
}
