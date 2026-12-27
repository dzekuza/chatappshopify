-- AlterTable
ALTER TABLE "chat_widget"."WidgetSettings" ADD COLUMN     "replyFromEmail" TEXT,
ADD COLUMN     "replyToEmail" TEXT,
ADD COLUMN     "resendApiKey" TEXT;
