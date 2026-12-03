import {describe, expect, it} from 'vitest';

import {safeNext, welcomeSearch} from '../src/portal/applicants/WelcomeScreen';

// Audit SEC-01: `/dashboard/welcome?next=` only ever goes to a path on this site.
describe('welcome step search', () => {
  it('keeps a path on this site', () => {
    expect(welcomeSearch({as: 'applicant', next: '/jobs/backend-engineer/#apply'})).toEqual({as: 'applicant', next: '/jobs/backend-engineer/#apply'});
    expect(safeNext('/dashboard/profile')).toBe('/dashboard/profile');
  });

  it('drops anything that leaves the site or runs script', () => {
    for (const bad of ['https://evil.example/login', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '/a/../../x', '/a\nb', '', 7, null]) {
      expect(safeNext(bad)).toBeNull();
      expect(welcomeSearch({as: 'applicant', next: bad})).toEqual({as: 'applicant'});
    }
    expect(welcomeSearch({as: 'owner'})).toEqual({});
  });
});
