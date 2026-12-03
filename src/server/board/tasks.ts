import type {PrismaClient} from '../../generated/prisma/client';
import {APPLICATION_RETENTION_DAYS, EMAIL_LOG_RETENTION_DAYS, RESUME_RETENTION_DAYS} from '../../lib/board';
import {fileInUse, sweepOrphanProfiles} from './applicant-profile';
import {SiteKeyMissing} from '../../platform/api';
import {deleteFile} from '../files';
import {sendBoardEmail} from './email';
import {forgetPublicLists} from './public-cache';
import {getBoardSettings, isSingleCompany} from './settings';
import {eraseApplications, sweepOrphanApplications} from './privacy-erase';

/**
 * The board's scheduled work as plain functions: run by the background jobs (src/server/background.ts,
 * schedules in background.json) and by the admin's "Run now" buttons (D). Idempotent, bounded
 * batches: every change is CLAIMED with a conditional update, so two runs at once (a schedule and
 * a button) never both send an email, and a second run finds nothing left to do. Each run stops
 * after a time budget well inside a background job's 60 s; what is left waits for the next run.
 */
export interface TaskResult {
  /** What changed, for the admin's toast and the audit log. */
  summary: Record<string, number>;
}

export const REMINDER_DAYS = 3;
const DAY_MS = 86_400_000;
const BATCH = 50;
const MAX_BATCHES = 20;
const BUDGET_MS = 40_000;
/** The purge's resumes: batches until the time budget (DATA-05), never a fixed count. */
const RESUME_BATCHES_MAX = 400;
/** Storage deletes running at once: fast enough for a backlog, gentle on storage. */
const FILE_DELETES_AT_ONCE = 5;

/** Runs `work` on every item, at most `limit` at once (each Worker request has its own budget). */
async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (next < items.length) await work(items[next++]!);
  });
  await Promise.all(lanes);
}
/** Where an employer renews a listing (the employer area, workstream C). */
const RENEW_PATH = '/dashboard/employer/jobs';

const jobSelect = {id: true, title: true, companyId: true, expiresAt: true, company: {select: {ownerUserId: true}}} as const;
type DueJob = {id: number; title: string; companyId: number; expiresAt: Date | null; company: {ownerUserId: number | null}};

