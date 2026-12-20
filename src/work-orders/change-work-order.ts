import { ForbiddenException, UnprocessableEntityException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { eq, sql } from 'drizzle-orm';
import { Database, type DatabaseTransaction } from '../database/database';
import {
  workOrderRecord,
  workOrders,
  workOrderStatusHistory,
  type WorkOrder,
  type WorkOrderRecord,
} from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { dispatchEligibility, queueWorkOrderDispatch } from '../scheduling/work-order-dispatch';
import {
  assignmentTeam,
  canReviewWorkOrder,
  requireAssignedTechnician,
  requireWorkOrder,
} from './work-order-access';
import type { UpdateWorkOrderStatusDto } from './work-order-dto';
import { queueWorkOrderEvents } from './work-order-events';
import { invalidWorkOrderTransition, transitionWorkOrder } from './work-order-status';

type WorkOrderChange =
  | { type: 'assigned'; assigneeId: string }
  | { type: 'acknowledged' }
  | { type: 'status_changed'; status: UpdateWorkOrderStatusDto['status'] }
  | { type: 'confirmed' }
  | { type: 'reopened'; reason: string }
  | { type: 'cancelled'; reason: string };

const changeEvents = {
  assigned: 'WorkOrderAssigned',
  acknowledged: 'WorkOrderAcknowledged',
  status_changed: 'WorkOrderStatusChanged',
  confirmed: 'WorkOrderConfirmed',
  reopened: 'WorkOrderReopened',
  cancelled: 'WorkOrderCancelled',
} as const;

export class ChangeWorkOrderCommand extends Command<WorkOrderRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly change: WorkOrderChange,
  ) {
    super();
  }
}

@CommandHandler(ChangeWorkOrderCommand)
export class ChangeWorkOrderHandler implements ICommandHandler<ChangeWorkOrderCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, id, change }: ChangeWorkOrderCommand) {
    return this.database.client.transaction(async (transaction) => {
      const order = await requireWorkOrder(transaction, user, id, true, change.type === 'assigned');
      const now = new Date();
      const fields = await this.change(transaction, user, order, change, now);
      if (!fields) return workOrderRecord(order);

      const reason = 'reason' in change ? change.reason : undefined;
      const previousAssigneeId = change.type === 'reopened' ? order.assigneeId : undefined;
      const [saved] = await transaction
        .update(workOrders)
        .set({ ...fields, protectionRevision: sql`${workOrders.protectionRevision} + 1` })
        .where(eq(workOrders.id, id))
        .returning();
      await transaction.insert(workOrderStatusHistory).values({
        workOrderId: id,
        fromStatus: order.status,
        toStatus: saved.status,
        action: change.type,
        actorId: user.sub,
        assigneeId: previousAssigneeId === undefined ? saved.assigneeId : previousAssigneeId,
        reason,
        occurredAt: now,
      });
      await queueWorkOrderEvents(transaction, saved, changeEvents[change.type], order.status, now, {
        reason,
        previousAssigneeId,
      });
      if (change.type === 'reopened') await queueWorkOrderDispatch(transaction, saved.id, now);
      return workOrderRecord(saved);
    });
  }

  private async change(
    transaction: DatabaseTransaction,
    user: AuthenticatedUser,
    order: WorkOrder,
    change: WorkOrderChange,
    now: Date,
  ): Promise<Partial<WorkOrder> | undefined> {
    switch (change.type) {
      case 'assigned': {
        const team = await assignmentTeam(transaction, user, order.clientId, true);
        const status =
          order.status === 'assigned'
            ? order.status
            : transitionWorkOrder(order.status, 'assigned');
        const eligibility = await dispatchEligibility(transaction, order, now, true);
        const technician =
          eligibility?.team === team
            ? eligibility.technicians.find(({ userId }) => userId === change.assigneeId)
            : undefined;
        if (!technician) {
          throw new UnprocessableEntityException({
            code: 'WORK_ORDER_TECHNICIAN_INELIGIBLE',
            message: 'Technician is unavailable for this work order',
          });
        }
        if (
          status === order.status &&
          team === order.team &&
          technician.userId === order.assigneeId
        )
          return;
        return { status, team, assigneeId: technician.userId, acknowledgedAt: null };
      }
      case 'acknowledged':
        requireAssignedTechnician(user, order);
        if (order.acknowledgedAt) return;
        if (order.status !== 'assigned') {
          throw invalidWorkOrderTransition('Only assigned work orders can be acknowledged');
        }
        return { acknowledgedAt: now };
      case 'status_changed':
        requireAssignedTechnician(user, order);
        return { status: transitionWorkOrder(order.status, change.status) };
      case 'confirmed':
      case 'reopened': {
        if (!canReviewWorkOrder(user, order)) {
          throw new ForbiddenException(
            'Only the reporter or client admin can review this work order',
          );
        }
        const status = transitionWorkOrder(order.status, change.type);
        return change.type === 'reopened'
          ? { status, assigneeId: null, acknowledgedAt: null }
          : { status };
      }
      case 'cancelled':
        if (
          !canReviewWorkOrder(user, order) &&
          !user.roles.some((role) => role === 'dispatcher' || role === 'platform_admin')
        ) {
          throw new ForbiddenException('Work order cancellation is forbidden');
        }
        return { status: transitionWorkOrder(order.status, 'cancelled') };
    }
  }
}
