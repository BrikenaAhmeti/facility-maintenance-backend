import { Injectable } from '@nestjs/common';
import { gt } from 'drizzle-orm';
import { Database } from '../database/database';
import {
  workOrders,
  type WorkOrder,
  type WorkOrderProtection,
} from '../database/work-order-schema';
import { EventReplay } from '../shared/event-replay';

type ProtectionSource = Pick<
  WorkOrder,
  'id' | 'clientId' | 'nodeId' | 'status' | 'protectionRevision'
>;

export function workOrderProtectionEvent({
  id: workOrderId,
  clientId,
  nodeId,
  status,
  protectionRevision: revision,
}: ProtectionSource) {
  const data: WorkOrderProtection = {
    workOrderId,
    clientId,
    nodeId,
    revision,
    protected: status !== 'confirmed' && status !== 'cancelled',
  };
  return { type: 'WorkOrderProtectionChanged', version: 1, data } as const;
}

@Injectable()
export class WorkOrderProtectionReplay extends EventReplay {
  constructor(private readonly database: Database) {
    super();
  }

  async *events() {
    const batchSize = 500;
    let after: string | undefined;
    while (true) {
      const orders = await this.database.client
        .select({
          id: workOrders.id,
          clientId: workOrders.clientId,
          nodeId: workOrders.nodeId,
          status: workOrders.status,
          protectionRevision: workOrders.protectionRevision,
        })
        .from(workOrders)
        .where(after ? gt(workOrders.id, after) : undefined)
        .orderBy(workOrders.id)
        .limit(batchSize);
      for (const order of orders) yield workOrderProtectionEvent(order);
      if (orders.length < batchSize) return;
      after = orders[orders.length - 1].id;
    }
  }
}
