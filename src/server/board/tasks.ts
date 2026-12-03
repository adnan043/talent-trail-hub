import type {Prisma, PrismaClient} from '../../generated/prisma/client';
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
 * OPS-06: claims every due job first, a batch per statement (`claim` answers the ids it took;
 * another run took the rest), until MAX_BATCHES or the claim budget. Claimed rows drop out of the
 * next page. The emails are sent AFTER, a few at once (`sendClaimed`), so a slow mail service never
 * holds a job published past its date.
 */
async function claimDue(
  find: () => Promise<DueJob[]>,
  claim: (jobs: DueJob[]) => Promise<Set<number>>,
  deadline: number
): Promise<DueJob[]> {
  const claimed: DueJob[] = [];
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < deadline; batch++) {
    const jobs = await find();
    if (!jobs.length) break;
    const took = await claim(jobs);
    for (const job of jobs) if (took.has(job.id)) claimed.push(job);
    if (jobs.length < BATCH || took.size === 0) break;
  }
  return claimed;
}

/** The share of the expiry budget spent claiming; the rest sends the emails. */
const CLAIM_BUDGET_MS = 10_000;
/** Emails sent at once by the expiry run (each may wait up to the mail service's 8 s timeout). */
const EMAILS_AT_ONCE = 5;

/** Expires jobs and featured flags past their date; sends the 3-days-before reminder once. */
export async function runExpiry(db: PrismaClient, requestUrl: string, now = new Date()): Promise<TaskResult> {
  const deadline = Date.now() + BUDGET_MS;
  const claimDeadline = Date.now() + CLAIM_BUDGET_MS;
  const settings = await getBoardSettings(db);
  // Renew links lead to the employer area, which a single-company board doesn't have (F39).
  const notify = !isSingleCompany(settings);
  type Mail = {job: DueJob; template: 'job-expired' | 'job-expiring'};
  // Every claimed job's email goes out (OPS-06): a few at once until the budget; any left when it
  // runs out is handed to the email retry run (`queue`), never dropped with its job claimed.
  const sendClaimed = async (mails: Mail[]) => {
    if (!notify || !mails.length) return;
    const emails = await ownerEmails(db, mails.map(m => m.job));
    const due = mails.flatMap(({job, template}) => {
      const to = job.company.ownerUserId === null ? undefined : emails.get(job.company.ownerUserId);
      return to ? [{job, template, to}] : [];
    });
    await eachLimited(due, EMAILS_AT_ONCE, async ({job, template, to}) => {
      const vars: Record<string, string> = {boardName: settings.name, jobTitle: job.title, renewUrl: RENEW_PATH};
      if (job.expiresAt) vars.expiresOn = expiresOn(job.expiresAt);
      await sendBoardEmail(db, requestUrl, {template, to, vars, queue: Date.now() >= deadline}, settings);
    });
  };

  const expiredJobs = await claimDue(
    () =>
      db.job.findMany({
        where: {status: 'published', expiresAt: {lte: now}},
        select: jobSelect,
        orderBy: [{expiresAt: 'asc'}, {id: 'asc'}],
        take: BATCH,
      }),
    async jobs => {
      const took = await db.job.updateManyAndReturn({
        where: {id: {in: jobs.map(j => j.id)}, status: 'published', expiresAt: {lte: now}},
        data: {status: 'expired'},
        select: {id: true},
      });
      return new Set(took.map(j => j.id));
    },
    claimDeadline
  );
  await recountActive(db, expiredJobs.map(j => j.companyId));
  const expired = expiredJobs.length;

  // Featured upgrades end on their own date, whatever the listing does, except while the job's
  // clock is stopped for a review (`reviewSince`): approval moves `featuredUntil` on by the time it
  // waited, so the paid featured days are not lost to a slow review (CODE-02).
  const notPaused = {isFeatured: true, featuredUntil: {lte: now}, reviewSince: null};
  let unfeatured = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < claimDeadline; batch++) {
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

  const remindedJobs = notify
    ? await claimDue(
        () =>
          db.job.findMany({
            where: {status: 'published', expiryReminderSentAt: null, expiresAt: {gt: now, lte: new Date(now.getTime() + REMINDER_DAYS * DAY_MS)}},
            select: jobSelect,
            orderBy: [{expiresAt: 'asc'}, {id: 'asc'}],
            take: BATCH,
          }),
        // Claimed even without an owner to email, so the row isn't picked up again every hour.
        // Only the listing period it was found in: a renew in between resets the reminder for the new date.
        async jobs => {
          const took = await db.job.updateManyAndReturn({
            where: {
              OR: jobs.map(j => ({id: j.id, expiresAt: j.expiresAt})),
              status: 'published',
              expiryReminderSentAt: null,
            },
            data: {expiryReminderSentAt: now},
            select: {id: true},
          });
          return new Set(took.map(j => j.id));
        },
        claimDeadline
      )
    : [];
  const reminded = remindedJobs.length;

  // Jobs left the board or lost their pin: the public lists show it now, not at their TTL.
  if (expired || unfeatured) await forgetPublicLists();
  await sendClaimed([
    ...expiredJobs.map(job => ({job, template: 'job-expired' as const})),
    ...remindedJobs.map(job => ({job, template: 'job-expiring' as const})),
  ]);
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

/** DATA-08: an unpaid checkout older than this is abandoned (a checkout session ends within a day). */
export const ABANDONED_CHECKOUT_DAYS = 7;
/** OPS-08: the scheduled tasks' own activity rows (`task.*`) are kept this long. */
export const TASK_AUDIT_RETENTION_DAYS = 90;
/** The scheduled tasks' audit actions (src/server/background.ts), swept after TASK_AUDIT_RETENTION_DAYS. */
export const TASK_AUDIT_ACTIONS = ['task.expire_jobs', 'task.purge_resumes', 'task.retry_emails'] as const;
/**
 * OPS-08: summary counts that are housekeeping, not news: rate-limit rows swept every hour, emails
 * still waiting, files storage keeps refusing, old task rows swept. A run with only these writes no audit row.
 */
const ROUTINE_COUNTS = new Set(['attemptsSwept', 'emailsStillFailing', 'resumesBacklog', 'resumesFailed', 'uploadsFailed', 'taskAuditsDeleted', 'ownerAlertsWaiting']);
/** Whether a scheduled run did real work worth a row in the activity log. */
export const auditWorthy = (summary: Record<string, number>) => Object.entries(summary).some(([k, n]) => n > 0 && !ROUTINE_COUNTS.has(k));

/** DATA-12: each database-only purge step's own slice of the budget, so none waits on another's backlog. */
const SQL_STEP_MS = 3_000;
/** The profiles of deleted accounts (storage calls): their slice. */
const PROFILE_STEP_MS = 5_000;
/** Kept for stale uploads after the resumes: the resume backlog never takes the whole budget. */
const UPLOAD_RESERVE_MS = 5_000;

/** Runs a bounded delete (`… LIMIT 5000`) again while it filled its batch, until `until`. */
async function bulkDelete(until: number, run: () => Promise<number>): Promise<number> {
  let total = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < until; batch++) {
    const n = await run();
    total += n;
    if (n < 5000) break;
  }
  return total;
}

