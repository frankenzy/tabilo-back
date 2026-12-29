-- Spec 070 : comptes existants sans limite de commandes (R5).
ALTER TABLE "Tenant" ADD COLUMN "trialOrderLimit" INTEGER, ADD COLUMN "trialPhone" TEXT;
CREATE UNIQUE INDEX "Tenant_trialPhone_key" ON "Tenant"("trialPhone");

-- Le numéro d'un propriétaire existant compte comme déjà utilisé ; partagé, il revient au compte le plus ancien.
UPDATE "Tenant" t SET "trialPhone" = first_use.phone
FROM (
  SELECT DISTINCT ON (u.phone) u.phone, u."tenantId"
  FROM "User" u
  JOIN "Membership" m ON m."userId" = u.id
  JOIN "Role" r ON r.id = m."roleId" AND r."tenantId" IS NULL AND r.key = 'owner'
  JOIN "Tenant" owned ON owned.id = u."tenantId"
  WHERE u.phone ~ '^\+225[0-9]{10}$'
  ORDER BY u.phone, owned."createdAt"
) first_use
WHERE t.id = first_use."tenantId";
