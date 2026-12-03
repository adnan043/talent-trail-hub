import type {PrismaClient} from '../../generated/prisma/client';
import {LIMITS, isDbId} from '../../lib/board';
import type {EmployerOrderRow, ListingAnswer, TierOption} from '../../lib/types-employer';
import type {Viewer} from '../../lib/types';
import {SiteKeyMissing} from '../../platform/api';
import {config} from '../../platform/config';
import {createCheckout, getCheckout, listGateways} from '../../platform/payments';
import {orderNumber} from './employer-notify';
import {settleListingOrder} from './employer-settle';
import type {BoardSettings} from './settings';

/**
 * What an employer buys (F12, F15 renew, F25): a listing order for one job, priced by the SERVER
 * from the chosen tier (the client sends a tier id, never a price, days or featured). Paid tiers
 * go through the platform's checkout (the catalogue price `tier.priceKey` decides the amount);
 * free posting makes a $0 order that is settled at once. Settling (here, for both) is the one
 * place a paid order moves its job: live or into review (new), or one more period (renew).
 */

/** The platform's answers for a checkout key already in use (docs/agent/orders-and-stock.md). */
const IN_PROGRESS = 'E_SITE_PAYMENTS_IN_PROGRESS';
const IDEMPOTENCY_CONFLICT = 'E_SITE_PAYMENTS_IDEMPOTENCY_CONFLICT';

/** When free posting is on and the admin has no active tier: a plain 30-day listing. */
const DEFAULT_FREE = {tierId: null, name: 'Free listing', priceKey: null, priceCents: 0, durationDays: 30, includesFeatured: false};

export {orderNumber};
export {flagForRefund, refundListingOrder, settleListingOrder} from './employer-settle';
import {isNeverDelivered} from './employer-settle';

export async function activeTiers(db: PrismaClient, settings: BoardSettings): Promise<TierOption[]> {
  const rows = await db.listingTier.findMany({
    where: {isActive: true},
    orderBy: [{sortOrder: 'asc'}, {id: 'asc'}],
    take: LIMITS.tiersActiveMax,
    select: {id: true, name: true, priceCents: true, currency: true, durationDays: true, includesFeatured: true},
  });
  return rows.map(t => ({...t, priceCents: settings.freePostingEnabled ? 0 : t.priceCents}));
}

export interface ChosenTier {
  tierId: number | null;
  name: string;
  priceKey: string | null;
  priceCents: number;
  currency: string;
  durationDays: number;
  includesFeatured: boolean;
  free: boolean;
}

/** The tier the employer picked (or the only one), as the SERVER prices it. */
export async function chooseTier(db: PrismaClient, settings: BoardSettings, tierId: number | null): Promise<{tier: ChosenTier} | {field: string} | {unavailable: string; status: 409 | 503}> {
  const rows = await db.listingTier.findMany({
    where: {isActive: true},
    orderBy: [{sortOrder: 'asc'}, {id: 'asc'}],
    take: LIMITS.tiersActiveMax,
    select: {id: true, name: true, priceKey: true, priceCents: true, currency: true, durationDays: true, includesFeatured: true},
  });
  const free = settings.freePostingEnabled;
  const row = tierId !== null ? rows.find(t => t.id === tierId) : rows.length === 1 ? rows[0] : undefined;
  if (!row) {
    if (!rows.length && free) return {tier: {...DEFAULT_FREE, currency: settings.currency, free}};
    if (!rows.length) return {unavailable: 'Posting is not open yet: the board has no listing options. Try again later.', status: 503};
    return {field: 'Choose a listing option.'};
  }
  if (!free && !row.priceKey) return {unavailable: 'This listing option has no price yet, so it cannot be bought right now. Choose another one or try again later.', status: 409};
  return {
    tier: {
      tierId: row.id,
      name: row.name,
      priceKey: row.priceKey,
      priceCents: free ? 0 : row.priceCents,
      currency: row.currency,
      durationDays: Math.min(Math.max(row.durationDays, 1), LIMITS.tierDaysMax),
      includesFeatured: row.includesFeatured,
      free,
    },
  };
}

type Problem = {status: 404 | 409 | 422 | 502 | 503; code: string; message: string};

type OrderData = {
  companyId: number;
  userId: number | null;
  jobId: number;
  tierId: number | null;
  kind: 'new' | 'renew';
  status: string;
  priceKey: string | null;
  amountCents: number;
  currency: string;
  tierName: string;
  durationDays: number;
  includesFeatured: boolean;
};

/** An unpaid checkout is the same purchase this long: "Post it again" or a second tab opens it again, never a second one. */
const PAID_REUSE_MS = 30 * 60_000;
/** A free (or local) order settles at once: the same one again this soon is a double click, not a second period. */
const FREE_REUSE_MS = 60_000;

