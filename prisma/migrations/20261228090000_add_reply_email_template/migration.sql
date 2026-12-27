-- AlterTable
ALTER TABLE "chat_widget"."Conversation" ADD COLUMN     "storefrontOrigin" TEXT;

-- AlterTable
ALTER TABLE "chat_widget"."WidgetSettings" ADD COLUMN     "replyEmailSubject" TEXT,
ADD COLUMN     "replyEmailTemplate" TEXT;
