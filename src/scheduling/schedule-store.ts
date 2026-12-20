import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/database';
import { technicianProjections } from '../database/maintenance-schema';
import {
  absences,
  scheduleSettings,
  shifts,
  substitutions,
  type Shift,
} from '../database/schedule-schema';
import { addDays, weekday } from './schedule-calendar';
import {
  shiftScope,
  technicianScope,
  technicianServesCity,
  type Technician,
} from './schedule-team';

export function coversSkills(technician: Technician, original: Technician) {
  return (
    technician.allSkills ||
    (!original.allSkills && original.skills.every((skill) => technician.skills.includes(skill)))
  );
}

export function overlap(
  a: Pick<Shift, 'startMinute' | 'endMinute'>,
  b: Pick<Shift, 'startMinute' | 'endMinute'>,
) {
  return a.startMinute < b.endMinute && b.startMinute < a.endMinute;
}

export async function notifyAllQualified(transaction: DatabaseTransaction, orgId: string | null) {
  if (!orgId) return false;
  const [settings] = await transaction
    .select({ enabled: scheduleSettings.notifyAllQualified })
    .from(scheduleSettings)
    .where(eq(scheduleSettings.orgId, orgId));
  return settings?.enabled ?? false;
}

export async function scheduledWork(
  transaction: DatabaseTransaction,
  orgId: string | null,
  from: string,
  days: number,
) {
  const to = addDays(from, days - 1);
  const technicians = await transaction
    .select()
    .from(technicianProjections)
    .where(technicianScope(orgId))
    .orderBy(technicianProjections.userId);
  const recurring = await transaction
    .select()
    .from(shifts)
    .where(shiftScope(orgId))
    .orderBy(asc(shifts.weekday), asc(shifts.startMinute), asc(shifts.id));
  const timeOff = technicians.length
    ? await transaction
        .select()
        .from(absences)
        .where(
          and(
            inArray(
              absences.technicianId,
              technicians.map(({ userId }) => userId),
            ),
            gte(absences.date, from),
            lte(absences.date, to),
          ),
        )
    : [];
  const replacements = recurring.length
    ? await transaction
        .select()
        .from(substitutions)
        .where(
          and(
            inArray(
              substitutions.shiftId,
              recurring.map(({ id }) => id),
            ),
            gte(substitutions.date, from),
            lte(substitutions.date, to),
          ),
        )
    : [];
  const people = new Map(technicians.map((technician) => [technician.userId, technician]));
  const absent = new Set(timeOff.map(({ technicianId, date }) => `${technicianId}:${date}`));
  const substitutes = new Map(
    replacements.map(({ shiftId, date, technicianId }) => [`${shiftId}:${date}`, technicianId]),
  );
  const occurrences = Array.from({ length: days }, (_, day) => addDays(from, day)).flatMap((date) =>
    recurring
      .filter((shift) => shift.weekday === weekday(date))
      .map((shift) => {
        const replacementId = substitutes.get(`${shift.id}:${date}`) ?? null;
        const effectiveId = replacementId ?? shift.technicianId;
        const technician = people.get(effectiveId);
        const original = people.get(shift.technicianId);
        const available = Boolean(
          technician &&
          original &&
          technicianServesCity(technician, shift.cityCode) &&
          !absent.has(`${effectiveId}:${date}`) &&
          (!replacementId || coversSkills(technician, original)),
        );
        return { ...shift, date, replacementId, available, effectiveId };
      }),
  );
  return { technicians, timeOff, occurrences };
}
