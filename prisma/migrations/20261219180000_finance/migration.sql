-- Spec 057 : finance de la plateforme (dépenses, autres entrées, justificatifs, virements, charges récurrentes, soldes de départ).

-- CreateEnum
CREATE TYPE "FinanceCategory" AS ENUM ('hosting', 'telecom', 'equipment', 'marketing', 'transport', 'salaries', 'fees', 'legal', 'other', 'contribution', 'grant', 'service', 'other_income');

-- CreateEnum
CREATE TYPE "FinanceEntryKind" AS ENUM ('expense', 'income');

-- CreateTable
CREATE TABLE "FinanceEntry" (
    "id" UUID NOT NULL,
    "kind" "FinanceEntryKind" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "category" "FinanceCategory" NOT NULL,
    "account" "PaymentMethod" NOT NULL,
    "label" TEXT NOT NULL,
    "supplier" TEXT,
    "note" TEXT,
    "transferId" UUID,
    "recurringId" UUID,
    "recurringMonth" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelReason" TEXT,

    CONSTRAINT "FinanceEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceAttachment" (
    "entryId" UUID NOT NULL,
    "mime" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "size" INTEGER NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinanceAttachment_pkey" PRIMARY KEY ("entryId")
);

-- CreateTable
CREATE TABLE "FinanceTransfer" (
    "id" UUID NOT NULL,
    "fromAccount" "PaymentMethod" NOT NULL,
    "toAccount" "PaymentMethod" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "feeMinor" INTEGER NOT NULL DEFAULT 0,
    "date" DATE NOT NULL,
    "note" TEXT,
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelReason" TEXT,

    CONSTRAINT "FinanceTransfer_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceRecurring" (
    "id" UUID NOT NULL,
    "label" TEXT NOT NULL,
    "category" "FinanceCategory" NOT NULL,
    "account" "PaymentMethod" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "supplier" TEXT,
    "dayOfMonth" INTEGER NOT NULL,
    "startMonth" TEXT NOT NULL,
    "skippedMonths" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stoppedAt" TIMESTAMPTZ(3),

    CONSTRAINT "FinanceRecurring_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FinanceOpeningBalance" (
    "account" "PaymentMethod" NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "date" DATE NOT NULL,
    "updatedById" UUID NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinanceOpeningBalance_pkey" PRIMARY KEY ("account")
);

-- CreateIndex
CREATE INDEX "FinanceEntry_date_idx" ON "FinanceEntry"("date");

-- CreateIndex
CREATE UNIQUE INDEX "FinanceEntry_recurringId_recurringMonth_key" ON "FinanceEntry"("recurringId", "recurringMonth");

-- CreateIndex
CREATE INDEX "FinanceTransfer_date_idx" ON "FinanceTransfer"("date");

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "FinanceTransfer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_recurringId_fkey" FOREIGN KEY ("recurringId") REFERENCES "FinanceRecurring"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FinanceAttachment" ADD CONSTRAINT "FinanceAttachment_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "FinanceEntry"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Garde-fous en base, en plus des contrôles de l'API (R5, R9, R10).
ALTER TABLE "FinanceEntry" ADD CONSTRAINT "FinanceEntry_amount_positive" CHECK ("amountMinor" > 0);
ALTER TABLE "FinanceTransfer" ADD CONSTRAINT "FinanceTransfer_amount_positive" CHECK ("amountMinor" > 0 AND "feeMinor" >= 0);
ALTER TABLE "FinanceTransfer" ADD CONSTRAINT "FinanceTransfer_distinct_accounts" CHECK ("fromAccount" <> "toAccount");
ALTER TABLE "FinanceRecurring" ADD CONSTRAINT "FinanceRecurring_day_of_month" CHECK ("dayOfMonth" BETWEEN 1 AND 28 AND "amountMinor" > 0);
