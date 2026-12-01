import type {PrismaClient} from '../../generated/prisma/client';
import {normalizeEmail} from '../../platform/auth';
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
