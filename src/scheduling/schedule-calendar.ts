import type { ClientPlanSnapshotEvent, PlanSite } from '../projections/snapshot-events';

export const scheduleTimeZone = 'Europe/Tirane';
export const minutesPerDay = 1440;
const minuteMs = 60_000;
const dayMs = minutesPerDay * minuteMs;
const localFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: scheduleTimeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export const shiftTemplates = [0, 360, 720, 1080].map((startMinute) => ({
  startMinute,
  endMinute: startMinute + 360,
}));

function dateValue(date: string) {
  return Date.parse(date + 'T00:00:00Z');
}

export function addDays(date: string, days: number) {
  return new Date(dateValue(date) + days * dayMs).toISOString().slice(0, 10);
}

export function weekday(date: string) {
  return new Date(dateValue(date)).getUTCDay() || 7;
}

export function localTime(instant: Date) {
  const parts = Object.fromEntries(localFormat.formatToParts(instant).map(({ type, value }) => [type, value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, weekday: weekday(date), minute: Number(parts.hour) * 60 + Number(parts.minute) };
}

function minuteOffset(instant: number) {
  const { date, minute } = localTime(new Date(instant));
  return dateValue(date) + minute * minuteMs - instant;
}

function localInstant(date: string, minute: number) {
  const target = dateValue(date) + minute * minuteMs;
  const before = target - minuteOffset(target - dayMs);
  const after = target - minuteOffset(target + dayMs);
  const exact = [before, after].filter((instant) => instant + minuteOffset(instant) === target);
  return exact.length ? Math.min(...exact) : Math.max(before, after);
}

function clockMinute(time: string) {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + minute;
}

export function planOpening(plan: ClientPlanSnapshotEvent, site: PlanSite, now: Date) {
  if (plan.mode === 'self' || site.addOns.some(({ code }) => code === 'round_the_clock')) return now;
  const local = localTime(now);
  let next = Infinity;
  for (const { isoWeekday, opensAt, closesAt } of plan.hours ?? []) {
    const start = clockMinute(opensAt);
    const end = clockMinute(closesAt);
    if (start >= end) continue;
    let days = (isoWeekday - local.weekday + 7) % 7;
    if (days === 0 && start <= local.minute && local.minute < end) return now;
    if (days === 0 && local.minute >= end) days = 7;
    next = Math.min(next, localInstant(addDays(local.date, days), start));
  }
  return Number.isFinite(next) ? new Date(next) : null;
}
