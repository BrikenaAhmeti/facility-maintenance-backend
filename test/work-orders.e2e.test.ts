import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database } from '../src/database/database';
import { clientModeProjections, itemProjections } from '../src/database/maintenance-schema';
import {
  slaRules,
  workOrderEvents,
  workOrderReceipts,
  workOrders,
  workOrderStatusHistory,
  type WorkOrderRecord,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import { decodeEvent, eventExchange, isRecord, type EventEnvelope } from '../src/shared/event';
import { RabbitMqClient } from '../src/shared/rabbitmq-client';
import { RedisClient } from '../src/shared/redis-client';
import { migrateTestDatabase } from './database-migrations';
import {
  clearReportingClients,
  reportingClient,
  reportingMember,
  reportingNode,
  seedReportingClient,
} from './reporting-projections';

const hourMs = 60 * 60_000;

test(
  'reports covered items once across replicas and publishes a redacted v1 audit event',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const app = await createApp({ logger: false });
    const database = app.get(Database).client;
    const redis = app.get(RedisClient);
    const reporterId = randomUUID();
    const managedClientId = randomUUID();
    const selfClientId = randomUUID();
    const ownUnitId = randomUUID();
    const restrictedUnitId = randomUUID();
    const nodeId = randomUUID();
    const managedSite = randomUUID();
    const selfSite = randomUUID();
    const root = { id: randomUUID(), name: 'Main building', type: 'building' as const };
    const unit = { id: ownUnitId, name: 'Unit 1', type: 'unit' as const };
    const restrictedUnit = { id: restrictedUnitId, name: 'Unit 2', type: 'unit' as const };
    const locationPath = [root, unit, { id: nodeId, name: 'Workshop', type: 'room' as const }];
    const restrictedPath = [root, restrictedUnit];
    const selfPath = [{ id: randomUUID(), name: 'Common area', type: 'location' as const }];
    const itemIds = {
      own: randomUUID(),
      restricted: randomUUID(),
      common: randomUUID(),
      uncovered: randomUUID(),
      archived: randomUUID(),
    };
    const keys = new Set<string>();
    let migrated = false;
    context.after(async () => {
      try {
        if (!migrated) return;
        const orders = await database
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(eq(workOrders.reporterId, reporterId));
        const orderIds = orders.map(({ id }) => id);
        await database
          .delete(workOrderEvents)
          .where(
            or(
              inArray(sql<string>`${workOrderEvents.data}->>'workOrderId'`, orderIds),
              and(
                eq(workOrderEvents.type, 'AuditRecorded'),
                eq(sql<string>`${workOrderEvents.data}->>'actor'`, reporterId),
              ),
            ),
          );
        await database
          .delete(workOrderStatusHistory)
          .where(inArray(workOrderStatusHistory.workOrderId, orderIds));
        await database.delete(workOrders).where(eq(workOrders.reporterId, reporterId));
        await database
          .delete(itemProjections)
          .where(inArray(itemProjections.itemId, Object.values(itemIds)));
        await database
          .delete(clientModeProjections)
          .where(inArray(clientModeProjections.orgId, [managedClientId, selfClientId]));
        await clearReportingClients(database, [managedClientId, selfClientId]);
        if (keys.size) {
          await database.delete(workOrderReceipts).where(inArray(workOrderReceipts.key, [...keys]));
          await redis.del(...keys);
        }
      } finally {
        await app.close();
      }
    });

    await migrateTestDatabase(database);
    migrated = true;
    await database.execute(sql.raw(await readFile('seeds/work-order-sla.sql', 'utf8')));
    const rules = await database.select().from(slaRules).orderBy(slaRules.hours);
    assert.deepEqual(rules, [
      { priority: 'urgent', hours: 2 },
      { priority: 'high', hours: 8 },
      { priority: 'normal', hours: 48 },
      { priority: 'low', hours: 168 },
    ]);
    const event = { occurredAt: new Date(), eventId: randomUUID() };
    await database.insert(clientModeProjections).values([
      { orgId: managedClientId, maintenanceMode: 'managed', ...event },
      { orgId: selfClientId, maintenanceMode: 'self', ...event },
    ]);
    const projections = app.get(MaintenanceProjections);
    const profile = reportingClient(
      managedClientId,
      'managed',
      [reportingMember(reporterId, 'client_user', [ownUnitId])],
      managedSite,
    );
    await seedReportingClient(projections, profile, [
      reportingNode(managedClientId, managedSite, [root]),
      reportingNode(managedClientId, managedSite, [root, unit], ownUnitId),
      reportingNode(managedClientId, managedSite, locationPath, ownUnitId),
      reportingNode(managedClientId, managedSite, restrictedPath, restrictedUnitId),
    ]);
    await seedReportingClient(
      projections,
      reportingClient(selfClientId, 'self', [reportingMember(reporterId, 'client_user')], selfSite),
      [reportingNode(selfClientId, selfSite, selfPath)],
    );
    const item = {
      ...event,
      nodeId,
      itemTypeId: randomUUID(),
      siteRef: managedSite,
      category: 'electrical',
      covered: true,
      archived: false,
      locationPath,
      clientId: managedClientId,
    };
    await database.insert(itemProjections).values([
      { ...item, itemId: itemIds.own, unitId: ownUnitId },
      {
        ...item,
        itemId: itemIds.restricted,
        unitId: restrictedUnitId,
        nodeId: restrictedUnitId,
        locationPath: restrictedPath,
      },
      {
        ...item,
        itemId: itemIds.common,
        unitId: null,
        clientId: selfClientId,
        nodeId: selfPath[0].id,
        locationPath: selfPath,
        siteRef: selfSite,
      },
      { ...item, itemId: itemIds.uncovered, unitId: ownUnitId, covered: false },
      { ...item, itemId: itemIds.archived, unitId: ownUnitId, archived: true },
    ]);

    const replica = await createApp({ logger: false });
    context.after(() => replica.close());
    const channel = await app.get(RabbitMqClient).createConfirmChannel();
    const { queue } = await channel.assertQueue('', { exclusive: true });
    await channel.assertExchange(eventExchange, 'topic', { durable: true });
    await channel.bindQueue(queue, eventExchange, 'WorkOrderCreated');
    await channel.bindQueue(queue, eventExchange, 'AuditRecorded');
    await Promise.all([app.listen(0, '127.0.0.1'), replica.listen(0, '127.0.0.1')]);
    const url = await app.getUrl();
    const replicaUrl = await replica.getUrl();

    const sign = (orgId: string, unitIds: string[]) =>
      new SignJWT({
        orgId,
        unitIds,
        roles: ['client_user'],
        mode: orgId === managedClientId ? 'managed' : 'self',
      })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(reporterId)
        .setExpirationTime('5m')
        .sign(privateKey);
    const managed = await sign(managedClientId, [ownUnitId.toUpperCase()]);
    const self = await sign(selfClientId, []);
    const input = {
      itemId: itemIds.own,
      title: 'Outlet keeps tripping',
      description: 'Trips after use',
      priority: 'urgent',
    };
    const correlationId = randomUUID();
    const post = (target: string, token: string, body: object, key?: string) =>
      fetch(`${target}/api/v1/work-orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Correlation-Id': correlationId,
          ...(key && { 'Idempotency-Key': key }),
        },
        body: JSON.stringify(body),
      });
    const cacheKey = (orgId: string, key: string) => {
      const digest = createHash('sha256')
        .update(JSON.stringify([reporterId, orgId, key]))
        .digest('hex');
      const name = `work-orders:report:${digest}`;
      keys.add(name);
      return name;
    };

    const missingKey = await post(url, managed, input);
    assert.equal(missingKey.status, 400);
    assert.partialDeepStrictEqual(await missingKey.json(), { code: 'IDEMPOTENCY_KEY_REQUIRED' });

    const key = randomUUID();
    const redisKey = cacheKey(managedClientId, key);
    const [first, second] = await Promise.all([
      post(url, managed, input, key),
      post(replicaUrl, managed, input, key),
    ]);
    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    const order = (await first.json()) as WorkOrderRecord;
    assert.deepEqual(await second.json(), order);
    assert.match(
      order.number,
      new RegExp(`^WO-${new Date(order.createdAt).getUTCFullYear()}-\\d{5,}$`),
    );
    assert.partialDeepStrictEqual(order, {
      nodeId,
      locationPath,
      itemId: itemIds.own,
      clientId: managedClientId,
      category: 'electrical',
      reporterId,
      status: 'reported',
      team: 'platform',
      acknowledgedAt: null,
      assigneeId: null,
      source: 'manual',
    });
    assert.equal(Date.parse(order.dueAt) - Date.parse(order.createdAt), 2 * hourMs);
    const ttl = await redis.pttl(redisKey);
    assert.ok(ttl > 24 * hourMs - 5_000 && ttl <= 24 * hourMs);

    await redis.del(redisKey);
    const retry = await post(replicaUrl, managed, { ...input, title: 'Changed title' }, key);
    assert.equal(retry.status, 201);
    assert.deepEqual(await retry.json(), order);
    const orders = await database
      .select()
      .from(workOrders)
      .where(eq(workOrders.reporterId, reporterId));
    assert.equal(orders.length, 1);
    const history = await database
      .select()
      .from(workOrderStatusHistory)
      .where(eq(workOrderStatusHistory.workOrderId, order.id));
    assert.equal(history.length, 1);
    assert.partialDeepStrictEqual(history[0], {
      fromStatus: null,
      toStatus: 'reported',
      actorId: reporterId,
    });

    const deadline = Date.now() + 8_000;
    const published: EventEnvelope[] = [];
    const audits: EventEnvelope[] = [];
    while (true) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for work-order events');
      const delivery = await channel.get(queue, { noAck: true });
      if (delivery) {
        const event = decodeEvent(delivery.content);
        if (isRecord(event.data) && event.data.workOrderId === order.id) published.push(event);
        if (
          event.type === 'AuditRecorded' &&
          isRecord(event.data) &&
          event.data.actor === reporterId &&
          event.data.outcome === 'succeeded'
        )
          audits.push(event);
      } else {
        if (published.length && audits.length) break;
        await delay(50);
      }
    }
    assert.equal(published.length, 1);
    assert.partialDeepStrictEqual(published[0], {
      type: 'WorkOrderCreated',
      version: 1,
      producer: 'maintenance',
      data: { workOrderId: order.id, number: order.number },
    });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].version, 1);
    assert.equal(audits[0].producer, 'maintenance');
    assert.deepEqual(audits[0].data, {
      actor: reporterId,
      clientId: managedClientId,
      action: 'work_order.report',
      target: { type: 'work_order', id: order.id },
      outcome: 'succeeded',
      correlationId,
      changedFields: ['status', 'priority', 'team', 'dueAt'],
    });
    for (const [itemId, status, code] of [
      [itemIds.restricted, 404, 'ITEM_NOT_FOUND'],
      [itemIds.common, 404, 'ITEM_NOT_FOUND'],
      [itemIds.archived, 404, 'ITEM_NOT_FOUND'],
      [itemIds.uncovered, 422, 'ITEM_NOT_COVERED'],
    ] as const) {
      const key = randomUUID();
      cacheKey(managedClientId, key);
      const rejected = await post(url, managed, { ...input, itemId }, key);
      assert.equal(rejected.status, status);
      assert.partialDeepStrictEqual(await rejected.json(), { code });
      if (status === 422) {
        await database
          .update(itemProjections)
          .set({ covered: true })
          .where(eq(itemProjections.itemId, itemId));
        const retry = await post(replicaUrl, managed, { ...input, itemId }, key);
        assert.equal(retry.status, 422);
        assert.partialDeepStrictEqual(await retry.json(), { code });
      }
    }

    const selfKey = randomUUID();
    cacheKey(selfClientId, selfKey);
    const common = await post(
      url,
      self,
      { itemId: itemIds.common, title: input.title, description: input.description },
      selfKey,
    );
    assert.equal(common.status, 201);
    const selfOrder = (await common.json()) as WorkOrderRecord;
    assert.notEqual(selfOrder.number, order.number);
    assert.partialDeepStrictEqual(selfOrder, {
      team: 'client',
      priority: 'normal',
      clientId: selfClientId,
    });
    assert.equal(Date.parse(selfOrder.dueAt) - Date.parse(selfOrder.createdAt), 48 * hourMs);
    await projections.saveClientAccess({
      ...profile.access,
      membershipRevision: 2,
      members: [reportingMember(reporterId, 'client_user')],
    });
    assert.ok((await redis.pttl(redisKey)) > 0);
    const stale = await post(replicaUrl, managed, input, key);
    assert.equal(stale.status, 401);
    assert.partialDeepStrictEqual(await stale.json(), { code: 'MEMBERSHIP_STALE' });
    await channel.close();
  },
);
