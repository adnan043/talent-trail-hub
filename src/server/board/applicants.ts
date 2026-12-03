import type {Context} from 'hono';

import type {Prisma, PrismaClient} from '../../generated/prisma/client';
import {type ApplicationStatus, EMPLOYER_SOURCES, JOB_SOURCES, RESUME_RETENTION_DAYS, isDbId} from '../../lib/board';
import {type ApplicantRow, RESUME_EXPIRED_TEXT} from '../../lib/types-apply';
import {can} from '../../platform/guards';
import type {Viewer} from '../../lib/types';
import {PERMISSIONS} from '../permissions';
import {sha256Hex} from '../../platform/auth/encoding';
import {sendBoardEmail} from './email';
import {cachedBoardSettings} from './brand';
import {type BoardSettings, isSingleCompany} from './settings';

/**
 * F16 applicants, shared by the employer area (own company) and the admin (`site:applicant:read`).
 * Every read and write goes through a scope, so an employer never reaches another company's job,
 * application or resume: out-of-scope ids answer exactly like missing ones (404).
 *
 * The admin's scope is the BOARD'S OWN jobs only (`staffJobWhere`): on a marketplace, a company's
 * applicants are that company's to read and decide on. The admin cannot edit an employer's job, and
 * never sees or shortlists/rejects its candidates either.
 */
export type ApplicantScope = {kind: 'staff'; where: Prisma.JobWhereInput} | {kind: 'company'; companyId: number} | {kind: 'none'};

type ViewerContext = Context<{Variables: {viewer: Viewer; db: PrismaClient}}>;

/**
 * The jobs whose applicants the admin handles: on a single-company board every job; on a
 * marketplace the admin's own (`admin`, `import`) plus any job whose company has no owner account
 * (nobody else can answer those candidates, and the new-applicant email already goes to the staff).
 */
export const staffJobWhere = (settings: Pick<BoardSettings, 'boardMode' | 'ownerCompanyId'>): Prisma.JobWhereInput =>
  isSingleCompany(settings) ? {} : {OR: [{source: {notIn: [...EMPLOYER_SOURCES]}}, {company: {ownerUserId: null}}]};

/** The board's own job sources (`admin`, `import`): every source but an employer's. */
const STAFF_SOURCES = JOB_SOURCES.filter(source => !EMPLOYER_SOURCES.includes(source));

/** Past this many staff jobs `staffScope` filters by the relation again (no huge id lists). */
export const STAFF_ID_LIST_MAX = 2000;

/**
 * `staffJobWhere` as a filter on `applications` (the admin's list, its export and the dashboard's
 * count). On a marketplace the staff jobs' ids are read FIRST (one indexed read: `jobs(source, id)`
 * and the ownerless companies by `owner_user_id`), and the applications filtered by `job_id IN (…)`,
 * which their `(job_id, …)` indexes answer. Filtering applications by the relation instead joins every
 * application to its job and company newest first until a page is full: when the board's own jobs
 * have few of the applications, that walks them all (~30 ms at 20k applications, growing with the
 * board). With more than `STAFF_ID_LIST_MAX` staff jobs the relation filter is used as before
 * (their applications are then common, so that walk ends early).
 */
export async function staffScope(
  db: PrismaClient,
  settings: Pick<BoardSettings, 'boardMode' | 'ownerCompanyId'>
): Promise<Prisma.ApplicationWhereInput> {
  if (isSingleCompany(settings)) return {};
  const rows = await db.$queryRaw<{id: number}[]>`
    SELECT "id" FROM "jobs" WHERE "source" = ANY(${STAFF_SOURCES}::text[])
    UNION
    SELECT j."id" FROM "jobs" j JOIN "companies" c ON c."id" = j."company_id" WHERE c."owner_user_id" IS NULL
    LIMIT ${STAFF_ID_LIST_MAX + 1}`;
  return rows.length > STAFF_ID_LIST_MAX ? {job: staffJobWhere(settings)} : {jobId: {in: rows.map(r => r.id)}};
}

/**
 * `staff` for holders of `site:applicant:read` (`site:applicant:manage` for a write), limited to
 * `staffJobWhere`; otherwise the viewer's own company, but only on a marketplace board
 * (single-company mode: the employer area is 404).
 */
export async function applicantScope(c: ViewerContext, access: 'read' | 'write' = 'read'): Promise<ApplicantScope> {
  // Reading the board's applicants and CHANGING them are two permissions: a staff member who
  // may only look never sets a status (which emails the candidate) or overwrites notes.
  const all = access === 'write' ? PERMISSIONS.APPLICANT_MANAGE_ALL : PERMISSIONS.APPLICANT_READ_ALL;
  const db = c.var.db;
  // One parallel trip: the permission check and the own company (only used when it is not staff).
  const [staff, settings, company] = await Promise.all([
    can(c as unknown as Context<{Variables: {viewer: Viewer}}>, all),
    cachedBoardSettings(db),
    db.company.findUnique({where: {ownerUserId: c.var.viewer.id!}, select: {id: true, isBlocked: true}}),
  ]);
  if (staff) return {kind: 'staff', where: staffJobWhere(settings)};
  if (isSingleCompany(settings) || !company) return {kind: 'none'};
  // A blocked company keeps reading its applicants but changes nothing: a status change emails the
  // candidate in the board's name.
  if (access === 'write' && company.isBlocked) return {kind: 'none'};
  return {kind: 'company', companyId: company.id};
}

