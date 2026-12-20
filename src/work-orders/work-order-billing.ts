import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/database';
import {
  workOrderEstimates,
  workOrderRates,
  workOrderVisits,
  type EstimatedPart,
  type WorkOrderCharges,
  type WorkOrderCost,
  type WorkOrderEstimate,
  type WorkOrderRates,
  type WorkOrderVisit,
} from '../database/work-order-billing-schema';
import {
  workOrderEvents,
  workOrderLogs,
  workOrderParts,
  type WorkOrder,
} from '../database/work-order-schema';
import { invalidWorkOrderTransition } from './work-order-status';
import {
  lockWorkOrderSiteUsage,
  queueWorkOrderSiteUsage,
  readWorkOrderSite,
  readWorkOrderVisit,
  reserveWorkOrderVisit,
  resolvedWorkOrderStatuses,
} from './work-order-site-usage';

const includedMinutes = 60;

type WorkOrderWork = { minutes: number; parts: EstimatedPart[] };

export function isResolvedWorkOrder(order: WorkOrder) {
  return resolvedWorkOrderStatuses.some((status) => status === order.status);
}

export async function readWorkOrderRates(
  transaction: DatabaseTransaction,
): Promise<WorkOrderRates> {
  const [rates] = await transaction
    .select({
      hourlyRateCents: workOrderRates.hourlyRateCents,
      extraVisitCents: workOrderRates.extraVisitCents,
    })
    .from(workOrderRates)
    .where(eq(workOrderRates.id, 1));
  if (!rates) throw new ServiceUnavailableException('Work order rates are unavailable');
  return rates;
}

export async function latestWorkOrderEstimate(
  transaction: DatabaseTransaction,
  workOrderId: string,
) {
  const [estimate] = await transaction
    .select()
    .from(workOrderEstimates)
    .where(eq(workOrderEstimates.workOrderId, workOrderId))
    .orderBy(desc(workOrderEstimates.revision))
    .limit(1);
  return estimate;
}

export async function readManagedWork(transaction: DatabaseTransaction, workOrderId: string) {
  const [{ minutes }] = await transaction
    .select({ minutes: sql`coalesce(sum(${workOrderLogs.minutes}), 0)`.mapWith(Number) })
    .from(workOrderLogs)
    .where(and(eq(workOrderLogs.workOrderId, workOrderId), eq(workOrderLogs.managedCharge, true)));
  const parts = await transaction
    .select({
      name: workOrderParts.name,
      quantity: sql`sum(${workOrderParts.quantity})`.mapWith(Number),
      unitPriceCents: sql`${workOrderParts.unitPrice} * 100`.mapWith(Number),
    })
    .from(workOrderParts)
    .where(and(eq(workOrderParts.workOrderId, workOrderId), eq(workOrderParts.managedCharge, true)))
    .groupBy(workOrderParts.name, workOrderParts.unitPrice)
    .orderBy(workOrderParts.name, workOrderParts.unitPrice);
  return { minutes, parts };
}

function cents(value: bigint) {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestException('The work order amount is too large');
  }
  return Number(value);
}

export function priceManagedWork(
  { minutes, parts }: WorkOrderWork,
  rates: WorkOrderRates,
  includedVisit: boolean,
): WorkOrderCost {
  const partsCents = parts.reduce(
    (sum, { quantity, unitPriceCents }) => sum + BigInt(quantity) * BigInt(unitPriceCents),
    0n,
  );
  const excessMinutes = Math.max(0, minutes - includedMinutes);
  const laborCents = (BigInt(excessMinutes) * BigInt(rates.hourlyRateCents) + 30n) / 60n;
  const additionalVisitCents = includedVisit ? 0 : rates.extraVisitCents;
  return {
    currency: 'EUR',
    minutes,
    includedMinutes,
    excessMinutes,
    parts,
    partsCents: cents(partsCents),
    laborCents: cents(laborCents),
    additionalVisitCents,
    totalCents: cents(partsCents + laborCents + BigInt(additionalVisitCents)),
  };
}

function partQuantities(parts: EstimatedPart[]) {
  const quantities = new Map<string, number>();
  for (const { name, unitPriceCents, quantity } of parts) {
    if (!unitPriceCents) continue;
    const key = JSON.stringify([name.toLowerCase(), unitPriceCents]);
    quantities.set(key, (quantities.get(key) ?? 0) + quantity);
  }
  return quantities;
}

