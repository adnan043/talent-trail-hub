import {createHmac} from 'node:crypto';

import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

import {EMPTY_JOB_VALUES} from '../../src/lib/job-input';
import {getDb} from '../../src/platform/db';
import {handlePaymentDelivery} from '../../src/platform/payments';
import {inRequestScope} from '../../src/platform/request-scope';
import {app} from '../../src/server/app';
import {cachedBoardSettings, forgetBoardSettings} from '../../src/server/board/brand';
import {flagForRefund} from '../../src/server/board/employer-settle';
import {runExpiry} from '../../src/server/board/tasks';
import {paymentHooks} from '../../src/server/payments-hooks';
import {env} from './support/cloudflare-workers';
import {Browser, configureEnv, DATABASE_URL, db, ownerSignedIn, resetDatabase, signedIn, userId} from './support/harness';

/**
 * The PAID listing path end to end: the admin's priced tier (catalogue), the employer's post
 * (server-priced checkout), the platform's SIGNED payment event (`/site-api/_platform/payments`,
 * as `src/pages/site-api/[...path].ts` mounts it) and the thanks page's confirm
 * (`GET /site-api/checkout/:id`), replays, refunds and renewals. The platform is faked.
 */

const SECRET = 'jobs-secret-for-integration-0123456789abcdef';
const DAY = 86_400_000;
const PRICES = {'listing-30': 9900, 'listing-60': 14900} as Record<string, number>;
const started: Array<Record<string, unknown>> = [];
/** What the fake platform answers for GET /payments/checkout/:id. */
const checkouts = new Map<string, Record<string, unknown>>();
let seq = 0;
let eventSeq = 0;
const previousFetch = globalThis.fetch;

function fakePlatform() {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.includes('/api/site/v1/payments') ? url.slice(url.indexOf('/api/site/v1/payments') + 21).split('?')[0] : null;
    if (path === '') {
      const price = (key: string) => ({key, name: key, description: null, amountCents: PRICES[key], currency: 'USD', interval: 'one_time', intervalCount: 1, trialDays: 0});
      return Response.json({data: {mode: 'test', ready: true, prices: Object.keys(PRICES).map(price)}});
    }
    if (path === '/checkout/gateways') return Response.json({data: {gateways: [{slug: 'stripe', name: 'Card'}]}});
    if (path === '/checkout' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      started.push(body);
      const id = `pcs_board${String(++seq).padStart(8, '0')}`;
      checkouts.set(id, {...checkout(id, String(body.price)), status: 'open', paidAt: null, metadata: body.metadata ?? {}, customerRef: body.customerRef ?? null});
      return Response.json({data: {id, mode: 'test', embedded: {kind: 'window', gateway: 'stripe', checkoutUrl: 'https://pay.example/x', returnUrl: '/'}}});
    }
    if (path?.startsWith('/checkout/')) {
      const found = checkouts.get(decodeURIComponent(path.slice('/checkout/'.length)));
      return found ? Response.json({data: found}) : Response.json({errors: [{code: 'E_NOT_FOUND'}]}, {status: 404});
    }
    return previousFetch(input, init);
  };
}

const checkout = (id: string, price = 'listing-30', over: Record<string, unknown> = {}) => ({
  id, mode: 'test', status: 'paid', price, quantity: 1, email: 'emp@example.test', amountCents: PRICES[price] ?? 100, currency: 'USD',
  paidAt: new Date().toISOString(), subscription: null, metadata: {}, customerRef: null, ...over,
});

/** The platform marks the checkout paid (so a confirm sees it) and returns its paid copy. */
function pay(id: string) {
  const paid = {...checkouts.get(id)!, status: 'paid', paidAt: new Date().toISOString()};
  checkouts.set(id, paid);
  return paid;
}

/** A signed delivery, run like the Worker would (request scope, Site Database). */
async function deliver(type: string, data: unknown, id = `pev_board${++eventSeq}`) {
  const text = JSON.stringify({id, type, mode: 'test', createdAt: new Date().toISOString(), data});
  const at = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', SECRET).update(`${at}.${text}`).digest('hex');
  const request = new Request(`https://shop.example.test/site-api/_platform/payments`, {
    method: 'POST', headers: {'content-type': 'application/json', 'x-site-signature': `t=${at},v1=${mac}`}, body: text,
  });
  return inRequestScope(async () => {
    const res = await handlePaymentDelivery(request, paymentHooks);
    await getDb()?.$disconnect();
    return {status: res.status, json: (await res.json()) as Record<string, unknown>, id};
  });
}

const description = 'We are hiring a careful engineer to build and run our services. '.repeat(5);
let categoryId = 0;
const jobValues = (over: Record<string, string> = {}) => ({...EMPTY_JOB_VALUES, title: 'Backend Engineer', categoryId: String(categoryId), descriptionMd: description, tags: 'go', ...over});
const company = (name = 'Acme Robots') => ({companyName: name, website: 'https://acme.example', location: 'Berlin', about: 'We build robots.'});
const logs = (templateKey: string) => db.emailLog.count({where: {templateKey}});
const jobOf = (id: number) =>
  db.job.findUniqueOrThrow({where: {id}, select: {status: true, expiresAt: true, durationDays: true, tierId: true, expiryReminderSentAt: true, needsReview: true, source: true}});

