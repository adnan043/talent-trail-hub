import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

import {app} from '../../src/server/app';
import {alertOwner, alertRefundFlagged, noteTaskFailure} from '../../src/server/owner-alerts';
import {Browser, configureEnv, DATABASE_URL, db, resetDatabase} from './support/harness';

/**
 * OPS-05: the owner hears about a refund to make or a task that keeps failing by email (kind
 * `notification`, no `to`), at most once per alert, never a flood. OPS-01: /health pings the database.
 */
describe.skipIf(!DATABASE_URL)('owner alerts (integration, real Postgres)', () => {
  let sent: Array<Record<string, unknown>>;

  beforeAll(() => configureEnv());
  afterAll(async () => {
    await db.$disconnect();
  });
  beforeEach(async () => {
    await resetDatabase();
    sent = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/api/site/v1/emails')) sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(null, {status: 202});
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
});
