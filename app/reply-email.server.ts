// Emails a human agent's reply to a shopper who already left the chat, sent
// by the app itself through the shop's own Resend account. The key is
// per-shop (WidgetSettings.resendApiKey), never shared: under one shared
// account any merchant could send from another merchant's verified domain.
//
// The recipient address is unverified shopper input, so the chat gate could be
// used to send a stranger attacker-written text from the store's domain. The
// only shopper-typed text let in is a first name, and only when it is a single
// plain word (see greetingName). The rest is the merchant's template and the
// agent's own words.
import {
  DEFAULT_REPLY_EMAIL_SUBJECT,
  DEFAULT_REPLY_EMAIL_TEMPLATE,
  fillTemplate,
} from "./reply-email-template";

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
  replyEmailSubject: string | null;
  replyEmailTemplate: string | null;
};

export type ReplyEmailConfig = {
  apiKey: string;
  from: string;
  replyTo: string;
  subject: string;
  template: string;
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
    subject: settings.replyEmailSubject || DEFAULT_REPLY_EMAIL_SUBJECT,
    template: settings.replyEmailTemplate || DEFAULT_REPLY_EMAIL_TEMPLATE,
  };
}

function escapeHtml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The shopper's first name, or "there". Anything but a short word of letters
 * (digits, dots, slashes — i.e. links, phone numbers) is dropped.
 */
export function greetingName(customerName: string) {
  const first = customerName.trim().split(/\s+/)[0] ?? "";
  return first.length <= 20 && /^\p{L}[\p{L}\p{M}'’-]*$/u.test(first)
    ? first
    : "there";
}

type ReplyEmail = {
  to: string;
  customerName: string;
  reply: string;
  agentLabel: string;
  resumeUrl: string;
};

const LINK_LABEL = "Continue the chat";

export function buildReplyEmail(config: ReplyEmailConfig, email: ReplyEmail) {
  const label =
    email.agentLabel
      .replace(/["\\<>]/g, "")
      .replace(/\s+/g, " ")
      .trim() || "Support agent";

  const values = new Map([
    ["name", greetingName(email.customerName)],
    ["agent", label],
    ["reply", email.reply.replace(/\r\n/g, "\n").trim()],
  ]);
  const htmlValues = new Map(
    [...values].map(([key, value]) => [
      key,
      escapeHtml(value).replace(/\n/g, "<br>"),
    ]),
  );
  htmlValues.set(
    "chat_link",
    `<a href="${escapeHtml(email.resumeUrl)}">${LINK_LABEL}</a>`,
  );
  // No bracket or full stop after the url: mail apps would pull it into the
  // link and break the token.
  const textValues = new Map(values).set(
    "chat_link",
    `${LINK_LABEL}: ${email.resumeUrl}`,
  );

  return {
    from: `"${label}" <${config.from}>`,
    to: [email.to],
    reply_to: [config.replyTo],
    subject: fillTemplate(config.subject, values).replace(/\s+/g, " ").trim(),
    text: fillTemplate(config.template, textValues),
    html: config.template
      .split(/\n\s*\n/)
      .map((block) => {
        const html = escapeHtml(block.trim()).replace(/\n/g, "<br>");
        return `<p>${fillTemplate(html, htmlValues)}</p>`;
      })
      .join("\n"),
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
