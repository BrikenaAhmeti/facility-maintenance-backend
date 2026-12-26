import { BadRequestException } from '@nestjs/common';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  ilike,
  inArray,
  lt,
  lte,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { DatabaseTransaction } from '../database/database';
import {
  clientAccessProjections,
  clientModeProjections,
  clientPlanProjections,
  clientTeamProjections,
  nodeProjections,
} from '../database/maintenance-schema';
import { workOrders, workOrderStatusHistory } from '../database/work-order-schema';
import { localTime, scheduleTimeZone } from '../scheduling/schedule-calendar';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { workOrderScope } from './work-order-access';
import type { ListWorkOrdersDto, WorkOrderFiltersDto } from './work-order-dto';

const reportedSite = alias(nodeProjections, 'reported_site');
const siteRef = sql<string | null>`coalesce(${workOrders.siteRef}, ${reportedSite.siteRef})`;
const projectedCityCode = sql`(
  select site->>'cityCode'
  from jsonb_array_elements(${clientTeamProjections.snapshot}->'siteCities') as site
  where site->>'ref' = ${siteRef}
)`;
const siteCity = sql`coalesce((
  select site->>'city'
  from jsonb_array_elements(${clientPlanProjections.snapshot}->'sites') as site
  where site->>'ref' = ${siteRef}
), ${reportedSite.city})`;
const city = sql<string | null>`coalesce(${projectedCityCode},
  nullif(trim(both '-' from regexp_replace(
    lower(regexp_replace(normalize(${siteCity}, nfd), ${'[\u0300-\u036f]'}, '', 'g')),
    '[^a-z0-9_]+', '-', 'g'
  )), ''))`;
const clientMode = sql<string>`coalesce(
  ${clientModeProjections.maintenanceMode}::text,
  ${clientAccessProjections.snapshot}->>'mode',
  case when ${workOrders.team} = 'client' then 'self' else 'managed' end
)`;
export const completedStatuses = ['done', 'confirmed'] as const;

export function normalizeWorkOrderFilters(
  user: AuthenticatedUser,
  { assigneeId, assigneeIds = [], mode, ...filters }: WorkOrderFiltersDto,
) {
  return {
    ...filters,
    mode: mode ?? (user.roles.includes('platform_admin') ? 'managed' : 'all'),
    assigneeIds: [...new Set(assigneeId ? [...assigneeIds, assigneeId] : assigneeIds)].sort(),
  };
}

export type WorkOrderFilters = ReturnType<typeof normalizeWorkOrderFilters>;

export function workOrderSort(
  orders: ReturnType<typeof readWorkOrders>,
  sortBy: ListWorkOrdersDto['sortBy'],
  sortOrder: ListWorkOrdersDto['sortOrder'],
) {
  const sort = sortOrder === 'asc' ? asc : desc;
  return sortBy === 'assignment'
    ? [sort(sql`${orders.assigneeId} is not null`), desc(orders.createdAt), desc(orders.id)]
    : [sort(orders[sortBy]), sort(orders.id)];
}

function localMidnight(date: string, interval = '0 days') {
  return sql<Date>`(${date}::date + ${interval}::interval) at time zone ${scheduleTimeZone}`;
}

function dateRangeIsOrdered(from: string, to: string) {
  if (from.length === 10) return from <= (to.length === 10 ? to : localTime(new Date(to)).date);
  if (to.length === 10) return localTime(new Date(from)).date <= to;
  return Date.parse(from) <= Date.parse(to);
}

function creationWindow({ day, month, year, from, to }: WorkOrderFilters) {
  const periods = [day, month, year].filter(Boolean).length;
  if (periods > 1 || (periods && (from || to)) || (from && to && !dateRangeIsOrdered(from, to))) {
    throw new BadRequestException({
      code: 'WORK_ORDER_INVALID_DATE_RANGE',
      message: 'Choose one calendar period or an ordered from/to range',
    });
  }
  const start = day ?? (month ? month + '-01' : year ? year + '-01-01' : undefined);
  if (start) {
    const interval = day ? '1 day' : month ? '1 month' : '1 year';
    return and(
      gte(workOrders.createdAt, localMidnight(start)),
      lt(workOrders.createdAt, localMidnight(start, interval)),
    );
  }
  return and(
    from
      ? gte(workOrders.createdAt, from.length === 10 ? localMidnight(from) : new Date(from))
      : undefined,
    to
      ? to.length === 10
        ? lt(workOrders.createdAt, localMidnight(to, '1 day'))
        : lte(workOrders.createdAt, new Date(to))
      : undefined,
  );
}

