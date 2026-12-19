import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { eq, lte } from 'drizzle-orm';
import { Database, type DatabaseTransaction } from '../database/database';
import {
  workOrderEvents,
  workOrderRecord,
  workOrderReceipts,
  type WorkOrder,
} from '../database/work-order-schema';
import { EventPublisher } from '../shared/event-publisher';
import { workOrderProtectionEvent } from './work-order-protection';
import { openWorkOrderStatuses, type WorkOrderStatus } from './work-order-status';

type PendingWorkOrderEvent = typeof workOrderEvents.$inferInsert;

export function queueWorkOrderEvents(
  transaction: DatabaseTransaction,
  workOrder: WorkOrder,
  type: NonNullable<PendingWorkOrderEvent['type']>,
  fromStatus: WorkOrderStatus | null,
  occurredAt: Date,
  details?: { reason?: string; previousAssigneeId?: string | null },
) {
  const { id: workOrderId, ...order } = workOrderRecord(workOrder);
  const data = {
    workOrderId,
    ...order,
    ...(fromStatus && { fromStatus }),
    ...details,
  };
  const events: PendingWorkOrderEvent[] = [{ type, occurredAt, data }];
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