export function fitsWorkOrderEstimate(
  work: WorkOrderWork,
  quote: WorkOrderCost,
  rates: WorkOrderRates,
) {
  if (rates.hourlyRateCents && work.minutes > Math.max(includedMinutes, quote.minutes))
    return false;
  const allowed = partQuantities(quote.parts);
  return [...partQuantities(work.parts)].every(
    ([key, quantity]) => quantity <= (allowed.get(key) ?? 0),
  );
}

function approvalRequired(estimate: WorkOrderEstimate | undefined) {
  return new ConflictException({
    code: 'WORK_ORDER_ESTIMATE_APPROVAL_REQUIRED',
    message: 'The client admin must approve the current estimate before billable work',
    ...(estimate && { details: { revision: estimate.revision, state: estimate.state } }),
  });
}

export async function acceptManagedVisit(
  transaction: DatabaseTransaction,
  order: WorkOrder,
  actorId: string,
  now: Date,
) {
  if (order.team !== 'platform') return;
  const current = await readWorkOrderVisit(transaction, order.id);
  if (isResolvedWorkOrder(order)) {
    if (current || order.siteRef) {
      throw invalidWorkOrderTransition('A resolved work order cannot incur additional work');
    }
    return;
  }
  if (current) return current;
  const rates = await readWorkOrderRates(transaction);
  const visit = await reserveWorkOrderVisit(transaction, order, rates, now);
  if (visit && !visit.included) {
    const quote = priceManagedWork({ minutes: includedMinutes, parts: [] }, rates, false);
    await transaction.insert(workOrderEstimates).values({
      workOrderId: order.id,
      revision: 1,
      rates,
      quote,
      createdBy: actorId,
      createdAt: now,
    });
  }
  return visit;
}

export async function authorizeManagedWork(
  transaction: DatabaseTransaction,
  visit: WorkOrderVisit,
  {
    minutes = 0,
    part,
    checkEstimate = false,
  }: { minutes?: number; part?: EstimatedPart; checkEstimate?: boolean } = {},
) {
  const estimate = await latestWorkOrderEstimate(transaction, visit.workOrderId);
  if (checkEstimate && estimate?.quote.totalCents && estimate.state !== 'approved') {
    throw approvalRequired(estimate);
  }
  const work = await readManagedWork(transaction, visit.workOrderId);
  work.minutes += minutes;
  if (part) work.parts.push(part);
  const rates = visit.rates;
  const cost = priceManagedWork(work, rates, visit.included);
  if (cost.totalCents && (!estimate || estimate.state !== 'approved' || !estimate.decidedBy)) {
    throw approvalRequired(estimate);
  }
  if (cost.totalCents && estimate && !fitsWorkOrderEstimate(work, estimate.quote, rates)) {
    throw new ConflictException({
      code: 'WORK_ORDER_ESTIMATE_LIMIT_EXCEEDED',
      message: 'The work exceeds the approved time or parts. Request a new estimate',
    });
  }
  return { cost, estimate };
}

export async function settleWorkOrderVisit(
  transaction: DatabaseTransaction,
  order: WorkOrder,
  now: Date,
) {
  const visit = await readWorkOrderVisit(transaction, order.id);
  const siteRef = visit?.siteRef ?? (await readWorkOrderSite(transaction, order));
  if (!siteRef) return;
  await lockWorkOrderSiteUsage(transaction, order.clientId);
  if (visit?.state === 'reserved') {
    const confirm = order.status === 'confirmed';
    let charges: WorkOrderCharges | undefined;
    if (confirm) {
      const { cost, estimate } = await authorizeManagedWork(transaction, visit);
      if (cost.totalCents && estimate?.decidedBy) {
        charges = {
          ...cost,
          workOrderId: order.id,
          clientId: order.clientId,
          siteRef,
          subscriptionId: visit.subscriptionId,
          estimateRevision: estimate.revision,
          approvedBy: estimate.decidedBy,
          confirmedAt: now.toISOString(),
        };
      }
    }
    await transaction
      .update(workOrderVisits)
      .set({ state: confirm ? 'consumed' : 'released', closedAt: now, charges })
      .where(eq(workOrderVisits.workOrderId, order.id));
    if (charges) {
      await transaction.insert(workOrderEvents).values({
        type: 'WorkOrderChargesFinalized',
        occurredAt: now,
        data: charges,
      });
    }
  }
  await queueWorkOrderSiteUsage(transaction, order.clientId, siteRef, now);
}
