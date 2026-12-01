-- Audit Wave 2 (OPS-02): board emails that failed for a passing reason are tried again.
-- New columns (a constant default: no table rewrite) and an index only: safe for the previous code.
BEGIN;

ALTER TABLE "email_logs" ADD COLUMN IF NOT EXISTS "vars" JSONB;
ALTER TABLE "email_logs" ADD COLUMN IF NOT EXISTS "attempts" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "email_logs" ADD COLUMN IF NOT EXISTS "retry_at" TIMESTAMPTZ(3);

-- The retry run reads only the rows waiting for a try: a handful, never the whole log.
CREATE INDEX IF NOT EXISTS "email_logs_retry_due_idx" ON "email_logs" ("retry_at", "id") WHERE "retry_at" IS NOT NULL;

COMMIT;
