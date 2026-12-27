import {
  DEFAULT_REPLY_EMAIL_SUBJECT,
  DEFAULT_REPLY_EMAIL_TEMPLATE,
  MAX_REPLY_EMAIL_SUBJECT_LENGTH,
  MAX_REPLY_EMAIL_TEMPLATE_LENGTH,
} from "../../reply-email-template";
import type { UpdateSettingFn } from "./widget-section";

export type ReplyEmailSectionProps = {
  resendApiKey: string | null;
  replyFromEmail: string | null;
  replyToEmail: string | null;
  replyEmailSubject: string | null;
  replyEmailTemplate: string | null;
  onChange: UpdateSettingFn;
};

export function ReplyEmailSection({
  resendApiKey,
  replyFromEmail,
  replyToEmail,
  replyEmailSubject,
  replyEmailTemplate,
  onChange,
}: ReplyEmailSectionProps) {
  return (
    <s-section heading="Email replies">
      <s-stack direction="block" gap="base">
        <s-paragraph>
          When you answer a shopper who has already left the chat, Orby emails
          them your reply through your own Resend account. While this is on,
          those replies are no longer sent to Klaviyo.
        </s-paragraph>
        <s-password-field
          name="resendApiKey"
          label="Resend API key"
          details="From Resend: API Keys → Create API Key, with Sending access. Leave blank to turn this off."
          autocomplete="off"
          value={resendApiKey ?? ""}
          onChange={(event: Event) =>
            onChange(
              "resendApiKey",
              (event.currentTarget as HTMLInputElement).value,
            )
          }
        />
        <s-email-field
          name="replyFromEmail"
          label="Send from"
          details="Must be on a domain you have verified in Resend."
          value={replyFromEmail ?? ""}
          onChange={(event: Event) =>
            onChange(
              "replyFromEmail",
              (event.currentTarget as HTMLInputElement).value,
            )
          }
        />
        <s-email-field
          name="replyToEmail"
          label="Shopper replies go to"
          details="The inbox that receives answers to these emails. Leave blank to use the address above. Answers don't appear in Orby."
          value={replyToEmail ?? ""}
          onChange={(event: Event) =>
            onChange(
              "replyToEmail",
              (event.currentTarget as HTMLInputElement).value,
            )
          }
        />
        <s-text-field
          name="replyEmailSubject"
          label="Subject"
          maxLength={MAX_REPLY_EMAIL_SUBJECT_LENGTH}
          value={replyEmailSubject ?? DEFAULT_REPLY_EMAIL_SUBJECT}
          onChange={(event: Event) =>
            onChange(
              "replyEmailSubject",
              (event.currentTarget as HTMLInputElement).value,
            )
          }
        />
        <s-text-area
          name="replyEmailTemplate"
          label="Email text"
          rows={14}
          maxLength={MAX_REPLY_EMAIL_TEMPLATE_LENGTH}
          details="{reply} is your answer, {name} the shopper's first name (or “there”), {chat_link} a “Continue the chat” link, {agent} your agent label. Leave blank for the default text."
          value={replyEmailTemplate ?? DEFAULT_REPLY_EMAIL_TEMPLATE}
          onChange={(event: Event) =>
            onChange(
              "replyEmailTemplate",
              (event.currentTarget as HTMLTextAreaElement).value,
            )
          }
        />
      </s-stack>
    </s-section>
  );
}
