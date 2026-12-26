import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ContractMismatch, isObject, type Expected } from './contracts';

const ports = { identity: 3001, property: 3002, maintenance: 3000, notifications: 3003 };
type Service = keyof typeof ports;
type Target = 'local' | 'cluster';
type Outcome = 'pass' | 'fail' | 'skipped';
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
type Endpoint = [service: Service, method: Method, route: `/${string}`];

type RequestInput = {
  token?: string;
  id?: string;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
  idempotency?: { key: string };
};

export type FixtureUser = { token: string; orgId: string; userId: string };

type Retry = { status: number; code: string; freshKey?: true };
type Conditions<T> = {
  verify?: (body: T) => boolean;
  poll?: boolean;
  retry?: readonly Retry[];
  assertion?: string;
  skip?: string;
};

type InputCounts = { headers: number; pathParams: number; queryParams: number; bodyFields: number };
type Actual = {
  status: number | null;
  bodyKind: string;
  fieldCount?: number;
  itemCount?: number;
  errorCode?: string | null;
  problems: string[];
};
type Result = {
  name: string;
  service: Service;
  method: Method;
  route: string;
  outcome: Outcome;
  reason?: string;
  inputs: InputCounts;
  attempts: number;
  retryStatuses: number[];
  expected: Pick<Expected<unknown>, 'status' | 'shape' | 'errorCode'> & { assertion?: string };
  actual: Actual | null;
};

const emptyInputs = { headers: 0, pathParams: 0, queryParams: 0, bodyFields: 0 };
const commitPattern = /^[a-f0-9]{40}$/;

function commitId(cwd: string) {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    return commitPattern.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

function baseUrl(value: string) {
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return;
    const path = url.pathname.replace(/\/+$/, '') || '/api/v1';
    url.pathname = `${path}/`;
    return url;
  } catch {
    return;
  }
}

function config() {
  const selected = process.env.API_TEST_TARGET ?? 'local';
  const target: Target = selected === 'cluster' ? 'cluster' : 'local';
  const blockers: string[] = [];
  if (selected !== target) blockers.push('API_TEST_TARGET must be local or cluster');
  if (process.env.API_TEST_DISPOSABLE !== 'true')
    blockers.push('Set API_TEST_DISPOSABLE=true for a disposable database and broker');
  const password = process.env.API_TEST_SEED_PASSWORD?.trim()
    ? process.env.API_TEST_SEED_PASSWORD
    : undefined;
  if (!password) blockers.push('API_TEST_SEED_PASSWORD is missing');
  const safeToRun = blockers.length === 0;
  const urls: Partial<Record<Service, URL>> = {};
  const services = Object.keys(ports) as Service[];
  const serviceCommits = Object.fromEntries(
    services.map((service) => {
      const serviceKey = service.toUpperCase();
      const urlKey = `API_TEST_${target.toUpperCase()}_${serviceKey}_URL`;
      const fallback = target === 'local' ? `http://127.0.0.1:${ports[service]}/api/v1` : '';
      urls[service] = baseUrl(process.env[urlKey] ?? fallback);
      if (!urls[service]) blockers.push(`${urlKey} is missing or invalid`);
      const commitKey = `API_TEST_${serviceKey}_COMMIT`;
      const commit = process.env[commitKey];
      if (
        urls[service] &&
        ((target === 'cluster' && !commit) || (commit && !commitPattern.test(commit)))
      ) {
        blockers.push(`${commitKey} must be a full Git commit ID`);
      }
      return [service, commit && commitPattern.test(commit) ? commit : null];
    }),
  );
  const runnerCommit = commitId(resolve(__dirname, '../../../../'));
  return {
    target,
    safeToRun,
    urls,
    password,
    blockers,
    commits: { runner: runnerCommit, ...serviceCommits },
  };
}

function inspectBody(value: unknown): Omit<Actual, 'status' | 'problems'> {
  if (Array.isArray(value)) return { bodyKind: 'array', itemCount: value.length };
  if (isObject(value)) return { bodyKind: 'object', fieldCount: Object.keys(value).length };
  if (value === undefined) return { bodyKind: 'empty' };
  return { bodyKind: value === null ? 'null' : typeof value };
}

function transportProblem(error: unknown) {
  if (error instanceof Error && error.name === 'TimeoutError') return 'Request timed out';
  const code = error instanceof Error && isObject(error.cause) ? error.cause.code : undefined;
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ECONNRESET') return code;
  return 'HTTP request failed';
}

export class HttpRunner {
  private readonly config = config();
  private readonly startedAt = new Date();
  private readonly results: Result[] = [];

  get password() {
    return this.config.password;
  }

  private record(result: Result) {
    this.results.push(result);
    const detail = result.reason ?? result.actual?.problems.join(', ');
    console.log(`${result.outcome.toUpperCase()} ${result.name}${detail ? ` (${detail})` : ''}`);
  }

