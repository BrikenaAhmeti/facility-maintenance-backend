import { sql } from 'drizzle-orm';
import {
  bigserial,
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
export const workOrderAction = pgEnum('work_order_action', [
  'reported',
  'assigned',
  'acknowledged',
  'status_changed',
  'confirmed',
  'reopened',
  'cancelled',
]);
export const workOrderEventType = pgEnum('work_order_event_type', [
  'WorkOrderCreated',
  'WorkOrderAssigned',
  'WorkOrderAcknowledged',
  'WorkOrderStatusChanged',
  'WorkOrderConfirmed',
  'WorkOrderReopened',
  'WorkOrderCancelled',
  'WorkOrderOpened',
  'WorkOrderClosed',
]);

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
  (table) => [
    index('work_orders_client_status_idx').on(table.clientId, table.status),
    index('work_orders_assignee_status_idx').on(table.assigneeId, table.status),
  ],
);

export const workOrderStatusHistory = pgTable(
  'status_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sequence: bigserial('sequence', { mode: 'number' }).notNull(),
    workOrderId: uuid('work_order_id')
      .notNull()
      .references(() => workOrders.id),
    fromStatus: workOrderStatus('from_status'),
    toStatus: workOrderStatus('to_status').notNull(),
    action: workOrderAction('action').default('reported').notNull(),
    actorId: text('actor_id').notNull(),
    assigneeId: text('assignee_id'),
    reason: text('reason'),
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

export type WorkOrder = typeof workOrders.$inferSelect;

export type WorkOrderRecord = Omit<WorkOrder, 'dueAt' | 'acknowledgedAt' | 'createdAt'> & {
  dueAt: string;
  acknowledgedAt: string | null;
  createdAt: string;
};

export function workOrderRecord(order: WorkOrder): WorkOrderRecord {
  return {
    ...order,
    dueAt: order.dueAt.toISOString(),
    acknowledgedAt: order.acknowledgedAt?.toISOString() ?? null,
    createdAt: order.createdAt.toISOString(),
  };
}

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

type WorkOrderEventIds = { workOrderId: string; clientId: string; nodeId: string };
type WorkOrderEventData =
  | WorkOrderEventIds
  | (Omit<WorkOrderRecord, 'id'> &
      WorkOrderEventIds & { fromStatus?: WorkOrder['status']; reason?: string });

export const workOrderEvents = pgTable('work_order_events', {
  eventId: uuid('event_id').defaultRandom().primaryKey(),
  sequence: bigserial('sequence', { mode: 'number' }).notNull().unique(),
  type: workOrderEventType('type').default('WorkOrderCreated').notNull(),
  occurredAt: dateTime('occurred_at').notNull(),
  data: jsonb('data').$type<WorkOrderEventData>().notNull(),
});
