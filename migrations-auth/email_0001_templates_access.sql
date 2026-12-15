-- email_0001_templates_access.sql (@xeplr/email) — the Email templates page
-- and its routes (lib/templatesRouter.js, lib/templatesCatalog.js). Named for
-- this package so it never collides with an app's own auth migrations in the
-- one ledger. Every insert is insert-if-absent, so a re-run (or an app that
-- has the rows) adds nothing.
--
-- The menu name is the KEY: an app's drawer entry must be EXACTLY
-- 'Email templates'. The apis names match lib/templatesCatalog.js's API map.
--
--   emails:view   the list, one template, its tracked totals
--   emails:edit   save, remove, preview — whoever edits a template changes
--                 what the install sends to people, so admins
-- An app maps its own roles too (a recruiting app's Recruiter) in its own
-- migrations-auth. Roles an app does not have are skipped (the JOIN finds none).

INSERT INTO "menus" (id, name, "menuGroup", "isPublic", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), 'Email templates', 'emails:view', false, true, '*', now(), now()
WHERE NOT EXISTS (SELECT 1 FROM "menus" WHERE name = 'Email templates');

INSERT INTO "apis" (id, name, "apiGroup", "isPublic", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), name, "group", false, true, '*', now(), now()
FROM (VALUES
  ('List email templates', 'emails:view'),
  ('Save an email template', 'emails:edit'),
  ('Remove an email template', 'emails:edit'),
  ('Preview an email template', 'emails:edit')
) AS v(name, "group")
WHERE NOT EXISTS (SELECT 1 FROM "apis" a WHERE a."apiGroup" = v."group" AND a.name = v.name);

WITH grants(role, "group") AS (VALUES
  ('Super Admin', 'emails:view'),
  ('CompanyAdmin', 'emails:view'),
  ('Admin', 'emails:view'),
  ('Super Admin', 'emails:edit'),
  ('CompanyAdmin', 'emails:edit'),
  ('Admin', 'emails:edit')
)
INSERT INTO "apisRolesMapping" (id, "roleId", "apiId", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), r.id, a.id, true, '*', now(), now()
FROM grants g
JOIN "roles" r ON r.name = g.role
JOIN "apis" a ON a."apiGroup" = g."group"
WHERE NOT EXISTS (SELECT 1 FROM "apisRolesMapping" m WHERE m."roleId" = r.id AND m."apiId" = a.id);

INSERT INTO "menuRolesMapping" (id, "menuId", "roleId", "isActive", "mtId1", "recordCreatedDate", "recordModifiedDate")
SELECT encode(gen_random_bytes(12), 'hex'), m.id, r.id, true, '*', now(), now()
FROM "roles" r JOIN "menus" m ON m.name = 'Email templates'
WHERE r.name IN ('Super Admin', 'CompanyAdmin', 'Admin')
  AND NOT EXISTS (SELECT 1 FROM "menuRolesMapping" x WHERE x."roleId" = r.id AND x."menuId" = m.id);
