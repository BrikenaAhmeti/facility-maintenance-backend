import type { Request } from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

export const correlationIdHeader = 'x-correlation-id';
export const correlationContext = new AsyncLocalStorage<string>();

export function requestCorrelationId(request: Request) {
  const value = request.get(correlationIdHeader)?.trim();
  return value && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value) ? value : randomUUID();
}
