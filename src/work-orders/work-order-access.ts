import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { and, eq, or, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/database';
import {
  clientAccessProjections,
  clientModeProjections,
  clientTeamProjections,
} from '../database/maintenance-schema';
import { workOrders, type WorkOrder } from '../database/work-order-schema';
import { requireCurrentMembership } from '../projections/current-membership';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { canScheduleClient, schedulerRoles } from '../scheduling/schedule-team';

const assistedReportingRoles = ['platform_admin', 'dispatcher'];
const platformRoles = [...assistedReportingRoles, 'our_technician'];
const clientRolesWithFullAccess = ['client_admin', 'client_technician'];
export const workOrderMemberRoles = [...clientRolesWithFullAccess, 'client_user'];
export const workOrderRoles = [...platformRoles, ...workOrderMemberRoles];
export const workOrderAssignmentRoles = schedulerRoles;
export const workOrderTechnicianRoles = ['our_technician', 'client_technician'];

export function canAssistReporting(user: AuthenticatedUser) {
  return assistedReportingRoles.some((role) => user.roles.includes(role));
}

function supervisorScope(sub: string) {
  return sql`exists (
    select 1 from ${clientTeamProjections}
    join ${clientAccessProjections} on ${clientAccessProjections.orgId} = ${clientTeamProjections.orgId}
      and ${clientAccessProjections.revision} = ${clientTeamProjections.revision}
    cross join lateral jsonb_array_elements(${clientTeamProjections.snapshot}->'members') as member
    where ${clientTeamProjections.orgId} = ${workOrders.clientId}
      and ${clientTeamProjections.snapshot}->>'mode' = 'self'
      and ${clientTeamProjections.snapshot}->>'active' = 'true'
      and ${clientAccessProjections.snapshot}->>'active' = 'true'
      and ${clientAccessProjections.snapshot}->>'mode' = 'self'
      and ${clientAccessProjections.snapshot}->>'manualHold' = 'false'
      and ${clientAccessProjections.snapshot}->>'billingSuspendedAt' is null
      and coalesce(
        (${clientAccessProjections.snapshot}->>'cancelAt')::timestamptz,
        (${clientAccessProjections.snapshot}->>'graceEndsAt')::timestamptz,
        (${clientAccessProjections.snapshot}->>'endsAt')::timestamptz,
        (${clientAccessProjections.snapshot}->>'grantExpiresAt')::timestamptz,
        'infinity'::timestamptz
      ) > now()
      and member->>'userId' = ${sub}
      and member->>'role' = 'client_technician'
      and member->>'status' = 'active'
      and member->>'active' = 'true'
      and (member->'permissions') ? 'manage_maintenance'
  )`;
}

export function workOrderScope({ roles, sub, orgId }: AuthenticatedUser, allowSupervising = false) {
  const reported = eq(workOrders.reporterId, sub);
  const assigned = eq(workOrders.assigneeId, sub);
  if (roles.includes('platform_admin')) return;
  if (roles.includes('dispatcher')) {
    return or(
      reported,
      eq(workOrders.team, 'platform'),
      sql`exists (select 1 from ${clientModeProjections}
        where ${clientModeProjections.orgId} = ${workOrders.clientId}
        and ${clientModeProjections.maintenanceMode} = 'managed')`,
    );
  }
  if (roles.includes('our_technician')) {
    return or(reported, and(assigned, eq(workOrders.team, 'platform')));
  }
  if (typeof orgId !== 'string' || !orgId) return sql`false`;

  const client = eq(workOrders.clientId, orgId);
  if (roles.includes('client_admin')) return client;
  if (roles.includes('client_technician')) {
    return and(
      client,
      or(
        reported,
        and(assigned, eq(workOrders.team, 'client')),
        allowSupervising ? supervisorScope(sub) : undefined,
      ),
    );
  }
  return roles.includes('client_user') ? and(client, reported) : sql`false`;
}

export async function requireWorkOrder(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  id: string,
  lock = false,
  allowSupervising = false,
) {
  await requireCurrentMembership(transaction, user, lock);
  const query = transaction
    .select()
    .from(workOrders)
    .where(and(eq(workOrders.id, id), workOrderScope(user, allowSupervising)));
  const [order] = await (lock ? query.for('update') : query);
  if (!order) throw workOrderNotFound();
  return order;
}

export function workOrderNotFound() {
  return new NotFoundException({ code: 'WORK_ORDER_NOT_FOUND', message: 'Work order not found' });
}

export async function assignmentTeam(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  clientId: string,
  lock = false,
): Promise<WorkOrder['team']> {
  const query = transaction
    .select({ snapshot: clientAccessProjections.snapshot })
    .from(clientAccessProjections)
    .where(eq(clientAccessProjections.orgId, clientId));
  const [client] = await (lock ? query.for('share') : query);
  if (!client) {
    throw new ServiceUnavailableException({
      code: 'CLIENT_MODE_UNAVAILABLE',
      message: 'Client maintenance mode is unavailable',
    });
  }
  if (client.snapshot.mode === 'managed' && user.roles.includes('dispatcher') && !user.orgId)
    return 'platform';
  if (
    client.snapshot.mode === 'self' &&
    (await canScheduleClient(transaction, user, clientId, new Date()))
  )
    return 'client';
  throw new ForbiddenException('Technician assignment is forbidden for this work order');
}

export function isAssignedTechnician(user: AuthenticatedUser, order: WorkOrder) {
  const allowedRole =
    order.team === 'platform'
      ? user.roles.includes('our_technician')
      : user.roles.includes('client_technician') && user.orgId === order.clientId;
  return order.assigneeId === user.sub && allowedRole;
}

export function requireAssignedTechnician(user: AuthenticatedUser, order: WorkOrder) {
  if (!isAssignedTechnician(user, order)) {
    throw new ForbiddenException('Only the assigned technician can update this work order');
  }
}

export function canReviewWorkOrder(user: AuthenticatedUser, order: WorkOrder) {
  return (
    user.sub === order.reporterId ||
    (user.roles.includes('client_admin') && user.orgId === order.clientId)
  );
}
