import type { ClientPlanSnapshotEvent, PlanSite } from '../projections/snapshot-events';

export const scheduleTimeZone = 'Europe/Tirane';
export const minutesPerDay = 1440;
const minuteMs = 60_000;
const dayMs = minutesPerDay * minuteMs;
const formatters = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(timeZone: string) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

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

export function localTime(instant: Date, timeZone = scheduleTimeZone) {
  const parts = Object.fromEntries(
    dateFormatter(timeZone)
      .formatToParts(instant)
      .map(({ type, value }) => [type, value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return { date, weekday: weekday(date), minute, seconds: minute * 60 + Number(parts.second) };
}

function timeOffset(instant: number, timeZone: string) {
  const { date, seconds } = localTime(new Date(instant), timeZone);
  return dateValue(date) + seconds * 1_000 - instant;
}

function localInstants(date: string, seconds: number, timeZone: string) {
  const target = dateValue(date) + seconds * 1_000;
  const before = target - timeOffset(target - dayMs, timeZone);
  const after = target - timeOffset(target + dayMs, timeZone);
  const exact = [before, after].filter(
    (instant) => instant + timeOffset(instant, timeZone) === target,
  );
  return exact.length ? exact : [Math.max(before, after)];
}

function secondsAt(time: string) {
  const [hour, minute, second = 0] = time.split(':').map(Number);
  return (hour * 60 + minute) * 60 + second;
}

export function planOpening(plan: ClientPlanSnapshotEvent, site: PlanSite, now: Date) {
  if (alwaysOpen(plan, site)) return now;
  let next = Infinity;
  for (const { isoWeekday, opensAt, closesAt, timeZone } of plan.hours ?? []) {
    const local = localTime(now, timeZone);
    const start = secondsAt(opensAt);
    const end = secondsAt(closesAt);
    if (start >= end) continue;
    const days = (isoWeekday - local.weekday + 7) % 7;
    if (days === 0 && start <= local.seconds && local.seconds < end) return now;
    const upcoming = localInstants(addDays(local.date, days), start, timeZone).filter(
      (instant) => instant > now.getTime(),
    );
    next = Math.min(
      next,
      ...(upcoming.length
        ? upcoming
        : localInstants(addDays(local.date, days + 7), start, timeZone)),
    );
  }
  return Number.isFinite(next) ? new Date(next) : null;
}

function alwaysOpen(plan: ClientPlanSnapshotEvent, site: PlanSite) {
  return plan.mode === 'self' || site.addOns.some(({ code }) => code === 'round_the_clock');
}

function serviceWindowEnd(plan: ClientPlanSnapshotEvent, now: Date) {
  const ends = (plan.hours ?? []).flatMap(({ isoWeekday, opensAt, closesAt, timeZone }) => {
    const local = localTime(now, timeZone);
    const end = secondsAt(closesAt);
    if (
      local.weekday !== isoWeekday ||
      local.seconds < secondsAt(opensAt) ||
      local.seconds >= end
    ) {
      return [];
    }
    const future = localInstants(local.date, end, timeZone).filter(
      (instant) => instant > now.getTime(),
    );
    return future.length ? [Math.min(...future)] : [];
  });
  return Math.max(now.getTime(), ...ends);
}

export function afterPaidMinutes(
  plan: ClientPlanSnapshotEvent,
  site: PlanSite,
  start: Date,
  minutes: number,
) {
  let remaining = minutes * minuteMs;
  if (alwaysOpen(plan, site)) return new Date(start.getTime() + remaining);

  let cursor = start;
  while (remaining > 0) {
    const opens = planOpening(plan, site, cursor);
    if (!opens) return null;
    const end = serviceWindowEnd(plan, opens);
    const available = end - opens.getTime();
    if (remaining < available) return new Date(opens.getTime() + remaining);
    remaining -= available;
    cursor = new Date(end + (available === 0 ? 1_000 : 0));
  }
  return planOpening(plan, site, cursor);
}
