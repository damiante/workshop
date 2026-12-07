import { describe, expect, it } from 'vitest';
import { NEW_SCHEDULE, draftOf, scheduleBody, scheduleSummary } from '../src/host-schedule.ts';

describe('host schedule helpers', () => {
  it('summarises a weekday window', () => {
    expect(scheduleSummary({ days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timezone: 'Europe/London' })).toBe('Mon, Tue, Wed, Thu, Fri, 09:00 to 17:00 (Europe/London)');
  });
  it('summarises an overnight window', () => {
    expect(scheduleSummary({ days: [5, 1], start: '22:00', end: '06:00', timezone: 'Australia/Melbourne' })).toBe('Mon, Fri, 22:00 to 06:00 (Australia/Melbourne)');
  });
  it('says all day when start equals end', () => {
    expect(scheduleSummary({ days: [0], start: '00:00', end: '00:00', timezone: null })).toBe('Sun, all day (instance time zone)');
  });
  it('trims a blank zone to null and sorts days', () => {
    expect(scheduleBody({ days: [3, 1], start: '09:00', end: '17:00', timezone: '  ' })).toEqual({ days: [1, 3], start: '09:00', end: '17:00', timezone: null });
    expect(scheduleBody({ days: [1], start: '09:00', end: '17:00', timezone: ' UTC ' }).timezone).toBe('UTC');
  });
  it('starts a new draft from the default', () => {
    expect(draftOf(null)).toEqual(NEW_SCHEDULE);
    expect(draftOf({ days: [2], start: '01:00', end: '02:00', timezone: null }).timezone).toBe('');
  });
});