  async check<T>(
    name: string,
    [service, method, route]: Endpoint,
    input: RequestInput | undefined,
    { status, shape, check, errorCode }: Expected<T>,
    conditions: Conditions<T> = {},
  ): Promise<T | undefined> {
    const result: Result = {
      name,
      service,
      method,
      route,
      outcome: 'skipped',
      inputs: emptyInputs,
      attempts: 0,
      retryStatuses: [],
      expected: { status, shape, errorCode, assertion: conditions.assertion },
      actual: null,
    };
    const base = this.config.urls[service];
    if (!this.config.safeToRun || !base || !input) {
      result.reason = !this.config.safeToRun
        ? 'Run configuration is incomplete'
        : !base
          ? 'Service URL is unavailable'
          : (conditions.skip ?? 'A required fixture is unavailable');
      this.record(result);
      return;
    }

    const requestPath = route.replace(':id', () => encodeURIComponent(input.id ?? ''));
    const url = new URL(requestPath.slice(1), base);
    url.search = new URLSearchParams(input.query).toString();
    const correlationId = randomUUID();
    const headers = new Headers({
      accept: 'application/json',
      'x-correlation-id': correlationId,
      ...(input.idempotency ? { 'idempotency-key': input.idempotency.key } : {}),
      ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
      ...(input.body ? { 'content-type': 'application/json' } : {}),
    });
    result.inputs = {
      headers: [...headers.keys()].length,
      pathParams: Number(input.id !== undefined),
      queryParams: Object.keys(input.query ?? {}).length,
      bodyFields: Object.keys(input.body ?? {}).length,
    };

    const expires = Date.now() + 30_000;
    const body = input.body && JSON.stringify(input.body);
    while (true) {
      result.attempts++;
      let response: Response;
      let raw: string;
      try {
        response = await fetch(url, {
          method,
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(5_000),
        });
        raw = await response.text();
      } catch (error) {
        result.actual = {
          status: null,
          bodyKind: 'no response',
          problems: [transportProblem(error)],
        };
        break;
      }

      const actual: Actual = { status: response.status, bodyKind: 'empty', problems: [] };
      result.actual = actual;
      if (response.status !== status)
        actual.problems.push(`HTTP ${response.status}, expected ${status}`);
      let value: unknown;
      try {
        value = raw ? (JSON.parse(raw) as unknown) : undefined;
        Object.assign(actual, inspectBody(value));
      } catch {
        actual.bodyKind = 'non-JSON';
        actual.problems.push('The response body is not JSON');
      }
      const code = response.status >= 400 && isObject(value) ? value.code : undefined;
      const retry = conditions.retry?.find(
        ({ status, code: expectedCode }) => response.status === status && code === expectedCode,
      );
      if (response.status >= 400) {
        actual.errorCode =
          typeof code === 'string' ? (code === errorCode || retry ? code : 'unrecognized') : null;
      }
      if (retry && Date.now() < expires) {
        result.retryStatuses.push(response.status);
        if (retry.freshKey && input.idempotency) {
          input.idempotency.key = randomUUID();
          headers.set('idempotency-key', input.idempotency.key);
        }
        await delay(350);
        continue;
      }

      if (
        status !== 204 &&
        !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
      ) {
        actual.problems.push('Expected an application/json response');
      }
      if (
        status >= 400 &&
        (actual.errorCode !== errorCode ||
          !isObject(value) ||
          value.path !== `/api/v1${requestPath}` ||
          value.correlationId !== correlationId ||
          response.headers.get('x-correlation-id') !== correlationId)
      ) {
        actual.problems.push('Error code, path or correlation ID did not match');
      }
      if (actual.problems.length) break;

      let checked: T;
      try {
        checked = check(value, 'body');
      } catch (error) {
        actual.problems.push(
          error instanceof ContractMismatch ? error.message : 'Response validation failed',
        );
        break;
      }
      if (conditions.verify && !conditions.verify(checked)) {
        if (conditions.poll && Date.now() < expires) {
          result.retryStatuses.push(response.status);
          await delay(350);
          continue;
        }
        actual.problems.push(conditions.assertion ?? 'Response values did not match');
        break;
      }
      result.outcome = 'pass';
      this.record(result);
      return checked;
    }
    result.outcome = 'fail';
    this.record(result);
  }

  block(reason: string) {
    this.config.blockers.push(reason);
  }

  async finish() {
    const { target, blockers, commits } = this.config;
    const totals = { pass: 0, fail: 0, skipped: 0 };
    const inputs = { ...emptyInputs, requests: 0 };
    for (const result of this.results) {
      totals[result.outcome]++;
      inputs.requests += result.attempts;
      for (const key of Object.keys(emptyInputs) as Array<keyof InputCounts>) {
        inputs[key] += result.inputs[key] * result.attempts;
      }
    }
    const report = {
      target,
      startedAt: this.startedAt.toISOString(),
      commits,
      totals,
      inputs,
      blockers,
      cases: this.results,
    };
    const directory = process.env.API_TEST_REPORT_DIR
      ? resolve(process.env.API_TEST_REPORT_DIR)
      : resolve(__dirname, '../../../../tests/reports');
    const path = join(directory, `${target}.json`);
    const pending = `${path}.${randomUUID()}.tmp`;
    await mkdir(directory, { recursive: true });
    await writeFile(pending, `${JSON.stringify(report, null, 2)}\n`);
    await rename(pending, path);
    for (const blocker of blockers) console.error(blocker);
    console.log(`${totals.pass} passed, ${totals.fail} failed, ${totals.skipped} skipped. ${path}`);
    if (totals.fail || blockers.length) process.exitCode = 1;
  }
}
