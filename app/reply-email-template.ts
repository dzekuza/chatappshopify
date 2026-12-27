// The merchant-editable text of the "agent replied" email, shared by the
// Settings card and the sender (reply-email.server.ts).

export const DEFAULT_REPLY_EMAIL_SUBJECT = "{agent} replied to your question";

export const DEFAULT_REPLY_EMAIL_TEMPLATE = `Hi {name},

{reply}

Want to keep chatting? {chat_link}
Or just reply to this email.

{agent}

Didn't start this chat? You can ignore this email.`;

export const MAX_REPLY_EMAIL_SUBJECT_LENGTH = 150;
export const MAX_REPLY_EMAIL_TEMPLATE_LENGTH = 2000;

/** What the merchant typed, or null when it is blank or just the default. */
export function customText(value: unknown, fallback: string): string | null {
  const text = String(value ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  return text && text !== fallback ? text : null;
}

/**
 * Replaces {placeholders} in a single pass, so a placeholder typed inside a
 * value (the agent's reply, say) stays as written. Unknown ones are kept.
 */
export function fillTemplate(template: string, values: Map<string, string>) {
  return template.replace(
    /\{(\w+)\}/g,
    (match, key: string) => values.get(key) ?? match,
  );
}
