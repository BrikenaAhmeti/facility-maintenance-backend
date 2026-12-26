import assert from 'node:assert/strict';
import { Blob, Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { fileURLToPath, URL } from 'node:url';

const { AbortSignal, FormData, Headers, fetch } = globalThis;
const root = fileURLToPath(new URL('../', import.meta.url));
const servicePorts = {
  frontend: 'COMPOSE_FRONTEND_PORT',
  http: 'COMPOSE_HTTP_PORT',
  identity: 'COMPOSE_IDENTITY_PORT',
  property: 'COMPOSE_PROPERTY_PORT',
  maintenance: 'COMPOSE_MAINTENANCE_PORT',
  notification: 'COMPOSE_NOTIFICATIONS_PORT',
  rabbitmq: 'COMPOSE_RABBITMQ_PORT',
  mailpit: 'COMPOSE_MAILPIT_PORT',
};
const apiBases = {
  identity: '/api/v1',
  property: '/api/property',
  maintenance: '/api/maintenance',
  notification: '/api/notifications',
};
const backends = ['identity', 'property', 'maintenance', 'notification'];
const requestTimeout = 10_000;

async function localPorts() {
  const servers = Object.keys(servicePorts).map(() => createServer());
  try {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolve, reject) => {
            server.once('error', reject).listen(0, '127.0.0.1', resolve);
          }),
      ),
    );
    return Object.fromEntries(
      Object.keys(servicePorts).map((service, index) => [service, servers[index].address().port]),
    );
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

async function writeRuntimeEnv(directory, password) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2_048 });
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).trimEnd();
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).trimEnd();
  for (const service of backends) {
    const sample = await readFile(join(root, 'env', service + '.env.example'), 'utf8');
    const values = {
      JWT_PUBLIC_KEY: publicPem.replaceAll('\n', '\\n'),
      NEST_LOG_LEVEL: 'warn',
      ...(service === 'identity' && {
        JWT_PRIVATE_KEY: privatePem.replaceAll('\n', '\\n'),
        SEED_PASSWORD: password,
      }),
    };
    const lines = sample
      .trimEnd()
      .split('\n')
      .filter((line) => !(line.split('=', 1)[0] in values));
    for (const [key, value] of Object.entries(values)) lines.push(key + '=' + value);
    await writeFile(join(directory, service + '.env'), lines.join('\n') + '\n', { mode: 0o600 });
  }
}

async function trustTestCertificate(directory) {
  const file = join(directory, 'domus.localhost.pem');
  const result = spawnSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    join(directory, 'domus.localhost-key.pem'),
    '-out',
    file,
  ]);
  if (result.status !== 0) throw new Error('Could not generate the Compose test certificate');
  setDefaultCACertificates([...getCACertificates('default'), await readFile(file, 'utf8')]);
}

