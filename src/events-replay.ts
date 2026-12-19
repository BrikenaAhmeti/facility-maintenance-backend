import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { Database } from './database/database';
import { EventReplay, replayEvents } from './shared/event-replay';
import { SharedModule } from './shared/shared-module';
import { WorkOrderProtectionReplay } from './work-orders/work-order-protection';

@Module({
  imports: [SharedModule.forService('maintenance')],
  providers: [Database, { provide: EventReplay, useClass: WorkOrderProtectionReplay }],
})
class EventsReplayModule {}

async function run() {
  if (existsSync('.env')) loadEnvFile();
  const app = await NestFactory.createApplicationContext(EventsReplayModule, {
    abortOnError: false,
    logger: false,
  });
  try {
    console.log(`Published ${await replayEvents(app)} events`);
  } finally {
    await app.close();
  }
}

if (require.main === module) {
  void run().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