/**
 * DATA-08: checkouts never finished. Listing orders still `pending` after ABANDONED_CHECKOUT_DAYS are
 * `failed` (a late payment of one is flagged for a refund by the payment hook, as for any failed
 * order); then a `pending_payment` job untouched as long, with no pending or paid order left, is
 * closed. Nothing paid is changed. Bounded batches, each a conditional update.
 */
async function sweepAbandonedCheckouts(db: PrismaClient, now: Date, until: number): Promise<{ordersFailed: number; jobsClosed: number}> {
  const cutoff = new Date(now.getTime() - ABANDONED_CHECKOUT_DAYS * DAY_MS);
  let ordersFailed = 0;
  let jobsClosed = 0;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < until; batch++) {
    const due = await db.listingOrder.findMany({where: {status: 'pending', createdAt: {lt: cutoff}}, select: {id: true}, orderBy: {id: 'asc'}, take: 500});
    if (!due.length) break;
    ordersFailed += (await db.listingOrder.updateMany({where: {id: {in: due.map(o => o.id)}, status: 'pending', createdAt: {lt: cutoff}}, data: {status: 'failed'}})).count;
    if (due.length < 500) break;
  }
  // Untouched for as long: a job re-submitted to a new checkout was updated then (employer.ts).
  // A paid order flagged for a refund (a late payment of a failed checkout, DATA-01 audit 3) is
  // owed back, not paid for: it does not keep the job waiting.
  const abandoned = {
    status: 'pending_payment',
    updatedAt: {lt: cutoff},
    orders: {none: {OR: [{status: 'pending'}, {status: 'paid', refundNeededAt: null}]}},
  } satisfies Prisma.JobWhereInput;
  for (let batch = 0; batch < MAX_BATCHES && Date.now() < until; batch++) {
    const due = await db.job.findMany({where: abandoned, select: {id: true}, orderBy: {id: 'asc'}, take: 500});
    if (!due.length) break;
    jobsClosed += (await db.job.updateMany({where: {id: {in: due.map(j => j.id)}, ...abandoned}, data: {status: 'closed'}})).count;
    if (due.length < 500) break;
  }
  return {ordersFailed, jobsClosed};
}

/**
 * Deletes resumes past RESUME_RETENTION_DAYS (keeps the application), applications past
 * APPLICATION_RETENTION_DAYS and email log rows past EMAIL_LOG_RETENTION_DAYS (PRIV-03), sweeps stale
 * uploads, attempts, abandoned checkouts (DATA-08) and old task audit rows (OPS-08). Runs every hour
 * (background.json). DATA-12: the database-only steps run FIRST, each in its own slice of the budget,
 * and the resume backlog stops before a reserve kept for the uploads, so every step moves each run
 * however big one backlog is; `resumesBacklog` says resumes are left after this run.
 */
