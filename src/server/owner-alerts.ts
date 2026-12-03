import type {PrismaClient} from '../generated/prisma/client';
import {siteKeyPost, SiteKeyMissing} from '../platform/api';
import {config} from '../platform/config';
import {errorLabel} from './error-label';

/**
 * Emails to the site's OWNER when something needs a person (OPS-05): a paid listing to refund, a
 * scheduled task that keeps failing. Sent by the platform as kind `notification` with NO `to` (the
 * site never knows the owner's address: AGENTS.md "The owner comes only from View as admin").
 *
 * Never a flood: each alert has a key and goes at most once per its window (an `owner_alert.sent`
 * row in the activity log, written under a transaction lock, so two requests at once send one), and
 * at most `HOURLY_CAP` alerts of any kind go per hour. Never lost (OPS-01, audit 3): one that cannot
 * go now waits as an `owner_alert.pending` row for `retryOwnerAlerts`. Never personal data in the text: ids and
 * fixed reasons only. Never throws: the caller's work (a payment, a task) must not depend on it.
 *
 * Call these AFTER the work's transaction commits, never inside it.
 */

const TARGET = 'owner_alert';
const SENT = 'owner_alert.sent';
/** OPS-01 (audit 3): an alert not sent yet (the platform failed, or the hourly cap was reached), tried again later. */
const PENDING = 'owner_alert.pending';
const HOURLY_CAP = 10;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Pending alerts older than this are given up (the situation is on the dashboard anyway). */
const PENDING_MAX_AGE_MS = 7 * DAY_MS;
const RETRY_BATCH = 10;

export interface OwnerAlert {
  /** What makes two alerts "the same" (`refund:42`, `task:board-purge`); at most 64 characters. */
  key: string;
  subject: string;
  text: string;
  /** A site path the email links to (`/dashboard/`). */
  path?: string;
}

/** What a pending row keeps to send the alert later: no personal data (ids and fixed reasons). */
type PendingMeta = {subject: string; text: string; path?: string; windowMs: number};

const LOCK = 'owner-alert';

/**
 * Claims the alert in the activity log, then sends it. `true` when it was sent now; `false` when it
 * went already within `windowMs`, or it could not go now. OPS-01 (audit 3): an alert that could not
 * go now (the hourly cap is reached, the platform failed or did not answer) is KEPT as a pending
 * row and sent again by `retryOwnerAlerts` (every 10 minutes), so it is late, never lost.
 */