const expiresOn = (d: Date) => d.toLocaleDateString('en-US', {year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC'});

/** The active owners' emails of these jobs' companies, by user id (one query). */
async function ownerEmails(db: PrismaClient, jobs: DueJob[]): Promise<Map<number, string>> {
  const ids = [...new Set(jobs.map(j => j.company.ownerUserId).filter((id): id is number => id !== null))];
  if (!ids.length) return new Map();
  const users = await db.user.findMany({where: {id: {in: ids}, status: 'active'}, select: {id: true, email: true}});
  return new Map(users.map(u => [u.id, u.email]));
}

/** Recounts `companies.active_job_count` (published, unexpired) for these companies. */
async function recountActive(db: PrismaClient, companyIds: Iterable<number>) {
  const ids = [...new Set(companyIds)];
  if (!ids.length) return;
  await db.$executeRaw`
    UPDATE "companies" c SET "active_job_count" = (
      SELECT count(*)::int FROM "jobs" j
      WHERE j."company_id" = c."id" AND j."status" = 'published' AND j."expires_at" > now()
    ), "updated_at" = now()
    WHERE c."id" = ANY(${ids}::int[])`;
}

/**
 * Pages through due jobs; `claim` takes one (false: another run did) and `after` acts on the
 * claimed ones. Claimed rows drop out of the next page.
 */
async function forEachDue(
  find: () => Promise<DueJob[]>,
  claim: (job: DueJob) => Promise<boolean>,
  after: (jobs: DueJob[]) => Promise<void>,
  deadline: number
): Promise<number> {
  let done = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch++) {
    const jobs = await find();
    let claimed = 0;
    // One job at a time, checking the budget before each: a slow email or storage call never
    // leaves a batch claimed (marked expired / reminded) with its emails unsent.
    for (const job of jobs) {
      if (Date.now() >= deadline) return done + claimed;
      if (!(await claim(job))) continue;
      await after([job]);
      claimed++;
    }
    done += claimed;
    if (jobs.length < BATCH || claimed === 0) break;
  }
  return done;
}

/** Expires jobs and featured flags past their date; sends the 3-days-before reminder once. */
export async function runExpiry(db: PrismaClient, requestUrl: string, now = new Date()): Promise<TaskResult> {
  const deadline = Date.now() + BUDGET_MS;
  const settings = await getBoardSettings(db);
  // Renew links lead to the employer area, which a single-company board doesn't have (F39).
  const notify = !isSingleCompany(settings);
  const send = async (jobs: DueJob[], template: 'job-expired' | 'job-expiring') => {
    if (!notify || !jobs.length) return;
    const emails = await ownerEmails(db, jobs);
    for (const job of jobs) {
      const to = job.company.ownerUserId === null ? undefined : emails.get(job.company.ownerUserId);
      if (!to) continue;
      const vars: Record<string, string> = {boardName: settings.name, jobTitle: job.title, renewUrl: RENEW_PATH};
      if (job.expiresAt) vars.expiresOn = expiresOn(job.expiresAt);
      await sendBoardEmail(db, requestUrl, {template, to, vars});
    }
  };

  const expired = await forEachDue(
    () =>
      db.job.findMany({
        where: {status: 'published', expiresAt: {lte: now}},
        select: jobSelect,
        orderBy: [{expiresAt: 'asc'}, {id: 'asc'}],
        take: BATCH,
      }),
    async job =>
      (await db.job.updateMany({where: {id: job.id, status: 'published', expiresAt: {lte: now}}, data: {status: 'expired'}})).count === 1,
    async jobs => {
      await recountActive(db, jobs.map(j => j.companyId));
      await send(jobs, 'job-expired');
    },
    deadline
  );

  // Featured upgrades end on their own date, whatever the listing does, except while the job's
  // clock is stopped for a review (`reviewSince`): approval moves `featuredUntil` on by the time it
  // waited, so the paid featured days are not lost to a slow review (CODE-02).
  const notPaused = {isFeatured: true, featuredUntil: {lte: now}, reviewSince: null};
  let unfeatured = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch++) {
    const due = await db.job.findMany({
      where: notPaused,
      select: {id: true},
      orderBy: {id: 'asc'},
      take: 500,
    });
    if (!due.length) break;
    const {count} = await db.job.updateMany({
      where: {id: {in: due.map(j => j.id)}, ...notPaused},
      data: {isFeatured: false},
    });
    unfeatured += count;
    if (due.length < 500) break;
  }

  const reminded = notify
    ? await forEachDue(
        () =>
          db.job.findMany({
            where: {status: 'published', expiryReminderSentAt: null, expiresAt: {gt: now, lte: new Date(now.getTime() + REMINDER_DAYS * DAY_MS)}},
            select: jobSelect,
            orderBy: [{expiresAt: 'asc'}, {id: 'asc'}],
            take: BATCH,
          }),
        // Claimed even without an owner to email, so the row isn't picked up again every hour.
        async job =>
          // Only the listing period it was found in: a renew in between resets the reminder for the new date.
          (
            await db.job.updateMany({
              where: {id: job.id, status: 'published', expiresAt: job.expiresAt, expiryReminderSentAt: null},
              data: {expiryReminderSentAt: now},
            })
          ).count === 1,
        jobs => send(jobs, 'job-expiring'),
        deadline
      )
    : 0;

  // Jobs left the board or lost their pin: the public lists show it now, not at their TTL.
  if (expired || unfeatured) await forgetPublicLists();
  return {summary: {expired, unfeatured, reminded}};
}

/** Deletes one stored file; true when it is gone (a file already missing counts as gone). */
async function removeFile(requestUrl: string, fileId: string): Promise<boolean> {
  try {
    const res = await deleteFile(requestUrl, fileId);
    return res.ok || res.status === 404;
  } catch (err) {
    if (err instanceof SiteKeyMissing) throw err;
    return false; // not a file id, or storage misbehaved: try again next run
  }
}

/**
 * Deletes resumes past RESUME_RETENTION_DAYS (keeps the application) until its time budget, then
 * applications past APPLICATION_RETENTION_DAYS and email log rows past EMAIL_LOG_RETENTION_DAYS
 * (PRIV-03), sweeps stale uploads and attempts. Runs every hour (background.json), so a backlog
 * (storage down for a while, a burst of applications) is caught up within hours; `resumesBacklog`
 * says one is left after this run.
 */
