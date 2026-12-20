import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Query, QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { Database, type DatabaseTransaction } from '../database/database';
import { clientAccessProjections } from '../database/maintenance-schema';
import { workOrderDispatchQueue } from '../database/schedule-schema';
import { workOrders, type WorkOrder } from '../database/work-order-schema';
import { localTime } from '../scheduling/schedule-calendar';
import { scheduledWork } from '../scheduling/schedule-store';
import { lockSchedule } from '../scheduling/schedule-team';
import { dispatchEligibility } from '../scheduling/work-order-dispatch';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { activeClientMember } from './work-order-coverage';
import { claimableWorkOrderStatuses, isClaimableWorkOrder } from './work-order-status';

type Offer = Pick<WorkOrder, 'id' | 'number' | 'title' | 'category' | 'priority'>;
type DispatchEligibility = NonNullable<Awaited<ReturnType<typeof dispatchEligibility>>>;

function offerOrganization(user: AuthenticatedUser) {
  if (typeof user.orgId === 'string' && user.orgId && user.roles.includes('client_technician')) {
    return user.orgId;
  }
  if (user.orgId == null && user.roles.includes('our_technician')) return null;
  throw new ForbiddenException('Work order offers require a technician account');
}

function offerScope(orgId: string | null) {
  return and(
    orgId ? eq(workOrders.clientId, orgId) : undefined,
    eq(sql<string>`${clientAccessProjections.snapshot}->>'mode'`, orgId ? 'self' : 'managed'),
  );
}

export function isEligibleForOffer(
  policy: DispatchEligibility,
  user: AuthenticatedUser,
  now: Date,
) {
  return (
    policy.orgId === offerOrganization(user) &&
    (!policy.orgId || activeClientMember(policy.access, user, now)) &&
    policy.technicians.some(({ userId }) => userId === user.sub)
  );
}

export async function lockWorkOrderOffer(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  id: string,
) {
  const orgId = offerOrganization(user);
  const [entry] = await transaction
    .select({ order: workOrders })
    .from(workOrders)
    .innerJoin(clientAccessProjections, eq(clientAccessProjections.orgId, workOrders.clientId))
    .where(and(eq(workOrders.id, id), offerScope(orgId)))
    .for('update', { of: workOrders });
  if (!entry)
    throw new NotFoundException({ code: 'WORK_ORDER_NOT_FOUND', message: 'Work order not found' });

  const { order } = entry;
  const [dispatch] = await transaction
    .select({ outcome: workOrderDispatchQueue.outcome })
    .from(workOrderDispatchQueue)
    .where(eq(workOrderDispatchQueue.workOrderId, id));
  if (
    dispatch?.outcome !== 'offered' ||
    !isClaimableWorkOrder(order.status) ||
    order.assigneeId ||
    order.acknowledgedAt
  ) {
    throw new ConflictException({
      code: 'WORK_ORDER_OFFER_UNAVAILABLE',
      message: 'This work order is no longer available to claim',
    });
  }
  await lockSchedule(transaction, orgId);
  return order;
}

export class ListWorkOrderOffersQuery extends Query<Offer[]> {
  constructor(readonly user: AuthenticatedUser) {
    super();
  }
}

@QueryHandler(ListWorkOrderOffersQuery)
export class ListWorkOrderOffersHandler implements IQueryHandler<ListWorkOrderOffersQuery> {
  constructor(private readonly database: Database) {}

  execute({ user }: ListWorkOrderOffersQuery) {
    const orgId = offerOrganization(user);
    return this.database.client.transaction(
      async (transaction) => {
        const now = new Date();
        const roster = await scheduledWork(transaction, orgId, localTime(now).date, 1);
        if (!roster.technicians.some(({ userId, active }) => userId === user.sub && active))
          return [];

        const offers: Offer[] = [];
        const pageSize = 25;
        let before: { readyAt: Date; order: WorkOrder } | undefined;
        while (offers.length < pageSize) {
          const page = await transaction
            .select({ readyAt: workOrderDispatchQueue.readyAt, order: workOrders })
            .from(workOrderDispatchQueue)
            .innerJoin(workOrders, eq(workOrders.id, workOrderDispatchQueue.workOrderId))
            .innerJoin(
              clientAccessProjections,
              eq(clientAccessProjections.orgId, workOrders.clientId),
            )
            .where(
              and(
                offerScope(orgId),
                eq(workOrderDispatchQueue.outcome, 'offered'),
                inArray(workOrders.status, claimableWorkOrderStatuses),
                isNull(workOrders.assigneeId),
                isNull(workOrders.acknowledgedAt),
                before &&
                  or(
                    lt(workOrderDispatchQueue.readyAt, before.readyAt),
                    and(
                      eq(workOrderDispatchQueue.readyAt, before.readyAt),
                      lt(workOrders.id, before.order.id),
                    ),
                  ),
              ),
            )
            .orderBy(desc(workOrderDispatchQueue.readyAt), desc(workOrders.id))
            .limit(pageSize);
          for (const { order } of page) {
            const eligibility = await dispatchEligibility(transaction, order, now, { roster });
            if (!eligibility || !isEligibleForOffer(eligibility, user, now)) continue;
            const { id, number, title, category, priority } = order;
            offers.push({ id, number, title, category, priority });
            if (offers.length === pageSize) return offers;
          }
          if (page.length < pageSize) break;
          before = page[page.length - 1];
        }
        return offers;
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}
