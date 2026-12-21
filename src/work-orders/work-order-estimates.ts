import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import {
  Command,
  CommandHandler,
  Query,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { and, eq } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import { Database, type DatabaseTransaction } from '../database/database';
import { clientAccessProjections } from '../database/maintenance-schema';
import {
  workOrderEstimates,
  workOrderRates,
  type WorkOrderCharges,
  type WorkOrderEstimate,
  type WorkOrderRates,
  type WorkOrderVisit,
} from '../database/work-order-billing-schema';
import type { WorkOrder } from '../database/work-order-schema';
import { requireCurrentMembership } from '../projections/current-membership';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { isAssignedTechnician, requireWorkOrder } from './work-order-access';
import {
  fitsWorkOrderEstimate,
  isResolvedWorkOrder,
  latestWorkOrderEstimate,
  priceManagedWork,
  readManagedWork,
  readWorkOrderRates,
} from './work-order-billing';
import { activeClientMember } from './work-order-coverage';
import type {
  DecideWorkOrderEstimateDto,
  EditWorkOrderRatesDto,
  ProposeWorkOrderEstimateDto,
} from './work-order-estimate-dto';
import { readWorkOrderVisit } from './work-order-site-usage';

function estimateRecord(estimate: WorkOrderEstimate) {
  const { createdAt, decidedAt, ...data } = estimate;
  return {
    ...data,
    createdAt: createdAt.toISOString(),
    decidedAt: decidedAt?.toISOString() ?? null,
  };
}

function visitRecord(visit: WorkOrderVisit) {
  const { siteRef, year, included, state, rates, reservedAt, closedAt } = visit;
  return {
    siteRef,
    year,
    included,
    state,
    rates,
    reservedAt: reservedAt.toISOString(),
    closedAt: closedAt?.toISOString() ?? null,
  };
}

type EstimateRecord = ReturnType<typeof estimateRecord>;
type BillingDetails = {
  visit: ReturnType<typeof visitRecord> | null;
  estimate: EstimateRecord | null;
  charges: WorkOrderCharges | null;
};

async function requireEstimateAccess(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  order: WorkOrder,
  action: 'read' | 'propose' | 'decide',
  now: Date,
) {
  if (
    action !== 'decide' &&
    user.orgId == null &&
    (user.roles.some((role) => role === 'platform_admin' || role === 'dispatcher') ||
      isAssignedTechnician(user, order))
  )
    return;
  if (
    action !== 'propose' &&
    user.orgId === order.clientId &&
    user.roles.includes('client_admin')
  ) {
    const [entry] = await transaction
      .select({ snapshot: clientAccessProjections.snapshot })
      .from(clientAccessProjections)
      .where(eq(clientAccessProjections.orgId, order.clientId));
    if (entry && activeClientMember(entry.snapshot, user, now)?.role === 'client_admin') return;
  }
  throw new ForbiddenException('Access to this work order estimate is forbidden');
}

export class ReadWorkOrderEstimateQuery extends Query<BillingDetails> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
  ) {
    super();
  }
}

@QueryHandler(ReadWorkOrderEstimateQuery)
export class ReadWorkOrderEstimateHandler implements IQueryHandler<ReadWorkOrderEstimateQuery> {
  constructor(private readonly database: Database) {}

