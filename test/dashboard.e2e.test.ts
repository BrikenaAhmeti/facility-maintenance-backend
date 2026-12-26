import { and, desc, eq } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { DashboardMetrics } from '../src/dashboard/dashboard-queries';
import { Database } from '../src/database/database';
import {
  slaRules,
  workOrders,
  workOrderStatusHistory,
  type WorkOrderRecord,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceConsumer } from '../src/projections/maintenance-consumer';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import { WorkOrderDispatch } from '../src/scheduling/work-order-dispatch';
import { RedisClient } from '../src/shared/redis-client';
import { WorkOrderEvents } from '../src/work-orders/work-order-events';
import { isolateTestDatabase, migrateTestDatabase } from './database-migrations';
import {
  reportingClient,
  reportingMember,
  reportingNode,
  seedPlatformAccess,
  seedReportingClient,
} from './reporting-projections';

type MetricsByTechnician = (DashboardMetrics & { userId: string })[];
type OrderPage = {
  data: (WorkOrderRecord & {
    siteRef: string | null;
    city: string | null;
    elapsedMinutes: number;
  })[];
  meta: { total: number };
};

test(
  'filters work orders and caches scoped dashboards through creation, reopening and completion',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 30_000 },
  async (context) => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const closeDatabase = await isolateTestDatabase();
    const apps: Awaited<ReturnType<typeof createApp>>[] = [];
    const receiptKeys: string[] = [];
    context.after(async () => {
      try {
        if (receiptKeys.length) await apps[0].get(RedisClient).del(...receiptKeys);
      } finally {
        try {
          await Promise.all(apps.map((service) => service.close()));
        } finally {
          await closeDatabase();
        }
      }
    });
    const start = async () => {
      const service = await createApp({ logger: false });
      apps.push(service);
      context.mock.method(service.get(MaintenanceConsumer), 'onModuleInit', () => undefined);
      context.mock.method(service.get(WorkOrderEvents), 'onApplicationBootstrap', () => undefined);
      context.mock.method(
        service.get(WorkOrderDispatch),
        'onApplicationBootstrap',
        () => undefined,
      );
      return service;
    };
    const app = await start();
    const replica = await start();
    const database = app.get(Database).client;
    await migrateTestDatabase(database);
    await database.insert(slaRules).values({ priority: 'urgent', hours: 2 }).onConflictDoNothing();

    const managedId = randomUUID();
    const selfId = randomUUID();
    const managedOwner = randomUUID();
    const managedResident = randomUUID();
    const selfOwner = randomUUID();
    const firstTech = randomUUID();
    const secondTech = randomUUID();
    const managedSite = randomUUID();
    const otherSite = randomUUID();
    const selfSite = randomUUID();
    const location = (name: string) => [{ id: randomUUID(), name, type: 'location' as const }];
    const mainPath = location('Main site');
    const otherPath = location('Second site');
    const selfPath = location('Self-managed site');
    const projections = app.get(MaintenanceProjections);
    const managed = reportingClient(
      managedId,
      'managed',
      [
        reportingMember(managedOwner, 'client_admin'),
        reportingMember(managedResident, 'client_user'),
      ],
      managedSite,
    );
    managed.plan.sites[0].city = 'Durrës';
    managed.plan.sites.push({ ...managed.plan.sites[0], ref: otherSite, name: 'Second site' });
    await seedReportingClient(projections, managed, [
      { ...reportingNode(managedId, managedSite, mainPath), city: 'Durrës' },
      { ...reportingNode(managedId, otherSite, otherPath), city: 'Durrës' },
    ]);
    await seedReportingClient(
      projections,
      reportingClient(selfId, 'self', [reportingMember(selfOwner, 'client_admin')], selfSite),
      [reportingNode(selfId, selfSite, selfPath)],
    );

    const orderFixture = async (overrides: Partial<typeof workOrders.$inferInsert>) => {
      const [order] = await database
        .insert(workOrders)
        .values({
          number: 'WO-' + randomUUID(),
          clientId: managedId,
          siteRef: managedSite,
          nodeId: mainPath[0].id,
          locationPath: mainPath,
          category: 'electrical',
          title: 'Calendar fixture',
          description: 'A work order for calendar filtering',
          reporterId: managedOwner,
          priority: 'normal',
          status: 'reported',
          team: 'platform',
          source: 'manual',
          dueAt: new Date('2026-03-30T00:00:00Z'),
          ...overrides,
        })
        .returning();
      return order;
    };
    await orderFixture({ createdAt: new Date('2026-03-28T22:59:59Z') });
    const first = await orderFixture({
      number: 'WO-2026-00042',
      createdAt: new Date('2026-03-28T23:00:00Z'),
      status: 'assigned',
      priority: 'urgent',
      assigneeId: firstTech,
    });
    const last = await orderFixture({
      createdAt: new Date('2026-03-29T21:59:59Z'),
      siteRef: null,
      nodeId: otherPath[0].id,
      locationPath: otherPath,
      reporterId: selfOwner,
      status: 'in_progress',
      priority: 'high',
      assigneeId: secondTech,
    });
    await orderFixture({ createdAt: new Date('2026-03-29T22:00:00Z') });
    const newYear = await orderFixture({ createdAt: new Date('2025-12-31T23:30:00Z') });
    const selfOrder = await orderFixture({
      createdAt: first.createdAt,
      clientId: selfId,
      siteRef: selfSite,
      reporterId: selfOwner,
      nodeId: selfPath[0].id,
      locationPath: selfPath,
      team: 'client',
    });

    const sign = (sub: string, role: string, orgId: string | null = null) =>
      new SignJWT({ roles: [role], orgId, unitIds: [] })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(sub)
        .setExpirationTime('10m')
        .sign(privateKey);
    const platformId = randomUUID();
    const secondAdminId = randomUUID();
    await seedPlatformAccess(database, [
      [platformId, 'platform_admin'],
      [secondAdminId, 'platform_admin'],
      [secondTech, 'our_technician'],
    ]);
    const [platform, secondAdmin, owner, selfOwnerToken, tech, resident] = await Promise.all([
      sign(platformId, 'platform_admin'),
      sign(secondAdminId, 'platform_admin'),
      sign(managedOwner, 'client_admin', managedId),
      sign(selfOwner, 'client_admin', selfId),
      sign(secondTech, 'our_technician'),
      sign(managedResident, 'client_user', managedId),
    ]);
    await Promise.all([app.listen(0, '127.0.0.1'), replica.listen(0, '127.0.0.1')]);
    const api = (await app.getUrl()) + '/api/v1';
    const replicaApi = (await replica.getUrl()) + '/api/v1';
    const request = async <T>(
      actor: string,
      path: string,
      method = 'GET',
      status = 200,
      body?: unknown,
    ) => {
      const response = await fetch((method === 'GET' ? replicaApi : api) + path, {
        method,
        headers: { Authorization: 'Bearer ' + actor, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data: unknown = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
      if (path.startsWith('/dashboard') && status === 200)
        assert.equal(response.headers.get('Cache-Control'), 'no-store');
      return data as T;
    };

    const idsFor = async (filters: string, actor = platform) =>
      (await request<OrderPage>(actor, '/work-orders?' + filters)).data.map(({ id }) => id);
    await context.test('filters by exact ticket number within the caller scope', async () => {
      assert.deepEqual(await idsFor('number=wo-2026-00042', owner), [first.id]);
      assert.deepEqual(await idsFor('number=WO-2026-00042', selfOwnerToken), []);
      await request(owner, '/work-orders?number=WO-2026', 'GET', 400);
    });
    const day = 'day=2026-03-29';
    assert.deepEqual(await idsFor(day), [last.id, first.id]);
    assert.deepEqual(await idsFor(day + '&mode=self'), [selfOrder.id]);
    assert.deepEqual(
      new Set(await idsFor(day + '&mode=all')),
      new Set([last.id, first.id, selfOrder.id]),
    );
    assert.deepEqual(await idsFor(day + '&mode=all', selfOwnerToken), [selfOrder.id]);
    assert.deepEqual(await idsFor(day + '&clientId=' + managedId, selfOwnerToken), []);
    assert.deepEqual(await idsFor('month=2026-01'), [newYear.id]);
    assert.ok((await idsFor('year=2026')).includes(newYear.id));
    assert.deepEqual(await idsFor('from=2026-03-29&to=2026-03-29'), [last.id, first.id]);
    assert.deepEqual(await idsFor('from=2026-03-28T23:00:00Z&to=2026-03-28T23:00:00Z'), [first.id]);
    const combined = new URLSearchParams({
      day: '2026-03-29',
      city: 'Durrës',
      siteRef: otherSite,
      clientId: managedId,
      reporterId: selfOwner,
      category: 'electrical',
      status: 'in_progress',
      priority: 'high',
      assigneeIds: firstTech + ',' + secondTech.toUpperCase(),
    });
    const matched = await request<OrderPage>(platform, '/work-orders?' + combined);
    assert.partialDeepStrictEqual(matched, {
      data: [{ id: last.id, city: 'durres', siteRef: otherSite }],
      meta: { total: 1 },
    });
    assert.deepEqual(await idsFor(`${day}&assigneeIds=${firstTech}&assigneeIds=${secondTech}`), [
      last.id,
      first.id,
    ]);
    await request(platform, '/work-orders?day=2026-03-29&month=2026-03', 'GET', 400);
    await request(platform, '/work-orders?from=2026-03-30&to=2026-03-29', 'GET', 400);
    await request(platform, '/work-orders?minElapsedMinutes=20&maxElapsedMinutes=10', 'GET', 400);
    await request(resident, '/dashboard/summary', 'GET', 403);

    const replicaDatabase = replica.get(Database).client;
    const reads = context.mock.method(replicaDatabase, 'transaction');
    const summary = '/dashboard/summary?';
    const technicians = '/dashboard/technicians?';
    const scopeFilters = day + '&mode=all';
    const tenantFilters = scopeFilters + '&clientId=' + managedId;
    assert.equal((await request<DashboardMetrics>(platform, summary + tenantFilters)).total, 2);
    const cachedCount = reads.mock.callCount();
    await projections.saveClientMode({
      eventId: randomUUID(),
      occurredAt: new Date(),
      version: 1,
      producer: 'identity',
      type: 'ClientModeChanged',
      data: { orgId: selfId, maintenanceMode: 'self' },
    });
    assert.equal((await request<DashboardMetrics>(platform, summary + tenantFilters)).total, 2);
    assert.equal(reads.mock.callCount(), cachedCount);
    assert.equal((await request<DashboardMetrics>(secondAdmin, summary + tenantFilters)).total, 2);
    assert.equal(reads.mock.callCount(), cachedCount + 1);
    assert.equal((await request<DashboardMetrics>(platform, summary + scopeFilters)).total, 3);
    assert.equal((await request<DashboardMetrics>(owner, summary + scopeFilters)).total, 2);
    assert.equal(
      (await request<DashboardMetrics>(selfOwnerToken, summary + scopeFilters)).total,
      1,
    );
    assert.equal(
      (await request<DashboardMetrics>(owner, summary + scopeFilters + '&clientId=' + selfId))
        .total,
      0,
    );
    assert.equal((await request<DashboardMetrics>(platform, summary + day)).total, 2);

    const createdAt = new Date(Date.now() - 180 * 60_000);
    const firstAck = new Date(createdAt.getTime() + 10 * 60_000);
    const firstDone = new Date(createdAt.getTime() + 60 * 60_000);
    const title = 'Reopened repair ' + randomUUID();
    const repair = await orderFixture({
      title,
      createdAt,
      acknowledgedAt: firstAck,
      assigneeId: firstTech,
      status: 'done',
      priority: 'urgent',
      dueAt: firstDone,
    });
    await orderFixture({ title, priority: 'urgent', createdAt, dueAt: firstDone });
    await database.insert(workOrderStatusHistory).values([
      {
        workOrderId: repair.id,
        action: 'acknowledged',
        toStatus: 'assigned',
        actorId: firstTech,
        assigneeId: firstTech,
        occurredAt: firstAck,
      },
      {
        workOrderId: repair.id,
        action: 'status_changed',
        toStatus: 'done',
        actorId: firstTech,
        assigneeId: firstTech,
        occurredAt: firstDone,
      },
    ]);
    const repairFilter = new URLSearchParams({ clientId: managedId, search: title }).toString();
    assert.deepEqual(await request<DashboardMetrics>(owner, summary + repairFilter), {
      total: 2,
      open: 1,
      overdue: 1,
      urgent: 1,
      workload: 0,
      averageFirstAcknowledgementMinutes: 10,
      averageCompletionMinutes: 60,
    });
    assert.deepEqual(await idsFor(repairFilter + '&minElapsedMinutes=60&maxElapsedMinutes=60'), [
      repair.id,
    ]);
    assert.partialDeepStrictEqual(
      await request<MetricsByTechnician>(platform, technicians + repairFilter),
      [{ userId: firstTech, averageFirstAcknowledgementMinutes: 10, averageCompletionMinutes: 60 }],
    );

    const repairPath = '/work-orders/' + repair.id;
    await request(owner, repairPath + '/reopen', 'POST', 200, { reason: 'The fault returned.' });
    assert.partialDeepStrictEqual(await request<DashboardMetrics>(owner, summary + repairFilter), {
      open: 2,
      urgent: 2,
      averageFirstAcknowledgementMinutes: 10,
      averageCompletionMinutes: null,
    });
    assert.deepEqual(await idsFor(repairFilter + '&maxElapsedMinutes=60'), []);
    assert.partialDeepStrictEqual(
      await request<MetricsByTechnician>(platform, technicians + repairFilter),
      [
        {
          userId: firstTech,
          open: 0,
          averageFirstAcknowledgementMinutes: 10,
          averageCompletionMinutes: null,
        },
      ],
    );

    await database
      .update(workOrders)
      .set({ status: 'assigned', assigneeId: secondTech })
      .where(eq(workOrders.id, repair.id));
    await request(tech, repairPath + '/acknowledge', 'POST');
    assert.partialDeepStrictEqual(await request<DashboardMetrics>(owner, summary + repairFilter), {
      workload: 1,
      averageFirstAcknowledgementMinutes: 10,
      averageCompletionMinutes: null,
    });
    const busy = await request<MetricsByTechnician>(platform, technicians + repairFilter);
    assert.partialDeepStrictEqual(busy[0], {
      userId: secondTech,
      open: 1,
      overdue: 1,
      urgent: 1,
      workload: 1,
    });
    await request(tech, repairPath + '/status', 'PATCH', 200, { status: 'in_progress' });
    await request(tech, repairPath + '/status', 'PATCH', 200, {
      status: 'done',
      workSummary: 'Replaced the failing outlet.',
    });
    const [latest] = await database
      .select({ occurredAt: workOrderStatusHistory.occurredAt })
      .from(workOrderStatusHistory)
      .where(
        and(
          eq(workOrderStatusHistory.workOrderId, repair.id),
          eq(workOrderStatusHistory.toStatus, 'done'),
        ),
      )
      .orderBy(desc(workOrderStatusHistory.sequence))
      .limit(1);
    const completion = Math.round((latest.occurredAt.getTime() - createdAt.getTime()) / 600) / 100;
    assert.ok(completion > 60);
    const done = await request<DashboardMetrics>(owner, summary + repairFilter);
    assert.partialDeepStrictEqual(done, {
      open: 1,
      workload: 0,
      averageFirstAcknowledgementMinutes: 10,
      averageCompletionMinutes: completion,
    });
    const team = await request<MetricsByTechnician>(platform, technicians + repairFilter);
    assert.partialDeepStrictEqual(
      team.find(({ userId }) => userId === firstTech),
      {
        averageFirstAcknowledgementMinutes: 10,
        averageCompletionMinutes: null,
      },
    );
    assert.partialDeepStrictEqual(
      team.find(({ userId }) => userId === secondTech),
      {
        averageFirstAcknowledgementMinutes: null,
        averageCompletionMinutes: completion,
      },
    );
    await request(owner, repairPath + '/confirm', 'POST');
    assert.deepEqual(await request<DashboardMetrics>(owner, summary + repairFilter), done);

    const report = 'New report ' + randomUUID();
    const createFilter = summary + new URLSearchParams({ clientId: managedId, search: report });
    assert.equal((await request<DashboardMetrics>(owner, createFilter)).total, 0);
    const idempotencyKey = randomUUID();
    const response = await fetch(api + '/work-orders', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + owner,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({
        nodeId: mainPath[0].id,
        category: 'electrical',
        title: report,
        description: 'The light went out.',
        priority: 'urgent',
      }),
    });
    assert.equal(response.status, 201, await response.text());
    const digest = createHash('sha256')
      .update(JSON.stringify([managedOwner, managedId, idempotencyKey]))
      .digest('hex');
    receiptKeys.push('work-orders:report:' + digest);
    assert.partialDeepStrictEqual(await request<DashboardMetrics>(owner, createFilter), {
      total: 1,
      open: 1,
      urgent: 1,
      workload: 0,
      averageCompletionMinutes: null,
    });

    const managedFilter = summary + day + '&clientId=' + managedId;
    assert.equal((await request<DashboardMetrics>(platform, managedFilter)).total, 2);
    await projections.saveClientMode({
      eventId: randomUUID(),
      occurredAt: new Date(),
      version: 1,
      producer: 'identity',
      type: 'ClientModeChanged',
      data: { orgId: managedId, maintenanceMode: 'self' },
    });
    assert.equal((await request<DashboardMetrics>(platform, managedFilter)).total, 0);
    assert.equal(
      (await request<DashboardMetrics>(platform, managedFilter + '&mode=self')).total,
      2,
    );
  },
);
