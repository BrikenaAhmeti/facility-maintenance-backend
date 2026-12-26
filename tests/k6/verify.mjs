import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync, spawn } from 'node:child_process';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

const { AbortSignal, fetch, Headers, URL } = globalThis;
const require = createRequire(import.meta.url);
const cluster = process.env.KUBE_CONTEXT ?? '';
assert(cluster.startsWith('kind-facility-test-'), 'Use the disposable Kind environment');
const kubectlArgs = ['--context', cluster, '-n', 'domus', '--request-timeout=15s'];
const origin = 'https://domus.localhost';
const maintenance = '/api/maintenance';
const reportDir = process.env.K6_REPORT_DIR ?? 'tests/reports';
const forwards = [];

function kubectl(args, input) {
  return execFileSync('kubectl', [...kubectlArgs, ...args], {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
}

async function eventually(check) {
  for (let attempt = 0; attempt < 60; attempt++) {
    const value = await check();
    if (value) return value;
    await delay(500);
  }
  throw new Error('Timed out waiting for evidence');
}

function portForward(service, remotePort) {
  const child = spawn(
    'kubectl',
    [...kubectlArgs, 'port-forward', '--address', '127.0.0.1', service, `:${remotePort}`],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  forwards.push(child);
  let output = '';
  let exited = false;
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.on('exit', () => {
    exited = true;
  });
  child.on('error', () => {
    exited = true;
  });
  return eventually(() => {
    if (exited) throw new Error(`Port-forward failed for ${service}`);
    const port = /Forwarding from 127\.0\.0\.1:(\d+) ->/.exec(output)?.[1];
    return port ? Number(port) : undefined;
  });
}

async function api(path, { token, body, method = 'GET', status = 200, key } = {}) {
  const headers = new Headers({
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}),
    ...(key ? { 'idempotency-key': key } : {}),
  });
  const response = await fetch(origin + path, {
    method,
    headers,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
    redirect: 'error',
  });
  assert.equal(response.status, status, `${method} returned an unexpected API status`);
  return response.json();
}

async function cacheAfterEdit(token) {
  const { orgId } = await api('/api/v1/users/me', { token });
  const layout = await api('/api/property/nodes', { token });
  const place = layout
    .flatMap((root) => root.children)
    .find(({ effectiveCovered }) => effectiveCovered);
  assert(place, 'Create the covered fixture with kind-test-verify.sh first');
  const title = `Cache check ${randomUUID()}`;
  const order = await api(`${maintenance}/work-orders`, {
    method: 'POST',
    status: 201,
    key: randomUUID(),
    token,
    body: {
      nodeId: place.id,
      category: 'electrical',
      title,
      description: 'Disposable cache check.',
      priority: 'normal',
    },
  });
  const dashboard = `${maintenance}/dashboard/summary?search=${encodeURIComponent(title)}`;
  const initial = await api(dashboard, { token });
  const warmed = await api(dashboard, { token });
  assert(
    initial.open === 1 && warmed.open === 1 && warmed.total === 1,
    'Warm the scoped dashboard',
  );
  const readRevision = () =>
    Number(
      kubectl([
        'exec',
        'statefulset/redis',
        '--',
        'redis-cli',
        'GET',
        `maintenance:dashboard:revision:${orgId}`,
      ]).trim(),
    );
  const revisionBefore = readRevision();
  await api(`${maintenance}/work-orders/${order.id}/cancel`, {
    method: 'POST',
    token,
    body: { reason: 'Disposable cache verification complete' },
  });
  const edited = await api(dashboard, { token });
  const revisionAfter = readRevision();
  assert(
    edited.open === 0 && edited.total === 1 && revisionAfter > revisionBefore,
    'The edit invalidates the cached summary',
  );
  return {
    transition: 'reported to cancelled',
    openBefore: warmed.open,
    openAfter: edited.open,
    revisionBefore,
    revisionAfter,
  };
}

function throughService(token) {
  const endpoints = JSON.parse(
    kubectl([
      'get',
      'endpointslices',
      '-l',
      'kubernetes.io/service-name=maintenance',
      '-o',
      'json',
    ]),
  );
  const ready = endpoints.items
    .flatMap(({ endpoints }) => endpoints)
    .filter(({ conditions }) => conditions.ready)
    .map(({ targetRef }) => targetRef.name)
    .sort();
  assert.equal(ready.length, 2, 'Exactly two ready endpoint pods');
  const result = JSON.parse(
    kubectl(
      [
        'exec',
        '-i',
        'deployment/identity',
        '-c',
        'identity',
        '--',
        'node',
        '-e',
        `
    const token = require('node:fs').readFileSync(0, 'utf8');
    Promise.all(Array.from({length: 24}, () => fetch('http://maintenance:3000/api/v1/work-orders?pageSize=1', {
      headers: {authorization: 'Bearer ' + token, connection: 'close'}, signal: AbortSignal.timeout(5000),
    }).then(async (response) => {
      await response.text();
      if (response.status !== 200) throw new Error('Service request failed');
      return response.headers.get('x-served-by');
    }))).then((replicas) => console.log(JSON.stringify(replicas))).catch(() => { process.exitCode = 1; });
  `,
      ],
      token,
    ),
  );
  const counts = Object.fromEntries(
    ready.map((pod) => [pod, result.filter((value) => value === pod).length]),
  );
  assert(result.length === 24 && Object.values(counts).every((count) => count > 0));
  assert(result.every((pod) => ready.includes(pod)));
  return { service: 'maintenance:3000', requests: result.length, ready, counts };
}

async function retryProbe(rabbitPort, redisPort) {
  const { EventConsumer } = require('../../dist/shared/event-consumer.js');
  const { EventPublisher } = require('../../dist/shared/event-publisher.js');
  const { RabbitMqClient } = require('../../dist/shared/rabbitmq-client.js');
  const { RedisClient } = require('../../dist/shared/redis-client.js');
  const { Logger } = require('@nestjs/common');
  Logger.overrideLogger(false);
  const password = encodeURIComponent(process.env.KUBE_RABBITMQ_PASSWORD);
  const config = {
    rabbitMqUrl: `amqp://facility:${password}@127.0.0.1:${rabbitPort}`,
    redisUrl: `redis://127.0.0.1:${redisPort}`,
  };
  const rabbit = new RabbitMqClient(config);
  const redis = new RedisClient(config);
  const eventId = randomUUID();
  const service = `k6-${eventId.slice(0, 8)}`;
  const queue = `events.${service}`;
  const type = 'K6RetryFixture';
  const delivery = [];
  let attempts = 0;
  const broker = {
    async createConfirmChannel() {
      const channel = await rabbit.createConfirmChannel();
      const consume = channel.consume.bind(channel);
      channel.consume = (name, handle, options) =>
        consume(
          name,
          (message) => {
            if (message) delivery.push(message.fields.redelivered);
            handle(message);
          },
          options,
        );
      return channel;
    },
  };
  class RetryFixture extends EventConsumer {
    subscriptions = [
      {
        type,
        version: 1,
        handle: async () => {
          if (++attempts === 1) throw new Error('Disposable retry fixture');
        },
      },
    ];
  }
  const fixture = new RetryFixture(broker, redis, service);
  try {
    fixture.onModuleInit();
    await eventually(async () => {
      const check = await rabbit.createConfirmChannel();
      try {
        return (await check.checkQueue(queue)).consumerCount === 1;
      } catch {
        return false;
      } finally {
        await check.close().catch(() => undefined);
      }
    });
    await new EventPublisher(rabbit, service).publish({ type, version: 1, eventId, data: {} });
    await eventually(async () => (await redis.get(`events:${service}:${eventId}`)) === 'processed');
    assert.equal(attempts, 2);
    assert.deepEqual(delivery, [false, true]);
    return { eventId, queue, attempts, retries: 1, redelivered: delivery, processed: true };
  } finally {
    await fixture.onModuleDestroy();
    await redis.del(`events:${service}:${eventId}`).catch(() => undefined);
    redis.onModuleDestroy();
    const cleanup = await rabbit.createConfirmChannel();
    await cleanup.deleteQueue(queue);
    await cleanup.deleteQueue(`${queue}.dead-letter`);
    await rabbit.onModuleDestroy();
  }
}

async function scrape(prometheusPort, grafanaPort) {
  const grafana = `http://127.0.0.1:${grafanaPort}`;
  const headers = {
    authorization: `Basic ${Buffer.from(`admin:${process.env.GRAFANA_ADMIN_PASSWORD}`).toString('base64')}`,
  };
  async function query(base, expression, auth) {
    const url = new URL(base);
    url.searchParams.set('query', expression);
    const response = await fetch(url, { headers: auth, signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200, 'Monitoring query');
    const body = await response.json();
    assert.equal(body.status, 'success');
    return body.data.result.map(({ metric, value }) => ({
      labels: metric,
      value: Number(value[1]),
    }));
  }
  const prom = `http://127.0.0.1:${prometheusPort}/api/v1/query`;
  const requestQuery =
    'sum by (pod) (http_requests_total{job="maintenance",status_code="200",route="/api/v1/dashboard/summary"})';
  const requests = await eventually(async () => {
    const values = await query(prom, requestQuery);
    return values.length === 2 && values.every(({ value }) => value > 0) ? values : undefined;
  });
  const redis = await query(prom, 'redis_connected_clients{job="redis"}');
  const rabbitmq = await query(
    prom,
    'rabbitmq_detailed_queue_messages{job="rabbitmq-queues",queue="events.maintenance"}',
  );
  assert(redis.length > 0 && rabbitmq.length > 0, 'Service metrics are scraped');
  const dashboardResponse = await fetch(grafana + '/api/dashboards/uid/facility-maintenance', {
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(dashboardResponse.status, 200, 'Provisioned Grafana dashboard');
  const { dashboard } = await dashboardResponse.json();
  const grafanaRequests = await query(
    grafana + '/api/datasources/proxy/uid/prometheus/api/v1/query',
    requestQuery,
    headers,
  );
  assert(grafanaRequests.length === 2 && grafanaRequests.every(({ value }) => value > 0));
  return {
    prometheus: { requestQuery, requests, redis, rabbitmq },
    grafana: {
      uid: dashboard.uid,
      title: dashboard.title,
      panels: dashboard.panels.map(({ title }) => title),
      requests: grafanaRequests,
    },
  };
}

try {
  const runs = await Promise.all(
    ['a', 'b'].map(async (run) =>
      JSON.parse(await readFile(join(reportDir, `k6-run-${run}.json`), 'utf8')),
    ),
  );
  assert(runs.every(({ total }) => total.samples === 201 && total.failures === 0));
  const { accessToken } = await api('/api/v1/auth/login', {
    method: 'POST',
    body: {
      email: 'admin@business.facility.test',
      password: process.env.SEED_PASSWORD,
      client: 'mobile',
    },
  });
  const cache = await cacheAfterEdit(accessToken);
  const service = throughService(accessToken);
  const ids = runs.map(({ runId }) => `k6-${runId}-0-cold`);
  const logs = kubectl([
    'logs',
    '-l',
    'app.kubernetes.io/name=maintenance',
    '-c',
    'maintenance',
    '--tail=2500',
  ])
    .split('\n')
    .flatMap((line) => {
      try {
        const { correlationId, method, route, statusCode, durationMs } = JSON.parse(line);
        return ids.includes(correlationId) && statusCode === 200
          ? [{ correlationId, method, route, statusCode, durationMs }]
          : [];
      } catch {
        return [];
      }
    });
  assert(
    ids.every((id) => logs.some(({ correlationId }) => correlationId === id)),
    'Find a server log for each run',
  );
  const [rabbitPort, redisPort, prometheusPort, grafanaPort] = await Promise.all([
    portForward('service/rabbitmq', 5672),
    portForward('service/redis', 6379),
    portForward('service/prometheus', 9090),
    portForward('service/grafana', 3000),
  ]);
  const retry = await retryProbe(rabbitPort, redisPort);
  const monitoring = await scrape(prometheusPort, grafanaPort);
  await writeFile(
    join(reportDir, 'k6-observability.json'),
    `${JSON.stringify(
      {
        verifiedAt: new Date().toISOString(),
        cache,
        service,
        logs,
        retry,
        ...monitoring,
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    'Cache invalidation, two service replicas, correlated logs, RabbitMQ retry, Prometheus and Grafana passed',
  );
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  for (const forward of forwards) forward.kill();
}
