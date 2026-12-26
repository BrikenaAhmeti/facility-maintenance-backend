import { check, sleep } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';

const env = globalThis.__ENV;
const origin = 'https://domus.localhost';
const scenarios = {
  facility: { executor: 'per-vu-iterations', vus: 2, iterations: 20, maxDuration: '1m' },
};

export const options = {
  scenarios,
  discardResponseBodies: true,
  summaryTrendStats: ['count', 'med', 'p(95)'],
  thresholds: { checks: ['rate==1'], http_req_failed: ['rate==0'], http_reqs: ['count==201'] },
  hosts: env.K6_TARGET_IP ? { 'domus.localhost': env.K6_TARGET_IP } : undefined,
};

const endpoints = ['login', 'catalog', 'layout', 'workOrders', 'dashboardCold', 'dashboardWarm'];
const metrics = Object.fromEntries(
  endpoints.map((name) => [
    name,
    { duration: new Trend(`${name}_ms`, true), failed: new Counter(`${name}_failures`) },
  ]),
);

function request(name, path, correlationId, token, body) {
  const params = {
    headers: {
      'x-correlation-id': correlationId,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    tags: { name },
    redirects: 0,
    timeout: '5s',
    ...(body ? { responseType: 'text' } : {}),
  };
  const response = body
    ? http.post(origin + path, JSON.stringify(body), params)
    : http.get(origin + path, params);
  const ok = check(
    response,
    {
      '200 with matching correlation ID': (result) =>
        result.status === 200 && result.headers['X-Correlation-Id'] === correlationId,
    },
    { endpoint: name },
  );
  metrics[name].duration.add(response.timings.duration);
  metrics[name].failed.add(ok ? 0 : 1);
  return response;
}

export function setup() {
  if (
    env.K6_DISPOSABLE !== 'true' ||
    !/^[a-z0-9-]{1,32}$/.test(env.K6_RUN_ID ?? '') ||
    !env.K6_SEED_PASSWORD
  ) {
    throw new Error('Load the disposable Kind environment and set the run ID');
  }
  const login = request('login', '/api/v1/auth/login', `k6-${env.K6_RUN_ID}-login`, null, {
    email: 'admin@business.facility.test',
    password: env.K6_SEED_PASSWORD,
    client: 'mobile',
  });
  if (login.status !== 200) throw new Error(`Seeded login returned HTTP ${login.status}`);
  const token = login.json('accessToken');
  if (typeof token !== 'string' || !token)
    throw new Error('Seeded login is missing an access token');
  return { token };
}

export default function ({ token }) {
  const key = `${env.K6_RUN_ID}-${exec.scenario.iterationInTest}`;
  request('catalog', '/api/property/catalog/categories', `k6-${key}-catalog`, token);
  request('layout', '/api/property/nodes', `k6-${key}-layout`, token);
  request(
    'workOrders',
    '/api/maintenance/work-orders?page=1&pageSize=20',
    `k6-${key}-orders`,
    token,
  );
  const dashboard = `/api/maintenance/dashboard/summary?search=k6-${key}`;
  request('dashboardCold', dashboard, `k6-${key}-cold`, token);
  request('dashboardWarm', dashboard, `k6-${key}-warm`, token);
  sleep(1);
}

export function handleSummary(result) {
  const seconds = result.state.testRunDurationMs / 1_000;
  const round = (value) => Number(value.toFixed(3));
  const stats = Object.fromEntries(
    endpoints.map((name) => {
      const duration = result.metrics[`${name}_ms`]?.values;
      const samples = duration?.count ?? 0;
      return [
        name,
        {
          samples,
          failures: result.metrics[`${name}_failures`]?.values.count ?? 0,
          requestsPerSecond: round(samples / seconds),
          p50Ms: samples ? round(duration.med) : null,
          p95Ms: samples ? round(duration['p(95)']) : null,
        },
      ];
    }),
  );
  const samples = Object.values(stats).reduce((sum, endpoint) => sum + endpoint.samples, 0);
  const durations = result.metrics.http_req_duration?.values;
  const report = {
    runId: env.K6_RUN_ID,
    finishedAt: new Date().toISOString(),
    workload: { vus: 2, iterationsPerVu: 20, pauseSeconds: 1, setupLogins: 1 },
    elapsedSeconds: round(seconds),
    total: {
      samples,
      failures: Object.values(stats).reduce((sum, endpoint) => sum + endpoint.failures, 0),
      requestsPerSecond: round(samples / seconds),
      p50Ms: samples ? round(durations.med) : null,
      p95Ms: samples ? round(durations['p(95)']) : null,
    },
    endpoints: stats,
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  return { stdout: text, ...(env.K6_REPORT_PATH ? { [env.K6_REPORT_PATH]: text } : {}) };
}
