import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import type { LocationSegment } from '../projections/projection-events';
import { workOrderStatuses } from '../work-orders/work-order-status';
import type { WorkOrderCharges, WorkOrderSiteUsage } from './work-order-billing-schema';

export const workOrderPriority = pgEnum('work_order_priority', ['low', 'normal', 'high', 'urgent']);
export const workOrderStatus = pgEnum('work_order_status', workOrderStatuses);
export const workOrderTeam = pgEnum('work_order_team', ['client', 'platform']);
export const workOrderSource = pgEnum('work_order_source', ['manual', 'preventive']);
export const workOrderAttachmentKind = pgEnum('work_order_attachment_kind', [
  'before',
  'after',
  'report',
]);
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
  'WorkOrderProtectionChanged',
  'WorkOrderOffered',
  'WorkOrderCoverageEscalated',
  'WorkOrderUrgentOfferEscalated',
  'WorkOrderMessagePosted',
  'WorkOrderChargesFinalized',
  'WorkOrderSiteUsageChanged',
  'AuditRecorded',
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
    itemId: text('item_id'),
    siteRef: text('site_ref'),
    unitId: text('unit_id'),
    locationPath: jsonb('location_path').$type<LocationSegment[]>().notNull(),
    category: text('category').notNull(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    priority: workOrderPriority('priority').notNull(),
    status: workOrderStatus('status').default('reported').notNull(),
    protectionRevision: bigint('protection_revision', { mode: 'number' }).default(1).notNull(),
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
    etaMinMinutes: integer('eta_min_minutes'),
    etaMaxMinutes: integer('eta_max_minutes'),
    note: text('note'),
    workSummary: text('work_summary'),
    occurredAt: dateTime('occurred_at').notNull(),
  },
  (table) => [index('status_history_work_order_idx').on(table.workOrderId, table.occurredAt)],
);

export const workOrderLogs = pgTable(
  'work_order_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workOrderId: uuid('work_order_id')
      .notNull()
      .references(() => workOrders.id),
    authorId: text('author_id').notNull(),
    minutes: integer('minutes').notNull(),
    note: text('note').notNull(),
    managedCharge: boolean('managed_charge').default(false).notNull(),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [
    check('work_order_logs_minutes_positive', sql`${table.minutes} > 0`),
    index('work_order_logs_order_idx').on(table.workOrderId, table.createdAt),
  ],
);

export const maxWorkOrderMessageLength = 2000;

export const workOrderMessages = pgTable(
  'work_order_messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sequence: bigserial('sequence', { mode: 'number' }).notNull(),
    workOrderId: uuid('work_order_id')
      .notNull()
      .references(() => workOrders.id, { onDelete: 'cascade' }),
    authorId: text('author_id').notNull(),
    clientMessageId: uuid('client_message_id').notNull(),
    text: text('text').notNull(),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('work_order_messages_thread_idx').on(table.workOrderId, table.sequence),
    uniqueIndex('work_order_messages_client_message_idx').on(
      table.workOrderId,
      table.authorId,
      table.clientMessageId,
    ),
    check(
      'work_order_messages_text_length',
      sql`char_length(${table.text}) between 1 and ${sql.raw(String(maxWorkOrderMessageLength))}`,
    ),
  ],
);

export const workOrderParts = pgTable(
  'work_order_parts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    workOrderId: uuid('work_order_id')
      .notNull()
      .references(() => workOrders.id),
    authorId: text('author_id').notNull(),
    name: text('name').notNull(),
    quantity: integer('quantity').notNull(),
    unitPrice: numeric('unit_price', { precision: 12, scale: 2, mode: 'number' }).notNull(),
    managedCharge: boolean('managed_charge').default(false).notNull(),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [
    check('work_order_parts_quantity_positive', sql`${table.quantity} > 0`),
    check('work_order_parts_price_nonnegative', sql`${table.unitPrice} >= 0`),
    index('work_order_parts_order_idx').on(table.workOrderId, table.createdAt),
  ],
);

export const maxWorkOrderImageBytes = 5 * 1024 * 1024;

