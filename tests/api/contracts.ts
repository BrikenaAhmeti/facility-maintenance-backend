import { STATUS_CODES } from 'node:http';

export type Check<T> = (value: unknown, field: string) => T;
type Fields<T extends Record<string, Check<unknown>>> = { [K in keyof T]: ReturnType<T[K]> };

export class ContractMismatch extends Error {}

function invalid(field: string, expected: string): never {
  throw new ContractMismatch(`${field}: expected ${expected}`);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function record<T extends Record<string, Check<unknown>>>(fields: T): Check<Fields<T>> {
  return (value, field) => {
    if (!isObject(value)) invalid(field, 'an object');
    for (const [key, check] of Object.entries(fields)) {
      if (!Object.hasOwn(value, key)) invalid(`${field}.${key}`, 'a field');
      check(value[key], `${field}.${key}`);
    }
    if (Object.keys(value).length !== Object.keys(fields).length) {
      invalid(field, 'no extra fields');
    }
    return value as Fields<T>;
  };
}

function list<T>(check: Check<T>): Check<T[]> {
  return (value, field) => {
    if (!Array.isArray(value)) invalid(field, 'an array');
    return value.map((entry, index) => check(entry, `${field}[${index}]`));
  };
}

function oneOf<const T extends string | number | boolean | null>(...options: T[]): Check<T> {
  return (value, field) => {
    const match = options.find((option) => option === value);
    if (match === undefined) invalid(field, 'a contract value');
    return match;
  };
}

function nullable<T>(check: Check<T>): Check<T | null> {
  return (value, field) => (value === null ? null : check(value, field));
}

function string(value: unknown, field: string) {
  if (typeof value !== 'string') invalid(field, 'a string');
  return value;
}

function matching(pattern: RegExp, description: string): Check<string> {
  return (value, field) => {
    const text = string(value, field);
    if (!pattern.test(text)) invalid(field, description);
    return text;
  };
}

function number(value: unknown, field: string) {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(field, 'a number');
  return value;
}

function integer(value: unknown, field: string) {
  const count = number(value, field);
  if (!Number.isInteger(count) || count < 0) invalid(field, 'a nonnegative integer');
  return count;
}

const boolean = oneOf(true, false);
const dateTime = matching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'an ISO timestamp');
const date = matching(/^\d{4}-\d{2}-\d{2}$/, 'an ISO date');
const uuid = matching(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i, 'a UUID');
const mongoId = matching(/^[\da-f]{24}$/i, 'a MongoDB ID');
const nonEmpty = matching(/\S/, 'a nonempty string');

export const tokens = record({
  accessToken: matching(/^[\w-]+\.[\w-]+\.[\w-]+$/, 'a JWT'),
  refreshToken: nonEmpty,
});

const user = {
  userId: uuid,
  orgId: nullable(uuid),
  email: nonEmpty,
  fullName: nonEmpty,
  phone: nullable(string),
  role: oneOf(
    'platform_admin',
    'dispatcher',
    'our_technician',
    'client_admin',
    'client_user',
    'client_technician',
  ),
  skills: list(string),
  unitIds: list(string),
  language: oneOf('en', 'sq'),
  active: boolean,
};

export const profile = record({
  ...user,
  mode: nullable(oneOf('self', 'managed')),
  permissions: list(oneOf('manage_maintenance')),
});

export const teamMember = record({
  ...user,
  status: oneOf('invited', 'active', 'deactivated'),
  cityCodes: list(string),
  allSkills: boolean,
  manageMaintenance: boolean,
  createdAt: dateTime,
});

const nodeType = oneOf('location', 'building', 'floor', 'room', 'area', 'unit');
const nodeFields = {
  id: mongoId,
  clientId: uuid,
  parentId: nullable(mongoId),
  ancestors: list(mongoId),
  type: nodeType,
  name: nonEmpty,
  address: nullable(string),
  siteRef: nullable(uuid),
  city: nullable(string),
  siteBinding: nullable(oneOf('bound', 'ambiguous', 'unmatched')),
  isUnit: boolean,
  covered: nullable(boolean),
  archivedAt: nullable(dateTime),
};
const effectiveNode = { ...nodeFields, effectiveCovered: boolean, unitId: nullable(mongoId) };

export const node = record(nodeFields);
export const nodeDetail = record({
  ...effectiveNode,
  path: list(record({ id: mongoId, name: nonEmpty, type: nodeType })),
});

type TreeNode = Fields<typeof effectiveNode> & { children: TreeNode[] };
const treeNode: Check<TreeNode> = record({
  ...effectiveNode,
  children: list((value, field) => treeNode(value, field)),
});
export const layoutTree = list(treeNode);

export const itemTypes = list(
  record({
    id: mongoId,
    name: record({ en: nonEmpty, sq: nonEmpty }),
    category: nonEmpty,
    clientId: nullable(uuid),
    active: boolean,
  }),
);