export async function runPurge(db: PrismaClient, requestUrl: string, now = new Date()): Promise<TaskResult> {
  const deadline = Date.now() + BUDGET_MS;
  const slice = (ms: number) => Math.min(deadline, Date.now() + ms);
  const retentionCutoff = new Date(now.getTime() - RESUME_RETENTION_DAYS * DAY_MS);
  const dayAgo = new Date(now.getTime() - DAY_MS);
  const failedApps: number[] = [];
  const failedUploads: number[] = [];
  let resumesPurged = 0;
  let uploadsSwept = 0;
  let profilesSwept = 0;

  // 0a. Applications of deleted accounts (CODE-03, the account-delete hook's other half): BEFORE the
  //     profiles, so a profile CV they shared is free to go with the profile. Database only; files
  //     they held are left to step 2 below.
  const orphanApplicationsDeleted = (await sweepOrphanApplications(db, slice(SQL_STEP_MS))).count;

  // 1b. Applications past their retention (PRIV-03), with their upload rows; any file they still
  //     held is handed to step 2 below, which deletes it in this same run.
  const appCutoff = new Date(now.getTime() - APPLICATION_RETENTION_DAYS * DAY_MS);
  const applicationsDeleted = (await eraseApplications(db, {createdAt: {lt: appCutoff}}, slice(SQL_STEP_MS))).count;

  // 3. Rate-limit rows older than a day, in bounded deletes.
  const attemptsSwept = await bulkDelete(
    slice(SQL_STEP_MS),
    () => db.$executeRaw`
      DELETE FROM "board_attempts" WHERE "id" IN (
        SELECT "id" FROM "board_attempts" WHERE "created_at" < ${dayAgo} ORDER BY "created_at" LIMIT 5000
      )`
  );

  // 4. The email log past its retention (PRIV-03), in bounded deletes on the created_at index.
  const logCutoff = new Date(now.getTime() - EMAIL_LOG_RETENTION_DAYS * DAY_MS);
  const emailLogsDeleted = await bulkDelete(
    slice(SQL_STEP_MS),
    () => db.$executeRaw`
      DELETE FROM "email_logs" WHERE "id" IN (
        SELECT "id" FROM "email_logs" WHERE "created_at" < ${logCutoff} ORDER BY "created_at" LIMIT 5000
      )`
  );

  // 5. Checkouts never finished (DATA-08).
  const checkouts = await sweepAbandonedCheckouts(db, now, slice(SQL_STEP_MS));

  // 6. The scheduled tasks' own activity rows past their retention (OPS-08), on the (target_type,
  //    target_id, id) index: oldest first, one action at a time.
  const auditCutoff = new Date(now.getTime() - TASK_AUDIT_RETENTION_DAYS * DAY_MS);
  const auditUntil = slice(SQL_STEP_MS);
  let taskAuditsDeleted = 0;
  for (const action of TASK_AUDIT_ACTIONS) {
    taskAuditsDeleted += await bulkDelete(
      auditUntil,
      () => db.$executeRaw`
        DELETE FROM "audit_events" WHERE "id" IN (
          SELECT "id" FROM "audit_events"
          WHERE "target_type" = 'task' AND "target_id" = ${action} AND "created_at" < ${auditCutoff}
          ORDER BY "id" LIMIT 5000
        )`
    );
  }

  try {
    // 0. Job seeker profiles of deleted accounts (the delete hook missed them): before step 2,
    //    which then deletes any of their files storage refused just now.
    profilesSwept = await sweepOrphanProfiles(db, requestUrl, slice(PROFILE_STEP_MS));

    // 1. Resumes past retention: delete the file FIRST, then clear the fields only if they still
    //    point at it (a failed delete is retried next run; a second run finds nothing). Stops before
    //    the uploads' reserve, and at once when storage refused a whole batch (down: next run).
    const resumesUntil = Math.max(Date.now(), deadline - UPLOAD_RESERVE_MS);
    for (let batch = 0; batch < RESUME_BATCHES_MAX && Date.now() < resumesUntil; batch++) {
      const due = await db.application.findMany({
        where: {createdAt: {lt: retentionCutoff}, resumeFileId: {not: null}, id: {notIn: failedApps}},
        select: {id: true, resumeFileId: true},
        orderBy: [{createdAt: 'asc'}, {id: 'asc'}],
        take: BATCH,
      });
      const failedBefore = failedApps.length;
      let attempted = 0;
      // A few at once (DATA-05): each is a storage call and three small writes.
      await eachLimited(due, FILE_DELETES_AT_ONCE, async app => {
        if (Date.now() >= resumesUntil) return;
        attempted++;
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
      if (attempted > 0 && failedApps.length - failedBefore === attempted) {
        console.warn('[purge] storage refused every resume delete in a batch: the rest waits for the next run');
        break;
      }
    }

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
    // No Site Key (a machine without one): no stored files to delete; the rest already ran.
    if (!(err instanceof SiteKeyMissing)) throw err;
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
      checkoutsAbandoned: checkouts.ordersFailed,
      abandonedJobsClosed: checkouts.jobsClosed,
      taskAuditsDeleted,
    },
  };
}
