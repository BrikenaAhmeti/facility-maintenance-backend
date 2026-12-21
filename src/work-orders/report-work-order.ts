import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { queueAudit } from '../audit/audit-record';
import { DashboardCache } from '../dashboard/dashboard-cache';
import { Database, type DatabaseTransaction } from '../database/database';
import {
  clientAccessProjections,
  clientPlanProjections,
  itemProjections,
  nodeProjections,
} from '../database/maintenance-schema';
import {
  slaRules,
  workOrderCounters,
  workOrderRecord,
  workOrderReceipts,
  workOrders,
  workOrderStatusHistory,
  type WorkOrder,
  type WorkOrderReport,
} from '../database/work-order-schema';
import { requireCurrentMembership } from '../projections/current-membership';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { RedisClient } from '../shared/redis-client';
import { planOpening } from '../scheduling/schedule-calendar';
import { queueWorkOrderDispatch } from '../scheduling/work-order-dispatch';
import { canAssistReporting } from './work-order-access';
import {
  activeClientMember,
  categoryCovered,
  clientPlanUnavailable,
  currentPaidPlan,
  hasClientAccess,
  siteCoversUnit,
  siteRoot,
  siteRootJoin,
} from './work-order-coverage';
import type { ReportWorkOrderDto } from './work-order-dto';
import { queueWorkOrderEvents } from './work-order-events';
import { lockWorkOrderSiteUsage, queueWorkOrderSiteUsage } from './work-order-site-usage';

const hourMs = 60 * 60_000;

function failure(
  status: 404 | 422,
  code: string,
  message: string,
): Extract<WorkOrderReport, { status: 404 | 422 }> {
  return { status, body: { code, message } };
}

function propertySnapshotUnavailable() {
  return new ServiceUnavailableException({
    code: 'PROPERTY_SNAPSHOT_UNAVAILABLE',
    message: 'The property location is still syncing',
  });
}

export class ReportWorkOrderCommand extends Command<WorkOrderReport> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly idempotencyKey: string,
    readonly input: ReportWorkOrderDto,
  ) {
    super();
  }
}

@CommandHandler(ReportWorkOrderCommand)
export class ReportWorkOrderHandler implements ICommandHandler<ReportWorkOrderCommand> {
  private readonly logger = new Logger(ReportWorkOrderHandler.name);

  constructor(
    private readonly database: Database,
    private readonly redis: RedisClient,
    private readonly dashboard: DashboardCache,
  ) {}

  async execute(command: ReportWorkOrderCommand): Promise<WorkOrderReport> {
    const { user, idempotencyKey } = command;
    const digest = createHash('sha256')
      .update(JSON.stringify([user.sub, user.orgId ?? null, idempotencyKey]))
      .digest('hex');
    const key = `work-orders:report:${digest}`;
    const cached = await this.redis.get(key).catch(() => null);
    if (cached !== null) {
      await requireCurrentMembership(this.database.client, user);
      return JSON.parse(cached) as WorkOrderReport;
    }

    const { response, expiresAt, clientId } = await this.database.client.transaction(
      async (transaction) => {
        await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
        await requireCurrentMembership(transaction, user, true);
        const now = new Date();
        const [previous] = await transaction
          .select()
          .from(workOrderReceipts)
          .where(and(eq(workOrderReceipts.key, key), gt(workOrderReceipts.expiresAt, now)));
        if (previous) return { ...previous, clientId: null };

        const target = await resolveReportTarget(transaction, command.input, { user }, now);
        const response: WorkOrderReport =
          'status' in target
            ? target
            : {
                status: 201,
                body: workOrderRecord(
                  await createReportedWorkOrder(
                    transaction,
                    command.input,
                    target,
                    user.sub,
                    'manual',
                    now,
                  ),
                ),
              };
        const expiresAt = new Date(Date.now() + 24 * hourMs);
        await transaction
          .insert(workOrderReceipts)
          .values({ key, response, expiresAt })
          .onConflictDoUpdate({ target: workOrderReceipts.key, set: { response, expiresAt } });
        return {
          response,
          expiresAt,
          clientId: response.status === 201 ? response.body.clientId : null,
        };
      },
    );

    if (clientId) await this.dashboard.invalidate(clientId);
    if (expiresAt.getTime() > Date.now()) {
      await this.redis
        .set(key, JSON.stringify(response), 'PXAT', expiresAt.getTime(), 'NX')
        .catch(() => {
          this.logger.warn('Could not cache the work order response');
        });
    }
    return response;
  }
}