function composeRunner(directory, project, ports) {
  const env = {
    ...process.env,
    ...Object.fromEntries(
      Object.entries(servicePorts).map(([service, key]) => [key, String(ports[service])]),
    ),
    FACILITY_ENV_DIR: directory,
    FACILITY_TLS_DIR: directory,
    COMPOSE_PUBLIC_ORIGIN: 'https://127.0.0.1:' + ports.frontend,
    VITE_API_URL: '',
    VITE_IDENTITY_URL: '',
    VITE_PROPERTY_URL: '',
    VITE_MAINTENANCE_URL: '',
    VITE_NOTIFICATIONS_URL: '',
    COMPOSE_S3_BUCKET: 'facility-smoke-photos',
    S3_ACCESS_KEY_ID: randomBytes(12).toString('hex'),
    S3_SECRET_ACCESS_KEY: randomBytes(24).toString('hex'),
    GRAFANA_ADMIN_PASSWORD: randomBytes(24).toString('hex'),
  };
  const args = [
    'compose',
    '-f',
    join(root, 'docker-compose.yml'),
    '--env-file',
    join(directory, 'compose.env'),
    '-p',
    project,
  ];
  return (command, { read = false } = {}) => {
    const result = spawnSync('docker', [...args, ...command], {
      cwd: root,
      env,
      encoding: 'utf8',
      stdio: read ? 'pipe' : 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(
        'docker compose ' + command[0] + ' failed' + (read ? '\n' + result.stderr : ''),
      );
    }
    return result.stdout?.trim();
  };
}

async function waitFor(label, check) {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(400);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function waitForConsumers(rabbitmq) {
  const authorization = 'Basic ' + Buffer.from('facility:facility').toString('base64');
  for (const queue of [
    'events.maintenance',
    'events.property',
    'events.notification',
    'notifications',
  ]) {
    await waitFor(queue + ' consumer', async () => {
      const response = await fetch(rabbitmq + '/api/queues/%2F/' + queue, {
        headers: { authorization },
        signal: AbortSignal.timeout(requestTimeout),
      });
      if (response.status === 404) return false;
      assert.equal(response.status, 200, 'RabbitMQ queue ' + queue);
      return (await response.json()).consumers > 0;
    });
  }
  console.log('RabbitMQ consumers ready');
}

async function verifyFrontend(url) {
  const targets = {
    identity: '/auth/login',
    property: '/catalog/categories',
    maintenance: '/work-orders',
    notification: '/notifications',
  };
  const html = await fetch(url.frontend, { signal: AbortSignal.timeout(requestTimeout) });
  assert.equal(html.status, 200);
  const redirect = await fetch(url.http, {
    redirect: 'manual',
    signal: AbortSignal.timeout(requestTimeout),
  });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), url.frontend + '/');
  const entry = (await html.text()).match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(entry, 'Frontend entry script is missing');
  const bundle = await fetch(new URL(entry, url.frontend), {
    signal: AbortSignal.timeout(requestTimeout),
  });
  assert.equal(bundle.status, 200);
  const javascript = await bundle.text();
  for (const [service, path] of Object.entries(targets)) {
    const base = apiBases[service];
    assert.ok(javascript.includes(base), 'Frontend build is missing the ' + service + ' URL');
    const preflight = await fetch(url.frontend + base + path, {
      method: 'OPTIONS',
      headers: {
        origin: url.frontend,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type,idempotency-key',
      },
      signal: AbortSignal.timeout(requestTimeout),
    });
    assert.equal(preflight.status, 204, service + ' CORS preflight');
    assert.equal(
      preflight.headers.get('access-control-allow-origin'),
      url.frontend,
      service + ' CORS origin',
    );
    assert.equal(
      preflight.headers.get('access-control-allow-credentials'),
      'true',
      service + ' CORS credentials',
    );
    assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /idempotency-key/i);
  }
  console.log('HTTPS redirect, frontend bundle and all four API bases passed');
}

function apiClient(url) {
  return async (service, path, { method = 'GET', status = 200, token, body, key } = {}) => {
    const headers = new Headers({ origin: url.frontend });
    if (token) headers.set('authorization', 'Bearer ' + token);
    if (key) headers.set('idempotency-key', key);
    if (body && !(body instanceof FormData)) {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(body);
    }
    const response = await fetch(url.frontend + apiBases[service] + path, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(requestTimeout),
    });
    const data = response.status === 204 ? undefined : await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' ' + (data?.code ?? ''));
    return data;
  };
}

async function verifyMail(api, mailpit) {
  const email = 'smoke-' + randomUUID() + '@facility.test';
  await api('identity', '/registration-requests', {
    method: 'POST',
    status: 201,
    body: { email, fullName: 'Compose Smoke Test', organizationType: 'private', language: 'en' },
  });
  const mailbox = new URL('/api/v1/search', mailpit);
  mailbox.searchParams.set('query', 'to:' + email);
  await waitFor('verification email in Mailpit', async () => {
    const response = await fetch(mailbox, { signal: AbortSignal.timeout(requestTimeout) });
    assert.equal(response.status, 200, 'Mailpit search');
    return (await response.json()).messages?.some(
      (mail) => mail.Subject === 'Verify your email address',
    );
  });
  console.log('Registration verification email arrived in Mailpit');
}

function replay(compose, service) {
  const output = compose(
    ['run', '--rm', '--no-deps', '-T', service, 'node', 'dist/events-replay.js'],
    { read: true },
  );
  assert.match(output, /Published [1-9]\d* events/, service + ' events:replay');
  console.log(service + ' replayed events');
}

