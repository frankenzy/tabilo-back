-- Spec 051 : le catalogue des formules passe en base ; valeurs de départ = spec 034 (CA-051-01).
CREATE TABLE "PlanDefinition" (
    "key" "PlanKey" NOT NULL,
    "name" TEXT NOT NULL,
    "monthlyPriceMinor" INTEGER NOT NULL,
    "maxEstablishments" INTEGER,
    "maxTablesPerEstablishment" INTEGER,
    "maxStaffPerEstablishment" INTEGER,
    "features" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedById" UUID,

    CONSTRAINT "PlanDefinition_pkey" PRIMARY KEY ("key")
);

INSERT INTO "PlanDefinition" ("key", "name", "monthlyPriceMinor", "maxEstablishments", "maxTablesPerEstablishment", "maxStaffPerEstablishment", "features") VALUES
  ('essentiel', 'Essentiel', 15000, 1, 15, 5, ARRAY[]::TEXT[]),
  ('pro', 'Pro', 35000, 3, 50, 20, ARRAY['bundles', 'promotions', 'yearly_stats', 'custom_roles', 'options', 'exports', 'loyalty']),
  ('premium', 'Premium', 75000, NULL, NULL, NULL, ARRAY['bundles', 'promotions', 'yearly_stats', 'custom_roles', 'options', 'exports', 'loyalty']);
