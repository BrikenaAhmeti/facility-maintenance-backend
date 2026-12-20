import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { and, asc, count, desc, eq, inArray, sql, type SQLWrapper } from 'drizzle-orm';
import { Database, type DatabaseTransaction } from '../database/database';
import { workOrderStatusHistory } from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import type { WorkOrderFiltersDto } from '../work-orders/work-order-dto';
import {
  completedStatuses,
  durationMinutes,
  normalizeWorkOrderFilters,
  readWorkOrders,
  type WorkOrderFilters,
} from '../work-orders/work-order-filters';
import { openWorkOrderStatuses } from '../work-orders/work-order-status';
import { DashboardCache } from './dashboard-cache';

export type DashboardMetrics = {
  total: number;
  open: number;
  overdue: number;
  urgent: number;
  workload: number;
  averageFirstAcknowledgementMinutes: number | null;
  averageCompletionMinutes: number | null;
};

type TechnicianMetrics = DashboardMetrics & { userId: string };

function countWhere(condition: SQLWrapper) {
  return sql`count(*) filter (where ${condition})`.mapWith(Number);
}

function averageMinutes(minutes: SQLWrapper, condition?: SQLWrapper) {
  const filter = condition ? sql`filter (where ${condition})` : sql.empty();
  return sql`round(avg(${minutes}) ${filter}, 2)`.mapWith({
    mapFromDriverValue: (value: unknown) => (value === null ? null : Number(value)),
  });
}

function dashboardOrders(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  filters: WorkOrderFilters,
) {
  const now = new Date();
  const filtered = readWorkOrders(transaction, user, filters, now);
  const firstAcknowledgement = transaction
    .select({ at: workOrderStatusHistory.occurredAt, actorId: workOrderStatusHistory.actorId })
    .from(workOrderStatusHistory)
    .where(
      and(
        eq(workOrderStatusHistory.workOrderId, filtered.id),
        eq(workOrderStatusHistory.action, 'acknowledged'),
      ),
    )
    .orderBy(asc(workOrderStatusHistory.occurredAt), asc(workOrderStatusHistory.sequence))
    .limit(1)
    .as('first_acknowledgement');
  const acknowledgedAt = sql`coalesce(${firstAcknowledgement.at}, ${filtered.acknowledgedAt})`;
  const open = inArray(filtered.status, openWorkOrderStatuses);
  const completed = inArray(filtered.status, completedStatuses);
  const orders = transaction.$with('dashboard_orders').as(
    transaction
      .select({
        assigneeId: filtered.assigneeId,
        open: open.as('is_open'),
        overdue: sql<boolean>`${open} and ${filtered.dueAt} < ${now.toISOString()}::timestamptz`.as(
          'is_overdue',
        ),
        urgent: sql<boolean>`${open} and ${filtered.priority} = 'urgent'`.as('is_urgent'),
        firstAcknowledgementMinutes: durationMinutes(filtered.createdAt, acknowledgedAt).as(
          'first_ack_minutes',
        ),
        acknowledgedBy: sql<string | null>`case when ${acknowledgedAt} is not null
        then coalesce(${firstAcknowledgement.actorId}, ${filtered.assigneeId}) end`.as(
          'acknowledged_by',
        ),
        completionMinutes: sql<number | null>`case when ${completed}
        then ${durationMinutes(filtered.createdAt, filtered.terminalAt)} end`.as(
          'completion_minutes',
        ),
        completedBy: sql<
          string | null
        >`case when ${completed} then ${filtered.terminalActorId} end`.as('completed_by'),
      })
      .from(filtered)
      .leftJoinLateral(firstAcknowledgement, sql`true`),
  );
  return { filtered, orders };
}

export class ReadDashboardSummaryQuery extends Query<DashboardMetrics> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly filters: WorkOrderFiltersDto,
  ) {
    super();
  }
}

@QueryHandler(ReadDashboardSummaryQuery)
export class ReadDashboardSummaryHandler implements IQueryHandler<ReadDashboardSummaryQuery> {
  constructor(
    private readonly database: Database,
    private readonly cache: DashboardCache,
  ) {}

  execute({ user, filters }: ReadDashboardSummaryQuery) {
    const scoped = normalizeWorkOrderFilters(user, filters);
    return this.cache.read('summary', user, scoped, () =>
      this.database.client.transaction(
        async (transaction) => {
          const { filtered, orders } = dashboardOrders(transaction, user, scoped);
          const [summary] = await transaction
            .with(filtered, orders)
            .select({
              total: count(),
              open: countWhere(orders.open),
              overdue: countWhere(orders.overdue),
              urgent: countWhere(orders.urgent),
              workload: countWhere(sql`${orders.open} and ${orders.assigneeId} is not null`),
              averageFirstAcknowledgementMinutes: averageMinutes(
                orders.firstAcknowledgementMinutes,
              ),
              averageCompletionMinutes: averageMinutes(orders.completionMinutes),
            })
            .from(orders);
          return summary;
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
  }
}

export class ReadDashboardTechniciansQuery extends Query<TechnicianMetrics[]> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly filters: WorkOrderFiltersDto,
  ) {
    super();
  }
}

@QueryHandler(ReadDashboardTechniciansQuery)
export class ReadDashboardTechniciansHandler implements IQueryHandler<ReadDashboardTechniciansQuery> {
  constructor(
    private readonly database: Database,
    private readonly cache: DashboardCache,
  ) {}

  execute({ user, filters }: ReadDashboardTechniciansQuery) {
    const scoped = normalizeWorkOrderFilters(user, filters);
    return this.cache.read('technicians', user, scoped, () =>
      this.database.client.transaction(
        (transaction) => {
          const { filtered, orders } = dashboardOrders(transaction, user, scoped);
          const technician = sql<string>`technician.user_id`;
          const assigned = sql`${technician} = ${orders.assigneeId}`;
          const workload = countWhere(sql`${assigned} and ${orders.open}`);
          return transaction
            .with(filtered, orders)
            .select({
              userId: technician,
              total: countWhere(assigned),
              open: workload,
              overdue: countWhere(sql`${assigned} and ${orders.overdue}`),
              urgent: countWhere(sql`${assigned} and ${orders.urgent}`),
              workload,
              averageFirstAcknowledgementMinutes: averageMinutes(
                orders.firstAcknowledgementMinutes,
                sql`${technician} = ${orders.acknowledgedBy}`,
              ),
              averageCompletionMinutes: averageMinutes(
                orders.completionMinutes,
                sql`${technician} = ${orders.completedBy}`,
              ),
            })
            .from(orders)
            .crossJoinLateral(
              sql`(
              select distinct unnest(array[${orders.assigneeId}, ${orders.acknowledgedBy}, ${orders.completedBy}]) as user_id
            ) as technician`,
            )
            .where(
              and(
                sql`${technician} is not null`,
                scoped.assigneeIds.length ? inArray(technician, scoped.assigneeIds) : undefined,
              ),
            )
            .groupBy(technician)
            .orderBy(desc(workload), asc(technician));
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      ),
    );
  }
}
