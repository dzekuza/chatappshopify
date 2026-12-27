import type { UpdateSettingFn } from "./widget-section";

export type ReplyEmailSectionProps = {
  resendApiKey: string | null;
  replyFromEmail: string | null;
  replyToEmail: string | null;
  onChange: UpdateSettingFn;
};

export function ReplyEmailSection({
  resendApiKey,
  replyFromEmail,
  replyToEmail,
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
      </s-stack>
    </s-section>
  );
}