/**
 * The order for this purchase, one job at a time (a lock on the job, held to COMMIT): the same
 * purchase still open (same kind, tier and price, recent) is answered again instead of a second
 * order; otherwise a new one, and every other open order of this kind for the job is superseded
 * (`failed`: a late payment of one is flagged for a refund by the payment hook, never moves the job).
 * Two requests at once (two tabs, a double click, a retry) therefore end with ONE open order.
 */
async function claimOrder(db: PrismaClient, data: OrderData, reuse: {statuses: string[]; withinMs: number} | null): Promise<{id: number; reused: boolean}> {
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`listing-job:${data.jobId}`}))`;
    const open = {jobId: data.jobId, kind: data.kind, status: 'pending'};
    if (reuse) {
      const same = await tx.listingOrder.findFirst({
        where: {
          jobId: data.jobId,
          kind: data.kind,
          status: {in: reuse.statuses},
          tierId: data.tierId,
          priceKey: data.priceKey,
          amountCents: data.amountCents,
          currency: data.currency,
          durationDays: data.durationDays,
          includesFeatured: data.includesFeatured,
          createdAt: {gte: new Date(Date.now() - reuse.withinMs)},
        },
        orderBy: {id: 'desc'},
        select: {id: true},
      });
      if (same) {
        await tx.listingOrder.updateMany({where: {...open, id: {not: same.id}}, data: {status: 'failed'}});
        return {id: same.id, reused: true};
      }
    }
    const order = await tx.listingOrder.create({data, select: {id: true}});
    await tx.listingOrder.updateMany({where: {...open, id: {not: order.id}}, data: {status: 'failed'}});
    return {id: order.id, reused: false};
  });
}

/** A reused checkout that can no longer be paid. Unknown (the platform did not answer): still usable. */
async function checkoutEnded(requestUrl: string, checkoutId: string): Promise<boolean> {
  const found = await getCheckout(requestUrl, checkoutId);
  return found.ok && (found.data.status === 'expired' || found.data.status === 'failed');
}

/** The platform's key for an order's checkout (16-64 characters): the same order is always the same checkout. */
const checkoutKey = (orderId: number) => `listing-order-${String(orderId).padStart(10, '0')}`;

/**
 * Creates the order for `jobId` and either settles it (free) or starts the checkout. Several ways
 * to pay and none chosen: nothing is created, the buyer chooses and the request comes again.
 */
export async function startListing(
  db: PrismaClient,
  requestUrl: string,
  input: {companyId: number; viewer: Viewer; jobId: number; kind: 'new' | 'renew'; tier: ChosenTier; gateway?: string; cancelPath: string; defer?: (work: () => Promise<unknown>) => void}
): Promise<ListingAnswer | {problem: Problem}> {
  const {tier, jobId} = input;
  const orderData: OrderData = {
    companyId: input.companyId,
    userId: input.viewer.id,
    jobId,
    tierId: tier.tierId,
    kind: input.kind,
    status: 'pending',
    priceKey: tier.free ? null : tier.priceKey,
    amountCents: tier.priceCents,
    currency: tier.currency,
    tierName: tier.name,
    durationDays: tier.durationDays,
    includesFeatured: tier.includesFeatured,
  };
  // Free posting, or `npm run dev` on a machine without a Site Key (no payment service to call):
  // settled at once. `import.meta.env.DEV` is false in every build.
  if (tier.free || (import.meta.env.DEV && !config.siteKey)) {
    const order = await claimOrder(db, orderData, {statuses: ['pending', 'paid'], withinMs: FREE_REUSE_MS});
    // A double click: the first request settles it, the second answers the same order.
    const settled = order.reused ? null : await settleListingOrder(db, requestUrl, {id: order.id}, {}, {defer: input.defer});
    const job = await db.job.findUnique({where: {id: jobId}, select: {status: true}});
    return {status: 'done', jobId, orderId: settled?.orderId ?? order.id, jobStatus: (job?.status ?? 'pending_review') as never};
  }
  const priceKey = tier.priceKey!;
  try {
    let gateway = input.gateway;
    if (!gateway) {
      const ways = await listGateways(requestUrl, priceKey);
      if (!ways.ok) return {problem: platformProblem(ways)};
      if (ways.data.length > 1) return {status: 'choose', jobId, gateways: ways.data};
      gateway = ways.data[0]?.slug;
    }
    const open = (orderId: number) =>
      createCheckout(requestUrl, {
        price: priceKey,
        successPath: '/dashboard/employer/jobs',
        cancelPath: input.cancelPath,
        metadata: {listingOrder: String(orderId)},
        ...(gateway ? {gateway} : {}),
        email: input.viewer.email ?? undefined,
        name: input.viewer.name?.slice(0, 120) ?? undefined,
        customerRef: String(input.viewer.id),
        // The same order is always the same checkout: a second tab, a retry or "Post it again"
        // while the buyer is still paying opens the checkout they are paying, never a second one.
        idempotencyKey: checkoutKey(orderId),
      });
    let order = await claimOrder(db, orderData, {statuses: ['pending'], withinMs: PAID_REUSE_MS});
    let started = await open(order.id);
    // The open checkout was started for another way to pay, or it ran out (expired, failed): this
    // one is a new purchase, never the dead checkout again.
    if (order.reused && (started.ok ? !started.data.paid && (await checkoutEnded(requestUrl, started.data.id)) : started.code === IDEMPOTENCY_CONFLICT)) {
      order = await claimOrder(db, orderData, null);
      started = await open(order.id);
    }
    if (!started.ok) {
      // Only an order this request made: a reused one may be in the buyer's hands right now.
      if (!order.reused) await db.listingOrder.update({where: {id: order.id}, data: {status: 'failed'}, select: {id: true}});
      if (started.code === IN_PROGRESS) {
        return {problem: {status: 409, code: 'checkout_in_progress', message: 'Your payment is still starting. Try again in a moment.'}};
      }
      return {problem: platformProblem(started)};
    }
    if (started.data.paid) {
      return {problem: {status: 409, code: 'already_paid', message: 'This was paid for a moment ago. Open your jobs to see it.'}};
    }
    await db.listingOrder.update({where: {id: order.id}, data: {checkoutId: started.data.id}, select: {id: true}});
    return {status: 'checkout', jobId, orderId: order.id, checkout: {id: started.data.id, mode: started.data.mode, embedded: started.data.embedded}};
  } catch (err) {
    if (err instanceof SiteKeyMissing) return {problem: {status: 503, code: 'payments_unavailable', message: 'Payments are not set up on this site yet. Your job is saved; try again later.'}};
    throw err;
  }
}

function platformProblem(r: {status: number; code: string; message: string}): Problem {
  const code = r.code.toLowerCase();
  if (r.code === 'E_PAYMENTS_NOT_READY') return {status: 503, code, message: 'This board is not taking payments yet. Your job is saved; try again later.'};
  if (r.status === 404) return {status: 404, code, message: 'This listing option is not for sale right now.'};
  if (r.status === 422) return {status: 422, code, message: r.message};
  return {status: r.status === 0 ? 503 : 502, code, message: r.message};
}

const orderSelect = {
  id: true,
  createdAt: true,
  paidAt: true,
  refundedAt: true,
  kind: true,
  status: true,
  jobId: true,
  tierName: true,
  durationDays: true,
  includesFeatured: true,
  amountCents: true,
  currency: true,
  receiptUrl: true,
  refundNeededAt: true,
  job: {select: {title: true, publishedAt: true, status: true}},
} as const;

type OrderRow = {
  id: number;
  createdAt: Date;
  paidAt: Date | null;
  kind: string;
  status: string;
  jobId: number | null;
  tierName: string;
  durationDays: number;
  includesFeatured: boolean;
  amountCents: number;
  currency: string;
  receiptUrl: string | null;
  refundNeededAt: Date | null;
  job: {title: string; publishedAt: Date | null; status: string} | null;
};

export const toOrderRow = (o: OrderRow): EmployerOrderRow => ({
  id: o.id,
  number: orderNumber(o.id),
  createdAt: o.createdAt.toISOString(),
  paidAt: o.paidAt?.toISOString() ?? null,
  kind: o.kind === 'renew' ? 'renew' : 'new',
  status: o.status as EmployerOrderRow['status'],
  jobId: o.jobId,
  jobTitle: o.job?.title ?? null,
  tierName: o.tierName,
  durationDays: o.durationDays,
  includesFeatured: o.includesFeatured,
  amountCents: o.amountCents,
  currency: o.currency,
  receiptUrl: o.receiptUrl,
  // Paid, but it never did what was bought: the board owes it back (OPS-03, BIZ-02).
  refundPending: (o.status === 'paid' && o.refundNeededAt !== null) || isNeverDelivered(o),
});

/** Billing (F18): the company's paid and refunded orders, newest first. */
export async function listOwnOrders(db: PrismaClient, companyId: number, before: number | undefined, pageSize: number) {
  const rows = await db.listingOrder.findMany({
    where: {companyId, status: {in: ['paid', 'refunded']}, ...(before ? {id: {lt: before}} : {})},
    orderBy: {id: 'desc'},
    take: pageSize + 1,
    select: orderSelect,
  });
  const items = rows.slice(0, pageSize).map(toOrderRow);
  return {items, nextBefore: rows.length > pageSize ? items.at(-1)!.id : null};
}

export async function findOwnOrder(db: PrismaClient, companyId: number, id: number) {
  if (!isDbId(id)) return null;
  return db.listingOrder.findFirst({where: {id, companyId, status: {in: ['paid', 'refunded']}}, select: {...orderSelect, userId: true}});
}