export const items = list(
  record({
    id: mongoId,
    nodeId: mongoId,
    itemTypeId: mongoId,
    clientId: uuid,
    name: nonEmpty,
    qrCode: nonEmpty,
    archivedAt: nullable(dateTime),
  }),
);

const shiftHours = { startMinute: integer, endMinute: integer };
const technicianId = { technicianId: uuid };

export const schedule = record({
  orgId: nullable(uuid),
  weekStart: date,
  timeZone: oneOf('Europe/Tirane'),
  templates: list(record(shiftHours)),
  occurrences: list(
    record({
      id: uuid,
      orgId: nullable(uuid),
      ...technicianId,
      ...shiftHours,
      cityCode: nonEmpty,
      weekday: integer,
      date,
      replacementId: nullable(uuid),
      available: boolean,
      effectiveId: uuid,
    }),
  ),
  absences: list(record({ ...technicianId, date })),
  technicians: list(
    record({ userId: uuid, cityCodes: list(string), skills: list(string), allSkills: boolean }),
  ),
  notifyAllQualified: boolean,
});

const workOrderStatus = oneOf(
  'reported',
  'assigned',
  'en_route',
  'in_progress',
  'waiting_parts',
  'done',
  'confirmed',
  'reopened',
  'cancelled',
);
const workOrderFields = {
  id: uuid,
  number: matching(/^WO-\d{4}-\d{5,}$/, 'a work order number'),
  clientId: uuid,
  nodeId: nonEmpty,
  itemId: nullable(nonEmpty),
  locationPath: list(record({ id: nonEmpty, name: nonEmpty, type: nodeType })),
  category: nonEmpty,
  title: nonEmpty,
  description: string,
  priority: oneOf('low', 'normal', 'high', 'urgent'),
  status: workOrderStatus,
  reporterId: nonEmpty,
  assigneeId: nullable(nonEmpty),
  team: oneOf('client', 'platform'),
  dueAt: dateTime,
  acknowledgedAt: nullable(dateTime),
  source: oneOf('manual', 'preventive'),
  createdAt: dateTime,
};

export const workOrder = record(workOrderFields);

const entryFields = { id: uuid, workOrderId: uuid, authorId: nonEmpty, createdAt: dateTime };
const history = record({
  id: uuid,
  workOrderId: uuid,
  fromStatus: nullable(workOrderStatus),
  toStatus: workOrderStatus,
  action: nonEmpty,
  actorId: nonEmpty,
  assigneeId: nullable(nonEmpty),
  reason: nullable(string),
  etaMinMinutes: nullable(integer),
  etaMaxMinutes: nullable(integer),
  note: nullable(string),
  workSummary: nullable(string),
  occurredAt: dateTime,
});

export const workOrderDetail = record({
  ...workOrderFields,
  history: list(history),
  logs: list(record({ ...entryFields, minutes: integer, note: string })),
  parts: list(record({ ...entryFields, name: nonEmpty, quantity: integer, unitPrice: number })),
  attachments: list(
    record({
      ...entryFields,
      kind: oneOf('before', 'after', 'report'),
      contentType: nonEmpty,
      size: integer,
      downloadUrl: nonEmpty,
    }),
  ),
});

const inboxFields = {
  id: matching(/^[\da-f]{64}$/i, 'an inbox ID'),
  type: nonEmpty,
  title: nonEmpty,
  message: nonEmpty,
  createdAt: dateTime,
  readAt: nullable(dateTime),
};
const linkedNotice = record({ ...inboxFields, href: string });
const unlinkedNotice = record(inboxFields);
const inboxEntry = (value: unknown, field: string) =>
  isObject(value) && Object.hasOwn(value, 'href')
    ? linkedNotice(value, field)
    : { ...unlinkedNotice(value, field), href: undefined };

export const inbox = record({
  data: list(inboxEntry),
  meta: record({ page: integer, pageSize: integer, total: integer, totalPages: integer }),
});
export const unread = record({ unreadCount: integer });

export type Expected<T> = {
  status: number;
  shape: string;
  check: Check<T>;
  errorCode?: string | null;
};

export function json<T>(status: number, shape: string, check: Check<T>): Expected<T> {
  return { status, shape, check };
}

export const noContent = json(204, 'empty body', (value, field) => {
  if (value !== undefined) invalid(field, 'an empty response');
  return true;
});

export function apiError(status: number, message: string, code?: string, detail?: string) {
  const details: Check<unknown> =
    detail === undefined
      ? oneOf(null)
      : (value, field) => {
          const entries = list(oneOf(detail))(value, field);
          if (entries.length !== 1) invalid(field, 'one validation error');
          return entries;
        };
  return {
    ...json(
      status,
      'API error',
      record({
        statusCode: oneOf(status),
        ...(code === undefined ? {} : { code: oneOf(code) }),
        error: oneOf(STATUS_CODES[status] ?? 'Error'),
        message: oneOf(message),
        details,
        path: string,
        timestamp: dateTime,
        correlationId: uuid,
      }),
    ),
    errorCode: code ?? null,
  };
}
