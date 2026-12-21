import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpException,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  Command,
  CommandBus,
  CommandHandler,
  Query as CqrsQuery,
  QueryBus,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { and, eq, sql } from 'drizzle-orm';
import { Audited } from '../audit/audit-http';
import { queueAudit } from '../audit/audit-record';
import { Database, type DatabaseTransaction } from '../database/database';
import { clientAccessProjections } from '../database/maintenance-schema';
import { preventiveSchedules, type PreventiveSchedule } from '../database/preventive-schema';
import { requireCurrentMembership } from '../projections/current-membership';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { canAssistReporting } from '../work-orders/work-order-access';
import { activeClientMember } from '../work-orders/work-order-coverage';
import { resolveReportTarget } from '../work-orders/report-work-order';
import { CreatePreventiveDto, EditPreventiveDto, PreventiveFiltersDto } from './preventive-dto';
import { canScheduleClient, schedulerRoles } from './schedule-team';

async function scheduleScope(transaction: DatabaseTransaction, user: AuthenticatedUser, now: Date) {
  if (!user.orgId && canAssistReporting(user)) {
    return sql`exists (select 1 from ${clientAccessProjections}
      where ${clientAccessProjections.orgId} = ${preventiveSchedules.clientId}
      and ${clientAccessProjections.snapshot}->>'mode' = 'managed')`;
  }
  if (typeof user.orgId === 'string') {
    const [client] = await transaction
      .select({ access: clientAccessProjections.snapshot })
      .from(clientAccessProjections)
      .where(eq(clientAccessProjections.orgId, user.orgId));
    const member = client && activeClientMember(client.access, user, now);
    if (
      member?.role === 'client_admin' ||
      (await canScheduleClient(transaction, user, user.orgId, now))
    ) {
      return eq(preventiveSchedules.clientId, user.orgId);
    }
  }
  throw new ForbiddenException('Preventive scheduling is forbidden for this client');
}

class ListPreventiveQuery extends CqrsQuery<PreventiveSchedule[]> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly clientId?: string,
  ) {
    super();
  }
}

@QueryHandler(ListPreventiveQuery)
export class ListPreventiveHandler implements IQueryHandler<ListPreventiveQuery> {
  constructor(private readonly database: Database) {}

  execute({ user, clientId }: ListPreventiveQuery) {
    return this.database.client.transaction(
      async (transaction) => {
        const scope = await scheduleScope(transaction, user, new Date());
        return transaction
          .select()
          .from(preventiveSchedules)
          .where(and(scope, clientId ? eq(preventiveSchedules.clientId, clientId) : undefined))
          .orderBy(preventiveSchedules.nextRunAt, preventiveSchedules.id);
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
  }
}

type ScheduleChange = { input: CreatePreventiveDto } | { id: string; input: EditPreventiveDto };

class SavePreventiveCommand extends Command<PreventiveSchedule> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly change: ScheduleChange,
  ) {
    super();
  }
}

@CommandHandler(SavePreventiveCommand)
export class SavePreventiveHandler implements ICommandHandler<SavePreventiveCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, change }: SavePreventiveCommand) {
    return this.database.client.transaction(async (transaction) => {
      await requireCurrentMembership(transaction, user, true);
      const now = new Date();
      const scope = await scheduleScope(transaction, user, now);
      if (!('id' in change)) {
        const { intervalDays, nextRunAt, ...report } = change.input;
        const owner = typeof user.orgId === 'string' ? { clientId: user.orgId } : { user };
        const target = await resolveReportTarget(transaction, report, owner, now, 'preventive');
        if ('status' in target) throw new HttpException(target.body, target.status);
        const [saved] = await transaction
          .insert(preventiveSchedules)
          .values({
            clientId: target.node.clientId,
            createdBy: user.sub,
            report,
            intervalDays,
            nextRunAt: new Date(nextRunAt),
          })
          .returning();
        await queueAudit(
          transaction,
          [
            {
              actor: user.sub,
              clientId: saved.clientId,
              action: 'schedule.create_preventive',
              target: { type: 'preventive_schedule', id: saved.id },
              changedFields: ['report', 'intervalDays', 'nextRunAt'],
            },
          ],
          now,
        );
        return saved;
      }

      const row = eq(preventiveSchedules.id, change.id);
      const [current] = await transaction
        .select()
        .from(preventiveSchedules)
        .where(and(row, scope))
        .for('update');
      if (!current) throw new NotFoundException('Preventive schedule not found');
      const { report, intervalDays, nextRunAt, paused } = change.input;
      if (report || paused === false) {
        const target = await resolveReportTarget(
          transaction,
          report ?? current.report,
          { clientId: current.clientId },
          now,
          'preventive',
        );
        if ('status' in target) throw new HttpException(target.body, target.status);
      }
      const [saved] = await transaction
        .update(preventiveSchedules)
        .set({
          report,
          intervalDays,
          paused,
          nextRunAt: nextRunAt ? new Date(nextRunAt) : undefined,
          retryAt: null,
          blockedReason: null,
        })
        .where(row)
        .returning();
      await queueAudit(
        transaction,
        [
          {
            actor: user.sub,
            clientId: current.clientId,
            action: 'schedule.update_preventive',
            target: { type: 'preventive_schedule', id: current.id },
            changedFields: Object.entries(change.input)
              .filter(([, value]) => value !== undefined)
              .map(([key]) => key),
          },
        ],
        now,
      );
      return saved;
    });
  }
}

@Controller('schedules/preventive')
@Roles('platform_admin', ...schedulerRoles)
export class PreventiveController {
  constructor(
    private readonly queries: QueryBus,
    private readonly commands: CommandBus,
  ) {}

  @Get()
  @Audited('schedule.list_preventive', 'preventive_schedule', true)
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: AuthenticatedUser, @Query() { clientId }: PreventiveFiltersDto) {
    return this.queries.execute(new ListPreventiveQuery(user, clientId));
  }

  @Post()
  @Audited('schedule.create_preventive', 'preventive_schedule')
  create(@CurrentUser() user: AuthenticatedUser, @Body() input: CreatePreventiveDto) {
    return this.commands.execute(new SavePreventiveCommand(user, { input }));
  }

  @Patch(':id')
  @Audited('schedule.update_preventive', 'preventive_schedule')
  edit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: EditPreventiveDto,
  ) {
    return this.commands.execute(new SavePreventiveCommand(user, { id, input }));
  }
}