export const workOrderAttachments = pgTable(
  'work_order_attachments',
  {
    id: uuid('id').primaryKey(),
    workOrderId: uuid('work_order_id')
      .notNull()
      .references(() => workOrders.id),
    authorId: text('author_id').notNull(),
    kind: workOrderAttachmentKind('kind').notNull(),
    objectKey: text('object_key').notNull().unique(),
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    createdAt: dateTime('created_at').defaultNow().notNull(),
  },
  (table) => [
    check(
      'work_order_attachments_size_limit',
      sql`${table.size} between 1 and ${sql.raw(String(maxWorkOrderImageBytes))}`,
    ),
    index('work_order_attachments_order_idx').on(table.workOrderId, table.createdAt),
  ],
);

export function workOrderEntryRecord<T extends { createdAt: Date }>({ createdAt, ...entry }: T) {
  return { ...entry, createdAt: createdAt.toISOString() };
}

export function workOrderLogRecord({
  id,
  workOrderId,
  authorId,
  minutes,
  note,
  createdAt,
}: typeof workOrderLogs.$inferSelect) {
  return workOrderEntryRecord({ id, workOrderId, authorId, minutes, note, createdAt });
}

export function workOrderPartRecord({
  id,
  workOrderId,
  authorId,
  name,
  quantity,
  unitPrice,
  createdAt,
}: typeof workOrderParts.$inferSelect) {
  return workOrderEntryRecord({ id, workOrderId, authorId, name, quantity, unitPrice, createdAt });
}

export function workOrderAttachmentRecord(
  {
    id,
    workOrderId,
    authorId,
    kind,
    contentType,
    size,
    createdAt,
  }: typeof workOrderAttachments.$inferSelect,
  downloadUrl: string,
) {
  return {
    id,
    workOrderId,
    authorId,
    kind,
    contentType,
    size,
    createdAt: createdAt.toISOString(),
    downloadUrl,
  };
}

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

export type WorkOrderRecord = Omit<
  WorkOrder,
  'dueAt' | 'acknowledgedAt' | 'createdAt' | 'protectionRevision' | 'siteRef' | 'unitId'
> & {
  dueAt: string;
  acknowledgedAt: string | null;
  createdAt: string;
};

export function workOrderRecord(order: WorkOrder): WorkOrderRecord {
  return {
    id: order.id,
    number: order.number,
    clientId: order.clientId,
    nodeId: order.nodeId,
    itemId: order.itemId,
    locationPath: order.locationPath,
    category: order.category,
    title: order.title,
    description: order.description,
    priority: order.priority,
    status: order.status,
    reporterId: order.reporterId,
    assigneeId: order.assigneeId,
    team: order.team,
    dueAt: order.dueAt.toISOString(),
    acknowledgedAt: order.acknowledgedAt?.toISOString() ?? null,
    source: order.source,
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
export type WorkOrderProtection = WorkOrderEventIds & { revision: number; protected: boolean };

export type WorkOrderEventTarget = WorkOrderEventIds & {
  reporterId: string;
  previousAssigneeId: string | null;
  occurredAt: string;
};

export type WorkOrderChangeDetails = {
  reason?: string;
  etaMinMinutes?: number;
  etaMaxMinutes?: number;
};

export type WorkOrderDownloadAudit = {
  actor: string;
  clientId: string | null;
  action: 'work_order.pdf_download' | 'work_order.csv_download';
  target: { type: 'work_order' | 'work_order_export'; id: string };
  outcome: 'succeeded';
  correlationId: string;
  changedFields: string[];
};

type WorkOrderEventData =
  | WorkOrderEventIds
  | WorkOrderProtection
  | WorkOrderCharges
  | WorkOrderSiteUsage
  | WorkOrderDownloadAudit
  | (WorkOrderEventIds & { messageId: string; authorId: string; participantIds: string[] })
  | (WorkOrderEventTarget & { recipientIds: string[] })
  | (WorkOrderEventTarget & {
      team: WorkOrder['team'];
      cityCode: string;
      reason: 'uncovered_shift' | 'service_hours_unavailable' | 'urgent_offer_unanswered';
    })
  | (Omit<WorkOrderRecord, 'id'> &
      WorkOrderEventTarget &
      WorkOrderChangeDetails & {
        fromStatus?: WorkOrder['status'];
      });

export const workOrderEvents = pgTable('work_order_events', {
  eventId: uuid('event_id').defaultRandom().primaryKey(),
  sequence: bigserial('sequence', { mode: 'number' }).notNull().unique(),
  type: workOrderEventType('type').default('WorkOrderCreated').notNull(),
  occurredAt: dateTime('occurred_at').notNull(),
  data: jsonb('data').$type<WorkOrderEventData>().notNull(),
});