export async function resolveReportTarget(
  transaction: DatabaseTransaction,
  input: ReportWorkOrderDto,
  accessScope: { user: AuthenticatedUser } | { clientId: string },
  now: Date,
  source: WorkOrder['source'] = 'manual',
) {
  const { itemId, nodeId, priority } = input;
  const [entry] = await transaction
    .select({
      node: nodeProjections,
      item: itemProjections,
      root: { active: siteRoot.active, siteRef: siteRoot.siteRef },
      access: clientAccessProjections.snapshot,
      plan: clientPlanProjections.snapshot,
      slaHours: slaRules.hours,
    })
    .from(nodeProjections)
    .leftJoin(
      itemProjections,
      itemId
        ? and(
            eq(itemProjections.itemId, itemId),
            eq(itemProjections.nodeId, nodeProjections.nodeId),
            eq(itemProjections.clientId, nodeProjections.clientId),
          )
        : sql`false`,
    )
    .leftJoin(siteRoot, siteRootJoin)
    .leftJoin(clientAccessProjections, eq(clientAccessProjections.orgId, nodeProjections.clientId))
    .leftJoin(clientPlanProjections, eq(clientPlanProjections.orgId, nodeProjections.clientId))
    .leftJoin(slaRules, eq(slaRules.priority, priority))
    .where(itemId ? eq(itemProjections.itemId, itemId) : eq(nodeProjections.nodeId, nodeId ?? ''));
  const notFound = itemId
    ? failure(404, 'ITEM_NOT_FOUND', 'Item not found')
    : failure(404, 'NODE_NOT_FOUND', 'Location not found');
  if (!entry?.node.active || entry.item?.archived) return notFound;

  const { item, node, root, access, slaHours } = entry;
  const user = 'user' in accessScope ? accessScope.user : undefined;
  const assisted = user && canAssistReporting(user);
  if (
    'clientId' in accessScope
      ? accessScope.clientId !== node.clientId
      : !assisted && user?.orgId !== node.clientId
  )
    return notFound;
  if (!access) throw clientPlanUnavailable();
  const member = user && !assisted ? activeClientMember(access, user, now) : undefined;
  if (!hasClientAccess(access, now) || (user && (assisted ? access.mode !== 'managed' : !member))) {
    return notFound;
  }

  const units =
    member?.role === 'client_user' ? new Set(member.unitIds.map((id) => id.toLowerCase())) : null;
  const canAccessUnit = (id: string | null | undefined) =>
    !units || !id || units.has(id.toLowerCase());
  if (!canAccessUnit(node.unitId) || !canAccessUnit(item?.unitId)) return notFound;
  const ancestors = node.locationPath.slice(0, -1).map(({ id }) => id);
  if (ancestors.length) {
    const parents = await transaction
      .select({ unitId: nodeProjections.unitId, active: nodeProjections.active })
      .from(nodeProjections)
      .where(
        and(
          eq(nodeProjections.clientId, node.clientId),
          inArray(nodeProjections.nodeId, ancestors),
        ),
      );
    if (parents.some(({ unitId, active }) => !active || !canAccessUnit(unitId))) return notFound;
    if (
      parents.length !== ancestors.length ||
      (!node.unitId && parents.some(({ unitId }) => unitId))
    ) {
      throw propertySnapshotUnavailable();
    }
  }

  const plan = currentPaidPlan(access, entry.plan, now);
  if (!plan) return failure(422, 'CLIENT_PLAN_REQUIRED', 'An active paid plan is required');

  const site = plan.sites.find(({ ref }) => ref === node.siteRef);
  if (site && !root) throw propertySnapshotUnavailable();
  if (!site || !root?.active || root.siteRef !== site.ref) {
    return failure(
      422,
      'WORK_ORDER_SITE_INACTIVE',
      'This location is outside the active paid sites',
    );
  }
  if (item && (!item.itemTypeId || item.siteRef !== site.ref || item.unitId !== node.unitId)) {
    throw propertySnapshotUnavailable();
  }
  if (!node.covered || item?.covered === false || !siteCoversUnit(plan, site, node.unitId)) {
    return itemId
      ? failure(422, 'ITEM_NOT_COVERED', 'Item is not covered')
      : failure(422, 'NODE_NOT_COVERED', 'Location is not covered');
  }
  const category = item ? item.category : input.category;
  if (!category || (input.category !== undefined && input.category !== category)) {
    return failure(422, 'CATEGORY_INVALID', 'The category does not match the report');
  }
  const coveragePriority = source === 'preventive' ? 'normal' : priority;
  if (!categoryCovered(plan, site, category, item?.itemTypeId ?? null, coveragePriority)) {
    return failure(422, 'CATEGORY_NOT_COVERED', 'This category is outside the plan coverage');
  }
  if (slaHours === null) {
    throw new ServiceUnavailableException({
      code: 'SLA_RULE_UNAVAILABLE',
      message: 'The SLA rule for this priority is unavailable',
    });
  }

  return { node, item, site, plan, category, slaHours };
}

