import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import {
  and,
  arrayContains,
  asc,
  count,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import { Database } from '../database/database';
import {
  clientAccessProjections,
  clientPlanProjections,
  nodeProjections,
  technicianProjections,
} from '../database/maintenance-schema';
import { workOrderDispatchQueue } from '../database/schedule-schema';
import {
  workOrderAttachmentRecord,
  workOrderAttachments,
  workOrderEntryRecord,
  workOrderLogs,
  workOrderParts,
  workOrderRecord,
  workOrders,
  workOrderStatusHistory,
  type WorkOrderRecord,
} from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { RedisClient } from '../shared/redis-client';
import { dispatchEligibility, technicianWorkload } from '../scheduling/work-order-dispatch';
import { canScheduleClient, technicianScope } from '../scheduling/schedule-team';
import { assignmentTeam, requireWorkOrder, workOrderScope } from './work-order-access';
import { activeClientMember, currentPaidPlan, siteRoot, siteRootJoin } from './work-order-coverage';
import type { ListWorkOrdersDto } from './work-order-dto';
import type {
  WorkOrderAttachmentRecord,
  WorkOrderLogRecord,
  WorkOrderPartRecord,
} from './work-order-entries';
import { WorkOrderStorage } from './work-order-storage';

type WorkOrderPage = {
  data: WorkOrderRecord[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
};

type SharedWorkOrder = Pick<WorkOrderRecord, 'number' | 'category' | 'status'> & { place: string };

type WorkOrderHistoryEntry = Omit<
  typeof workOrderStatusHistory.$inferSelect,
  'sequence' | 'occurredAt'
> & {
  occurredAt: string;
};

type SuggestedTechnician = Pick<
  typeof technicianProjections.$inferSelect,
  'userId' | 'orgId' | 'role' | 'skills'
> & {
  openJobs: number;
};

function workOrderFilters(user: AuthenticatedUser, filters: ListWorkOrdersDto) {
  const { status, priority, category, assigneeId, reporterId, nodeId, search, from, to } = filters;
  const start = from ? new Date(from) : undefined;
  const end = to ? new Date(to) : undefined;
  const endOfDay = to?.length === 10;
  if (end && endOfDay) end.setUTCDate(end.getUTCDate() + 1);
  if (start && end && (endOfDay ? start >= end : start > end)) {
    throw new BadRequestException({
      code: 'WORK_ORDER_INVALID_DATE_RANGE',
      message: 'from must be on or before to',
    });
  }
  const pattern = search ? `%${search.replace(/[\\%_]/g, '\\$&')}%` : undefined;
  return and(
    workOrderScope(user, true),
    status ? eq(workOrders.status, status) : undefined,
    priority ? eq(workOrders.priority, priority) : undefined,
    category ? eq(workOrders.category, category) : undefined,
    assigneeId ? eq(workOrders.assigneeId, assigneeId) : undefined,
    reporterId ? eq(workOrders.reporterId, reporterId) : undefined,
    nodeId ? eq(workOrders.nodeId, nodeId) : undefined,
    start ? gte(workOrders.createdAt, start) : undefined,
    end ? (endOfDay ? lt(workOrders.createdAt, end) : lte(workOrders.createdAt, end)) : undefined,
    pattern
      ? or(
          ilike(workOrders.number, pattern),
          ilike(workOrders.title, pattern),
          ilike(workOrders.description, pattern),
        )
      : undefined,
  );
}

export class ListWorkOrdersQuery extends Query<WorkOrderPage> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly filters: ListWorkOrdersDto,
  ) {
    super();
  }
}

@QueryHandler(ListWorkOrdersQuery)
export class ListWorkOrdersHandler implements IQueryHandler<ListWorkOrdersQuery> {
  constructor(private readonly database: Database) {}

