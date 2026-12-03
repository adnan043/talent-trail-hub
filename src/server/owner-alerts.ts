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
 * at most `HOURLY_CAP` alerts of any kind go per hour. Never personal data in the text: ids and
 * fixed reasons only. Never throws: the caller's work (a payment, a task) must not depend on it.
 *
 * Call these AFTER the work's transaction commits, never inside it.
 */

const TARGET = 'owner_alert';
const SENT = 'owner_alert.sent';
const HOURLY_CAP = 10;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface OwnerAlert {
  /** What makes two alerts "the same" (`refund:42`, `task:board-purge`); at most 64 characters. */
  key: string;
  subject: string;
  text: string;
  /** A site path the email links to (`/dashboard/`). */
  path?: string;
}

/**
 * Claims the alert in the activity log, then sends it. `true` when it was sent now; `false` when it
 * went already within `windowMs`, the hourly cap is reached, or it could not be sent.
 */
export async function alertOwner(db: PrismaClient, alert: OwnerAlert, windowMs: number, requestUrl?: string): Promise<boolean> {
  const key = alert.key.slice(0, 64);
  try {
    const claimed = await db.$transaction(async tx => {
      const t = tx as unknown as PrismaClient;
      // One alert decision at a time (a transaction lock, released at commit): two flags or two
      // failures at the same moment never both send.
      await t.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('owner-alert'))`;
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
      if (same || recent.length >= HOURLY_CAP) return false;
      await t.auditEvent.create({data: {actorUserId: null, action: SENT, targetType: TARGET, targetId: key}, select: {id: true}});
      return true;
    });
    if (!claimed) return false;
    const url = requestUrl ?? config.siteUrl;
    if (!url) return false;
    const status = await siteKeyPost(url, '/emails', {
      kind: 'notification',
      subject: alert.subject.slice(0, 200),
      text: alert.text.slice(0, 2000),
      ...(alert.path ? {path: alert.path} : {}),
    });
    if (status !== 202 && status !== 200) {
      console.warn(`[owner-alert] ${key}: platform answered ${status || 'nothing'}`);
      return false;
    }
    return true;
  } catch (err) {
    console.warn(`[owner-alert] ${key}: ${err instanceof SiteKeyMissing ? 'no Site Key, not sent' : errorLabel(err)}`);
    return false;
  }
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
        'Refund it in the payments dashboard, then mark it refunded under "Refunds to make" on your site\'s dashboard.',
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
