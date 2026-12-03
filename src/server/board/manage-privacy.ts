import {Hono} from 'hono';
import {validator} from 'hono/validator';

import type {PrismaClient} from '../../generated/prisma/client';
import type {PrivacyDeleted, PrivacyLookup, TaskRun} from '../../lib/types-manage';
import {audit, normalizeEmail} from '../../platform/auth';
import {SiteKeyMissing} from '../../platform/api';
import {config} from '../../platform/config';
import {problem, requireAuth, requirePermission, withDb, withViewer} from '../../platform/guards';
import {PERMISSIONS} from '../permissions';
import {actorOf, asObject, idParam, invalid, queueFilesForPurge} from './manage-shared';
import {addressesOf, deleteApplications, deleteFiles, eraseApplications} from './privacy-erase';
import {runPurge} from './tasks';

/**
 * F36 privacy tool: look up an email (POSTed, never in a URL), see what the board keeps for it,
 * delete all of it or one application. Applications with their resume files and resume upload
 * rows, the email log's rows to that address (and, for an account, to every address it used here:
 * an older one it changed from, the ones it applied with; PRIV-02), and the job seeker profile of the account with that
 * address (its details, photo and CV; the account itself stays, as a plain account that can set up
 * a profile again). Jobs, companies, users and orders stay.
 * The audit log never holds the address: a salted hash (HMAC with the site's secret) lets a later
 * request be matched to this one.
 */
const ITEMS = 100;
const encoder = new TextEncoder();

export async function emailAuditHash(email: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(`privacy-email:${config.jwtSecret ?? ''}`), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(email));
  return [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 64);
}

const emailBody = validator('json', (value, c) => {
  const v = asObject(value);
  const email = normalizeEmail(v.email);
  if (!email) {
    return invalid(c, {email: 'Enter the full email address, like name@example.com.'});
  }
  const applicationId = idParam(typeof v.applicationId === 'number' ? String(v.applicationId) : typeof v.applicationId === 'string' ? v.applicationId : '');
  return {email, applicationId};
});

/** The job seeker profile of the account with this (normalized) address, if any. */
async function profileOf(db: PrismaClient, email: string) {
  const user = await db.user.findUnique({where: {email}, select: {id: true}});
  return user ? db.applicantProfile.findUnique({where: {userId: user.id}, select: {userId: true, photoFileId: true, resumeFileId: true}}) : null;
}

/**
 * What belongs to this address: the applications sent with it, and those sent from the account that
 * now has it (under an older address it has since changed); the email log's rows to it, and to every
 * other address that account used here.
 */
async function scopeOf(db: PrismaClient, email: string) {
  const user = await db.user.findUnique({where: {email}, select: {id: true}});
  if (!user) return {applications: {email}, addresses: [email]};
  return {applications: {OR: [{email}, {applicantUserId: user.id}]}, addresses: await addressesOf(db, user.id, email)};
}

const applicationsWhere = async (db: PrismaClient, email: string) => (await scopeOf(db, email)).applications;

const guard = [withViewer, requireAuth, requirePermission(PERMISSIONS.PRIVACY_MANAGE), withDb] as const;

