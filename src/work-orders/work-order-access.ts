import { ForbiddenException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { and, arrayContains, eq, isNull, or, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/database';
import { clientModeProjections, technicianProjections } from '../database/maintenance-schema';
import { workOrders, type WorkOrder } from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';

const assistedReportingRoles = ['platform_admin', 'dispatcher'];
const platformRoles = [...assistedReportingRoles, 'our_technician'];
const clientRolesWithFullAccess = ['client_admin', 'client_technician'];
export const workOrderRoles = [...platformRoles, ...clientRolesWithFullAccess, 'client_user'];
export const workOrderAssignmentRoles = ['dispatcher', 'client_admin'];
export const workOrderTechnicianRoles = ['our_technician', 'client_technician'];

export function canReportItem(
  user: AuthenticatedUser,
  clientId: string,
  unitId: string | null,
  mode: (typeof clientModeProjections.$inferSelect)['maintenanceMode'] | null,
) {
  if (assistedReportingRoles.some((role) => user.roles.includes(role))) return mode === 'managed';
  if (user.orgId !== clientId) return false;
  if (clientRolesWithFullAccess.some((role) => user.roles.includes(role))) return true;

  return (
    user.roles.includes('client_user') &&
    (unitId === null ||
      (Array.isArray(user.unitIds) &&
        user.unitIds.some(
          (id: unknown) => typeof id === 'string' && id.toLowerCase() === unitId.toLowerCase(),
        )))
  );
}

export function workOrderScope({ roles, sub, orgId }: AuthenticatedUser) {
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
    return and(client, or(reported, and(assigned, eq(workOrders.team, 'client'))));
  }
  return roles.includes('client_user') ? and(client, reported) : sql`false`;
}

export async function requireWorkOrder(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  id: string,
  lock = false,
) {
  const query = transaction
    .select()
    .from(workOrders)
    .where(and(eq(workOrders.id, id), workOrderScope(user)));
  const [order] = await (lock ? query.for('update') : query);
  if (!order)
    throw new NotFoundException({ code: 'WORK_ORDER_NOT_FOUND', message: 'Work order not found' });
  return order;
}

export async function assignmentTeam(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  clientId: string,
  lock = false,
): Promise<WorkOrder['team']> {
  const query = transaction
    .select({ mode: clientModeProjections.maintenanceMode })
    .from(clientModeProjections)
    .where(eq(clientModeProjections.orgId, clientId));
  const [client] = await (lock ? query.for('share') : query);
  if (!client) {
    throw new ServiceUnavailableException({
      code: 'CLIENT_MODE_UNAVAILABLE',
      message: 'Client maintenance mode is unavailable',
    });
  }
  if (client.mode === 'managed' && user.roles.includes('dispatcher')) return 'platform';
  if (client.mode === 'self' && user.roles.includes('client_admin') && user.orgId === clientId)
    return 'client';
  throw new ForbiddenException('Technician assignment is forbidden for this work order');
}

export function eligibleTechnicians(team: WorkOrder['team'], clientId: string, category: string) {
  return and(
    eq(technicianProjections.active, true),
    eq(technicianProjections.role, team === 'platform' ? 'our_technician' : 'client_technician'),
    team === 'platform'
      ? isNull(technicianProjections.orgId)
      : eq(technicianProjections.orgId, clientId),
    arrayContains(technicianProjections.skills, [category]),
  );
}

export function requireAssignedTechnician(user: AuthenticatedUser, order: WorkOrder) {
  const allowedRole =
    order.team === 'platform'
      ? user.roles.includes('our_technician')
      : user.roles.includes('client_technician') && user.orgId === order.clientId;
  if (order.assigneeId !== user.sub || !allowedRole) {
    throw new ForbiddenException('Only the assigned technician can update this work order');
  }
}

export function canReviewWorkOrder(user: AuthenticatedUser, order: WorkOrder) {
  return (
    user.sub === order.reporterId ||
    (user.roles.includes('client_admin') && user.orgId === order.clientId)
  );
}
