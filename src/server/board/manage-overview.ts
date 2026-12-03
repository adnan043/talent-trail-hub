import {Hono, type MiddlewareHandler} from 'hono';
import {validator} from 'hono/validator';

import type {Bounded, ManageActivity, ManageOverview, ManageRefunds} from '../../lib/types-manage';
import {requireAuth, requirePermission, withDb, withViewer} from '../../platform/guards';
import {PERMISSIONS} from '../permissions';
import {DAY_MS} from './manage-shared';
import {cachedBoardSettings} from './brand';
import {cache} from '../../platform/cache';
import {staffScope} from './applicants';
import {orderNumber} from './employer-notify';
import {neverDelivered} from './employer-settle';

/**
 * F19 overview numbers and the activity chart. Each is ONE aggregate `$queryRaw` (counted in the
 * database, never thousands of rows loaded to count here; docs/agent/performance.md) over indexed
 * columns, and kept in the Site Cache for a short time (docs/agent/cache.md): reports may be a
 * couple of minutes old, and nothing per viewer is in them (the route checks the permission first).
 */
const TOP_JOBS = 5;
const REFUNDS_SHOWN = 10;

/** `?after=<since ms>:<order id>`, the refunds list's keyset cursor (anything else: the first page). */
const refundsQuery = validator('query', v => {
  const m = typeof v.after === 'string' ? /^(\d{1,15}):(\d{1,10})$/.exec(v.after) : null;
  const since = m ? new Date(Number(m[1])) : null;
  const id = m ? Number(m[2]) : 0;
  return {after: since && !Number.isNaN(since.getTime()) && id <= 2_147_483_647 ? {since, id} : null};
});
const REPORT_TTL = 120; // seconds; every admin write clears them (`forgetReportsAfterWrite`)
const REPORT_PREFIX = 'report:';

/**
 * After a successful admin write (approve, reject, close, delete, extend, settings…), the cached
 * reports go, so the dashboard shows the change at once. Employer and visitor writes still age out.
 */
export const forgetReportsAfterWrite: MiddlewareHandler = async (c, next) => {
  await next();
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.res.status < 400) await cache.delPrefix(REPORT_PREFIX).catch(() => undefined);
};

const RANGES = {'7d': 7, '30d': 30, '90d': 90, '12m': 12} as const;
type Range = keyof typeof RANGES;

const rangeQuery = validator('query', v => ({
  range: (typeof v.range === 'string' && Object.hasOwn(RANGES, v.range) ? v.range : '30d') as Range,
}));

/** Start of the UTC day (or month) the instant falls in, as the bucket's key. */
const bucketKey = (date: Date, monthly: boolean) =>
  monthly ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1) : Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

const exact = (value: number | bigint | null): Bounded => ({value: Number(value ?? 0), more: false});

