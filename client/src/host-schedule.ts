import type { HostSchedule } from '../../server/src/api-types.ts';

export const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const ZONES = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];

export type ScheduleDraft = { days: number[]; start: string; end: string; timezone: string };

export const NEW_SCHEDULE: ScheduleDraft = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00', timezone: '' };

export const draftOf = (s: HostSchedule | null): ScheduleDraft => (s ? { days: [...s.days], start: s.start, end: s.end, timezone: s.timezone ?? '' } : { ...NEW_SCHEDULE, days: [...NEW_SCHEDULE.days] });

export const scheduleBody = (d: ScheduleDraft): HostSchedule => ({ days: [...d.days].sort((a, b) => a - b), start: d.start, end: d.end, timezone: d.timezone.trim() || null });

export function scheduleSummary(s: HostSchedule): string {
  const days = [...s.days].sort((a, b) => a - b).map((d) => DAYS[d]).join(', ');
  const hours = s.start === s.end ? 'all day' : `${s.start} to ${s.end}`;
  return `${days}, ${hours} (${s.timezone ?? 'instance time zone'})`;
}
