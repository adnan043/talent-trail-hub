import {Prisma, type PrismaClient} from '../../generated/prisma/client';
import {config} from '../../platform/config';
import {absoluteLinks, renderEmail} from './emails/render';
import {TEMPLATES} from './emails/templates';
import {cachedBoardSettings} from './brand';
import {type BoardSettings, isSingleCompany} from './settings';
import {errorLabel} from '../error-label';

/**
 * The board's own emails (not the platform's account emails, which only cover sign-in).
 * Every call writes an `email_logs` row: `sent`, `failed`, or `skipped` when no mail service
 * is set up. Never throws: the caller's answer to the visitor must not depend on it.
 *
 * Templates (src/server/board/emails/): job-submitted, job-approved, job-approved-expired, job-rejected,
 * job-expiring, job-expired, new-applicant, application-confirmation,
 * application-shortlisted, application-approved, application-rejected, admin-job-review, order-receipt.
 *
 * Sending: Resend's HTTP API, when the owner added the `RESEND_API_KEY` secret (live: the
 * production secret; Preview: the staging one). The sender is the `EMAIL_FROM` secret
 * (`Board <jobs@your-domain>`, a domain verified in Resend); without it, Resend's shared test
 * sender `onboarding@resend.dev`, which only delivers to the Resend account's own address.
 * Links: `…Url` values that are site paths (`/jobs/x/`) become absolute on the request's origin.
 */
export type BoardEmailTemplate =
  | 'job-submitted'
  | 'job-approved'
  | 'job-approved-expired'
  | 'job-rejected'
  | 'job-expiring'
  | 'job-expired'
  | 'new-applicant'
  | 'application-confirmation'
  | 'application-shortlisted'
  | 'application-approved'
  | 'application-rejected'
  | 'admin-job-review'
  | 'order-receipt';

export interface BoardEmail {
  template: BoardEmailTemplate;
  to: string;
  /** Values for the template (`{{jobTitle}}`): plain text, escaped by the renderer. */
  vars: Record<string, string>;
  /**
   * The account this email is for, when the address alone can't say (a candidate's email: an old
   * guest application has no account). Kept with a waiting retry, which is dropped once that
   * account is gone (CODE-05).
   */
  accountId?: number | null;
  /** The application a `new-applicant` email is about: its waiting retry is dropped when that application is erased (PRIV-02). */
  applicationId?: number | null;
  /**
   * OPS-06: not sent now but logged as waiting, due at once, for the email retry run (a scheduled
   * task out of time hands its remaining emails over instead of dropping them).
   */
  queue?: boolean;
}

/**
 * Keys kept with a waiting retry's values that are not template values (the renderer ignores them):
 * who the email is for and what it is about, so an erasure or a deleted account stops the retry.
 */
