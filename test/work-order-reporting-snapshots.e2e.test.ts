import { and, eq, inArray, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Database } from '../src/database/database';
import { itemProjections } from '../src/database/maintenance-schema';
import {
  workOrderAttachments,
  workOrderEvents,
  workOrderLogs,
  workOrderReceipts,
  workOrders,
  workOrderStatusHistory,
  type WorkOrderRecord,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceConsumer } from '../src/projections/maintenance-consumer';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import type { EventEnvelope } from '../src/shared/event';
import { RabbitMqClient } from '../src/shared/rabbitmq-client';
import { RedisClient } from '../src/shared/redis-client';
import { WorkOrderEvents } from '../src/work-orders/work-order-events';
import { WorkOrderStorage } from '../src/work-orders/work-order-storage';
import { migrateTestDatabase } from './database-migrations';
import {
  clearReportingClients,
  reportingClient,
  reportingMember,
  reportingNode,
} from './reporting-projections';

class TestMaintenanceConsumer extends MaintenanceConsumer {
  handle(event: EventEnvelope) {
    const subscription = this.subscriptions.find(
      ({ type, version }) => type === event.type && version === event.version,
    );
    assert.ok(subscription);
    return subscription.handle(event);
  }
}

test(
  'reports an empty stairwell and covered fixture and keeps private units out of the shared feed',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    process.env.RABBITMQ_URL ??= 'amqp://guest:guest@127.0.0.1:5672';
    const app = await createApp({ logger: false });
    const db = app.get(Database).client;
    const redis = app.get(RedisClient);
    context.mock.method(app.get(WorkOrderEvents), 'onApplicationBootstrap', () => undefined);
    const signPhoto = context.mock.method(
      app.get(WorkOrderStorage),
      'downloadUrl',
      async () => 'https://storage.example.test/private-photo',
    );

    const clientId = randomUUID();
    const outsideId = randomUUID();
    const keys = new Set<string>();
    let migrated = false;
    context.after(async () => {
      try {
        if (!migrated) return;
        const orders = await db
          .select({ id: workOrders.id })
          .from(workOrders)
          .where(eq(workOrders.clientId, clientId));
        const ids = orders.map(({ id }) => id);
        await db.delete(workOrderAttachments).where(inArray(workOrderAttachments.workOrderId, ids));
        await db.delete(workOrderLogs).where(inArray(workOrderLogs.workOrderId, ids));
        await db
          .delete(workOrderEvents)
          .where(inArray(sql<string>`${workOrderEvents.data}->>'workOrderId'`, ids));
        await db
          .delete(workOrderStatusHistory)
          .where(inArray(workOrderStatusHistory.workOrderId, ids));
        await db.delete(workOrders).where(inArray(workOrders.clientId, [clientId, outsideId]));
        await db.delete(itemProjections).where(eq(itemProjections.clientId, clientId));
        await clearReportingClients(db, [clientId, outsideId]);
        if (keys.size) {
          await db.delete(workOrderReceipts).where(inArray(workOrderReceipts.key, [...keys]));
          await redis.del(...keys);
        }
      } finally {
        await app.close();
      }
    });

    await migrateTestDatabase(db);
    migrated = true;
    await db.execute(sql.raw(await readFile('seeds/work-order-sla.sql', 'utf8')));
    await app.listen(0, '127.0.0.1');
    const url = (await app.getUrl()) + '/api/v1/work-orders';
    const consumer = new TestMaintenanceConsumer(
      app.get(RabbitMqClient),
      redis,
      'maintenance',
      app.get(MaintenanceProjections),
    );
    let eventTime = Date.now();
    const envelope = (producer: string, type: string, data: object): EventEnvelope => ({
      producer,
      type,
      data,
      version: 1,
      eventId: randomUUID(),
      occurredAt: new Date(eventTime++).toISOString(),
    });

    const siteRef = randomUUID();
    const root = { id: randomUUID(), name: 'Main building', type: 'building' as const };
    const stair = { id: randomUUID(), name: 'Stairwell', type: 'area' as const };
    const lobby = { id: randomUUID(), name: 'Lobby', type: 'area' as const };
    const unit = { id: randomUUID(), name: 'Unit 4', type: 'unit' as const };
    const rootNode = reportingNode(clientId, siteRef, [root]);
    const stairNode = reportingNode(clientId, siteRef, [root, stair]);
    const lobbyNode = reportingNode(clientId, siteRef, [root, lobby]);
    const unitNode = reportingNode(clientId, siteRef, [root, unit], unit.id);
    for (const node of [rootNode, stairNode, lobbyNode, unitNode]) {
      await consumer.handle(envelope('property', 'NodeSnapshot', node));
    }
    const legacyItem = {
      itemId: randomUUID(),
      clientId,
      nodeId: lobby.id,
      category: 'electrical',
      name: 'Light fixture 1',
      covered: true,
      unitId: null,
      locationPath: lobbyNode.path,
    };
    const item = {
      ...legacyItem,
      itemTypeId: randomUUID(),
      siteRef,
      city: 'Tirana',
      archivedAt: null,
    };
    await consumer.handle(envelope('property', 'ItemSnapshot', item));
    await consumer.handle(envelope('property', 'ItemRemoved', legacyItem));

    const reporterId = randomUUID();
    const residentId = randomUUID();
    const outsiderId = randomUUID();
    const reporter = reportingMember(reporterId, 'client_user', [unit.id]);
    const resident = reportingMember(residentId, 'client_user');
    const profile = reportingClient(clientId, 'managed', [reporter, resident], siteRef);
    profile.plan.categories.push({ categoryCode: 'plumbing', covered: true, emergencyOnly: true });
    const outsideProfile = reportingClient(
      outsideId,
      'managed',
      [reportingMember(outsiderId, 'client_user')],
      randomUUID(),
    );
    const publishClient = async ({ access, plan }: typeof profile) => {
      await consumer.handle(envelope('identity', 'ClientAccessSnapshot', access));
      await consumer.handle(envelope('identity', 'ClientPlanSnapshot', plan));
    };
    await publishClient(profile);
    await publishClient(outsideProfile);

    const sign = async (id: string, orgId: string, unitIds: string[] = []) => ({
      id,
      orgId,
      token: await new SignJWT({ orgId, roles: ['client_user'], unitIds })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(id)
        .setExpirationTime('5m')
        .sign(privateKey),
    });
    const owner = await sign(reporterId, clientId);
    const peer = await sign(residentId, clientId, [unit.id]);
    const outsider = await sign(outsiderId, outsideId);
    const get = (path: string, actor: typeof owner) =>
      fetch(url + path, { headers: { Authorization: 'Bearer ' + actor.token } });
    const data = async <T>(response: Response, status: number) => {
      const body: unknown = await response.json();
      assert.equal(response.status, status, JSON.stringify(body));
      return body as T;
    };
    const post = (actor: typeof owner, target: object, key = randomUUID()) => {
      const digest = createHash('sha256')
        .update(JSON.stringify([actor.id, actor.orgId, key]))
        .digest('hex');
      keys.add('work-orders:report:' + digest);
      return fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + actor.token,
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({
          title: 'Repair request',
          description: 'Private report notes',
          ...target,
        }),
      });
    };
    const errorCode = async (response: Response, status: number) =>
      (await data<{ code: string }>(response, status)).code;

    const nodeReport = { nodeId: stair.id, category: 'electrical' };
    assert.deepEqual(
      await db
        .select()
        .from(itemProjections)
        .where(and(eq(itemProjections.clientId, clientId), eq(itemProjections.nodeId, stair.id))),
      [],
    );
    await data(await post(owner, { nodeId: stair.id }), 400);
    await data(await post(owner, { ...nodeReport, itemId: item.itemId }), 400);
    await data(await post(owner, {}), 400);
    assert.equal(await errorCode(await post(outsider, nodeReport), 404), 'NODE_NOT_FOUND');
    assert.equal(
      await errorCode(await post(owner, { ...nodeReport, category: 'elevator' }), 422),
      'CATEGORY_NOT_COVERED',
    );
    assert.equal(
      await errorCode(await post(owner, { ...nodeReport, category: 'plumbing' }), 422),
      'CATEGORY_NOT_COVERED',
    );

    const key = randomUUID();
    const [created, retried] = await Promise.all([
      post(owner, nodeReport, key),
      post(owner, nodeReport, key),
    ]);
    const stairOrder = await data<WorkOrderRecord>(created, 201);
    assert.deepEqual(await data<WorkOrderRecord>(retried, 201), stairOrder);
    assert.partialDeepStrictEqual(stairOrder, {
      itemId: null,
      nodeId: stair.id,
      locationPath: stairNode.path,
      team: 'platform',
    });
    assert.equal(
      await errorCode(await post(owner, { itemId: item.itemId, category: 'plumbing' }), 422),
      'CATEGORY_INVALID',
    );
    const fixtureOrder = await data<WorkOrderRecord>(
      await post(owner, { itemId: item.itemId }),
      201,
    );
    assert.partialDeepStrictEqual(fixtureOrder, {
      itemId: item.itemId,
      category: item.category,
      locationPath: lobbyNode.path,
    });
    assert.equal(
      await errorCode(await post(peer, { ...nodeReport, nodeId: unit.id }), 404),
      'NODE_NOT_FOUND',
    );
    const privateOrder = await data<WorkOrderRecord>(
      await post(owner, { ...nodeReport, nodeId: unit.id }),
      201,
    );
    assert.equal(privateOrder.nodeId, unit.id);
    assert.equal(
      (await db.select().from(workOrders).where(eq(workOrders.clientId, clientId))).length,
      3,
    );
    const queued = await db
      .select({ type: workOrderEvents.type, data: workOrderEvents.data })
      .from(workOrderEvents)
      .where(eq(sql<string>`${workOrderEvents.data}->>'workOrderId'`, stairOrder.id))
      .orderBy(workOrderEvents.sequence);
    assert.deepEqual(
      queued.map(({ type }) => type),
      ['WorkOrderCreated', 'WorkOrderOpened', 'WorkOrderProtectionChanged'],
    );
    assert.partialDeepStrictEqual(queued[2].data, {
      workOrderId: stairOrder.id,
      nodeId: stair.id,
      protected: true,
      revision: 1,
    });

    await db.insert(workOrderLogs).values({
      workOrderId: privateOrder.id,
      authorId: owner.id,
      minutes: 10,
      note: 'Private work log',
    });
    await db.insert(workOrderAttachments).values({
      id: randomUUID(),
      workOrderId: privateOrder.id,
      authorId: owner.id,
      kind: 'report',
      objectKey: 'private-photo',
      contentType: 'image/png',
      size: 128,
    });

    const expected = [
      {
        number: stairOrder.number,
        place: 'Main building / Stairwell',
        category: 'electrical',
        status: 'reported',
      },
      {
        number: fixtureOrder.number,
        place: 'Main building / Lobby',
        category: 'electrical',
        status: 'reported',
      },
    ].sort((a, b) => a.number.localeCompare(b.number));
    const shared = async (actor = peer) => {
      const response = await get('/shared', actor);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      const rows = await data<typeof expected>(response, 200);
      return rows.sort((a, b) => a.number.localeCompare(b.number));
    };
    assert.deepEqual(await shared(), expected);
    assert.deepEqual(await shared(owner), expected);
    assert.deepEqual(await shared(outsider), []);
    await data(await get('/' + stairOrder.id, peer), 404);
    await data(await get('/' + privateOrder.id, peer), 404);
    assert.equal(signPhoto.mock.callCount(), 0);
    assert.partialDeepStrictEqual(await data(await get('/' + privateOrder.id, owner), 200), {
      description: 'Private report notes',
      logs: [{ note: 'Private work log' }],
      attachments: [{ downloadUrl: 'https://storage.example.test/private-photo' }],
    });

    await consumer.handle(
      envelope('property', 'NodeSnapshot', { ...rootNode, isUnit: true, unitId: root.id }),
    );
    assert.deepEqual(await shared(), []);
    assert.equal(await errorCode(await post(peer, nodeReport), 404), 'NODE_NOT_FOUND');
    await consumer.handle(envelope('property', 'NodeSnapshot', rootNode));

    const newPlan = {
      ...profile.plan,
      membershipRevision: 2,
      sites: profile.plan.sites.map((site) => ({ ...site, scope: 'common_areas' as const })),
    };
    await publishClient({ plan: newPlan, access: { ...profile.access, membershipRevision: 2 } });
    await publishClient(profile);
    assert.equal(
      await errorCode(await post(owner, { ...nodeReport, nodeId: unit.id }), 422),
      'NODE_NOT_COVERED',
    );

    await consumer.handle(
      envelope('property', 'NodeSnapshot', { ...unitNode, unitId: null, isUnit: false }),
    );
    assert.deepEqual(await shared(), expected);
    assert.partialDeepStrictEqual(await data(await get('/' + privateOrder.id, owner), 200), {
      locationPath: unitNode.path,
    });
    await consumer.handle(
      envelope('property', 'NodeSnapshot', {
        ...rootNode,
        active: false,
        archivedAt: new Date().toISOString(),
      }),
    );
    assert.deepEqual(await shared(), []);
    assert.equal(await errorCode(await post(owner, nodeReport), 404), 'NODE_NOT_FOUND');

    await consumer.handle(envelope('property', 'NodeSnapshot', rootNode));
    await publishClient({
      plan: { ...newPlan, membershipRevision: 3, sites: [] },
      access: { ...profile.access, membershipRevision: 3 },
    });
    assert.deepEqual(await shared(), []);
    assert.equal(await errorCode(await post(owner, nodeReport), 422), 'WORK_ORDER_SITE_INACTIVE');

    await consumer.handle(
      envelope('identity', 'ClientAccessSnapshot', {
        ...profile.access,
        membershipRevision: 4,
        active: false,
        manualHold: true,
      }),
    );
    await consumer.handle(envelope('identity', 'ClientAccessSnapshot', profile.access));
    await data(await get('/shared', peer), 403);
  },
);
