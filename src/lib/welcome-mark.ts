/**
 * The welcome step's proof that the visitor chose "job seeker" on THIS site, in THIS browser tab.
 *
 * `/dashboard/welcome?as=applicant` sets up a job seeker profile on its own only when this mark is
 * in sessionStorage: left by the sign-up page (the job seeker choice) or by a click on an in-site
 * "Set up my profile". A link from anywhere else (an email, another site, or bounced through
 * `/account/login/?next=…`) never carries it, so it shows the choice and needs a click (audit SEC-08).
 * The referrer is never proof: the login page forwards a signed-in visitor, so it is same-origin.
 *
 * Browser only; the decision itself (`mayAutoStart`) is pure for tests.
 */
export const WELCOME_MARK = 'welcome-as';

/** How long a mark is good for: the sign-up's emailed code step fits well inside it. */
export const WELCOME_MARK_TTL_MS = 30 * 60 * 1000;

/** Whether `?as=` may start the job seeker profile without a click. */
export function mayAutoStart(as: unknown, mark: string | null, now: number): boolean {
  if (as !== 'applicant' || !mark) return false;
  try {
    const parsed = JSON.parse(mark) as {as?: unknown; at?: unknown};
    return parsed.as === 'applicant' && typeof parsed.at === 'number' && parsed.at <= now && now - parsed.at <= WELCOME_MARK_TTL_MS;
  } catch {
    return false;
  }
}

/** Leaves the mark: call it only from the visitor's own choice on this site (a submit or a click). */
export function markWelcomeApplicant(): void {
  try {
    sessionStorage.setItem(WELCOME_MARK, JSON.stringify({as: 'applicant', at: Date.now()}));
  } catch {
    // No storage: the welcome step asks with a button instead.
  }
}

/** Reads and removes the mark (one use), then decides. */
export function takeWelcomeMark(as: unknown): boolean {
  if (as !== 'applicant') return false;
  let mark: string | null = null;
  try {
    mark = sessionStorage.getItem(WELCOME_MARK);
    sessionStorage.removeItem(WELCOME_MARK);
  } catch {
    return false;
  }
  return mayAutoStart(as, mark, Date.now());
}
