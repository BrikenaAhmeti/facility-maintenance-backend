import { getTableColumns, inArray } from 'drizzle-orm';
import type { DatabaseTransaction } from '../database/database';
import {
  workOrderPartRecord,
  workOrderParts,
  workOrderStatusHistory,
  type WorkOrder,
} from '../database/work-order-schema';
import type { AuthenticatedUser } from '../shared/auth-decorators';

export type WorkOrderHistoryEntry = Omit<
  typeof workOrderStatusHistory.$inferSelect,
  'sequence' | 'occurredAt'
> & {
  occurredAt: string;
};

export type WorkOrderDetails = {
  history: WorkOrderHistoryEntry[];
  parts: ReturnType<typeof workOrderPartRecord>[];
};

export async function readWorkOrderDetails(
  transaction: DatabaseTransaction,
  user: AuthenticatedUser,
  orders: WorkOrder[],
) {
  const ids = orders
    .filter(
      (order) =>
        !user.roles.includes('client_technician') ||
        order.assigneeId === user.sub ||
        order.reporterId === user.sub,
    )
    .map(({ id }) => id);
  const details = new Map(
    ids.map((id): [string, WorkOrderDetails] => [id, { history: [], parts: [] }]),
  );
  if (!ids.length) return details;

  const { sequence, ...historyColumns } = getTableColumns(workOrderStatusHistory);
  const [history, parts] = await Promise.all([
    transaction
      .select(historyColumns)
      .from(workOrderStatusHistory)
      .where(inArray(workOrderStatusHistory.workOrderId, ids))
      .orderBy(sequence),
    transaction
      .select()
      .from(workOrderParts)
      .where(inArray(workOrderParts.workOrderId, ids))
      .orderBy(workOrderParts.createdAt, workOrderParts.id),
  ]);
  for (const { occurredAt, ...entry } of history) {
    details
      .get(entry.workOrderId)
      ?.history.push({ ...entry, occurredAt: occurredAt.toISOString() });
  }
  for (const part of parts) details.get(part.workOrderId)?.parts.push(workOrderPartRecord(part));
  return details;
}
