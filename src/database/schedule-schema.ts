import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { technicianProjections } from './maintenance-schema';
import { workOrders } from './work-order-schema';

export const shifts = pgTable(
  'schedule_shifts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    orgId: text('org_id'),
    cityCode: text('city_code').notNull(),
    weekday: integer('weekday').notNull(),
    startMinute: integer('start_minute').notNull(),
    endMinute: integer('end_minute').notNull(),
    technicianId: text('technician_id')
      .notNull()
      .references(() => technicianProjections.userId, { onDelete: 'cascade' }),
  },
  (table) => [
    index('schedule_shifts_team_day_idx').on(table.orgId, table.weekday, table.cityCode),
    index('schedule_shifts_technician_idx').on(table.technicianId),
    check('schedule_shifts_weekday_check', sql`${table.weekday} between 1 and 7`),
    check(
      'schedule_shifts_window_check',
      sql`${table.startMinute} >= 0 and ${table.startMinute} < ${table.endMinute} and ${table.endMinute} <= 1440`,
    ),
  ],
);

export const absences = pgTable(
  'schedule_absences',
  {
    technicianId: text('technician_id')
      .notNull()
      .references(() => technicianProjections.userId, { onDelete: 'cascade' }),
    date: date('date').notNull(),
  },
  (table) => [primaryKey({ columns: [table.technicianId, table.date] })],
);

export const substitutions = pgTable(
  'schedule_substitutions',
  {
    shiftId: uuid('shift_id')
      .notNull()
      .references(() => shifts.id, { onDelete: 'cascade' }),
    date: date('date').notNull(),
    technicianId: text('technician_id')
      .notNull()
      .references(() => technicianProjections.userId, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.shiftId, table.date] })],
);

export const scheduleSettings = pgTable('schedule_settings', {
  orgId: text('org_id').primaryKey(),
  notifyAllQualified: boolean('notify_all_qualified').default(false).notNull(),
});

export const workOrderDispatchQueue = pgTable(
  'work_order_dispatch_queue',
  {
    workOrderId: uuid('work_order_id')
      .primaryKey()
      .references(() => workOrders.id, { onDelete: 'cascade' }),
    readyAt: timestamp('ready_at', { withTimezone: true }).notNull(),
    outcome: text('outcome').$type<'offered' | 'uncovered_shift' | 'service_hours_unavailable'>(),
    recipientIds: text('recipient_ids').array().default([]).notNull(),
    offeredAt: timestamp('offered_at', { withTimezone: true }),
    urgentCheckAt: timestamp('urgent_check_at', { withTimezone: true }),
    urgentEscalatedAt: timestamp('urgent_escalated_at', { withTimezone: true }),
  },
  (table) => [
    index('work_order_dispatch_ready_idx')
      .on(table.readyAt)
      .where(sql`${table.outcome} is null`),
    index('work_order_dispatch_urgent_idx')
      .on(table.urgentCheckAt)
      .where(sql`${table.urgentCheckAt} is not null`),
  ],
);

export type Shift = typeof shifts.$inferSelect;
export type Absence = typeof absences.$inferSelect;
export type Substitution = typeof substitutions.$inferSelect;
