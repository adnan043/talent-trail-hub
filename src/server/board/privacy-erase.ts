import type {PrismaClient} from '../../generated/prisma/client';
import {normalizeEmail} from '../../platform/auth';
import {APPLICATION_KEY} from './email';
import {deleteStoredFiles, handFilesToPurge} from './manage-shared';

/**
 * Erasing a candidate's data, shared by the admin's privacy tool (manage-privacy.ts) and account
 * deletion (src/server/applicant-account-delete.ts): the applications with their resume files,
 * and the email log's rows to EVERY address the person used here (PRIV-02), not only the current one.
 */
const DELETE_BATCH = 500;
const MAX_DELETE_ROUNDS = 50;
const ADDRESSES_MAX = 50;

/** Deletes these applications (and their upload rows), keeps the jobs' counters; returns their resume files. */
export async function deleteApplications(db: PrismaClient, ids: number[]): Promise<{files: string[]; count: number}> {
  if (!ids.length) return {files: [], count: 0};
  return db.$transaction(async tx => {
    const apps = await tx.application.findMany({where: {id: {in: ids}}, select: {id: true, jobId: true, resumeFileId: true}});
    // Only the files nothing else uses (a profile CV stays while the profile has it).
    const files = await handFilesToPurge(tx as unknown as PrismaClient, apps.map(a => a.id), apps.flatMap(a => (a.resumeFileId ? [a.resumeFileId] : [])));
    const {count} = await tx.application.deleteMany({where: {id: {in: apps.map(a => a.id)}}});
    // PRIV-02: an email about one of them still waiting for a retry (a "new applicant" alert with the
    // person's name) is never sent, and its kept values go now. On the partial `retry_at` index.
    const appIds = apps.map(a => String(a.id));
    if (appIds.length) {
      await tx.$executeRaw`
        UPDATE "email_logs" SET "vars" = NULL, "retry_at" = NULL, "error" = 'Not sent: the application was erased.', "updated_at" = now()
        WHERE "retry_at" IS NOT NULL AND "vars" ->> ${APPLICATION_KEY}::text = ANY(${appIds}::text[])`;
    }
    const perJob = new Map<number, number>();
    for (const a of apps) perJob.set(a.jobId, (perJob.get(a.jobId) ?? 0) + 1);
    if (perJob.size) {
      // Every job's counter in ONE statement (never a query per job), never below zero.
      const jobIds = [...perJob.keys()];
      const counts = jobIds.map(id => perJob.get(id)!);
      await tx.$executeRaw`
        UPDATE "jobs" j SET "application_count" = GREATEST(j."application_count" - d.n, 0)
        FROM unnest(${jobIds}::int[], ${counts}::int[]) AS d(id, n)
        WHERE j."id" = d.id`;
    }
    return {files, count};
  });
}

/**
 * Every application matching `where`, in batches (a long history never builds one huge
 * statement), until `deadline`: a person with even more is finished by running it again.
 */
export async function eraseApplications(
  db: PrismaClient,
  where: NonNullable<Parameters<PrismaClient['application']['findMany']>[0]>['where'],
  deadline: number
): Promise<{files: string[]; count: number}> {
  const result = {files: [] as string[], count: 0};
  for (let round = 0; round < MAX_DELETE_ROUNDS && Date.now() < deadline; round++) {
    const batch = await db.application.findMany({where, select: {id: true}, take: DELETE_BATCH});
    const done = await deleteApplications(db, batch.map(a => a.id));
    result.count += done.count;
    result.files.push(...done.files);
    if (batch.length < DELETE_BATCH) break;
  }
  return result;
}

/**
 * CODE-03: applications sent from an account that no longer exists (`applicant_user_id` has no
 * foreign key): the account-delete hook failed after the account went (a lost connection, the
 * Worker stopped), or missed one. Run by the hourly purge, so deleting an account always erases its
 * applications in the end, with the email log's rows to their addresses (unless an account uses that
 * address now). Bounded batches on the `(applicant_user_id, id)` index; files go to the purge queue.
 */
export async function sweepOrphanApplications(db: PrismaClient, deadline: number): Promise<{files: string[]; count: number}> {
  const result = {files: [] as string[], count: 0};
  for (let round = 0; round < MAX_DELETE_ROUNDS && Date.now() < deadline; round++) {
    const rows = await db.$queryRaw<{id: number; email: string}[]>`
      SELECT a."id", a."email" FROM "applications" a
      WHERE a."applicant_user_id" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = a."applicant_user_id")
      ORDER BY a."applicant_user_id", a."id" LIMIT ${DELETE_BATCH}`;
    if (!rows.length) break;
    const addresses = [...new Set(rows.flatMap(r => normalizeEmail(r.email) ?? []))];
    const inUse = addresses.length ? await db.user.findMany({where: {email: {in: addresses}}, select: {email: true}}) : [];
    const taken = new Set(inUse.map(u => u.email.toLowerCase()));
    const done = await deleteApplications(db, rows.map(r => r.id));
    const free = addresses.filter(a => !taken.has(a));
    if (free.length) await db.emailLog.deleteMany({where: {to: {in: free}}});
    result.count += done.count;
    result.files.push(...done.files);
    if (rows.length < DELETE_BATCH) break;
  }
  return result;
}

/**
 * The (normalized) addresses an account used here: its current one, the ones its applications
 * were sent with, and every address change it confirmed. Read BEFORE its applications are deleted.
 */
export async function addressesOf(db: PrismaClient, userId: number, current: string | null): Promise<string[]> {
  const [apps, changes] = await Promise.all([
    db.application.findMany({where: {applicantUserId: userId}, select: {email: true}, distinct: ['email'], take: ADDRESSES_MAX}),
    db.emailChange.findMany({where: {userId, usedAt: {not: null}}, select: {newEmail: true}, take: ADDRESSES_MAX}),
  ]);
  const all = [current, ...apps.map(a => a.email), ...changes.map(c => c.newEmail)];
  return [...new Set(all.flatMap(a => (a ? [normalizeEmail(a)].filter((e): e is string => Boolean(e)) : [])))];
}

/** Files go once the rows are gone (no application points at a missing file); any left, the nightly purge deletes. */
export async function deleteFiles(db: PrismaClient, requestUrl: string, fileIds: string[]): Promise<number> {
  const left = await deleteStoredFiles(db, requestUrl, fileIds, Date.now() + 20_000);
  if (left) console.warn(`privacy: ${left} resume files left for the nightly purge`);
  return left;
}