  async execute({ user, id }: ReadWorkOrderEstimateQuery) {
    const { clientId, ...details } = await this.database.client.transaction(
      async (transaction) => {
        const order = await requireWorkOrder(transaction, user, id);
        await requireEstimateAccess(transaction, user, order, 'read', new Date());
        const visit = await readWorkOrderVisit(transaction, id);
        const estimate = visit && (await latestWorkOrderEstimate(transaction, id));
        return {
          clientId: order.clientId,
          visit: visit ? visitRecord(visit) : null,
          estimate: estimate ? estimateRecord(estimate) : null,
          charges: visit?.charges ?? null,
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    await queueAudit(this.database.client, [
      {
        actor: user.sub,
        clientId,
        action: 'work_order.read_estimate',
        target: { type: 'work_order', id },
      },
    ]);
    return details;
  }
}

type EstimateChange =
  | { type: 'propose'; input: ProposeWorkOrderEstimateDto }
  | { type: 'decide'; input: DecideWorkOrderEstimateDto };

export class ChangeWorkOrderEstimateCommand extends Command<EstimateRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly change: EstimateChange,
  ) {
    super();
  }
}

@CommandHandler(ChangeWorkOrderEstimateCommand)
export class ChangeWorkOrderEstimateHandler implements ICommandHandler<ChangeWorkOrderEstimateCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, id, change }: ChangeWorkOrderEstimateCommand) {
    return this.database.client.transaction(async (transaction) => {
      const order = await requireWorkOrder(transaction, user, id, true);
      const now = new Date();
      await requireEstimateAccess(transaction, user, order, change.type, now);
      const visit = await readWorkOrderVisit(transaction, id);
      if (!visit || (change.type === 'propose' && order.team !== 'platform')) {
        throw new ConflictException({
          code: 'WORK_ORDER_VISIT_REQUIRED',
          message: 'A managed visit must be accepted before quoting work',
        });
      }
      if (isResolvedWorkOrder(order) || visit.state !== 'reserved') {
        throw new ConflictException({
          code: 'WORK_ORDER_ESTIMATE_CLOSED',
          message: 'The estimate for this work order is closed',
        });
      }
      const current = await latestWorkOrderEstimate(transaction, id);
      const estimate = await (change.type === 'propose'
        ? this.propose(transaction, visit, current, user.sub, change.input, now)
        : this.decide(transaction, current, user.sub, change.input, now));
      await queueAudit(
        transaction,
        [
          {
            actor: user.sub,
            clientId: order.clientId,
            action:
              change.type === 'propose'
                ? 'work_order.propose_estimate'
                : 'work_order.decide_estimate',
            target: { type: 'work_order', id },
            changedFields:
              change.type === 'propose' ? ['revision', 'quote'] : ['state', 'decidedAt'],
          },
        ],
        now,
      );
      return estimate;
    });
  }

  private async propose(
    transaction: DatabaseTransaction,
    visit: WorkOrderVisit,
    current: WorkOrderEstimate | undefined,
    createdBy: string,
    input: ProposeWorkOrderEstimateDto,
    now: Date,
  ) {
    const { workOrderId, rates, included } = visit;
    const quote = priceManagedWork(input, rates, included);
    const recorded = await readManagedWork(transaction, workOrderId);
    if (!fitsWorkOrderEstimate(recorded, quote, rates)) {
      throw new ConflictException({
        code: 'WORK_ORDER_ESTIMATE_BELOW_RECORDED_WORK',
        message: 'The estimate must cover the time and parts already recorded',
      });
    }
    if (
      current?.quote.minutes === quote.minutes &&
      current.quote.parts.length === quote.parts.length &&
      current.quote.parts.every((part, index) => {
        const next = quote.parts[index];
        return (
          part.name === next.name &&
          part.quantity === next.quantity &&
          part.unitPriceCents === next.unitPriceCents
        );
      })
    )
      return estimateRecord(current);
    const [estimate] = await transaction
      .insert(workOrderEstimates)
      .values({
        workOrderId,
        revision: (current?.revision ?? 0) + 1,
        rates,
        quote,
        createdBy,
        createdAt: now,
      })
      .returning();
    return estimateRecord(estimate);
  }

  private async decide(
    transaction: DatabaseTransaction,
    current: WorkOrderEstimate | undefined,
    decidedBy: string,
    { revision, decision, reason }: DecideWorkOrderEstimateDto,
    now: Date,
  ) {
    if (!current || current.revision !== revision) {
      throw new ConflictException({
        code: 'WORK_ORDER_ESTIMATE_CHANGED',
        message: 'The estimate has changed. Review the current revision',
      });
    }
    const state = decision === 'approve' ? 'approved' : 'rejected';
    if (
      current.state === state &&
      current.decidedBy === decidedBy &&
      current.reason === (reason ?? null)
    )
      return estimateRecord(current);
    if (current.state !== 'pending') {
      throw new ConflictException({
        code: 'WORK_ORDER_ESTIMATE_DECIDED',
        message: 'This estimate revision has already been reviewed',
      });
    }
    const [estimate] = await transaction
      .update(workOrderEstimates)
      .set({ state, decidedBy, decidedAt: now, reason: reason ?? null })
      .where(
        and(
          eq(workOrderEstimates.workOrderId, current.workOrderId),
          eq(workOrderEstimates.revision, revision),
        ),
      )
      .returning();
    return estimateRecord(estimate);
  }
}

export class ReadWorkOrderRatesQuery extends Query<WorkOrderRates> {}

@QueryHandler(ReadWorkOrderRatesQuery)
export class ReadWorkOrderRatesHandler implements IQueryHandler<ReadWorkOrderRatesQuery> {
  constructor(private readonly database: Database) {}

  execute() {
    return this.database.client.transaction(readWorkOrderRates);
  }
}

export class EditWorkOrderRatesCommand extends Command<WorkOrderRates> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly input: EditWorkOrderRatesDto,
  ) {
    super();
  }
}

@CommandHandler(EditWorkOrderRatesCommand)
export class EditWorkOrderRatesHandler implements ICommandHandler<EditWorkOrderRatesCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, input }: EditWorkOrderRatesCommand) {
    if (input.hourlyRateCents === undefined && input.extraVisitCents === undefined)
      throw new BadRequestException('Provide at least one work order rate');
    return this.database.client.transaction(async (transaction) => {
      await requireCurrentMembership(transaction, user, true);
      const [rates] = await transaction
        .update(workOrderRates)
        .set(input)
        .where(eq(workOrderRates.id, 1))
        .returning({
          hourlyRateCents: workOrderRates.hourlyRateCents,
          extraVisitCents: workOrderRates.extraVisitCents,
        });
      await queueAudit(transaction, [
        {
          actor: user.sub,
          action: 'work_order.update_rates',
          target: { type: 'work_order_rates' },
          changedFields: Object.entries(input)
            .filter(([, value]) => value !== undefined)
            .map(([key]) => key),
        },
      ]);
      return rates;
    });
  }
}
