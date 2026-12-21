import {
  BadRequestException,
  ForbiddenException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { eq, sql } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import { DashboardCache } from '../dashboard/dashboard-cache';
import { Database, type DatabaseTransaction } from '../database/database';
import {
  workOrderRecord,
  workOrders,
  workOrderStatusHistory,
  type WorkOrder,
  type WorkOrderRecord,
} from '../database/work-order-schema';
import { requireCurrentMembership } from '../projections/current-membership';
import {
  dispatchEligibility,
  queueWorkOrderDispatch,
  stopUrgentOfferCheck,
} from '../scheduling/work-order-dispatch';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import {
  assignmentTeam,
  canReviewWorkOrder,
  requireAssignedTechnician,
  requireWorkOrder,
} from './work-order-access';
import {
  acceptManagedVisit,
  authorizeManagedWork,
  settleWorkOrderVisit,
} from './work-order-billing';
import type { UpdateWorkOrderStatusDto } from './work-order-dto';
import { previousWorkOrderAssignee, queueWorkOrderEvents } from './work-order-events';
import { isEligibleForOffer, lockWorkOrderOffer } from './work-order-offers';
import { invalidWorkOrderTransition, transitionWorkOrder } from './work-order-status';

type WorkOrderChange =
  | { type: 'assigned'; assigneeId: string }
  | { type: 'claimed' }
  | { type: 'acknowledged' }
  | { type: 'status_changed'; input: UpdateWorkOrderStatusDto }
  | { type: 'confirmed' }
  | { type: 'reopened'; reason: string }
  | { type: 'cancelled'; reason: string };

const changeEvents = {
  assigned: 'WorkOrderAssigned',
  claimed: 'WorkOrderAssigned',
  acknowledged: 'WorkOrderAcknowledged',
  status_changed: 'WorkOrderStatusChanged',
  confirmed: 'WorkOrderConfirmed',
  reopened: 'WorkOrderReopened',
  cancelled: 'WorkOrderCancelled',
} as const;

function unavailableTechnician() {
  return new UnprocessableEntityException({
    code: 'WORK_ORDER_TECHNICIAN_INELIGIBLE',
    message: 'Technician is unavailable for this work order',
  });
}

type StatusDetails = Pick<
  UpdateWorkOrderStatusDto,
  'etaMinMinutes' | 'etaMaxMinutes' | 'note' | 'workSummary'
>;

function statusDetails({
  status,
  etaMinMinutes,
  etaMaxMinutes,
  note,
  workSummary,
}: UpdateWorkOrderStatusDto): StatusDetails {
  if (status === 'en_route') {
    if (
      etaMinMinutes === undefined ||
      etaMaxMinutes === undefined ||
      etaMinMinutes > etaMaxMinutes ||
      !note?.trim() ||
      workSummary !== undefined
    ) {
      throw new BadRequestException('An ordered ETA range and note are required when en route');
    }
    return { etaMinMinutes, etaMaxMinutes, note };
  }
  if (etaMinMinutes !== undefined || etaMaxMinutes !== undefined || note !== undefined) {
    throw new BadRequestException('An ETA and note are only allowed when en route');
  }
  if (status === 'done' ? !workSummary?.trim() : workSummary !== undefined) {
    throw new BadRequestException('A work summary is required when marking the work order done');
  }
  return { workSummary };
}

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
  constructor(
    private readonly database: Database,
    private readonly dashboard: DashboardCache,
  ) {}

  async execute({ user, id, change }: ChangeWorkOrderCommand) {
    const { order, changed } = await this.database.client.transaction(async (transaction) => {
      if (change.type === 'claimed') await requireCurrentMembership(transaction, user, true);
      const order =
        change.type === 'claimed'
          ? await lockWorkOrderOffer(transaction, user, id)
          : await requireWorkOrder(transaction, user, id, true, change.type === 'assigned');
      const now = new Date();
      const fields = await this.change(transaction, user, order, change, now);
      if (!fields) return { order, changed: false };

      const performingWork =
        change.type === 'status_changed' &&
        ['en_route', 'in_progress', 'done'].includes(change.input.status);
      if (change.type === 'claimed' || change.type === 'acknowledged' || performingWork) {
        const visit = await acceptManagedVisit(transaction, { ...order, ...fields }, user.sub, now);
        if (visit && performingWork) {
          await authorizeManagedWork(transaction, visit, { checkEstimate: true });
        }
      }

      const reason = 'reason' in change ? change.reason : undefined;
      const assigned = change.type === 'assigned' || change.type === 'claimed';
      const previousAssigneeId =
        assigned || change.type === 'reopened'
          ? await previousWorkOrderAssignee(transaction, order)
          : null;
      const details: StatusDetails =
        change.type === 'status_changed' ? statusDetails(change.input) : {};
      const [saved] = await transaction
        .update(workOrders)
        .set({ ...fields, protectionRevision: sql`${workOrders.protectionRevision} + 1` })
        .where(eq(workOrders.id, id))
        .returning();
      const history: (typeof workOrderStatusHistory.$inferInsert)[] = [
        {
          workOrderId: id,
          fromStatus: order.status,
          toStatus: saved.status,
          action: change.type === 'claimed' ? 'assigned' : change.type,
          actorId: user.sub,
          assigneeId: change.type === 'reopened' ? previousAssigneeId : saved.assigneeId,
          reason,
          ...details,
          occurredAt: now,
        },
      ];
      if (change.type === 'claimed') {
        history.push({ ...history[0], action: 'acknowledged', fromStatus: saved.status });
      }
      await transaction.insert(workOrderStatusHistory).values(history);
      await queueWorkOrderEvents(transaction, saved, changeEvents[change.type], order.status, now, {
        reason,
        previousAssigneeId,
        acknowledged: change.type === 'claimed',
        etaMinMinutes: details.etaMinMinutes,
        etaMaxMinutes: details.etaMaxMinutes,
      });
      await queueAudit(
        transaction,
        [
          {
            actor: user.sub,
            clientId: saved.clientId,
            action: `work_order.${change.type}`,
            target: { type: 'work_order', id: saved.id },
            changedFields: Object.entries({ ...fields, ...details, reason })
              .filter(([, value]) => value !== undefined)
              .map(([key]) => key),
          },
        ],
        now,
      );
      if (change.type === 'confirmed' || change.type === 'cancelled') {
        await settleWorkOrderVisit(transaction, saved, now);
      }
      if (change.type === 'reopened') await queueWorkOrderDispatch(transaction, saved.id, now);
      if (assigned || change.type === 'cancelled')
        await stopUrgentOfferCheck(transaction, saved.id);
      return { order: saved, changed: true };
    });
    if (changed) await this.dashboard.invalidate(order.clientId);
    return workOrderRecord(order);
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
        const eligibility = await dispatchEligibility(transaction, order, now, { lock: true });
        const technician =
          eligibility?.team === team
            ? eligibility.technicians.find(({ userId }) => userId === change.assigneeId)
            : undefined;
        if (!technician) throw unavailableTechnician();
        if (
          status === order.status &&
          team === order.team &&
          technician.userId === order.assigneeId
        )
          return;
        return { status, team, assigneeId: technician.userId, acknowledgedAt: null };
      }
      case 'claimed': {
        const eligibility = await dispatchEligibility(transaction, order, now);
        if (!eligibility || !isEligibleForOffer(eligibility, user, now))
          throw unavailableTechnician();
        return {
          status: transitionWorkOrder(order.status, 'assigned'),
          team: eligibility.team,
          assigneeId: user.sub,
          acknowledgedAt: now,
        };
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
        return { status: transitionWorkOrder(order.status, change.input.status) };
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
