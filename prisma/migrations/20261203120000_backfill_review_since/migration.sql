-- Audit 2 (BIZ-04). Data only, no schema change: safe for the previous code.
--
-- The review clock (20261201084111_review_clock_and_refund_flag) added "review_since" but filled it
-- in for no job. A job that was already in review with listing dates when it ran (an edit of a live
-- job, a renewal) has no stopped clock, so approving it after a slow review loses its paid days,
-- or leaves it expired with nothing flagged. Rejected jobs with dates are included: a rejection
-- now keeps the clock stopped while the employer fixes the job and sends it again.
--
-- The true start of the review was never stored. "updated_at" is the best known one: sending the
-- job to review (the edit, the renewal, the rejection) was its last write. It is never earlier than
-- the real start, so a job never gets back more days than it had. Only rows where it changes
-- anything: a period that had already ended by then stays as it is (and its featuring is not held
-- by a stopped clock). "updated_at" itself is left alone: the moderator's open review page compares it.
--
-- Few rows (jobs in review or rejected, read through the (status, id) index): one statement.
BEGIN;

UPDATE "jobs"
   SET "review_since" = "updated_at"
 WHERE "status" IN ('pending_review', 'rejected')
   AND "review_since" IS NULL
   AND "published_at" IS NOT NULL
   AND "expires_at" IS NOT NULL
   AND "expires_at" > "updated_at";

COMMIT;
