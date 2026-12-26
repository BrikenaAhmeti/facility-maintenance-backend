import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { apiError, inbox, items, json, unread, workOrder, workOrderDetail } from './contracts';
import type { FixtureUser, HttpRunner } from './http-runner';

type Asset = ReturnType<typeof items>[number];
const reportSync = [
  { status: 404, code: 'ITEM_NOT_FOUND', freshKey: true },
  { status: 503, code: 'PROPERTY_SNAPSHOT_UNAVAILABLE' },
] as const;

export async function checkWorkOrders(
  runner: HttpRunner,
  owner: FixtureUser | undefined,
  technician: FixtureUser | undefined,
  canAssign: boolean,
  assets: { covered?: Asset; uncovered?: Asset },
  label: string,
) {
  await runner.check(
    'Read a missing work order',
    ['maintenance', 'GET', '/work-orders/:id'],
    owner && { token: owner.token, id: randomUUID() },
    apiError(404, 'Work order not found', 'WORK_ORDER_NOT_FOUND'),
  );

  const title = `${label} electrical repair`;
  const description = 'Disposable fixture for the work order lifecycle.';
  const report = { title, description, priority: 'normal' };
  await runner.check(
    'Reject a report for an uncovered asset',
    ['maintenance', 'POST', '/work-orders'],
    owner &&
      assets.uncovered && {
        token: owner.token,
        idempotency: { key: randomUUID() },
        body: { ...report, itemId: assets.uncovered.id },
      },
    apiError(422, 'Item is not covered', 'ITEM_NOT_COVERED'),
    { retry: reportSync },
  );

  const request = owner &&
    assets.covered && {
      token: owner.token,
      idempotency: { key: randomUUID() },
      body: { ...report, itemId: assets.covered.id },
    };
  const created = await runner.check(
    'Report a covered asset',
    ['maintenance', 'POST', '/work-orders'],
    request,
    json(201, 'work order', workOrder),
    {
      retry: reportSync,
      verify: (row) =>
        row.itemId === assets.covered?.id &&
        row.nodeId === assets.covered?.nodeId &&
        row.clientId === owner?.orgId &&
        row.reporterId === owner?.userId &&
        row.locationPath.at(-1)?.id === row.nodeId &&
        row.category === 'electrical' &&
        row.title === title &&
        row.description === description &&
        row.priority === 'normal' &&
        row.status === 'reported' &&
        row.assigneeId === null &&
        row.team === 'client' &&
        row.source === 'manual',
      assertion: 'The reported order matches the asset, reporter, location and self-managed team',
    },
  );
  await runner.check(
    'Replay the same idempotent report',
    ['maintenance', 'POST', '/work-orders'],
    created ? request : undefined,
    json(201, 'work order', workOrder),
    {
      verify: (row) => isDeepStrictEqual(row, created),
      assertion: 'The original work order and response are returned unchanged',
    },
  );

  const orderInput = owner && created && { token: owner.token, id: created.id };
  await runner.check(
    'The duplicate report leaves one creation history entry',
    ['maintenance', 'GET', '/work-orders/:id'],
    orderInput,
    json(200, 'work order details', workOrderDetail),
    {
      verify: (row) =>
        row.id === created?.id &&
        row.history.length === 1 &&
        row.history[0].action === 'reported' &&
        row.history[0].toStatus === 'reported',
      assertion: 'The reported order has one creation history entry',
    },
  );

  const assigned = await runner.check(
    'Assign the eligible technician',
    ['maintenance', 'PATCH', '/work-orders/:id/assignment'],
    canAssign && orderInput && technician
      ? { ...orderInput, body: { assigneeId: technician.userId } }
      : undefined,
    json(200, 'work order', workOrder),
    {
      verify: (row) =>
        row.id === created?.id &&
        row.status === 'assigned' &&
        row.assigneeId === technician?.userId,
      assertion: 'The order is assigned to the fixture technician',
    },
  );
  const technicianInput = technician && assigned && { token: technician.token, id: assigned.id };
  const acknowledged = await runner.check(
    'Acknowledge the assignment',
    ['maintenance', 'POST', '/work-orders/:id/acknowledge'],
    technicianInput,
    json(200, 'work order', workOrder),
    {
      verify: (row) =>
        row.id === assigned?.id && row.status === 'assigned' && row.acknowledgedAt !== null,
      assertion: 'Acknowledgement records its time and preserves assignment',
    },
  );

  const workSummary = 'Inspected and repaired the test fixture.';
  const doneInput = technicianInput && {
    ...technicianInput,
    body: { status: 'done', workSummary },
  };
  const earlyFinish = await runner.check(
    'Reject finishing an assigned work order before it starts',
    ['maintenance', 'PATCH', '/work-orders/:id/status'],
    acknowledged ? doneInput : undefined,
    apiError(409, 'A work order cannot go from assigned to done', 'WORK_ORDER_INVALID_TRANSITION'),
  );
  const started = await runner.check(
    'Start the work order',
    ['maintenance', 'PATCH', '/work-orders/:id/status'],
    earlyFinish && technicianInput && { ...technicianInput, body: { status: 'in_progress' } },
    json(200, 'work order', workOrder),
    {
      verify: (row) => row.id === assigned?.id && row.status === 'in_progress',
      assertion: 'The assigned work order is now in progress',
    },
  );
  const done = await runner.check(
    'Complete the work order with a summary',
    ['maintenance', 'PATCH', '/work-orders/:id/status'],
    started ? doneInput : undefined,
    json(200, 'work order', workOrder),
    {
      verify: (row) => row.id === assigned?.id && row.status === 'done',
      assertion: 'The work order is done',
    },
  );
  const confirmed = await runner.check(
    'Confirm the completed work order',
    ['maintenance', 'POST', '/work-orders/:id/confirm'],
    done ? orderInput : undefined,
    json(200, 'work order', workOrder),
    {
      verify: (row) => row.id === assigned?.id && row.status === 'confirmed',
      assertion: 'The work order is confirmed',
    },
  );
  await runner.check(
    'Read the confirmed work order and its lifecycle history',
    ['maintenance', 'GET', '/work-orders/:id'],
    confirmed ? orderInput : undefined,
    json(200, 'work order details', workOrderDetail),
    {
      verify: (row) =>
        row.id === confirmed?.id &&
        row.status === 'confirmed' &&
        row.history.every(({ workOrderId }) => workOrderId === row.id) &&
        isDeepStrictEqual(
          row.history.map(({ action, toStatus }) => [action, toStatus]),
          [
            ['reported', 'reported'],
            ['assigned', 'assigned'],
            ['acknowledged', 'assigned'],
            ['status_changed', 'in_progress'],
            ['status_changed', 'done'],
            ['confirmed', 'confirmed'],
          ],
        ) &&
        row.history[4]?.workSummary === workSummary,
      assertion:
        'History records the six successful changes in order and includes the completion summary',
    },
  );

  return assigned?.id;
}