/** The `jobs` filter of a scope (`null`: nothing is in scope). */
export function jobWhereOf(scope: ApplicantScope): Prisma.JobWhereInput | null {
  if (scope.kind === 'none') return null;
  return scope.kind === 'company' ? {companyId: scope.companyId} : scope.where;
}

const DAY_MS = 86_400_000;

/** Applications created before this have no resume any more (F36), purged or not. */
export const retentionCutoff = (now = new Date()) => new Date(now.getTime() - RESUME_RETENTION_DAYS * DAY_MS);
export const isResumeExpired = (appliedAt: Date, now = new Date()) => appliedAt < retentionCutoff(now);

export const applicationSelect = {
  id: true,
  jobId: true,
  name: true,
  email: true,
  phone: true,
  profileUrl: true,
  coverNote: true,
  status: true,
  employerNotes: true,
  resumeFileId: true,
  resumeFileName: true,
  applicantUserId: true,
  createdAt: true,
} as const;

export const adminApplicationSelect = {
  ...applicationSelect,
  job: {select: {id: true, title: true, slug: true, company: {select: {name: true}}}},
} as const;

type ApplicationRecord = Prisma.ApplicationGetPayload<{select: typeof applicationSelect}>;
type AdminApplicationRecord = Prisma.ApplicationGetPayload<{select: typeof adminApplicationSelect}>;

/** The row the screens see, field by field. Expired resumes lose their name. */
export function toApplicantRow(a: ApplicationRecord | AdminApplicationRecord, now = new Date()): ApplicantRow {
  const resumeExpired = isResumeExpired(a.createdAt, now);
  const row: ApplicantRow = {
    id: a.id,
    jobId: a.jobId,
    name: a.name,
    email: a.email,
    phone: a.phone,
    profileUrl: a.profileUrl,
    coverNote: a.coverNote,
    status: a.status as ApplicationStatus,
    notes: a.employerNotes ?? '',
    resumeFileName: a.resumeFileId && !resumeExpired ? (a.resumeFileName ?? 'Resume') : null,
    resumeExpired,
    appliedAt: a.createdAt.toISOString(),
  };
  if ('job' in a) row.job = {id: a.job.id, title: a.job.title, slug: a.job.slug, company: a.job.company.name};
  return row;
}

const CSV_COLUMNS = ['Name', 'Email', 'Phone', 'Profile URL', 'Status', 'Applied', 'Cover note', 'Notes', 'Resume'];
const JOB_COLUMNS = ['Job', 'Company'];

