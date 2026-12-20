import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, count, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { Database, type DatabaseTransaction } from '../database/database';
import {
  clientAccessProjections,
  clientPlanProjections,
  clientTeamProjections,
  nodeProjections,
} from '../database/maintenance-schema';
import { workOrderDispatchQueue } from '../database/schedule-schema';
import { workOrderEvents, workOrders, type WorkOrder } from '../database/work-order-schema';
import { currentPaidPlan, hasClientAccess } from '../work-orders/work-order-coverage';
import { previousWorkOrderAssignee, workOrderEventTarget } from '../work-orders/work-order-events';
import { isClaimableWorkOrder, openWorkOrderStatuses } from '../work-orders/work-order-status';
import { afterPaidMinutes, localTime, planOpening } from './schedule-calendar';
import { notifyAllQualified, scheduledWork } from './schedule-store';
import { cityCode, lockSchedule } from './schedule-team';

const urgentResponseMinutes = 10;
const retryDelayMs = 60_000;

async function readDispatchPolicy(transaction: DatabaseTransaction, order: WorkOrder, now: Date) {
  const [state] = await transaction
    .select({
      access: clientAccessProjections.snapshot,
      plan: clientPlanProjections.snapshot,
      team: clientTeamProjections.snapshot,
      siteRef: nodeProjections.siteRef,
    })
    .from(clientAccessProjections)
    .leftJoin(clientPlanProjections, eq(clientPlanProjections.orgId, clientAccessProjections.orgId))
    .leftJoin(clientTeamProjections, eq(clientTeamProjections.orgId, clientAccessProjections.orgId))
    .leftJoin(
      nodeProjections,
      and(
        eq(nodeProjections.nodeId, order.nodeId),
        eq(nodeProjections.clientId, order.clientId),
        eq(nodeProjections.active, true),
      ),
    )
    .where(eq(clientAccessProjections.orgId, order.clientId));
  if (
    !state ||
    !hasClientAccess(state.access, now) ||
    !state.plan ||
    state.plan.membershipRevision !== state.access.membershipRevision ||
    state.plan.mode !== state.access.mode ||
    (state.team && state.team.membershipRevision !== state.access.membershipRevision)
  )
    return;

  const plan = currentPaidPlan(state.access, state.plan, now);
  const siteRef = order.siteRef ?? state.siteRef;
  const site = plan?.sites.find(({ ref }) => ref === siteRef);
  if (!plan || !site) return;
  const orgId = plan.mode === 'self' ? order.clientId : null;
  const siteCity = state.team?.siteCities?.find(({ ref }) => ref === site.ref);
  const city = siteCity ? (siteCity.cityCode ?? '') : cityCode(site.city);
  const opening = planOpening(plan, site, now);
  const team = orgId ? ('client' as const) : ('platform' as const);
  return { access: state.access, city, opening, orgId, plan, site, team };
}

export async function dispatchEligibility(
  transaction: DatabaseTransaction,
  order: WorkOrder,
  now: Date,
  {
    lock = false,
    roster,
  }: {
    lock?: boolean;
    roster?: Awaited<ReturnType<typeof scheduledWork>>;
  } = {},
) {
  const policy = await readDispatchPolicy(transaction, order, now);
  if (!policy) return;
  const { city, opening, orgId } = policy;
  if (!city || !opening || opening > now) return { ...policy, technicians: [] };
  if (lock) await lockSchedule(transaction, orgId);

  const { date, minute } = localTime(now);
  const { occurrences, technicians } = roster ?? (await scheduledWork(transaction, orgId, date, 1));
  const onDuty = new Set(
    occurrences
      .filter(
        (shift) =>
          shift.cityCode === city &&
          shift.available &&
          shift.startMinute <= minute &&
          minute < shift.endMinute,
      )
      .map(({ effectiveId }) => effectiveId),
  );
  return {
    ...policy,
    technicians: technicians.filter(
      (technician) =>
        onDuty.has(technician.userId) &&
        (technician.allSkills || technician.skills.includes(order.category)),
    ),
  };
}

export async function technicianWorkload(transaction: DatabaseTransaction, ids: string[]) {
  if (!ids.length) return new Map<string, number>();
  const counts = await transaction
    .select({ id: workOrders.assigneeId, openJobs: count() })
    .from(workOrders)
    .where(
      and(inArray(workOrders.assigneeId, ids), inArray(workOrders.status, openWorkOrderStatuses)),
    )
    .groupBy(workOrders.assigneeId);
  return new Map(counts.map(({ id, openJobs }) => [id ?? '', openJobs]));
}

export function queueWorkOrderDispatch(
  transaction: DatabaseTransaction,
  workOrderId: string,
  readyAt: Date,
) {
  return transaction
    .insert(workOrderDispatchQueue)
    .values({ workOrderId, readyAt })
    .onConflictDoUpdate({
      target: workOrderDispatchQueue.workOrderId,
      set: {
        readyAt,
        outcome: null,
        recipientIds: [],
        offeredAt: null,
        urgentCheckAt: null,
        urgentEscalatedAt: null,
      },
    });
}

export function stopUrgentOfferCheck(transaction: DatabaseTransaction, workOrderId: string) {
  return transaction
    .update(workOrderDispatchQueue)
    .set({ urgentCheckAt: null })
    .where(eq(workOrderDispatchQueue.workOrderId, workOrderId));
}