export const manageOverviewRoutes = new Hono()
  .get(
  '/',
  withViewer,
  requireAuth,
  requirePermission(PERMISSIONS.BOARD_REPORTS),
  withDb,
  async c => {
    const db = c.var.db;
    const settings = await cachedBoardSettings(db);
    const body = await cache.getOrSet(`${REPORT_PREFIX}overview:${settings.currency}`, REPORT_TTL, async (): Promise<ManageOverview> => {
      const now = new Date();
      // "In the last 30 days": the same 30 UTC days as the activity chart's 30-day range (today and
      // the 29 before it), so the cards and the chart beside them never disagree.
      const since = new Date(bucketKey(now, false) - 29 * DAY_MS);
      type Totals = {revenue_all: bigint | null; revenue_30d: bigint | null; paid_orders: number; pending: number; active: number; applications: number; companies: number};
      const [[totals], top, own] = await Promise.all([
        db.$queryRaw<Totals[]>`
          SELECT
            (SELECT sum("amount_cents")::bigint FROM "listing_orders" WHERE "status" = 'paid' AND "currency" = ${settings.currency}) AS revenue_all,
            (SELECT sum("amount_cents")::bigint FROM "listing_orders" WHERE "status" = 'paid' AND "currency" = ${settings.currency} AND "paid_at" >= ${since}) AS revenue_30d,
            (SELECT count(*)::int FROM "listing_orders" WHERE "status" = 'paid' AND "currency" = ${settings.currency}) AS paid_orders,
            (SELECT count(*)::int FROM "jobs" WHERE "status" = 'pending_review') AS pending,
            (SELECT count(*)::int FROM "jobs" WHERE "status" = 'published' AND "expires_at" > ${now}) AS active,
            (SELECT count(*)::int FROM "applications" WHERE "created_at" >= ${since}) AS applications,
            (SELECT count(*)::int FROM "companies" WHERE NOT "is_blocked") AS companies`,
        db.job.findMany({
          where: {status: 'published', expiresAt: {gt: now}},
          orderBy: [{viewCount: 'desc'}, {id: 'desc'}],
          take: TOP_JOBS,
          select: {id: true, title: true, slug: true, viewCount: true, applicationCount: true, company: {select: {name: true}}},
        }),
        // The admin's own share, the same scope as the Applicants list the card links to.
        staffScope(db, settings).then(scope => db.application.count({where: {createdAt: {gte: since}, ...scope}})),
      ]);
      return {
        currency: settings.currency,
        revenueAll: exact(totals?.revenue_all ?? 0),
        revenue30d: exact(totals?.revenue_30d ?? 0),
        paidOrders: exact(totals?.paid_orders ?? 0),
        pendingApprovals: exact(totals?.pending ?? 0),
        activeJobs: exact(totals?.active ?? 0),
        applications30d: exact(totals?.applications ?? 0),
        ownApplications30d: exact(own),
        companies: exact(totals?.companies ?? 0),
        topJobs: top.map(j => ({id: j.id, title: j.title, slug: j.slug, company: j.company.name, views: j.viewCount, applicants: j.applicationCount})),
      };
    });
    return c.json(body);
  }
)
  // OPS-03: paid orders that never gave what was bought, until they are refunded. Never cached
  // (it must show a new one at once). Two kinds, read in parallel and merged: orders flagged when
  // they were settled (a partial index holds only the open ones), and paid first posts whose job
  // never went live and was rejected or closed (BIZ-02). A rejected one leaves the list by itself
  // when its employer fixes it and it is approved.
  // API-17: OLDEST first (the employer waiting longest matters most), keyset paged over
  // (since, order id). Each source reads its next page after the same cursor in the same order,
  // so the first REFUNDS_SHOWN of the two merged are the true next page; an order is in one
  // source only (flagged or not), so the cursor never skips or repeats one.
  .get('/refunds', refundsQuery, withViewer, requireAuth, requirePermission(PERMISSIONS.BOARD_REPORTS), withDb, async c => {
    const db = c.var.db;
    const cursor = c.req.valid('query').after;
    const select = {id: true, kind: true, amountCents: true, currency: true, refundNeededAt: true, company: {select: {name: true}}, job: {select: {title: true, updatedAt: true}}} as const;
    const [flagged, undelivered] = await Promise.all([
      db.listingOrder.findMany({
        where: {
          refundNeededAt: {not: null},
          status: 'paid',
          ...(cursor ? {OR: [{refundNeededAt: {gt: cursor.since}}, {refundNeededAt: cursor.since, id: {gt: cursor.id}}]} : {}),
        },
        orderBy: [{refundNeededAt: 'asc'}, {id: 'asc'}],
        take: REFUNDS_SHOWN + 1,
        select,
      }),
      db.listingOrder.findMany({
        // Since when it is owed: the job's last change (its rejection or close).
        where: cursor
          ? {AND: [neverDelivered, {OR: [{job: {updatedAt: {gt: cursor.since}}}, {job: {updatedAt: cursor.since}, id: {gt: cursor.id}}]}]}
          : neverDelivered,
        orderBy: [{job: {updatedAt: 'asc'}}, {id: 'asc'}],
        take: REFUNDS_SHOWN + 1,
        select,
      }),
    ]);
    const rows = [...flagged, ...undelivered]
      .map(o => ({...o, since: o.refundNeededAt ?? o.job?.updatedAt ?? new Date(0)}))
      .sort((x, y) => x.since.getTime() - y.since.getTime() || x.id - y.id);
    const shown = rows.slice(0, REFUNDS_SHOWN);
    const last = shown.at(-1);
    const more = rows.length > REFUNDS_SHOWN;
    const body: ManageRefunds = {
      items: shown.map(o => ({
        orderId: o.id,
        number: orderNumber(o.id),
        kind: o.kind === 'renew' ? 'renew' : 'new',
        company: o.company.name,
        jobTitle: o.job?.title ?? null,
        amountCents: o.amountCents,
        currency: o.currency,
        flaggedAt: o.since.toISOString(),
      })),
      more,
      // Left out on the last page.
      ...(more && last ? {nextAfter: `${last.since.getTime()}:${last.id}`} : {}),
    };
    return c.json(body);
  })
  .get('/activity', rangeQuery, withViewer, requireAuth, requirePermission(PERMISSIONS.BOARD_REPORTS), withDb, async c => {
    const db = c.var.db;
    const {range} = c.req.valid('query');
    const settings = await cachedBoardSettings(db);
    const body = await cache.getOrSet(`${REPORT_PREFIX}activity:${range}:${settings.currency}`, REPORT_TTL, async (): Promise<ManageActivity> => {
      const monthly = range === '12m';
      const unit = monthly ? 'month' : 'day';
      const now = new Date();
      // Newest bucket first; `starts` are the buckets' UTC start instants.
      const starts: number[] = [];
      for (let i = 0; i < RANGES[range]; i++) {
        starts.push(monthly ? Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1) : bucketKey(now, false) - i * DAY_MS);
      }
      const since = new Date(starts[starts.length - 1]!);
      // One statement: each source bucketed by UTC day/month in the database (indexes: listing_orders
      // (status, paid_at), jobs (status, published_at), applications (created_at)).
      type Bucket = {kind: string; bucket: bigint; n: number; cents: bigint | null};
      const buckets = await db.$queryRaw<Bucket[]>`
        SELECT 'paid' AS kind, (extract(epoch FROM date_trunc(${unit}, "paid_at" AT TIME ZONE 'UTC')) * 1000)::bigint AS bucket, count(*)::int AS n, sum("amount_cents")::bigint AS cents
          FROM "listing_orders" WHERE "status" = 'paid' AND "currency" = ${settings.currency} AND "paid_at" >= ${since} GROUP BY 2
        UNION ALL
        SELECT 'refund', (extract(epoch FROM date_trunc(${unit}, "refunded_at" AT TIME ZONE 'UTC')) * 1000)::bigint, count(*)::int, NULL
          FROM "listing_orders" WHERE "status" = 'refunded' AND "refunded_at" >= ${since} GROUP BY 2
        UNION ALL
        SELECT 'job', (extract(epoch FROM date_trunc(${unit}, "published_at" AT TIME ZONE 'UTC')) * 1000)::bigint, count(*)::int, NULL
          FROM "jobs" WHERE "status" IN ('published', 'expired', 'closed') AND "published_at" >= ${since} GROUP BY 2
        UNION ALL
        SELECT 'application', (extract(epoch FROM date_trunc(${unit}, "created_at" AT TIME ZONE 'UTC')) * 1000)::bigint, count(*)::int, NULL
          FROM "applications" WHERE "created_at" >= ${since} GROUP BY 2`;
      const rows = new Map(starts.map(start => [start, {period: new Date(start).toISOString(), revenueCents: 0, paidOrders: 0, refunds: 0, jobsPublished: 0, applications: 0}]));
      for (const b of buckets) {
        // The bucket's UTC start, in epoch milliseconds (the same key as `starts`).
        const row = rows.get(Number(b.bucket));
        if (!row) continue;
        if (b.kind === 'paid') {
          row.paidOrders += b.n;
          row.revenueCents += Number(b.cents ?? 0);
        } else if (b.kind === 'refund') row.refunds += b.n;
        else if (b.kind === 'job') row.jobsPublished += b.n;
        else row.applications += b.n;
      }
      return {currency: settings.currency, range, granularity: monthly ? 'month' : 'day', more: false, rows: starts.map(start => rows.get(start)!)};
    });
    return c.json(body);
  });
