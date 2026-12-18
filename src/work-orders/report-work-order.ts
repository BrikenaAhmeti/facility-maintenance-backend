import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { and, eq, gt, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { Database } from '../database/database';
import { clientModeProjections, itemProjections } from '../database/maintenance-schema';
import {
  slaRules,
  workOrderCounters,
  workOrderEvents,
  workOrderReceipts,
  workOrders,
  workOrderStatusHistory,
  type WorkOrderRecord,
  type WorkOrderReport,
} from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { RedisClient } from '../shared/redis-client';
import type { ReportWorkOrderDto } from './work-order-dto';

const platformRoles = ['platform_admin', 'dispatcher', 'our_technician'];
const clientRolesWithFullAccess = ['client_admin', 'client_technician'];
export const workOrderReporterRoles = [
  ...platformRoles,
  ...clientRolesWithFullAccess,
  'client_user',
];

const hourMs = 60 * 60_000;
type Transaction = Parameters<Parameters<Database['client']['transaction']>[0]>[0];

function canReportItem(user: AuthenticatedUser, clientId: string, unitId: string | null) {
  if (platformRoles.some((role) => user.roles.includes(role))) return true;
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
  ) {}

  async execute(command: ReportWorkOrderCommand): Promise<WorkOrderReport> {
    const { user, idempotencyKey } = command;
    const digest = createHash('sha256')
      .update(JSON.stringify([user.sub, user.orgId ?? null, idempotencyKey]))
      .digest('hex');
    const key = `work-orders:report:${digest}`;
    const cached = await this.redis.get(key).catch(() => null);
    if (cached !== null) return JSON.parse(cached) as WorkOrderReport;

    const { response, expiresAt } = await this.database.client.transaction(async (transaction) => {
      await transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const now = new Date();
      const [previous] = await transaction
        .select()
        .from(workOrderReceipts)
        .where(and(eq(workOrderReceipts.key, key), gt(workOrderReceipts.expiresAt, now)));
      if (previous) return previous;

      const response = await this.report(transaction, command, now);
      const expiresAt = new Date(Date.now() + 24 * hourMs);
      await transaction
        .insert(workOrderReceipts)
        .values({ key, response, expiresAt })
        .onConflictDoUpdate({ target: workOrderReceipts.key, set: { response, expiresAt } });
      return { response, expiresAt };
    });

    if (expiresAt.getTime() > Date.now()) {
      await this.redis
        .set(key, JSON.stringify(response), 'PXAT', expiresAt.getTime(), 'NX')
        .catch(() => {
          this.logger.warn('Could not cache the work order response');
        });
    }
    return response;
  }

  private async report(
    transaction: Transaction,
    { user, input }: ReportWorkOrderCommand,
    now: Date,
  ): Promise<WorkOrderReport> {
    const { itemId, title, description, priority } = input;
    const [entry] = await transaction
      .select({
        item: itemProjections,
        mode: clientModeProjections.maintenanceMode,
        slaHours: slaRules.hours,
      })
      .from(itemProjections)
      .leftJoin(clientModeProjections, eq(clientModeProjections.orgId, itemProjections.clientId))
      .leftJoin(slaRules, eq(slaRules.priority, priority))
      .where(eq(itemProjections.itemId, itemId));
    const item = entry?.item;
    if (!item?.category || item.archived || !canReportItem(user, item.clientId, item.unitId)) {
      return { status: 404, body: { code: 'ITEM_NOT_FOUND', message: 'Item not found' } };
    }
    if (!item.covered) {
      return { status: 422, body: { code: 'ITEM_NOT_COVERED', message: 'Item is not covered' } };
    }
    if (!entry.mode) {
      throw new ServiceUnavailableException({
        code: 'CLIENT_MODE_UNAVAILABLE',
        message: 'Client maintenance mode is unavailable',
      });
    }
    if (entry.slaHours === null) {
      throw new ServiceUnavailableException({
        code: 'SLA_RULE_UNAVAILABLE',
        message: 'The SLA rule for this priority is unavailable',
      });
    }

    const year = now.getUTCFullYear();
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
        clientId: item.clientId,
        nodeId: item.nodeId,
        itemId,
        locationPath: item.locationPath,
        category: item.category,
        title,
        description,
        priority,
        reporterId: user.sub,
        team: entry.mode === 'self' ? 'client' : 'platform',
        dueAt: new Date(now.getTime() + entry.slaHours * hourMs),
        source: 'manual',
        createdAt: now,
      })
      .returning();

    const body: WorkOrderRecord = {
      ...order,
      dueAt: order.dueAt.toISOString(),
      acknowledgedAt: order.acknowledgedAt?.toISOString() ?? null,
      createdAt: order.createdAt.toISOString(),
    };
    const { id, ...data } = body;
    await transaction.insert(workOrderStatusHistory).values({
      workOrderId: id,
      toStatus: order.status,
      actorId: user.sub,
      occurredAt: now,
    });
    await transaction
      .insert(workOrderEvents)
      .values({ occurredAt: now, data: { workOrderId: id, ...data } });

    return { status: 201, body };
  }
}