@Injectable()
export class WorkOrderDispatch implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkOrderDispatch.name);
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;

  constructor(private readonly database: Database) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.pending ??= this.run()
        .catch((error: unknown) => this.logger.error(error))
        .finally(() => {
          this.pending = undefined;
        });
    }, 5_000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.pending;
  }

  async run() {
    for (let index = 0; this.timer && index < 25; index += 1) {
      if (!(await this.dispatchNext(new Date()))) break;
    }
  }

  dispatchNext(now: Date) {
    return this.database.client.transaction(async (transaction) => {
      const [entry] = await transaction
        .select({ order: workOrders })
        .from(workOrderDispatchQueue)
        .innerJoin(workOrders, eq(workOrders.id, workOrderDispatchQueue.workOrderId))
        .where(
          or(
            and(isNull(workOrderDispatchQueue.outcome), lte(workOrderDispatchQueue.readyAt, now)),
            lte(workOrderDispatchQueue.urgentCheckAt, now),
          ),
        )
        .orderBy(
          sql`coalesce(${workOrderDispatchQueue.urgentCheckAt}, ${workOrderDispatchQueue.readyAt})`,
          workOrderDispatchQueue.workOrderId,
        )
        .limit(1)
        .for('update', { of: workOrders, skipLocked: true });
      if (!entry) return false;

      const { order } = entry;
      const row = eq(workOrderDispatchQueue.workOrderId, order.id);
      const [queued] = await transaction.select().from(workOrderDispatchQueue).where(row);
      if (!queued) return true;
      const ready = queued.outcome === null && queued.readyAt <= now;
      const urgent =
        queued.outcome === 'offered' && queued.urgentCheckAt && queued.urgentCheckAt <= now;
      if (!ready && !urgent) return true;
      if (!isClaimableWorkOrder(order.status) || order.assigneeId || order.acknowledgedAt) {
        if (ready) await transaction.delete(workOrderDispatchQueue).where(row);
        else await stopUrgentOfferCheck(transaction, order.id);
        return true;
      }

      if (urgent) {
        if (order.priority === 'urgent' && queued.offeredAt && !queued.urgentEscalatedAt) {
          await this.escalateUrgentOffer(transaction, order, queued.offeredAt, now);
        } else {
          await stopUrgentOfferCheck(transaction, order.id);
        }
        return true;
      }

      const eligibility = await dispatchEligibility(transaction, order, now, { lock: true });
      if (!eligibility || (eligibility.opening && eligibility.opening > now)) {
        const readyAt = eligibility?.opening ?? new Date(now.getTime() + retryDelayMs);
        await queueWorkOrderDispatch(transaction, order.id, readyAt);
        return true;
      }

      const target = workOrderEventTarget(
        order,
        now,
        await previousWorkOrderAssignee(transaction, order),
      );
      const { team, city, opening, technicians } = eligibility;
      if (technicians.length) {
        const candidates = technicians.map(({ userId }) => userId);
        const all = await notifyAllQualified(
          transaction,
          team === 'client' ? order.clientId : null,
        );
        const workload = all
          ? new Map<string, number>()
          : await technicianWorkload(transaction, candidates);
        candidates.sort(
          (a, b) => (workload.get(a) ?? 0) - (workload.get(b) ?? 0) || a.localeCompare(b),
        );
        const recipientIds = all ? candidates : candidates.slice(0, 1);
        await transaction.insert(workOrderEvents).values({
          type: 'WorkOrderOffered',
          occurredAt: now,
          data: { ...target, recipientIds },
        });
        const urgentCheckAt =
          order.priority === 'urgent'
            ? afterPaidMinutes(eligibility.plan, eligibility.site, now, urgentResponseMinutes)
            : null;
        await transaction
          .update(workOrderDispatchQueue)
          .set({ outcome: 'offered', recipientIds, offeredAt: now, urgentCheckAt })
          .where(row);
      } else {
        const reason = opening ? 'uncovered_shift' : 'service_hours_unavailable';
        await transaction.insert(workOrderEvents).values({
          type: 'WorkOrderCoverageEscalated',
          occurredAt: now,
          data: { ...target, team, cityCode: city, reason },
        });
        await transaction.update(workOrderDispatchQueue).set({ outcome: reason }).where(row);
      }
      return true;
    });
  }

  private async escalateUrgentOffer(
    transaction: DatabaseTransaction,
    order: WorkOrder,
    offeredAt: Date,
    now: Date,
  ) {
    const policy = await readDispatchPolicy(transaction, order, now);
    const deadline =
      policy && afterPaidMinutes(policy.plan, policy.site, offeredAt, urgentResponseMinutes);
    const row = eq(workOrderDispatchQueue.workOrderId, order.id);
    if (!policy?.opening || !deadline || policy.opening > now || deadline > now) {
      const nextCheck = Math.max(policy?.opening?.getTime() ?? 0, deadline?.getTime() ?? 0);
      await transaction
        .update(workOrderDispatchQueue)
        .set({
          urgentCheckAt: new Date(
            nextCheck > now.getTime() ? nextCheck : now.getTime() + retryDelayMs,
          ),
        })
        .where(row);
      return;
    }

    const target = workOrderEventTarget(
      order,
      now,
      await previousWorkOrderAssignee(transaction, order),
    );
    await transaction.insert(workOrderEvents).values({
      type: 'WorkOrderUrgentOfferEscalated',
      occurredAt: now,
      data: {
        ...target,
        team: policy.team,
        cityCode: policy.city,
        reason: 'urgent_offer_unanswered',
      },
    });
    await transaction
      .update(workOrderDispatchQueue)
      .set({ urgentEscalatedAt: now, urgentCheckAt: null })
      .where(row);
  }
}
