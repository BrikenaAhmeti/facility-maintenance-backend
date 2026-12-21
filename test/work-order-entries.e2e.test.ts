import { and, eq, inArray, sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Database } from '../src/database/database';
import {
  maxWorkOrderImageBytes,
  workOrderAttachments,
  workOrderEvents,
  workOrders,
} from '../src/database/work-order-schema';
import { createApp } from '../src/main';
import { MaintenanceProjections } from '../src/projections/maintenance-projections';
import type { WorkOrderAttachmentRecord } from '../src/work-orders/work-order-entries';
import { WorkOrderEvents } from '../src/work-orders/work-order-events';
import { WorkOrderStorage } from '../src/work-orders/work-order-storage';
import { isolateTestDatabase, migrateTestDatabase } from './database-migrations';
import { reportingClient, reportingMember, seedPlatformAccess } from './reporting-projections';

async function startStorageFixture() {
  const objects = new Map<string, { data: Buffer; contentType: string }>();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (
      !request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ') &&
      !url.searchParams.has('X-Amz-Signature')
    ) {
      response.writeHead(403).end();
      return;
    }
    switch (request.method) {
      case 'PUT': {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        objects.set(url.pathname, {
          data: Buffer.concat(chunks),
          contentType: request.headers['content-type'] ?? '',
        });
        response.writeHead(200).end();
        return;
      }
      case 'GET': {
        const signedAt = url.searchParams
          .get('X-Amz-Date')
          ?.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z');
        const expiry =
          Date.parse(signedAt ?? '') + Number(url.searchParams.get('X-Amz-Expires')) * 1000;
        if (Date.now() >= expiry) {
          response.writeHead(403).end('Request has expired');
          return;
        }
        const object = objects.get(url.pathname);
        if (object) {
          response.writeHead(200, { 'content-type': object.contentType }).end(object.data);
        } else response.writeHead(404).end();
        return;
      }
      case 'DELETE':
        objects.delete(url.pathname);
        response.writeHead(204).end();
        return;
      default:
        response.writeHead(405).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  process.env.S3_ENDPOINT = `http://127.0.0.1:${address.port}`;
  process.env.S3_BUCKET = 'work-order-images';
  process.env.S3_ACCESS_KEY_ID = 'test-access-key';
  process.env.S3_SECRET_ACCESS_KEY = 'test-secret-key';
  return server;
}

test(
  'adds work order entries and expires private image downloads',
  {
    skip: process.env.E2E_USE_SERVICES !== 'true',
    timeout: 30_000,
  },
  async (context) => {
    const fixture = process.env.S3_ENDPOINT ? undefined : await startStorageFixture();
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    process.env.JWT_PUBLIC_KEY = publicKey.export({ format: 'pem', type: 'spki' });
    process.env.CORS_ORIGIN = 'http://localhost:5173';
    const closeDatabase = await isolateTestDatabase();
    const closeStorage = async () => {
      if (fixture) await new Promise<void>((resolve) => fixture.close(() => resolve()));
    };
    const app = await createApp({ logger: false }).catch(async (error: unknown) => {
      await Promise.all([closeStorage(), closeDatabase()]);
      throw error;
    });
    context.mock.method(app.get(WorkOrderEvents), 'onApplicationBootstrap', () => undefined);
    const database = app.get(Database).client;
    const storage = app.get(WorkOrderStorage);
    const id = randomUUID();
    const clientId = randomUUID();
    const technicianId = randomUUID();
    const reporterId = randomUUID();
    const outsiderId = randomUUID();
    const outsideOrgId = randomUUID();
    const actors = [technicianId, reporterId, outsiderId];
    let migrated = false;
    context.after(async () => {
      try {
        if (migrated) {
          const attachments = await database
            .delete(workOrderAttachments)
            .where(eq(workOrderAttachments.workOrderId, id))
            .returning();
          for (const attachment of attachments) await storage.remove(attachment.objectKey);
        }
      } finally {
        try {
          await app.close();
        } finally {
          await Promise.all([closeStorage(), closeDatabase()]);
        }
      }
    });
    await migrateTestDatabase(database);
    migrated = true;
    await seedPlatformAccess(database, [[technicianId, 'our_technician']]);
    const projections = app.get(MaintenanceProjections);
    const profile = reportingClient(
      clientId,
      'managed',
      [reportingMember(reporterId, 'client_user')],
      randomUUID(),
    );
    await projections.saveClientAccess(profile.access);
    await projections.saveClientAccess(
      reportingClient(
        outsideOrgId,
        'managed',
        [reportingMember(outsiderId, 'client_admin')],
        randomUUID(),
      ).access,
    );
    await database.insert(workOrders).values({
      id,
      number: `WO-${id}`,
      clientId,
      nodeId: randomUUID(),
      itemId: randomUUID(),
      locationPath: [],
      category: 'electrical',
      title: 'Faulty outlet',
      description: 'Outlet has no power',
      priority: 'normal',
      reporterId,
      team: 'platform',
      dueAt: new Date(),
      source: 'manual',
    });

    const token = (userId: string, role: string, orgId: string | null) =>
      new SignJWT({ roles: [role], orgId, unitIds: [] })
        .setProtectedHeader({ alg: 'RS256' })
        .setSubject(userId)
        .setExpirationTime('5m')
        .sign(privateKey);
    const technician = await token(technicianId, 'our_technician', null);
    const reporter = await token(reporterId, 'client_user', clientId);
    const outside = await token(outsiderId, 'client_admin', outsideOrgId);
    await app.listen(0, '127.0.0.1');
    const base = `${await app.getUrl()}/api/v1/work-orders/${id}`;
    const request = async (
      actor: string,
      route: string,
      status: number,
      body?: FormData | object,
    ) => {
      const headers = {
        Authorization: `Bearer ${actor}`,
        ...(body && !(body instanceof FormData) && { 'Content-Type': 'application/json' }),
      };
      const response = await fetch(base + route, {
        method: body ? 'POST' : 'GET',
        headers,
        body: body instanceof FormData ? body : body && JSON.stringify(body),
      });
      const result: unknown = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    };
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const image = (kind: string, data = png, type = 'image/png') => {
      const form = new FormData();
      form.set('kind', kind);
      form.set('file', new Blob([new Uint8Array(data)], { type }), 'photo');
      return form;
    };

    await request(outside, '/attachments', 404, image('report'));
    await request(reporter, '/attachments', 403, image('before'));
    await request(reporter, '/attachments', 400, image('other'));
    await request(reporter, '/attachments', 415, image('report', Buffer.from('not an image')));
    await request(
      reporter,
      '/attachments',
      413,
      image('report', Buffer.alloc(maxWorkOrderImageBytes + 1)),
    );
    const report = (await request(
      reporter,
      '/attachments',
      201,
      image('report', png, 'application/octet-stream'),
    )) as WorkOrderAttachmentRecord;
    assert.partialDeepStrictEqual(report, {
      workOrderId: id,
      authorId: reporterId,
      kind: 'report',
      contentType: 'image/png',
      size: png.length,
    });
    assert.equal(Object.hasOwn(report, 'objectKey'), false);
    const download = new URL(report.downloadUrl);
    assert.equal(download.searchParams.get('X-Amz-Expires'), '300');
    const photo = await fetch(download);
    assert.equal(photo.status, 200);
    assert.equal(photo.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await photo.arrayBuffer()), png);
    download.search = '';
    const unsigned = await fetch(download);
    assert.equal(unsigned.status, 403);
    await unsigned.body?.cancel();

    let expiredUrl: string;
    context.mock.timers.enable({ apis: ['Date'], now: Date.now() - 320_000 });
    try {
      const detail = (await request(reporter, '', 200)) as {
        attachments: WorkOrderAttachmentRecord[];
      };
      expiredUrl = detail.attachments[0].downloadUrl;
    } finally {
      context.mock.timers.reset();
    }
    const expired = await fetch(expiredUrl);
    assert.ok([400, 403].includes(expired.status), `Expired download returned ${expired.status}`);
    assert.match(await expired.text(), /expired/i);

    await database
      .update(workOrders)
      .set({ assigneeId: technicianId, status: 'assigned' })
      .where(eq(workOrders.id, id));
    await request(reporter, '/logs', 403, { minutes: 45, note: 'Inspected outlet' });
    await request(technician, '/logs', 400, { minutes: 0, note: 'Inspected outlet' });
    const log = await request(technician, '/logs', 201, {
      minutes: 45,
      note: '  Inspected outlet  ',
    });
    assert.partialDeepStrictEqual(log, {
      minutes: 45,
      note: 'Inspected outlet',
      authorId: technicianId,
    });
    await request(technician, '/parts', 400, { name: 'Outlet', quantity: 2, unitPrice: 1e-7 });
    const part = await request(technician, '/parts', 201, {
      name: 'Outlet',
      quantity: 2,
      unitPrice: 12.39,
    });
    assert.partialDeepStrictEqual(part, {
      name: 'Outlet',
      quantity: 2,
      unitPrice: 12.39,
      authorId: technicianId,
    });
    const after = (await request(
      technician,
      '/attachments',
      201,
      image('after'),
    )) as WorkOrderAttachmentRecord;
    assert.partialDeepStrictEqual(after, { kind: 'after', authorId: technicianId });

    let abandonedKey: string | undefined;
    const upload = storage.upload.bind(storage);
    const reassign = context.mock.method(
      storage,
      'upload',
      async (key: string, body: Buffer, contentType: string) => {
        await upload(key, body, contentType);
        abandonedKey = key;
        await database.update(workOrders).set({ assigneeId: null }).where(eq(workOrders.id, id));
      },
    );
    await request(technician, '/attachments', 404, image('before'));
    reassign.mock.restore();
    assert.ok(abandonedKey);
    const abandoned = await fetch(await storage.downloadUrl(abandonedKey));
    assert.equal(abandoned.status, 404);
    await abandoned.body?.cancel();

    await delay(1100);
    const detail = (await request(reporter, '', 200)) as {
      logs: unknown[];
      parts: unknown[];
      attachments: WorkOrderAttachmentRecord[];
    };
    assert.deepEqual(detail.logs, [log]);
    assert.deepEqual(detail.parts, [part]);
    assert.deepEqual(
      detail.attachments.map(({ id }) => id),
      [report.id, after.id],
    );
    assert.notEqual(detail.attachments[0].downloadUrl, report.downloadUrl);
    await request(outside, '', 404);

    const audits = await database
      .select({ data: workOrderEvents.data })
      .from(workOrderEvents)
      .where(
        and(
          eq(workOrderEvents.type, 'AuditRecorded'),
          inArray(sql<string>`${workOrderEvents.data}->>'actor'`, actors),
        ),
      );
    const changes = audits.flatMap(({ data }) =>
      'outcome' in data && data.outcome === 'succeeded' ? [data.action] : [],
    );
    assert.equal(changes.filter((action) => action === 'work_order.add_attachment').length, 2);
    assert.ok(changes.includes('work_order.add_log'));
    assert.ok(changes.includes('work_order.add_part'));
    assert.doesNotMatch(
      JSON.stringify(audits),
      /Inspected outlet|12\.39|X-Amz-Signature|objectKey/,
    );
  },
);
