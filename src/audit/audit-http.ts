import {
  Catch,
  Injectable,
  Logger,
  SetMetadata,
  type ArgumentsHost,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { mergeMap } from 'rxjs';
import { Database } from '../database/database';
import { requireCurrentMembership } from '../projections/current-membership';
import type { AuthenticatedRequest } from '../shared/auth-decorators';
import { isRecord } from '../shared/event';
import { getStatusCode, HttpExceptionFilter } from '../shared/http-exception-filter';
import { queueAudit } from './audit-record';

const auditKey = Symbol('audit-route');
const attemptKey = Symbol('audit-attempt');

type AuditRoute = { action: string; target: string; read: boolean };
type Attempt = AuditRoute & { actor?: string; clientId?: string };
type AuditRequest = AuthenticatedRequest & { [attemptKey]?: Attempt };

export const Audited = (action: string, target: string, read = false) =>
  SetMetadata(auditKey, { action, target, read } satisfies AuditRoute);

@Injectable()
export class AuditAttemptGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const route = this.reflector.get<AuditRoute>(auditKey, context.getHandler());
    if (route) context.switchToHttp().getRequest<AuditRequest>()[attemptKey] = { ...route };
    return true;
  }
}

@Injectable()
export class MaintenanceMembershipGuard implements CanActivate {
  constructor(private readonly database: Database) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuditRequest>();
    if (!request.user) return true;
    const attempt = request[attemptKey];
    if (attempt) {
      attempt.actor = request.user.sub;
      if (typeof request.user.orgId === 'string') attempt.clientId = request.user.orgId;
    }
    request.user = await requireCurrentMembership(this.database.client, request.user);
    return true;
  }
}

@Injectable()
export class MaintenanceReads implements NestInterceptor {
  constructor(private readonly database: Database) {}

  intercept(context: ExecutionContext, next: CallHandler<unknown>) {
    const request = context.switchToHttp().getRequest<AuditRequest>();
    if (request.method !== 'GET' || !request.user) return next.handle();
    const user = request.user;
    return next.handle().pipe(
      mergeMap(async (value) => {
        await requireCurrentMembership(this.database.client, user);
        const attempt = request[attemptKey];
        if (attempt?.read) {
          const record = isRecord(value) ? value : {};
          const owner = record.clientId ?? record.orgId;
          const id = record.id ?? request.params.id;
          await queueAudit(this.database.client, [
            {
              actor: user.sub,
              clientId: typeof owner === 'string' ? owner : attempt.clientId,
              action: attempt.action,
              target: { type: attempt.target, id: typeof id === 'string' ? id : undefined },
            },
          ]);
        }
        return value;
      }),
    );
  }
}

@Catch()
export class AuditExceptionFilter extends HttpExceptionFilter {
  private readonly auditLogger = new Logger(AuditExceptionFilter.name);

  constructor(private readonly database: Database) {
    super();
  }

  async catch(exception: unknown, host: ArgumentsHost) {
    const request = host.switchToHttp().getRequest<AuditRequest>();
    const route = request[attemptKey];
    if (route) {
      const status = getStatusCode(exception);
      const denied = [401, 403, 404].includes(status);
      const id = request.params.id;
      try {
        await queueAudit(this.database.client, [
          {
            actor: route.actor,
            clientId: route.clientId,
            action: route.action,
            target: { type: route.target, id: !denied && typeof id === 'string' ? id : undefined },
            outcome: denied ? 'denied' : 'failed',
          },
        ]);
      } catch {
        this.auditLogger.error('Could not record the maintenance audit outcome');
      }
    }
    super.catch(exception, host);
  }
}
