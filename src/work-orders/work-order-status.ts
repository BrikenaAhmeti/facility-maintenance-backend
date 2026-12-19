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

export const openWorkOrderStatuses: WorkOrderStatus[] = [
  'reported',
  'assigned',
  'in_progress',
  'waiting_parts',
  'reopened',
];

export const technicianWorkOrderStatuses = ['in_progress', 'waiting_parts', 'done'] as const;

const transitions: Record<WorkOrderStatus, readonly WorkOrderStatus[]> = {
  reported: ['assigned', 'cancelled'],
  assigned: ['in_progress', 'cancelled'],
  in_progress: ['waiting_parts', 'done'],
  waiting_parts: ['in_progress', 'done'],
  done: ['confirmed', 'reopened'],
  confirmed: [],
  reopened: ['assigned'],
  cancelled: [],
};

export function transitionWorkOrder(from: WorkOrderStatus, to: WorkOrderStatus): WorkOrderStatus {
  if (!transitions[from].includes(to)) {
    throw invalidWorkOrderTransition(`A work order cannot go from ${from} to ${to}`);
  }
  return to;
}

export function invalidWorkOrderTransition(message: string) {
  return new ConflictException({ code: 'WORK_ORDER_INVALID_TRANSITION', message });
}
