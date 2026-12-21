import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { and, eq, isNull, lte, or } from 'drizzle-orm';
import { DashboardCache } from '../dashboard/dashboard-cache';
import { Database } from '../database/database';
import { preventiveOccurrences, preventiveSchedules } from '../database/preventive-schema';
import { isRecord } from '../shared/event';
import { createReportedWorkOrder, resolveReportTarget } from '../work-orders/report-work-order';

const dayMs = 86_400_000;
const retryDelayMs = 60_000;

@Injectable()
export class PreventiveWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PreventiveWorker.name);
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;

  constructor(
    private readonly database: Database,
    private readonly dashboard: DashboardCache,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.pending ??= this.run()
        .catch((error: unknown) => this.logger.error(error))
        .finally(() => {
          this.pending = undefined;
        });
    }, 5000).unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.pending;
  }

  private async run() {
    for (let index = 0; this.timer && index < 25; index += 1) {
      if (!(await this.processNext(new Date()))) break;
    }
  }

  async processNext(now: Date) {
    const result = await this.database.client.transaction(async (transaction) => {
      const [schedule] = await transaction
        .select()
        .from(preventiveSchedules)
        .where(
          and(
            eq(preventiveSchedules.paused, false),
            lte(preventiveSchedules.nextRunAt, now),
            or(isNull(preventiveSchedules.retryAt), lte(preventiveSchedules.retryAt, now)),
          ),
        )
        .orderBy(preventiveSchedules.nextRunAt, preventiveSchedules.id)
        .limit(1)
        .for('update', { skipLocked: true });
      if (!schedule) return;

      const { id, clientId, report, nextRunAt } = schedule;
      const row = eq(preventiveSchedules.id, id);
      const intervalMs = schedule.intervalDays * dayMs;
      const next = new Date(
        nextRunAt.getTime() +
          (Math.floor((now.getTime() - nextRunAt.getTime()) / intervalMs) + 1) * intervalMs,
      );
      const [existing] = await transaction
        .select({ id: preventiveOccurrences.workOrderId })
        .from(preventiveOccurrences)
        .where(
          and(
            eq(preventiveOccurrences.scheduleId, id),
            eq(preventiveOccurrences.scheduledFor, nextRunAt),
          ),
        );
      if (existing) {
        await transaction
          .update(preventiveSchedules)
          .set({ nextRunAt: next, retryAt: null, blockedReason: null })
          .where(row);
        return { clientId: null };
      }

      const target = await resolveReportTarget(
        transaction,
        report,
        { clientId },
        now,
        'preventive',
      ).catch((error: unknown) => {
        if (!(error instanceof ServiceUnavailableException)) throw error;
        const body = error.getResponse();
        if (!isRecord(body) || typeof body.code !== 'string') throw error;
        return { status: 503 as const, body: { code: body.code } };
      });
      if ('status' in target) {
        await transaction
          .update(preventiveSchedules)
          .set({
            retryAt: new Date(now.getTime() + retryDelayMs),
            blockedReason: target.body.code,
          })
          .where(row);
        return { clientId: null };
      }

      const order = await createReportedWorkOrder(
        transaction,
        report,
        target,
        schedule.createdBy,
        'preventive',
        now,
      );
      await transaction
        .insert(preventiveOccurrences)
        .values({ scheduleId: id, scheduledFor: nextRunAt, workOrderId: order.id });
      await transaction
        .update(preventiveSchedules)
        .set({ nextRunAt: next, retryAt: null, blockedReason: null })
        .where(row);
      return { clientId };
    });
    if (result?.clientId) await this.dashboard.invalidate(result.clientId);
    return Boolean(result);
  }
}
