import {
  bigint,
  boolean,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type { LocationSegment } from '../projections/projection-events';
import type {
  ClientAccessSnapshotEvent,
  ClientPlanSnapshotEvent,
} from '../projections/snapshot-events';
import type {
  ClientTeamSnapshotEvent,
  PlatformTeamMemberSnapshotEvent,
} from '../projections/team-events';

export const technicianRole = pgEnum('technician_role', ['our_technician', 'client_technician']);
export const maintenanceMode = pgEnum('maintenance_mode', ['self', 'managed']);

function eventColumns() {
  return {
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    eventId: text('event_id').notNull(),
  };
}

export const itemProjections = pgTable(
  'item_projections',
  {
    itemId: text('item_id').primaryKey(),
    clientId: text('client_id').notNull(),
    nodeId: text('node_id').notNull(),
    itemTypeId: text('item_type_id'),
    siteRef: text('site_ref'),
    city: text('city'),
    category: text('category'),
    covered: boolean('covered').notNull(),
    unitId: text('unit_id'),
    locationPath: jsonb('location_path').$type<LocationSegment[]>().notNull(),
    archived: boolean('archived').notNull(),
    categoryOccurredAt: timestamp('category_occurred_at', { withTimezone: true }),
    categoryEventId: text('category_event_id'),
    ...eventColumns(),
  },
  (table) => [index('item_projections_client_node_idx').on(table.clientId, table.nodeId)],
);

export const technicianProjections = pgTable(
  'technician_projections',
  {
    userId: text('user_id').primaryKey(),
    orgId: text('org_id'),
    role: technicianRole('role').notNull(),
    skills: text('skills').array().notNull(),
    cityCodes: text('city_codes').array().default([]).notNull(),
    allSkills: boolean('all_skills').default(false).notNull(),
    teamRevision: bigint('team_revision', { mode: 'number' }),
    active: boolean('active').notNull(),
    ...eventColumns(),
  },
  (table) => [index('technician_projections_org_idx').on(table.orgId)],
);

export const clientModeProjections = pgTable('client_mode_projections', {
  orgId: text('org_id').primaryKey(),
  maintenanceMode: maintenanceMode('maintenance_mode').notNull(),
  ...eventColumns(),
});

export const nodeProjections = pgTable('node_projections', {
  nodeId: text('node_id').primaryKey(),
  clientId: text('client_id').notNull(),
  rootId: text('root_id').notNull(),
  siteRef: text('site_ref'),
  city: text('city'),
  unitId: text('unit_id'),
  locationPath: jsonb('location_path').$type<LocationSegment[]>().notNull(),
  covered: boolean('covered').notNull(),
  active: boolean('active').notNull(),
  ...eventColumns(),
});

export const clientAccessProjections = pgTable('client_access_projections', {
  orgId: text('org_id').primaryKey(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  snapshot: jsonb('snapshot').$type<ClientAccessSnapshotEvent>().notNull(),
});

export const platformAccessProjections = pgTable('platform_access_projections', {
  userId: text('user_id').primaryKey(),
  role: text('role').$type<PlatformTeamMemberSnapshotEvent['role']>().notNull(),
  active: boolean('active').notNull(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
});

export const clientPlanProjections = pgTable('client_plan_projections', {
  orgId: text('org_id').primaryKey(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  snapshot: jsonb('snapshot').$type<ClientPlanSnapshotEvent>().notNull(),
});

export const clientTeamProjections = pgTable('client_team_projections', {
  orgId: text('org_id').primaryKey(),
  revision: bigint('revision', { mode: 'number' }).notNull(),
  snapshot: jsonb('snapshot').$type<ClientTeamSnapshotEvent>().notNull(),
});
