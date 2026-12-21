import { eq } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { inflateSync } from 'node:zlib';
import { Database } from '../src/database/database';
import { itemProjections } from '../src/database/maintenance-schema';
import { preventiveOccurrences, preventiveSchedules } from '../src/database/preventive-schema';
import {
  slaRules,
  workOrderEvents,
  workOrderMessages,
  workOrderParts,
  workOrders,
  workOrderStatusHistory,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceConsumer } from '../src/projections/maintenance-consumer';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import { PreventiveWorker } from '../src/scheduling/preventive-worker';
import { WorkOrderDispatch } from '../src/scheduling/work-order-dispatch';
import { WorkOrderEvents } from '../src/work-orders/work-order-events';
import { isolateTestDatabase, migrateTestDatabase } from './database-migrations';
import {
  reportingClient,
  reportingMember,
  reportingNode,
  seedReportingClient,
} from './reporting-projections';

const useServices = process.env.E2E_USE_SERVICES === 'true';

async function fixture(context: TestContext, replicas = 1) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
  process.env.CORS_ORIGIN = 'http://localhost:5173';
  const closeDatabase = await isolateTestDatabase();
  const apps: Awaited<ReturnType<typeof createApp>>[] = [];
  context.after(async () => {
    try {
      await Promise.all(apps.map((app) => app.close()));
    } finally {
      await closeDatabase();
    }
  });
  for (let index = 0; index < replicas; index += 1) {
    const app = await createApp({ logger: false });
    apps.push(app);
    context.mock.method(app.get(MaintenanceConsumer), 'onModuleInit', () => undefined);
    context.mock.method(app.get(WorkOrderEvents), 'onApplicationBootstrap', () => undefined);
    context.mock.method(app.get(WorkOrderDispatch), 'onApplicationBootstrap', () => undefined);
    context.mock.method(app.get(PreventiveWorker), 'onApplicationBootstrap', () => undefined);
  }
  const app = apps[0];
  const database = app.get(Database).client;
  await migrateTestDatabase(database);
  await Promise.all(apps.map((service) => service.listen(0, '127.0.0.1')));
  const api = (await app.getUrl()) + '/api/v1';
  const token = (sub: string, orgId: string, role = 'client_admin') =>
    new SignJWT({ roles: [role], orgId })
      .setProtectedHeader({ alg: 'RS256' })
      .setSubject(sub)
      .setExpirationTime('5m')
      .sign(privateKey);
  return { app, apps, database, api, token };
}

function pdfText(bytes: Buffer) {
  const decoder = new TextDecoder('windows-1252');
  return Array.from(bytes.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g))
    .flatMap(([, data]) => {
      const stream = Buffer.from(data, 'latin1');
      let content = data;
      if (stream[0] === 0x78) content = inflateSync(stream).toString('latin1');
      return Array.from(content.matchAll(/\[([^\]]+)\]\s*TJ/g), ([, fragments]) =>
        Array.from(fragments.matchAll(/<([a-f0-9]+)>/gi), ([, hex]) =>
          decoder.decode(Buffer.from(hex, 'hex')),
        ).join(''),
      );
    })
    .join('\n');
}

