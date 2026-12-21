import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { and, arrayContains, count, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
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
  workOrderLogRecord,
  workOrderLogs,
  workOrderRecord,
  workOrders,
  type WorkOrderRecord,
} from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { RedisClient } from '../shared/redis-client';
import { dispatchEligibility, technicianWorkload } from '../scheduling/work-order-dispatch';
import { canScheduleClient, technicianScope } from '../scheduling/schedule-team';
import { assignmentTeam, requireWorkOrder } from './work-order-access';
import { activeClientMember, currentPaidPlan, siteRoot, siteRootJoin } from './work-order-coverage';
import { readWorkOrderDetails, type WorkOrderDetails } from './work-order-detail';
import type { ListWorkOrdersDto } from './work-order-dto';
import type { WorkOrderAttachmentRecord, WorkOrderLogRecord } from './work-order-entries';
import { normalizeWorkOrderFilters, readWorkOrders, workOrderSort } from './work-order-filters';
import { WorkOrderStorage } from './work-order-storage';

type WorkOrderPage = {
  data: (WorkOrderRecord & {
    city: string | null;
    siteRef: string | null;
    elapsedMinutes: number;
  })[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
};

type SharedWorkOrder = Pick<WorkOrderRecord, 'number' | 'category' | 'status'> & { place: string };

type SuggestedTechnician = Pick<
  typeof technicianProjections.$inferSelect,
  'userId' | 'orgId' | 'role' | 'skills'
> & {
  openJobs: number;
};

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
    const { page, pageSize, sortBy, sortOrder, ...requestFilters } = filters;
    const scoped = normalizeWorkOrderFilters(user, requestFilters);
    return this.database.client.transaction(
      async (transaction) => {
        const filtered = readWorkOrders(transaction, user, scoped, new Date());
        const [{ total }] = await transaction
          .with(filtered)
          .select({ total: count() })
          .from(filtered);
        const orders = await transaction
          .with(filtered)
          .select()
          .from(filtered)
          .orderBy(...workOrderSort(filtered, sortBy, sortOrder))
          .limit(pageSize)
          .offset((page - 1) * pageSize);
        return {
          data: orders.map((order) => ({
            ...workOrderRecord(order),
            siteRef: order.reportedSiteRef,
            city: order.city,
            elapsedMinutes: Math.round(order.elapsedMinutes * 100) / 100,
          })),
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
  WorkOrderRecord &
    WorkOrderDetails & {
      logs: WorkOrderLogRecord[];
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
    const { order, details, logs, attachments } = await this.database.client.transaction(
      async (transaction) => {
        const order = await requireWorkOrder(transaction, user, id, false, true);
        const details = (await readWorkOrderDetails(transaction, user, [order])).get(id);
        if (!details) return { order, details, logs: [], attachments: [] };
        const logs = await transaction
          .select()
          .from(workOrderLogs)
          .where(eq(workOrderLogs.workOrderId, id))
          .orderBy(workOrderLogs.createdAt, workOrderLogs.id);
        const attachments = await transaction
          .select()
          .from(workOrderAttachments)
          .where(eq(workOrderAttachments.workOrderId, id))
          .orderBy(workOrderAttachments.createdAt, workOrderAttachments.id);
        return { order, details, logs, attachments };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );

    return {
      ...workOrderRecord(order),
      ...(details ?? { history: [], parts: [] }),
      logs: logs.map(workOrderLogRecord),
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
