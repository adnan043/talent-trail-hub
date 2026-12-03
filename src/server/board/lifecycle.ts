import type {PrismaClient} from '../../generated/prisma/client';
import {type BoardSettings, getBoardSettings} from './settings';
import {freshPeriod} from './listing-clock';

/**
 * A job's way onto the board, shared by every area: the employer's paid / free post
 * (payments hook, workstream C), the admin's approve and free admin posts (D), renewals.
 * One place, so expiry and featured dates are computed the same way everywhere (the date maths
 * itself: listing-clock.ts).
 */

/**
 * Where a submitted employer job goes: straight live (`auto` mode, or a company the moderators
 * TRUSTED), or into the review queue. `first_post` is reserved (Release 2) and treated as `all`.
 * The trust flag is read from the database with the client given (inside the caller's transaction).
 * `settings`: the settings the caller already holds; without them, read from the database (never
 * the Site Cache: it decides whether a job skips review).
 */
export async function submissionTarget(
  db: PrismaClient,
  companyId: number,
  settings?: Pick<BoardSettings, 'moderationMode'>
): Promise<'published' | 'pending_review'> {
  const mode = (settings ?? (await getBoardSettings(db))).moderationMode;
  if (mode === 'auto') return 'published';
  const company = await db.company.findUnique({where: {id: companyId}, select: {isTrusted: true, isBlocked: true}});
  return company?.isTrusted && !company.isBlocked ? 'published' : 'pending_review';
}

/**
 * Puts a job live NOW: `publishedAt` and `expiresAt` from its `durationDays`, featured for the whole
 * listing when its tier included it. A job that was already live (an approved EDIT) keeps its
 * dates (`keepDates`). Conditional on the current status, so a double call (a retried payment
 * event and the thanks page's confirm) publishes once: answers whether THIS call did it.
 * Often runs inside a transaction: the caller clears the public lists after the commit
 * (`forgetPublicLists`, public-cache.ts).
 */
export async function publishJob(
  db: PrismaClient,
  jobId: number,
  options: {from: string[]; keepDates?: boolean; now?: Date; needsReview?: boolean} = {from: ['pending_payment', 'pending_review', 'draft']}
): Promise<boolean> {
  const now = options.now ?? new Date();
  const job = await db.job.findUnique({
    where: {id: jobId},
    select: {durationDays: true, listingFeatured: true, publishedAt: true, expiresAt: true},
  });
  if (!job) return false;
  const keep = options.keepDates && job.publishedAt && job.expiresAt && job.expiresAt > now;
  const fresh = freshPeriod(job.durationDays, job.listingFeatured, now);
  const expiresAt = keep ? job.expiresAt! : fresh.expiresAt;
  const {count} = await db.job.updateMany({
    where: {id: jobId, status: {in: options.from}},
    data: {
      status: 'published',
      publishedAt: keep ? job.publishedAt! : now,
      expiresAt,
      rejectionReason: null,
      // Set in the same write when the caller says so (a paid post published without review).
      ...(options.needsReview !== undefined ? {needsReview: options.needsReview} : {}),
      // A new listing period gets its own expiry reminder.
      ...(keep ? {} : {expiryReminderSentAt: null}),
      ...(fresh.featuredUntil && !keep ? {isFeatured: true, featuredUntil: fresh.featuredUntil} : {}),
    },
  });
  return count === 1;
}
