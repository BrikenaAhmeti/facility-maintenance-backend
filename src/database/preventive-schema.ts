import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type { ReportWorkOrderDto } from '../work-orders/work-order-dto';
import { workOrders } from './work-order-schema';

function dateTime(name: string) {
  return timestamp(name, { withTimezone: true });
}

export const preventiveSchedules = pgTable(
  'preventive_schedules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    clientId: text('client_id').notNull(),
    createdBy: text('created_by').notNull(),
    report: jsonb('report').$type<ReportWorkOrderDto>().notNull(),
    intervalDays: integer('interval_days').notNull(),
    nextRunAt: dateTime('next_run_at').notNull(),
    paused: boolean('paused').default(false).notNull(),
    retryAt: dateTime('retry_at'),
    blockedReason: text('blocked_reason'),
  },
  (table) => [
    check('preventive_schedule_interval_check', sql`${table.intervalDays} between 1 and 3650`),
    check(
      'preventive_schedule_target_check',
      sql`(${table.report} ? 'itemId') <> (${table.report} ? 'nodeId')`,
    ),
    index('preventive_schedule_client_idx').on(table.clientId, table.nextRunAt),
    index('preventive_schedule_due_idx')
      .on(table.nextRunAt)
      .where(sql`not ${table.paused}`),
  ],
);

export const preventiveOccurrences = pgTable(
  'preventive_schedule_occurrences',
  {
    scheduleId: uuid('schedule_id')
      .notNull()
      .references(() => preventiveSchedules.id),
    scheduledFor: dateTime('scheduled_for').notNull(),
    workOrderId: uuid('work_order_id')
      .notNull()
      .unique()
      .references(() => workOrders.id),
  },
  (table) => [primaryKey({ columns: [table.scheduleId, table.scheduledFor] })],
);

export type PreventiveSchedule = typeof preventiveSchedules.$inferSelect;
