import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database } from '../src/database/database';
import {
  platformAccessProjections,
  technicianProjections,
} from '../src/database/maintenance-schema';
import { shifts } from '../src/database/schedule-schema';
import {
  workOrderEvents,
  workOrderLogs,
  workOrders,
  workOrderStatusHistory,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import { WorkOrderDispatch } from '../src/scheduling/work-order-dispatch';
import { decodeEvent, eventExchange } from '../src/shared/event';
import { RabbitMqClient } from '../src/shared/rabbitmq-client';
import { migrateTestDatabase } from './database-migrations';
import {
  clearReportingClients,
  reportingClient,
  reportingMember,
  seedPlatformAccess,
  seedReportingClient,
} from './reporting-projections';

type Actor = { id: string; token: string };
type Message = { id: string; authorId: string; text: string; createdAt: string };
type MessagePage = {
  data: Message[];
  meta: { page: number; pageSize: number; total: number; totalPages: number };
};

test(
  'deduplicates replies and keeps the thread private through reassignment and reopening',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 25_000 },
  async (context) => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const app = await createApp({ logger: false });
    context.mock.method(app.get(WorkOrderDispatch), 'onApplicationBootstrap', () => {});
    const database = app.get(Database).client;
    const clientId = randomUUID();
    const siteRef = randomUUID();
    const nodeId = randomUUID();
    const id = randomUUID();
    const sign = async (role: string, orgId: string | null = clientId): Promise<Actor> => {
      const id = randomUUID();
      const token = await new SignJWT({ roles: [role], orgId, unitIds: [] })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(id)
        .setExpirationTime('5m')
        .sign(privateKey);
      return { id, token };
    };
    const reporter = await sign('client_user');
    const resident = await sign('client_user');
    const admin = await sign('client_admin');
    const inactiveAdmin = await sign('client_admin');
    const original = await sign('client_technician');
    const replacement = await sign('client_technician');
    const foreignClientId = randomUUID();
    const foreignAdmin = await sign('client_admin', foreignClientId);
    const staff = await sign('platform_admin', null);
    const outbox = eq(sql<string>`${workOrderEvents.data}->>'workOrderId'`, id);
    let migrated = false;
    context.after(async () => {
      try {
        if (!migrated) return;
        await database
          .delete(workOrderEvents)
          .where(
            or(
              outbox,
              and(
                eq(workOrderEvents.type, 'AuditRecorded'),
                or(
                  inArray(sql<string>`${workOrderEvents.data}->>'clientId'`, [
                    clientId,
                    foreignClientId,
                  ]),
                  eq(sql<string>`${workOrderEvents.data}->>'actor'`, staff.id),
                ),
              ),
            ),
          );
        await database.delete(workOrderLogs).where(eq(workOrderLogs.workOrderId, id));
        await database
          .delete(workOrderStatusHistory)
          .where(eq(workOrderStatusHistory.workOrderId, id));
        await database.delete(workOrders).where(eq(workOrders.id, id));
        await database
          .delete(technicianProjections)
          .where(eq(technicianProjections.userId, replacement.id));
        await database
          .delete(platformAccessProjections)
          .where(eq(platformAccessProjections.userId, staff.id));
        await clearReportingClients(database, [clientId, foreignClientId]);
      } finally {
        await app.close();
      }
    });

    await migrateTestDatabase(database);
    migrated = true;
    await seedPlatformAccess(database, [[staff.id, 'platform_admin']]);
    const projections = app.get(MaintenanceProjections);
    await projections.saveClientAccess(
      reportingClient(
        foreignClientId,
        'self',
        [reportingMember(foreignAdmin.id, 'client_admin')],
        randomUUID(),
      ).access,
    );
    await seedReportingClient(
      projections,
      reportingClient(
        clientId,
        'self',
        [
          reportingMember(reporter.id, 'client_user'),
          reportingMember(resident.id, 'client_user'),
          reportingMember(admin.id, 'client_admin'),
          {
            ...reportingMember(inactiveAdmin.id, 'client_admin'),
            active: false,
            status: 'deactivated',
          },
          reportingMember(original.id, 'client_technician'),
          reportingMember(replacement.id, 'client_technician'),
        ],
        siteRef,
      ),
      [],
    );
    await database.insert(technicianProjections).values({
      userId: replacement.id,
      orgId: clientId,
      role: 'client_technician',
      active: true,
      skills: ['electrical'],
      cityCodes: ['tirana'],
      occurredAt: new Date(),
      eventId: randomUUID(),
    });
    await database.insert(shifts).values(
      Array.from({ length: 7 }, (_, index) => ({
        orgId: clientId,
        cityCode: 'tirana',
        technicianId: replacement.id,
        weekday: index + 1,
        startMinute: 0,
        endMinute: 1440,
      })),
    );
    await database.insert(workOrders).values({
      id,
      clientId,
      siteRef,
      nodeId,
      number: `WO-${id}`,
      title: 'Broken stairwell light',
      description: 'The stairwell light is out.',
      category: 'electrical',
      priority: 'normal',
      status: 'assigned',
      reporterId: reporter.id,
      assigneeId: original.id,
      team: 'client',
      dueAt: new Date(),
      locationPath: [],
      source: 'manual',
    });

    const channel = await app.get(RabbitMqClient).createConfirmChannel();
    const { queue } = await channel.assertQueue('', { exclusive: true });
    await channel.assertExchange(eventExchange, 'topic', { durable: true });
    await channel.bindQueue(queue, eventExchange, 'WorkOrderMessagePosted');
    const { queue: auditQueue } = await channel.assertQueue('', { exclusive: true });
    await channel.bindQueue(auditQueue, eventExchange, 'AuditRecorded');
    await app.listen(0, '127.0.0.1');
    const base = `${await app.getUrl()}/api/v1/work-orders/${id}`;
    const request = async <T = unknown>(
      actor: Actor,
      path: string,
      status = 200,
      method = 'GET',
      body?: object,
    ) => {
      const response = await fetch(base + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + actor.token,
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
      const result: unknown = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result as T;
    };
    const post = (actor: Actor, input: { clientMessageId: string; text: string }, status = 201) =>
      request<Message>(actor, '/messages', status, 'POST', input);

    const firstInput = {
      clientMessageId: randomUUID(),
      text: '  Drita ende nuk punon.\nPlease check.  ',
    };
    assert.partialDeepStrictEqual(await request<MessagePage>(reporter, '/messages'), {
      data: [],
      meta: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
    });
    for (const text of ['   ', '<b>Message</b>', 'Control\u0000character', 'a'.repeat(2001)]) {
      await post(reporter, { ...firstInput, text }, 400);
    }
    await post(reporter, { ...firstInput, clientMessageId: 'missing-id' }, 400);
    await request(reporter, '/messages?page=0', 400);

    const first = await post(reporter, firstInput);
    assert.equal(first.text, firstInput.text.trim());
    const replyInput = { clientMessageId: firstInput.clientMessageId, text: 'I will check it.' };
    const [reply, retry] = await Promise.all([
      post(original, replyInput),
      post(original, replyInput),
    ]);
    assert.notEqual(first.id, reply.id);
    assert.deepEqual(retry, reply);
    assert.partialDeepStrictEqual(
      await post(original, { ...replyInput, text: 'Changed reply' }, 409),
      {
        code: 'WORK_ORDER_MESSAGE_ID_REUSED',
      },
    );
    await request(original, '/logs', 201, 'POST', { minutes: 15, note: 'Internal work note' });

    const firstPage = await request<MessagePage>(admin, '/messages?pageSize=1');
    assert.deepEqual(firstPage, {
      data: [reply],
      meta: { page: 1, pageSize: 1, total: 2, totalPages: 2 },
    });
    assert.deepEqual((await request<MessagePage>(reporter, '/messages?page=2&pageSize=1')).data, [
      first,
    ]);
    for (const actor of [resident, foreignAdmin, staff]) {
      await request(actor, '/messages', 404);
      await post(actor, { clientMessageId: randomUUID(), text: 'Not a participant' }, 404);
    }
    assert.partialDeepStrictEqual(await request(inactiveAdmin, '/messages', 403), {
      code: 'MEMBERSHIP_REQUIRED',
    });
    await post(inactiveAdmin, { clientMessageId: randomUUID(), text: 'Not a participant' }, 403);

    await request(admin, '/assignment', 200, 'PATCH', { assigneeId: replacement.id });
    await request(original, '/messages', 404);
    await post(original, replyInput, 404);
    assert.deepEqual((await request<MessagePage>(replacement, '/messages')).data, [reply, first]);
    const update = await post(admin, {
      clientMessageId: randomUUID(),
      text: 'The new technician is assigned.',
    });
    await request(replacement, '/status', 200, 'PATCH', { status: 'in_progress' });
    await request(replacement, '/status', 200, 'PATCH', {
      status: 'done',
      workSummary: 'Replaced the light.',
    });
    await request(reporter, '/reopen', 200, 'POST', { reason: 'The light went out again.' });
    await request(replacement, '/messages', 404);
    assert.deepEqual((await request<MessagePage>(reporter, '/messages')).data, [
      update,
      reply,
      first,
    ]);
    await request(admin, '/assignment', 200, 'PATCH', { assigneeId: replacement.id });
    assert.deepEqual((await request<MessagePage>(replacement, '/messages')).data, [
      update,
      reply,
      first,
    ]);

    const deadline = Date.now() + 7_000;
    const pending = and(outbox, eq(workOrderEvents.type, 'WorkOrderMessagePosted'));
    while (
      (await database.select({ id: workOrderEvents.eventId }).from(workOrderEvents).where(pending))
        .length
    ) {
      assert.ok(Date.now() < deadline, 'Message events were not published');
      await delay(25);
    }
    for (const [message, assignee] of [
      [first, original],
      [reply, original],
      [update, replacement],
    ] as const) {
      const delivery = await channel.get(queue, { noAck: true });
      assert.ok(delivery);
      const event = decodeEvent(delivery.content);
      assert.equal(event.type, 'WorkOrderMessagePosted');
      assert.equal(event.version, 1);
      assert.equal(event.occurredAt, message.createdAt);
      assert.deepEqual(event.data, {
        workOrderId: id,
        clientId,
        nodeId,
        messageId: message.id,
        authorId: message.authorId,
        participantIds: [reporter.id, assignee.id, admin.id],
      });
    }
    assert.equal(await channel.get(queue, { noAck: true }), false);
    const messageAudits: unknown[] = [];
    while (true) {
      const delivery = await channel.get(auditQueue, { noAck: true });
      if (!delivery) {
        if (messageAudits.length >= 3) break;
        assert.ok(Date.now() < deadline, 'Message audits were not published');
        await delay(25);
        continue;
      }
      const event = decodeEvent(delivery.content);
      const data = event.data as { clientId?: string; action?: string; outcome?: string };
      if (
        data.clientId === clientId &&
        data.action === 'work_order.post_message' &&
        data.outcome === 'succeeded'
      ) {
        assert.equal(event.version, 1);
        assert.doesNotMatch(JSON.stringify(data), /Please check|I will check|new technician/);
        messageAudits.push(data);
      }
    }
    assert.equal(messageAudits.length, 3);
    await channel.close();
  },
);
