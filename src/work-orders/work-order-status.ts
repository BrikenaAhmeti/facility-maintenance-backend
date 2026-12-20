import { ConflictException } from '@nestjs/common';

export const workOrderStatuses = [
  'reported',
  'assigned',
  'en_route',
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
  'en_route',
  'in_progress',
  'waiting_parts',
  'reopened',
];

export const technicianWorkOrderStatuses = [
  'en_route',
  'in_progress',
  'waiting_parts',
  'done',
] as const;

export const claimableWorkOrderStatuses = ['reported', 'reopened'] as const;

export function isClaimableWorkOrder(status: WorkOrderStatus) {
  return claimableWorkOrderStatuses.some((claimable) => claimable === status);
}

const transitions: Record<WorkOrderStatus, readonly WorkOrderStatus[]> = {
  reported: ['assigned', 'cancelled'],
  assigned: ['en_route', 'in_progress', 'cancelled'],
  en_route: ['in_progress'],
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
