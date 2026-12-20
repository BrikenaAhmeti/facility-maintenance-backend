import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, desc, eq, lte } from 'drizzle-orm';
import { Database, type DatabaseTransaction } from '../database/database';
import {
  workOrderEvents,
  workOrderRecord,
  workOrderReceipts,
  workOrderStatusHistory,
  type WorkOrder,
  type WorkOrderChangeDetails,
  type WorkOrderEventTarget,
} from '../database/work-order-schema';
import { EventPublisher } from '../shared/event-publisher';
import { workOrderProtectionEvent } from './work-order-protection';
import { openWorkOrderStatuses, type WorkOrderStatus } from './work-order-status';

type PendingWorkOrderEvent = typeof workOrderEvents.$inferInsert;

export function workOrderEventTarget(
  order: WorkOrder,
  occurredAt: Date,
  previousAssigneeId: string | null,
): WorkOrderEventTarget {
  return {
    workOrderId: order.id,
    clientId: order.clientId,
    nodeId: order.nodeId,
    reporterId: order.reporterId,
    previousAssigneeId,
    occurredAt: occurredAt.toISOString(),
  };
}

export async function previousWorkOrderAssignee(
  transaction: DatabaseTransaction,
  order: WorkOrder,
) {
  if (order.status !== 'reopened') return order.assigneeId;
  const [previous] = await transaction
    .select({ assigneeId: workOrderStatusHistory.assigneeId })
    .from(workOrderStatusHistory)
    .where(
      and(
        eq(workOrderStatusHistory.workOrderId, order.id),
        eq(workOrderStatusHistory.action, 'reopened'),
      ),
    )
    .orderBy(desc(workOrderStatusHistory.sequence))
    .limit(1);
  return previous?.assigneeId ?? null;
}

export function queueWorkOrderEvents(
  transaction: DatabaseTransaction,
  workOrder: WorkOrder,
  type: NonNullable<PendingWorkOrderEvent['type']>,
  fromStatus: WorkOrderStatus | null,
  occurredAt: Date,
  {
    previousAssigneeId = null,
    acknowledged = false,
    ...details
  }: WorkOrderChangeDetails & { previousAssigneeId?: string | null; acknowledged?: boolean } = {},
) {
  const { id: workOrderId, ...order } = workOrderRecord(workOrder);
  const data = {
    ...order,
    ...workOrderEventTarget(workOrder, occurredAt, previousAssigneeId),
    ...(fromStatus && { fromStatus }),
    ...details,
  };
  const events: PendingWorkOrderEvent[] = [{ type, occurredAt, data }];
  if (acknowledged) {
    events.push({
      type: 'WorkOrderAcknowledged',
      occurredAt,
      data: { ...data, fromStatus: 'assigned', previousAssigneeId: null },
    });
  }
  const wasOpen = fromStatus !== null && openWorkOrderStatuses.includes(fromStatus);
  const isOpen = openWorkOrderStatuses.includes(order.status);
  if (wasOpen !== isOpen) {
    events.push({
      type: isOpen ? 'WorkOrderOpened' : 'WorkOrderClosed',
      occurredAt,
      data: { workOrderId, clientId: order.clientId, nodeId: order.nodeId },
    });
  }
  const protection = workOrderProtectionEvent(workOrder);
  events.push({ type: protection.type, occurredAt, data: protection.data });
  return transaction.insert(workOrderEvents).values(events);
}

@Injectable()
export class WorkOrderEvents implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(WorkOrderEvents.name);
  private timer?: NodeJS.Timeout;
  private publishing?: Promise<void>;
  private pruneAt = Date.now() + 60_000;

  constructor(
    private readonly database: Database,
    private readonly publisher: EventPublisher,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.publishing ??= this.publishBatch()
        .catch((error: unknown) => this.logger.error(error))
        .finally(() => {
          this.publishing = undefined;
        });
    }, 1_000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.publishing;
  }

  private async publishBatch() {
    const now = Date.now();
    if (now >= this.pruneAt) {
      await this.database.client
        .delete(workOrderReceipts)
        .where(lte(workOrderReceipts.expiresAt, new Date(now)));
      this.pruneAt = now + 60_000;
    }

    for (let index = 0; this.timer && index < 50; index += 1) {
      if (!(await this.publishNext())) break;
    }
  }

  private publishNext() {
    return this.database.client.transaction(async (transaction) => {
      const [event] = await transaction
        .select()
        .from(workOrderEvents)
        .orderBy(workOrderEvents.sequence)
        .limit(1)
        .for('update');
      if (!event) return false;

      await this.publisher.publish({
        type: event.type,
        version: 1,
        eventId: event.eventId,
        occurredAt: event.occurredAt.toISOString(),
        data: event.data,
      });
      await transaction.delete(workOrderEvents).where(eq(workOrderEvents.eventId, event.eventId));
      return true;
    });
  }
}
