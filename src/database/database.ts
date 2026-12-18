import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { readDatabaseUrl } from './database-url';

@Injectable()
export class Database implements OnModuleDestroy {
  private readonly logger = new Logger(Database.name);
  private readonly pool = new Pool({
    connectionString: readDatabaseUrl(),
    connectionTimeoutMillis: 2_000,
  });
  readonly client = drizzle(this.pool);

  constructor() {
    this.pool.on('error', (error: Error) => this.logger.error(error));
  }

  async ping() {
    const query = { text: 'select 1', query_timeout: 2_000 };
    await this.pool.query(query);
  }

  async onModuleDestroy() {
    await this.pool.end();
  }
}

export type DatabaseTransaction = Parameters<Parameters<Database['client']['transaction']>[0]>[0];
