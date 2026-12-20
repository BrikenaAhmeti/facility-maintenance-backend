import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { workOrders } from './work-order-schema';

export type WorkOrderRates = { hourlyRateCents: number; extraVisitCents: number };
export type EstimatedPart = { name: string; quantity: number; unitPriceCents: number };

export type WorkOrderCost = {
  currency: 'EUR';
  minutes: number;
  includedMinutes: number;
  excessMinutes: number;
  parts: EstimatedPart[];
  partsCents: number;
  laborCents: number;
  additionalVisitCents: number;
  totalCents: number;
};

export type WorkOrderCharges = WorkOrderCost & {
  workOrderId: string;
  clientId: string;
  siteRef: string;
  subscriptionId: string;
  estimateRevision: number;
  approvedBy: string;
  confirmedAt: string;
};

export type WorkOrderSiteUsage = {
  clientId: string;
  siteRef: string;
  year: number;
  revision: number;
  membershipRevision: number | null;
  subscriptionId: string | null;
  planVersionId: string | null;
  siteOnPlan: boolean;
  includedVisitLimit: number | null;
  reservedVisits: number;
  consumedVisits: number;
  reservedIncludedVisits: number;
  consumedIncludedVisits: number;
  unresolvedJobs: number;
};

export const workOrderVisitState = pgEnum('work_order_visit_state', [
  'reserved',
  'released',
  'consumed',
]);
export const workOrderEstimateState = pgEnum('work_order_estimate_state', [
  'pending',
  'approved',
  'rejected',
]);

export const workOrderRates = pgTable(
  'work_order_rates',
  {
    id: integer('id').primaryKey().default(1),
    hourlyRateCents: integer('hourly_rate_cents').default(3000).notNull(),
    extraVisitCents: integer('extra_visit_cents').default(1500).notNull(),
  },
  (table) => [
    check('work_order_rates_singleton', sql`${table.id} = 1`),
    check(
      'work_order_rates_nonnegative',
      sql`${table.hourlyRateCents} >= 0 and ${table.extraVisitCents} >= 0`,
    ),
  ],
);

export const workOrderVisits = pgTable(
  'work_order_visits',
  {
    workOrderId: uuid('work_order_id')
      .primaryKey()
      .references(() => workOrders.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    siteRef: text('site_ref').notNull(),
    subscriptionId: text('subscription_id').notNull(),
    year: integer('year').notNull(),
    included: boolean('included').notNull(),
    rates: jsonb('rates').$type<WorkOrderRates>().notNull(),
    state: workOrderVisitState('state').default('reserved').notNull(),
    reservedAt: timestamp('reserved_at', { withTimezone: true }).notNull(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    charges: jsonb('charges').$type<WorkOrderCharges>(),
  },
  (table) => [
    index('work_order_visits_site_year_idx').on(table.clientId, table.siteRef, table.year),
    check(
      'work_order_visits_closed_state',
      sql`(${table.closedAt} is null) = (${table.state} = 'reserved')`,
    ),
    check(
      'work_order_visits_charge_state',
      sql`${table.charges} is null or ${table.state} = 'consumed'`,
    ),
  ],
);

export const workOrderEstimates = pgTable(
  'work_order_estimates',
  {
    workOrderId: uuid('work_order_id')
      .notNull()
      .references(() => workOrderVisits.workOrderId, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    rates: jsonb('rates').$type<WorkOrderRates>().notNull(),
    quote: jsonb('quote').$type<WorkOrderCost>().notNull(),
    state: workOrderEstimateState('state').default('pending').notNull(),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    reason: text('reason'),
  },
  (table) => [
    primaryKey({ columns: [table.workOrderId, table.revision] }),
    check('work_order_estimates_positive_revision', sql`${table.revision} > 0`),
    check(
      'work_order_estimates_decision_state',
      sql`(${table.state} = 'pending' and ${table.decidedBy} is null and ${table.decidedAt} is null)
        or (${table.state} <> 'pending' and ${table.decidedBy} is not null and ${table.decidedAt} is not null)`,
    ),
  ],
);

export const workOrderSiteUsage = pgTable(
  'work_order_site_usage',
  {
    clientId: text('client_id').notNull(),
    siteRef: text('site_ref').notNull(),
    revision: bigint('revision', { mode: 'number' }).default(1).notNull(),
  },
  (table) => [primaryKey({ columns: [table.clientId, table.siteRef] })],
);

export type WorkOrderVisit = typeof workOrderVisits.$inferSelect;
export type WorkOrderEstimate = typeof workOrderEstimates.$inferSelect;
