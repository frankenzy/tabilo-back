-- Spec 055, R7 : les comptes existants restent sans numéro.
ALTER TABLE "User" ADD COLUMN "phone" TEXT;