export function durationMinutes(start: SQLWrapper, end: SQLWrapper) {
  return sql<number>`extract(epoch from (${end} - ${start})) / 60`;
}

export function readWorkOrders(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  filters: WorkOrderFilters,
  now: Date,
) {
  const terminal = transaction
    .select({ at: workOrderStatusHistory.occurredAt, actorId: workOrderStatusHistory.actorId })
    .from(workOrderStatusHistory)
    .where(
      and(
        eq(workOrderStatusHistory.workOrderId, workOrders.id),
        or(
          and(
            inArray(workOrders.status, completedStatuses),
            eq(workOrderStatusHistory.toStatus, 'done'),
          ),
          and(eq(workOrders.status, 'cancelled'), eq(workOrderStatusHistory.toStatus, 'cancelled')),
        ),
      ),
    )
    .orderBy(desc(workOrderStatusHistory.occurredAt), desc(workOrderStatusHistory.sequence))
    .limit(1)
    .as('latest_terminal');
  const end = sql`coalesce(${terminal.at}, ${now.toISOString()}::timestamptz)`;
  const elapsed = sql<number>`greatest(0, ${durationMinutes(workOrders.createdAt, end)})`;
  const { status, priority, category, search, minElapsedMinutes, maxElapsedMinutes } = filters;
  if (
    minElapsedMinutes !== undefined &&
    maxElapsedMinutes !== undefined &&
    minElapsedMinutes > maxElapsedMinutes
  ) {
    throw new BadRequestException({
      code: 'WORK_ORDER_INVALID_ELAPSED_RANGE',
      message: 'minElapsedMinutes must be at most maxElapsedMinutes',
    });
  }
  const pattern = search ? `%${search.replace(/[\\%_]/g, '\\$&')}%` : undefined;
  const where = and(
    workOrderScope(user, true),
    filters.mode !== 'all' ? eq(clientMode, filters.mode) : undefined,
    filters.number ? eq(workOrders.number, filters.number) : undefined,
    status ? eq(workOrders.status, status) : undefined,
    priority ? eq(workOrders.priority, priority) : undefined,
    category ? eq(workOrders.category, category) : undefined,
    filters.assigneeIds.length ? inArray(workOrders.assigneeId, filters.assigneeIds) : undefined,
    filters.clientId ? eq(workOrders.clientId, filters.clientId) : undefined,
    filters.reporterId ? eq(workOrders.reporterId, filters.reporterId) : undefined,
    filters.nodeId ? eq(workOrders.nodeId, filters.nodeId) : undefined,
    filters.siteRef ? eq(siteRef, filters.siteRef) : undefined,
    filters.city ? eq(city, filters.city) : undefined,
    creationWindow(filters),
    minElapsedMinutes !== undefined ? gte(elapsed, minElapsedMinutes) : undefined,
    maxElapsedMinutes !== undefined ? lte(elapsed, maxElapsedMinutes) : undefined,
    pattern
      ? or(
          ilike(workOrders.number, pattern),
          ilike(workOrders.title, pattern),
          ilike(workOrders.description, pattern),
        )
      : undefined,
  );
  return transaction.$with('filtered_work_orders').as(
    transaction
      .select({
        ...getTableColumns(workOrders),
        city: city.as('reported_city'),
        reportedSiteRef: siteRef.as('reported_site_ref'),
        elapsedMinutes: elapsed.mapWith(Number).as('elapsed_minutes'),
        terminalAt: terminal.at,
        terminalActorId: terminal.actorId,
      })
      .from(workOrders)
      .leftJoin(
        reportedSite,
        and(
          eq(reportedSite.nodeId, sql`${workOrders.locationPath}->0->>'id'`),
          eq(reportedSite.rootId, reportedSite.nodeId),
          eq(reportedSite.clientId, workOrders.clientId),
        ),
      )
      .leftJoin(clientModeProjections, eq(clientModeProjections.orgId, workOrders.clientId))
      .leftJoin(clientAccessProjections, eq(clientAccessProjections.orgId, workOrders.clientId))
      .leftJoin(clientPlanProjections, eq(clientPlanProjections.orgId, workOrders.clientId))
      .leftJoin(clientTeamProjections, eq(clientTeamProjections.orgId, workOrders.clientId))
      .leftJoinLateral(terminal, sql`true`)
      .where(where),
  );
}
