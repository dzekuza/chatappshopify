-- AlterTable
ALTER TABLE "chat_widget"."Conversation" ADD COLUMN     "lastSeenAt" TIMESTAMP(3),
ADD COLUMN     "leftAt" TIMESTAMP(3);
