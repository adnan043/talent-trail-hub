import {createMiddleware} from 'hono/factory';

import type {PrismaClient} from '../generated/prisma/client';
import {getDb} from '../platform/db';
import {forgetPublicLists} from './board/public-cache';
import {getBoardSettings} from './board/settings';

/**
 * BIZ-03: a suspended employer's company leaves the public board (its page, its jobs, the
 * directory, search: every public read checks `companies.is_blocked`), since its jobs take no
 * applications while the account is suspended (`ownerInactive`). Reactivating the account brings
 * it back. The company is blocked with `owner_suspended` set, so only a block made HERE is undone
 * on reactivation; an admin's own block stays (and their block / unblock clears the flag).
 *
 * Mounted on `PATCH /admin/users/:id` (the managed auth kit, src/platform/auth/admin.ts, changes
 * `users.status` only). It runs after the kit has answered 200 and reads the status the account
 * has NOW. The board's own company (single-company mode) is never blocked.
 */
export const syncCompaniesWithOwnerStatus = createMiddleware(async (c, next) => {
  await next();
  if (c.req.method !== 'PATCH' || c.res.status !== 200) return;
  const id = Number(c.req.param('id'));
  const db = getDb();
  if (!db || !Number.isSafeInteger(id) || id <= 0) return;
  try {
    await applyOwnerStatus(db, id);
  } catch (err) {
    // The status change itself is done: never turn the kit's 200 into an error.
    console.warn(`owner status: companies not updated: ${(err as Error).name}`);
  }
});

/** Blocks (suspended) or unblocks (active again) the companies this account owns; true when any changed. */
export async function applyOwnerStatus(db: PrismaClient, userId: number): Promise<boolean> {
  const [user, settings] = await Promise.all([db.user.findUnique({where: {id: userId}, select: {status: true}}), getBoardSettings(db)]);
  if (!user) return false;
  const boardCompany = settings.ownerCompanyId ?? -1;
  const {count} =
    user.status === 'suspended'
      ? await db.company.updateMany({
          where: {ownerUserId: userId, isBlocked: false, id: {not: boardCompany}},
          data: {isBlocked: true, ownerSuspended: true},
        })
      : user.status === 'active'
        ? await db.company.updateMany({where: {ownerUserId: userId, ownerSuspended: true}, data: {isBlocked: false, ownerSuspended: false}})
        : {count: 0};
  if (count) await forgetPublicLists();
  return count > 0;
}