export const ACCOUNT_KEY = '_accountId';
export const APPLICATION_KEY = '_applicationId';
/** OPS-07: the email's idempotency key, the same on every try, so the mail service sends it once. */
export const SEND_KEY = '_sendKey';
/** OPS-07: this email already counted against its inbox's daily candidate cap (a retry doesn't count it again). */
export const COUNTED_KEY = '_counted';

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'onboarding@resend.dev';
const TIMEOUT_MS = 8000;
const EMAIL = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
/** `Name <a@b.c>` or `a@b.c`, one line. */
const FROM = /^(?:[^\r\n<>]{1,80} <[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>|[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+)$/;

/** `retry`: the reason may pass (the mail service down or slow, no key yet): try again later (OPS-02). */
type Outcome = {status: 'sent' | 'failed' | 'skipped'; error: string | null; retry?: boolean};

/** Minutes before each further try; after the last one the email is given up (about 10 hours in all). */
const RETRY_MINUTES = [10, 30, 60, 180, 360];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const MINUTE_MS = 60_000;

/** The sender the board's emails go out from, or null when `EMAIL_FROM` is missing or not an address. */
export function senderOf(): string | null {
  const fromSecret = config.ownerSecret('EMAIL_FROM');
  return fromSecret && FROM.test(fromSecret.trim()) ? fromSecret.trim() : null;
}

/** A mail service's error text may quote addresses: never log or store them. */
const redact = (text: string) => text.replace(/[^\s@<>"']+@[^\s@<>"']+/g, '[email]');

/**
 * `sendKey`: Resend's `Idempotency-Key` (kept 24 h, longer than the ~10 h of retries): a try that timed
 * out after the service accepted it is not sent a second time by the retry (OPS-07).
 */
async function deliver(apiKey: string, to: string, message: {subject: string; text: string; html: string}, sendKey: string): Promise<Outcome> {
  const from = senderOf() ?? DEFAULT_FROM;
  let res: Response;
  try {
    res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'idempotency-key': sendKey},
      body: JSON.stringify({from, to: [to], subject: message.subject, text: message.text, html: message.html}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = (err as Error)?.name === 'TimeoutError';
    return {status: 'failed', error: timedOut ? 'The mail service did not answer in time.' : 'The mail service could not be reached.', retry: true};
  }
  const answer = (await res.json().catch(() => null)) as {id?: unknown; message?: unknown} | null;
  if (res.ok && typeof answer?.id === 'string') return {status: 'sent', error: null};
  const why = typeof answer?.message === 'string' ? `: ${redact(answer.message.replace(/\s+/g, ' ')).slice(0, 200)}` : '';
  // Busy or down: worth another try. Any other refusal (a bad key, an unverified domain) is not.
  // 409: the same key's first try is still being handled: the next try gets its answer.
  return {status: 'failed', error: `The mail service answered ${res.status}${why}`, retry: res.status === 409 || res.status === 429 || res.status >= 500};
}

/**
 * Sends one board email and logs it. `settings`: the board settings the caller already holds (the
 * board's name, the single-company mode); without them, the cached copy (brand.ts), never a query.
 */
/**
 * The emails that go to an address a VISITOR typed (the apply form): anyone can type someone
 * else's. At most `CANDIDATE_DAILY` of them reach one address a day, so the board's sender can't
 * be used to flood a stranger's inbox (a real candidate applies to far fewer jobs a day).
 */
const CANDIDATE_TEMPLATES = ['application-confirmation', 'application-shortlisted', 'application-approved', 'application-rejected'];
export const CANDIDATE_DAILY = 20;

/**
 * The inbox an address reaches: `+tag` dropped (most providers deliver `a+x@` to `a@`), and Gmail's
 * dots, which it ignores. `v.ictim+1@gmail.com` and `victim@googlemail.com` are one inbox.
 */
export function inboxOf(address: string): string {
  const at = address.lastIndexOf('@');
  let local = address.slice(0, at).toLowerCase();
  let domain = address.slice(at + 1).toLowerCase().replace(/\.+$/, '');
  local = local.split('+')[0] || local;
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replaceAll('.', '');
  return `${local}@${domain}`;
}

const inboxKey = async (address: string, secret: string) => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(`board-inbox:${secret}`), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(inboxOf(address)));
  return [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
};

async function overCandidateLimit(db: PrismaClient, template: string, to: string): Promise<boolean> {
  if (!CANDIDATE_TEMPLATES.includes(template)) return false;
  const since = new Date(Date.now() - 86_400_000);
  const secret = config.jwtSecret;
  if (secret) {
    // Counted per INBOX (keyed hash, never the address in clear), so address variants share one
    // budget. Recorded FIRST, then counted: parallel sends all see each other.
    const ipHash = await inboxKey(to, secret);
    await db.boardAttempt.create({data: {kind: 'inbox', ipHash}, select: {id: true}});
    const recent = await db.boardAttempt.findMany({where: {kind: 'inbox', ipHash, createdAt: {gt: since}}, select: {id: true}, take: CANDIDATE_DAILY + 1});
    return recent.length > CANDIDATE_DAILY;
  }
  const recent = await db.emailLog.findMany({
    where: {to, templateKey: {in: CANDIDATE_TEMPLATES}, status: 'sent', createdAt: {gt: since}},
    select: {id: true},
    orderBy: {id: 'desc'},
    take: CANDIDATE_DAILY,
  });
  return recent.length >= CANDIDATE_DAILY;
}

/** An address under the reserved `.invalid` top-level domain (RFC 2606) never gets mail. */
export const isUndeliverable = (address: string) => address.trim().toLowerCase().endsWith('.invalid');

export async function sendBoardEmail(
  db: PrismaClient,
  requestUrl: string,
  email: BoardEmail,
  settings?: Pick<BoardSettings, 'name' | 'boardMode' | 'ownerCompanyId'>
): Promise<void> {
  // Lowercased: the privacy tool finds log rows by the normalized address.
  const to = String(email.to ?? '').trim().toLowerCase().slice(0, 254);
  // A placeholder that can never receive mail (the site owner's account is `owner-…@owner.invalid`,
  // RFC 2606): not sent, not logged.
  if (isUndeliverable(to)) return;
  let outcome: Outcome;
  // The template's final values (links absolute), kept on the log row while a retry waits.
  let vars: Record<string, string> | null = null;
  // Due at once when queued (OPS-06); otherwise after the first retry delay.
  let retryInMinutes = RETRY_MINUTES[0]!;
  try {
    const template = TEMPLATES[email.template];
    if (!template) outcome = {status: 'failed', error: 'Unknown email template.'};
    else if (!EMAIL.test(to)) outcome = {status: 'failed', error: 'The recipient is not an email address.'};
    else {
      const given = email.vars ?? {};
      const board = settings ?? (await cachedBoardSettings(db));
      const boardName = given.boardName || board.name;
      // The employer area is hidden on a single-company board: its links go to the home page.
      const single = isSingleCompany(board);
      const links = single
        ? Object.fromEntries(Object.entries(given).map(([k, v]) => [k, k.endsWith('Url') && v.startsWith('/dashboard/employer') ? '/' : v]))
        : given;
      vars = {
        ...absoluteLinks({...links, boardName}, new URL(requestUrl).origin),
        ...(email.accountId ? {[ACCOUNT_KEY]: String(email.accountId)} : {}),
        ...(email.applicationId ? {[APPLICATION_KEY]: String(email.applicationId)} : {}),
        [SEND_KEY]: crypto.randomUUID(),
      };
      const apiKey = config.ownerSecret('RESEND_API_KEY');
      // No key yet: tried again once the owner adds it (within the retry window).
      if (!apiKey) outcome = {status: 'skipped', error: 'No mail service: add the RESEND_API_KEY secret.', retry: true};
      else if (email.queue) {
        // The retry run sends it, and checks the daily cap then.
        outcome = {status: 'skipped', error: 'Queued: the email retry run sends it.', retry: true};
        retryInMinutes = 0;
      } else if (await overCandidateLimit(db, email.template, to)) {
        outcome = {status: 'skipped', error: `This address already got ${CANDIDATE_DAILY} candidate emails today.`};
      } else {
        // Counted against the inbox's cap now: a retry of this email doesn't count it again.
        vars[COUNTED_KEY] = '1';
        outcome = await deliver(apiKey, to, renderEmail(template, vars), vars[SEND_KEY]!);
      }
    }
  } catch (err) {
    outcome = {status: 'failed', error: `Could not send: ${redact(String((err as Error)?.message ?? err)).slice(0, 200)}`};
  }
  if (outcome.status === 'failed') console.warn(`board email ${email.template} failed: ${outcome.error}`);
  const retry = Boolean(outcome.retry && vars);
  try {
    await db.emailLog.create({
      data: {
        templateKey: String(email.template).slice(0, 40),
        to,
        status: outcome.status,
        error: outcome.error?.slice(0, 500) ?? null,
        ...(retry ? {vars: vars!, retryAt: new Date(Date.now() + retryInMinutes * MINUTE_MS)} : {}),
      },
      select: {id: true},
    });
  } catch (err) {
    console.warn(`board email ${email.template}: the log row was not written (${errorLabel(err)})`);
  }
}

type DueRow = {id: bigint; templateKey: string; to: string; vars: Prisma.JsonValue};

/**
 * CODE-05: the waiting rows whose recipient account is gone (two queries per batch, never one per row).
 * A row that names its account (`_accountId`) needs that account; any other row to an account email
 * (every template but the candidate ones, which may go to an old guest application's address)
 * needs an account with that address.
 */
async function recipientsGone(db: PrismaClient, rows: DueRow[]): Promise<Set<bigint>> {
  const accountOf = new Map<bigint, number>();
  const byAddress: DueRow[] = [];
  for (const row of rows) {
    const vars = row.vars && typeof row.vars === 'object' && !Array.isArray(row.vars) ? (row.vars as Record<string, unknown>) : {};
    const id = Number(vars[ACCOUNT_KEY]);
    if (Number.isSafeInteger(id) && id > 0) accountOf.set(row.id, id);
    else if (!CANDIDATE_TEMPLATES.includes(row.templateKey)) byAddress.push(row);
  }
  const ids = [...new Set(accountOf.values())];
  const addresses = [...new Set(byAddress.map(r => r.to))];
  const [byId, byEmail] = await Promise.all([
    ids.length ? db.user.findMany({where: {id: {in: ids}}, select: {id: true}}) : [],
    addresses.length ? db.user.findMany({where: {email: {in: addresses}}, select: {email: true}}) : [],
  ]);
  const liveIds = new Set(byId.map(u => u.id));
  const liveEmails = new Set(byEmail.map(u => u.email.toLowerCase()));
  const gone = new Set<bigint>();
  for (const [rowId, id] of accountOf) if (!liveIds.has(id)) gone.add(rowId);
  for (const row of byAddress) if (!liveEmails.has(row.to)) gone.add(row.id);
  return gone;
}

/** OPS-07: retries sent at once (each may wait up to the mail service's 8 s timeout). */
const RETRIES_AT_ONCE = 5;
const RETRY_BATCH = 20;
const RETRY_BUDGET_MS = 40_000;

/**
 * OPS-02: the board emails waiting for another try (`retry_at` due), each claimed with a conditional
 * update so two runs never send one twice. Run every 10 minutes by `board-email-retry`
 * (background.json). A send that works clears the kept values; one that keeps failing is given up
 * after MAX_ATTEMPTS tries, its values cleared too (nothing personal is kept for retries after that).
 * OPS-07: every try of one email carries the same idempotency key; a candidate email not yet counted
 * against its inbox's daily cap is counted (and held back over it) as a direct send is; a few are
 * sent at once, and no row is started after the time budget.
 */
export async function retryBoardEmails(db: PrismaClient, _siteUrl: string, now = new Date()): Promise<{summary: Record<string, number>}> {
  const deadline = Date.now() + RETRY_BUDGET_MS;
  const summary = {emailsResent: 0, emailsStillFailing: 0, emailsGivenUp: 0};
  const retryOne = async (row: DueRow & {attempts: number; retryAt: Date | null}, gone: Set<bigint>) => {
    if (Date.now() >= deadline) return;
    // Claimed: a lease, so a run cut short leaves it for a later one instead of losing it.
    const {count} = await db.emailLog.updateMany({where: {id: row.id, retryAt: row.retryAt}, data: {retryAt: new Date(Date.now() + 5 * MINUTE_MS)}});
    if (!count) return;
    const template = TEMPLATES[row.templateKey as BoardEmailTemplate];
    const vars = row.vars && typeof row.vars === 'object' && !Array.isArray(row.vars) ? {...(row.vars as Record<string, string>)} : null;
    let outcome: Outcome;
    if (!template || !vars) outcome = {status: 'failed', error: 'This email can no longer be sent.'};
    // The account it was for is gone: that person is never emailed again (as the direct sends).
    else if (gone.has(row.id)) outcome = {status: 'skipped', error: 'Not sent: the account it was for is deleted.'};
    else if (isUndeliverable(row.to)) outcome = {status: 'skipped', error: 'Not sent: this address never gets mail.'};
    else {
      const apiKey = config.ownerSecret('RESEND_API_KEY');
      if (!apiKey) outcome = {status: 'skipped', error: 'No mail service: add the RESEND_API_KEY secret.', retry: true};
      else {
        try {
          if (vars[COUNTED_KEY] !== '1' && (await overCandidateLimit(db, row.templateKey, row.to))) {
            outcome = {status: 'skipped', error: `This address already got ${CANDIDATE_DAILY} candidate emails today.`};
          } else {
            vars[COUNTED_KEY] = '1';
            // A row from before keys were kept: one key per log row, the same on its later tries.
            vars[SEND_KEY] ||= `board-email-${row.id}`;
            outcome = await deliver(apiKey, row.to, renderEmail(template, vars), vars[SEND_KEY]!);
          }
        } catch (err) {
          outcome = {status: 'failed', error: `Could not send: ${redact(String((err as Error)?.message ?? err)).slice(0, 200)}`};
        }
      }
    }
    const attempts = row.attempts + 1;
    const again = outcome.status !== 'sent' && outcome.retry && attempts < MAX_ATTEMPTS;
    if (outcome.status === 'sent') summary.emailsResent++;
    else if (again) summary.emailsStillFailing++;
    else summary.emailsGivenUp++;
    const error = outcome.status === 'sent' ? null : again ? outcome.error : `${outcome.error ?? 'Not sent.'} No more tries (${attempts}).`;
    await db.emailLog.update({
      where: {id: row.id},
      data: {
        status: outcome.status,
        error: error?.slice(0, 500) ?? null,
        attempts,
        retryAt: again ? new Date(Date.now() + RETRY_MINUTES[attempts - 1]! * MINUTE_MS) : null,
        // Kept with the key and the cap mark while another try waits; cleared once done.
        vars: again && vars ? vars : Prisma.DbNull,
      },
      select: {id: true},
    });
  };
  for (let batch = 0; batch < 20 && Date.now() < deadline; batch++) {
    const due = await db.emailLog.findMany({
      where: {retryAt: {lte: now}},
      select: {id: true, templateKey: true, to: true, vars: true, attempts: true, retryAt: true},
      orderBy: [{retryAt: 'asc'}, {id: 'asc'}],
      take: RETRY_BATCH,
    });
    if (!due.length) break;
    const gone = await recipientsGone(db, due);
    await eachLimited(due, RETRIES_AT_ONCE, row => retryOne(row, gone));
    if (due.length < RETRY_BATCH) break;
  }
  return {summary};
}

/** Runs `work` on every item, at most `limit` at once. */
async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (next < items.length) await work(items[next++]!);
  });
  await Promise.all(lanes);
}
