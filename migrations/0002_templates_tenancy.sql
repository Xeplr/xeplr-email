-- 0002_templates_tenancy.sql
-- WHO A TEMPLATE BELONGS TO, and the designed email behind it.
--
-- lib/templates.js has resolved templates by company and workspace (mtId1,
-- mtId2: the tenant's own, then the company's, then the product's at '*')
-- since tenancy was added — but no migration ever created the columns, so
-- list/get/save failed on a fresh store. They are added here, '*' for every
-- row that exists: what had no owner is the product's own.
--
-- `document` is the xeplr-email document a template was DESIGNED as (the
-- email designer in @xeplr/ui-factory). When present it is the template: the
-- HTML is made from it at send time, so a renderer fix reaches every template
-- without re-saving it. `html` keeps a copy for anything that reads it raw.

ALTER TABLE "email_templates" ADD COLUMN IF NOT EXISTS "mtId1" varchar(25) NOT NULL DEFAULT '*';
ALTER TABLE "email_templates" ADD COLUMN IF NOT EXISTS "mtId2" varchar(25) NOT NULL DEFAULT '*';
ALTER TABLE "email_templates" ADD COLUMN IF NOT EXISTS "document" jsonb;

-- A name is unique per owner now: a company's own "Welcome" beside the
-- product's is the point of tenancy, and the old index refused it.
DROP INDEX IF EXISTS "email_templates_name_active_idx";
CREATE UNIQUE INDEX IF NOT EXISTS "email_templates_name_owner_active_idx"
  ON "email_templates" ("name", "mtId1", "mtId2") WHERE "isActive";