test(
  'exports an active bilingual ticket and every page of the scoped CSV',
  { skip: !useServices, timeout: 30_000 },
  async (context) => {
    const { app, database, api, token } = await fixture(context);
    const clientId = randomUUID();
    const ownerId = randomUUID();
    const otherClientId = randomUUID();
    const otherOwnerId = randomUUID();
    const projections = app.get(MaintenanceProjections);
    await projections.saveClientAccess(
      reportingClient(clientId, 'managed', [reportingMember(ownerId, 'client_admin')], randomUUID())
        .access,
    );
    await projections.saveClientAccess(
      reportingClient(
        otherClientId,
        'managed',
        [reportingMember(otherOwnerId, 'client_admin')],
        randomUUID(),
      ).access,
    );
    const root = { id: randomUUID(), name: 'Ndërtesa çlodhëse', type: 'building' as const };
    const room = { id: randomUUID(), name: 'East workshop', type: 'room' as const };
    const locationPath = [root, room];
    const now = new Date();
    const base = {
      clientId,
      nodeId: room.id,
      locationPath,
      reporterId: ownerId,
      createdAt: now,
      dueAt: now,
      category: 'electrical',
      description: 'Inspect the workshop circuit',
      priority: 'normal',
      team: 'platform',
      source: 'manual',
    } satisfies Omit<typeof workOrders.$inferInsert, 'number' | 'title'>;
    const [active] = await database
      .insert(workOrders)
      .values({
        ...base,
        number: 'WO-2030-00101',
        title: '=Circuit "east"',
        status: 'en_route',
      })
      .returning();
    await database.insert(workOrders).values([
      ...Array.from({ length: 100 }, (_, index) => ({
        ...base,
        number: `WO-2030-${String(index + 1).padStart(5, '0')}`,
        title: 'Circuit check',
      })),
      {
        ...base,
        number: 'WO-2030-00102',
        title: 'Unfiltered plumbing ticket',
        category: 'plumbing',
      },
      {
        ...base,
        number: 'WO-2030-00103',
        title: 'Another client ticket',
        clientId: otherClientId,
        reporterId: otherOwnerId,
      },
    ]);
    const history = { workOrderId: active.id, actorId: ownerId, occurredAt: now };
    await database.insert(workOrderStatusHistory).values([
      { ...history, toStatus: 'reported', action: 'reported' },
      {
        ...history,
        fromStatus: 'in_progress',
        toStatus: 'done',
        action: 'status_changed',
        workSummary: 'Replaced the damaged breaker',
      },
      {
        ...history,
        fromStatus: 'done',
        toStatus: 'reopened',
        action: 'reopened',
        reason: 'Breaker still trips',
      },
      {
        ...history,
        fromStatus: 'assigned',
        toStatus: 'en_route',
        action: 'status_changed',
        etaMinMinutes: 60,
        etaMaxMinutes: 180,
      },
    ]);
    await database.insert(workOrderParts).values({
      workOrderId: active.id,
      authorId: ownerId,
      name: 'Circuit breaker',
      quantity: 2,
      unitPrice: 12.5,
    });
    await database.insert(workOrderMessages).values({
      workOrderId: active.id,
      authorId: ownerId,
      clientMessageId: randomUUID(),
      text: 'PRIVATE_CONVERSATION_TEXT',
    });

    const owner = await token(ownerId, clientId);
    const other = await token(otherOwnerId, otherClientId);
    const request = (path: string, bearer = owner, language = 'en') =>
      fetch(api + path, {
        headers: {
          Authorization: 'Bearer ' + bearer,
          'Accept-Language': language,
          'x-correlation-id': 'download-test',
        },
      });
    const ticket = `/work-orders/${active.id}/pdf`;
    const denied = await request(ticket, other);
    assert.equal(denied.status, 404);
    await denied.text();
    for (const [language, heading, status, category] of [
      ['en', 'Work order', 'On the way', 'Electrical'],
      ['sq', 'Urdhër pune', 'Rrugës', 'Elektrike'],
    ]) {
      const response = await request(ticket, owner, language);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('Content-Type') ?? '', /^application\/pdf/);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.subarray(0, 5).toString(), '%PDF-');
      const text = pdfText(bytes);
      for (const phrase of [
        heading,
        status,
        category,
        root.name,
        room.name,
        '60-180',
        'Replaced the damaged breaker',
        'Circuit breaker',
        'Breaker still trips',
      ]) {
        assert.ok(text.includes(phrase), `Missing PDF text ${phrase}: ${text}`);
      }
      assert.doesNotMatch(text, /PRIVATE_CONVERSATION_TEXT/);
    }

    const filters = '?category=electrical&sortBy=number&sortOrder=asc&page=2&pageSize=100';
    const csv = await request('/work-orders/export.csv' + filters);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('Content-Type') ?? '', /^text\/csv/);
    const exported = await csv.text();
    const lines = exported.trimEnd().split('\r\n');
    assert.equal(lines.length, 102);
    assert.match(lines[1], /^"WO-2030-00001"/);
    assert.match(lines.at(-1) ?? '', /^"WO-2030-00101","'=Circuit ""east"""/);
    for (const text of [
      '60-180',
      'Circuit breaker',
      'Replaced the damaged breaker',
      'Breaker still trips',
    ])
      assert.ok(exported.includes(text));
    assert.doesNotMatch(exported, /PRIVATE_CONVERSATION_TEXT|WO-2030-00102|WO-2030-00103/);

    const audit = await database
      .select()
      .from(workOrderEvents)
      .where(eq(workOrderEvents.type, 'AuditRecorded'));
    assert.equal(audit.length, 4);
    const dataRows = audit.map(({ data }) => {
      assert.ok('correlationId' in data);
      return data;
    });
    const rejected = dataRows.find(({ outcome }) => outcome === 'denied');
    assert.partialDeepStrictEqual(rejected, {
      actor: otherOwnerId,
      clientId: otherClientId,
      action: 'work_order.pdf_download',
      outcome: 'denied',
    });
    for (const data of dataRows.filter(({ outcome }) => outcome !== 'denied')) {
      assert.equal(data.actor, ownerId);
      assert.equal(data.clientId, clientId);
      assert.equal(data.correlationId, 'download-test');
      assert.equal(data.outcome, 'succeeded');
      assert.deepEqual(data.changedFields, []);
    }
    assert.doesNotMatch(JSON.stringify(audit), /PRIVATE_CONVERSATION_TEXT|breaker|east/i);
  },
);

