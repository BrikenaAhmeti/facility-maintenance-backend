import { ConflictException } from '@nestjs/common';
import {
  Command,
  CommandHandler,
  Query,
  QueryHandler,
  type ICommandHandler,
  type IQueryHandler,
} from '@nestjs/cqrs';
import { and, count, desc, eq } from 'drizzle-orm';
import { queueAudit } from '../audit/audit-record';
import { Database, type DatabaseTransaction } from '../database/database';
import { clientAccessProjections } from '../database/maintenance-schema';
import {
  workOrderEntryRecord,
  workOrderEvents,
  workOrderMessages,
} from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import {
  canReviewWorkOrder,
  isAssignedTechnician,
  requireWorkOrder,
  workOrderNotFound,
} from './work-order-access';
import type { PostWorkOrderMessageDto, WorkOrderPaginationDto } from './work-order-dto';

const messageColumns = {
  id: workOrderMessages.id,
  workOrderId: workOrderMessages.workOrderId,
  authorId: workOrderMessages.authorId,
  clientMessageId: workOrderMessages.clientMessageId,
  text: workOrderMessages.text,
  createdAt: workOrderMessages.createdAt,
};

type MessageRow = Pick<typeof workOrderMessages.$inferSelect, keyof typeof messageColumns>;
type WorkOrderMessageRecord = ReturnType<typeof workOrderEntryRecord<MessageRow>>;
type WorkOrderMessagePage = {
  data: WorkOrderMessageRecord[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
};

async function requireMessageAccess(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  id: string,
  lock = false,
) {
  const order = await requireWorkOrder(transaction, user, id, lock);
  if (!canReviewWorkOrder(user, order) && !isAssignedTechnician(user, order)) {
    throw workOrderNotFound();
  }

  const [client] = await transaction
    .select({ access: clientAccessProjections.snapshot })
    .from(clientAccessProjections)
    .where(eq(clientAccessProjections.orgId, order.clientId));
  const members = client?.access.members;
  if (
    user.orgId === order.clientId &&
    members &&
    !members.some(
      ({ userId, role, active }) => active && userId === user.sub && user.roles.includes(role),
    )
  ) {
    throw workOrderNotFound();
  }
  return { order, members: members ?? [] };
}

export class ListWorkOrderMessagesQuery extends Query<WorkOrderMessagePage> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly pagination: WorkOrderPaginationDto,
  ) {
    super();
  }
}

@QueryHandler(ListWorkOrderMessagesQuery)
export class ListWorkOrderMessagesHandler implements IQueryHandler<ListWorkOrderMessagesQuery> {
  constructor(private readonly database: Database) {}

  async execute({ user, id, pagination: { page, pageSize } }: ListWorkOrderMessagesQuery) {
    const { clientId, ...response } = await this.database.client.transaction(
      async (transaction) => {
        const { order } = await requireMessageAccess(transaction, user, id);
        const thread = eq(workOrderMessages.workOrderId, order.id);
        const [{ total }] = await transaction
          .select({ total: count() })
          .from(workOrderMessages)
          .where(thread);
        const messages = await transaction
          .select(messageColumns)
          .from(workOrderMessages)
          .where(thread)
          .orderBy(desc(workOrderMessages.sequence))
          .limit(pageSize)
          .offset((page - 1) * pageSize);
        return {
          clientId: order.clientId,
          data: messages.map(workOrderEntryRecord),
          meta: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
        };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
    await queueAudit(this.database.client, [
      {
        actor: user.sub,
        clientId,
        action: 'work_order.read_messages',
        target: { type: 'work_order', id },
      },
    ]);
    return response;
  }
}

export class PostWorkOrderMessageCommand extends Command<WorkOrderMessageRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly input: PostWorkOrderMessageDto,
  ) {
    super();
  }
}

@CommandHandler(PostWorkOrderMessageCommand)
export class PostWorkOrderMessageHandler implements ICommandHandler<PostWorkOrderMessageCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, id, input: { clientMessageId, text } }: PostWorkOrderMessageCommand) {
    return this.database.client.transaction(async (transaction) => {
      const { order, members } = await requireMessageAccess(transaction, user, id, true);
      const [message] = await transaction
        .insert(workOrderMessages)
        .values({ workOrderId: order.id, authorId: user.sub, clientMessageId, text })
        .onConflictDoNothing({
          target: [
            workOrderMessages.workOrderId,
            workOrderMessages.authorId,
            workOrderMessages.clientMessageId,
          ],
        })
        .returning(messageColumns);
      if (!message) {
        const [existing] = await transaction
          .select(messageColumns)
          .from(workOrderMessages)
          .where(
            and(
              eq(workOrderMessages.workOrderId, order.id),
              eq(workOrderMessages.authorId, user.sub),
              eq(workOrderMessages.clientMessageId, clientMessageId),
            ),
          );
        if (existing?.text !== text) {
          throw new ConflictException({
            code: 'WORK_ORDER_MESSAGE_ID_REUSED',
            message: 'This client message ID already belongs to a different message',
          });
        }
        return workOrderEntryRecord(existing);
      }

      const admins = members.filter(({ active, role }) => active && role === 'client_admin');
      const inactive = new Set(members.filter(({ active }) => !active).map(({ userId }) => userId));
      const participantIds = [
        ...new Set(
          [
            order.reporterId,
            order.assigneeId,
            user.sub,
            ...admins.map(({ userId }) => userId),
          ].filter((userId): userId is string => userId !== null && !inactive.has(userId)),
        ),
      ];
      await transaction.insert(workOrderEvents).values({
        type: 'WorkOrderMessagePosted',
        occurredAt: message.createdAt,
        data: {
          workOrderId: order.id,
          clientId: order.clientId,
          nodeId: order.nodeId,
          authorId: message.authorId,
          messageId: message.id,
          participantIds,
        },
      });
      await queueAudit(
        transaction,
        [
          {
            actor: user.sub,
            clientId: order.clientId,
            action: 'work_order.post_message',
            target: { type: 'work_order_message', id: message.id },
            changedFields: ['text'],
          },
        ],
        message.createdAt,
      );
      return workOrderEntryRecord(message);
    });
  }
}
