import type {Prisma, PrismaClient} from '../../generated/prisma/client';
import {LIMITS} from '../../lib/board';
import {audit} from '../../platform/auth';
import {refreshActiveJobCount} from './employer';
import {notifySettled} from './employer-notify';
import {alertRefundFlagged} from '../owner-alerts';
import {publishJob, submissionTarget} from './lifecycle';
import {addDays, clockOf, DAY_MS, renewPeriod, takeBackDays} from './listing-clock';
import {forgetPublicLists} from './public-cache';
import {getBoardSettings} from './settings';

/**
 * Settling a listing order (F12, F15 renew, F25 free posting): the ONE place a paid order moves
 * its job. Marks a PENDING order paid and moves the job in one transaction, once: a second call
 * (a retried event, the thanks page's confirm, a double click) finds no pending order and does
 * nothing. Emails and the reviewers' alert go after the commit.
 *
 * Moderation is never skipped by paying:
 *   new     pending_payment → live or review, as `submissionTarget` says
 *   renew   live → the new days added to the days left (stays live; it was approved);
 *           expired → live again, unless it was edited since its approval (`needs_review`);
 *           closed by the board's admin → always into review (also in `auto` mode);
 *           closed, or edited → as `submissionTarget` says, into review with its new
 *           dates when the board reviews (approval keeps them); in review → new dates, still
 *           in review; rejected or anything else → left alone, the order flagged for a refund.
 * A job published here has `needs_review` cleared; only a review (D) clears it otherwise.
 */

/**
 * Renewals stack on the time left, never more than this many days ahead. The renew route checks it
 * first (a clear answer); settling checks it AGAIN under the job's lock, so renewals started at the
 * same moment (each saw the same days left) can't stack past it.
 */
export const RENEW_AHEAD_MAX_DAYS = 2 * LIMITS.tierDaysMax;

/**
 * Whether the board's admin closed this job and has not listed it again since: the admin's close
 * and extend are audited (`job_closed`, `job_extended`), the employer's own close is not.
 */
async function closedByBoard(t: PrismaClient, jobId: number): Promise<boolean> {
  const last = await t.auditEvent.findFirst({
    where: {targetType: 'job', targetId: String(jobId), action: {in: ['job_closed', 'job_extended']}},
    orderBy: {id: 'desc'},
    select: {action: true},
  });
  return last?.action === 'job_closed';
}

const REFUND_FLAG = 'listing_order.refund_needed';

/**
 * The board's refund rules (terms page, "Listings and payments"):
 *   - a paid first post REJECTED by a moderator before it ever went live is refunded, unless its
 *     employer fixes it and it is approved (this rule, below: listed while it stays rejected);
 *   - a listing CLOSED by its employer (also by deleting the account) is not refunded;
 *   - a listing CLOSED or DELETED by the board's admin is refunded for the paid periods still
 *     running (`flagOrdersTakenDownByBoard`, flagged at once).
 * `neverDelivered`: a paid first post whose job never went live and was rejected. Nothing was
 * delivered, so the board owes the money back, without any flag being set: it stops matching by
 * itself once the job is fixed and approved (`publishedAt` set) or the order is refunded. A Prisma
 * filter for `listing_orders`, used by the admin's list and the employer's billing.
 */
export const neverDelivered = {
  status: 'paid',
  kind: 'new',
  amountCents: {gt: 0},
  refundNeededAt: null,
  job: {publishedAt: null, status: 'rejected'},
} satisfies Prisma.ListingOrderWhereInput;

/** The same rule for one order already read with its job's `publishedAt` and `status`. */
export const isNeverDelivered = (o: {status: string; kind: string; amountCents: number; refundNeededAt: Date | null; job: {publishedAt: Date | null; status: string} | null}) =>
  o.status === 'paid' && o.kind === 'new' && o.amountCents > 0 && o.refundNeededAt === null &&
  o.job !== null && o.job.publishedAt === null && o.job.status === 'rejected';

/**
 * Inside a transaction: flags the order once (`refund_needed_at`, listed on the admin's overview
 * as a refund to make, and on the employer's billing as "refund pending"). The conditional update
 * is the look and the write in one step, so a webhook and a confirm at the same moment still flag
 * it ONCE (one audit row, one refund to make).
 */
export type Flagged = {orderId: number; reason: string};

