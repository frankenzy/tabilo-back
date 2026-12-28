-- AlterTable
ALTER TABLE "Tenant" ADD COLUMN     "eventMode" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SubscriptionPayment" ADD COLUMN     "eventPassId" UUID;

-- AlterTable
ALTER TABLE "Membership" ADD COLUMN     "keptForEvent" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "DiningTable" ADD COLUMN     "keptForEvent" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "EventOffer" (
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "priceMinor" INTEGER NOT NULL,
    "maxTables" INTEGER NOT NULL,
    "maxStaff" INTEGER NOT NULL,
    "durationHours" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EventOffer_pkey" PRIMARY KEY ("key")
);

-- CreateTable
CREATE TABLE "EventPassSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "maxPasses" INTEGER NOT NULL DEFAULT 3,
    "windowDays" INTEGER NOT NULL DEFAULT 30,

    CONSTRAINT "EventPassSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EventPass" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "establishmentId" UUID NOT NULL,
    "offerKey" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "priceMinor" INTEGER NOT NULL,
    "maxTables" INTEGER NOT NULL,
    "maxStaff" INTEGER NOT NULL,
    "durationHours" INTEGER NOT NULL,
    "requestedById" UUID NOT NULL,
    "desiredStartAt" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmedAt" TIMESTAMPTZ(3),
    "startsAt" TIMESTAMPTZ(3),
    "endsAt" TIMESTAMPTZ(3),
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelReason" TEXT,
    "alertSentAt" TIMESTAMPTZ(3),

    CONSTRAINT "EventPass_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EventPass_establishmentId_createdAt_idx" ON "EventPass"("establishmentId", "createdAt");

-- CreateIndex
CREATE INDEX "EventPass_tenantId_idx" ON "EventPass"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "SubscriptionPayment_eventPassId_key" ON "SubscriptionPayment"("eventPassId");

-- AddForeignKey
ALTER TABLE "SubscriptionPayment" ADD CONSTRAINT "SubscriptionPayment_eventPassId_fkey" FOREIGN KEY ("eventPassId") REFERENCES "EventPass"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventPass" ADD CONSTRAINT "EventPass_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventPass" ADD CONSTRAINT "EventPass_offerKey_fkey" FOREIGN KEY ("offerKey") REFERENCES "EventOffer"("key") ON DELETE RESTRICT ON UPDATE RESTRICT;


-- Une seule demande en attente de paiement par compte (R4).
CREATE UNIQUE INDEX "EventPass_one_pending_key" ON "EventPass"("tenantId") WHERE "confirmedAt" IS NULL AND "cancelledAt" IS NULL;

ALTER TABLE "EventPass" ADD CONSTRAINT "EventPass_dates_check"
  CHECK (("confirmedAt" IS NULL AND "startsAt" IS NULL AND "endsAt" IS NULL) OR ("confirmedAt" IS NOT NULL AND "endsAt" > "startsAt"));
ALTER TABLE "EventPassSettings" ADD CONSTRAINT "EventPassSettings_single_check" CHECK ("id" = 1);

INSERT INTO "EventOffer" ("key", "name", "priceMinor", "maxTables", "maxStaff", "durationHours") VALUES
  ('EVENEMENT_25', 'Événement 25', 5000, 25, 5, 48),
  ('EVENEMENT_100', 'Événement 100', 19500, 100, 20, 48);
INSERT INTO "EventPassSettings" ("id") VALUES (1);
