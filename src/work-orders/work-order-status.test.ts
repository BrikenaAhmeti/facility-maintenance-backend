import { ConflictException } from '@nestjs/common';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transitionWorkOrder, workOrderStatuses } from './work-order-status';

const allowed = new Set([
  'reported:assigned',
  'reported:cancelled',
  'assigned:in_progress',
  'assigned:en_route',
  'en_route:in_progress',
  'assigned:cancelled',
  'in_progress:waiting_parts',
  'in_progress:done',
  'waiting_parts:in_progress',
  'waiting_parts:done',
  'done:confirmed',
  'done:reopened',
  'reopened:assigned',
]);

for (const from of workOrderStatuses) {
  for (const to of workOrderStatuses) {
    if (allowed.has(`${from}:${to}`)) {
      test(`allows ${from} to ${to}`, () => assert.equal(transitionWorkOrder(from, to), to));
    } else {
      test(`rejects ${from} to ${to}`, () => {
        assert.throws(
          () => transitionWorkOrder(from, to),
          (error) => {
            assert.ok(error instanceof ConflictException);
            assert.equal(error.getStatus(), 409);
            assert.partialDeepStrictEqual(error.getResponse(), {
              code: 'WORK_ORDER_INVALID_TRANSITION',
            });
            return true;
          },
        );
      });
    }
  }
}
