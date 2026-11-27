-- CreateTable
CREATE TABLE "OrderReceipt" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "establishmentId" UUID NOT NULL,
    "tableId" UUID NOT NULL,
    "sessionId" UUID,
    "number" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
    "lines" JSONB NOT NULL,
    "requestIds" UUID[],
    "establishmentName" TEXT NOT NULL,
    "address" TEXT,
    "phone" TEXT,
    "logoImageId" UUID,
    "timezone" TEXT NOT NULL,
    "tableLabel" TEXT NOT NULL,
    "servedBy" TEXT,
    "showTabiloMention" BOOLEAN NOT NULL,
    "publicTokenHash" TEXT,
    "publicExpiresAt" TIMESTAMPTZ(3),
    "createdById" UUID,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrderReceipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OrderReceiptCounter" (
    "tenantId" UUID NOT NULL,
    "establishmentId" UUID NOT NULL,
    "year" INTEGER NOT NULL,
    "last" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "OrderReceiptCounter_pkey" PRIMARY KEY ("establishmentId","year")
);

-- CreateIndex
CREATE UNIQUE INDEX "OrderReceipt_publicTokenHash_key" ON "OrderReceipt"("publicTokenHash");

-- CreateIndex
CREATE INDEX "OrderReceipt_establishmentId_createdAt_idx" ON "OrderReceipt"("establishmentId", "createdAt");

-- CreateIndex
CREATE INDEX "OrderReceipt_sessionId_idx" ON "OrderReceipt"("sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "OrderReceipt_establishmentId_number_key" ON "OrderReceipt"("establishmentId", "number");

-- Spec 049, R2 et traçabilité : un reçu ne se supprime pas (sauf effacement d'un compte, spec 041).
CREATE TRIGGER "OrderReceipt_no_delete" BEFORE DELETE ON "OrderReceipt"
  FOR EACH ROW EXECUTE FUNCTION tabilo_forbid_mutation();

-- Retrouver le reçu d'une commande (R11).
CREATE INDEX "OrderReceipt_requestIds_idx" ON "OrderReceipt" USING GIN ("requestIds");
