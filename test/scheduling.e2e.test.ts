import { and, eq, inArray, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Database } from '../src/database/database';
import { clientTeamProjections, technicianProjections } from '../src/database/maintenance-schema';
import {
  scheduleSettings,
  workOrderDispatchQueue,
  type Shift,
} from '../src/database/schedule-schema';
import {
  slaRules,
  workOrderEvents,
  workOrders,
  workOrderStatusHistory,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceConsumer } from '../src/projections/maintenance-consumer';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import type {
  ClientTeamSnapshotEvent,
  PlatformTeamMemberSnapshotEvent,
} from '../src/projections/team-events';
import { WorkOrderDispatch } from '../src/scheduling/work-order-dispatch';
import type { EventSubscription } from '../src/shared/event-subscription';
import { WorkOrderEvents } from '../src/work-orders/work-order-events';
import { migrateTestDatabase } from './database-migrations';
import {
  clearReportingClients,
  reportingClient,
  reportingMember,
  reportingNode,
  seedReportingClient,
} from './reporting-projections';

const date = '2030-01-07';
const midnight = new Date('2030-01-06T23:00:00Z');
const opening = new Date('2030-01-07T05:00:00Z');

test(
  'projects the team and coordinates local shifts, substitutes and offers',
  {
    skip: process.env.E2E_USE_SERVICES !== 'true',
    timeout: 30_000,
  },
  async (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: midnight });
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const app = await createApp({ logger: false });
    const database = app.get(Database).client;
    const dispatch = app.get(WorkOrderDispatch);
    const consumer = app.get(MaintenanceConsumer);
    context.mock.method(consumer, 'onModuleInit', () => {});
    context.mock.method(dispatch, 'onApplicationBootstrap', () => {});
    context.mock.method(app.get(WorkOrderEvents), 'onApplicationBootstrap', () => {});
    const { subscriptions } = consumer as unknown as { subscriptions: EventSubscription[] };
    const orgId = randomUUID();
    const otherOrgId = randomUUID();
    const managedId = randomUUID();
    const clients = [orgId, managedId, otherOrgId];
    const technicianIds: string[] = [];
    const orderIds: string[] = [];
    context.after(async () => {
      try {
        if (orderIds.length) {
          await database
            .delete(workOrderEvents)
            .where(inArray(sql<string>`${workOrderEvents.data}->>'workOrderId'`, orderIds));
          await database
            .delete(workOrderStatusHistory)
            .where(inArray(workOrderStatusHistory.workOrderId, orderIds));
          await database.delete(workOrders).where(inArray(workOrders.id, orderIds));
        }
        if (technicianIds.length)
          await database
            .delete(technicianProjections)
            .where(inArray(technicianProjections.userId, technicianIds));
        await database.delete(scheduleSettings).where(inArray(scheduleSettings.orgId, clients));
        await database
          .delete(clientTeamProjections)
          .where(inArray(clientTeamProjections.orgId, clients));
        await clearReportingClients(database, clients);
      } finally {
        await app.close();
      }
    });
    await migrateTestDatabase(database);
    await database.insert(slaRules).values({ priority: 'normal', hours: 48 }).onConflictDoNothing();

    const sign = async (role: string, orgId: string | null = null) => {
      const id = randomUUID();
      return {
        id,
        token: await new SignJWT({ roles: [role], orgId })
          .setProtectedHeader({ alg: 'RS256' })
          .setSubject(id)
          .setExpirationTime('7d')
          .sign(privateKey),
      };
    };
    const dispatcher = await sign('dispatcher');
    const admin = await sign('client_admin', orgId);
    const supervisor = await sign('client_technician', orgId);
    const foreign = await sign('client_admin', otherOrgId);
    const managed = await sign('client_admin', managedId);
    const platformTechnician = await sign('our_technician');
    const assigned = randomUUID();
    const replacement = randomUUID();
    const outside = randomUUID();
    const platform = platformTechnician.id;
    technicianIds.push(supervisor.id, assigned, replacement, outside, platform);
    const selfSite = randomUUID();
    const managedSite = randomUUID();
    const node = (id: string) => [{ id, name: 'Stairwell', type: 'location' as const }];
    const selfNode = randomUUID();
    const managedNode = randomUUID();
    const self = reportingClient(
      orgId,
      'self',
      [
        reportingMember(admin.id, 'client_admin'),
        ...[supervisor.id, assigned, replacement].map((id) =>
          reportingMember(id, 'client_technician'),
        ),
      ],
      selfSite,
    );
    const managedClient = reportingClient(
      managedId,
      'managed',
      [reportingMember(managed.id, 'client_admin')],
      managedSite,
    );
    managedClient.plan.hours = [
      { isoWeekday: 1, opensAt: '06:00:00', closesAt: '18:00:00', timeZone: 'Europe/Tirane' },
    ];
    const projections = app.get(MaintenanceProjections);
    await seedReportingClient(projections, self, [reportingNode(orgId, selfSite, node(selfNode))]);
    await seedReportingClient(projections, managedClient, [
      reportingNode(managedId, managedSite, node(managedNode)),
    ]);
    await seedReportingClient(
      projections,
      reportingClient(
        otherOrgId,
        'self',
        [reportingMember(foreign.id, 'client_admin')],
        randomUUID(),
      ),
      [],
    );

    const deliver = (type: string, data: object) => {
      const subscription = subscriptions.find((subscription) => subscription.type === type);
      assert.ok(subscription);
      return subscription.handle({
        type,
        data,
        eventId: randomUUID(),
        version: 1,
        occurredAt: new Date().toISOString(),
        producer: 'identity',
      });
    };
    const member = (
      userId: string,
      options: Partial<ClientTeamSnapshotEvent['members'][number]> = {},
    ): ClientTeamSnapshotEvent['members'][number] => ({
      userId,
      role: 'client_technician',
      status: 'active',
      active: true,
      unitIds: [],
      skills: ['electrical'],
      cityCodes: ['tirana'],
      allSkills: false,
      permissions: [],
      ...options,
    });
    const team: ClientTeamSnapshotEvent = {
      orgId,
      membershipRevision: 1,
      mode: 'self',
      active: true,
      members: [
        member(assigned),
        member(replacement, { allSkills: true, skills: [] }),
        member(supervisor.id, { permissions: ['manage_maintenance'] }),
      ],
      siteCities: [{ ref: selfSite, cityCode: 'tirana' }],
    };
    await deliver('ClientTeamSnapshot', team);
    const platformMember: PlatformTeamMemberSnapshotEvent = {
      ...member(platform, { allSkills: true, skills: [] }),
      orgId: null,
      role: 'our_technician',
      membershipRevision: 1,
    };
    await deliver('PlatformTeamMemberSnapshot', platformMember);
    await deliver('PlatformTeamMemberSnapshot', {
      ...platformMember,
      userId: outside,
      cityCodes: ['durres'],
    });
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api/v1';
    const request = async <T>(
      actor: { token: string },
      path: string,
      status = 200,
      method = 'GET',
      body?: object,
    ) => {
      const response = await fetch(base + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + actor.token,
          'Idempotency-Key': randomUUID(),
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
      const value = response.status === 204 ? undefined : await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value as T;
    };
    type Rota = {
      occurrences: (Shift & { available: boolean; replacementId: string | null })[];
      templates: { startMinute: number }[];
    };
    const schedules = '/schedules';
    const shift = {
      cityCode: 'tirana',
      weekday: 1,
      startMinute: 0,
      endMinute: 360,
      technicianId: assigned,
    };
    const addShift = (actor: { token: string }, input: typeof shift, status = 204) =>
      request(actor, schedules + '/shifts', status, 'POST', input);
    const monday = schedules + '?weekStart=' + date;
    const absence = (id: string) => schedules + '/absences/' + id + '/' + date;

    await request(managed, monday, 403);
    await addShift(supervisor, { ...shift, technicianId: platform }, 403);
    await addShift(supervisor, shift);
    await addShift(supervisor, { ...shift, technicianId: supervisor.id });
    await addShift(supervisor, { ...shift, startMinute: 180 }, 409);
    await addShift(dispatcher, {
      ...shift,
      technicianId: platform,
      startMinute: 360,
      endMinute: 720,
    });
    const initial = await request<Rota>(supervisor, monday);
    assert.deepEqual(
      initial.templates.map(({ startMinute }) => startMinute),
      [0, 360, 720, 1080],
    );
    const original = initial.occurrences.find(({ technicianId }) => technicianId === assigned);
    assert.ok(original);
    const substitute = schedules + '/shifts/' + original.id + '/substitutions/' + date;
    await request(foreign, substitute, 404, 'PUT', { technicianId: replacement });
    await request(supervisor, absence(replacement), 204, 'PUT');
    const unavailable = await request<{ code: string }>(supervisor, substitute, 409, 'PUT', {
      technicianId: replacement,
    });
    assert.equal(unavailable.code, 'SHIFT_SUBSTITUTE_UNAVAILABLE');
    await request(supervisor, absence(replacement), 204, 'DELETE');
    await request(supervisor, absence(assigned), 204, 'PUT');
    assert.equal(
      (await request<Rota>(supervisor, monday)).occurrences.find(({ id }) => id === original.id)
        ?.available,
      false,
    );
    await request(supervisor, substitute, 204, 'PUT', { technicianId: replacement });
    assert.equal(
      (await request<Rota>(supervisor, monday)).occurrences.find(({ id }) => id === original.id)
        ?.replacementId,
      replacement,
    );
    assert.equal(
      (await request<Rota>(supervisor, schedules + '?weekStart=2030-01-14')).occurrences.find(
        ({ id }) => id === original.id,
      )?.replacementId,
      null,
    );
    await request(supervisor, schedules + '/settings', 204, 'PATCH', { notifyAllQualified: true });
    await request(dispatcher, schedules + '/settings', 403, 'PATCH', { notifyAllQualified: true });

    const report = async (actor: { token: string }, nodeId: string) => {
      const order = await request<{ id: string }>(actor, '/work-orders', 201, 'POST', {
        nodeId,
        category: 'electrical',
        title: 'Hallway lights failed',
        description: 'Both stairwell lights are out.',
        priority: 'normal',
      });
      orderIds.push(order.id);
      return '/work-orders/' + order.id;
    };
    const recipients = async (id: string) => {
      const [event] = await database
        .select()
        .from(workOrderEvents)
        .where(
          and(
            eq(workOrderEvents.type, 'WorkOrderOffered'),
            eq(sql<string>`${workOrderEvents.data}->>'workOrderId'`, id),
          ),
        );
      assert.ok(event?.data && 'recipientIds' in event.data);
      return event.data.recipientIds.sort();
    };
    const suggestions = (actor: { token: string }, job: string) =>
      request<{ userId: string }[]>(actor, job + '/suggested-technicians');
    const notices = (actor: { token: string }) =>
      request<{ id: string; outcome: string }[]>(actor, '/work-orders/dispatch-notices');
    const selfJob = await report(admin, selfNode);
    await database.update(workOrders).set({ siteRef: null }).where(eq(workOrders.id, orderIds[0]));
    assert.deepEqual(
      (await suggestions(supervisor, selfJob)).map(({ userId }) => userId).sort(),
      [replacement, supervisor.id].sort(),
    );
    assert.equal(await dispatch.dispatchNext(midnight), true);
    assert.deepEqual(await recipients(orderIds[0]), [replacement, supervisor.id].sort());
    assert.deepEqual(
      (await notices(supervisor)).map(({ id, outcome }) => ({ id, outcome })),
      [{ id: orderIds[0], outcome: 'offered' }],
    );
    assert.deepEqual(await notices(foreign), []);
    await request(supervisor, selfJob + '/assignment', 200, 'PATCH', { assigneeId: replacement });

    const managedJob = await report(managed, managedNode);
    assert.deepEqual(await suggestions(dispatcher, managedJob), []);
    await request(dispatcher, managedJob + '/assignment', 422, 'PATCH', { assigneeId: platform });
    const [queued] = await database
      .select()
      .from(workOrderDispatchQueue)
      .where(eq(workOrderDispatchQueue.workOrderId, orderIds[1]));
    assert.equal(queued.readyAt.toISOString(), opening.toISOString());
    assert.equal(await dispatch.dispatchNext(midnight), false);
    context.mock.timers.setTime(opening.getTime());
    assert.equal(await dispatch.dispatchNext(opening), true);
    assert.deepEqual(await recipients(orderIds[1]), [platform]);
    assert.deepEqual(
      (await notices(platformTechnician)).map(({ id, outcome }) => ({ id, outcome })),
      [{ id: orderIds[1], outcome: 'offered' }],
    );
    assert.deepEqual(
      (await suggestions(dispatcher, managedJob)).map(({ userId }) => userId),
      [platform],
    );
    await request(dispatcher, managedJob + '/assignment', 200, 'PATCH', { assigneeId: platform });

    await request(dispatcher, absence(platform), 204, 'PUT');
    await report(managed, managedNode);
    assert.equal(await dispatch.dispatchNext(opening), true);
    const [escalation] = await database
      .select()
      .from(workOrderEvents)
      .where(
        and(
          eq(workOrderEvents.type, 'WorkOrderCoverageEscalated'),
          eq(sql<string>`${workOrderEvents.data}->>'workOrderId'`, orderIds[2]),
        ),
      );
    assert.ok(escalation?.data && 'reason' in escalation.data);
    assert.equal(escalation.data.reason, 'uncovered_shift');
    assert.deepEqual(
      (await notices(dispatcher)).map(({ id, outcome }) => ({ id, outcome })),
      [{ id: orderIds[2], outcome: 'uncovered_shift' }],
    );

    await deliver('ClientAccessSnapshot', { ...self.access, membershipRevision: 2 });
    await deliver('ClientTeamSnapshot', {
      ...team,
      membershipRevision: 2,
      members: team.members.map((row) => ({ ...row, permissions: [] })),
    });
    await deliver('ClientTeamSnapshot', team);
    await request(supervisor, monday, 403);
    await request(supervisor, selfJob + '/assignment', 404, 'PATCH', { assigneeId: replacement });
  },
);
