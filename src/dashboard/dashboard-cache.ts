import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import { RedisClient } from '../shared/redis-client';
import type { WorkOrderFilters } from '../work-orders/work-order-filters';

const revisionKey = (clientId?: string) => `maintenance:dashboard:revision:${clientId ?? 'all'}`;
const cacheSeconds = 30;

@Injectable()
export class DashboardCache implements OnModuleDestroy {
  private readonly logger = new Logger(DashboardCache.name);
  private readonly redis;

  constructor(redis: RedisClient) {
    this.redis = redis.duplicate({ commandTimeout: 1_000, maxRetriesPerRequest: 1 });
    this.redis.on('error', () => undefined);
  }

  onModuleDestroy() {
    this.redis.disconnect();
  }

  async invalidate(clientId: string) {
    await this.redis
      .multi()
      .incr(revisionKey())
      .incr(revisionKey(clientId))
      .exec()
      .catch(() => this.logger.warn('Could not invalidate dashboard metrics'));
  }

  async read<T>(
    section: 'summary' | 'technicians',
    user: AuthenticatedUser,
    filters: WorkOrderFilters,
    load: () => Promise<T>,
  ) {
    const clientId = user.roles.includes('platform_admin')
      ? filters.clientId
      : typeof user.orgId === 'string'
        ? user.orgId
        : undefined;
    const revision = await this.redis.get(revisionKey(clientId)).catch(() => undefined);
    if (revision === undefined) return load();
    const scope = [
      user.sub,
      user.orgId ?? null,
      [...user.roles].sort(),
      Object.entries(filters).sort(([left], [right]) => left.localeCompare(right)),
    ];
    const digest = createHash('sha256').update(JSON.stringify(scope)).digest('hex');
    const key = `maintenance:dashboard:${section}:${revision ?? '0'}:${digest}`;
    const cached = await this.redis.get(key).catch(() => null);
    if (cached !== null) {
      try {
        return JSON.parse(cached) as T;
      } catch {
        this.logger.warn('Could not read cached dashboard metrics');
      }
    }
    const data = await load();
    await this.redis.set(key, JSON.stringify(data), 'EX', cacheSeconds).catch(() => undefined);
    return data;
  }
}
