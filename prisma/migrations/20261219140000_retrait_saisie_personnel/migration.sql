-- Spec 054, R3 : la permission « Créer une demande pour une table » disparaît de tous les rôles, personnalisés compris.
UPDATE "Role" SET "permissions" = array_remove("permissions", 'requests.create') WHERE 'requests.create' = ANY("permissions");