type ReportTarget = Exclude<Awaited<ReturnType<typeof resolveReportTarget>>, { status: 404 | 422 }>;

export async function createReportedWorkOrder(
  transaction: DatabaseTransaction,
  { title, description, priority }: ReportWorkOrderDto,
  { node, item, site, plan, category, slaHours }: ReportTarget,
  reporterId: string,
  source: WorkOrder['source'],
  now: Date,
) {
  const readyAt = planOpening(plan, site, now) ?? now;
  const year = now.getUTCFullYear();
  await lockWorkOrderSiteUsage(transaction, node.clientId);
  const [{ lastNumber }] = await transaction
    .insert(workOrderCounters)
    .values({ year, lastNumber: 1 })
    .onConflictDoUpdate({
      target: workOrderCounters.year,
      set: { lastNumber: sql`${workOrderCounters.lastNumber} + 1` },
    })
    .returning({ lastNumber: workOrderCounters.lastNumber });
  const [order] = await transaction
    .insert(workOrders)
    .values({
      number: `WO-${year}-${String(lastNumber).padStart(5, '0')}`,
      clientId: node.clientId,
      nodeId: node.nodeId,
      itemId: item?.itemId ?? null,
      siteRef: site.ref,
      unitId: node.unitId,
      locationPath: node.locationPath,
      category,
      title,
      description,
      priority,
      reporterId,
      team: plan.mode === 'self' ? 'client' : 'platform',
      dueAt: new Date(readyAt.getTime() + slaHours * hourMs),
      source,
      createdAt: now,
    })
    .returning();

  await transaction.insert(workOrderStatusHistory).values({
    workOrderId: order.id,
    toStatus: order.status,
    actorId: reporterId,
    occurredAt: now,
  });
  await queueWorkOrderEvents(transaction, order, 'WorkOrderCreated', null, now);
  await queueAudit(
    transaction,
    [
      {
        actor: source === 'manual' ? reporterId : undefined,
        clientId: order.clientId,
        action: source === 'manual' ? 'work_order.report' : 'work_order.preventive_created',
        target: { type: 'work_order', id: order.id },
        changedFields: ['status', 'priority', 'team', 'dueAt'],
      },
    ],
    now,
  );
  await queueWorkOrderSiteUsage(transaction, order.clientId, site.ref, now);
  await queueWorkOrderDispatch(transaction, order.id, readyAt);

  return order;
}