async function verifyPhoto(api, path, token, storage) {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQS2gAAAG2AQfByxGPAAAAAElFTkSuQmCC',
    'base64',
  );
  const body = new FormData();
  body.set('kind', 'report');
  body.set('file', new Blob([png], { type: 'image/png' }), 'report.png');
  const { downloadUrl } = await api('maintenance', path + '/attachments', {
    method: 'POST',
    status: 201,
    token,
    body,
  });
  const link = new URL(downloadUrl);
  assert.equal(link.origin, storage);
  const options = { signal: AbortSignal.timeout(requestTimeout) };
  const photo = await fetch(link, options);
  assert.equal(photo.status, 200, 'Signed photo download');
  assert.equal(photo.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await photo.arrayBuffer()), png);
  link.search = '';
  const privatePhoto = await fetch(link, options);
  assert.equal(privatePhoto.status, 403, 'Unsigned photo download');
}

async function verifyWorkOrder(compose, api, url, password) {
  const login = async (email) =>
    (
      await api('identity', '/auth/login', {
        method: 'POST',
        body: { email, password, client: 'web' },
      })
    ).accessToken;
  const admin = await login('admin@business.facility.test');
  const technician = await login('technician@business.facility.test');
  const { userId: assigneeId } = await api('identity', '/users/me', { token: technician });
  assert.ok(assigneeId, 'Seeded technician profile is missing a user ID');
  await api('identity', '/users/' + assigneeId, {
    method: 'PATCH',
    token: admin,
    body: { cityCodes: ['tirana'], skills: ['electrical'] },
  });
  await waitFor('Maintenance technician projection', async () => {
    const { technicians } = await api('maintenance', '/schedules', { token: admin });
    return technicians.some(
      ({ userId, cityCodes }) => userId === assigneeId && cityCodes.includes('tirana'),
    );
  });
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Tirane',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  await api('maintenance', '/schedules/shifts', {
    method: 'POST',
    status: 204,
    token: admin,
    body: {
      technicianId: assigneeId,
      cityCode: 'tirana',
      weekday: new Date(day + 'T00:00:00Z').getUTCDay() || 7,
      startMinute: 0,
      endMinute: 1440,
    },
  });
  const { id: location } = await api('property', '/nodes', {
    method: 'POST',
    status: 201,
    token: admin,
    body: {
      type: 'location',
      name: 'Workshop',
      city: 'Tirana',
      address: 'Rruga Sami Frashëri 16',
      covered: true,
    },
  });
  const { id: room } = await api('property', '/nodes', {
    method: 'POST',
    status: 201,
    token: admin,
    body: { type: 'room', name: 'Electrical room', parentId: location },
  });
  const archive = (status) =>
    api('property', '/nodes/' + location, { method: 'DELETE', status, token: admin });
  assert.equal((await archive(503)).code, 'WORK_ORDER_PROTECTION_REBUILDING');
  const [itemType] = await api('property', '/catalog/item-types?category=electrical', {
    token: admin,
  });
  const [item] = await api('property', '/nodes/' + room + '/items', {
    method: 'POST',
    status: 201,
    token: admin,
    body: { itemTypeId: itemType.id, quantity: 1 },
  });
  replay(compose, 'property');
  await waitFor(
    'Maintenance projections',
    () =>
      compose(
        [
          'exec',
          '-T',
          'postgres',
          'psql',
          '-U',
          'postgres',
          '-d',
          'maintenance',
          '-Atc',
          'SELECT EXISTS (SELECT 1 FROM item_projections WHERE covered) AND ' +
            "EXISTS (SELECT 1 FROM client_mode_projections WHERE maintenance_mode = 'self') AND " +
            'EXISTS (SELECT 1 FROM technician_projections WHERE active)',
        ],
        { read: true },
      ) === 't',
  );
  const order = await api('maintenance', '/work-orders', {
    method: 'POST',
    status: 201,
    token: admin,
    key: randomUUID(),
    body: {
      itemId: item.id,
      title: 'Damaged outlet',
      description: 'Replace the outlet.',
      priority: 'normal',
    },
  });
  assert.equal(order.status, 'reported');
  const path = '/work-orders/' + order.id;
  const checkProtection = (revision, isProtected) =>
    waitFor('Property work order protection', () =>
      compose(
        [
          'exec',
          '-T',
          'mongo',
          'mongosh',
          '--quiet',
          'property',
          '--eval',
          'const ticket = db.work_order_protections.findOne({_id:' +
            JSON.stringify(order.id) +
            '}); print(ticket?.revision === ' +
            revision +
            ' && ticket.protected === ' +
            isProtected +
            ')',
        ],
        { read: true },
      ).endsWith('true'),
    );
  replay(compose, 'maintenance');
  await checkProtection(1, true);
  compose([
    'run',
    '--rm',
    '--no-deps',
    '-T',
    'property',
    'node',
    'dist/work-orders/protection-readiness.js',
    'complete',
  ]);
  assert.equal((await archive(409)).code, 'NODE_HAS_OPEN_WORK_ORDERS');
  await verifyPhoto(api, path, admin, url.frontend);

  await api('maintenance', path + '/assignment', {
    method: 'PATCH',
    token: admin,
    body: { assigneeId },
  });
  await api('maintenance', path + '/acknowledge', { method: 'POST', token: technician });
  for (const status of ['in_progress', 'done']) {
    await api('maintenance', path + '/status', {
      method: 'PATCH',
      token: technician,
      body:
        status === 'done' ? { status, workSummary: 'Replaced the damaged outlet.' } : { status },
    });
  }
  await checkProtection(5, true);
  assert.equal((await archive(409)).code, 'NODE_HAS_OPEN_WORK_ORDERS');
  const confirmation = await api('maintenance', path + '/confirm', {
    method: 'POST',
    token: admin,
  });
  assert.equal(confirmation.status, 'confirmed');
  await checkProtection(6, false);
  await archive(204);
  console.log('Report, private photo, blocked archive, confirmation, and soft delete passed');
}

