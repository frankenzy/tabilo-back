-- Spec 049 : reçu de règlement, numéroté par établissement et par année, avec lien public de 60 minutes.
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
  "tableLabel" TEXT NOT NULL,
  "servedBy" TEXT,
  "establishmentName" TEXT NOT NULL,
  "address" TEXT,
  "phone" TEXT,
  "createdById" UUID,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderReceipt_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OrderReceipt_establishmentId_number_key" ON "OrderReceipt"("establishmentId", "number");
CREATE INDEX "OrderReceipt_establishmentId_createdAt_idx" ON "OrderReceipt"("establishmentId", "createdAt");
CREATE INDEX "OrderReceipt_sessionId_idx" ON "OrderReceipt"("sessionId");
-- Retrouver le reçu d'une commande (R11).
CREATE INDEX "OrderReceipt_requestIds_idx" ON "OrderReceipt" USING GIN ("requestIds");
ALTER TABLE "OrderReceipt" ADD CONSTRAINT "OrderReceipt_establishmentId_fkey" FOREIGN KEY ("establishmentId") REFERENCES "Establishment"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "OrderReceiptLink" (
  "id" UUID NOT NULL,
  "receiptId" UUID NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderReceiptLink_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OrderReceiptLink_tokenHash_key" ON "OrderReceiptLink"("tokenHash");
CREATE INDEX "OrderReceiptLink_receiptId_idx" ON "OrderReceiptLink"("receiptId");
ALTER TABLE "OrderReceiptLink" ADD CONSTRAINT "OrderReceiptLink_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "OrderReceipt"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "OrderReceiptCounter" (
  "establishmentId" UUID NOT NULL,
  "year" INTEGER NOT NULL,
  "last" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "OrderReceiptCounter_pkey" PRIMARY KEY ("establishmentId", "year")
);
