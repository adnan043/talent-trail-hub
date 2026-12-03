import {type Context, Hono} from 'hono';
import {createMiddleware} from 'hono/factory';
import {validator} from 'hono/validator';

import type {Prisma, PrismaClient} from '../../generated/prisma/client';
import {APPLICATION_STATUSES, type ApplicationStatus, LIMITS} from '../../lib/board';
import type {Viewer} from '../../lib/types';
import type {ApplicantProfileForEmployer} from '../../lib/types-profile';
import {SiteKeyMissing} from '../../platform/api';
import {audit} from '../../platform/auth';
import {fileUrl} from '../files';
import {can, problem, requireAuth, requirePermission, withDb, withViewer} from '../../platform/guards';
import {
  adminApplicationSelect,
  applicantScope,
  csvHeader,
  csvLines,
  applicationSelect,
  attachment,
  idOf,
  isResumeExpired,
  jobWhereOf,
  staffJobWhere,
  staffScope,
  STATUS_TEMPLATES,
  toApplicantRow,
} from '../board/applicants';
import {after} from '../board/after';
import {sendBoardEmail} from '../board/email';
import {ipHashOf} from '../board/ip';
import {cachedBoardSettings} from '../board/brand';
import {PERMISSIONS} from '../permissions';

/**
 * F16 / F39 applicants (under `/site-api/applications`). The employer reaches their own company's
 * applicants (marketplace mode only); holders of `site:applicant:read` reach the board's own jobs'
 * applicants (`staffJobWhere`), never another company's.
 *
 *   GET   /jobs/:id/applicants[/export]   one job's applicants (keyset page) or its CSV
 *   GET   /all[/export], /all/jobs        the admin's list of the board's own applicants, its CSV, job filter
 *   PATCH /:id                            status and private notes
 *   POST  /:id/resume-link                a 10-minute download link (410 once past retention)
 *   GET   /:id/profile                    the applicant's job seeker profile (signed-in applications only)
 *   GET   /:id/photo                      the applicant's photo (a redirect to a 5-minute link)
 */
type Env = {Variables: {viewer: Viewer; db: PrismaClient}};
const PAGE = LIMITS.pageSize;
/** CSV exports: the newest 5,000, streamed in keyset batches of 500 (one batch in memory at a time). */
const EXPORT_MAX = 5000;
const EXPORT_BATCH = 500;
const LINK_SECONDS = 600;

const notFound = (c: Context) => c.json(problem('not_found', 'No such job or applicant.'), 404);
const expired = (c: Context) =>
  c.json(problem('resume_expired', 'This resume was deleted after 180 days, as the privacy policy says.'), 410);

const statusOf = (v: unknown): ApplicationStatus | '' =>
  typeof v === 'string' && (APPLICATION_STATUSES as readonly string[]).includes(v) ? (v as ApplicationStatus) : '';

const listQuery = validator('query', v => ({
  status: statusOf(v.status),
  before: idOf(typeof v.before === 'string' ? v.before : undefined),
  job: idOf(typeof v.job === 'string' ? v.job : undefined),
}));

const patchBody = validator('json', (value, c) => {
  const v = (value ?? {}) as Record<string, unknown>;
  const status = v.status === undefined ? undefined : statusOf(v.status);
  if (status === '') return c.json({...problem('invalid_input', 'Pick a status.'), fields: {status: 'Pick a status.'}}, 422);
  let notes: string | undefined;
  if (v.notes !== undefined) {
    if (typeof v.notes !== 'string' || v.notes.trim().length > LIMITS.employerNotes) {
      const message = `Notes can be at most ${LIMITS.employerNotes} characters.`;
      return c.json({...problem('invalid_input', message), fields: {notes: message}}, 422);
    }
    notes = v.notes.trim();
  }
  if (status === undefined && notes === undefined) return c.json(problem('invalid_input', 'Nothing to change.'), 422);
  return {status, notes};
});

/**
 * The newest EXPORT_MAX applications matching `where`, as a CSV STREAM (DATA-06): one keyset batch
 * is read and written at a time, so the Worker never holds the whole file. Whether there are more
 * than EXPORT_MAX is known first (one probe on the same index: the id past the last one exported),
 * so the answer can say so in its headers (the dashboard tells the person to filter for the rest).
 * `onDone` gets the number of rows once the last batch is written (the audit row).
 */
