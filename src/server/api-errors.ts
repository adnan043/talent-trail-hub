import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';

import {SiteKeyMissing} from '../platform/api';
import {problem} from '../platform/guards';

/**
 * The Site API's error answers (app.ts `onError`) and its health probe.
 *
 * A database that is down or out of connections is not a bug in a route: it answers 503 with
 * `Retry-After`, so clients back off and an alert can tell an outage from a fault (OPS-04, API-14).
 * A service this site has not been given yet (no Site Key: payments, files, video) is 503 too.
 */

/**
 * Prisma's codes for "the database could not be used right now": cannot reach it (P1001), timed
 * out (P1002, P1008), closed the connection (P1017), no free connection in the pool (P2024), too
 * many connections (P2037). Postgres' own SQLSTATEs for the same: class 08 (connection), 53300
 * (too many connections), 57P01-57P03 (shutting down, cannot connect now).
 */
const PRISMA_UNAVAILABLE = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2037']);
const PG_UNAVAILABLE = /^(08...|53300|57P0[123])$/;

export function isDatabaseUnavailable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as {
    name?: unknown;
    code?: unknown;
    errorCode?: unknown;
    cause?: {originalCode?: unknown; kind?: unknown};
  };
  for (const code of [e.code, e.errorCode]) {
    if (typeof code === 'string' && PRISMA_UNAVAILABLE.has(code)) return true;
  }
  // The client could not start at all (no connection): Prisma's own class for it.
  if (e.name === 'PrismaClientInitializationError') return true;
  const original = e.cause?.originalCode;
  if (typeof original === 'string' && PG_UNAVAILABLE.test(original)) return true;
  const kind = e.cause?.kind;
  return kind === 'TooManyConnections' || kind === 'DatabaseNotReachable' || kind === 'ConnectionClosed' || kind === 'SocketTimeout';
}

/** Seconds a client should wait before trying again when the database is busy or down. */
export const RETRY_AFTER_SECONDS = 5;

/** The Site API's `onError`: JSON `{error, message}`, never the error's message (it may hold personal data). */
export function siteApiError(err: Error, c: Context): Response {
  // A request Hono itself refused (a JSON body that does not parse): the CLIENT's mistake, a 4xx
  // like any other bad input. Never a 500 (an error alert) that anyone can trigger at will.
  if (err instanceof HTTPException && err.status >= 400 && err.status < 500) {
    return c.json(problem('invalid_input', 'That request could not be read.'), err.status as 400);
  }
  const code = (err as {code?: unknown}).code;
  const label = `${err.name}${typeof code === 'string' ? ` ${code}` : ''}`;
  c.header('Cache-Control', 'no-store');
  if (isDatabaseUnavailable(err)) {
    console.error(`site-api ${c.req.method} ${c.req.path}: database unavailable (${label})`);
    c.header('Retry-After', String(RETRY_AFTER_SECONDS));
    return c.json(problem('database_unavailable', 'The site is busy right now. Try again in a moment.'), 503);
  }
  if (err instanceof SiteKeyMissing) {
    console.error(`site-api ${c.req.method} ${c.req.path}: no Site Key`);
    return c.json(problem('not_configured', 'This is not set up on this site yet.'), 503);
  }
  // The error's name and code are enough to find it.
  console.error(`site-api ${c.req.method} ${c.req.path}: ${label}`);
  return c.json(problem('internal_error', 'Something went wrong.'), 500);
}

/** How long the health probe waits for the database (the Worker must answer a probe fast). */
export const HEALTH_DB_TIMEOUT_MS = 2000;

type Pinger = {$queryRaw: (query: TemplateStringsArray) => Promise<unknown>};

/**
 * `true` when the database answers `SELECT 1` within the timeout, `false` when it fails or is too
 * slow, `null` when this site has no database. Never the error or the connection string.
 */
export async function pingDatabase(db: Pinger | null, timeoutMs = HEALTH_DB_TIMEOUT_MS): Promise<boolean | null> {
  if (!db) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>(resolve => {
    timer = setTimeout(resolve, timeoutMs, false);
  });
  try {
    return await Promise.race([db.$queryRaw`SELECT 1`.then(() => true as const), timedOut]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
