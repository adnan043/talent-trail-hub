import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

import {app} from '../../src/server/app';
import {alertNeverDelivered} from '../../src/server/board/employer-settle';
import {alertOwner, alertRefundFlagged, noteTaskFailure, retryOwnerAlerts} from '../../src/server/owner-alerts';
import {Browser, configureEnv, DATABASE_URL, db, resetDatabase} from './support/harness';

/**
 * OPS-05: the owner hears about a refund to make or a task that keeps failing by email (kind
 * `notification`, no `to`), at most once per alert, never a flood. OPS-01: /health pings the database.
 */
const DAY = 86_400_000;

describe.skipIf(!DATABASE_URL)('owner alerts (integration, real Postgres)', () => {
  let sent: Array<Record<string, unknown>>;
  /** What the fake platform answers for the next sends (then 202). */
  let answers: number[];

  beforeAll(() => configureEnv());
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    await resetDatabase();
    sent = [];
    answers = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const status = answers.shift() ?? 202;
      if (String(url).endsWith('/api/site/v1/emails') && status === 202) sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(null, {status});
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('a refund flag emails the owner once, with no address and no personal data', async () => {
    const results = await Promise.all(Array.from({length: 8}, () => alertRefundFlagged(db, 42, 'job rejected')));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({kind: 'notification', path: '/dashboard/'});
    expect(sent[0]).not.toHaveProperty('to');
    expect(String(sent[0]!.text)).toContain('#42');
    // Another order is another alert.
    expect(await alertRefundFlagged(db, 43, 'job rejected')).toBe(true);
  });

  it('never more than 10 alerts an hour, whatever the keys', async () => {
    for (let i = 0; i < 14; i++) await alertOwner(db, {key: `k${i}`, subject: 's', text: 't'}, 60_000);
    expect(sent).toHaveLength(10);
  });

  it('a task alerts from its third failure in 3 hours, then not again that day', async () => {
    const err = Object.assign(new Error('boom secret@example.test'), {code: 'P1001'});
    expect(await noteTaskFailure(db, 'board-purge', err)).toBe(false);
    expect(await noteTaskFailure(db, 'board-purge', err)).toBe(false);
    expect(await noteTaskFailure(db, 'board-purge', err)).toBe(true);
    expect(await noteTaskFailure(db, 'board-purge', err)).toBe(false);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).not.toContain('secret@example.test');
    expect(await db.auditEvent.count({where: {action: 'task.failed', targetId: 'board-purge'}})).toBe(4);
  });

  it('/health answers 200 with database:true when the database answers', async () => {
    const res = await new Browser(app).get('/site-api/health');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ok: true, database: true});
  });
  // ---- Third audit: OPS-01, BIZ-03 ----
  const SITE = 'https://shop.example.test';
  const pendingRows = () => db.auditEvent.count({where: {targetType: 'owner_alert', action: 'owner_alert.pending'}});

  it('OPS-01: an alert the platform failed to take is kept and sent by the next retry run', async () => {
    answers = [503];
    expect(await alertRefundFlagged(db, 77, 'job deleted')).toBe(false);
    expect(sent).toHaveLength(0);
    expect(await pendingRows()).toBe(1);
    // The failed claim does not hide it: the retry sends it, once.
    expect(await retryOwnerAlerts(db, SITE)).toEqual({alertsSent: 1, alertsWaiting: 0});
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.text)).toContain('#77');
    expect(await pendingRows()).toBe(0);
    expect(await retryOwnerAlerts(db, SITE)).toEqual({alertsSent: 0, alertsWaiting: 0});
    expect(await alertRefundFlagged(db, 77, 'job deleted')).toBe(false);
    expect(sent).toHaveLength(1);
  });

  it('OPS-01: alerts over the hourly cap wait and go out in a later hour', async () => {
    for (let i = 0; i < 12; i++) await alertOwner(db, {key: `cap${i}`, subject: 's', text: 't'}, DAY);
    expect(sent).toHaveLength(10);
    expect(await pendingRows()).toBe(2);
    expect(await retryOwnerAlerts(db, SITE)).toEqual({alertsSent: 0, alertsWaiting: 2});
    // An hour later.
    await db.auditEvent.updateMany({where: {action: 'owner_alert.sent'}, data: {createdAt: new Date(Date.now() - 2 * 3_600_000)}});
    expect(await retryOwnerAlerts(db, SITE)).toEqual({alertsSent: 2, alertsWaiting: 0});
    expect(sent.map(m => m.subject)).toHaveLength(12);
    expect(await pendingRows()).toBe(0);
  });

  it('BIZ-03: a paid post rejected or closed before it went live alerts the owner once, after 2 days', async () => {
    const category = await db.category.upsert({where: {slug: 'engineering'}, create: {name: 'Engineering', slug: 'engineering'}, update: {}, select: {id: true}});
    const co = await db.company.create({data: {name: 'Acme', slug: 'acme-alerts', activeJobCount: 0}, select: {id: true}});
    const job = await db.job.create({
      data: {companyId: co.id, categoryId: category.id, title: 'Designer', slug: 'designer-alerts', descriptionHtml: '<p>x</p>', descriptionMd: 'x', employmentType: 'FULL_TIME', workplaceType: 'remote', status: 'rejected', publishedAt: null},
      select: {id: true},
    });
    const order = await db.listingOrder.create({
      data: {companyId: co.id, jobId: job.id, kind: 'new', status: 'paid', amountCents: 9900, tierName: 'Standard', durationDays: 30, paidAt: new Date()},
      select: {id: true},
    });
    // Rejected just now: the employer may still fix it.
    expect(await alertNeverDelivered(db, SITE)).toBe(0);
    await db.$executeRaw`UPDATE "jobs" SET "updated_at" = now() - interval '3 days' WHERE "id" = ${job.id}`;
    expect(await alertNeverDelivered(db, SITE)).toBe(1);
    expect(String(sent[0]!.text)).toContain(`#${order.id}`);
    expect(await alertNeverDelivered(db, SITE)).toBe(0);
    expect(sent).toHaveLength(1);
  });
});
