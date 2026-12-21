import { and, eq, inArray, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Database } from '../src/database/database';
import {
  clientModeProjections,
  itemProjections,
  platformAccessProjections,
  technicianProjections,
} from '../src/database/maintenance-schema';
import { shifts } from '../src/database/schedule-schema';
import {
  workOrderEvents,
  workOrderReceipts,
  workOrders,
  workOrderStatusHistory,
  type WorkOrderRecord,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import { clientRoles, platformRoles } from '../src/projections/team-events';
import { localTime } from '../src/scheduling/schedule-calendar';
import { decodeEvent, eventExchange, isRecord, type EventEnvelope } from '../src/shared/event';
import { RabbitMqClient } from '../src/shared/rabbitmq-client';
import { RedisClient } from '../src/shared/redis-client';
import { migrateTestDatabase } from './database-migrations';
import {
  clearReportingClients,
  reportingClient,
  reportingMember,
  reportingNode,
  seedPlatformAccess,
  seedReportingClient,
} from './reporting-projections';

type Actor = { id: string; orgId: string | null; token: string };
type Role = (typeof platformRoles | typeof clientRoles)[number];
const protectionEventType = 'WorkOrderProtectionChanged';

test(
  'scopes work orders and records assignment, lifecycle changes and workload',
  {
    skip: process.env.E2E_USE_SERVICES !== 'true',
    timeout: 35_000,
  },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const app = await createApp({ logger: false });
    const database = app.get(Database).client;
    const redis = app.get(RedisClient);
    const managed = randomUUID();
    const self = randomUUID();
    const managedNode = randomUUID();
    const selfNode = randomUUID();
    const managedItem = randomUUID();
    const selfItem = randomUUID();
    const managedSite = randomUUID();
    const selfSite = randomUUID();
    const location = (id: string) => [{ id, name: 'Workshop', type: 'location' as const }];
    const skill = `electrical-${randomUUID()}`;
    const workloadKey = `work-orders:open-jobs:platform:${skill}`;
    const orderIds: string[] = [];
    const receiptKeys: string[] = [];
    const technicianIds: string[] = [];
    const staffIds: string[] = [];
    let migrated = false;
    context.after(async () => {
      try {
        if (!migrated) return;
        if (orderIds.length) {
          await database
            .delete(workOrderEvents)
            .where(inArray(sql<string>`${workOrderEvents.data}->>'workOrderId'`, orderIds));
          await database
            .delete(workOrderStatusHistory)
            .where(inArray(workOrderStatusHistory.workOrderId, orderIds));
          await database.delete(workOrders).where(inArray(workOrders.id, orderIds));
        }
        if (receiptKeys.length) {
          await database
            .delete(workOrderReceipts)
            .where(inArray(workOrderReceipts.key, receiptKeys));
          await redis.del(...receiptKeys);
        }
        if (technicianIds.length)
          await database
            .delete(technicianProjections)
            .where(inArray(technicianProjections.userId, technicianIds));
        if (staffIds.length) {
          await database
            .delete(platformAccessProjections)
            .where(inArray(platformAccessProjections.userId, staffIds));
          await database
            .delete(workOrderEvents)
            .where(
              and(
                eq(workOrderEvents.type, 'AuditRecorded'),
                inArray(sql<string>`${workOrderEvents.data}->>'actor'`, staffIds),
              ),
            );
        }
        await database
          .delete(workOrderEvents)
          .where(
            and(
              eq(workOrderEvents.type, 'AuditRecorded'),
              inArray(sql<string>`${workOrderEvents.data}->>'clientId'`, [managed, self]),
            ),
          );
        await database
          .delete(itemProjections)
          .where(inArray(itemProjections.itemId, [managedItem, selfItem]));
        await database
          .delete(clientModeProjections)
          .where(inArray(clientModeProjections.orgId, [managed, self]));
        await clearReportingClients(database, [managed, self]);
        await redis.del(workloadKey, `work-orders:open-jobs:client:${self}:${skill}`);
      } finally {
        await app.close();
      }
    });

    async function sign(role: Role, orgId: string | null = null): Promise<Actor> {
      const id = randomUUID();
      const staffRole = platformRoles.find((candidate) => candidate === role);
      if (staffRole) {
        staffIds.push(id);
        await seedPlatformAccess(database, [[id, staffRole]]);
      }
      const token = await new SignJWT({ orgId, unitIds: [], roles: [role] })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(id)
        .setExpirationTime('5m')
        .sign(privateKey);
      return { id, orgId, token };
    }

    await migrateTestDatabase(database);
    migrated = true;
    await database.execute(sql.raw(await readFile('seeds/work-order-sla.sql', 'utf8')));
    const event = { occurredAt: new Date(), eventId: randomUUID() };
    await database.insert(clientModeProjections).values([
      { orgId: managed, maintenanceMode: 'managed', ...event },
      { orgId: self, maintenanceMode: 'self', ...event },
    ]);
    await database.insert(itemProjections).values(
      [
        { clientId: managed, nodeId: managedNode, itemId: managedItem, siteRef: managedSite },
        { clientId: self, nodeId: selfNode, itemId: selfItem, siteRef: selfSite },
      ].map((item) => ({
        ...item,
        ...event,
        itemTypeId: randomUUID(),
        category: skill,
        covered: true,
        archived: false,
        unitId: null,
        locationPath: location(item.nodeId),
      })),
    );

    const dispatcher = await sign('dispatcher');
    const reporter = await sign('client_user', managed);
    const resident = await sign('client_user', managed);
    const managedAdmin = await sign('client_admin', managed);
    const selfAdmin = await sign('client_admin', self);
    const firstTech = await sign('our_technician');
    const secondTech = await sign('our_technician');
    const clientTech = await sign('client_technician', self);
    const projections = app.get(MaintenanceProjections);
    await seedReportingClient(
      projections,
      reportingClient(
        managed,
        'managed',
        [
          reportingMember(reporter.id, 'client_user'),
          reportingMember(resident.id, 'client_user'),
          reportingMember(managedAdmin.id, 'client_admin'),
        ],
        managedSite,
        skill,
      ),
      [reportingNode(managed, managedSite, location(managedNode))],
    );
    await seedReportingClient(
      projections,
      reportingClient(
        self,
        'self',
        [
          reportingMember(selfAdmin.id, 'client_admin'),
          reportingMember(clientTech.id, 'client_technician'),
        ],
        selfSite,
      ),
      [reportingNode(self, selfSite, location(selfNode))],
    );
    const inactiveId = randomUUID();
    const unskilledId = randomUUID();
    const otherClientTechId = randomUUID();
    technicianIds.push(
      firstTech.id,
      secondTech.id,
      clientTech.id,
      inactiveId,
      unskilledId,
      otherClientTechId,
    );
    const technician = {
      ...event,
      role: 'our_technician' as const,
      skills: [skill],
      cityCodes: ['tirana'],
      active: true,
    };
    await database.insert(technicianProjections).values([
      { ...technician, userId: firstTech.id },
      { ...technician, userId: secondTech.id },
      { ...technician, userId: clientTech.id, orgId: self, role: 'client_technician' },
      { ...technician, userId: otherClientTechId, orgId: managed, role: 'client_technician' },
      { ...technician, userId: inactiveId, active: false },
      { ...technician, userId: unskilledId, skills: ['plumbing'] },
    ]);
    await database.insert(shifts).values(
      [
        firstTech,
        secondTech,
        clientTech,
        { id: inactiveId, orgId: null },
        { id: unskilledId, orgId: null },
      ].flatMap(({ id, orgId }) =>
        Array.from({ length: 7 }, (_, day) => ({
          orgId,
          technicianId: id,
          cityCode: 'tirana',
          weekday: day + 1,
          startMinute: 0,
          endMinute: 1440,
        })),
      ),
    );

    const channel = await app.get(RabbitMqClient).createConfirmChannel();
    const { queue } = await channel.assertQueue('', { exclusive: true });
    await channel.assertExchange(eventExchange, 'topic', { durable: true });
    for (const type of [
      'WorkOrderCreated',
      'WorkOrderOpened',
      'WorkOrderAssigned',
      'WorkOrderAcknowledged',
      'WorkOrderStatusChanged',
      'WorkOrderClosed',
      'WorkOrderReopened',
      'WorkOrderConfirmed',
      'WorkOrderCancelled',
      protectionEventType,
    ]) {
      await channel.bindQueue(queue, eventExchange, type);
    }
    await app.listen(0, '127.0.0.1');
    const url = `${await app.getUrl()}/api/v1/work-orders`;

    async function request<T = unknown>(
      actor: Actor,
      path: string,
      method = 'GET',
      status = 200,
      body?: object,
      key?: string,
    ): Promise<T> {
      const response = await fetch(url + path, {
        method,
        headers: {
          Authorization: `Bearer ${actor.token}`,
          ...(body && { 'Content-Type': 'application/json' }),
          ...(key && { 'Idempotency-Key': key }),
        },
        body: body && JSON.stringify(body),
      });
      const value: unknown = await response.json();
      assert.equal(response.status, status, `${method} ${path} returned ${JSON.stringify(value)}`);
      return value as T;
    }

    function submitReport<T = unknown>(
      actor: Actor,
      itemId: string,
      title: string,
      status: number,
      priority = 'normal',
    ) {
      const key = randomUUID();
      const digest = createHash('sha256')
        .update(JSON.stringify([actor.id, actor.orgId, key]))
        .digest('hex');
      receiptKeys.push(`work-orders:report:${digest}`);
      return request<T>(
        actor,
        '',
        'POST',
        status,
        { itemId, title, priority, description: 'Test report' },
        key,
      );
    }

    async function report(actor: Actor, itemId: string, title: string, priority = 'normal') {
      const order = await submitReport<WorkOrderRecord>(actor, itemId, title, 201, priority);
      orderIds.push(order.id);
      return order;
    }

    const order = await report(reporter, managedItem, 'Outlet 100%_failed', 'urgent');
    const other = await report(resident, managedItem, 'Another outlet');
    const ownClientOrder = await report(selfAdmin, selfItem, 'Self-managed outlet');
    const path = `/${order.id}`;
    const assignedPath = `${path}/assignment`;
    const suggestedPath = `${path}/suggested-technicians`;
    const reopenPath = `${path}/reopen`;

    await request(resident, path, 'GET', 404);
    await request(selfAdmin, path, 'GET', 404);
    await request(selfAdmin, suggestedPath, 'GET', 404);
    await request(selfAdmin, assignedPath, 'PATCH', 404, { assigneeId: clientTech.id });
    assert.partialDeepStrictEqual(
      await request(
        managedAdmin,
        `?nodeId=${managedNode}&sortBy=priority&sortOrder=asc&page=2&pageSize=1`,
      ),
      {
        data: [{ id: order.id }],
        meta: { page: 2, pageSize: 1, total: 2, totalPages: 2 },
      },
    );
    assert.partialDeepStrictEqual(await request(reporter, `?nodeId=${managedNode}`), {
      data: [{ id: order.id }],
      meta: { total: 1 },
    });
    assert.partialDeepStrictEqual(
      await request(managedAdmin, `?nodeId=${managedNode}&reporterId=${resident.id}`),
      { data: [{ id: other.id }], meta: { total: 1 } },
    );
    assert.partialDeepStrictEqual(
      await request(reporter, `?nodeId=${managedNode}&reporterId=${resident.id}`),
      { data: [], meta: { total: 0 } },
    );
    await request(reporter, '?from=2026-02-02&to=2026-02-01', 'GET', 400);
    await request(reporter, '?from=2026-02-01T12Z', 'GET', 400);

    await request(managedAdmin, assignedPath, 'PATCH', 403, { assigneeId: clientTech.id });
    for (const assigneeId of [inactiveId, unskilledId, clientTech.id]) {
      assert.partialDeepStrictEqual(
        await request(dispatcher, assignedPath, 'PATCH', 422, { assigneeId }),
        { code: 'WORK_ORDER_TECHNICIAN_INELIGIBLE' },
      );
    }
    await request(selfAdmin, `/${ownClientOrder.id}/assignment`, 'PATCH', 422, {
      assigneeId: firstTech.id,
    });
    assert.partialDeepStrictEqual(
      await request(selfAdmin, `/${ownClientOrder.id}/assignment`, 'PATCH', 422, {
        assigneeId: otherClientTechId,
      }),
      { code: 'WORK_ORDER_TECHNICIAN_INELIGIBLE' },
    );
    assert.partialDeepStrictEqual(
      await request(selfAdmin, `/${ownClientOrder.id}/suggested-technicians`),
      [{ userId: clientTech.id, openJobs: 0 }],
    );
    await request(selfAdmin, `/${ownClientOrder.id}/assignment`, 'PATCH', 200, {
      assigneeId: clientTech.id,
    });
    assert.partialDeepStrictEqual(
      await request(dispatcher, assignedPath, 'PATCH', 200, { assigneeId: firstTech.id }),
      { status: 'assigned', assigneeId: firstTech.id },
    );
    const assignmentSort = `?nodeId=${managedNode}&sortBy=assignment&sortOrder=asc&pageSize=1`;
    assert.partialDeepStrictEqual(await request(dispatcher, assignmentSort), {
      data: [{ id: other.id, assigneeId: null }],
      meta: { page: 1, total: 2, totalPages: 2 },
    });
    assert.partialDeepStrictEqual(await request(dispatcher, `${assignmentSort}&page=2`), {
      data: [{ id: order.id, assigneeId: firstTech.id }],
      meta: { page: 2, total: 2, totalPages: 2 },
    });
    assert.partialDeepStrictEqual(await request(dispatcher, suggestedPath), [
      { userId: secondTech.id, openJobs: 0 },
      { userId: firstTech.id, openJobs: 1 },
    ]);
    assert.deepEqual(await redis.zrange(workloadKey, 0, -1, 'WITHSCORES'), [
      secondTech.id,
      '0',
      firstTech.id,
      '1',
    ]);

    const { date } = localTime(new Date(order.createdAt));
    const filters = new URLSearchParams({
      status: 'assigned',
      priority: 'urgent',
      category: skill,
      assigneeId: firstTech.id.toUpperCase(),
      nodeId: managedNode,
      from: date,
      to: date,
      search: '%_',
    });
    assert.partialDeepStrictEqual(await request(dispatcher, `?${filters}`), {
      data: [{ id: order.id }],
      meta: { total: 1 },
    });
    assert.partialDeepStrictEqual(await request(secondTech, `?nodeId=${managedNode}`), {
      data: [],
      meta: { total: 0 },
    });
    await request(secondTech, `${path}/acknowledge`, 'POST', 404);
    const [acknowledged, retry] = await Promise.all([
      request<WorkOrderRecord>(firstTech, `${path}/acknowledge`, 'POST'),
      request<WorkOrderRecord>(firstTech, `${path}/acknowledge`, 'POST'),
    ]);
    assert.ok(acknowledged.acknowledgedAt);
    assert.deepEqual(retry, acknowledged);
    const beforeInvalidTransition = await request(firstTech, path);
    assert.partialDeepStrictEqual(
      await request(firstTech, `${path}/status`, 'PATCH', 409, {
        status: 'done',
        workSummary: 'Replaced the damaged outlet.',
      }),
      { code: 'WORK_ORDER_INVALID_TRANSITION' },
    );
    assert.deepEqual(await request(firstTech, path), beforeInvalidTransition);
    async function moveThrough(actor: Actor, ...statuses: string[]) {
      for (const status of statuses) {
        assert.partialDeepStrictEqual(
          await request(actor, `${path}/status`, 'PATCH', 200, {
            status,
            ...(status === 'done' && { workSummary: 'Replaced the damaged outlet.' }),
          }),
          { status },
        );
      }
    }
    await moveThrough(firstTech, 'in_progress', 'done');
    assert.partialDeepStrictEqual(await request(reporter, path), { status: 'done', parts: [] });
    const idle = await request<{ openJobs: number }[]>(dispatcher, suggestedPath);
    assert.deepEqual(
      idle.map(({ openJobs }) => openJobs),
      [0, 0],
    );
    const reason = 'Outlet still trips';
    await request(reporter, reopenPath, 'POST', 400);
    await request(reporter, reopenPath, 'POST', 400, { reason: '   ' });
    await request(selfAdmin, reopenPath, 'POST', 404, { reason });
    assert.partialDeepStrictEqual(
      await request(reporter, reopenPath, 'POST', 200, {
        reason: ` ${reason} `,
      }),
      {
        status: 'reopened',
        assigneeId: null,
        acknowledgedAt: null,
      },
    );
    assert.partialDeepStrictEqual(await request(reporter, reopenPath, 'POST', 409, { reason }), {
      code: 'WORK_ORDER_INVALID_TRANSITION',
    });
    await request(dispatcher, assignedPath, 'PATCH', 200, { assigneeId: secondTech.id });
    await moveThrough(
      secondTech,
      'in_progress',
      'waiting_parts',
      'in_progress',
      'waiting_parts',
      'done',
    );
    assert.partialDeepStrictEqual(await request(managedAdmin, `${path}/confirm`, 'POST'), {
      status: 'confirmed',
    });
    await request(reporter, `${path}/cancel`, 'POST', 409, { reason: 'Duplicate' });
    await request(resident, `/${other.id}/cancel`, 'POST', 400, { reason: '   ' });
    await request(resident, `/${other.id}/cancel`, 'POST', 200, { reason: ' Duplicate report ' });
    assert.partialDeepStrictEqual(await request(managedAdmin, `/${other.id}`), {
      status: 'cancelled',
      history: [
        { action: 'reported' },
        { action: 'cancelled', reason: 'Duplicate report', actorId: resident.id },
      ],
    });

    const detail = await request<{ history: { action: string; toStatus: string }[] }>(
      managedAdmin,
      path,
    );
    assert.deepEqual(
      detail.history.map(({ action, toStatus }) => [action, toStatus]),
      [
        ['reported', 'reported'],
        ['assigned', 'assigned'],
        ['acknowledged', 'assigned'],
        ['status_changed', 'in_progress'],
        ['status_changed', 'done'],
        ['reopened', 'reopened'],
        ['assigned', 'assigned'],
        ['status_changed', 'in_progress'],
        ['status_changed', 'waiting_parts'],
        ['status_changed', 'in_progress'],
        ['status_changed', 'waiting_parts'],
        ['status_changed', 'done'],
        ['confirmed', 'confirmed'],
      ],
    );
    assert.partialDeepStrictEqual(
      detail.history.find(({ action }) => action === 'reopened'),
      {
        fromStatus: 'done',
        assigneeId: firstTech.id,
        actorId: reporter.id,
        reason,
      },
    );

    const events: EventEnvelope[] = [];
    const cancelledEvents: EventEnvelope[] = [];
    const protectionEvents: EventEnvelope[] = [];
    const cancelledProtectionEvents: EventEnvelope[] = [];
    const deadline = Date.now() + 8_000;
    while (
      events.at(-1)?.type !== 'WorkOrderConfirmed' ||
      cancelledEvents.at(-1)?.type !== 'WorkOrderClosed' ||
      protectionEvents.length < detail.history.length ||
      cancelledProtectionEvents.length < 2
    ) {
      assert.ok(Date.now() < deadline, 'Timed out waiting for work order events');
      const message = await channel.get(queue, { noAck: true });
      if (!message) {
        await delay(50);
        continue;
      }
      const event = decodeEvent(message.content);
      if (!isRecord(event.data)) continue;
      const protection = event.type === protectionEventType;
      if (event.data.workOrderId === order.id) {
        (protection ? protectionEvents : events).push(event);
      }
      if (event.data.workOrderId === other.id) {
        (protection ? cancelledProtectionEvents : cancelledEvents).push(event);
      }
    }
    assert.deepEqual(
      events.map(({ type }) => type),
      [
        'WorkOrderCreated',
        'WorkOrderOpened',
        'WorkOrderAssigned',
        'WorkOrderAcknowledged',
        'WorkOrderStatusChanged',
        'WorkOrderStatusChanged',
        'WorkOrderClosed',
        'WorkOrderReopened',
        'WorkOrderOpened',
        'WorkOrderAssigned',
        'WorkOrderStatusChanged',
        'WorkOrderStatusChanged',
        'WorkOrderStatusChanged',
        'WorkOrderStatusChanged',
        'WorkOrderStatusChanged',
        'WorkOrderClosed',
        'WorkOrderConfirmed',
      ],
    );
    assert.partialDeepStrictEqual(events.find(({ type }) => type === 'WorkOrderReopened')?.data, {
      fromStatus: 'done',
      status: 'reopened',
      assigneeId: null,
      previousAssigneeId: firstTech.id,
      reason,
    });
    for (const event of events.filter(
      ({ type }) => type === 'WorkOrderOpened' || type === 'WorkOrderClosed',
    )) {
      assert.deepEqual(event.data, {
        workOrderId: order.id,
        clientId: managed,
        nodeId: managedNode,
      });
    }
    assert.deepEqual(
      cancelledEvents.map(({ type }) => type),
      ['WorkOrderCreated', 'WorkOrderOpened', 'WorkOrderCancelled', 'WorkOrderClosed'],
    );
    assert.partialDeepStrictEqual(cancelledEvents[2].data, { reason: 'Duplicate report' });
    assert.deepEqual(cancelledEvents[3].data, {
      workOrderId: other.id,
      clientId: managed,
      nodeId: managedNode,
    });
    const protection = (workOrderId: string, revision: number, protectedState: boolean) => ({
      workOrderId,
      clientId: managed,
      nodeId: managedNode,
      revision,
      protected: protectedState,
    });
    assert.deepEqual(
      protectionEvents.map(({ version, data }) => ({ version, data })),
      detail.history.map(({ toStatus }, index) => ({
        version: 1,
        data: protection(order.id, index + 1, toStatus !== 'confirmed'),
      })),
    );
    assert.deepEqual(
      cancelledProtectionEvents.map(({ version, data }) => ({ version, data })),
      [true, false].map((state, index) => ({
        version: 1,
        data: protection(other.id, index + 1, state),
      })),
    );

    await context.test(
      'replays only the latest protection snapshot per work order twice',
      async () => {
        const { queue: replayQueue } = await channel.assertQueue('', { exclusive: true });
        await channel.bindQueue(replayQueue, eventExchange, '#');
        const clientIds: string[] = [managed, self];
        const readState = async () => {
          const tickets = await database
            .select()
            .from(workOrders)
            .where(inArray(workOrders.clientId, clientIds))
            .orderBy(workOrders.id);
          const history = await database
            .select()
            .from(workOrderStatusHistory)
            .where(
              inArray(
                workOrderStatusHistory.workOrderId,
                tickets.map(({ id }) => id),
              ),
            )
            .orderBy(workOrderStatusHistory.sequence);
          return { tickets, history };
        };
        const before = await readState();
        const expected = [
          protection(order.id, detail.history.length, false),
          protection(other.id, 2, false),
          { ...protection(ownClientOrder.id, 2, true), clientId: self, nodeId: selfNode },
        ];
        const replay = promisify(execFile);
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await replay(process.execPath, [join(__dirname, '../src/events-replay.js')], {
            timeout: 10_000,
          });
          const snapshots = new Map<string, unknown>();
          for (;;) {
            const message = await channel.get(replayQueue, { noAck: true });
            if (!message) break;
            const { data, type, version, producer } = decodeEvent(message.content);
            if (
              !isRecord(data) ||
              typeof data.clientId !== 'string' ||
              !clientIds.includes(data.clientId)
            )
              continue;

            assert.equal(type, protectionEventType);
            assert.equal(version, 1);
            assert.equal(producer, 'maintenance');
            const { workOrderId } = data;
            assert.ok(typeof workOrderId === 'string');
            assert.ok(!snapshots.has(workOrderId));
            snapshots.set(workOrderId, data);
          }
          assert.equal(snapshots.size, expected.length);
          for (const snapshot of expected)
            assert.deepEqual(snapshots.get(snapshot.workOrderId), snapshot);
          assert.deepEqual(await readState(), before);
        }
      },
    );

    await context.test(
      'allows assisted reports only for platform admins and dispatchers on managed clients',
      async () => {
        const platformAdmin = await sign('platform_admin');
        for (const actor of [platformAdmin, dispatcher]) {
          assert.partialDeepStrictEqual(await report(actor, managedItem, 'Assisted report'), {
            clientId: managed,
            reporterId: actor.id,
            team: 'platform',
          });
          assert.partialDeepStrictEqual(
            await submitReport(actor, selfItem, 'Assisted report', 404),
            { code: 'ITEM_NOT_FOUND' },
          );
        }
        for (const actor of [firstTech, selfAdmin]) {
          assert.partialDeepStrictEqual(
            await submitReport(actor, managedItem, 'Assisted report', 404),
            { code: 'ITEM_NOT_FOUND' },
          );
        }
      },
    );
    await channel.close();
  },
);
