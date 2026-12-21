import { and, eq, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Database } from '../src/database/database';
import { workOrderDispatchQueue, type Shift } from '../src/database/schedule-schema';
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
import { isolateTestDatabase, migrateTestDatabase } from './database-migrations';
import {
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
    const closeDatabase = await isolateTestDatabase();
    const app = await createApp({ logger: false }).catch(async (error: unknown) => {
      await closeDatabase();
      throw error;
    });
    context.after(async () => {
      try {
        await app.close();
      } finally {
        await closeDatabase();
      }
    });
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
    const orderIds: string[] = [];
    await migrateTestDatabase(database);
    await database
      .insert(slaRules)
      .values([
        { priority: 'normal', hours: 48 },
        { priority: 'urgent', hours: 2 },
      ])
      .onConflictDoNothing();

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
    const originalTechnician = await sign('client_technician', orgId);
    const substituteTechnician = await sign('client_technician', orgId);
    const foreignTechnician = await sign('client_technician', otherOrgId);
    const assigned = originalTechnician.id;
    const replacement = substituteTechnician.id;
    const outside = randomUUID();
    const platform = platformTechnician.id;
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
        [
          reportingMember(foreign.id, 'client_admin'),
          reportingMember(foreignTechnician.id, 'client_technician'),
        ],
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
      userId: dispatcher.id,
      role: 'dispatcher',
    });
    await deliver('PlatformTeamMemberSnapshot', {
      ...platformMember,
      userId: outside,
      cityCodes: ['durres'],
    });
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api/v1';
    const send = (actor: { token: string }, path: string, method = 'GET', body?: object) =>
      fetch(base + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + actor.token,
          'Idempotency-Key': randomUUID(),
          ...(body && { 'Content-Type': 'application/json' }),
        },
        body: body && JSON.stringify(body),
      });
    const request = async <T>(
      actor: { token: string },
      path: string,
      status = 200,
      method = 'GET',
      body?: object,
    ) => {
      const response = await send(actor, path, method, body);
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

    const report = async (
      actor: { token: string },
      nodeId: string,
      priority: 'normal' | 'urgent' = 'normal',
    ) => {
      const order = await request<{ id: string }>(actor, '/work-orders', 201, 'POST', {
        nodeId,
        category: 'electrical',
        title: 'Hallway lights failed',
        description: 'Both stairwell lights are out.',
        priority,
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

    const history = (id: string) =>
      database
        .select()
        .from(workOrderStatusHistory)
        .where(eq(workOrderStatusHistory.workOrderId, id))
        .orderBy(workOrderStatusHistory.sequence);
    const events = (id: string, type: typeof workOrderEvents.$inferSelect.type) =>
      database
        .select()
        .from(workOrderEvents)
        .where(
          and(
            eq(workOrderEvents.type, type),
            eq(sql<string>`${workOrderEvents.data}->>'workOrderId'`, id),
          ),
        )
        .orderBy(workOrderEvents.sequence);
    const dispatchRow = async (id: string) =>
      (
        await database
          .select()
          .from(workOrderDispatchQueue)
          .where(eq(workOrderDispatchQueue.workOrderId, id))
      )[0];
    const offers = (actor: { token: string }) =>
      request<{ id: string }[]>(actor, '/work-orders/offers');

    await context.test(
      'claims once, picks up a substitute after an absence, and claims a reopened job',
      async () => {
        context.mock.timers.setTime(midnight.getTime());
        await request(supervisor, substitute, 204, 'DELETE');
        await request(supervisor, absence(assigned), 204, 'DELETE');
        const job = await report(admin, selfNode, 'urgent');
        const id = orderIds[orderIds.length - 1];
        assert.deepEqual(await offers(originalTechnician), []);
        assert.equal(await dispatch.dispatchNext(midnight), true);
        const [offer] = await offers(originalTechnician);
        assert.equal(offer.id, id);
        assert.deepEqual(Object.keys(offer).sort(), [
          'category',
          'id',
          'number',
          'priority',
          'title',
        ]);
        assert.deepEqual(await offers(substituteTechnician), []);
        assert.deepEqual(await offers(foreignTechnician), []);
        await request(foreignTechnician, job + '/claim', 404, 'POST');

        await request(supervisor, absence(assigned), 204, 'PUT');
        assert.deepEqual(await offers(originalTechnician), []);
        await request(originalTechnician, job + '/claim', 422, 'POST');
        await request(supervisor, substitute, 204, 'PUT', { technicianId: replacement });
        assert.equal((await offers(substituteTechnician))[0]?.id, id);

        const contenders = [supervisor, substituteTechnician];
        const claims = await Promise.all(
          contenders.map((actor) => send(actor, job + '/claim', 'POST')),
        );
        assert.deepEqual(claims.map(({ status }) => status).sort(), [200, 409]);
        const winnerIndex = claims.findIndex(({ status }) => status === 200);
        const winner = contenders[winnerIndex];
        const other = contenders[1 - winnerIndex];
        assert.partialDeepStrictEqual(await claims[winnerIndex].json(), {
          status: 'assigned',
          assigneeId: winner.id,
          acknowledgedAt: midnight.toISOString(),
        });
        assert.partialDeepStrictEqual(await claims[1 - winnerIndex].json(), {
          code: 'WORK_ORDER_OFFER_UNAVAILABLE',
        });
        assert.deepEqual(await offers(other), []);
        assert.equal((await dispatchRow(id)).urgentCheckAt, null);
        await request(winner, job + '/acknowledge', 200, 'POST');
        assert.deepEqual(
          (await history(id)).map(({ action }) => action),
          ['reported', 'assigned', 'acknowledged'],
        );
        assert.equal((await events(id, 'WorkOrderAssigned')).length, 1);
        assert.equal((await events(id, 'WorkOrderAcknowledged')).length, 1);
        const audits = await database
          .select({ data: workOrderEvents.data })
          .from(workOrderEvents)
          .where(
            and(
              eq(workOrderEvents.type, 'AuditRecorded'),
              eq(sql<string>`${workOrderEvents.data}->>'action'`, 'work_order.claimed'),
              eq(sql<string>`${workOrderEvents.data}->'target'->>'id'`, id),
            ),
          );
        const successful = audits.filter(
          ({ data }) => 'outcome' in data && data.outcome === 'succeeded',
        );
        assert.equal(successful.length, 1);
        assert.partialDeepStrictEqual(successful[0].data, {
          actor: winner.id,
          clientId: orgId,
          outcome: 'succeeded',
        });
        assert.ok(
          audits.some(
            ({ data }) => 'outcome' in data && data.actor === other.id && data.outcome === 'failed',
          ),
        );

        const eta = {
          status: 'en_route',
          etaMinMinutes: 60,
          etaMaxMinutes: 180,
          note: 'Bringing a replacement fitting.',
        };
        await request(winner, job + '/status', 400, 'PATCH', { ...eta, etaMaxMinutes: 30 });
        await request(winner, job + '/status', 200, 'PATCH', eta);
        await request(winner, job + '/status', 200, 'PATCH', { status: 'in_progress' });
        await request(winner, job + '/status', 400, 'PATCH', { status: 'done' });
        const workSummary = 'Replaced the fitting and tested the lights.';
        await request(winner, job + '/status', 200, 'PATCH', { status: 'done', workSummary });
        const detail = await request<{ history: (typeof workOrderStatusHistory.$inferSelect)[] }>(
          admin,
          job,
        );
        assert.partialDeepStrictEqual(
          detail.history.find(({ toStatus }) => toStatus === 'en_route'),
          {
            etaMinMinutes: 60,
            etaMaxMinutes: 180,
            note: eta.note,
          },
        );
        assert.equal(
          detail.history.find(({ toStatus }) => toStatus === 'done')?.workSummary,
          workSummary,
        );

        await request(admin, job + '/reopen', 200, 'POST', {
          reason: 'The lights stopped working again.',
        });
        assert.deepEqual(await offers(other), []);
        assert.equal(await dispatch.dispatchNext(midnight), true);
        assert.equal((await offers(other))[0]?.id, id);
        await request(other, job + '/claim', 200, 'POST');
        const assignments = await events(id, 'WorkOrderAssigned');
        assert.equal(assignments.length, 2);
        assert.partialDeepStrictEqual(assignments[1].data, {
          reporterId: admin.id,
          clientId: orgId,
          previousAssigneeId: winner.id,
          assigneeId: other.id,
          occurredAt: midnight.toISOString(),
          fromStatus: 'reopened',
        });
        assert.equal((await events(id, 'WorkOrderAcknowledged')).length, 2);
      },
    );

    await context.test(
      'escalates once per cycle after ten paid minutes, skipping a closure',
      async () => {
        context.mock.timers.setTime(opening.getTime());
        await request(dispatcher, absence(platform), 204, 'DELETE');
        await projections.saveClientAccess({ ...managedClient.access, membershipRevision: 2 });
        await projections.saveClientPlan({
          ...managedClient.plan,
          membershipRevision: 2,
          hours: [
            { isoWeekday: 1, opensAt: '06:00:00', closesAt: '06:05:00', timeZone: 'Europe/Tirane' },
            { isoWeekday: 1, opensAt: '06:20:00', closesAt: '18:00:00', timeZone: 'Europe/Tirane' },
          ],
        });
        const job = await report(managed, managedNode, 'urgent');
        const id = orderIds[orderIds.length - 1];
        assert.equal(await dispatch.dispatchNext(opening), true);
        const deadline = new Date(opening.getTime() + 25 * 60_000);
        assert.equal((await dispatchRow(id)).urgentCheckAt?.toISOString(), deadline.toISOString());
        assert.equal(await dispatch.dispatchNext(new Date(opening.getTime() + 10 * 60_000)), false);
        assert.equal(await dispatch.dispatchNext(new Date(deadline.getTime() - 1)), false);
        await Promise.all([dispatch.dispatchNext(deadline), dispatch.dispatchNext(deadline)]);
        assert.equal(await dispatch.dispatchNext(deadline), false);
        const escalations = await events(id, 'WorkOrderUrgentOfferEscalated');
        assert.equal(escalations.length, 1);
        assert.partialDeepStrictEqual(escalations[0].data, {
          reporterId: managed.id,
          clientId: managedId,
          previousAssigneeId: null,
          occurredAt: deadline.toISOString(),
          team: 'platform',
          reason: 'urgent_offer_unanswered',
        });

        context.mock.timers.setTime(deadline.getTime());
        await request(platformTechnician, job + '/claim', 200, 'POST');
        await request(platformTechnician, job + '/status', 200, 'PATCH', { status: 'in_progress' });
        await request(platformTechnician, job + '/status', 200, 'PATCH', {
          status: 'done',
          workSummary: 'Repaired the lights.',
        });
        await request(managed, job + '/reopen', 200, 'POST', { reason: 'The repair failed.' });
        assert.equal(await dispatch.dispatchNext(deadline), true);
        const nextDeadline = new Date(deadline.getTime() + 10 * 60_000);
        await Promise.all([
          dispatch.dispatchNext(nextDeadline),
          dispatch.dispatchNext(nextDeadline),
        ]);
        const reissued = await events(id, 'WorkOrderUrgentOfferEscalated');
        assert.equal(reissued.length, 2);
        assert.partialDeepStrictEqual(reissued[1].data, {
          previousAssigneeId: platform,
          occurredAt: nextDeadline.toISOString(),
        });
      },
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

    await deliver('PlatformTeamMemberSnapshot', {
      ...platformMember,
      active: false,
      status: 'deactivated',
      membershipRevision: 2,
    });
    await deliver('PlatformTeamMemberSnapshot', platformMember);
    assert.partialDeepStrictEqual(await request(platformTechnician, '/work-orders/offers', 403), {
      code: 'MEMBERSHIP_REQUIRED',
    });
  },
);