async function exportCsv(
  c: Context,
  db: PrismaClient,
  where: Prisma.ApplicationWhereInput,
  withJob: boolean,
  name: string,
  onDone: (count: number) => Promise<void>
) {
  const past = await db.application.findMany({where, select: {id: true}, orderBy: {id: 'desc'}, skip: EXPORT_MAX, take: 1});
  const encoder = new TextEncoder();
  let before: number | undefined;
  let count = 0;
  let started = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!started) {
          started = true;
          controller.enqueue(encoder.encode(csvHeader(withJob)));
          return;
        }
        const take = Math.min(EXPORT_BATCH, EXPORT_MAX - count);
        const rows = take > 0
          ? await db.application.findMany({
              where: {...where, ...(before ? {id: {lt: before}} : {})},
              select: adminApplicationSelect,
              orderBy: {id: 'desc'},
              take,
            })
          : [];
        if (rows.length) {
          controller.enqueue(encoder.encode(csvLines(rows.map(r => toApplicantRow(r)), withJob)));
          count += rows.length;
          before = rows.at(-1)!.id;
        }
        if (rows.length < take || rows.length === 0 || count >= EXPORT_MAX) {
          // Audited BEFORE the stream ends: once it is closed the Worker may stop.
          await onDone(count).catch(err => console.warn(`applicants export: not audited (${(err as Error).name})`));
          controller.close();
        }
      } catch (err) {
        controller.error(err);
      }
    },
  });
  return c.body(stream, 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': attachment(name),
    ...(past.length ? {'X-Export-Truncated': 'true', 'X-Export-Limit': String(EXPORT_MAX)} : {}),
  });
}

/**
 * The employer (company) scope needs a confirmed email, as the `/employer` area does
 * (`requireVerified`); holders of `site:applicant:read` pass as before.
 */
const verifiedUnlessStaff = createMiddleware<Env>(async (c, next) => {
  if (!c.var.viewer.emailVerified && !(await can(c as never, PERMISSIONS.APPLICANT_READ_ALL))) {
    return c.json(problem('email_unverified', 'Confirm your email address first.'), 403);
  }
  await next();
});

/** The application `id`, only when its job is in the viewer's scope. */
async function findInScope(c: Context<Env>, id: number | null, access: 'read' | 'write' = 'read') {
  const where = jobWhereOf(await applicantScope(c, access));
  if (!id || !where) return null;
  return c.var.db.application.findFirst({where: {id, job: where}, select: applicationSelect});
}

