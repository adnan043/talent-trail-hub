-- Audit 2 (BIZ-03, PRIV-06). A new column with a constant default (no table rewrite) and data
-- updates on the small companies table only: safe for the previous code.
BEGIN;

-- BIZ-03: a company blocked BECAUSE its owner's account is suspended; reactivating the account
-- unblocks it again (an admin's own block or unblock clears the flag: their choice wins).
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "owner_suspended" BOOLEAN NOT NULL DEFAULT false;

-- Employers already suspended: their companies leave the public board now (never the board's own company).
UPDATE "companies" c
   SET "is_blocked" = true, "owner_suspended" = true, "updated_at" = now()
  FROM "users" u
 WHERE u."id" = c."owner_user_id" AND u."status" = 'suspended' AND NOT c."is_blocked"
   AND NOT EXISTS (SELECT 1 FROM "board_settings" b WHERE b."owner_company_id" = c."id");

-- PRIV-06: an employer's company whose account was deleted is no longer public (staff may unblock it).
UPDATE "companies" c
   SET "is_blocked" = true, "updated_at" = now()
 WHERE c."source" = 'employer' AND NOT c."is_blocked"
   AND (c."owner_user_id" IS NULL OR NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = c."owner_user_id"))
   AND NOT EXISTS (SELECT 1 FROM "board_settings" b WHERE b."owner_company_id" = c."id");

COMMIT;
