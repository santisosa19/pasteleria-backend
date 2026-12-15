BEGIN;

-- Existing installations may predate this permission. Preserve all other grants.
INSERT INTO "permissions" ("id", "code", "description", "updated_at")
VALUES (gen_random_uuid(), 'roles:permissions:update', 'Actualizar permisos de roles', CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("id", "role_id", "permission_id")
SELECT gen_random_uuid(), r."id", p."id"
FROM "roles" AS r
CROSS JOIN "permissions" AS p
WHERE r."name" = 'admin' AND p."code" = 'roles:permissions:update'
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

COMMIT;
