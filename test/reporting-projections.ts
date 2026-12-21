import { inArray } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { Database } from '../src/database/database';
import {
  clientAccessProjections,
  clientPlanProjections,
  nodeProjections,
  platformAccessProjections,
} from '../src/database/maintenance-schema';
import type { MaintenanceProjections } from '../src/projections/maintenance-projections';
import type { LocationSegment } from '../src/projections/projection-events';
import type {
  ClientAccessSnapshotEvent,
  ClientMember,
  ClientPlanSnapshotEvent,
  NodeSnapshotEvent,
} from '../src/projections/snapshot-events';

type PlatformRole = (typeof platformAccessProjections.$inferSelect)['role'];

export function seedPlatformAccess(
  database: Database['client'],
  members: ReadonlyArray<readonly [userId: string, role: PlatformRole]>,
) {
  return database
    .insert(platformAccessProjections)
    .values(members.map(([userId, role]) => ({ userId, role, active: true, revision: 1 })))
    .onConflictDoNothing();
}

export function reportingMember(
  userId: string,
  role: ClientMember['role'],
  unitIds: string[] = [],
) {
  return { userId, role, unitIds, active: true, status: 'active', skills: [] };
}

export function reportingClient(
  orgId: string,
  mode: ClientPlanSnapshotEvent['mode'],
  members: ClientMember[],
  siteRef: string,
  category = 'electrical',
) {
  const day = 86_400_000;
  const shared = {
    orgId,
    mode,
    membershipRevision: 1,
    startsAt: new Date(Date.now() - day).toISOString(),
    endsAt: new Date(Date.now() + day).toISOString(),
    paidThrough: null,
    graceEndsAt: null,
    cancelAt: null,
    grantExpiresAt: null,
  };
  const access: ClientAccessSnapshotEvent = {
    ...shared,
    active: true,
    manualHold: false,
    billingSuspendedAt: null,
    members,
  };
  const plan: ClientPlanSnapshotEvent = {
    ...shared,
    subscriptionId: randomUUID(),
    demo: false,
    planVersionId: randomUUID(),
    planCode: mode === 'self' ? 'team' : 'comfort',
    planVersion: 2,
    segmentCode: 'building_with_units',
    billingPeriod: 'monthly',
    sites: [
      {
        ref: siteRef,
        name: 'Main site',
        city: 'Tirana',
        address: '10 Main Street',
        scope: 'building_with_units',
        coveredUnitCount: 10,
        addOns: [],
      },
    ],
    categories:
      mode === 'managed' ? [{ categoryCode: category, covered: true, emergencyOnly: false }] : [],
    items: [],
    addOns: [],
    limits: null,
    hours:
      mode === 'managed'
        ? Array.from({ length: 7 }, (_, day) => ({
            isoWeekday: day + 1,
            opensAt: '00:00:00',
            closesAt: '24:00:00',
            timeZone: 'Europe/Tirane',
          }))
        : [],
  };
  return { access, plan };
}

export function reportingNode(
  clientId: string,
  siteRef: string,
  path: LocationSegment[],
  unitId: string | null = null,
): NodeSnapshotEvent {
  const node = path[path.length - 1];
  return {
    id: node.id,
    nodeId: node.id,
    name: node.name,
    type: node.type,
    clientId,
    parentId: path.at(-2)?.id ?? null,
    ancestors: path.slice(0, -1).map(({ id }) => id),
    address: path.length === 1 ? '10 Main Street' : null,
    siteRef,
    city: 'Tirana',
    siteBinding: path.length === 1 ? 'bound' : null,
    isUnit: node.id === unitId,
    covered: path.length === 1 ? true : null,
    unitId,
    path,
    effectiveCovered: true,
    active: true,
    archivedAt: null,
  };
}

export async function seedReportingClient(
  projections: MaintenanceProjections,
  { access, plan }: ReturnType<typeof reportingClient>,
  nodes: NodeSnapshotEvent[],
) {
  await projections.saveClientAccess(access);
  await projections.saveClientPlan(plan);
  for (const data of nodes) {
    await projections.saveNodeSnapshot({
      type: 'NodeSnapshot',
      version: 1,
      producer: 'property',
      data,
      eventId: randomUUID(),
      occurredAt: new Date(),
    });
  }
}

export async function clearReportingClients(database: Database['client'], clients: string[]) {
  await database.delete(nodeProjections).where(inArray(nodeProjections.clientId, clients));
  await database
    .delete(clientAccessProjections)
    .where(inArray(clientAccessProjections.orgId, clients));
  await database.delete(clientPlanProjections).where(inArray(clientPlanProjections.orgId, clients));
}
