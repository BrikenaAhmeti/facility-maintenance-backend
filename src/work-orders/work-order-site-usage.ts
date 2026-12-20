import { UnprocessableEntityException } from '@nestjs/common';
import { and, count, eq, notInArray, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/database';
import {
  clientAccessProjections,
  clientPlanProjections,
  nodeProjections,
} from '../database/maintenance-schema';
import {
  workOrderSiteUsage,
  workOrderVisits,
  type WorkOrderRates,
  type WorkOrderSiteUsage,
} from '../database/work-order-billing-schema';
import { workOrderEvents, workOrders, type WorkOrder } from '../database/work-order-schema';
import type { ClientPlanSnapshotEvent } from '../projections/snapshot-events';
import { localTime } from '../scheduling/schedule-calendar';
import { isRecord } from '../shared/event';
import { clientPlanUnavailable, currentPaidPlan, hasClientAccess } from './work-order-coverage';

export const resolvedWorkOrderStatuses = ['confirmed', 'cancelled'] as const;

export function lockWorkOrderSiteUsage(transaction: DatabaseTransaction, clientId: string) {
  const key = `work-orders:site-usage:${clientId}`;
  return transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export async function readWorkOrderSite(transaction: DatabaseTransaction, order: WorkOrder) {
  if (order.siteRef) return order.siteRef;
  const rootId = order.locationPath[0]?.id ?? order.nodeId;
  const [root] = await transaction
    .select({ siteRef: nodeProjections.siteRef })
    .from(nodeProjections)
    .where(and(eq(nodeProjections.nodeId, rootId), eq(nodeProjections.clientId, order.clientId)));
  return root?.siteRef;
}

function visitYear(now: Date) {
  return Number(localTime(now).date.slice(0, 4));
}

function includedVisitLimit(plan: ClientPlanSnapshotEvent | undefined | null) {
  const limit = isRecord(plan?.limits) ? plan.limits.visitsPerSitePerYear : null;
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 ? limit : null;
}

async function countSiteVisits(
  transaction: DatabaseTransaction,
  clientId: string,
  siteRef: string,
  year: number,
) {
  const reserved = sql`${workOrderVisits.state} = 'reserved'`;
  const consumed = sql`${workOrderVisits.state} = 'consumed'`;
  const included = workOrderVisits.included;
  const [counts] = await transaction
    .select({
      reservedVisits: sql`count(*) filter (where ${reserved})`.mapWith(Number),
      consumedVisits: sql`count(*) filter (where ${consumed})`.mapWith(Number),
      reservedIncludedVisits: sql`count(*) filter (where ${reserved} and ${included})`.mapWith(
        Number,
      ),
      consumedIncludedVisits: sql`count(*) filter (where ${consumed} and ${included})`.mapWith(
        Number,
      ),
    })
    .from(workOrderVisits)
    .where(
      and(
        eq(workOrderVisits.clientId, clientId),
        eq(workOrderVisits.siteRef, siteRef),
        eq(workOrderVisits.year, year),
      ),
    );
  return counts;
}

export async function queueWorkOrderSiteUsage(
  transaction: DatabaseTransaction,
  clientId: string,
  siteRef: string,
  occurredAt: Date,
) {
  const year = visitYear(occurredAt);
  const [plan] = await transaction
    .select({ snapshot: clientPlanProjections.snapshot })
    .from(clientPlanProjections)
    .where(eq(clientPlanProjections.orgId, clientId));
  const snapshot = plan?.snapshot;
  const siteOnPlan = snapshot?.sites.some(({ ref }) => ref === siteRef) ?? false;
  const [{ unresolvedJobs }] = await transaction
    .select({ unresolvedJobs: count() })
    .from(workOrders)
    .leftJoin(
      nodeProjections,
      and(
        eq(nodeProjections.clientId, clientId),
        eq(
          nodeProjections.nodeId,
          sql`coalesce(${workOrders.locationPath}->0->>'id', ${workOrders.nodeId})`,
        ),
      ),
    )
    .where(
      and(
        eq(workOrders.clientId, clientId),
        eq(sql`coalesce(${workOrders.siteRef}, ${nodeProjections.siteRef})`, siteRef),
        notInArray(workOrders.status, [...resolvedWorkOrderStatuses]),
      ),
    );
  const visits = await countSiteVisits(transaction, clientId, siteRef, year);
  const [{ revision }] = await transaction
    .insert(workOrderSiteUsage)
    .values({ clientId, siteRef })
    .onConflictDoUpdate({
      target: [workOrderSiteUsage.clientId, workOrderSiteUsage.siteRef],
      set: { revision: sql`${workOrderSiteUsage.revision} + 1` },
    })
    .returning({ revision: workOrderSiteUsage.revision });
  const data: WorkOrderSiteUsage = {
    clientId,
    siteRef,
    year,
    revision,
    membershipRevision: snapshot?.membershipRevision ?? null,
    subscriptionId: snapshot?.subscriptionId ?? null,
    planVersionId: snapshot?.planVersionId ?? null,
    siteOnPlan,
    includedVisitLimit:
      siteOnPlan && snapshot?.mode === 'managed' ? includedVisitLimit(snapshot) : null,
    ...visits,
    unresolvedJobs,
  };
  await transaction
    .insert(workOrderEvents)
    .values({ type: 'WorkOrderSiteUsageChanged', occurredAt, data });
}

export async function readWorkOrderVisit(transaction: DatabaseTransaction, workOrderId: string) {
  const [visit] = await transaction
    .select()
    .from(workOrderVisits)
    .where(eq(workOrderVisits.workOrderId, workOrderId));
  return visit;
}

export async function reserveWorkOrderVisit(
  transaction: DatabaseTransaction,
  order: WorkOrder,
  rates: WorkOrderRates,
  now: Date,
) {
  const siteRef = await readWorkOrderSite(transaction, order);
  if (!siteRef) return;
  await lockWorkOrderSiteUsage(transaction, order.clientId);
  const [state] = await transaction
    .select({ access: clientAccessProjections.snapshot, plan: clientPlanProjections.snapshot })
    .from(clientAccessProjections)
    .leftJoin(clientPlanProjections, eq(clientPlanProjections.orgId, clientAccessProjections.orgId))
    .where(eq(clientAccessProjections.orgId, order.clientId));
  if (!state) throw clientPlanUnavailable();
  const plan = currentPaidPlan(state.access, state.plan, now);
  if (!plan?.subscriptionId || plan.mode !== 'managed' || !hasClientAccess(state.access, now)) {
    throw new UnprocessableEntityException({
      code: 'CLIENT_PLAN_REQUIRED',
      message: 'An active managed plan is required to accept this work order',
    });
  }
  if (!plan.sites.some(({ ref }) => ref === siteRef)) {
    throw new UnprocessableEntityException({
      code: 'WORK_ORDER_SITE_INACTIVE',
      message: 'This location is outside the active paid sites',
    });
  }
  const year = visitYear(now);
  const limit = includedVisitLimit(plan);
  const visits = await countSiteVisits(transaction, order.clientId, siteRef, year);
  const [visit] = await transaction
    .insert(workOrderVisits)
    .values({
      workOrderId: order.id,
      clientId: order.clientId,
      siteRef,
      subscriptionId: plan.subscriptionId,
      year,
      included:
        limit === null || visits.reservedIncludedVisits + visits.consumedIncludedVisits < limit,
      rates,
      reservedAt: now,
    })
    .returning();
  await queueWorkOrderSiteUsage(transaction, order.clientId, siteRef, now);
  return visit;
}
