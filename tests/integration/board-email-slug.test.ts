import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';

import {CANDIDATE_DAILY, inboxOf, retryBoardEmails, sendBoardEmail} from '../../src/server/board/email';
import {createWithUniqueSlug} from '../../src/server/board/slug';
import {env} from './support/cloudflare-workers';
import {configureEnv, DATABASE_URL, db, resetDatabase} from './support/harness';

/** Board emails are always logged (data integrity), and company / job slugs stay unique. */
const REQ = 'https://jobs.example.test/site-api/applications';

describe.skipIf(!DATABASE_URL)('board emails + slugs (integration, real Postgres)', () => {
  beforeAll(configureEnv);
  afterAll(() => db.$disconnect());
  beforeEach(resetDatabase);
  afterEach(() => {
    delete env.RESEND_API_KEY;
    delete env.EMAIL_FROM;
    vi.restoreAllMocks();
  });

  const logs = () => db.emailLog.findMany({orderBy: {id: 'asc'}, select: {templateKey: true, to: true, status: true, error: true}});

  const retryState = () => db.emailLog.findMany({orderBy: {id: 'asc'}, select: {status: true, attempts: true, retryAt: true, vars: true}});
  const later = (minutes: number) => new Date(Date.now() + minutes * 60_000);

  it('OPS-02: a send the mail service failed (500) is tried again and delivered; the kept values go', async () => {
    env.RESEND_API_KEY = 're_test_key';
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({message: 'down'}), {status: 500}))
      .mockResolvedValueOnce(new Response(JSON.stringify({id: 'em_2'}), {status: 200}));
    await sendBoardEmail(db, REQ, {template: 'application-shortlisted', to: 'cand@example.com', vars: {jobTitle: 'Dev', companyName: 'Acme'}});
    const [first] = await retryState();
    expect(first).toMatchObject({status: 'failed', attempts: 1});
    expect(first!.retryAt).not.toBeNull();
    expect(first!.vars).toMatchObject({jobTitle: 'Dev', companyName: 'Acme'});
    // Not due yet: nothing is sent.
    expect((await retryBoardEmails(db, REQ)).summary.emailsResent).toBe(0);
    expect((await retryBoardEmails(db, REQ, later(11))).summary).toEqual({emailsResent: 1, emailsStillFailing: 0, emailsGivenUp: 0});
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await retryState()).toEqual([{status: 'sent', attempts: 2, retryAt: null, vars: null}]);
    // Done: a later run sends nothing again.
    expect((await retryBoardEmails(db, REQ, later(600))).summary.emailsResent).toBe(0);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('OPS-02: without a mail service the email waits, and goes once the key is added', async () => {
    // The employer's account (a retry is only sent to an account that still exists: CODE-05).
    await db.user.create({data: {email: 'emp@example.com', passwordHash: 'x', name: 'Emp'}});
    await sendBoardEmail(db, REQ, {template: 'job-approved', to: 'emp@example.com', vars: {jobTitle: 'Designer', jobUrl: '/jobs/designer/'}});
    expect((await retryState())[0]).toMatchObject({status: 'skipped', attempts: 1});
    env.RESEND_API_KEY = 're_test_key';
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({id: 'em_3'}), {status: 200}));
    await retryBoardEmails(db, REQ, later(11));
    expect(spy).toHaveBeenCalledTimes(1);
    // The link kept its absolute form from the first try.
    expect(JSON.parse(String(spy.mock.calls[0]![1]!.body)).html).toContain('https://jobs.example.test/jobs/designer/');
    expect((await retryState())[0]).toMatchObject({status: 'sent', retryAt: null, vars: null});
  });

  it('OPS-02: a refusal that will not pass (403) is not retried; one that keeps failing is given up', async () => {
    env.RESEND_API_KEY = 're_test_key';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) =>
      String(init?.body).includes('forbidden@')
        ? new Response(JSON.stringify({message: 'Domain not verified'}), {status: 403})
        : new Response(JSON.stringify({message: 'down'}), {status: 503})
    );
    await db.user.create({data: {email: 'down@example.com', passwordHash: 'x', name: 'Down'}});
    await sendBoardEmail(db, REQ, {template: 'job-expired', to: 'forbidden@example.com', vars: {jobTitle: 'X'}});
    await sendBoardEmail(db, REQ, {template: 'job-expired', to: 'down@example.com', vars: {jobTitle: 'X'}});
    expect((await retryState()).map(r => r.retryAt === null)).toEqual([true, false]);
    for (let i = 1; i <= 8; i++) await retryBoardEmails(db, REQ, later(i * 400));
    const [, down] = await db.emailLog.findMany({orderBy: {id: 'asc'}, select: {status: true, attempts: true, retryAt: true, vars: true, error: true}});
    expect(down).toMatchObject({status: 'failed', attempts: 6, retryAt: null, vars: null});
    expect(down!.error).toContain('No more tries');
  });

  it('CODE-05: a waiting retry never reaches an account deleted meanwhile; its kept values go', async () => {
    const employer = await db.user.create({data: {email: 'gone-emp@example.com', passwordHash: 'x', name: 'Emp'}});
    const seeker = await db.user.create({data: {email: 'gone-seeker@example.com', passwordHash: 'x', name: 'Seeker'}});
    // No mail service yet: all three wait for a retry.
    await sendBoardEmail(db, REQ, {template: 'job-approved', to: employer.email, vars: {jobTitle: 'Designer'}});
    await sendBoardEmail(db, REQ, {template: 'application-shortlisted', to: seeker.email, vars: {jobTitle: 'Designer'}, accountId: seeker.id});
    // A candidate email with no account (an older guest application): still sent.
    await sendBoardEmail(db, REQ, {template: 'application-rejected', to: 'guest@example.com', vars: {jobTitle: 'Designer'}});
    expect((await retryState()).every(r => r.retryAt !== null)).toBe(true);
    await db.user.deleteMany({where: {id: {in: [employer.id, seeker.id]}}});
    env.RESEND_API_KEY = 're_test_key';
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({id: 'em_9'}), {status: 200}));
    expect((await retryBoardEmails(db, REQ, later(11))).summary).toEqual({emailsResent: 1, emailsStillFailing: 0, emailsGivenUp: 2});
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(spy.mock.calls[0]![1]!.body)).to).toEqual(['guest@example.com']);
    expect((await retryState()).map(r => ({retryAt: r.retryAt, vars: r.vars}))).toEqual([
      {retryAt: null, vars: null},
      {retryAt: null, vars: null},
      {retryAt: null, vars: null},
    ]);
  });

  it('OPS-07: a send that timed out is retried with the same idempotency key, so the mail service sends it once', async () => {
    env.RESEND_API_KEY = 're_test_key';
    const timeout = Object.assign(new Error('timed out'), {name: 'TimeoutError'});
    const spy = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(timeout)
      .mockResolvedValueOnce(new Response(JSON.stringify({id: 'em_5'}), {status: 200}));
    await sendBoardEmail(db, REQ, {template: 'application-rejected', to: 'slow@example.com', vars: {jobTitle: 'Dev'}});
    expect((await retryState())[0]).toMatchObject({status: 'failed', attempts: 1});
    expect((await retryBoardEmails(db, REQ, later(11))).summary.emailsResent).toBe(1);
    expect(spy).toHaveBeenCalledTimes(2);
    const keys = spy.mock.calls.map(([, init]) => new Headers(init!.headers).get('idempotency-key'));
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    // Each email has its own key.
    spy.mockResolvedValueOnce(new Response(JSON.stringify({id: 'em_6'}), {status: 200}));
    await sendBoardEmail(db, REQ, {template: 'application-rejected', to: 'other@example.com', vars: {jobTitle: 'Dev'}});
    expect(new Headers(spy.mock.calls[2]![1]!.headers).get('idempotency-key')).not.toBe(keys[0]);
  });

  it('OPS-07: retries honour the daily cap on candidate emails to one inbox', async () => {
    // No mail service yet: all wait for a retry, none counted.
    for (let i = 0; i < CANDIDATE_DAILY + 1; i++) {
      await sendBoardEmail(db, REQ, {template: 'application-rejected', to: `cap+${i}@example.com`, vars: {jobTitle: `Job ${i}`}});
    }
    env.RESEND_API_KEY = 're_test_key';
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({id: 'em_cap'}), {status: 200}));
    const run = await retryBoardEmails(db, REQ, later(11));
    expect(run.summary).toEqual({emailsResent: CANDIDATE_DAILY, emailsStillFailing: 0, emailsGivenUp: 1});
    expect(spy).toHaveBeenCalledTimes(CANDIDATE_DAILY);
    const capped = await db.emailLog.findMany({where: {status: 'skipped'}, select: {error: true, retryAt: true}});
    expect(capped).toHaveLength(1);
    expect(capped[0]!.retryAt).toBeNull();
    expect(capped[0]!.error).toContain('candidate emails today');
  });

  it('OPS-06: a queued email is due for the retry run at once, and sent by it', async () => {
    await db.user.create({data: {email: 'queued@example.com', passwordHash: 'x', name: 'Emp'}});
    env.RESEND_API_KEY = 're_test_key';
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({id: 'em_q'}), {status: 200}));
    await sendBoardEmail(db, REQ, {template: 'job-expired', to: 'queued@example.com', vars: {jobTitle: 'X'}, queue: true});
    expect(spy).not.toHaveBeenCalled();
    expect((await retryState())[0]).toMatchObject({status: 'skipped', attempts: 1});
    expect((await retryBoardEmails(db, REQ, later(1))).summary.emailsResent).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('logs skipped without a mail service, and calls nothing', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    await sendBoardEmail(db, REQ, {template: 'job-approved', to: 'Emp@example.com', vars: {jobTitle: 'Designer'}});
    expect(spy).not.toHaveBeenCalled();
    // Lowercased in the log, so the privacy tool finds it by the normalized address.
    expect(await logs()).toEqual([
      {templateKey: 'job-approved', to: 'emp@example.com', status: 'skipped', error: expect.stringContaining('RESEND_API_KEY')},
    ]);
  });

  it('sends through Resend with escaped values and absolute links, and logs sent', async () => {
    env.RESEND_API_KEY = 're_test_key';
    env.EMAIL_FROM = 'Board <jobs@example.com>';
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({id: 'em_1'}), {status: 200}));
    await sendBoardEmail(db, REQ, {
      template: 'application-confirmation',
      to: 'cand@example.com',
      vars: {applicantName: '<b>Ana</b>', jobTitle: 'Dev **x** <i>y</i>', companyName: 'Acme\r\nBcc: x@y.z', jobUrl: '/jobs/dev/'},
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const [url, init] = spy.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer re_test_key');
    const body = JSON.parse(String(init!.body));
    expect(body.from).toBe('Board <jobs@example.com>');
    expect(body.to).toEqual(['cand@example.com']);
    expect(body.subject).toBe('Your application to Acme Bcc: x@y.z');
    // The visitor-typed name never reaches the (visitor-typed) address; other values are escaped.
    expect(body.html).not.toContain('Ana');
    expect(body.text).not.toContain('Ana');
    expect(body.html).toContain('<strong>Dev **x** &lt;i&gt;y&lt;/i&gt;</strong>');
    expect(body.html).toContain('<a href="https://jobs.example.test/jobs/dev/">View the job</a>');
    expect(body.html).toContain('Talent Trail Hub'); // the board name from the settings
    expect(body.text).toContain('View the job (https://jobs.example.test/jobs/dev/)');
    expect(await logs()).toEqual([{templateKey: 'application-confirmation', to: 'cand@example.com', status: 'sent', error: null}]);
  });

  it('a stranger’s address gets at most CANDIDATE_DAILY candidate emails a day, with no typed name', async () => {
    env.RESEND_API_KEY = 're_test_key';
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({id: 'em'}), {status: 200}));
    const send = (template: 'application-confirmation' | 'application-rejected', to = 'victim@example.com') =>
      sendBoardEmail(db, REQ, {template, to, vars: {applicantName: 'Buy pills', jobTitle: 'Dev', companyName: 'Acme'}});
    for (let i = 0; i < CANDIDATE_DAILY; i++) await send(i % 2 ? 'application-rejected' : 'application-confirmation');
    await send('application-rejected');
    await send('application-confirmation', 'someone-else@example.com');
    expect(spy).toHaveBeenCalledTimes(CANDIDATE_DAILY + 1);
    for (const [, init] of spy.mock.calls) expect(String(init!.body)).not.toContain('Buy pills');
    const rows = await logs();
    expect(rows.filter(r => r.to === 'victim@example.com' && r.status === 'sent')).toHaveLength(CANDIDATE_DAILY);
    expect(rows.at(-2)).toMatchObject({to: 'victim@example.com', status: 'skipped', error: expect.stringContaining('today')});
    expect(rows.at(-1)).toMatchObject({to: 'someone-else@example.com', status: 'sent'});
  });

  it('address variants of one inbox share its daily budget', async () => {
    expect(inboxOf('V.ic.Tim+jobs@GoogleMail.com')).toBe('victim@gmail.com');
    expect(inboxOf('victim+1@gmail.com.')).toBe('victim@gmail.com');
    expect(inboxOf('first.last+x@example.com')).toBe('first.last@example.com');
    env.RESEND_API_KEY = 're_test_key';
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({id: 'em'}), {status: 200}));
    for (let i = 0; i < CANDIDATE_DAILY + 5; i++) {
      const to = i % 2 ? `vic.tim+${i}@gmail.com` : `v.ictim${'+x'.repeat(i % 3)}@googlemail.com`;
      await sendBoardEmail(db, REQ, {template: 'application-confirmation', to, vars: {jobTitle: 'Dev', companyName: 'Acme'}});
    }
    expect(spy).toHaveBeenCalledTimes(CANDIDATE_DAILY);
  });

  it('logs failed (never throws) when Resend refuses or is unreachable', async () => {
    env.RESEND_API_KEY = 're_test_key';
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({message: 'Domain not verified'}), {status: 403}))
      .mockRejectedValueOnce(new TypeError('network'));
    await sendBoardEmail(db, REQ, {template: 'job-expired', to: 'a@example.com', vars: {jobTitle: 'X', renewUrl: '/dashboard/'}});
    await sendBoardEmail(db, REQ, {template: 'job-expired', to: 'a@example.com', vars: {jobTitle: 'X'}});
    await sendBoardEmail(db, REQ, {template: 'job-expired', to: 'not-an-email', vars: {}});
    const rows = await logs();
    expect(rows.map(r => r.status)).toEqual(['failed', 'failed', 'failed']);
    expect(rows[0]!.error).toBe('The mail service answered 403: Domain not verified');
    expect(rows[1]!.error).toBe('The mail service could not be reached.');
    expect(rows[2]!.error).toBe('The recipient is not an email address.');
  });

  it('createWithUniqueSlug gives each company its own slug, also when two race', async () => {
    const make = (name: string) =>
      createWithUniqueSlug(
        name,
        async slug => (await db.company.findUnique({where: {slug}, select: {id: true}})) !== null,
        slug => db.company.create({data: {name, slug}, select: {slug: true}})
      );
    expect((await make('Acme Inc.')).slug).toBe('acme-inc');
    expect((await make('Acme Inc')).slug).toBe('acme-inc-2');
    expect((await make('ACME inc')).slug).toBe('acme-inc-3');
    // Concurrent creates of one name: the unique index + retry keeps them apart.
    const raced = await Promise.all([make('Beta'), make('Beta'), make('Beta')]);
    expect(new Set(raced.map(r => r.slug)).size).toBe(3);
    expect(raced.map(r => r.slug).sort()).toEqual(['beta', 'beta-2', 'beta-3']);
  });
});
