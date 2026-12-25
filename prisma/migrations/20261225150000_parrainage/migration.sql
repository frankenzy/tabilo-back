-- CreateEnum
CREATE TYPE "InfluencerStatus" AS ENUM ('pending', 'active', 'suspended', 'rejected');

-- CreateEnum
CREATE TYPE "ReferralSource" AS ENUM ('link', 'typed_code', 'admin');

-- CreateEnum
CREATE TYPE "ReferralStatus" AS ENUM ('signed_up', 'active', 'ended', 'under_review', 'rejected');

-- CreateEnum
CREATE TYPE "CommissionKind" AS ENUM ('earning', 'reversal');

-- CreateEnum
CREATE TYPE "CommissionStatus" AS ENUM ('pending', 'approved', 'paid', 'cancelled');

-- CreateEnum
CREATE TYPE "PayoutStatus" AS ENUM ('draft', 'approved', 'paid', 'failed');

-- AlterTable
ALTER TABLE "PlatformAdmin" ADD COLUMN     "isOwner" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SubscriptionPayment" ADD COLUMN "discountMinor" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "listAmountMinor" INTEGER;
UPDATE "SubscriptionPayment" SET "listAmountMinor" = "amountMinor";
ALTER TABLE "SubscriptionPayment" ALTER COLUMN "listAmountMinor" SET NOT NULL,
ADD CONSTRAINT "SubscriptionPayment_amounts_check" CHECK ("discountMinor" >= 0 AND "amountMinor" = "listAmountMinor" - "discountMinor");