/** `flagged`: collects the orders flagged NOW, for the owner's email after the commit (OPS-05). */
export async function flagInTransaction(t: PrismaClient, orderId: number, reason: string, flagged?: Flagged[]): Promise<void> {
  const {count} = await t.listingOrder.updateMany({where: {id: orderId, refundNeededAt: null}, data: {refundNeededAt: new Date()}});
  if (!count) return;
  console.error(`[payments] listing order ${orderId}: ${reason}; refund it in the platform dashboard`);
  await audit(t, {actorUserId: null, action: REFUND_FLAG, target: ['listing_order', orderId], meta: {reason}});
  flagged?.push({orderId, reason});
}

/** After the commit: the owner hears of each refund to make once (OPS-05). Never throws. */
export async function alertFlagged(db: PrismaClient, flagged: Flagged[], requestUrl?: string): Promise<void> {
  for (const f of flagged) await alertRefundFlagged(db, f.orderId, f.reason, requestUrl);
}

/** A paid order that cannot do what was bought: logged and in the activity log for the admin to refund. */
export async function flagForRefund(db: PrismaClient, orderId: number, reason: string): Promise<void> {
  const flagged: Flagged[] = [];
  await db.$transaction(tx => flagInTransaction(tx as unknown as PrismaClient, orderId, reason, flagged));
  await alertFlagged(db, flagged);
}

/**
 * `defer`: how to send the emails after the answer (a route passes `work => after(c, …, work)`,
 * src/server/board/after.ts). Without it (the payment hook: no request to answer) they are awaited,
 * so the work always completes.
 */
