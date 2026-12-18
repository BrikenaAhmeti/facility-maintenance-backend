import { ConflictException } from '@nestjs/common';

export const workOrderStatuses = [
  'reported',
  'assigned',
  'in_progress',
  'waiting_parts',
  'done',
  'confirmed',
  'reopened',
  'cancelled',
] as const;

export type WorkOrderStatus = (typeof workOrderStatuses)[number];

const transitions: Record<WorkOrderStatus, readonly WorkOrderStatus[]> = {
  reported: ['assigned', 'cancelled'],
  assigned: ['in_progress', 'cancelled'],
  in_progress: ['waiting_parts'],
  waiting_parts: ['done'],
  done: ['confirmed', 'reopened'],
  confirmed: [],
  reopened: ['assigned'],
  cancelled: [],
};

export function transitionWorkOrder(from: WorkOrderStatus, to: WorkOrderStatus): WorkOrderStatus {
  if (!transitions[from].includes(to)) {
    throw new ConflictException({
      code: 'WORK_ORDER_INVALID_TRANSITION',
      message: `A work order cannot go from ${from} to ${to}`,
    });
  }
  return to;
}
