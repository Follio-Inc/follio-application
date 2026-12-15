-- CreateTable
CREATE TABLE "AgentRunReservation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cost" INTEGER NOT NULL,
    "reservedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "AgentRunReservation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AgentRunReservation_userId_reservedAt_idx" ON "AgentRunReservation"("userId", "reservedAt");