-- CreateTable
CREATE TABLE "Influencer" (
    "id" UUID NOT NULL,
    "fullName" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "socials" TEXT,
    "payoutOperator" "PaymentMethod" NOT NULL,
    "payoutPhone" TEXT NOT NULL,
    "payoutName" TEXT NOT NULL,
    "payoutChangedAt" TIMESTAMPTZ(3),
    "status" "InfluencerStatus" NOT NULL DEFAULT 'pending',
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Influencer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralCode" (
    "id" UUID NOT NULL,
    "influencerId" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT,
    "customRateBps" INTEGER,
    "customDurationMonths" INTEGER,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "expiresAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Referral" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "codeId" UUID NOT NULL,
    "influencerId" UUID NOT NULL,
    "source" "ReferralSource" NOT NULL,
    "rateBps" INTEGER NOT NULL,
    "durationMonths" INTEGER NOT NULL,
    "discountRateBps" INTEGER NOT NULL,
    "discountPaymentId" UUID,
    "firstPaidAt" TIMESTAMPTZ(3),
    "endsAt" TIMESTAMPTZ(3),
    "status" "ReferralStatus" NOT NULL DEFAULT 'signed_up',
    "reviewReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Referral_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Commission" (
    "id" UUID NOT NULL,
    "referralId" UUID NOT NULL,
    "influencerId" UUID NOT NULL,
    "paymentId" UUID NOT NULL,
    "kind" "CommissionKind" NOT NULL,
    "baseAmountMinor" INTEGER NOT NULL,
    "rateBps" INTEGER NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "status" "CommissionStatus" NOT NULL DEFAULT 'pending',
    "availableAt" TIMESTAMPTZ(3) NOT NULL,
    "payoutId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Commission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Payout" (
    "id" UUID NOT NULL,
    "influencerId" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "grossMinor" INTEGER NOT NULL,
    "withholdingRateBps" INTEGER NOT NULL,
    "withholdingMinor" INTEGER NOT NULL,
    "netMinor" INTEGER NOT NULL,
    "operator" "PaymentMethod" NOT NULL,
    "phone" TEXT NOT NULL,
    "accountName" TEXT NOT NULL,
    "status" "PayoutStatus" NOT NULL DEFAULT 'draft',
    "transactionRef" TEXT,
    "failureReason" TEXT,
    "approvedById" UUID,
    "approvedAt" TIMESTAMPTZ(3),
    "paidAt" TIMESTAMPTZ(3),
    "financeEntryId" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Payout_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ReferralSettings" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "rateBps" INTEGER NOT NULL DEFAULT 2000,
    "durationMonths" INTEGER NOT NULL DEFAULT 12,
    "discountRateBps" INTEGER NOT NULL DEFAULT 1000,
    "withholdingRateBps" INTEGER NOT NULL DEFAULT 200,
    "linkMemoryDays" INTEGER NOT NULL DEFAULT 30,
    "holdDays" INTEGER NOT NULL DEFAULT 14,
    "minPayoutMinor" INTEGER NOT NULL DEFAULT 5000,
    "updatedById" UUID,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ReferralSettings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Influencer_phone_key" ON "Influencer"("phone");

-- CreateIndex
CREATE UNIQUE INDEX "Influencer_email_key" ON "Influencer"("email");

-- CreateIndex
CREATE UNIQUE INDEX "ReferralCode_code_key" ON "ReferralCode"("code");

-- CreateIndex
CREATE INDEX "ReferralCode_influencerId_idx" ON "ReferralCode"("influencerId");

-- CreateIndex
CREATE UNIQUE INDEX "Referral_tenantId_key" ON "Referral"("tenantId");

-- CreateIndex
CREATE UNIQUE INDEX "Referral_discountPaymentId_key" ON "Referral"("discountPaymentId");

-- CreateIndex
CREATE INDEX "Referral_influencerId_idx" ON "Referral"("influencerId");

-- CreateIndex
CREATE INDEX "Commission_influencerId_status_idx" ON "Commission"("influencerId", "status");

-- CreateIndex
CREATE INDEX "Commission_status_availableAt_idx" ON "Commission"("status", "availableAt");

-- CreateIndex
CREATE UNIQUE INDEX "Commission_paymentId_kind_key" ON "Commission"("paymentId", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "Payout_financeEntryId_key" ON "Payout"("financeEntryId");

-- CreateIndex
CREATE UNIQUE INDEX "Payout_influencerId_period_key" ON "Payout"("influencerId", "period");

-- AddForeignKey
ALTER TABLE "ReferralCode" ADD CONSTRAINT "ReferralCode_influencerId_fkey" FOREIGN KEY ("influencerId") REFERENCES "Influencer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_codeId_fkey" FOREIGN KEY ("codeId") REFERENCES "ReferralCode"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_influencerId_fkey" FOREIGN KEY ("influencerId") REFERENCES "Influencer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Referral" ADD CONSTRAINT "Referral_discountPaymentId_fkey" FOREIGN KEY ("discountPaymentId") REFERENCES "SubscriptionPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Commission" ADD CONSTRAINT "Commission_referralId_fkey" FOREIGN KEY ("referralId") REFERENCES "Referral"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Commission" ADD CONSTRAINT "Commission_influencerId_fkey" FOREIGN KEY ("influencerId") REFERENCES "Influencer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Commission" ADD CONSTRAINT "Commission_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "SubscriptionPayment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Commission" ADD CONSTRAINT "Commission_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "Payout"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_influencerId_fkey" FOREIGN KEY ("influencerId") REFERENCES "Influencer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payout" ADD CONSTRAINT "Payout_financeEntryId_fkey" FOREIGN KEY ("financeEntryId") REFERENCES "FinanceEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


CREATE UNIQUE INDEX "PlatformAdmin_single_owner" ON "PlatformAdmin" ("isOwner") WHERE "isOwner";

ALTER TABLE "ReferralSettings" ADD CONSTRAINT "ReferralSettings_single_row" CHECK ("id" = 1);
INSERT INTO "ReferralSettings" ("id") VALUES (1);

ALTER TABLE "Commission" ADD CONSTRAINT "Commission_sign_check"
  CHECK (("kind" = 'earning' AND "amountMinor" > 0) OR ("kind" = 'reversal' AND "amountMinor" < 0));

ALTER TABLE "Payout" ADD CONSTRAINT "Payout_amounts_check" CHECK ("grossMinor" > 0 AND "netMinor" = "grossMinor" - "withholdingMinor"),
ADD CONSTRAINT "Payout_paid_check" CHECK ("status" <> 'paid' OR ("transactionRef" IS NOT NULL AND "paidAt" IS NOT NULL));
