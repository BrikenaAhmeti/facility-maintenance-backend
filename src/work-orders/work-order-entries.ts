import {
  BadRequestException,
  FileTypeValidator,
  ForbiddenException,
  Logger,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { Command, CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { queueAudit } from '../audit/audit-record';
import { Database, type DatabaseTransaction } from '../database/database';
import {
  maxWorkOrderImageBytes,
  workOrderAttachmentRecord,
  workOrderAttachments,
  workOrderLogRecord,
  workOrderLogs,
  workOrderPartRecord,
  workOrderParts,
} from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import {
  canReviewWorkOrder,
  requireAssignedTechnician,
  requireWorkOrder,
} from './work-order-access';
import { acceptManagedVisit, authorizeManagedWork } from './work-order-billing';
import type {
  AddWorkOrderAttachmentDto,
  AddWorkOrderLogDto,
  AddWorkOrderPartDto,
} from './work-order-dto';
import { WorkOrderStorage } from './work-order-storage';

export type WorkOrderLogRecord = ReturnType<typeof workOrderLogRecord>;
export type WorkOrderPartRecord = ReturnType<typeof workOrderPartRecord>;
export type WorkOrderAttachmentRecord = ReturnType<typeof workOrderAttachmentRecord>;
export type WorkOrderImage = { mimetype: string; size: number; buffer?: Buffer };

const imageType = new FileTypeValidator({
  fileType: /^image\/(?:jpeg|png|gif|webp|avif|heic|heif)$/,
  overrideMimeType: true,
});

export class AddWorkOrderLogCommand extends Command<WorkOrderLogRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly input: AddWorkOrderLogDto,
  ) {
    super();
  }
}

@CommandHandler(AddWorkOrderLogCommand)
export class AddWorkOrderLogHandler implements ICommandHandler<AddWorkOrderLogCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, id, input: { minutes, note } }: AddWorkOrderLogCommand) {
    return this.database.client.transaction(async (transaction) => {
      const order = await requireWorkOrder(transaction, user, id, true);
      requireAssignedTechnician(user, order);
      const visit = await acceptManagedVisit(transaction, order, user.sub, new Date());
      if (visit) await authorizeManagedWork(transaction, visit, { minutes });
      const [log] = await transaction
        .insert(workOrderLogs)
        .values({
          workOrderId: id,
          authorId: user.sub,
          minutes,
          note,
          managedCharge: Boolean(visit),
        })
        .returning();
      await queueAudit(
        transaction,
        [
          {
            actor: user.sub,
            clientId: order.clientId,
            action: 'work_order.add_log',
            target: { type: 'work_order_log', id: log.id },
            changedFields: ['minutes', 'note'],
          },
        ],
        log.createdAt,
      );
      return workOrderLogRecord(log);
    });
  }
}

export class AddWorkOrderPartCommand extends Command<WorkOrderPartRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly input: AddWorkOrderPartDto,
  ) {
    super();
  }
}

@CommandHandler(AddWorkOrderPartCommand)
export class AddWorkOrderPartHandler implements ICommandHandler<AddWorkOrderPartCommand> {
  constructor(private readonly database: Database) {}

  execute({ user, id, input: { name, quantity, unitPrice } }: AddWorkOrderPartCommand) {
    return this.database.client.transaction(async (transaction) => {
      const order = await requireWorkOrder(transaction, user, id, true);
      requireAssignedTechnician(user, order);
      const visit = await acceptManagedVisit(transaction, order, user.sub, new Date());
      if (visit) {
        const part = { name, quantity, unitPriceCents: Math.round(unitPrice * 100) };
        await authorizeManagedWork(transaction, visit, { part });
      }
      const [part] = await transaction
        .insert(workOrderParts)
        .values({
          workOrderId: id,
          authorId: user.sub,
          name,
          quantity,
          unitPrice,
          managedCharge: Boolean(visit),
        })
        .returning();
      await queueAudit(
        transaction,
        [
          {
            actor: user.sub,
            clientId: order.clientId,
            action: 'work_order.add_part',
            target: { type: 'work_order_part', id: part.id },
            changedFields: ['name', 'quantity', 'unitPrice'],
          },
        ],
        part.createdAt,
      );
      return workOrderPartRecord(part);
    });
  }
}

type AttachmentKind = AddWorkOrderAttachmentDto['kind'];

async function requireAttachmentAccess(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  id: string,
  kind: AttachmentKind,
  lock = false,
) {
  const order = await requireWorkOrder(transaction, user, id, lock);
  if (kind === 'report') {
    if (!canReviewWorkOrder(user, order)) {
      throw new ForbiddenException('Only the reporter or client admin can add a report image');
    }
    return order;
  }
  requireAssignedTechnician(user, order);
  return order;
}

export class AddWorkOrderAttachmentCommand extends Command<WorkOrderAttachmentRecord> {
  constructor(
    readonly user: AuthenticatedUser,
    readonly id: string,
    readonly kind: AttachmentKind,
    readonly file: WorkOrderImage | undefined,
  ) {
    super();
  }
}

@CommandHandler(AddWorkOrderAttachmentCommand)
export class AddWorkOrderAttachmentHandler implements ICommandHandler<AddWorkOrderAttachmentCommand> {
  private readonly logger = new Logger(AddWorkOrderAttachmentHandler.name);

  constructor(
    private readonly database: Database,
    private readonly storage: WorkOrderStorage,
  ) {}

  async execute({ user, id, kind, file }: AddWorkOrderAttachmentCommand) {
    await this.database.client.transaction((transaction) =>
      requireAttachmentAccess(transaction, user, id, kind),
    );
    if (!file?.buffer?.length) throw new BadRequestException('An image file is required');
    const body = file.buffer;
    if (body.length > maxWorkOrderImageBytes)
      throw new PayloadTooLargeException('Images must be at most 5 MB');
    if (!(await imageType.isValid(file)))
      throw new UnsupportedMediaTypeException('Unsupported image type');

    const attachmentId = randomUUID();
    const contentType = file.mimetype;
    const objectKey = `work-orders/${id}/${attachmentId}.${contentType.slice('image/'.length)}`;
    const downloadUrl = await this.storage.downloadUrl(objectKey);

    try {
      await this.storage.upload(objectKey, body, contentType);
      const attachment = await this.database.client.transaction(async (transaction) => {
        const order = await requireAttachmentAccess(transaction, user, id, kind, true);
        const [saved] = await transaction
          .insert(workOrderAttachments)
          .values({
            id: attachmentId,
            workOrderId: id,
            authorId: user.sub,
            kind,
            objectKey,
            contentType,
            size: body.length,
          })
          .returning();
        await queueAudit(
          transaction,
          [
            {
              actor: user.sub,
              clientId: order.clientId,
              action: 'work_order.add_attachment',
              target: { type: 'work_order_attachment', id: saved.id },
              changedFields: ['kind', 'contentType', 'size'],
            },
          ],
          saved.createdAt,
        );
        return saved;
      });
      return workOrderAttachmentRecord(attachment, downloadUrl);
    } catch (error) {
      await this.removeUnusedImage(attachmentId, objectKey);
      throw error;
    }
  }

  private async removeUnusedImage(id: string, objectKey: string) {
    try {
      const [attachment] = await this.database.client
        .select({ id: workOrderAttachments.id })
        .from(workOrderAttachments)
        .where(eq(workOrderAttachments.id, id));
      if (!attachment) await this.storage.remove(objectKey);
    } catch {
      this.logger.warn(`Could not clean up work order attachment ${id}`);
    }
  }
}
