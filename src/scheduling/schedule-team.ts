import { ForbiddenException } from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/database';
import {
  clientAccessProjections,
  clientTeamProjections,
  technicianProjections,
} from '../database/maintenance-schema';
import { shifts } from '../database/schedule-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { activeClientMember } from '../work-orders/work-order-coverage';

export const schedulerRoles = ['dispatcher', 'client_admin', 'client_technician'] as const;
export type Technician = typeof technicianProjections.$inferSelect;

export function cityCode(city: string) {
  return city
    .trim()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function technicianScope(orgId: string | null) {
  return and(
    eq(technicianProjections.role, orgId ? 'client_technician' : 'our_technician'),
    orgId ? eq(technicianProjections.orgId, orgId) : isNull(technicianProjections.orgId),
  );
}

export function shiftScope(orgId: string | null) {
  return orgId ? eq(shifts.orgId, orgId) : isNull(shifts.orgId);
}

export function technicianServesCity(technician: Technician, city: string) {
  return technician.active && technician.cityCodes.some((code) => cityCode(code) === city);
}

export async function canScheduleClient(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  orgId: string,
  now: Date,
) {
  if (user.orgId !== orgId) return false;
  const [record] = await transaction
    .select({ access: clientAccessProjections.snapshot, team: clientTeamProjections.snapshot })
    .from(clientAccessProjections)
    .leftJoin(clientTeamProjections, eq(clientTeamProjections.orgId, clientAccessProjections.orgId))
    .where(eq(clientAccessProjections.orgId, orgId));
  if (record?.access.mode !== 'self') return false;
  const member = activeClientMember(record.access, user, now);
  if (member?.role === 'client_admin') return true;
  return (
    member?.role === 'client_technician' &&
    record.team?.mode === 'self' &&
    record.team.active &&
    record.team.membershipRevision === record.access.membershipRevision &&
    record.team.members.some(
      ({ userId, active, status, role, permissions }) =>
        userId === user.sub &&
        active &&
        status === 'active' &&
        role === 'client_technician' &&
        permissions.includes('manage_maintenance'),
    )
  );
}

export async function scheduleTeam(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  now: Date,
) {
  if (user.roles.includes('dispatcher') && !user.orgId) return null;
  if (
    typeof user.orgId === 'string' &&
    (await canScheduleClient(transaction, user, user.orgId, now))
  )
    return user.orgId;
  throw new ForbiddenException('Maintenance scheduling is forbidden for this team');
}

export function lockSchedule(transaction: DatabaseTransaction, orgId: string | null) {
  return transaction.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${'maintenance:schedule:' + (orgId ?? 'platform')}, 0))`,
  );
}