export async function checkInbox(
  runner: HttpRunner,
  owner: FixtureUser | undefined,
  orderId: string | undefined,
) {
  await runner.check(
    'Read inbox unread count',
    ['notifications', 'GET', '/notifications/unread-count'],
    owner && { token: owner.token },
    json(200, 'unread count', unread),
  );
  const input = owner && { token: owner.token, query: { page: '1', pageSize: '20' } };
  const isAssignment = ({ type, href }: ReturnType<typeof inbox>['data'][number]) =>
    type === 'WorkOrderAssigned' && href === `work-orders/${orderId}`;
  const page = await runner.check(
    'Receive the fixture assignment in the owner inbox',
    ['notifications', 'GET', '/notifications'],
    orderId ? input : undefined,
    json(200, 'paginated inbox', inbox),
    {
      verify: ({ data, meta }) =>
        meta.page === 1 &&
        meta.pageSize === 20 &&
        meta.totalPages === Math.ceil(meta.total / meta.pageSize) &&
        data.some((entry) => isAssignment(entry) && entry.readAt === null),
      assertion: 'Page one contains the unread assignment for the fixture order',
      poll: true,
    },
  );
  const notice = page?.data.find(isAssignment);
  const marked = await runner.check(
    'Mark the fixture inbox entry read',
    ['notifications', 'PATCH', '/notifications/:id/read'],
    owner && notice && { token: owner.token, id: notice.id },
    json(200, 'unread count', unread),
  );
  await runner.check(
    'Read the fixture inbox entry after marking it read',
    ['notifications', 'GET', '/notifications'],
    marked ? input : undefined,
    json(200, 'paginated inbox', inbox),
    {
      verify: ({ data }) =>
        data.some(
          (entry) => entry.id === notice?.id && isAssignment(entry) && entry.readAt !== null,
        ),
      assertion: 'The same fixture entry has a read timestamp',
    },
  );
}
