import {afterAll, beforeAll, beforeEach, describe, expect, it} from 'vitest';

import {EMPTY_JOB_VALUES} from '../../src/lib/job-input';
import type {Checkout, PaymentEventInfo} from '../../src/platform/payments';
import {getDb} from '../../src/platform/db';
import {inRequestScope} from '../../src/platform/request-scope';
import {app} from '../../src/server/app';
import {forgetBoardSettings} from '../../src/server/board/brand';
import {paymentHooks} from '../../src/server/payments-hooks';
import {Browser, configureEnv, DATABASE_URL, db, resetDatabase, signedIn} from './support/harness';

/**
 * Audit Wave 0 (docs/audit, DATA-02, DATA-03, UI-01): a listing purchase started twice, at once
 * or while the buyer is still paying, is ONE open order and ONE checkout, never two orders that
 * cancel each other or a second charge. The platform is faked like the real one: the same
 * `idempotencyKey` answers the same checkout, and the same key for another way to pay is refused.
 */

const PRICE = 'listing-standard-30';
const byKey = new Map<string, {id: string; gateway: string | undefined}>();
/** A checkout's status as the platform reports it (default `open`). */
const statusOf = new Map<string, string>();
let created = 0;
let seq = 0;
const previousFetch = globalThis.fetch;

function fakePayments() {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/site/v1/payments/checkout/gateways')) {
      return Response.json({data: {gateways: [{slug: 'stripe', name: 'Card'}, {slug: 'paypal', name: 'PayPal'}]}});
    }
    const one = /\/api\/site\/v1\/payments\/checkout\/(pcs_\w+)$/.exec(url);
    if (one && (init?.method ?? 'GET') === 'GET') {
      const id = one[1]!;
      return Response.json({data: {id, mode: 'test', status: statusOf.get(id) ?? 'open', price: PRICE, quantity: 1, amountCents: 9900, currency: 'USD', subscription: null}});
    }
    if (url.endsWith('/api/site/v1/payments/checkout') && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as {idempotencyKey?: string; gateway?: string};
      // A real payment API takes a moment: two requests are inside it together.
      await new Promise(resolve => setTimeout(resolve, 30));
      const kept = body.idempotencyKey ? byKey.get(body.idempotencyKey) : undefined;
      if (kept && kept.gateway !== body.gateway) {
        return Response.json({errors: [{code: 'E_SITE_PAYMENTS_IDEMPOTENCY_CONFLICT', message: 'Another purchase.'}]}, {status: 409});
      }
      const id = kept?.id ?? `pcs_race${String(++seq).padStart(8, '0')}`;
      if (!kept) {
        created += 1;
        if (body.idempotencyKey) byKey.set(body.idempotencyKey, {id, gateway: body.gateway});
      }
      const embedded = {kind: 'window', gateway: body.gateway ?? 'stripe', checkoutUrl: `https://pay.example/${id}`, returnUrl: '/dashboard/employer/jobs'};
      return Response.json({data: {id, mode: 'test', embedded}});
    }
    return previousFetch(input, init);
  };
}

const description = 'We are hiring a careful engineer to build and run our services. '.repeat(5);
let categoryId = 0;
let tierId = 0;
const jobValues = () => ({...EMPTY_JOB_VALUES, title: 'Backend Engineer', categoryId: String(categoryId), descriptionMd: description, tags: 'go'});
const company = {companyName: 'Race Co', website: 'https://race.example', location: 'Berlin', about: 'We build.'};
const paid = (id: string): Checkout =>
  ({id, mode: 'test', status: 'paid', price: PRICE, quantity: 1, email: 'a@example.test', amountCents: 9900, currency: 'USD', paidAt: new Date().toISOString(), subscription: null}) as Checkout;
const info = {id: 'pev_1', type: 'checkout.paid', mode: 'test', createdAt: new Date().toISOString(), source: 'event'} as PaymentEventInfo;
const settle = (checkoutId: string) =>
  inRequestScope(async () => {
    await paymentHooks.onCheckoutPaid!(paid(checkoutId), info);
    await getDb()?.$disconnect();
  });
let KEY = '';