  execute({ user, filters }: ListWorkOrdersQuery) {
    const where = workOrderFilters(user, filters);
    const { page, pageSize, sortBy, sortOrder } = filters;
    const sort = sortOrder === 'asc' ? asc : desc;
    const orderBy =
      sortBy === 'assignment'
        ? [
            sort(sql`${workOrders.assigneeId} is not null`),
            desc(workOrders.createdAt),
            desc(workOrders.id),
          ]
        : [sort(workOrders[sortBy]), sort(workOrders.id)];
    return this.database.client.transaction(
      async (transaction) => {
        const [{ total }] = await transaction
          .select({ total: count() })
          .from(workOrders)
          .where(where);
        const orders = await transaction
          .select()
          .from(workOrders)
          .where(where)
          .orderBy(...orderBy)
          .limit(pageSize)
          .offset((page - 1) * pageSize);
        return {
          data: orders.map(workOrderRecord),
          meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

export class ListSharedWorkOrdersQuery extends Query<SharedWorkOrder[]> {
  constructor(readonly user: AuthenticatedUser) {
    super();
  }
}

type DispatchNotice = {
  id: string;
  number: string;
  title: string;
  outcome: NonNullable<typeof workOrderDispatchQueue.$inferSelect.outcome>;
};

export class ListDispatchNoticesQuery extends Query<DispatchNotice[]> {
  constructor(readonly user: AuthenticatedUser) {
    super();
  }
}

@QueryHandler(ListDispatchNoticesQuery)
export class ListDispatchNoticesHandler implements IQueryHandler<ListDispatchNoticesQuery> {
  constructor(private readonly database: Database) {}

  execute({ user }: ListDispatchNoticesQuery) {
    return this.database.client.transaction(
      async (transaction) => {
        const orgId = typeof user.orgId === 'string' ? user.orgId : null;
        const mode = orgId ? 'self' : 'managed';
        const now = new Date();
        if (orgId) {
          const [client] = await transaction
            .select({ access: clientAccessProjections.snapshot })
            .from(clientAccessProjections)
            .where(eq(clientAccessProjections.orgId, orgId));
          if (client?.access.mode !== 'self' || !activeClientMember(client.access, user, now))
            return [];
        }
        const manager = orgId
          ? await canScheduleClient(transaction, user, orgId, now)
          : user.roles.includes('dispatcher');
        const offers = user.roles.includes(orgId ? 'client_technician' : 'our_technician')
          ? and(
              arrayContains(workOrderDispatchQueue.recipientIds, [user.sub]),
              sql`exists (select 1 from ${technicianProjections}
              where ${technicianScope(orgId)} and ${technicianProjections.userId} = ${user.sub}
              and ${technicianProjections.active})`,
            )
          : undefined;
        if (!manager && !offers) return [];

        const notices = await transaction
          .select({
            id: workOrders.id,
            number: workOrders.number,
            title: workOrders.title,
            outcome: workOrderDispatchQueue.outcome,
          })
          .from(workOrderDispatchQueue)
          .innerJoin(workOrders, eq(workOrders.id, workOrderDispatchQueue.workOrderId))
          .innerJoin(
            clientAccessProjections,
            eq(clientAccessProjections.orgId, workOrders.clientId),
          )
          .where(
            and(
              inArray(workOrders.status, ['reported', 'reopened']),
              orgId ? eq(workOrders.clientId, orgId) : undefined,
              eq(sql<string>`${clientAccessProjections.snapshot}->>'mode'`, mode),
              or(offers, manager ? ne(workOrderDispatchQueue.outcome, 'offered') : undefined),
            ),
          )
          .orderBy(desc(workOrderDispatchQueue.readyAt), desc(workOrders.id))
          .limit(25);
        return notices.flatMap(({ outcome, ...notice }) =>
          outcome ? [{ ...notice, outcome }] : [],
        );
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

@QueryHandler(ListSharedWorkOrdersQuery)
export class ListSharedWorkOrdersHandler implements IQueryHandler<ListSharedWorkOrdersQuery> {
  constructor(private readonly database: Database) {}

  execute({ user }: ListSharedWorkOrdersQuery) {
    const { orgId } = user;
    if (typeof orgId !== 'string' || !orgId)
      throw new ForbiddenException('Client membership required');

    return this.database.client.transaction(
      async (transaction) => {
        const now = new Date();
        const [state] = await transaction
          .select({
            access: clientAccessProjections.snapshot,
            plan: clientPlanProjections.snapshot,
          })
          .from(clientAccessProjections)
          .leftJoin(
            clientPlanProjections,
            eq(clientPlanProjections.orgId, clientAccessProjections.orgId),
          )
          .where(eq(clientAccessProjections.orgId, orgId));
        if (!state || !activeClientMember(state.access, user, now)) {
          throw new ForbiddenException('Active client membership required');
        }
        const plan = currentPaidPlan(state.access, state.plan, now);
        const sites = plan?.sites.map(({ ref }) => ref);
        if (!sites?.length) return [];

        const rows = await transaction
          .select({
            number: workOrders.number,
            locationPath: workOrders.locationPath,
            category: workOrders.category,
            status: workOrders.status,
          })
          .from(workOrders)
          .innerJoin(
            nodeProjections,
            and(
              eq(nodeProjections.nodeId, workOrders.nodeId),
              eq(nodeProjections.clientId, workOrders.clientId),
              eq(nodeProjections.siteRef, workOrders.siteRef),
            ),
          )
          .innerJoin(siteRoot, siteRootJoin)
          .where(
            and(
              eq(workOrders.clientId, orgId),
              inArray(workOrders.siteRef, sites),
              isNull(workOrders.unitId),
              isNull(nodeProjections.unitId),
              eq(nodeProjections.active, true),
              eq(siteRoot.active, true),
              eq(siteRoot.siteRef, workOrders.siteRef),
              sql`not exists (
                select 1 from jsonb_array_elements(${nodeProjections.locationPath}) as part(value)
                left join ${nodeProjections} as ancestor
                  on ancestor.node_id = part.value->>'id'
                  and ancestor.client_id = ${nodeProjections.clientId}
                where ancestor.active is distinct from true or ancestor.unit_id is not null
              )`,
            ),
          )
          .orderBy(desc(workOrders.createdAt), desc(workOrders.id));
        return rows.map(({ number, locationPath, category, status }) => ({
          number,
          place: locationPath.map(({ name }) => name).join(' / '),
          category,
          status,
        }));
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

export class GetWorkOrderQuery extends Query<
  WorkOrderRecord & {
    history: WorkOrderHistoryEntry[];
    logs: WorkOrderLogRecord[];
    parts: WorkOrderPartRecord[];
    attachments: WorkOrderAttachmentRecord[];
  }
> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
  ) {
    super();
  }
}

@QueryHandler(GetWorkOrderQuery)
export class GetWorkOrderHandler implements IQueryHandler<GetWorkOrderQuery> {
  constructor(
    private readonly database: Database,
    private readonly storage: WorkOrderStorage,
  ) {}

  async execute({ user, id }: GetWorkOrderQuery) {
    const { order, history, logs, parts, attachments } = await this.database.client.transaction(
      async (transaction) => {
        const order = await requireWorkOrder(transaction, user, id, false, true);
        if (
          user.roles.includes('client_technician') &&
          order.assigneeId !== user.sub &&
          order.reporterId !== user.sub
        ) {
          return { order, history: [], logs: [], parts: [], attachments: [] };
        }
        const history = await transaction
          .select({
            id: workOrderStatusHistory.id,
            workOrderId: workOrderStatusHistory.workOrderId,
            fromStatus: workOrderStatusHistory.fromStatus,
            toStatus: workOrderStatusHistory.toStatus,
            action: workOrderStatusHistory.action,
            actorId: workOrderStatusHistory.actorId,
            assigneeId: workOrderStatusHistory.assigneeId,
            reason: workOrderStatusHistory.reason,
            etaMinMinutes: workOrderStatusHistory.etaMinMinutes,
            etaMaxMinutes: workOrderStatusHistory.etaMaxMinutes,
            note: workOrderStatusHistory.note,
            workSummary: workOrderStatusHistory.workSummary,
            occurredAt: workOrderStatusHistory.occurredAt,
          })
          .from(workOrderStatusHistory)
          .where(eq(workOrderStatusHistory.workOrderId, id))
          .orderBy(workOrderStatusHistory.sequence);
        const logs = await transaction
          .select()
          .from(workOrderLogs)
          .where(eq(workOrderLogs.workOrderId, id))
          .orderBy(workOrderLogs.createdAt, workOrderLogs.id);
        const parts = await transaction
          .select()
          .from(workOrderParts)
          .where(eq(workOrderParts.workOrderId, id))
          .orderBy(workOrderParts.createdAt, workOrderParts.id);
        const attachments = await transaction
          .select()
          .from(workOrderAttachments)
          .where(eq(workOrderAttachments.workOrderId, id))
          .orderBy(workOrderAttachments.createdAt, workOrderAttachments.id);
        return { order, history, logs, parts, attachments };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );

    return {
      ...workOrderRecord(order),
      history: history.map((entry) => ({ ...entry, occurredAt: entry.occurredAt.toISOString() })),
      logs: logs.map(workOrderEntryRecord),
      parts: parts.map(workOrderEntryRecord),
      attachments: await Promise.all(
        attachments.map(async (attachment) =>
          workOrderAttachmentRecord(
            attachment,
            await this.storage.downloadUrl(attachment.objectKey),
          ),
        ),
      ),
    };
  }
}

export class SuggestTechniciansQuery extends Query<SuggestedTechnician[]> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
  ) {
    super();
  }
}

@QueryHandler(SuggestTechniciansQuery)
export class SuggestTechniciansHandler implements IQueryHandler<SuggestTechniciansQuery> {
  constructor(
    private readonly database: Database,
    private readonly redis: RedisClient,
  ) {}

  async execute({ user, id }: SuggestTechniciansQuery) {
    const { key, technicians } = await this.database.client.transaction(
      async (transaction) => {
        const order = await requireWorkOrder(transaction, user, id, false, true);
        const { clientId, category } = order;
        const team = await assignmentTeam(transaction, user, clientId);
        const eligible = await dispatchEligibility(transaction, order, new Date());
        const members = eligible?.team === team ? eligible.technicians : [];
        const workload = await technicianWorkload(
          transaction,
          members.map(({ userId }) => userId),
        );
        const technicians = members.map(({ userId, orgId, role, skills }) => ({
          userId,
          orgId,
          role,
          skills,
          openJobs: workload.get(userId) ?? 0,
        }));
        const scope = team === 'platform' ? 'platform' : `client:${encodeURIComponent(clientId)}`;
        return {
          key: `work-orders:open-jobs:${scope}:${encodeURIComponent(category)}`,
          technicians,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    if (!technicians.length) return [];

    const workload = this.redis.multi().del(key);
    for (let offset = 0; offset < technicians.length; offset += 500) {
      workload.zadd(
        key,
        ...technicians
          .slice(offset, offset + 500)
          .flatMap(({ openJobs, userId }) => [openJobs, userId]),
      );
    }
    const result = await workload
      .expire(key, 60)
      .zrange(key, 0, -1)
      .exec()
      .catch(() => null);
    if (!result || result.some(([error]) => error)) {
      throw new ServiceUnavailableException('Technician workload is unavailable');
    }
    const ids = result.at(-1)?.[1] as string[];
    const byId = new Map(technicians.map((technician) => [technician.userId, technician]));
    return ids.map((id) => byId.get(id)).filter((technician) => technician !== undefined);
  }
}
