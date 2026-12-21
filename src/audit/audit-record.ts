import { isUUID } from 'class-validator';
import { randomUUID } from 'node:crypto';
import type { DatabaseTransaction } from '../database/database';
import { workOrderEvents } from '../database/work-order-schema';
import { correlationContext } from '../shared/request-context';

export type AuditRecorded = {
  actor: string;
  clientId: string | null;
  action: string;
  target: { type: string; id: string };
  outcome: 'succeeded' | 'failed' | 'denied' | 'requested';
  correlationId: string;
  changedFields: string[];
};

type AuditEntry = {
  actor?: string;
  clientId?: string | null;
  action: string;
  target: { type: string; id?: string };
  outcome?: AuditRecorded['outcome'];
  changedFields?: readonly string[];
};

const identifier = /^(?:[a-f0-9]{24}|[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

export function queueAudit(
  writer: Pick<DatabaseTransaction, 'insert'>,
  entries: AuditEntry[],
  occurredAt = new Date(),
) {
  const trace = correlationContext.getStore();
  const correlationId = trace && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(trace) ? trace : randomUUID();
  return writer.insert(workOrderEvents).values(
    entries.map((entry): typeof workOrderEvents.$inferInsert => {
      const data: AuditRecorded = {
        actor: entry.actor && isUUID(entry.actor) ? entry.actor.toLowerCase() : 'system',
        clientId: entry.clientId && isUUID(entry.clientId) ? entry.clientId.toLowerCase() : null,
        action: entry.action,
        target: {
          type: entry.target.type,
          id:
            entry.target.id && identifier.test(entry.target.id)
              ? entry.target.id.toLowerCase()
              : randomUUID(),
        },
        outcome: entry.outcome ?? 'succeeded',
        correlationId,
        changedFields: [...new Set(entry.changedFields)],
      };
      return { type: 'AuditRecorded', occurredAt, data };
    }),
  );
}
