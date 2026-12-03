-- Owner decision (2026-11-20, carried over from PR #50): admin or import jobs that sit in a company
-- with an employer account belong to that employer. Admins already post only for ownerless
-- companies (manage-job-edit.ts); this moves the OLD ones. They become employer jobs (`free`:
-- nothing was paid), so the employer reviews their applicants and the admin's scope
-- (`staffJobWhere`) no longer includes them. The board's own company (single-company mode) is
-- left alone. Data only, on the small jobs table: safe for the previous code.
BEGIN;

UPDATE "jobs" j
   SET "source" = 'free', "updated_at" = now()
  FROM "companies" c
 WHERE c."id" = j."company_id"
   AND c."owner_user_id" IS NOT NULL
   AND j."source" IN ('admin', 'import')
   AND NOT EXISTS (SELECT 1 FROM "board_settings" b WHERE b."owner_company_id" = c."id");

COMMIT;
