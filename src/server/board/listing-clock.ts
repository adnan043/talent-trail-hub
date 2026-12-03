/**
 * The listing's date maths (CODE-12), in ONE pure module: no database, no clock of its own (`now`
 * is always passed in), so every rule is unit tested (tests/listing-clock.test.ts). Used by
 * settling and refunding an order (employer-settle.ts), approval (manage-moderation.ts) and
 * publishing (lifecycle.ts).
 *
 * The review clock (BIZ-01): a job that goes into review with its listing dates set has its clock
 * stopped at `reviewSince`. While it waits, the days left are counted from there, and approval
 * gives them back from the moment it is approved, its featured days with them.
 */

export const DAY_MS = 86_400_000;

export const addDays = (from: Date, days: number): Date => new Date(from.getTime() + days * DAY_MS);

type Clocked = {status: string; reviewSince: Date | null};
type Period = {expiresAt: Date | null; reviewSince: Date | null};
type Featuring = {isFeatured: boolean; featuredUntil: Date | null};

/** Where the listing's clock stands: stopped at `reviewSince` while the job is in review, else now. */
export const clockOf = (job: Clocked, now: Date): Date =>
  job.status === 'pending_review' && job.reviewSince ? job.reviewSince : now;

/**
 * The listing's end if it were approved NOW: the days it had left when its clock stopped, from now.
 * A period that had already ended when the review began keeps its end (approval leaves it expired).
 */
export function endIfApproved(job: Period, now: Date): Date | null {
  if (!job.expiresAt) return null;
  if (!job.reviewSince || job.expiresAt <= job.reviewSince) return job.expiresAt;
  return new Date(now.getTime() + (job.expiresAt.getTime() - job.reviewSince.getTime()));
}

/**
 * Approval of a job whose clock stopped at `reviewSince` (and that still had days left): the new
 * end, and featuring moved on by the time the review took, never past that end. Featuring that had
 * already ended when the review began is left as it was.
 */
export function resumeAfterReview(
  job: {expiresAt: Date; reviewSince: Date; featuredUntil: Date | null},
  now: Date
): {expiresAt: Date; featuredUntil: Date | null} {
  const expiresAt = endIfApproved(job, now)!;
  const paused = now.getTime() - job.reviewSince.getTime();
  const featuredUntil =
    job.featuredUntil && job.featuredUntil > job.reviewSince
      ? new Date(Math.min(job.featuredUntil.getTime() + paused, expiresAt.getTime()))
      : job.featuredUntil;
  return {expiresAt, featuredUntil};
}

/**
 * A renewal of `days`: still running (live, or in review with time left on its stopped clock), the
 * days are ADDED to what is left; otherwise a fresh period from the clock. Featured days are added
 * to featuring still running, else start at the clock; never past the listing's new end.
 * `running` and `clock` are answered too: the caller checks how far ahead that books the listing.
 */
export function renewPeriod(
  job: Clocked & Featuring & {expiresAt: Date | null},
  days: number,
  now: Date
): {clock: Date; running: boolean; expiresAt: Date; featuredUntil: Date} {
  const clock = clockOf(job, now);
  const running =
    (job.status === 'published' || job.status === 'pending_review') && job.expiresAt !== null && job.expiresAt > clock;
  const expiresAt = addDays(running ? job.expiresAt! : clock, days);
  const featuredFrom = job.isFeatured && job.featuredUntil && job.featuredUntil > clock ? job.featuredUntil : clock;
  const featuredUntil = new Date(Math.min(addDays(featuredFrom, days).getTime(), expiresAt.getTime()));
  return {clock, running, expiresAt, featuredUntil};
}

/**
 * A refunded period of `days` taken off the end of the listing, and off its featuring when the
 * order included it (never past the new end). `null` when nothing would be left on the clock: the
 * caller takes the job off the board instead.
 */
export function takeBackDays(
  job: Clocked & Featuring & {expiresAt: Date},
  days: number,
  includesFeatured: boolean,
  now: Date
): {expiresAt: Date; isFeatured: boolean; featuredUntil: Date | null} | null {
  const clock = clockOf(job, now);
  const expiresAt = addDays(job.expiresAt, -days);
  if (expiresAt <= clock) return null;
  let featuredUntil = job.featuredUntil;
  if (includesFeatured && featuredUntil) featuredUntil = addDays(featuredUntil, -days);
  if (featuredUntil && featuredUntil > expiresAt) featuredUntil = expiresAt;
  const isFeatured = job.isFeatured && featuredUntil !== null && featuredUntil > clock;
  return {expiresAt, isFeatured, featuredUntil: isFeatured ? featuredUntil : null};
}

/**
 * A job put live now for a fresh period (`publishJob`): its end, and featured for the whole listing
 * when its tier included it.
 */
export function freshPeriod(durationDays: number, listingFeatured: boolean, now: Date): {expiresAt: Date; featuredUntil: Date | null} {
  const expiresAt = addDays(now, durationDays);
  return {expiresAt, featuredUntil: listingFeatured ? expiresAt : null};
}
