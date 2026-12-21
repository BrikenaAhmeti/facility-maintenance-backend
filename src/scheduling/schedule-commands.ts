import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  Command,
  CommandHandler,
  Query,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { and, eq, gt, gte, lt, ne } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import { Database, type DatabaseTransaction } from '../database/database';
import { technicianProjections } from '../database/maintenance-schema';
import { absences, scheduleSettings, shifts, substitutions } from '../database/schedule-schema';
import { requireCurrentMembership } from '../projections/current-membership';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { addDays, localTime, scheduleTimeZone, shiftTemplates, weekday } from './schedule-calendar';
import type { AbsenceDto, ShiftDto } from './schedule-dto';
import { coversSkills, notifyAllQualified, overlap, scheduledWork } from './schedule-store';
import {
  lockSchedule,
  scheduleTeam,
  shiftScope,
  technicianScope,
  technicianServesCity,
} from './schedule-team';

type ScheduleChange =
  | { type: 'saveShift'; id?: string; input: ShiftDto }
  | { type: 'deleteShift'; id: string }
  | { type: 'absence'; input: AbsenceDto; absent: boolean }
  | { type: 'substitute'; id: string; date: string; technicianId?: string }
  | { type: 'settings'; enabled: boolean };

function shiftConflict() {
  return new ConflictException({
    code: 'SHIFT_OVERLAP',
    message: 'The technician has an overlapping shift',
  });
}

async function requireShift(transaction: DatabaseTransaction, orgId: string | null, id: string) {
  const [shift] = await transaction
    .select()
    .from(shifts)
    .where(and(eq(shifts.id, id), shiftScope(orgId)));
  if (!shift) throw new NotFoundException('Shift not found');
  return shift;
}

async function saveShift(
  transaction: DatabaseTransaction,
  orgId: string | null,
  input: ShiftDto,
  id?: string,
) {
  if (id) await requireShift(transaction, orgId, id);
  if (input.startMinute >= input.endMinute)
    throw new BadRequestException('Shift end must be after its start');
  const [technician] = await transaction
    .select()
    .from(technicianProjections)
    .where(and(technicianScope(orgId), eq(technicianProjections.userId, input.technicianId)));
  if (!technician || !technicianServesCity(technician, input.cityCode)) {
    throw new ForbiddenException('The technician cannot cover this team and city');
  }
  const [conflict] = await transaction
    .select({ id: shifts.id })
    .from(shifts)
    .where(
      and(
        eq(shifts.technicianId, input.technicianId),
        eq(shifts.weekday, input.weekday),
        lt(shifts.startMinute, input.endMinute),
        gt(shifts.endMinute, input.startMinute),
        id ? ne(shifts.id, id) : undefined,
      ),
    )
    .limit(1);
  if (conflict) throw shiftConflict();

  const exceptions = await transaction
    .select({ date: substitutions.date })
    .from(substitutions)
    .innerJoin(shifts, eq(shifts.id, substitutions.shiftId))
    .where(
      and(
        eq(substitutions.technicianId, input.technicianId),
        eq(shifts.weekday, input.weekday),
        lt(shifts.startMinute, input.endMinute),
        gt(shifts.endMinute, input.startMinute),
        gte(substitutions.date, localTime(new Date()).date),
        id ? ne(shifts.id, id) : undefined,
      ),
    )
    .limit(1);
  if (exceptions.length) throw shiftConflict();
  if (id) {
    await transaction.update(shifts).set(input).where(eq(shifts.id, id));
    const saved = await transaction
      .select()
      .from(substitutions)
      .where(eq(substitutions.shiftId, id));
    for (const substitution of saved) {
      if (substitution.date >= localTime(new Date()).date) {
        await substitute(transaction, orgId, id, substitution.date, substitution.technicianId);
      }
    }
    return id;
  }
  const [created] = await transaction
    .insert(shifts)
    .values({ ...input, orgId })
    .returning({ id: shifts.id });
  return created.id;
}

async function substitute(
  transaction: DatabaseTransaction,
  orgId: string | null,
  id: string,
  date: string,
  technicianId?: string,
) {
  const shift = await requireShift(transaction, orgId, id);
  const key = and(eq(substitutions.shiftId, id), eq(substitutions.date, date));
  if (!technicianId) {
    const { occurrences } = await scheduledWork(transaction, orgId, date, 1);
    if (
      occurrences.some(
        (other) =>
          other.id !== id && other.effectiveId === shift.technicianId && overlap(other, shift),
      )
    ) {
      throw shiftConflict();
    }
    await transaction.delete(substitutions).where(key);
    return;
  }
  if (shift.weekday !== weekday(date))
    throw new BadRequestException('This shift does not run on that date');

  const { occurrences, technicians, timeOff } = await scheduledWork(transaction, orgId, date, 1);
  const original = technicians.find(({ userId }) => userId === shift.technicianId);
  const replacement = technicians.find(({ userId }) => userId === technicianId);
  const unavailable =
    !original ||
    !replacement ||
    technicianId === shift.technicianId ||
    !technicianServesCity(replacement, shift.cityCode) ||
    !coversSkills(replacement, original) ||
    timeOff.some((absence) => absence.technicianId === technicianId);
  if (unavailable) {
    throw new ConflictException({
      code: 'SHIFT_SUBSTITUTE_UNAVAILABLE',
      message: 'The replacement is unavailable or unqualified for this shift',
    });
  }
  if (
    occurrences.some(
      (other) => other.id !== id && other.effectiveId === technicianId && overlap(other, shift),
    )
  ) {
    throw shiftConflict();
  }
  await transaction
    .insert(substitutions)
    .values({ shiftId: id, date, technicianId })
    .onConflictDoUpdate({
      target: [substitutions.shiftId, substitutions.date],
      set: { technicianId },
    });
}