export async function runPurge(db: PrismaClient, requestUrl: string, now = new Date()): Promise<TaskResult> {
  const deadline = Date.now() + BUDGET_MS;
  const retentionCutoff = new Date(now.getTime() - RESUME_RETENTION_DAYS * DAY_MS);
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const failedApps: number[] = [];
  const failedUploads: number[] = [];
  let resumesPurged = 0;
  let uploadsSwept = 0;
  let profilesSwept = 0;
  let applicationsDeleted = 0;
  let orphanApplicationsDeleted = 0;

  try {
    // 0. Job seeker profiles of deleted accounts (the delete hook missed them): before step 2,
    //    which then deletes any of their files storage refused just now.
    // 0a. Applications of deleted accounts (CODE-03, the same hook's other half): BEFORE the
    //     profiles, so a profile CV they shared is free to go with the profile.
    orphanApplicationsDeleted = (await sweepOrphanApplications(db, deadline)).count;
    profilesSwept = await sweepOrphanProfiles(db, requestUrl, deadline);

    // 1. Resumes past retention: delete the file FIRST, then clear the fields only if they still
    //    point at it (a failed delete is retried next run; a second run finds nothing).
    for (let batch = 0; batch < RESUME_BATCHES_MAX && Date.now() < deadline; batch++) {
      const due = await db.application.findMany({
        where: {createdAt: {lt: retentionCutoff}, resumeFileId: {not: null}, id: {notIn: failedApps}},
        select: {id: true, resumeFileId: true},
        orderBy: [{createdAt: 'asc'}, {id: 'asc'}],
        take: BATCH,
      });
      // A few at once (DATA-05): each is a storage call and three small writes.
      await eachLimited(due, FILE_DELETES_AT_ONCE, async app => {
        if (Date.now() >= deadline) return;
        // A profile CV still used by the profile or a newer application: only this application lets go of it.
        const shared = await fileInUse(db, app.resumeFileId!, {applicationIds: [app.id]});
        if (!shared && !(await removeFile(requestUrl, app.resumeFileId!))) {
          failedApps.push(app.id);
          return;
        }
        const {count} = await db.application.updateMany({
          where: {id: app.id, resumeFileId: app.resumeFileId},
          data: {resumeFileId: null, resumeFileName: null},
        });
        await db.resumeUpload.deleteMany({where: {applicationId: app.id}});
        resumesPurged += count;
      });
      if (due.length < BATCH) break;
    }

    // 1b. Applications past their retention (PRIV-03), with their upload rows; any file they still
    //     held is handed to step 2 below, which deletes it in this same run.
    const appCutoff = new Date(now.getTime() - APPLICATION_RETENTION_DAYS * DAY_MS);
    applicationsDeleted = (await eraseApplications(db, {createdAt: {lt: appCutoff}}, deadline)).count;

    // 2. Uploads never attached to an application, older than a day: the file, then the row.
    for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch++) {
      const stale = await db.resumeUpload.findMany({
        where: {applicationId: null, createdAt: {lt: dayAgo}, id: {notIn: failedUploads}},
        select: {id: true, fileId: true},
        orderBy: [{createdAt: 'asc'}, {id: 'asc'}],
        take: BATCH,
      });
      for (const upload of stale) {
        if (Date.now() >= deadline) break;
        // A profile's photo or CV whose tracking row was left (a confirm cut short): keep the file.
        const used = await db.applicantProfile.findFirst({where: {OR: [{photoFileId: upload.fileId}, {resumeFileId: upload.fileId}]}, select: {userId: true}});
        if (used || (await fileInUse(db, upload.fileId))) {
          await db.resumeUpload.deleteMany({where: {id: upload.id, applicationId: null}});
          continue;
        }
        if (!(await removeFile(requestUrl, upload.fileId))) {
          failedUploads.push(upload.id);
          continue;
        }
        uploadsSwept += (await db.resumeUpload.deleteMany({where: {id: upload.id, applicationId: null}})).count;
      }
      if (stale.length < BATCH) break;
    }
  } catch (err) {
    // No Site Key (a machine without one): no stored files to delete; the rest still runs.
    if (!(err instanceof SiteKeyMissing)) throw err;
  }

  // 3. Rate-limit rows older than a day, in bounded deletes.
  let attemptsSwept = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch++) {
    const n = await db.$executeRaw`
      DELETE FROM "board_attempts" WHERE "id" IN (
        SELECT "id" FROM "board_attempts" WHERE "created_at" < ${dayAgo} ORDER BY "created_at" LIMIT 5000
      )`;
    attemptsSwept += n;
    if (n < 5000) break;
  }

  // 4. The email log past its retention (PRIV-03), in bounded deletes on the created_at index.
  const logCutoff = new Date(now.getTime() - EMAIL_LOG_RETENTION_DAYS * DAY_MS);
  let emailLogsDeleted = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch++) {
    const n = await db.$executeRaw`
      DELETE FROM "email_logs" WHERE "id" IN (
        SELECT "id" FROM "email_logs" WHERE "created_at" < ${logCutoff} ORDER BY "created_at" LIMIT 5000
      )`;
    emailLogsDeleted += n;
    if (n < 5000) break;
  }

  // Resumes still due after this run (beyond the ones storage refused): the next hourly run goes on.
  const left = await db.application.findFirst({
    where: {createdAt: {lt: retentionCutoff}, resumeFileId: {not: null}, id: {notIn: failedApps}},
    select: {id: true},
  });
  const resumesBacklog = left ? 1 : 0;
  if (resumesBacklog) console.warn('[purge] resumes past retention are left for the next run');

  return {
    summary: {
      resumesPurged,
      resumesFailed: failedApps.length,
      resumesBacklog,
      uploadsSwept,
      uploadsFailed: failedUploads.length,
      attemptsSwept,
      profilesSwept,
      applicationsDeleted,
      orphanApplicationsDeleted,
      emailLogsDeleted,
    },
  };
}
