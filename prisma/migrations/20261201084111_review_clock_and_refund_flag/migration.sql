-- Audit Wave 1 (BIZ-01, OPS-03). New nullable columns and an index only: safe for the previous code.
BEGIN;

-- BIZ-01: when a job with listing dates went into review; approval gives back the days left.
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "review_since" TIMESTAMPTZ(3);

-- OPS-03: a paid order that never gave what was bought, still to be refunded while it is `paid`.
ALTER TABLE "listing_orders" ADD COLUMN IF NOT EXISTS "refund_needed_at" TIMESTAMPTZ(3);

-- Orders flagged before this column existed (only in the audit log until now).
UPDATE "listing_orders" o
   SET "refund_needed_at" = f."flagged_at"
  FROM (
    SELECT "target_id", min("created_at") AS "flagged_at"
      FROM "audit_events"
     WHERE "action" = 'listing_order.refund_needed' AND "target_type" = 'listing_order'
     GROUP BY "target_id"
  ) f
 WHERE o."id"::text = f."target_id" AND o."refund_needed_at" IS NULL;

-- The overview's "Refunds to make": only the open ones, a handful of rows.
CREATE INDEX IF NOT EXISTS "listing_orders_refund_open_idx"
  ON "listing_orders" ("refund_needed_at" DESC, "id" DESC)
  WHERE "refund_needed_at" IS NOT NULL AND "status" = 'paid';

COMMIT;