export const applicantRoutes = new Hono<Env>()
  .get('/jobs/:id/applicants', listQuery, withViewer, requireAuth, verifiedUnlessStaff, withDb, async c => {
    const where = jobWhereOf(await applicantScope(c));
    const jobId = idOf(c.req.param('id'));
    if (!where || !jobId) return notFound(c);
    const {status, before} = c.req.valid('query');
    // One parallel trip: the job in scope, and its applicants (never answered unless the job is in scope).
    const [job, rows] = await Promise.all([
      c.var.db.job.findFirst({
        where: {...where, id: jobId},
        select: {id: true, title: true, slug: true, status: true, applicationCount: true},
      }),
      c.var.db.application.findMany({
        where: {jobId, ...(status ? {status} : {}), ...(before ? {id: {lt: before}} : {})},
        select: applicationSelect,
        orderBy: {id: 'desc'},
        take: PAGE + 1,
      }),
    ]);
    if (!job) return notFound(c);
    const items = rows.slice(0, PAGE).map(r => toApplicantRow(r));
    return c.json({job, items, nextBefore: rows.length > PAGE ? items.at(-1)!.id : null});
  })

  .get('/jobs/:id/applicants/export', listQuery, withViewer, requireAuth, verifiedUnlessStaff, withDb, async c => {
    const where = jobWhereOf(await applicantScope(c));
    const jobId = idOf(c.req.param('id'));
    if (!where || !jobId) return notFound(c);
    const job = await c.var.db.job.findFirst({where: {...where, id: jobId}, select: {id: true, slug: true}});
    if (!job) return notFound(c);
    const {status} = c.req.valid('query');
    const db = c.var.db;
    const actorUserId = c.var.viewer.id;
    return exportCsv(c, db, {jobId, ...(status ? {status} : {})}, false, `applicants-${job.slug.slice(0, 60)}.csv`, count =>
      audit(db, {actorUserId, action: 'applicants_exported', target: ['job', job.id], meta: {count}})
    );
  })

  .get('/all', listQuery, withViewer, requireAuth, requirePermission(PERMISSIONS.APPLICANT_READ_ALL), withDb, async c => {
    const {status, before, job} = c.req.valid('query');
    const scope = await staffScope(c.var.db, await cachedBoardSettings(c.var.db));
    const rows = await c.var.db.application.findMany({
      where: {AND: [scope, job ? {jobId: job} : {}], ...(status ? {status} : {}), ...(before ? {id: {lt: before}} : {})},
      select: adminApplicationSelect,
      orderBy: {id: 'desc'},
      take: PAGE + 1,
    });
    const items = rows.slice(0, PAGE).map(r => toApplicantRow(r));
    return c.json({items, nextBefore: rows.length > PAGE ? items.at(-1)!.id : null});
  })

  .get('/all/export', listQuery, withViewer, requireAuth, requirePermission(PERMISSIONS.APPLICANT_READ_ALL), withDb, async c => {
    const {status, job} = c.req.valid('query');
    const scope = await staffScope(c.var.db, await cachedBoardSettings(c.var.db));
    const db = c.var.db;
    const actorUserId = c.var.viewer.id;
    return exportCsv(c, db, {AND: [scope, job ? {jobId: job} : {}], ...(status ? {status} : {})}, true, 'applicants.csv', count =>
      audit(db, {actorUserId, action: 'applicants_exported', ...(job ? {target: ['job', job] as [string, number]} : {}), meta: {count}})
    );
  })

  .get('/all/jobs', withViewer, requireAuth, requirePermission(PERMISSIONS.APPLICANT_READ_ALL), withDb, async c => {
    const jobs = await c.var.db.job.findMany({
      where: {...staffJobWhere(await cachedBoardSettings(c.var.db)), applicationCount: {gt: 0}},
      select: {id: true, title: true, applicationCount: true, company: {select: {name: true}}},
      orderBy: {id: 'desc'},
      take: 100,
    });
    return c.json({jobs: jobs.map(j => ({id: j.id, title: j.title, company: j.company.name, applicationCount: j.applicationCount}))});
  })

  .patch('/:id', patchBody, withViewer, requireAuth, verifiedUnlessStaff, withDb, async c => {
    const db = c.var.db;
    const found = await findInScope(c, idOf(c.req.param('id')), 'write');
    if (!found) return notFound(c);
    const {status, notes} = c.req.valid('json');
    // ONE write for status and notes. A repeat or a concurrent change still emails once (below).
    const changed = status !== undefined && status !== found.status;
    const row = await db.application.update({
      where: {id: found.id},
      data: {...(status ? {status} : {}), ...(notes !== undefined ? {employerNotes: notes || null} : {})},
      select: applicationSelect,
    });
    const template = changed && status && status in STATUS_TEMPLATES ? STATUS_TEMPLATES[status as keyof typeof STATUS_TEMPLATES] : null;
    // The candidate hears each outcome at most ONCE per application: shortlisted (`status_emailed_at`),
    // approved (`approved_emailed_at`) and rejected (`rejected_emailed_at`). Moving back and forth
    // never sends a second one.
    const mark = status === 'rejected' ? 'rejectedEmailedAt' : status === 'approved' ? 'approvedEmailedAt' : 'statusEmailedAt';
    if (template && (await db.application.updateMany({where: {id: found.id, [mark]: null}, data: {[mark]: new Date()}})).count === 1) {
      // The candidate's email after the answer: the employer never waits for the mail service.
      const requestUrl = c.req.url;
      after(c, `applicant ${status} email for application ${found.id}`, async () => {
        const [job, settings, account] = await Promise.all([
          db.job.findUnique({where: {id: found.jobId}, select: {title: true, company: {select: {name: true}}}}),
          cachedBoardSettings(db),
          // The account's CURRENT address: it may have changed since they applied.
          found.applicantUserId ? db.user.findUnique({where: {id: found.applicantUserId}, select: {email: true}}) : null,
        ]);
        // Sent from an account that has since been deleted: that person is never emailed again (PRIV-04).
        if (found.applicantUserId && !account) return;
        const to = account?.email ?? found.email;
        if (!job || !to) return;
        await sendBoardEmail(db, requestUrl, {
          template,
          to,
          vars: {boardName: settings.name, jobTitle: job.title, companyName: job.company.name},
          accountId: found.applicantUserId,
          applicationId: found.id,
        });
      });
    }
    return c.json({applicant: toApplicantRow(row)});
  })

  .post('/:id/resume-link', withViewer, requireAuth, verifiedUnlessStaff, withDb, async c => {
    const db = c.var.db;
    const scope = await applicantScope(c);
    const id = idOf(c.req.param('id'));
    const where = jobWhereOf(scope);
    if (!id || !where) return notFound(c);
    const found = await db.application.findFirst({
      where: {id, job: where},
      select: {id: true, resumeFileId: true, createdAt: true, job: {select: {companyId: true, company: {select: {ownerUserId: true}}}}},
    });
    if (!found) return notFound(c);
    // F36 retention guard: refused even before the purge has deleted the file.
    if (isResumeExpired(found.createdAt)) return expired(c);
    if (!found.resumeFileId) return c.json(problem('no_resume', 'This application has no resume file.'), 404);
    let link;
    try {
      link = await fileUrl(c.req.url, found.resumeFileId, {expiresIn: LINK_SECONDS, download: true});
    } catch (err) {
      if (!(err instanceof SiteKeyMissing)) throw err;
      link = {ok: false as const, status: 503, code: 'E_STORAGE_UNAVAILABLE', message: 'Resume downloads are not available on this machine.'};
    }
    if (!link.ok) return c.json(problem(link.code, link.message), link.status === 404 ? 404 : 503);
    // Every resume download is logged, the employer's own and staff's (`meta.staff`).
    await audit(db, {
      actorUserId: c.var.viewer.id,
      action: 'resume_downloaded',
      target: ['application', found.id],
      ipHash: await ipHashOf(c),
      meta: {staff: scope.kind === 'staff' && found.job.company.ownerUserId !== c.var.viewer.id},
    });
    return c.json({url: link.data.url, expiresAt: link.data.expiresAt});
  })

  // The profile the candidate applied with, as it is now (null for the older guest applications and
  // once the application is past the retention period).
  .get('/:id/profile', withViewer, requireAuth, verifiedUnlessStaff, withDb, async c => {
    const profile = await profileInScope(c);
    if (profile === undefined) return notFound(c);
    c.header('Cache-Control', 'private, no-store');
    if (!profile) return c.json({profile: null});
    const {photoFileId, resumeFileId: _cv, ...details} = profile;
    return c.json({
      profile: {
        ...details,
        dateOfBirth: details.dateOfBirth ? details.dateOfBirth.toISOString().slice(0, 10) : null,
        hasPhoto: photoFileId !== null,
      } satisfies ApplicantProfileForEmployer,
    });
  })

  .get('/:id/photo', withViewer, requireAuth, verifiedUnlessStaff, withDb, async c => {
    const profile = await profileInScope(c);
    if (!profile?.photoFileId) return notFound(c);
    const link = await fileUrl(c.req.url, profile.photoFileId, {expiresIn: 300}).catch(() => null);
    if (!link?.ok) return c.json(problem('storage_unavailable', 'The photo cannot be shown right now.'), 503);
    c.header('Cache-Control', 'private, no-store');
    return c.redirect(link.data.url, 302);
  });

/**
 * The applicant's profile when application `:id` is in the viewer's scope: undefined when it is not
 * (404), null for an application made without an account, or one past the retention period (the
 * birth date, address and photo are kept from the employer as long as the CV is, never longer).
 */
async function profileInScope(c: Context<Env>) {
  const id = idOf(c.req.param('id'));
  const where = jobWhereOf(await applicantScope(c));
  if (!id || !where) return undefined;
  const app = await c.var.db.application.findFirst({where: {id, job: where}, select: {applicantUserId: true, createdAt: true}});
  if (!app) return undefined;
  if (!app.applicantUserId || isResumeExpired(app.createdAt)) return null;
  return c.var.db.applicantProfile.findUnique({
    where: {userId: app.applicantUserId},
    select: {
      dateOfBirth: true,
      gender: true,
      presentAddress: true,
      headline: true,
      careerSummary: true,
      experienceYears: true,
      expectedSalary: true,
      degree: true,
      institute: true,
      passingYear: true,
      skills: true,
      photoFileId: true,
      resumeFileId: true,
    },
  });
}
