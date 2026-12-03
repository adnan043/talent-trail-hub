import {describe, expect, it} from 'vitest';

import {mayAutoStart, WELCOME_MARK_TTL_MS} from '../src/lib/welcome-mark';

// Audit SEC-08: `/dashboard/welcome?as=applicant` sets up a job seeker profile on its own only with
// the one-time mark this site leaves on the visitor's own choice; never from a link or the referrer.
describe('welcome step auto-start', () => {
  const now = 1_800_000_000_000;
  const mark = (at: number, as = 'applicant') => JSON.stringify({as, at});

  it('starts with a fresh mark from the sign-up page or an in-site click', () => {
    expect(mayAutoStart('applicant', mark(now - 1000), now)).toBe(true);
    expect(mayAutoStart('applicant', mark(now - WELCOME_MARK_TTL_MS), now)).toBe(true);
  });

  it('never starts without the mark (a cross-site link bounced through the login page)', () => {
    expect(mayAutoStart('applicant', null, now)).toBe(false);
    expect(mayAutoStart('applicant', '', now)).toBe(false);
  });

  it('never starts from a stale, future, malformed or old-format mark', () => {
    expect(mayAutoStart('applicant', mark(now - WELCOME_MARK_TTL_MS - 1), now)).toBe(false);
    expect(mayAutoStart('applicant', mark(now + 60_000), now)).toBe(false);
    expect(mayAutoStart('applicant', 'applicant', now)).toBe(false);
    expect(mayAutoStart('applicant', '{"as":"applicant","at":"soon"}', now)).toBe(false);
    expect(mayAutoStart('applicant', mark(now, 'company'), now)).toBe(false);
  });

  it('only acts for ?as=applicant', () => {
    for (const as of ['company', undefined, '', 'owner']) expect(mayAutoStart(as, mark(now), now)).toBe(false);
  });
});