describe.skipIf(!DATABASE_URL)('listing checkout races (integration, real Postgres)', () => {
  let a: Browser;
  beforeAll(() => {
    configureEnv();
    fakePayments();
  });
  afterAll(async () => {
    globalThis.fetch = previousFetch;
    await db.$disconnect();
  });
  beforeEach(async () => {
    await resetDatabase();
    byKey.clear();
    statusOf.clear();
    KEY = `wizard-${crypto.randomUUID()}`;
    created = 0;
    await db.boardSettings.upsert({where: {id: 1}, create: {id: 1, moderationMode: 'auto'}, update: {moderationMode: 'auto'}});
    forgetBoardSettings();
    categoryId = (await db.category.upsert({where: {slug: 'engineering'}, create: {name: 'Engineering', slug: 'engineering'}, update: {isActive: true}, select: {id: true}})).id;
    tierId = (await db.listingTier.create({data: {name: 'Standard', priceKey: PRICE, priceCents: 9900, durationDays: 30}, select: {id: true}})).id;
    a = await signedIn(app, 'a@example.test', undefined, '203.0.113.61');
  });

  const firstPost = (gateway = 'stripe') => a.request('POST', '/site-api/employer/post', {job: jobValues(), company, tierId, gateway}, {'idempotency-key': KEY});

  it('the same first post sent 5 times at once is one job, one order, one checkout', async () => {
    const answers = await Promise.all(Array.from({length: 5}, () => firstPost()));
    for (const res of answers) expect([200, 409]).toContain(res.status);
    const ok = answers.filter(r => r.status === 200);
    expect(ok.length).toBeGreaterThan(0);
    expect(new Set(ok.map(r => (r.json.checkout as {id: string}).id)).size).toBe(1);
    expect(await db.job.count()).toBe(1);
    expect(await db.listingOrder.count()).toBe(1);
    expect(created).toBe(1);
  });

  it('posting again while the buyer is still paying opens the SAME checkout, and paying it puts the job live', async () => {
    const first = await firstPost();
    expect(first.status).toBe(200);
    const jobId = first.json.jobId as number;
    // "Post it again" from the wizard: the saved job, no attempt key.
    const again = await a.post('/site-api/employer/post', {job: jobValues(), company, tierId, gateway: 'stripe', jobId});
    expect(again.status).toBe(200);
    expect((again.json.checkout as {id: string}).id).toBe((first.json.checkout as {id: string}).id);
    await settle((first.json.checkout as {id: string}).id);
    const orders = await db.listingOrder.findMany({select: {status: true}});
    expect(orders.map(o => o.status)).toEqual(['paid']);
    expect((await db.job.findUniqueOrThrow({where: {id: jobId}, select: {status: true}})).status).toBe('published');
  });

  it('a checkout that ran out (expired) is never handed out again: posting again starts a new one', async () => {
    const first = await firstPost();
    const jobId = first.json.jobId as number;
    const old = (first.json.checkout as {id: string}).id;
    statusOf.set(old, 'expired');
    const again = await a.post('/site-api/employer/post', {job: jobValues(), company, tierId, gateway: 'stripe', jobId});
    expect(again.status).toBe(200);
    expect((again.json.checkout as {id: string}).id).not.toBe(old);
    const orders = await db.listingOrder.findMany({orderBy: {id: 'asc'}, select: {status: true}});
    expect(orders.map(o => o.status)).toEqual(['failed', 'pending']);
  });

  it('another way to pay is a new checkout that supersedes the open one', async () => {
    const first = await firstPost('stripe');
    const jobId = first.json.jobId as number;
    const other = await a.post('/site-api/employer/post', {job: jobValues(), company, tierId, gateway: 'paypal', jobId});
    expect(other.status).toBe(200);
    expect((other.json.checkout as {id: string}).id).not.toBe((first.json.checkout as {id: string}).id);
    const orders = await db.listingOrder.findMany({orderBy: {id: 'asc'}, select: {status: true}});
    expect(orders.map(o => o.status)).toEqual(['failed', 'pending']);
  });

  it('two renewals at once are one open order; paying it extends the job', async () => {
    const first = await firstPost();
    const jobId = first.json.jobId as number;
    await settle((first.json.checkout as {id: string}).id);
    const before = (await db.job.findUniqueOrThrow({where: {id: jobId}, select: {expiresAt: true}})).expiresAt!;
    const renews = await Promise.all(
      Array.from({length: 4}, () => a.post(`/site-api/employer/jobs/${jobId}/renew`, {tierId, gateway: 'stripe'}))
    );
    for (const res of renews) expect([200, 409]).toContain(res.status);
    const ids = new Set(renews.filter(r => r.status === 200).map(r => (r.json.checkout as {id: string}).id));
    expect(ids.size).toBe(1);
    const open = await db.listingOrder.findMany({where: {kind: 'renew'}, select: {status: true}});
    expect(open.map(o => o.status)).toEqual(['pending']);
    await settle([...ids][0]!);
    const after = (await db.job.findUniqueOrThrow({where: {id: jobId}, select: {expiresAt: true}})).expiresAt!;
    expect(after.getTime() - before.getTime()).toBeGreaterThanOrEqual(29 * 86_400_000);
    expect(await db.listingOrder.count({where: {kind: 'renew', status: 'paid'}})).toBe(1);
  });
});
