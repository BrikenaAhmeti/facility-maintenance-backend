import { ServiceUnavailableException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { nodeProjections } from '../database/maintenance-schema';
import type {
  ClientAccessSnapshotEvent,
  ClientPlanSnapshotEvent,
  PlanSite,
} from '../projections/snapshot-events';
import type { AuthenticatedUser } from '../shared/auth-decorators';
import type { WorkOrderPriority } from './work-order-dto';

type Term = Pick<ClientPlanSnapshotEvent, 'endsAt' | 'graceEndsAt' | 'cancelAt' | 'grantExpiresAt'>;

const catalogCategories = new Set(['electrical', 'plumbing', 'hvac', 'elevator']);

export const siteRoot = alias(nodeProjections, 'site_root');
export const siteRootJoin = and(
  eq(siteRoot.nodeId, nodeProjections.rootId),
  eq(siteRoot.clientId, nodeProjections.clientId),
  eq(siteRoot.nodeId, siteRoot.rootId),
);

function inTerm(term: Term, now: Date) {
  const expiresAt = term.cancelAt ?? term.graceEndsAt ?? term.endsAt ?? term.grantExpiresAt;
  return !expiresAt || now.getTime() < Date.parse(expiresAt);
}

export function hasClientAccess(access: ClientAccessSnapshotEvent, now: Date) {
  return (
    access.active &&
    !access.manualHold &&
    !access.billingSuspendedAt &&
    (access.startsAt == null ||
      (typeof access.startsAt === 'string' && Date.parse(access.startsAt) <= now.getTime())) &&
    inTerm(access, now)
  );
}

export function activeClientMember(
  access: ClientAccessSnapshotEvent,
  user: AuthenticatedUser,
  now: Date,
) {
  if (access.orgId !== user.orgId || !hasClientAccess(access, now)) return;
  return access.members.find(
    ({ userId, active, role }) => userId === user.sub && active && user.roles.includes(role),
  );
}

export function clientPlanUnavailable() {
  return new ServiceUnavailableException({
    code: 'CLIENT_PLAN_UNAVAILABLE',
    message: 'The client access and plan are still syncing',
  });
}

export function currentPaidPlan(
  access: ClientAccessSnapshotEvent,
  plan: ClientPlanSnapshotEvent | null,
  now: Date,
) {
  if (!plan || plan.membershipRevision !== access.membershipRevision || plan.mode !== access.mode) {
    throw clientPlanUnavailable();
  }
  return plan.subscriptionId && plan.planVersionId && plan.endsAt && inTerm(plan, now)
    ? plan
    : undefined;
}

export function siteCoversUnit(
  plan: ClientPlanSnapshotEvent,
  site: PlanSite,
  unitId: string | null,
) {
  return (
    !unitId ||
    (site.scope !== 'common_areas' &&
      plan.segmentCode !== 'building_shared_only' &&
      site.coveredUnitCount !== 0)
  );
}

export function categoryCovered(
  plan: ClientPlanSnapshotEvent,
  site: PlanSite,
  category: string,
  itemTypeId: string | null,
  priority: WorkOrderPriority,
) {
  if (plan.mode === 'self') return itemTypeId !== null || catalogCategories.has(category);

  const rule =
    plan.items.find((item) => item.itemTypeId === itemTypeId) ??
    plan.categories.find((entry) => entry.categoryCode === category);
  if (rule) return rule.covered && (!rule.emergencyOnly || priority === 'urgent');

  const addOn = { hvac: 'heating', elevator: 'elevator_coordination' };
  return site.addOns.some(
    ({ code }) => (category === 'hvac' || category === 'elevator') && code === addOn[category],
  );
}