async function run() {
  const project = 'facility-smoke-' + randomBytes(6).toString('hex');
  const directory = await mkdtemp(join(tmpdir(), project + '-'));
  let compose;
  let started = false;
  try {
    const ports = await localPorts();
    const url = Object.fromEntries(
      Object.entries(ports).map(([service, port]) => [service, 'http://127.0.0.1:' + port]),
    );
    url.frontend = 'https://127.0.0.1:' + ports.frontend;
    const password = randomBytes(20).toString('hex') + '!Aa';
    await writeRuntimeEnv(directory, password);
    await trustTestCertificate(directory);
    await writeFile(join(directory, 'compose.env'), '', { mode: 0o600 });
    compose = composeRunner(directory, project, ports);
    compose(['config', '--quiet']);
    started = true;
    compose(['up', '--build', '-d', '--wait', '--wait-timeout', '120', 'gateway']);
    for (const service of backends) {
      const response = await fetch(url[service] + '/health', {
        signal: AbortSignal.timeout(requestTimeout),
      });
      assert.equal(response.status, 200, service + ' health');
    }
    console.log('Service health and PostgreSQL migrations passed');
    for (const service of ['identity', 'property', 'maintenance']) {
      const seedVolume =
        service === 'maintenance' ? ['-v', join(root, 'seeds') + ':/app/seeds:ro'] : [];
      compose([
        'run',
        '--rm',
        '--no-deps',
        '-T',
        ...seedVolume,
        service,
        'node',
        'dist/database/seed.js',
      ]);
    }
    await waitForConsumers(url.rabbitmq);
    replay(compose, 'identity');
    const api = apiClient(url);
    await verifyFrontend(url);
    await verifyMail(api, url.mailpit);
    await verifyWorkOrder(compose, api, url, password);
  } catch (error) {
    if (started) {
      for (const args of [
        ['ps', '-a'],
        ['logs', '--no-color', '--tail', '30'],
      ]) {
        try {
          compose(args);
        } catch (diagnosticError) {
          console.error(diagnosticError.message);
        }
      }
    }
    throw error;
  } finally {
    try {
      if (started) compose(['down', '--volumes', '--remove-orphans', '--rmi', 'local']);
    } catch (cleanupError) {
      console.error(cleanupError.message);
      process.exitCode = 1;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

await run();
