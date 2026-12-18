import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { eq, lte } from 'drizzle-orm';
import { Database } from '../database/database';
import { workOrderEvents, workOrderReceipts } from '../database/work-order-schema';
import { EventPublisher } from '../shared/event-publisher';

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
        .orderBy(workOrderEvents.occurredAt)
        .limit(1)
        .for('update', { skipLocked: true });
      if (!event) return false;

      await this.publisher.publish({
        type: 'WorkOrderCreated',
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