describe.skipIf(!DATABASE_URL)('board payments: the paid listing path (integration, real Postgres)', () => {
  let owner: Browser;
  let emp: Browser;
  let standard = 0;
  let long = 0;

  async function moderation(mode: 'all' | 'auto') {
    expect((await owner.request('PUT', '/site-api/manage/settings/moderation', {mode})).status).toBe(200);
    forgetBoardSettings();
  }
  /** Employer posts on the Standard tier, with fields the server must ignore. */
  async function postPaid(browser = emp, over: Record<string, unknown> = {}) {
    const res = await browser.post('/site-api/employer/post', {
      job: jobValues(), company: company(), tierId: standard,
      price: 1, amountCents: 1, priceKey: 'listing-cheap', durationDays: 365, includesFeatured: true, featured: true, metadata: {listingOrder: '999'}, ...over,
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.status).toBe('checkout');
    return {jobId: res.json.jobId as number, orderId: res.json.orderId as number, checkoutId: (res.json.checkout as {id: string}).id};
  }

  beforeAll(() => {
    configureEnv();
    (env as Record<string, string>).SITE_JOBS_SECRET = SECRET;
    fakePlatform();
  });
  afterAll(async () => {
    globalThis.fetch = previousFetch;
    delete (env as Record<string, string | undefined>).SITE_JOBS_SECRET;
    await db.$disconnect();
  });
  beforeEach(async () => {
    await resetDatabase();
    forgetBoardSettings();
    started.length = 0;
    checkouts.clear();
    categoryId = (await db.category.upsert({where: {slug: 'engineering'}, create: {name: 'Engineering', slug: 'engineering'}, update: {isActive: true}, select: {id: true}})).id;
    owner = await ownerSignedIn(app, undefined, '203.0.113.31');
    // (1) The admin's paid tiers, priced from the catalogue; free posting stays off.
    const tier = (name: string, priceKey: string, durationDays: number) => owner.post('/site-api/manage/tiers', {name, priceKey, durationDays, isActive: true});
    const a = await tier('Standard', 'listing-30', 30);
    expect(a.status, JSON.stringify(a.json)).toBe(201);
    standard = (a.json.tier as {id: number}).id;
    long = ((await tier('Long', 'listing-60', 60)).json.tier as {id: number}).id;
    const tiers = await owner.get('/site-api/manage/tiers');
    expect(tiers.json).toMatchObject({freePostingEnabled: false, tiers: [{id: standard, priceCents: 9900, priceKey: 'listing-30'}, {id: long, priceCents: 14900}]});
    emp = await signedIn(app, 'emp@example.test', undefined, '203.0.113.32');
  });

  it("(2-4) moderation 'all': server-priced checkout, event + confirm + replay settle once, into review", async () => {
    const {jobId, orderId, checkoutId} = await postPaid();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({price: 'listing-30', quantity: 1, customerRef: String(await userId('emp@example.test')), metadata: {listingOrder: String(orderId)}});
    for (const key of ['amountCents', 'durationDays', 'includesFeatured', 'featured']) expect(started[0]).not.toHaveProperty(key);
    expect(await db.listingOrder.findUniqueOrThrow({where: {id: orderId}, select: {status: true, checkoutId: true, amountCents: true, durationDays: true, includesFeatured: true, priceKey: true}}))
      .toEqual({status: 'pending', checkoutId, amountCents: 9900, durationDays: 30, includesFeatured: false, priceKey: 'listing-30'});
    expect((await jobOf(jobId)).status).toBe('pending_payment');

    const paid = pay(checkoutId);
    const first = await deliver('checkout.paid', paid);
    expect(first.status).toBe(200);
    const confirm = await emp.get(`/site-api/checkout/${checkoutId}`);
    expect(confirm.status).toBe(200);
    expect(confirm.json.checkout).toMatchObject({id: checkoutId, status: 'paid'});
    expect(confirm.json.checkout).not.toHaveProperty('metadata');
    expect((await deliver('checkout.paid', paid, first.id)).json).toMatchObject({duplicate: true});
    // A second delivery of the same payment under a new event id: still once.
    expect((await deliver('checkout.paid', paid)).status).toBe(200);

    expect(await db.listingOrder.count({where: {status: 'paid'}})).toBe(1);
    expect(await db.order.count()).toBe(1);
    const job = await jobOf(jobId);
    expect(job).toMatchObject({status: 'pending_review', needsReview: true, durationDays: 30, source: 'paid'});
    expect(await logs('order-receipt')).toBe(1);
    expect(await logs('job-submitted')).toBe(1);
    expect(await logs('job-approved')).toBe(0);
  });

  it("(4) moderation 'auto': the confirm alone publishes for the tier's days; the later event adds nothing", async () => {
    await moderation('auto');
    const before = Date.now();
    const {jobId, checkoutId} = await postPaid();
    pay(checkoutId);
    expect((await emp.get(`/site-api/checkout/${checkoutId}`)).status).toBe(200);
    const job = await jobOf(jobId);
    expect(job.status).toBe('published');
    expect(job.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 30 * DAY - 1000);
    expect(job.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 30 * DAY + 1000);
    expect((await deliver('checkout.paid', checkouts.get(checkoutId))).status).toBe(200);
    expect((await jobOf(jobId)).expiresAt).toEqual(job.expiresAt);
    expect(await logs('order-receipt')).toBe(1);
    expect(await logs('job-approved')).toBe(1);
  });

  it("(5) a paid checkout matching no listing order changes nothing, whatever its metadata says", async () => {
    await moderation('auto');
    const mine = await postPaid();
    const other = await signedIn(app, 'other@example.test', undefined, '203.0.113.33');
    // A plain Buy-button checkout whose browser metadata names the employer's order and job.
    const forged = await other.post('/site-api/checkout', {price: 'listing-30', metadata: {listingOrder: String(mine.orderId), jobId: String(mine.jobId)}});
    expect(forged.status, JSON.stringify(forged.json)).toBe(200);
    const forgedId = forged.json.id as string;
    expect((await deliver('checkout.paid', pay(forgedId))).status).toBe(200);
    expect((await other.get(`/site-api/checkout/${forgedId}`)).status).toBe(200);
    // And an id the platform never issued to this site.
    expect((await deliver('checkout.paid', checkout('pcs_nobody000000001', 'listing-30', {metadata: {listingOrder: String(mine.orderId)}}))).status).toBe(200);

    expect(await db.listingOrder.findUniqueOrThrow({where: {id: mine.orderId}, select: {status: true}})).toEqual({status: 'pending'});
    expect((await jobOf(mine.jobId)).status).toBe('pending_payment');
    expect(await db.listingOrder.count({where: {status: 'paid'}})).toBe(0);
    expect(await logs('order-receipt')).toBe(0);
  });

  it('(6) a full refund takes the listing down and marks the order refunded', async () => {
    const review = await postPaid();
    await deliver('checkout.paid', pay(review.checkoutId));
    await moderation('auto');
    const live = await postPaid(emp, {job: jobValues({title: 'Frontend Engineer'})});
    await deliver('checkout.paid', pay(live.checkoutId));
    expect((await jobOf(review.jobId)).status).toBe('pending_review');
    expect((await jobOf(live.jobId)).status).toBe('published');

    const refund = (checkoutId: string) => ({checkoutId, amountCents: 9900, currency: 'USD', full: true, refundedAt: new Date().toISOString()});
    expect((await deliver('payment.refunded', refund(review.checkoutId))).status).toBe(200);
    expect((await deliver('payment.refunded', refund(live.checkoutId))).status).toBe(200);
    expect((await jobOf(review.jobId)).status).toBe('rejected');
    expect((await jobOf(live.jobId)).status).toBe('closed');
    expect(await db.listingOrder.count({where: {status: 'refunded', refundedAt: {not: null}}})).toBe(2);
    expect(await db.order.count({where: {status: 'refunded'}})).toBe(2);
  });

  it('(6b) a refund that arrives before the paid event: the job is never published', async () => {
    await moderation('auto');
    const {jobId, orderId, checkoutId} = await postPaid();
    const refund = {checkoutId, amountCents: 9900, currency: 'USD', full: true, refundedAt: new Date().toISOString()};
    expect((await deliver('payment.refunded', refund)).status).toBe(200);
    expect(await db.listingOrder.findUniqueOrThrow({where: {id: orderId}, select: {status: true}})).toEqual({status: 'refunded'});
    expect((await deliver('checkout.paid', pay(checkoutId))).status).toBe(200);
    expect(await db.listingOrder.findUniqueOrThrow({where: {id: orderId}, select: {status: true}})).toEqual({status: 'refunded'});
    expect((await jobOf(jobId)).status).toBe('pending_payment');
  });

  it('(6c) a duplicate paid order is flagged once, and refunding it keeps the listing the other order paid for', async () => {
    await moderation('auto');
    const first = await postPaid();
    const paid = pay(first.checkoutId);
    await deliver('checkout.paid', paid);
    expect((await jobOf(first.jobId)).status).toBe('published');
    // A second order for the same job (two tabs, a double submit), paid too.
    const original = await db.listingOrder.findUniqueOrThrow({where: {id: first.orderId}});
    const {id: _id, createdAt: _c, updatedAt: _u, paidAt: _p, ...copy} = original;
    const dup = await db.listingOrder.create({data: {...copy, checkoutId: 'pcs_duplicate000001', status: 'pending'}, select: {id: true}});
    const dupPaid = {...paid, id: 'pcs_duplicate000001'};
    await deliver('checkout.paid', dupPaid);
    await deliver('checkout.paid', dupPaid);
    await Promise.all([1, 2, 3].map(() => flagForRefund(db, dup.id, 'raced')));
    const flags = () => db.auditEvent.count({where: {action: 'listing_order.refund_needed', targetId: String(dup.id)}});
    expect(await flags()).toBe(1);

    const refund = {checkoutId: 'pcs_duplicate000001', amountCents: 9900, currency: 'USD', full: true, refundedAt: new Date().toISOString()};
    expect((await deliver('payment.refunded', refund)).status).toBe(200);
    expect(await db.listingOrder.findUniqueOrThrow({where: {id: dup.id}, select: {status: true}})).toEqual({status: 'refunded'});
    expect((await jobOf(first.jobId)).status).toBe('published');
  });

  it("(7) renewing a live job: a new paid checkout adds the new tier's days to the days left, reminder reset", async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const leftUntil = new Date(Date.now() + 5 * DAY);
    await db.job.update({where: {id: jobId}, data: {expiresAt: leftUntil, expiryReminderSentAt: new Date()}});
    const renew = await emp.post(`/site-api/employer/jobs/${jobId}/renew`, {tierId: long, durationDays: 365, price: 1});
    expect(renew.status, JSON.stringify(renew.json)).toBe(200);
    expect(renew.json.status).toBe('checkout');
    const renewId = (renew.json.checkout as {id: string}).id;
    expect(started.at(-1)).toMatchObject({price: 'listing-60'});
    // Unpaid, nothing moves.
    expect((await jobOf(jobId)).expiryReminderSentAt).not.toBeNull();

    const before = Date.now();
    expect((await deliver('checkout.paid', pay(renewId))).status).toBe(200);
    const job = await jobOf(jobId);
    expect(job).toMatchObject({status: 'published', durationDays: 60, tierId: long, expiryReminderSentAt: null});
    // The 5 days left are kept: the new 60 days start where they end.
    expect(job.expiresAt!.getTime()).toBe(leftUntil.getTime() + 60 * DAY);
    expect((await emp.get(`/site-api/checkout/${renewId}`)).status).toBe(200);
    expect((await jobOf(jobId)).expiresAt).toEqual(job.expiresAt);
    expect(await db.listingOrder.count({where: {kind: 'renew', status: 'paid'}})).toBe(1);
    expect(await logs('order-receipt')).toBe(2);
  });

  it('(8) a job edited since its approval (needsReview) is renewed into review, not live', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    await db.job.update({where: {id: jobId}, data: {status: 'expired', expiresAt: new Date(Date.now() - DAY)}});
    await moderation('all');
    const put = await emp.request('PUT', `/site-api/employer/jobs/${jobId}`, {job: jobValues({title: 'Totally different role'})});
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(await jobOf(jobId)).toMatchObject({status: 'expired', needsReview: true});

    const renew = await emp.post(`/site-api/employer/jobs/${jobId}/renew`, {tierId: standard});
    expect(renew.json.status).toBe('checkout');
    const renewId = (renew.json.checkout as {id: string}).id;
    await deliver('checkout.paid', pay(renewId));
    await emp.get(`/site-api/checkout/${renewId}`);
    const job = await jobOf(jobId);
    expect(job).toMatchObject({status: 'pending_review', needsReview: true});
    expect(job.expiresAt!.getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
    expect(await logs('job-submitted')).toBe(1);
    expect(await db.listingOrder.count({where: {kind: 'renew', status: 'paid'}})).toBe(1);
  });

  it('(9) free posting and the review mode come from the database, never a stale cached copy', async () => {
    // The Site Cache still holds "free posting on, publish without review" (a save whose clear
    // lost a race, or failed): the admin has since turned both off in the database.
    await db.boardSettings.update({where: {id: 1}, data: {freePostingEnabled: true, moderationMode: 'auto'}});
    forgetBoardSettings();
    await inRequestScope(async () => {
      expect(await cachedBoardSettings(getDb()!)).toMatchObject({freePostingEnabled: true, moderationMode: 'auto'});
      await getDb()?.$disconnect();
    });
    await db.boardSettings.update({where: {id: 1}, data: {freePostingEnabled: false, moderationMode: 'all'}});

    // The post is charged (a checkout, not a free listing that goes live)…
    const {jobId, checkoutId} = await postPaid();
    expect((await jobOf(jobId)).status).toBe('pending_payment');
    // …and once paid it goes into review, not live.
    expect((await deliver('checkout.paid', pay(checkoutId))).status).toBe(200);
    expect((await jobOf(jobId)).status).toBe('pending_review');
  });

  it('(10) a renewal may not push the end date more than 240 days ahead', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    // 200 days left + the Long tier's 60 > 240: refused, no checkout started.
    await db.job.update({where: {id: jobId}, data: {expiresAt: new Date(Date.now() + 200 * DAY)}});
    const startedBefore = started.length;
    const refused = await emp.post(`/site-api/employer/jobs/${jobId}/renew`, {tierId: long});
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe('renewed_enough');
    expect(started.length).toBe(startedBefore);
    // 150 days left + 60 = 210: allowed.
    await db.job.update({where: {id: jobId}, data: {expiresAt: new Date(Date.now() + 150 * DAY)}});
    expect((await emp.post(`/site-api/employer/jobs/${jobId}/renew`, {tierId: long})).status).toBe(200);
  });

  // ---- Audit wave 1: DATA-04, BIZ-01, OPS-03 ----
  const refundOf = (checkoutId: string, amountCents = 14900) => ({checkoutId, amountCents, currency: 'USD', full: true, refundedAt: new Date().toISOString()});
  async function renewPaid(jobId: number, tierId = long) {
    const renew = await emp.post(`/site-api/employer/jobs/${jobId}/renew`, {tierId});
    expect(renew.status, JSON.stringify(renew.json)).toBe(200);
    const renewId = (renew.json.checkout as {id: string}).id;
    expect((await deliver('checkout.paid', pay(renewId))).status).toBe(200);
    return renewId;
  }
  async function approve(jobId: number) {
    const {updatedAt} = await db.job.findUniqueOrThrow({where: {id: jobId}, select: {updatedAt: true}});
    const res = await owner.post(`/site-api/manage/moderation/${jobId}/approve`, {seen: updatedAt.toISOString()});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json;
  }
  /** Moves a job's review start (and its dates) back in time, as if it had waited that long. */
  async function waited(jobId: number, days: number) {
    const job = await db.job.findUniqueOrThrow({where: {id: jobId}, select: {reviewSince: true, expiresAt: true, publishedAt: true}});
    expect(job.reviewSince).not.toBeNull();
    const back = (d: Date | null) => (d ? new Date(d.getTime() - days * DAY) : d);
    await db.job.update({where: {id: jobId}, data: {reviewSince: back(job.reviewSince), expiresAt: back(job.expiresAt), publishedAt: back(job.publishedAt)}});
  }

  it('(11) DATA-04: refunding a renewal takes back only its days; the period paid before stays live', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const firstEnd = (await jobOf(jobId)).expiresAt!;
    const renewId = await renewPaid(jobId);
    expect((await jobOf(jobId)).expiresAt!.getTime()).toBe(firstEnd.getTime() + 60 * DAY);

    expect((await deliver('payment.refunded', refundOf(renewId))).status).toBe(200);
    const job = await jobOf(jobId);
    expect(job.status).toBe('published');
    expect(job.expiresAt!.getTime()).toBe(firstEnd.getTime());
    expect(await db.auditEvent.count({where: {action: 'listing_order.renewal_refunded', targetId: String(jobId)}})).toBe(1);
    // A replayed refund event changes nothing more.
    await deliver('payment.refunded', refundOf(renewId));
    expect((await jobOf(jobId)).expiresAt!.getTime()).toBe(firstEnd.getTime());
    // The first post's own refund still takes the listing down.
    await deliver('payment.refunded', refundOf(checkoutId, 9900));
    expect((await jobOf(jobId)).status).toBe('closed');
  });

  it('(11b) DATA-04: a refunded renewal that was the whole listing (an expired job listed again) takes it down', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    await db.job.update({where: {id: jobId}, data: {status: 'expired', expiresAt: new Date(Date.now() - DAY)}});
    const renewId = await renewPaid(jobId);
    expect((await jobOf(jobId)).status).toBe('published');
    await deliver('payment.refunded', refundOf(renewId));
    expect((await jobOf(jobId)).status).toBe('closed');
  });

  it('(12) BIZ-01: a renewal into review keeps its paid days; approval 10 days later still gives all of them', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    // Closed by the employer, then renewed while the board reviews everything.
    await db.job.update({where: {id: jobId}, data: {status: 'closed'}});
    await moderation('all');
    await renewPaid(jobId);
    expect(await jobOf(jobId)).toMatchObject({status: 'pending_review'});
    await waited(jobId, 10);

    const before = Date.now();
    await approve(jobId);
    const job = await jobOf(jobId);
    expect(job.status).toBe('published');
    expect(job.expiresAt!.getTime()).toBeGreaterThanOrEqual(before + 60 * DAY - 5000);
    expect(job.expiresAt!.getTime()).toBeLessThanOrEqual(Date.now() + 60 * DAY);
    expect((await db.job.findUniqueOrThrow({where: {id: jobId}, select: {reviewSince: true}})).reviewSince).toBeNull();
  });

  it('(12b) BIZ-01: an edit of a live job waits in review without losing days; a period that ran out before stays expired', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const left = (await jobOf(jobId)).expiresAt!.getTime() - Date.now();
    await moderation('all');
    const put = await emp.request('PUT', `/site-api/employer/jobs/${jobId}`, {job: jobValues({title: 'Backend Engineer (remote)'})});
    expect(put.status, JSON.stringify(put.json)).toBe(200);
    expect(await jobOf(jobId)).toMatchObject({status: 'pending_review'});
    // 40 days in the queue: longer than the 30 paid days, which used to be lost.
    await waited(jobId, 40);
    const before = Date.now();
    const answer = await approve(jobId);
    expect(answer.status).toBe('published');
    const end = (await jobOf(jobId)).expiresAt!.getTime();
    expect(end).toBeGreaterThanOrEqual(before + left - 5000);
    expect(end).toBeLessThanOrEqual(Date.now() + left + 5000);
  });

  it('(13) OPS-03: a flagged order is listed as a refund to make and shown to the employer until it is refunded', async () => {
    await moderation('auto');
    const first = await postPaid();
    const paid = pay(first.checkoutId);
    await deliver('checkout.paid', paid);
    const original = await db.listingOrder.findUniqueOrThrow({where: {id: first.orderId}});
    const {id: _id, createdAt: _c, updatedAt: _u, paidAt: _p, refundNeededAt: _r, ...copy} = original;
    const dup = await db.listingOrder.create({data: {...copy, checkoutId: 'pcs_duplicate000002', status: 'pending'}, select: {id: true}});
    await deliver('checkout.paid', {...paid, id: 'pcs_duplicate000002'});

    const refunds = await owner.get('/site-api/manage/overview/refunds');
    expect(refunds.status).toBe(200);
    expect(refunds.json).toMatchObject({more: false, items: [{orderId: dup.id, kind: 'new', company: 'Acme Robots', amountCents: 9900}]});
    // Never to an employer: the board's own list.
    expect((await emp.get('/site-api/manage/overview/refunds')).status).toBe(403);
    const mine = await emp.get('/site-api/employer/orders');
    const rows = mine.json.items as {id: number; refundPending: boolean}[];
    expect(rows.find(r => r.id === dup.id)?.refundPending).toBe(true);
    expect(rows.find(r => r.id === first.orderId)?.refundPending).toBe(false);

    await deliver('payment.refunded', refundOf('pcs_duplicate000002', 9900));
    expect((await owner.get('/site-api/manage/overview/refunds')).json).toEqual({items: [], more: false});
    expect(((await emp.get('/site-api/employer/orders')).json.items as {id: number; refundPending: boolean}[]).find(r => r.id === dup.id)?.refundPending).toBe(false);
  });
  // ---- Second audit: BIZ-01, BIZ-02, BIZ-08, CODE-01, CODE-02, DATA-13 ----
  async function reject(jobId: number, reason = 'Please add the salary range.') {
    const {updatedAt} = await db.job.findUniqueOrThrow({where: {id: jobId}, select: {updatedAt: true}});
    const res = await owner.post(`/site-api/manage/moderation/${jobId}/reject`, {reason, seen: updatedAt.toISOString()});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    return res.json;
  }
  const refundsList = async () => ((await owner.get('/site-api/manage/overview/refunds')).json.items as {orderId: number}[]).map(i => i.orderId);
  const pending = async (orderId: number) =>
    ((await emp.get('/site-api/employer/orders')).json.items as {id: number; refundPending: boolean}[]).find(r => r.id === orderId)?.refundPending;
  const edit = (jobId: number, title = 'Backend Engineer (salary added)') => emp.request('PUT', `/site-api/employer/jobs/${jobId}`, {job: jobValues({title})});

  it('(14) BIZ-01: a rejected edit of a live paid job keeps its paid days: the employer fixes it, approval gives them back', async () => {
    await moderation('auto');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const left = (await jobOf(jobId)).expiresAt!.getTime() - Date.now();
    await moderation('all');
    expect((await edit(jobId, 'Backend Engineer (edited)')).status).toBe(200);
    await reject(jobId);
    expect(await jobOf(jobId)).toMatchObject({status: 'rejected'});
    // Rejected for 20 days before the fix: the clock stays stopped.
    await waited(jobId, 20);
    const detail = await emp.get(`/site-api/employer/jobs/${jobId}`);
    expect((detail.json.job as {actions: {edit: boolean}}).actions.edit).toBe(true);
    const fixed = await edit(jobId);
    expect(fixed.status, JSON.stringify(fixed.json)).toBe(200);
    expect(fixed.json.reReview).toBe(true);
    expect(await jobOf(jobId)).toMatchObject({status: 'pending_review', needsReview: true});
    // It was live once: not a refund to make.
    expect(await refundsList()).not.toContain(orderId);
    const before = Date.now();
    expect((await approve(jobId)).status).toBe('published');
    const end = (await jobOf(jobId)).expiresAt!.getTime();
    expect(end).toBeGreaterThanOrEqual(before + left - 5000);
    expect(end).toBeLessThanOrEqual(Date.now() + left + 5000);
    // BIZ-08: the new end date gets its own "expires soon" reminder.
    expect((await jobOf(jobId)).expiryReminderSentAt).toBeNull();
  });

  it('(14b) BIZ-01/BIZ-02: a rejected new paid post is a refund to make until it is fixed and approved', async () => {
    await moderation('all');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const answer = await reject(jobId);
    expect(answer.refundNote).toContain('Refunds to make');
    expect(await refundsList()).toContain(orderId);
    expect(await pending(orderId)).toBe(true);
    expect((await edit(jobId)).status).toBe(200);
    expect((await approve(jobId)).status).toBe('published');
    expect(await refundsList()).not.toContain(orderId);
    expect(await pending(orderId)).toBe(false);
  });

  it('(14c) BIZ-01: a rejected job whose payment was refunded can no longer be sent again', async () => {
    await moderation('all');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    await reject(jobId);
    expect((await deliver('payment.refunded', refundOf(checkoutId, 9900))).status).toBe(200);
    expect((await edit(jobId)).status).toBe(409);
    expect(await jobOf(jobId)).toMatchObject({status: 'rejected'});
    expect(await refundsList()).not.toContain(orderId);
  });

  it('(15) refund rules: a paid job closed by its employer, even in review and never live, is not refunded', async () => {
    await moderation('all');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    expect((await emp.post(`/site-api/employer/jobs/${jobId}/close`, {})).status).toBe(200);
    expect(await refundsList()).not.toContain(orderId);
    expect(await pending(orderId)).toBe(false);
  });

  it('(16) CODE-01: refunding a featured renewal takes back its featuring, tier and duration', async () => {
    const feat = await owner.post('/site-api/manage/tiers', {name: 'Featured', priceKey: 'listing-60', durationDays: 60, includesFeatured: true, isActive: true});
    expect(feat.status, JSON.stringify(feat.json)).toBe(201);
    const featured = (feat.json.tier as {id: number}).id;
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const before = await db.job.findUniqueOrThrow({where: {id: jobId}, select: {isFeatured: true, tierId: true, durationDays: true, listingFeatured: true, expiresAt: true}});
    expect(before).toMatchObject({isFeatured: false, tierId: standard, durationDays: 30});
    const renewId = await renewPaid(jobId, featured);
    expect(await db.job.findUniqueOrThrow({where: {id: jobId}, select: {isFeatured: true, tierId: true}})).toMatchObject({isFeatured: true, tierId: featured});
    await deliver('payment.refunded', refundOf(renewId));
    expect(await db.job.findUniqueOrThrow({where: {id: jobId}, select: {status: true, isFeatured: true, tierId: true, durationDays: true, listingFeatured: true, expiresAt: true}})).toEqual({
      status: 'published', isFeatured: false, tierId: standard, durationDays: 30, listingFeatured: false, expiresAt: before.expiresAt,
    });
  });

  it('(17) DATA-13: refunding the first post after a paid renewal keeps the renewal\'s days live', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const renewId = await renewPaid(jobId);
    const end = (await jobOf(jobId)).expiresAt!.getTime();
    await deliver('payment.refunded', refundOf(checkoutId, 9900));
    const job = await jobOf(jobId);
    expect(job.status).toBe('published');
    expect(job.expiresAt!.getTime()).toBe(end - 30 * DAY);
    expect(job.tierId).toBe(long);
    // And the renewal's own refund then takes it down.
    await deliver('payment.refunded', refundOf(renewId));
    expect((await jobOf(jobId)).status).toBe('closed');
  });

  it('(18) CODE-02: a review longer than the featured days does not lose the paid featuring', async () => {
    const feat = await owner.post('/site-api/manage/tiers', {name: 'Featured', priceKey: 'listing-30', durationDays: 30, includesFeatured: true, isActive: true});
    const featured = (feat.json.tier as {id: number}).id;
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid(emp, {tierId: featured});
    await deliver('checkout.paid', pay(checkoutId));
    expect(await db.job.findUniqueOrThrow({where: {id: jobId}, select: {isFeatured: true}})).toEqual({isFeatured: true});
    await moderation('all');
    expect((await edit(jobId)).status).toBe(200);
    // 35 days in review: past the 30 featured days as the old clock counted them.
    const job = await db.job.findUniqueOrThrow({where: {id: jobId}, select: {reviewSince: true, expiresAt: true, featuredUntil: true, publishedAt: true}});
    const back = (d: Date | null) => (d ? new Date(d.getTime() - 35 * DAY) : d);
    await db.job.update({where: {id: jobId}, data: {reviewSince: back(job.reviewSince), expiresAt: back(job.expiresAt), featuredUntil: back(job.featuredUntil), publishedAt: back(job.publishedAt)}});
    await runExpiry(db, 'https://shop.example.test/site-api/_platform/jobs', new Date());
    expect(await db.job.findUniqueOrThrow({where: {id: jobId}, select: {isFeatured: true}})).toEqual({isFeatured: true});
    await approve(jobId);
    const after = await db.job.findUniqueOrThrow({where: {id: jobId}, select: {isFeatured: true, featuredUntil: true}});
    expect(after.isFeatured).toBe(true);
    expect(after.featuredUntil!.getTime()).toBeGreaterThan(Date.now() + 25 * DAY);
  });
  // ---- Third audit: BIZ-01, BIZ-02, DATA-01 ----
  it('(19) BIZ-01: refunding a renewal after the whole listing ran out flags nothing; the first post was delivered', async () => {
    await moderation('auto');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const renewId = await renewPaid(jobId);
    // Both periods used up: the job expired.
    await db.job.update({where: {id: jobId}, data: {status: 'expired', expiresAt: new Date(Date.now() - DAY)}});
    await deliver('payment.refunded', refundOf(renewId));
    expect((await jobOf(jobId)).status).toBe('expired');
    expect((await db.listingOrder.findUniqueOrThrow({where: {id: orderId}, select: {refundNeededAt: true}})).refundNeededAt).toBeNull();
    expect(await refundsList()).toEqual([]);
    expect(await pending(orderId)).toBe(false);
  });

  it('(19b) BIZ-01: a renewal refunded 10 days into its period takes the job down; the used first post is not flagged', async () => {
    await moderation('auto');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const renewId = await renewPaid(jobId);
    // 30 + 60 days bought; 40 have passed: 50 left, all of them the renewal's.
    await db.job.update({where: {id: jobId}, data: {expiresAt: new Date(Date.now() + 50 * DAY)}});
    await deliver('payment.refunded', refundOf(renewId));
    expect((await jobOf(jobId)).status).toBe('closed');
    expect(await refundsList()).toEqual([]);
    expect(await pending(orderId)).toBe(false);
    expect(await db.auditEvent.count({where: {action: 'listing_order.refund_needed'}})).toBe(0);
  });

  it('(19c) BIZ-01: a first post refunded under a renewal with days still ahead flags the renewal', async () => {
    await moderation('auto');
    const {jobId, checkoutId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const renewId = await renewPaid(jobId);
    const renewal = await db.listingOrder.findUniqueOrThrow({where: {checkoutId: renewId}, select: {id: true}});
    // 20 days left: fewer than the first post's 30, so taking those back leaves nothing.
    await db.job.update({where: {id: jobId}, data: {expiresAt: new Date(Date.now() + 20 * DAY)}});
    await deliver('payment.refunded', refundOf(checkoutId, 9900));
    expect((await jobOf(jobId)).status).toBe('closed');
    expect(await refundsList()).toEqual([renewal.id]);
  });

  it('(20) BIZ-02: the admin deleting a paid job that never went live lists its order as a refund to make', async () => {
    await moderation('all');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    expect((await jobOf(jobId)).status).toBe('pending_review');
    const res = await owner.request('DELETE', `/site-api/manage/jobs/${jobId}`);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(await db.listingOrder.findUniqueOrThrow({where: {id: orderId}, select: {jobId: true, status: true, refundNeededAt: true}})).toMatchObject({jobId: null, status: 'paid', refundNeededAt: expect.any(Date)});
    expect(await refundsList()).toEqual([orderId]);
    expect(await pending(orderId)).toBe(true);
  });

  it('(20b) refund rules: deleting a live job with days left flags it; an expired one flags nothing', async () => {
    await moderation('auto');
    const live = await postPaid();
    await deliver('checkout.paid', pay(live.checkoutId));
    expect((await owner.request('DELETE', `/site-api/manage/jobs/${live.jobId}`)).status).toBe(200);
    expect(await refundsList()).toEqual([live.orderId]);
    const old = await postPaid();
    await deliver('checkout.paid', pay(old.checkoutId));
    await db.job.update({where: {id: old.jobId}, data: {status: 'expired', expiresAt: new Date(Date.now() - DAY)}});
    expect((await owner.request('DELETE', `/site-api/manage/jobs/${old.jobId}`)).status).toBe(200);
    expect(await refundsList()).toEqual([live.orderId]);
  });

  it('(22) refund rules: the admin closing a live job flags the orders whose days were still to run', async () => {
    await moderation('auto');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    const renewId = await renewPaid(jobId);
    const renewal = await db.listingOrder.findUniqueOrThrow({where: {checkoutId: renewId}, select: {id: true}});
    // 30 + 60 days bought, 40 used: the 50 left are all the renewal's.
    await db.job.update({where: {id: jobId}, data: {expiresAt: new Date(Date.now() + 50 * DAY)}});
    const res = await owner.post(`/site-api/manage/jobs/${jobId}/close`, {});
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.refundsFlagged).toBe(1);
    expect((await jobOf(jobId)).status).toBe('closed');
    expect(await refundsList()).toEqual([renewal.id]);
    expect(await pending(orderId)).toBe(false);
  });

  it('(22b) refund rules: the admin closing a paid job in review that never went live flags its order', async () => {
    await moderation('all');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    expect((await owner.post(`/site-api/manage/jobs/${jobId}/close`, {})).status).toBe(200);
    expect(await refundsList()).toEqual([orderId]);
    expect(await pending(orderId)).toBe(true);
  });

  it('(22c) refund rules: the employer closing a live job flags nothing', async () => {
    await moderation('auto');
    const {jobId, checkoutId, orderId} = await postPaid();
    await deliver('checkout.paid', pay(checkoutId));
    expect((await emp.post(`/site-api/employer/jobs/${jobId}/close`, {})).status).toBe(200);
    expect(await refundsList()).toEqual([]);
    expect(await pending(orderId)).toBe(false);
  });

  it('(21) DATA-01: a failed checkout paid late is paid, flagged, listed and shown as refund pending; the job stays unpaid', async () => {
    await moderation('auto');
    const {jobId, checkoutId, orderId} = await postPaid();
    // Superseded or swept: the order failed before the payment came.
    await db.listingOrder.update({where: {id: orderId}, data: {status: 'failed'}});
    expect((await deliver('checkout.paid', pay(checkoutId))).status).toBe(200);
    expect(await db.listingOrder.findUniqueOrThrow({where: {id: orderId}, select: {status: true, amountCents: true, refundNeededAt: true}})).toMatchObject({status: 'paid', amountCents: 9900, refundNeededAt: expect.any(Date)});
    expect((await jobOf(jobId)).status).toBe('pending_payment');
    expect(await refundsList()).toEqual([orderId]);
    expect(await pending(orderId)).toBe(true);
    // The same event again changes nothing; the refund clears it.
    await deliver('checkout.paid', checkouts.get(checkoutId));
    expect(await db.auditEvent.count({where: {action: 'listing_order.refund_needed'}})).toBe(1);
    await deliver('payment.refunded', refundOf(checkoutId, 9900));
    expect(await refundsList()).toEqual([]);
    expect((await db.listingOrder.findUniqueOrThrow({where: {id: orderId}, select: {status: true}})).status).toBe('refunded');
  });
});
