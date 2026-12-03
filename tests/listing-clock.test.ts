import {describe, expect, it} from 'vitest';

import {addDays, clockOf, endIfApproved, freshPeriod, renewPeriod, resumeAfterReview, takeBackDays} from '../src/server/board/listing-clock';

// CODE-12: the listing's date maths, pure. One fixed "now"; dates in days around it.
const now = new Date('2026-12-03T12:00:00.000Z');
const day = (n: number) => addDays(now, n);

describe('clockOf', () => {
  it('stops at reviewSince only while the job is in review', () => {
    expect(clockOf({status: 'pending_review', reviewSince: day(-5)}, now)).toEqual(day(-5));
    expect(clockOf({status: 'pending_review', reviewSince: null}, now)).toEqual(now);
    expect(clockOf({status: 'published', reviewSince: day(-5)}, now)).toEqual(now);
  });
});

describe('endIfApproved', () => {
  it('gives back the days left when the clock stopped, from now', () => {
    // 10 days left when the review began 4 days ago: 10 days from now.
    expect(endIfApproved({expiresAt: day(6), reviewSince: day(-4)}, now)).toEqual(day(10));
  });
  it('keeps the end when there is no stopped clock, no dates, or the period ended before the review', () => {
    expect(endIfApproved({expiresAt: day(6), reviewSince: null}, now)).toEqual(day(6));
    expect(endIfApproved({expiresAt: null, reviewSince: day(-1)}, now)).toBeNull();
    expect(endIfApproved({expiresAt: day(-10), reviewSince: day(-4)}, now)).toEqual(day(-10));
  });
});

describe('resumeAfterReview', () => {
  it('moves featuring on by the time the review took, never past the new end', () => {
    const r = resumeAfterReview({expiresAt: day(6), reviewSince: day(-4), featuredUntil: day(2)}, now);
    expect(r).toEqual({expiresAt: day(10), featuredUntil: day(6)});
    // Featured to the end: capped at the end.
    expect(resumeAfterReview({expiresAt: day(6), reviewSince: day(-4), featuredUntil: day(8)}, now).featuredUntil).toEqual(day(10));
  });
  it('leaves featuring that had ended before the review as it was', () => {
    expect(resumeAfterReview({expiresAt: day(6), reviewSince: day(-4), featuredUntil: day(-5)}, now).featuredUntil).toEqual(day(-5));
    expect(resumeAfterReview({expiresAt: day(6), reviewSince: day(-4), featuredUntil: null}, now).featuredUntil).toBeNull();
  });
});

describe('renewPeriod', () => {
  const base = {isFeatured: false, featuredUntil: null, reviewSince: null};
  it('adds the days to a live listing', () => {
    const r = renewPeriod({...base, status: 'published', expiresAt: day(5)}, 30, now);
    expect(r).toMatchObject({running: true, clock: now, expiresAt: day(35)});
  });
  it('starts a fresh period from now when the listing is down', () => {
    expect(renewPeriod({...base, status: 'expired', expiresAt: day(-3)}, 30, now)).toMatchObject({running: false, expiresAt: day(30)});
    expect(renewPeriod({...base, status: 'published', expiresAt: day(-1)}, 30, now)).toMatchObject({running: false, expiresAt: day(30)});
    expect(renewPeriod({...base, status: 'closed', expiresAt: day(10)}, 30, now)).toMatchObject({running: false, expiresAt: day(30)});
  });
  it('in review counts from the stopped clock', () => {
    // Stopped 10 days ago with 5 days left (its end is now 5 days in the past): still running.
    const r = renewPeriod({...base, status: 'pending_review', reviewSince: day(-10), expiresAt: day(-5)}, 30, now);
    expect(r).toMatchObject({running: true, clock: day(-10), expiresAt: day(25)});
    // Ran out before the review began: a fresh period from the clock.
    const out = renewPeriod({...base, status: 'pending_review', reviewSince: day(-10), expiresAt: day(-12)}, 30, now);
    expect(out).toMatchObject({running: false, expiresAt: day(20)});
  });
  it('adds featured days to featuring still running, else from the clock, never past the end', () => {
    expect(renewPeriod({...base, status: 'published', expiresAt: day(20), isFeatured: true, featuredUntil: day(3)}, 7, now).featuredUntil).toEqual(day(10));
    expect(renewPeriod({...base, status: 'published', expiresAt: day(20), isFeatured: true, featuredUntil: day(-3)}, 7, now).featuredUntil).toEqual(day(7));
    expect(renewPeriod({...base, status: 'published', expiresAt: day(20), isFeatured: false, featuredUntil: day(3)}, 7, now).featuredUntil).toEqual(day(7));
    expect(renewPeriod({...base, status: 'published', expiresAt: day(2), isFeatured: true, featuredUntil: day(2)}, 30, now).featuredUntil).toEqual(day(32));
    expect(renewPeriod({...base, status: 'expired', expiresAt: day(-1), isFeatured: true, featuredUntil: day(50)}, 7, now).featuredUntil).toEqual(day(7));
  });
});

describe('takeBackDays', () => {
  const base = {status: 'published', reviewSince: null, isFeatured: false, featuredUntil: null};
  it('takes the days off the end', () => {
    expect(takeBackDays({...base, expiresAt: day(40)}, 30, false, now)).toEqual({expiresAt: day(10), isFeatured: false, featuredUntil: null});
  });
  it('answers null when nothing would be left', () => {
    expect(takeBackDays({...base, expiresAt: day(20)}, 30, false, now)).toBeNull();
    expect(takeBackDays({...base, expiresAt: day(30)}, 30, false, now)).toBeNull();
  });
  it('takes featured days off when the order included them, never past the new end', () => {
    expect(takeBackDays({...base, expiresAt: day(40), isFeatured: true, featuredUntil: day(37)}, 30, true, now)).toEqual({expiresAt: day(10), isFeatured: true, featuredUntil: day(7)});
    // Not bought with this order: only capped at the new end.
    expect(takeBackDays({...base, expiresAt: day(40), isFeatured: true, featuredUntil: day(20)}, 30, false, now)).toEqual({expiresAt: day(10), isFeatured: true, featuredUntil: day(10)});
    // Nothing of the featuring left: unfeatured.
    expect(takeBackDays({...base, expiresAt: day(40), isFeatured: true, featuredUntil: day(20)}, 30, true, now)).toEqual({expiresAt: day(10), isFeatured: false, featuredUntil: null});
  });
  it('in review counts from the stopped clock', () => {
    const job = {...base, status: 'pending_review', reviewSince: day(-20), expiresAt: day(5)};
    // 25 days were left when the clock stopped: taking 20 leaves 5, taking 25 leaves nothing.
    expect(takeBackDays(job, 20, false, now)?.expiresAt).toEqual(day(-15));
    expect(takeBackDays(job, 25, false, now)).toBeNull();
  });
});

describe('freshPeriod', () => {
  it('runs the duration from now, featured for all of it when included', () => {
    expect(freshPeriod(30, true, now)).toEqual({expiresAt: day(30), featuredUntil: day(30)});
    expect(freshPeriod(30, false, now)).toEqual({expiresAt: day(30), featuredUntil: null});
  });
});
