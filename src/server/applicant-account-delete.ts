import {createMiddleware} from 'hono/factory';

import type {PrismaClient} from '../generated/prisma/client';
import {config} from '../platform/config';
import {getDb} from '../platform/db';
import {ACCESS_COOKIE, cookieName, readCookie} from '../platform/auth/cookies';
import {verifyAccessToken} from '../platform/auth/jwt';
import {eraseApplicantProfile} from './board/applicant-profile';
import {refreshActiveJobCount} from './board/employer';
import {forgetPublicLists} from './board/public-cache';
import {getBoardSettings} from './board/settings';
import {addressesOf, deleteFiles, eraseApplications} from './board/privacy-erase';

/**
 * Deleting an account deletes what the board keeps about that person. The managed auth kit
 * (src/platform/auth/) deletes the `users` row only, so this runs on `POST /auth/delete-account`,
 * AFTER the kit has answered 200:
 *   - a job seeker (PRIV-04): the applications they sent (with their CVs) and the email log's rows to
 *     every address they used here, then the profile (phone, birth date, address, photo, CV);
 *   - a company (BIZ-03): its live, in-review and unpaid jobs are closed (never an ad that refuses
 *     every applicant), and the company passes to the board, so its applicants stay with someone
 *     who can answer them (the admin's Applicants list); its public page goes (PRIV-06).
 * The files are handed to the nightly purge in the same transaction, and applications or a profile
 * this hook misses (the account is gone, they are not) are swept there too (`sweepOrphanApplications`,
 * `sweepOrphanProfiles`). An application sent at the same moment as the delete never outlives it
 * (DATA-10): the apply statement needs the account row and holds it until it is stored, so it is
 * stored before the account goes (and erased below) or not at all.
 */
export const eraseOnAccountDelete = createMiddleware(async (c, next) => {
  // Who is asking, read BEFORE the kit clears the session.
  const secret = config.jwtSecret;
  const token = readCookie(c.req.header('cookie'), cookieName(ACCESS_COOKIE, c.req.url));
  const verified = c.req.method === 'POST' && secret && token ? await verifyAccessToken(secret, token) : null;
  const userId = verified?.ok ? Number(verified.claims.sub) : NaN;
  // The addresses this person used here, read while the account (and its address changes) still exist.
  let addresses: string[] = [];
  const before = getDb();
  if (before && Number.isSafeInteger(userId)) {
    try {
      const user = await before.user.findUnique({where: {id: userId}, select: {email: true}});
      addresses = await addressesOf(before, userId, user?.email ?? null);
    } catch (err) {
      console.warn(`account delete: addresses not read: ${(err as Error).name}`);
    }
  }
  await next();
  const db = getDb();
  if (c.req.method !== 'POST' || c.res.status !== 200 || !db || !Number.isSafeInteger(userId)) return;
  // The account is already gone: nothing here may turn the kit's 200 into an error.
  const step = async (what: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (err) {
      console.warn(`account delete: ${what} not done: ${(err as Error).name}`);
    }
  };
  await step('applications', async () => {
    const erased = await eraseApplications(db, {applicantUserId: userId}, Date.now() + 15_000);
    if (addresses.length) await db.emailLog.deleteMany({where: {to: {in: addresses}}});
    if (erased.files.length) await deleteFiles(db, c.req.url, erased.files);
  });
  // After the applications, so the profile's CV is no longer shared by one of them.
  // A privacy erase or a second request may have removed the row meanwhile: nothing to do then.
  await step('applicant profile', () => eraseApplicantProfile(db, c.req.url, userId));
  await step('company jobs', () => releaseCompanies(db, userId));
});

/**
 * The companies of a deleted account: their running jobs closed, the companies handed to the board
 * and taken off the public board (PRIV-06: the page shows a person's business name, logo, about and
 * links; staff who take a company over unblock it in Companies). Never the board's own company.
 */
async function releaseCompanies(db: PrismaClient, userId: number): Promise<void> {
  const [companies, settings] = await Promise.all([
    db.company.findMany({where: {ownerUserId: userId}, select: {id: true}, take: 20}),
    getBoardSettings(db),
  ]);
  if (!companies.length) return;
  const ids = companies.map(co => co.id);
  const hide = ids.filter(id => id !== settings.ownerCompanyId);
  await db.$transaction(async tx => {
    await tx.job.updateMany({
      where: {companyId: {in: ids}, status: {in: ['published', 'pending_review', 'pending_payment', 'draft']}},
      data: {status: 'closed', reviewSince: null},
    });
    // Their open checkouts will not be fulfilled: a late payment of one is flagged for a refund.
    await tx.listingOrder.updateMany({where: {companyId: {in: ids}, status: 'pending'}, data: {status: 'failed'}});
    if (hide.length) await tx.company.updateMany({where: {id: {in: hide}, ownerUserId: userId}, data: {isBlocked: true}});
    await tx.company.updateMany({where: {id: {in: ids}, ownerUserId: userId}, data: {ownerUserId: null, ownerSuspended: false}});
  });
  for (const id of ids) await refreshActiveJobCount(db, id);
  await forgetPublicLists();
}