export const managePrivacyRoutes = new Hono()
  .post('/lookup', emailBody, ...guard, async c => {
    const {email} = c.req.valid('json');
    const db = c.var.db;
    const scope = await scopeOf(db, email);
    const [rows, logs, profile] = await Promise.all([
      db.application.findMany({
        where: scope.applications,
        select: {id: true, createdAt: true, resumeFileId: true, job: {select: {title: true, company: {select: {name: true}}}}},
        orderBy: {id: 'desc'},
        take: ITEMS + 1,
      }),
      db.emailLog.findMany({where: {to: {in: scope.addresses}}, select: {id: true}, orderBy: {id: 'desc'}, take: ITEMS + 1}),
      profileOf(db, email),
    ]);
    const items = rows.slice(0, ITEMS).map(a => ({
      id: a.id,
      jobTitle: a.job.title,
      companyName: a.job.company.name,
      createdAt: a.createdAt.toISOString(),
      hasResume: a.resumeFileId !== null,
    }));
    const body: PrivacyLookup = {
      applications: items.length,
      resumeFiles: items.filter(i => i.hasResume).length,
      emailLogs: Math.min(logs.length, ITEMS),
      profile: profile !== null,
      items,
      more: rows.length > ITEMS || logs.length > ITEMS,
    };
    // A lookup shows personal data: it leaves a trace, as a delete does (the address only as a keyed hash).
    await audit(c.var.db, {
      ...(await actorOf(c)),
      action: 'privacy_email_lookup',
      target: ['email', await emailAuditHash(email)],
      meta: {applications: body.applications, emailLogs: body.emailLogs},
    });
    return c.json(body);
  })

  .post('/delete', emailBody, ...guard, async c => {
    const {email} = c.req.valid('json');
    const db = c.var.db;
    const result: PrivacyDeleted = {applications: 0, resumeFiles: 0, emailLogs: 0, profiles: 0};
    // The addresses BEFORE the applications go (their addresses are among them). In batches, bounded
    // in time: a person with even more rows is finished by running it again (the lookup shows what is left).
    const scope = await scopeOf(db, email);
    const erased = await eraseApplications(db, scope.applications, Date.now() + 20_000);
    result.applications = erased.count;
    const files = [...erased.files];
    result.emailLogs = (await db.emailLog.deleteMany({where: {to: {in: scope.addresses}}})).count;
    // The job seeker profile, after the applications (so its CV is no longer shared by them).
    const profile = await profileOf(db, email);
    if (profile) {
      const own = await db.$transaction(async tx => {
        const t = tx as unknown as PrismaClient;
        const {count} = await t.applicantProfile.deleteMany({where: {userId: profile.userId}});
        if (!count) return [];
        result.profiles = count;
        // The photo always; the CV unless an application still points at it (a later one, say).
        const cv = profile.resumeFileId && !(await t.application.findFirst({where: {resumeFileId: profile.resumeFileId}, select: {id: true}})) ? [profile.resumeFileId] : [];
        const gone = [...(profile.photoFileId ? [profile.photoFileId] : []), ...cv];
        await queueFilesForPurge(t, gone);
        return gone;
      });
      files.push(...own);
    }
    result.resumeFiles = files.length;
    await audit(db, {
      ...(await actorOf(c)),
      action: 'privacy_email_deleted',
      target: ['email', await emailAuditHash(email)],
      meta: {applications: result.applications, resumeFiles: result.resumeFiles, emailLogs: result.emailLogs, profiles: result.profiles},
    });
    const filesLeft = await deleteFiles(db, c.req.url, files);
    return c.json({deleted: result, filesLeft});
  })

  .post('/delete-application', emailBody, ...guard, async c => {
    const {email, applicationId} = c.req.valid('json');
    if (!applicationId) return invalid(c, {applicationId: 'Pick an application.'});
    const db = c.var.db;
    // The email must match: a stale or guessed id never removes someone else's application.
    const app = await db.application.findFirst({where: {id: applicationId, ...(await applicationsWhere(db, email))}, select: {id: true, jobId: true}});
    if (!app) return c.json(problem('not_found', 'No such application for this email.'), 404);
    const done = await deleteApplications(db, [app.id]);
    await audit(db, {
      ...(await actorOf(c)),
      action: 'privacy_application_deleted',
      target: ['email', await emailAuditHash(email)],
      meta: {jobId: app.jobId, resumeFile: done.files.length > 0},
    });
    const filesLeft = await deleteFiles(db, c.req.url, done.files);
    return c.json({ok: true, filesLeft});
  })

  .post('/run-purge', ...guard, async c => {
    let result;
    try {
      result = await runPurge(c.var.db, c.req.url);
    } catch (err) {
      if (!(err instanceof SiteKeyMissing)) throw err;
      return c.json(problem('platform_unavailable', 'Resumes are stored on the platform, which this copy of the site cannot reach (no Site Key).'), 503);
    }
    await audit(c.var.db, {...(await actorOf(c)), action: 'purge_run', meta: result.summary});
    const body: TaskRun = {summary: result.summary, message: purgeMessage(result.summary)};
    return c.json(body);
  });

/** Plain words for the toast: only what happened, failures last; all zeros reads as "nothing to clean up". */
function purgeMessage(s: Record<string, number>): string {
  const n = (v: number, one: string, many: string) => `${v} ${v === 1 ? one : many}`;
  const done: string[] = [];
  if (s.resumesPurged) done.push(n(s.resumesPurged, 'old resume deleted', 'old resumes deleted'));
  if (s.uploadsSwept) done.push(n(s.uploadsSwept, 'unused upload removed', 'unused uploads removed'));
  if (s.applicationsDeleted) done.push(n(s.applicationsDeleted, 'application past its retention deleted', 'applications past their retention deleted'));
  if (s.emailLogsDeleted) done.push(n(s.emailLogsDeleted, 'old email log row deleted', 'old email log rows deleted'));
  if (s.orphanApplicationsDeleted) done.push(n(s.orphanApplicationsDeleted, 'application of a deleted account removed', 'applications of deleted accounts removed'));
  if (s.profilesSwept) done.push(n(s.profilesSwept, 'profile of a deleted account removed', 'profiles of deleted accounts removed'));
  if (s.checkoutsAbandoned) done.push(n(s.checkoutsAbandoned, 'abandoned checkout closed', 'abandoned checkouts closed'));
  if (s.abandonedJobsClosed) done.push(n(s.abandonedJobsClosed, 'unpaid job closed', 'unpaid jobs closed'));
  if (s.attemptsSwept) done.push(n(s.attemptsSwept, 'old rate-limit record cleared', 'old rate-limit records cleared'));
  const failed = (s.resumesFailed ?? 0) + (s.uploadsFailed ?? 0);
  let msg = done.length ? `Clean-up done: ${done.join(', ')}.` : 'Clean-up done: nothing was due.';
  if (failed) msg += ` ${n(failed, 'file', 'files')} could not be deleted; the next run will try again.`;
  if (s.resumesBacklog) msg += ' More old resumes are waiting: the hourly run goes on with them.';
  return msg;
}
