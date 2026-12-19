-- Spec 053 : les formules ne sont plus une liste fermée. Les valeurs essentiel, pro et premium sont conservées telles quelles.
ALTER TABLE "Tenant" ALTER COLUMN "plan" DROP DEFAULT;
ALTER TABLE "Tenant" ALTER COLUMN "plan" TYPE TEXT USING "plan"::text;
ALTER TABLE "SubscriptionPayment" ALTER COLUMN "plan" TYPE TEXT USING "plan"::text;
ALTER TABLE "PlanDefinition" ALTER COLUMN "key" TYPE TEXT USING "key"::text;
DROP TYPE "PlanKey";

ALTER TABLE "PlanDefinition"
  ADD COLUMN "isTrial" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "createdById" UUID;

-- R12 : à la mise en service, l'essai reste en Pro ; une seule formule d'essai à la fois.
UPDATE "PlanDefinition" SET "isTrial" = true WHERE "key" = 'pro';
CREATE UNIQUE INDEX "PlanDefinition_single_trial_key" ON "PlanDefinition"("isTrial") WHERE "isTrial";

-- R7 : une formule utilisée par un compte ou un reçu ne peut pas être supprimée.
ALTER TABLE "Tenant" ADD CONSTRAINT "Tenant_plan_fkey" FOREIGN KEY ("plan") REFERENCES "PlanDefinition"("key") ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE "SubscriptionPayment" ADD CONSTRAINT "SubscriptionPayment_plan_fkey" FOREIGN KEY ("plan") REFERENCES "PlanDefinition"("key") ON DELETE RESTRICT ON UPDATE RESTRICT;