test(
  'creates one preventive ticket when two workers process the same occurrence',
  { skip: !useServices, timeout: 30_000 },
  async (context) => {
    const { app, apps, database, api, token } = await fixture(context, 2);
    await database.insert(slaRules).values({ priority: 'normal', hours: 48 });
    const clientId = randomUUID();
    const ownerId = randomUUID();
    const siteRef = randomUUID();
    const location = { id: randomUUID(), name: 'Workshop', type: 'location' as const };
    const projections = app.get(MaintenanceProjections);
    const client = reportingClient(
      clientId,
      'managed',
      [reportingMember(ownerId, 'client_admin')],
      siteRef,
    );
    client.plan.categories.push({ categoryCode: 'plumbing', covered: true, emergencyOnly: true });
    await seedReportingClient(projections, client, [reportingNode(clientId, siteRef, [location])]);
    const itemId = randomUUID();
    await database.insert(itemProjections).values({
      itemId,
      clientId,
      nodeId: location.id,
      itemTypeId: randomUUID(),
      siteRef,
      category: 'electrical',
      covered: true,
      archived: false,
      locationPath: [location],
      eventId: randomUUID(),
      occurredAt: new Date(),
    });
    const owner = await token(ownerId, clientId);
    const schedulePath = '/schedules/preventive';
    const request = (path: string, method = 'GET', body?: object) =>
      fetch(api + path, {
        method,
        headers: { Authorization: 'Bearer ' + owner, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
    const report = {
      nodeId: location.id,
      category: 'electrical',
      title: 'Scheduled electrical inspection',
      description: 'Inspect and record the circuit condition',
    };
    const nextRunAt = new Date(Date.now() + 60_000);
    const uncovered = await request(schedulePath, 'POST', {
      ...report,
      category: 'plumbing',
      priority: 'urgent',
      intervalDays: 30,
      nextRunAt: nextRunAt.toISOString(),
    });
    assert.equal(uncovered.status, 422);
    assert.equal(((await uncovered.json()) as { code: string }).code, 'CATEGORY_NOT_COVERED');
    const create = await request(schedulePath, 'POST', {
      ...report,
      intervalDays: 30,
      nextRunAt: nextRunAt.toISOString(),
    });
    assert.equal(create.status, 201, await create.clone().text());
    const created = (await create.json()) as { id: string; nextRunAt: string };
    assert.equal(created.nextRunAt, nextRunAt.toISOString());
    const item = await request(schedulePath, 'POST', {
      itemId,
      title: 'Item inspection',
      description: 'Inspect the covered item',
      intervalDays: 7,
      nextRunAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    assert.equal(item.status, 201, await item.clone().text());
    await item.text();
    const path = `${schedulePath}/${created.id}`;
    const pause = await request(path, 'PATCH', { paused: true });
    assert.equal(pause.status, 200, await pause.clone().text());
    assert.equal(((await pause.json()) as { paused: boolean }).paused, true);
    const worker = app.get(PreventiveWorker);
    assert.equal(await worker.processNext(nextRunAt), false);
    const renamed = 'Updated electrical inspection';
    const resume = await request(path, 'PATCH', {
      intervalDays: 14,
      report: { ...report, title: renamed },
      paused: false,
    });
    assert.equal(resume.status, 200, await resume.clone().text());
    await resume.text();
    const result = await Promise.all(
      apps.map((service) => service.get(PreventiveWorker).processNext(nextRunAt)),
    );
    assert.deepEqual(result.sort(), [false, true]);
    const orders = await database.select().from(workOrders);
    assert.equal(orders.length, 1);
    assert.equal(orders[0].source, 'preventive');
    assert.equal(orders[0].title, renamed);
    assert.equal(orders[0].reporterId, ownerId);
    const occurrences = await database.select().from(preventiveOccurrences);
    assert.deepEqual(occurrences, [
      { scheduleId: created.id, scheduledFor: nextRunAt, workOrderId: orders[0].id },
    ]);
    assert.equal(
      (
        await database
          .select()
          .from(workOrderEvents)
          .where(eq(workOrderEvents.type, 'WorkOrderCreated'))
      ).length,
      1,
    );
    const [saved] = await database
      .select()
      .from(preventiveSchedules)
      .where(eq(preventiveSchedules.id, created.id));
    assert.equal(saved.nextRunAt.getTime(), nextRunAt.getTime() + 14 * 86_400_000);
    const reschedule = await request(path, 'PATCH', { nextRunAt: created.nextRunAt });
    assert.equal(reschedule.status, 200, await reschedule.clone().text());
    await reschedule.text();
    assert.equal(await worker.processNext(nextRunAt), true);
    assert.equal((await database.select().from(workOrders)).length, 1);
  },
);
