-- AlterTable
ALTER TABLE "chat_widget"."Conversation" ADD COLUMN     "resumeTokenHash" TEXT,
ADD COLUMN     "resumeTokenExpiresAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_resumeTokenHash_key" ON "chat_widget"."Conversation"("resumeTokenHash");
