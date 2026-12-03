import {env} from 'cloudflare:workers';
import {Hono} from 'hono';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {cookieName, CSRF_COOKIE} from '../src/platform/auth/cookies';
import {SiteKeyMissing} from '../src/platform/api';
import {isDatabaseUnavailable, pingDatabase, siteApiError} from '../src/server/api-errors';
import {checkoutRoutes} from '../src/server/routes/checkout';

const ORIGIN = 'https://shop.example.test';

/** A Prisma-shaped error with a code (the message would hold the call's arguments). */
const prismaError = (code: string) => Object.assign(new Error('Invalid `db.x()` call: secret@example.test'), {name: 'PrismaClientKnownRequestError', code});

const throwing = (err: Error) => new Hono().get('/x', () => Promise.reject(err)).onError(siteApiError);

describe('onError (OPS-04, API-14)', () => {
  beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it('a database out of connections (P2037) is a 503 with Retry-After, not a 500', async () => {
    const res = await throwing(prismaError('P2037')).request('/x');
    expect(res.status).toBe(503);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await res.json()).toEqual({error: 'database_unavailable', message: expect.any(String)});
  });

  it('knows the other "database cannot be used now" errors, and only those', () => {
    for (const code of ['P1001', 'P1017', 'P2024', 'P2037']) expect(isDatabaseUnavailable(prismaError(code))).toBe(true);
    expect(isDatabaseUnavailable(Object.assign(new Error('x'), {cause: {originalCode: '53300'}}))).toBe(true);
    expect(isDatabaseUnavailable(Object.assign(new Error('x'), {cause: {kind: 'TooManyConnections'}}))).toBe(true);
    expect(isDatabaseUnavailable(prismaError('P2002'))).toBe(false);
    expect(isDatabaseUnavailable(Object.assign(new Error('x'), {cause: {originalCode: '23505'}}))).toBe(false);
    expect(isDatabaseUnavailable(new Error('boom'))).toBe(false);
  });

  it('any other error stays a 500, and never prints its message', async () => {
    const log = vi.mocked(console.error);
    const res = await throwing(prismaError('P2002')).request('/x');
    expect(res.status).toBe(500);
    expect(res.headers.get('retry-after')).toBeNull();
    expect((await res.json()).error).toBe('internal_error');
    expect(log.mock.calls.flat().join(' ')).not.toContain('secret@example.test');
  });

  it('a missing Site Key is a 503, not a 500', async () => {
    const res = await throwing(new SiteKeyMissing()).request('/x');
    expect(res.status).toBe(503);
  });
});

describe('the health probe pings the database (OPS-01)', () => {
  it('true when it answers, false when it fails or is too slow, null with no database', async () => {
    expect(await pingDatabase({$queryRaw: async () => [{x: 1}]})).toBe(true);
    expect(await pingDatabase({$queryRaw: () => Promise.reject(prismaError('P1001'))})).toBe(false);
    expect(await pingDatabase({$queryRaw: () => new Promise(() => {})}, 20)).toBe(false);
    expect(await pingDatabase(null)).toBeNull();
  });
});

describe('checkout with no Site Key answers 503 payments_unavailable (API-15)', () => {
  let saved: unknown;
  beforeEach(() => {
    saved = (env as Record<string, unknown>).SITE_KEY;
    Object.assign(env, {SITE_KEY: '', SITE_URL: ORIGIN});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    Object.assign(env, {SITE_KEY: saved});
    vi.restoreAllMocks();
  });

  const cookie = `${cookieName(CSRF_COOKIE, ORIGIN)}=tok`;

  it('POST /, GET /gateways and GET /:id', async () => {
    const start = await checkoutRoutes.request(`${ORIGIN}/`, {
      method: 'POST',
      headers: {'content-type': 'application/json', 'x-csrf-token': 'tok', cookie},
      body: JSON.stringify({price: 'pro', gateway: 'stripe', successPath: '/thanks/', cancelPath: '/'}),
    });
    expect(start.status).toBe(503);
    expect((await start.json()).error).toBe('payments_unavailable');
    const ways = await checkoutRoutes.request(`${ORIGIN}/gateways?price=pro`);
    expect(ways.status).toBe(503);
    expect((await ways.json()).error).toBe('payments_unavailable');
    const one = await checkoutRoutes.request(`${ORIGIN}/pcs_abcdefgh12345678`);
    expect(one.status).toBe(503);
    expect((await one.json()).error).toBe('payments_unavailable');
  });

  it('a plain form post goes back to the checkout page with the code', async () => {
    const res = await checkoutRoutes.request(`${ORIGIN}/`, {
      method: 'POST',
      headers: {'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin', cookie},
      body: new URLSearchParams({price: 'pro', gateway: 'stripe'}).toString(),
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/checkout/?error=payments_unavailable');
  });
});