export async function settleListingOrder(
  db: PrismaClient,
  requestUrl: string,
  where: {id: number} | {checkoutId: string},
  payment: {amountCents?: number; currency?: string; paidAt?: Date | null},
  options: {defer?: (work: () => Promise<unknown>) => void} = {}
) {
  const now = new Date();
  // The moderation mode: from the database, never the Site Cache (it decides whether a paid job
  // skips review). Read BEFORE the transaction: no other query may run on this request's
  // connection while it is open, and none runs while the order and job are locked.
  const settings = await getBoardSettings(db);
  const flagged: Flagged[] = [];
  const outcome = await db.$transaction(async tx => {
    const t = tx as unknown as PrismaClient;
    // Claimed and read in ONE statement (UPDATE … RETURNING): only a PENDING order moves, once.
    const [order] = await t.listingOrder.updateManyAndReturn({
      where: {...where, status: 'pending'},
      data: {
        status: 'paid',
        paidAt: payment.paidAt ?? now,
        ...(payment.amountCents !== undefined ? {amountCents: payment.amountCents} : {}),
        ...(payment.currency ? {currency: payment.currency.toUpperCase().slice(0, 3)} : {}),
      },
      select: {id: true, kind: true, jobId: true, tierId: true, companyId: true, userId: true, durationDays: true, includesFeatured: true, amountCents: true, currency: true, tierName: true},
    });
    if (!order) return null;
    // Locked, so an employer edit running now is fully before this read (its `needs_review`
    // seen here) or waits until this commits (and sees the new status).
    if (order.jobId) await t.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${order.jobId} FOR UPDATE`;
    const job = order.jobId
      ? await t.job.findUnique({where: {id: order.jobId}, select: {id: true, status: true, publishedAt: true, expiresAt: true, needsReview: true, isFeatured: true, featuredUntil: true, reviewSince: true}})
      : null;
    if (!job) {
      if (order.amountCents > 0) await flagInTransaction(t, order.id, 'its job no longer exists', flagged);
      return {order, job: null, moved: false, refund: 'its job no longer exists'};
    }
    let moved = false;
    let refund: string | null = null;
    if (order.kind === 'renew') {
      const live = job.status === 'published' && job.expiresAt !== null && job.expiresAt > now;
      const down = job.status === 'expired' || job.status === 'closed' || (job.status === 'published' && !live);
      // Still running (live, or in review with time left on its stopped clock): the new days are
      // ADDED to what is left, as the admin's extend does. Down: a fresh period from now.
      const {clock, running, expiresAt, featuredUntil} = renewPeriod(job, order.durationDays, now);
      const period = {
        expiresAt,
        durationDays: order.durationDays,
        tierId: order.tierId,
        expiryReminderSentAt: null,
        ...(order.includesFeatured ? {isFeatured: true, featuredUntil, listingFeatured: true} : {}),
      };
      if (running && expiresAt > addDays(clock, RENEW_AHEAD_MAX_DAYS)) {
        // Another renewal settled first: this one would book the listing too far ahead.
        refund = `a renewal would list the job more than ${RENEW_AHEAD_MAX_DAYS} days ahead`;
      } else if (live || job.status === 'pending_review') {
        await t.job.update({where: {id: job.id}, data: period, select: {id: true}});
      } else if (down) {
        // Edited since its approval, or closed: as a new post would be. Closed by the board's
        // admin: always into review, so renewing never undoes the admin's close by itself.
        const target =
          job.status === 'closed' && (await closedByBoard(t, job.id))
            ? 'pending_review'
            : job.needsReview || job.status === 'closed'
              ? await submissionTarget(t, order.companyId, settings)
              : 'published';
        await t.job.update({
          where: {id: job.id},
          // Into review with its new dates: the clock waits for the approval (BIZ-01).
          data: {...period, status: target, publishedAt: now, rejectionReason: null, needsReview: target !== 'published', reviewSince: target === 'pending_review' ? now : null},
          select: {id: true},
        });
        moved = true;
      } else {
        refund = `a renewal was paid for a job that is ${job.status}`;
      }
    } else if (job.status === 'pending_payment' || job.status === 'draft') {
      await t.job.update({
        where: {id: job.id},
        data: {durationDays: order.durationDays, listingFeatured: order.includesFeatured, tierId: order.tierId, source: order.amountCents > 0 ? 'paid' : 'free'},
        select: {id: true},
      });
      const target = await submissionTarget(t, order.companyId, settings);
      if (target === 'published') {
        await publishJob(t, job.id, {from: ['pending_payment', 'draft'], now, needsReview: false});
      } else {
        // Into review: it must be approved before it is ever live (also after a close and renew).
        await t.job.updateMany({where: {id: job.id, status: {in: ['pending_payment', 'draft']}}, data: {status: 'pending_review', needsReview: true}});
      }
      moved = true;
    } else {
      refund = `a new listing was paid for a job that is already ${job.status}`;
    }
    await refreshActiveJobCount(t, order.companyId, now);
    const after = await t.job.findUnique({where: {id: job.id}, select: {id: true, title: true, slug: true, status: true, expiresAt: true}});
    // In the same transaction as the claim: a crash after the commit can never lose the flag.
    if (refund && order.amountCents > 0) await flagInTransaction(t, order.id, refund, flagged);
    return {order, job: after, moved, refund};
  });
  if (!outcome) return null;
  if (flagged.length) {
    if (options.defer) options.defer(() => alertFlagged(db, flagged, requestUrl));
    else await alertFlagged(db, flagged, requestUrl);
  }
  // After the commit: the job may have gone live, been featured, or got new dates.
  if (outcome.job) await forgetPublicLists();
  // The receipt, the "live" / "in review" email and the reviewers' alert.
  if (options.defer) options.defer(() => notifySettled(db, requestUrl, outcome));
  else await notifySettled(db, requestUrl, outcome);
  return {orderId: outcome.order.id, jobStatus: outcome.job?.status ?? null};
}

/**
 * A FULL refund (F12), in ONE transaction so a retried event finishes what a failed one began:
 * the order is refunded once. A renewal's refund takes back only the days it added, so the period
 * paid for before it stays (DATA-04); when nothing would be left, or for a first post's order, the
 * job leaves the board (in review → rejected, live → closed).
 */
export async function refundListingOrder(db: PrismaClient, checkoutId: string, refundedAt: Date): Promise<void> {
  const flagged: Flagged[] = [];
  await db.$transaction(async tx => {
    const t = tx as unknown as PrismaClient;
    // Refunded BEFORE it was settled (the paid event failed, came late, or the confirm never ran):
    // closed for good, so a later paid event or confirm can never publish a job whose money is back.
    await t.listingOrder.updateMany({where: {checkoutId, status: {in: ['pending', 'failed']}}, data: {status: 'refunded', refundedAt}});
    const {count} = await t.listingOrder.updateMany({where: {checkoutId, status: 'paid'}, data: {status: 'refunded', refundedAt}});
    if (!count) return;
    const order = await t.listingOrder.findUniqueOrThrow({
      where: {checkoutId},
      select: {id: true, jobId: true, companyId: true, kind: true, durationDays: true, includesFeatured: true, refundNeededAt: true},
    });
    // A flagged order never moved its job (a duplicate post, a renewal of a rejected job…): the
    // listing another order paid for stays up when this one is refunded, as the flag asked.
    if (!order.jobId || order.refundNeededAt) return;
    const jobOrder = order as typeof order & {jobId: number};
    // The job's other paid orders: a first post refunded after a renewal was paid on top of it
    // gives back only its own days, so the renewal's stay (DATA-13).
    const others = await t.listingOrder.findMany({where: {jobId: order.jobId, status: 'paid', refundNeededAt: null, id: {not: order.id}}, select: {id: true, amountCents: true}, take: 20});
    if ((order.kind === 'renew' || others.length) && (await takeBack(t, jobOrder, refundedAt))) return;
    // Read under the lock `takeBack` took; without it there is no other order at stake.
    const job = await t.job.findUnique({where: {id: order.jobId}, select: {status: true, expiresAt: true}});
    const now = new Date();
    const running = job?.status === 'pending_review' || (job?.status === 'published' && job.expiresAt !== null && job.expiresAt > now);
    await t.job.updateMany({where: {id: order.jobId, status: 'pending_review'}, data: {status: 'rejected', rejectionReason: 'Payment refunded'}});
    await t.job.updateMany({where: {id: order.jobId, status: 'published'}, data: {status: 'closed'}});
    // BIZ-01 (audit 3): the other orders are owed back only for days they paid that were still
    // AHEAD: a first post refunded under a renewal takes the listing down while the renewal's days
    // were still to come. A renewal refunded when nothing but its own days was left, or any refund
    // of a job already expired or closed, leaves the other orders fully delivered: never flagged.
    if (running && order.kind === 'new') {
      for (const other of others) if (other.amountCents > 0) await flagInTransaction(t, other.id, 'the first post it extended was refunded and the listing taken down with days left', flagged);
    }
    await refreshActiveJobCount(t, order.companyId);
  });
  await alertFlagged(db, flagged);
}

/**
 * A refunded order of a job that has more than this one period (a renewal, or a first post with a
 * renewal on top): its days come off the end of the listing, and so do its featured days. The
 * tier and duration fall back to the newest other paid order (CODE-01). Answers false when that
 * would leave nothing: the caller takes the job off the board. In review, the days left count
 * from when the review began.
 */
async function takeBack(
  t: PrismaClient,
  order: {id: number; jobId: number; companyId: number; durationDays: number; includesFeatured: boolean},
  refundedAt: Date
): Promise<boolean> {
  await t.$queryRaw`SELECT "id" FROM "jobs" WHERE "id" = ${order.jobId} FOR UPDATE`;
  const [job, previous] = await Promise.all([
    t.job.findUnique({
      where: {id: order.jobId},
      select: {status: true, expiresAt: true, isFeatured: true, featuredUntil: true, reviewSince: true},
    }),
    t.listingOrder.findFirst({
      where: {jobId: order.jobId, status: 'paid', refundNeededAt: null, id: {not: order.id}},
      orderBy: {id: 'desc'},
      select: {tierId: true, durationDays: true, includesFeatured: true},
    }),
  ]);
  if (!job?.expiresAt || (job.status !== 'published' && job.status !== 'pending_review')) return false;
  // Its days (and featured days) off the end; in review, counted from when the review began.
  const back = takeBackDays({...job, expiresAt: job.expiresAt}, order.durationDays, order.includesFeatured, new Date());
  if (!back) return false;
  const {expiresAt} = back;
  await t.job.update({
    where: {id: order.jobId},
    data: {
      ...back,
      expiryReminderSentAt: null,
      ...(previous ? {tierId: previous.tierId, durationDays: previous.durationDays, listingFeatured: previous.includesFeatured} : {}),
    },
    select: {id: true},
  });
  await audit(t, {
    actorUserId: null,
    action: 'listing_order.renewal_refunded',
    target: ['job', order.jobId],
    meta: {orderId: order.id, days: order.durationDays, expiresAt: expiresAt.toISOString(), refundedAt: refundedAt.toISOString()},
  });
  await refreshActiveJobCount(t, order.companyId);
  return true;
}

/**
 * DATA-01 (audit 3): a checkout paid AFTER its order failed (superseded by another checkout, the
 * unpaid job closed, or swept as abandoned). The money was taken, so the order is `paid` from now
 * on, with the charged amount, AND flagged for a refund in the same transaction: it is
 * listed under "Refunds to make" and as "refund pending" in the employer's billing (both read paid
 * orders). It never moves its job. A refund event that came first left it `refunded`: nothing to do.
 */
export async function flagLatePayment(
  db: PrismaClient,
  orderId: number,
  payment: {amountCents: number; currency?: string; paidAt?: Date | null}
): Promise<void> {
  const flagged: Flagged[] = [];
  await db.$transaction(async tx => {
    const t = tx as unknown as PrismaClient;
    const {count} = await t.listingOrder.updateMany({
      where: {id: orderId, status: 'failed'},
      data: {
        status: 'paid',
        paidAt: payment.paidAt ?? new Date(),
        amountCents: payment.amountCents,
        ...(payment.currency ? {currency: payment.currency.toUpperCase().slice(0, 3)} : {}),
      },
    });
    if (count) await flagInTransaction(t, orderId, 'a superseded or failed checkout was paid', flagged);
  });
  await alertFlagged(db, flagged);
}

/**
 * The board's admin closes or deletes a job (BIZ-02, audit 3; the board's refund rules above): the
 * paid orders whose days were still to run are flagged for a refund. `job` is the job as it was
 * BEFORE the admin's action. Never live: every paid order. Live, or in review with time left on its
 * stopped clock: the newest paid orders, as many as cover the days that were left (older ones were
 * used up). Rejected before it went live (deleted): its paid order. Expired or closed: nothing. Inside the action's transaction; the caller sends
 * `alertFlagged` after the commit.
 */
export async function flagOrdersTakenDownByBoard(
  t: PrismaClient,
  job: {id: number; status: string; publishedAt: Date | null; expiresAt: Date | null; reviewSince: Date | null},
  reason: string,
  now = new Date()
): Promise<Flagged[]> {
  const flagged: Flagged[] = [];
  const running = job.status === 'published' || job.status === 'pending_review';
  // Rejected before it ever went live: already owed by the reject rule, and deleting the job must not
  // lose it. Closed by its employer, expired: nothing is owed.
  const owed = job.status === 'rejected' && !job.publishedAt;
  if (!running && !owed) return flagged;
  const orders = await t.listingOrder.findMany({
    where: {jobId: job.id, status: 'paid', amountCents: {gt: 0}, refundNeededAt: null},
    orderBy: {id: 'desc'},
    select: {id: true, durationDays: true},
    take: 20,
  });
  if (!job.publishedAt) {
    for (const o of orders) await flagInTransaction(t, o.id, reason, flagged);
    return flagged;
  }
  let left = job.expiresAt ? job.expiresAt.getTime() - clockOf(job, now).getTime() : 0;
  for (const o of orders) {
    if (left <= 0) break;
    await flagInTransaction(t, o.id, reason, flagged);
    left -= o.durationDays * DAY_MS;
  }
  return flagged;
}

/** A rejected job's employer gets this long to fix and send it again before the owner is emailed. */
const NEVER_DELIVERED_ALERT_AFTER_MS = 2 * 86_400_000;
const NEVER_DELIVERED_ALERT_BATCH = 10;

/**
 * BIZ-03 (audit 3): the owner is emailed about every paid first post that was never delivered
 * (`neverDelivered`: rejected before it went live), not only about flagged orders. Run by the
 * 10-minute `board-email-retry` task. A job changed within the last 2 days waits (its employer
 * may still fix it and send it again). Orders already alerted (or
 * waiting for another try) are skipped in the query, so each run reads only new ones, at most 10.
 */
export async function alertNeverDelivered(db: PrismaClient, siteUrl: string, now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - NEVER_DELIVERED_ALERT_AFTER_MS);
  const rows = await db.$queryRaw<{id: number}[]>`
    SELECT o."id" FROM "listing_orders" o
      JOIN "jobs" j ON j."id" = o."job_id"
     WHERE o."status" = 'paid' AND o."kind" = 'new' AND o."amount_cents" > 0 AND o."refund_needed_at" IS NULL
       AND j."published_at" IS NULL AND j."status" = 'rejected' AND j."updated_at" < ${before}
       AND NOT EXISTS (
         SELECT 1 FROM "audit_events" a
          WHERE a."target_type" = 'owner_alert' AND a."target_id" = 'refund:' || o."id"::text
            AND a."action" IN ('owner_alert.sent', 'owner_alert.pending'))
     ORDER BY o."id"
     LIMIT ${NEVER_DELIVERED_ALERT_BATCH}`;
  let sent = 0;
  for (const r of rows) {
    if (await alertRefundFlagged(db, r.id, 'its job was rejected before it ever went live', siteUrl)) sent++;
  }
  return sent;
}
