import {audit} from '../platform/auth';
import {defineBackground, DontRetry} from '../platform/background';
import {config} from '../platform/config';
import {getDb} from '../platform/db';
import {retryBoardEmails} from './board/email';
import {auditWorthy, runExpiry, runPurge, type TaskResult} from './board/tasks';
import {noteTaskFailure} from './owner-alerts';

/**
 * This site's BACKGROUND JOBS: one handler per list (docs/agent/background-jobs.md).
 *
 *   send:      sendJob(c.req.url, 'booking-reminders', {bookingId}, {at, key: `remind-${id}`, label})
 *   schedule:  background.json  {"schedules": {"daily-summary": {"every": "day", "at": "07:00", "tz": "Europe/London"}}}
 *
 * A handler gets the job's data (JSON) and returns when done. Throw to try again later;
 * throw `DontRetry` (from ../platform/background) when trying again cannot help. It may run more
 * than once: make it safe to repeat. Load what you need by id from the Site Database here; never
 * put a whole record (or a secret) in the data.
 *
 * The board's schedules (background.json): `board-expiry` hourly (jobs and featured flags past
 * their date, the 3-days-before reminder), `board-purge` hourly (resumes, applications and
 * email log rows past their retention periods, stale uploads, old rate-limit rows), `board-email-retry`
 * every 10 minutes (board emails that failed for a reason that may pass, src/server/board/email.ts). Both are idempotent (src/server/board/tasks.ts).
 */

/** A job has no visitor request: links in emails and platform calls use the site's own address. */
function siteUrl(): string {
  if (!config.siteUrl) throw new DontRetry('The site address (SITE_URL) is not set.');
  return config.siteUrl;
}

async function runTask(action: string, task: typeof runExpiry): Promise<TaskResult> {
  const db = getDb();
  if (!db) throw new Error('The Site Database is off.'); // tried again later
  let result: TaskResult;
  try {
    result = await task(db, siteUrl());
  } catch (err) {
    // Recorded, and the owner is emailed when the task keeps failing (OPS-05); then rethrown so
    // the platform tries the job again.
    await noteTaskFailure(db, action, err);
    throw err;
  }
  // Only runs that did real work (OPS-08): a run that only swept rate-limit rows or found emails
  // still waiting is housekeeping, and would fill the activity log every hour. Old task rows are
  // deleted by the purge (TASK_AUDIT_RETENTION_DAYS).
  if (auditWorthy(result.summary)) {
    await audit(db, {actorUserId: null, action, target: ['task', action], meta: {...result.summary, source: 'schedule'}});
  }
  return result;
}

export const background = defineBackground({
  'board-expiry': () => runTask('task.expire_jobs', runExpiry),
  'board-purge': () => runTask('task.purge_resumes', runPurge),
  'board-email-retry': () => runTask('task.retry_emails', retryBoardEmails),
});
