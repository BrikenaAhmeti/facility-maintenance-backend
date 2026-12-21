import { eq, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database } from '../src/database/database';
import { technicianProjections } from '../src/database/maintenance-schema';
import { shifts } from '../src/database/schedule-schema';
import {
  workOrderVisits,
  type WorkOrderCharges,
  type WorkOrderEstimate,
  type WorkOrderSiteUsage,
} from '../src/database/work-order-billing-schema';
import type { WorkOrderRecord } from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import { decodeEvent, eventExchange, isRecord, type EventEnvelope } from '../src/shared/event';
import { RabbitMqClient } from '../src/shared/rabbitmq-client';
import { isolateTestDatabase, migrateTestDatabase } from './database-migrations';
import {
  reportingClient,
  reportingMember,
  reportingNode,
  seedPlatformAccess,
  seedReportingClient,
} from './reporting-projections';

type Actor = { id: string; token: string };
type Estimate = Pick<WorkOrderEstimate, 'revision' | 'state' | 'quote' | 'rates'>;
type BillingDetails = {
  visit: Pick<typeof workOrderVisits.$inferSelect, 'included' | 'state'> | null;
  estimate: Estimate | null;
  charges: WorkOrderCharges | null;
};

test(
  'reserves managed visits and settles only approved work',
  { skip: process.env.E2E_USE_SERVICES !== 'true', timeout: 45_000 },
  async (context) => {
    const dropDatabase = await isolateTestDatabase();
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const app = await createApp({ logger: false }).catch(async (error: unknown) => {
      await dropDatabase();
      throw error;
    });
    context.after(async () => {
      try {
        await app.close();
      } finally {
        await dropDatabase();
      }
    });
    const database = app.get(Database).client;
    await migrateTestDatabase(database);
    await database.execute(sql.raw(await readFile('seeds/work-order-sla.sql', 'utf8')));
    const projections = app.get(MaintenanceProjections);
    const channel = await app.get(RabbitMqClient).createConfirmChannel();
    const { queue } = await channel.assertQueue('', { exclusive: true });
    await channel.assertExchange(eventExchange, 'topic', { durable: true });
    await channel.bindQueue(queue, eventExchange, 'WorkOrderSiteUsageChanged');
    await channel.bindQueue(queue, eventExchange, 'WorkOrderChargesFinalized');
    const events: EventEnvelope[] = [];
    await channel.consume(
      queue,
      (message) => {
        if (message) events.push(decodeEvent(message.content));
      },
      { noAck: true },
    );
    await app.listen(0, '127.0.0.1');
    const base = (await app.getUrl()) + '/api/v1/work-orders';

    async function actor(role: string, orgId: string | null = null): Promise<Actor> {
      const id = randomUUID();
      const token = await new SignJWT({ roles: [role], orgId, unitIds: [] })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(id)
        .setExpirationTime('5m')
        .sign(privateKey);
      return { id, token };
    }

    async function request<T = unknown>(
      user: Actor,
      path: string,
      method = 'GET',
      status = 200,
      body?: object,
    ): Promise<T> {
      const response = await fetch(base + path, {
        method,
        headers: {
          Authorization: 'Bearer ' + user.token,
          ...(body && { 'Content-Type': 'application/json' }),
          ...(path === '' && method === 'POST' && { 'Idempotency-Key': randomUUID() }),
        },
        body: body && JSON.stringify(body),
      });
      const data: unknown = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
      return data as T;
    }

    async function billingEvent<T>(
      type: string,
      matches: (data: Record<string, unknown>) => boolean,
    ) {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const found = events.find(
          (event) => event.type === type && isRecord(event.data) && matches(event.data),
        );
        if (found) {
          assert.equal(found.version, 1);
          return found.data as T;
        }
        await delay(50);
      }
      assert.fail('Missing ' + type);
    }

    async function schedule(user: Actor, orgId: string | null) {
      await database.insert(technicianProjections).values({
        userId: user.id,
        orgId,
        role: orgId ? 'client_technician' : 'our_technician',
        skills: ['electrical'],
        cityCodes: ['tirana'],
        active: true,
        occurredAt: new Date(),
        eventId: randomUUID(),
      });
      await database.insert(shifts).values(
        Array.from({ length: 7 }, (_, day) => ({
          orgId,
          technicianId: user.id,
          cityCode: 'tirana',
          weekday: day + 1,
          startMinute: 0,
          endMinute: 1440,
        })),
      );
    }

    const dispatcher = await actor('dispatcher');
    const platformAdmin = await actor('platform_admin');
    const platformTech = await actor('our_technician');
    await seedPlatformAccess(database, [
      [dispatcher.id, 'dispatcher'],
      [platformAdmin.id, 'platform_admin'],
      [platformTech.id, 'our_technician'],
    ]);
    await schedule(platformTech, null);

    async function client(mode: 'managed' | 'self', limit: number | null) {
      const id = randomUUID();
      const site = randomUUID();
      const node = randomUUID();
      const reporter = await actor('client_user', id);
      const admin = await actor('client_admin', id);
      const technician = mode === 'managed' ? platformTech : await actor('client_technician', id);
      const coordinator = mode === 'managed' ? dispatcher : admin;
      if (mode === 'self') await schedule(technician, id);
      const profile = reportingClient(
        id,
        mode,
        [
          reportingMember(reporter.id, 'client_user'),
          reportingMember(admin.id, 'client_admin'),
          ...(mode === 'self' ? [reportingMember(technician.id, 'client_technician')] : []),
        ],
        site,
      );
      profile.plan.limits = { visitsPerSitePerYear: limit };
      await seedReportingClient(projections, profile, [
        reportingNode(id, site, [{ id: node, name: 'Main site', type: 'location' }]),
      ]);
      return { id, node, site, reporter, admin, technician, coordinator, profile };
    }

    async function assignedOrder(account: Awaited<ReturnType<typeof client>>) {
      const order = await request<WorkOrderRecord>(account.reporter, '', 'POST', 201, {
        nodeId: account.node,
        title: 'Restore corridor lighting',
        description: 'The lights in the common hall are out.',
        category: 'electrical',
        priority: 'normal',
      });
      const path = '/' + order.id;
      const assign = () =>
        request(account.coordinator, path + '/assignment', 'PATCH', 200, {
          assigneeId: account.technician.id,
        });
      await assign();
      return {
        id: order.id,
        path,
        assign,
        acknowledge: () => request(account.technician, path + '/acknowledge', 'POST'),
        details: () => request<BillingDetails>(account.admin, path + '/estimate'),
        status: (status: string, expected = 200) =>
          request(account.technician, path + '/status', 'PATCH', expected, {
            status,
            ...(status === 'done' && { workSummary: 'Repaired the corridor lighting.' }),
          }),
        log: (minutes: number, expected = 201) =>
          request(account.technician, path + '/logs', 'POST', expected, {
            minutes,
            note: 'Repair time',
          }),
        confirm: (expected = 200) => request(account.reporter, path + '/confirm', 'POST', expected),
      };
    }

    await context.test(
      'allocates the last included visit once and releases it on cancellation',
      async () => {
        const account = await client('managed', 1);
        const first = await assignedOrder(account);
        const second = await assignedOrder(account);
        await Promise.all([first.acknowledge(), second.acknowledge()]);
        const [firstDetails, secondDetails] = await Promise.all([
          first.details(),
          second.details(),
        ]);
        assert.equal(
          [firstDetails, secondDetails].filter(({ visit }) => visit?.included).length,
          1,
        );
        const [included, extra] = firstDetails.visit?.included ? [first, second] : [second, first];
        assert.partialDeepStrictEqual(await extra.details(), {
          visit: { included: false, state: 'reserved' },
          estimate: { state: 'pending', quote: { additionalVisitCents: 1500, totalCents: 1500 } },
        });
        await request(account.reporter, included.path + '/cancel', 'POST', 200, {
          reason: 'Duplicate',
        });
        assert.partialDeepStrictEqual(await included.details(), {
          visit: { state: 'released' },
          charges: null,
        });
        const next = await assignedOrder(account);
        await next.acknowledge();
        assert.partialDeepStrictEqual(await next.details(), {
          visit: { included: true, state: 'reserved' },
        });

        await projections.saveClientPlan({
          ...account.profile.plan,
          membershipRevision: 2,
          limits: { visitsPerSitePerYear: 2 },
        });
        const usage = await billingEvent<WorkOrderSiteUsage>(
          'WorkOrderSiteUsageChanged',
          (data) => data.siteRef === account.site && data.membershipRevision === 2,
        );
        assert.partialDeepStrictEqual(usage, {
          clientId: account.id,
          includedVisitLimit: 2,
          reservedVisits: 2,
          reservedIncludedVisits: 1,
          consumedVisits: 0,
          unresolvedJobs: 2,
        });
      },
    );

    await context.test(
      'keeps one visit on reopen and publishes actual approved charges once',
      async () => {
        const account = await client('managed', 1);
        const order = await assignedOrder(account);
        await order.acknowledge();
        const initial = await order.details();
        assert.deepEqual(await request(platformAdmin, '/rates'), {
          hourlyRateCents: 3000,
          extraVisitCents: 1500,
        });
        await request(account.admin, '/rates', 'PATCH', 403, { hourlyRateCents: 3200 });
        await request(platformAdmin, '/rates', 'PATCH', 200, {
          hourlyRateCents: 3200,
          extraVisitCents: 1800,
        });
        const quote = await request<Estimate>(
          account.technician,
          order.path + '/estimate',
          'POST',
          201,
          {
            minutes: 105,
            parts: [{ name: 'Fuse', quantity: 2, unitPriceCents: 350 }],
          },
        );
        assert.partialDeepStrictEqual(quote, {
          rates: { hourlyRateCents: 3000, extraVisitCents: 1500 },
          quote: { includedMinutes: 60, laborCents: 2250, partsCents: 700, totalCents: 2950 },
        });
        await request(account.admin, order.path + '/estimate/decision', 'POST', 200, {
          revision: quote.revision,
          decision: 'approve',
        });
        await order.status('in_progress');
        await order.log(45);
        await request(account.technician, order.path + '/parts', 'POST', 201, {
          name: 'Fuse',
          quantity: 1,
          unitPrice: 3.5,
        });
        await order.status('done');
        await request(account.reporter, order.path + '/reopen', 'POST', 200, {
          reason: 'Lights still flicker',
        });
        await order.assign();
        await order.acknowledge();
        assert.deepEqual((await order.details()).visit, initial.visit);
        await order.status('in_progress');
        await order.log(30);
        assert.partialDeepStrictEqual(await order.log(31, 409), {
          code: 'WORK_ORDER_ESTIMATE_LIMIT_EXCEEDED',
        });
        await order.status('done');
        assert.equal((await order.details()).charges, null);
        await order.confirm();
        await order.confirm(409);
        const charges = await billingEvent<WorkOrderCharges>(
          'WorkOrderChargesFinalized',
          (data) => data.workOrderId === order.id,
        );
        assert.partialDeepStrictEqual(charges, {
          clientId: account.id,
          siteRef: account.site,
          estimateRevision: quote.revision,
          approvedBy: account.admin.id,
          currency: 'EUR',
          minutes: 75,
          excessMinutes: 15,
          laborCents: 750,
          partsCents: 350,
          additionalVisitCents: 0,
          totalCents: 1100,
        });
        assert.partialDeepStrictEqual(await order.details(), {
          visit: { state: 'consumed' },
          charges,
        });
        const usage = await billingEvent<WorkOrderSiteUsage>(
          'WorkOrderSiteUsageChanged',
          (data) => data.siteRef === account.site && data.consumedVisits === 1,
        );
        assert.partialDeepStrictEqual(usage, {
          reservedVisits: 0,
          consumedIncludedVisits: 1,
          unresolvedJobs: 0,
        });
        assert.equal(
          events.filter(
            ({ type, data }) =>
              type === 'WorkOrderChargesFinalized' &&
              isRecord(data) &&
              data.workOrderId === order.id,
          ).length,
          1,
        );
        await request(platformAdmin, '/rates', 'PATCH', 200, {
          hourlyRateCents: 3000,
          extraVisitCents: 1500,
        });
      },
    );

    await context.test(
      'blocks a rejected estimate and requires approval of the revised quote',
      async () => {
        const account = await client('managed', 0);
        const order = await assignedOrder(account);
        await order.acknowledge();
        const estimate = (await order.details()).estimate;
        assert.ok(estimate);
        const decision = order.path + '/estimate/decision';
        await request(account.reporter, decision, 'POST', 403, {
          revision: estimate.revision,
          decision: 'approve',
        });
        const otherClientId = randomUUID();
        const otherAdmin = await actor('client_admin', otherClientId);
        await projections.saveClientAccess(
          reportingClient(
            otherClientId,
            'managed',
            [reportingMember(otherAdmin.id, 'client_admin')],
            randomUUID(),
          ).access,
        );
        await request(otherAdmin, decision, 'POST', 404, {
          revision: estimate.revision,
          decision: 'approve',
        });
        await request(account.admin, decision, 'POST', 200, {
          revision: estimate.revision,
          decision: 'reject',
          reason: 'Review part cost',
        });
        assert.partialDeepStrictEqual(await order.status('in_progress', 409), {
          code: 'WORK_ORDER_ESTIMATE_APPROVAL_REQUIRED',
        });
        assert.partialDeepStrictEqual(await order.log(5, 409), {
          code: 'WORK_ORDER_ESTIMATE_APPROVAL_REQUIRED',
        });
        await request(account.technician, order.path + '/parts', 'POST', 409, {
          name: 'Fuse',
          quantity: 1,
          unitPrice: 1.25,
        });

        const input = { minutes: 62, parts: [{ name: 'Fuse', quantity: 1, unitPriceCents: 125 }] };
        await request(dispatcher, order.path + '/estimate', 'POST', 400, {
          ...input,
          totalCents: 1,
        });
        const revised = await request<Estimate>(
          dispatcher,
          order.path + '/estimate',
          'POST',
          201,
          input,
        );
        assert.equal(revised.revision, estimate.revision + 1);
        assert.equal(revised.quote.totalCents, 1725);
        assert.partialDeepStrictEqual(
          await request(account.admin, decision, 'POST', 409, {
            revision: estimate.revision,
            decision: 'approve',
          }),
          { code: 'WORK_ORDER_ESTIMATE_CHANGED' },
        );
        await request(account.admin, decision, 'POST', 200, {
          revision: revised.revision,
          decision: 'approve',
        });
        await order.status('in_progress');
        await order.log(60);
        await order.status('done');
        await order.confirm();
        assert.partialDeepStrictEqual((await order.details()).charges, {
          estimateRevision: revised.revision,
          laborCents: 0,
          partsCents: 0,
          totalCents: 1500,
        });
      },
    );

    await context.test('keeps self-team labor outside billing', async () => {
      const account = await client('self', null);
      const order = await assignedOrder(account);
      await order.acknowledge();
      await order.status('in_progress');
      await order.log(180);
      await order.status('done');
      await order.confirm();
      const rows = await database
        .select()
        .from(workOrderVisits)
        .where(eq(workOrderVisits.workOrderId, order.id));
      assert.equal(rows.length, 0);
      assert.deepEqual(await order.details(), { visit: null, estimate: null, charges: null });
    });
  },
);
