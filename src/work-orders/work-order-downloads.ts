import { Injectable } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { queueAudit } from '../audit/audit-record';
import { Database } from '../database/database';
import { requireCurrentMembership } from '../projections/current-membership';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { requireWorkOrder } from './work-order-access';
import { readWorkOrderDetails } from './work-order-detail';
import type { ListWorkOrdersDto } from './work-order-dto';
import { csvHeader, csvOrder, ticketPdf, type ExportLanguage } from './work-order-export-format';
import { normalizeWorkOrderFilters, readWorkOrders, workOrderSort } from './work-order-filters';

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
const csvBatchSize = 100;

@Injectable()
export class WorkOrderDownloads {
  constructor(private readonly database: Database) {}

  async pdf(user: AuthenticatedUser, id: string, language: ExportLanguage) {
    const { order, details } = await this.database.client.transaction(async (transaction) => {
      const order = await requireWorkOrder(transaction, user, id, false, true);
      const details = (await readWorkOrderDetails(transaction, user, [order])).get(id);
      return { order, details };
    }, snapshot);
    const content = await ticketPdf(order, details, language);
    await requireCurrentMembership(this.database.client, user);
    await queueAudit(this.database.client, [
      {
        actor: user.sub,
        clientId: order.clientId,
        action: 'work_order.pdf_download',
        target: { type: 'work_order', id },
      },
    ]);
    return { content, number: order.number };
  }

  async csv(user: AuthenticatedUser, filters: ListWorkOrdersDto) {
    const { sortBy, sortOrder, ...requestFilters } = filters;
    const scoped = normalizeWorkOrderFilters(user, requestFilters);
    const clients = new Set<string | null>();
    const rows = [csvHeader];
    await this.database.client.transaction(async (transaction) => {
      await requireCurrentMembership(transaction, user);
      const filtered = readWorkOrders(transaction, user, scoped, new Date());
      for (let offset = 0; ; offset += csvBatchSize) {
        const orders = await transaction
          .with(filtered)
          .select()
          .from(filtered)
          .orderBy(...workOrderSort(filtered, sortBy, sortOrder))
          .limit(csvBatchSize)
          .offset(offset);
        const details = await readWorkOrderDetails(transaction, user, orders);
        for (const order of orders) {
          clients.add(order.clientId);
          rows.push(csvOrder(order, details.get(order.id)));
        }
        if (orders.length < csvBatchSize) break;
      }
    }, snapshot);

    if (!clients.size) clients.add(isUUID(user.orgId) ? (user.orgId as string) : null);
    const content = Buffer.from(rows.join(''));
    await requireCurrentMembership(this.database.client, user);
    const target = { type: 'work_order_export', id: randomUUID() };
    await queueAudit(
      this.database.client,
      [...clients].map((clientId) => ({
        actor: user.sub,
        clientId,
        action: 'work_order.csv_download',
        target,
      })),
    );
    return content;
  }
}
