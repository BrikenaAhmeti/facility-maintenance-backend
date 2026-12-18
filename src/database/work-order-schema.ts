import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import type { LocationSegment } from '../projections/projection-events';
import { workOrderStatuses } from '../work-orders/work-order-status';

export const workOrderPriority = pgEnum('work_order_priority', ['low', 'normal', 'high', 'urgent']);
export const workOrderStatus = pgEnum('work_order_status', workOrderStatuses);
export const workOrderTeam = pgEnum('work_order_team', ['client', 'platform']);
export const workOrderSource = pgEnum('work_order_source', ['manual', 'preventive']);

function dateTime(name: string) {
  return timestamp(name, { withTimezone: true });
}

export const workOrders = pgTable(
  'work_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    number: text('number').notNull().unique(),
    clientId: text('client_id').notNull(),
    nodeId: text('node_id').notNull(),
    itemId: text('item_id').notNull(),
    locationPath: jsonb('location_path').$type<LocationSegment[]>().notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    priority: workOrderPriority('priority').notNull(),
    status: workOrderStatus('status').default('reported').notNull(),
    reporterId: text('reporter_id').notNull(),
    assigneeId: text('assignee_id'),
    team: workOrderTeam('team').notNull(),
    dueAt: dateTime('due_at').notNull(),
    acknowledgedAt: dateTime('acknowledged_at'),
    source: workOrderSource('source').notNull(),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [index('work_orders_client_status_idx').on(table.clientId, table.status)],
);

export const workOrderStatusHistory = pgTable(
  'status_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workOrderId: uuid('work_order_id')
      .notNull()
      .references(() => workOrders.id),
    fromStatus: workOrderStatus('from_status'),
    toStatus: workOrderStatus('to_status').notNull(),
    actorId: text('actor_id').notNull(),
    occurredAt: dateTime('occurred_at').notNull(),
  },
  (table) => [index('status_history_work_order_idx').on(table.workOrderId, table.occurredAt)],
);

export const slaRules = pgTable(
  'sla_rules',
  {
    priority: workOrderPriority('priority').primaryKey(),
    hours: integer('hours').notNull(),
  },
  (table) => [check('sla_rules_hours_positive', sql`${table.hours} > 0`)],
);

export const workOrderCounters = pgTable('work_order_counters', {
  year: integer('year').primaryKey(),
  lastNumber: integer('last_number').notNull(),
});

type WorkOrder = typeof workOrders.$inferSelect;

export type WorkOrderRecord = Omit<WorkOrder, 'dueAt' | 'acknowledgedAt' | 'createdAt'> & {
  dueAt: string;
  acknowledgedAt: string | null;
  createdAt: string;
};

export type WorkOrderReport =
  | { status: 201; body: WorkOrderRecord }
  | { status: 404 | 422; body: { code: string; message: string } };

export const workOrderReceipts = pgTable(
  'work_order_receipts',
  {
    key: text('key').primaryKey(),
    response: jsonb('response').$type<WorkOrderReport>().notNull(),
    expiresAt: dateTime('expires_at').notNull(),
  },
  (table) => [index('work_order_receipts_expires_idx').on(table.expiresAt)],
);

export const workOrderEvents = pgTable('work_order_events', {
  eventId: uuid('event_id').defaultRandom().primaryKey(),
  occurredAt: dateTime('occurred_at').notNull(),
  data: jsonb('data').$type<Omit<WorkOrderRecord, 'id'> & { workOrderId: string }>().notNull(),
});