/** A CSV cell: quoted, and text a spreadsheet would run as a formula is defused. */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * F16 CSV: the application's fields only, never files or links. "Resume" is the file name, or
 * the retention text once expired. `withJob` adds the job and company (the admin's list).
 */
export function applicantsCsv(rows: ApplicantRow[], {withJob = false} = {}): string {
  return csvHeader(withJob) + csvLines(rows, withJob);
}

export const csvHeader = (withJob: boolean) => `${[...CSV_COLUMNS, ...(withJob ? JOB_COLUMNS : [])].map(csvCell).join(',')}\r\n`;

/** Rows only (no header), each line ending CRLF: an export builds them batch by batch. */
export function csvLines(rows: ApplicantRow[], withJob: boolean): string {
  const lines: string[] = [];
  for (const r of rows) {
    const resume = r.resumeExpired ? RESUME_EXPIRED_TEXT : (r.resumeFileName ?? '');
    const cells = [r.name, r.email, r.phone ?? '', r.profileUrl ?? '', r.status, r.appliedAt.slice(0, 10), r.coverNote ?? '', r.notes, resume];
    if (withJob) cells.push(r.job?.title ?? '', r.job?.company ?? '');
    lines.push(`${cells.map(csvCell).join(',')}\r\n`);
  }
  return lines.join('');
}

/** `attachment` with an ASCII fallback (no quotes, CR or LF) and the UTF-8 name (RFC 6266). */
export function attachment(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/** Candidate emails per status: `new` and `reviewed` send nothing. */
export const STATUS_TEMPLATES = {
  shortlisted: 'application-shortlisted',
  approved: 'application-approved',
  rejected: 'application-rejected',
} as const;

/** Positive safe integer from a path or query value, else null. */
export function idOf(value: string | undefined): number | null {
  if (!value || !/^\d{1,10}$/.test(value)) return null;
  const n = Number(value);
  return isDbId(n) ? n : null;
}

/**
 * An employer's company whose account is suspended (or gone) takes no applications: nobody could
 * read them (the staff see only the board's own jobs, `staffJobWhere`). Ownerless companies, and
 * every job on a single-company board, are the staff's own.
 */
export async function ownerInactive(db: PrismaClient, ownerUserId: number | null, singleCompany: boolean): Promise<boolean> {
  if (singleCompany || ownerUserId === null) return false;
  return (await db.user.count({where: {id: ownerUserId, status: 'active'}})) === 0;
}

/**
 * The candidate's confirmation and the employer's "new applicant" email (each send never throws).
 * Runs AFTER the apply answer (`after()`, src/server/board/after.ts). `settings`: the board
 * settings the route already holds, so no send reads them again.
 */
export async function notifyNewApplication(
  c: Context,
  db: PrismaClient,
  {job, candidate, boardName, singleCompany, settings, applicationId}: {
    singleCompany: boolean;
    job: {id: number; title: string; slug: string; company: {name: string; ownerUserId: number | null}};
    /** `userId`: the candidate's account (a retry is dropped once it is deleted). */
    candidate: {name: string; email: string; userId?: number | null};
    /** The application these emails are about (a waiting retry is dropped when it is erased). */
    applicationId?: number | null;
    boardName: string;
    settings?: Pick<BoardSettings, 'name' | 'boardMode' | 'ownerCompanyId'>;
  }
) {
  const origin = new URL(c.req.url).origin;
  const requestUrl = c.req.url;
  // The employer; on a single-company board, or for a company without an owner account, the staff.
  // An employer's company whose account is no longer active emails nobody: its jobs take no
  // applications (`ownerInactive`), and the staff could not open that company's applicants anyway.
  const recipients = async () => {
    if (!singleCompany && job.company.ownerUserId) {
      const owner = await db.user.findFirst({where: {id: job.company.ownerUserId, status: 'active'}, select: {email: true}});
      return {owner: true, to: owner ? [owner.email] : []};
    }
    return {owner: false, to: await applicantStaffEmails(db)};
  };
  // All at once: the confirmation, and the employer lookup followed by their emails (unless this
  // job already sent its hourly share: a flood of applications never floods the staff's inboxes).
  const notifyEmployer = await underNotifyLimit(db, job.id);
  await Promise.allSettled([
    sendBoardEmail(
      db,
      requestUrl,
      {
        template: 'application-confirmation',
        to: candidate.email,
        vars: {boardName, applicantName: candidate.name, jobTitle: job.title, companyName: job.company.name, jobUrl: `${origin}/jobs/${job.slug}/`},
        accountId: candidate.userId ?? null,
        applicationId: applicationId ?? null,
      },
      settings
    ),
    notifyEmployer && recipients().then(({owner, to}) => {
      const applicantsUrl = owner ? `${origin}/dashboard/employer/jobs/${job.id}/applicants` : `${origin}/dashboard/manage/admin-jobs/applicants?job=${job.id}`;
      return Promise.allSettled(
        to.map(address =>
          sendBoardEmail(
            db,
            requestUrl,
            {template: 'new-applicant', to: address, vars: {boardName, jobTitle: job.title, applicantName: candidate.name, applicantsUrl}, applicationId: applicationId ?? null},
            settings
          )
        )
      );
    }),
  ]);
}

/**
 * "New applicant" emails per job per hour. Past it the applications still arrive (the applicants
 * screen lists them), only the emails stop, so one IP pool can't use the board's sender to flood
 * the employer (or up to 20 staff) with text the visitor typed.
 */
export const NOTIFY_PER_JOB_HOUR = 20;

async function underNotifyLimit(db: PrismaClient, jobId: number): Promise<boolean> {
  const ipHash = await sha256Hex(`notify-job:${jobId}`);
  // Recorded FIRST, then counted: parallel applications all see each other.
  await db.boardAttempt.create({data: {kind: 'notify', ipHash}, select: {id: true}});
  const recent = await db.boardAttempt.findMany({
    where: {kind: 'notify', ipHash, createdAt: {gt: new Date(Date.now() - 3_600_000)}},
    select: {id: true},
    take: NOTIFY_PER_JOB_HOUR + 1,
  });
  return recent.length <= NOTIFY_PER_JOB_HOUR;
}

/** Codenames that grant `site:applicant:read` (itself or a wildcard over it). */
const APPLICANT_READ_GRANTS = [PERMISSIONS.APPLICANT_READ_ALL, 'site:applicant:*', 'site:*', '*'];
const STAFF_EMAIL_MAX = 20;

/** Active users whose roles grant `site:applicant:read`, oldest first, at most 20. */
async function applicantStaffEmails(db: PrismaClient): Promise<string[]> {
  const users = await db.user.findMany({
    // Not the site owner's placeholder address (`…@owner.invalid`): it never gets mail.
    where: {status: 'active', NOT: {email: {endsWith: '.invalid'}}, roles: {some: {role: {permissions: {some: {permission: {codename: {in: APPLICANT_READ_GRANTS}}}}}}}},
    select: {email: true},
    orderBy: {id: 'asc'},
    take: STAFF_EMAIL_MAX,
  });
  return users.map(u => u.email);
}
