import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database } from '../src/database/database';
import {
  clientModeProjections,
  itemProjections,
  technicianProjections,
} from '../src/database/maintenance-schema';
import { createApp } from '../src/main';
import { MaintenanceConsumer } from '../src/projections/maintenance-consumer';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import { eventExchange, InvalidEventError, type EventEnvelope } from '../src/shared/event';
import { RabbitMqClient } from '../src/shared/rabbitmq-client';
import { RedisClient } from '../src/shared/redis-client';

class TestMaintenanceConsumer extends MaintenanceConsumer {
  handle(event: EventEnvelope) {
    const subscription = this.subscriptions.find(
      ({ type, version }) => type === event.type && version === event.version,
    );
    assert.ok(subscription);
    return subscription.handle(event);
  }
}

function snapshot(producer: string, type: string, data: object, seconds: number): EventEnvelope {
  return {
    eventId: randomUUID(),
    producer,
    type,
    data,
    version: 1,
    occurredAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString(),
  };
}

async function waitFor(check: () => Promise<boolean>) {
  const deadline = Date.now() + 8_000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for RabbitMQ delivery');
    await delay(50);
  }
}

test(
  'projects Property and Identity events into PostgreSQL',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 25_000 },
  async (context) => {
    const useBroker = Boolean(process.env.RABBITMQ_URL && process.env.REDIS_URL);
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    process.env.RABBITMQ_URL ??= 'amqp://guest:guest@127.0.0.1:5672';
    process.env.REDIS_URL ??= 'redis://127.0.0.1:6379';

    const app = await createApp({ logger: false });
    const database = app.get(Database).client;
    const rabbitMq = app.get(RabbitMqClient);
    const redis = app.get(RedisClient);
    const consumer = new TestMaintenanceConsumer(
      rabbitMq,
      redis,
      'maintenance',
      app.get(MaintenanceProjections),
    );
    const orgId = randomUUID();
    const itemId = randomUUID();
    const userId = randomUUID();
    const dispatcherId = randomUUID();
    const cleanup: (() => Promise<unknown>)[] = [];
    context.after(async () => {
      try {
        for (const remove of cleanup) await remove();
      } finally {
        await app.close();
      }
    });
    await migrate(database, { migrationsFolder: 'migrations' });

    await context.test(
      'keeps newer placement, category and removal across redelivery',
      async () => {
        cleanup.push(async () =>
          database.delete(itemProjections).where(eq(itemProjections.itemId, itemId)),
        );
        const oldPath = [{ id: 'room', name: 'Workshop', type: 'room' }];
        const item = {
          itemId,
          clientId: orgId,
          nodeId: 'room',
          category: 'electrical',
          name: 'Socket 1',
          covered: false,
          unitId: null,
          locationPath: oldPath,
        };
        const newPath = [{ id: 'building', name: 'Building', type: 'building' }, ...oldPath];
        const moved = {
          clientId: orgId,
          nodeId: 'building',
          items: [
            {
              itemId,
              nodeId: 'room',
              effectiveCovered: true,
              unitId: 'building',
              path: newPath,
              archivedAt: null,
            },
          ],
        };
        const read = () =>
          database.select().from(itemProjections).where(eq(itemProjections.itemId, itemId));
        const create = snapshot('property', 'ItemCreated', item, 1);
        await consumer.handle(snapshot('property', 'NodeChanged', moved, 2));
        await consumer.handle(create);
        assert.partialDeepStrictEqual((await read())[0], {
          clientId: orgId,
          nodeId: 'room',
          category: 'electrical',
          covered: true,
          unitId: 'building',
          locationPath: newPath,
          archived: false,
        });

        const update = { ...item, covered: true, unitId: 'building', locationPath: newPath };
        await Promise.all([
          consumer.handle(snapshot('property', 'ItemUpdated', update, 4)),
          consumer.handle(
            snapshot('property', 'ItemUpdated', { ...item, category: 'plumbing' }, 3),
          ),
        ]);
        assert.partialDeepStrictEqual((await read())[0], {
          category: 'electrical',
          covered: true,
          locationPath: newPath,
        });

        await consumer.handle(snapshot('property', 'ItemRemoved', update, 6));
        await consumer.handle(snapshot('property', 'NodeChanged', moved, 5));
        await consumer.handle(create);
        assert.partialDeepStrictEqual((await read())[0], { archived: true, locationPath: newPath });

        const archived = {
          ...moved,
          items: [
            {
              ...moved.items[0],
              effectiveCovered: false,
              archivedAt: '2026-01-01T00:00:07.000Z',
            },
          ],
        };
        await consumer.handle(snapshot('property', 'NodeChanged', archived, 7));
        assert.partialDeepStrictEqual((await read())[0], { archived: true, covered: false });
      },
    );

    await context.test('stores technician roles, skills and deactivation', async () => {
      cleanup.push(async () =>
        database.delete(technicianProjections).where(eq(technicianProjections.userId, userId)),
      );
      const user = {
        userId,
        orgId,
        role: 'client_technician',
        skills: ['electrical'],
        active: true,
        email: 'technician@example.test',
        fullName: 'Technician',
        phone: null,
        unitIds: [],
        language: 'sq',
      };
      const read = (id: string) =>
        database.select().from(technicianProjections).where(eq(technicianProjections.userId, id));
      await consumer.handle(snapshot('identity', 'UserActivated', user, 1));
      assert.partialDeepStrictEqual((await read(userId))[0], {
        orgId,
        role: 'client_technician',
        active: true,
      });
      const updated = { ...user, skills: ['electrical', 'plumbing'] };
      await consumer.handle(snapshot('identity', 'UserUpdated', updated, 3));
      await consumer.handle(
        snapshot('identity', 'UserDeactivated', { ...updated, active: false }, 5),
      );
      await consumer.handle(snapshot('identity', 'UserUpdated', user, 4));
      assert.partialDeepStrictEqual((await read(userId))[0], {
        active: false,
        skills: ['electrical', 'plumbing'],
      });

      const dispatcher = { ...user, userId: dispatcherId, orgId: null, role: 'dispatcher' };
      await consumer.handle(snapshot('identity', 'UserUpdated', dispatcher, 5));
      assert.deepEqual(await read(dispatcherId), []);
    });

    await context.test('hydrates client modes and ignores older state', async () => {
      cleanup.push(async () =>
        database.delete(clientModeProjections).where(eq(clientModeProjections.orgId, orgId)),
      );
      const client = {
        orgId,
        maintenanceMode: 'managed',
        name: 'Building',
        type: 'building',
        status: 'active',
        businessNumber: null,
        buildingName: 'Building',
        unitCount: 12,
        createdAt: '2026-01-01T00:00:00.000Z',
      };
      const read = () =>
        database.select().from(clientModeProjections).where(eq(clientModeProjections.orgId, orgId));
      await consumer.handle(snapshot('identity', 'ClientUpdated', client, 1));
      assert.equal((await read())[0].maintenanceMode, 'managed');
      const changed = snapshot(
        'identity',
        'ClientModeChanged',
        { ...client, maintenanceMode: 'self' },
        3,
      );
      await assert.rejects(
        consumer.handle({ ...changed, producer: 'property' }),
        InvalidEventError,
      );
      await assert.rejects(
        consumer.handle(
          snapshot('identity', 'ClientModeChanged', { ...client, maintenanceMode: 'invalid' }, 4),
        ),
        InvalidEventError,
      );
      await consumer.handle(changed);
      await consumer.handle(snapshot('identity', 'ClientUpdated', client, 2));
      assert.equal((await read())[0].maintenanceMode, 'self');
    });

    await context.test(
      'binds and consumes events through RabbitMQ',
      { skip: !useBroker },
      async () => {
        const event = snapshot(
          'identity',
          'ClientModeChanged',
          { orgId, maintenanceMode: 'managed' },
          6,
        );
        const redisKey = `${eventExchange}:maintenance:${event.eventId}`;
        cleanup.push(() => redis.del(redisKey));
        await app.init();
        await waitFor(async () => {
          const channel = await rabbitMq.createConfirmChannel();
          try {
            return (await channel.checkQueue('events.maintenance')).consumerCount > 0;
          } catch {
            return false;
          } finally {
            await channel.close().catch(() => undefined);
          }
        });
        const channel = await rabbitMq.createConfirmChannel();
        try {
          channel.publish(eventExchange, event.type, Buffer.from(JSON.stringify(event)));
          await channel.waitForConfirms();
          await waitFor(async () => (await redis.get(redisKey)) === 'processed');
          const [client] = await database
            .select()
            .from(clientModeProjections)
            .where(eq(clientModeProjections.orgId, orgId));
          assert.equal(client.maintenanceMode, 'managed');
        } finally {
          await channel.close();
        }
      },
    );
  },
);