export async function alertOwner(db: PrismaClient, alert: OwnerAlert, windowMs: number, requestUrl?: string): Promise<boolean> {
  const key = alert.key.slice(0, 64);
  const pending: PendingMeta = {subject: alert.subject.slice(0, 200), text: alert.text.slice(0, 2000), ...(alert.path ? {path: alert.path} : {}), windowMs};
  let claim: bigint | number | null = null;
  try {
    const decision = await db.$transaction(async tx => {
      const t = tx as unknown as PrismaClient;
      // One alert decision at a time (a transaction lock, released at commit): two flags or two
      // failures at the same moment never both send.
      await t.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
      const now = Date.now();
      const [same, recent] = await Promise.all([
        t.auditEvent.findFirst({
          where: {targetType: TARGET, targetId: key, action: SENT, createdAt: {gte: new Date(now - windowMs)}},
          select: {id: true},
        }),
        t.auditEvent.findMany({
          where: {targetType: TARGET, action: SENT, createdAt: {gte: new Date(now - HOUR_MS)}},
          select: {id: true},
          take: HOURLY_CAP,
        }),
      ]);
      if (same) return 'done' as const;
      if (recent.length >= HOURLY_CAP) {
        await keepPending(t, key, pending);
        return 'later' as const;
      }
      const row = await t.auditEvent.create({data: {actorUserId: null, action: SENT, targetType: TARGET, targetId: key}, select: {id: true}});
      return row.id;
    });
    if (decision === 'done') return false;
    if (decision === 'later') return false;
    claim = decision;
    const url = requestUrl ?? config.siteUrl;
    if (!url) throw new Error('no site address');
    const status = await siteKeyPost(url, '/emails', {kind: 'notification', subject: pending.subject, text: pending.text, ...(pending.path ? {path: pending.path} : {})});
    if (status !== 202 && status !== 200) throw new Error(`platform answered ${status || 'nothing'}`);
    // Sent: a pending row from an earlier try is done.
    await db.auditEvent.deleteMany({where: {targetType: TARGET, targetId: key, action: PENDING}});
    return true;
  } catch (err) {
    console.warn(`[owner-alert] ${key}: ${err instanceof SiteKeyMissing ? 'no Site Key, not sent' : errorLabel(err)}; kept for another try`);
    // Not sent: the claim goes (it would hide the alert for its whole window) and the alert waits
    // as a pending row. Best effort: a failure here only loses the retry, never the caller's work.
    try {
      await db.$transaction(async tx => {
        const t = tx as unknown as PrismaClient;
        await t.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${LOCK}))`;
        if (claim !== null) await t.auditEvent.deleteMany({where: {id: claim, action: SENT}});
        await keepPending(t, key, pending);
      });
    } catch (e) {
      console.warn(`[owner-alert] ${key}: not kept for another try: ${errorLabel(e)}`);
    }
    return false;
  }
}

/** One pending row per alert key (under the alert lock). */
async function keepPending(t: PrismaClient, key: string, meta: PendingMeta): Promise<void> {
  const kept = await t.auditEvent.findFirst({where: {targetType: TARGET, targetId: key, action: PENDING}, select: {id: true}});
  if (!kept) await t.auditEvent.create({data: {actorUserId: null, action: PENDING, targetType: TARGET, targetId: key, meta}, select: {id: true}});
}

const isPendingMeta = (m: unknown): m is PendingMeta =>
  !!m && typeof m === 'object' && typeof (m as PendingMeta).subject === 'string' && typeof (m as PendingMeta).text === 'string' && typeof (m as PendingMeta).windowMs === 'number';

/**
 * OPS-01 (audit 3): sends again the alerts kept as pending, oldest first, at most 10 a run (the
 * hourly cap still holds: one over it stays pending). Run by the 10-minute `board-email-retry`
 * task. Pending rows older than 7 days are given up (deleted). Never throws.
 */
export async function retryOwnerAlerts(db: PrismaClient, siteUrl: string, now = new Date()): Promise<{alertsSent: number; alertsWaiting: number}> {
  const summary = {alertsSent: 0, alertsWaiting: 0};
  try {
    await db.auditEvent.deleteMany({where: {targetType: TARGET, action: PENDING, createdAt: {lt: new Date(now.getTime() - PENDING_MAX_AGE_MS)}}});
    const rows = await db.auditEvent.findMany({
      where: {targetType: TARGET, action: PENDING},
      orderBy: {id: 'asc'},
      select: {id: true, targetId: true, meta: true},
      take: RETRY_BATCH,
    });
    for (const row of rows) {
      if (!row.targetId || !isPendingMeta(row.meta)) {
        await db.auditEvent.deleteMany({where: {id: row.id}});
        continue;
      }
      const {windowMs, ...alert} = row.meta;
      if (await alertOwner(db, {key: row.targetId, ...alert}, windowMs, siteUrl)) summary.alertsSent++;
      else summary.alertsWaiting++;
      // Already sent in its window by another path: nothing left to do for this row.
      const sent = await db.auditEvent.findFirst({
        where: {targetType: TARGET, targetId: row.targetId, action: SENT, createdAt: {gte: new Date(Date.now() - windowMs)}},
        select: {id: true},
      });
      if (sent) await db.auditEvent.deleteMany({where: {targetType: TARGET, targetId: row.targetId, action: PENDING}});
    }
  } catch (err) {
    console.warn(`[owner-alert] retry: ${errorLabel(err)}`);
  }
  return summary;
}

/**
 * A paid listing order was flagged for a refund (`flagForRefund` / `flagInTransaction` in
 * src/server/board/employer-settle.ts). Once per order. Call it after the flag's transaction
 * commits, only when the flag was set NOW (the conditional update's `count` was 1).
 */
export function alertRefundFlagged(db: PrismaClient, orderId: number, reason: string, requestUrl?: string): Promise<boolean> {
  return alertOwner(
    db,
    {
      key: `refund:${orderId}`,
      subject: 'A job listing payment needs a refund',
      text:
        `Listing order #${orderId} was paid but could not be delivered (${reason.slice(0, 200)}). ` +
        'Refund it in the payments dashboard: it leaves "Refunds to make" on your site\'s dashboard once the refund comes back.',
      path: '/dashboard/',
    },
    365 * DAY_MS,
    requestUrl
  );
}

/** Failures of one task within this window that count as "keeps failing". */
const TASK_FAILURES = 3;
const TASK_WINDOW_MS = 3 * HOUR_MS;

/**
 * A scheduled task failed (src/server/background.ts). Records the failure in the activity log
 * (`task.failed`) and, from the third failure of that task within 3 hours, emails the owner, at
 * most once a day per task. Never throws: the caller rethrows its own error so the job is retried.
 */
export async function noteTaskFailure(db: PrismaClient, task: string, err: unknown): Promise<boolean> {
  const name = task.slice(0, 48);
  try {
    await db.auditEvent.create({
      data: {actorUserId: null, action: 'task.failed', targetType: 'task', targetId: name, meta: {error: errorLabel(err)}},
      select: {id: true},
    });
    const failures = await db.auditEvent.findMany({
      where: {targetType: 'task', targetId: name, action: 'task.failed', createdAt: {gte: new Date(Date.now() - TASK_WINDOW_MS)}},
      select: {id: true},
      take: TASK_FAILURES,
    });
    if (failures.length < TASK_FAILURES) return false;
  } catch (e) {
    console.warn(`[owner-alert] task ${name}: ${errorLabel(e)}`);
    return false;
  }
  return alertOwner(
    db,
    {
      key: `task:${name}`,
      subject: 'A scheduled task on your site keeps failing',
      text:
        `The "${name}" task failed ${TASK_FAILURES} times in the last 3 hours (last error: ${errorLabel(err)}). ` +
        'Open the Jobs tab of your site in the dashboard to see its runs.',
      path: '/dashboard/',
    },
    DAY_MS
  );
}
