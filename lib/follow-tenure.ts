import { transcriptClock, transcriptDate } from '@/lib/transcript';

const DAY_MS = 86_400_000;

// Compare calendar dates in the channel timezone. Clamp a 29th–31st to the last
// day of shorter months, including Feb 29 anniversaries in non-leap years.
export function followAge(iso: string, now = new Date()) {
  const start = new Date(iso);
  const elapsed = now.getTime() - start.getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return null;
  const since = transcriptDate(start);
  if (elapsed < DAY_MS) {
    const minutes = Math.floor(elapsed / 60_000);
    const hours = Math.floor(minutes / 60);
    const parts = [];
    if (hours) parts.push(hours + (hours === 1 ? ' hour' : ' hours'));
    if (minutes % 60) parts.push(minutes % 60 + (minutes % 60 === 1 ? ' minute' : ' minutes'));
    return { since, years: 0, tenure: parts.join(' ') || 'less than a minute', milestone: null };
  }
  const first = new Date(since);
  const today = new Date(transcriptDate(now));
  // Count completed anniversaries at the channel's local follow time, not midnight.
  if (transcriptClock(now) < transcriptClock(start)) today.setUTCDate(today.getUTCDate() - 1);
  const year = today.getUTCFullYear();
  const month = today.getUTCMonth();
  let months = (year - first.getUTCFullYear()) * 12 + month - first.getUTCMonth();
  function anniversary(offset: number) {
    const lastDay = new Date(Date.UTC(year, month + offset + 1, 0)).getUTCDate();
    return Date.UTC(year, month + offset, Math.min(first.getUTCDate(), lastDay));
  }
  let mark = anniversary(0);
  if (mark > today.getTime()) {
    months--;
    mark = anniversary(-1);
  }
  const days = months === 0 ? Math.floor(elapsed / DAY_MS) : (today.getTime() - mark) / DAY_MS;
  const years = Math.floor(months / 12);
  const parts = [];
  if (years) parts.push(years + (years === 1 ? ' year' : ' years'));
  if (months % 12) parts.push(months % 12 + (months % 12 === 1 ? ' month' : ' months'));
  const milestone = days < 7 && ([1, 3, 6].includes(months) || (months > 0 && months % 12 === 0))
    ? parts.join(' ') : null;
  if (days) parts.push(days + (days === 1 ? ' day' : ' days'));
  return { since, years, tenure: parts.join(' ') || 'less than a day', milestone };
}

export type FollowAge = NonNullable<ReturnType<typeof followAge>>;

export function formatFollowTenure(iso: string) {
  return followAge(iso)?.tenure ?? 'recently';
}