type ScheduleWork = Awaited<ReturnType<typeof scheduledWork>>;
type Schedule = {
  orgId: string | null;
  weekStart: string;
  timeZone: string;
  templates: typeof shiftTemplates;
  occurrences: ScheduleWork['occurrences'];
  absences: ScheduleWork['timeOff'];
  technicians: Pick<
    ScheduleWork['technicians'][number],
    'userId' | 'cityCodes' | 'skills' | 'allSkills'
  >[];
  notifyAllQualified: boolean;
};

export class ReadScheduleQuery extends Query<Schedule> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly weekStart?: string,
  ) {
    super();
  }
}

@QueryHandler(ReadScheduleQuery)
export class ReadScheduleHandler implements IQueryHandler<ReadScheduleQuery> {
  constructor(private readonly database: Database) {}

  execute({ user, weekStart }: ReadScheduleQuery) {
    return this.database.client.transaction(
      async (transaction) => {
        const now = new Date();
        const today = localTime(now);
        const week = weekStart ?? addDays(today.date, 1 - today.weekday);
        if (weekday(week) !== 1) throw new BadRequestException('weekStart must be a Monday');
        const orgId = await scheduleTeam(transaction, user, now);
        const { occurrences, technicians, timeOff } = await scheduledWork(
          transaction,
          orgId,
          week,
          7,
        );
        return {
          orgId,
          weekStart: week,
          timeZone: scheduleTimeZone,
          templates: shiftTemplates,
          occurrences,
          absences: timeOff,
          technicians: technicians
            .filter(({ active }) => active)
            .map(({ userId, cityCodes, skills, allSkills }) => ({
              userId,
              cityCodes,
              skills,
              allSkills,
            })),
          notifyAllQualified: await notifyAllQualified(transaction, orgId),
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

export class ChangeScheduleCommand extends Command<void> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly change: ScheduleChange,
  ) {
    super();
  }
}

@CommandHandler(ChangeScheduleCommand)
export class ChangeScheduleHandler implements ICommandHandler<ChangeScheduleCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, change }: ChangeScheduleCommand) {
    return this.database.client.transaction(async (transaction) => {
      const orgId = await scheduleTeam(transaction, user, new Date());
      await lockSchedule(transaction, orgId);
      await requireCurrentMembership(transaction, user, true);
      await scheduleTeam(transaction, user, new Date());
      const audit = (action: string, type: string, id: string, changedFields: string[] = []) =>
        queueAudit(transaction, [
          { actor: user.sub, clientId: orgId, action, target: { type, id }, changedFields },
        ]);
      switch (change.type) {
        case 'saveShift': {
          const id = await saveShift(transaction, orgId, change.input, change.id);
          await audit(change.id ? 'schedule.update_shift' : 'schedule.create_shift', 'shift', id, [
            'technicianId',
            'cityCode',
            'weekday',
            'startMinute',
            'endMinute',
          ]);
          break;
        }
        case 'deleteShift':
          await requireShift(transaction, orgId, change.id);
          await transaction.delete(shifts).where(eq(shifts.id, change.id));
          await audit('schedule.delete_shift', 'shift', change.id);
          break;
        case 'absence': {
          const { technicianId, date } = change.input;
          const [technician] = await transaction
            .select({ id: technicianProjections.userId })
            .from(technicianProjections)
            .where(and(technicianScope(orgId), eq(technicianProjections.userId, technicianId)));
          if (!technician) throw new NotFoundException('Technician not found');
          if (change.absent)
            await transaction.insert(absences).values({ technicianId, date }).onConflictDoNothing();
          else
            await transaction
              .delete(absences)
              .where(and(eq(absences.technicianId, technicianId), eq(absences.date, date)));
          await audit(
            change.absent ? 'schedule.mark_absence' : 'schedule.clear_absence',
            'technician',
            technicianId,
            ['date'],
          );
          break;
        }
        case 'substitute':
          await substitute(transaction, orgId, change.id, change.date, change.technicianId);
          await audit(
            change.technicianId ? 'schedule.set_substitute' : 'schedule.clear_substitute',
            'shift',
            change.id,
            ['date', 'technicianId'],
          );
          break;
        case 'settings':
          if (!orgId)
            throw new ForbiddenException('This setting is available for self-managed teams');
          await transaction
            .insert(scheduleSettings)
            .values({ orgId, notifyAllQualified: change.enabled })
            .onConflictDoUpdate({
              target: scheduleSettings.orgId,
              set: { notifyAllQualified: change.enabled },
            });
          await audit('schedule.update_settings', 'schedule_settings', orgId, [
            'notifyAllQualified',
          ]);
          break;
      }
    });
  }
}
