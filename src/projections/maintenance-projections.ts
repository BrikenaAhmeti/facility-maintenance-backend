import { Injectable } from '@nestjs/common';
import { and, eq, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { DashboardCache } from '../dashboard/dashboard-cache';
import { Database } from '../database/database';
import {
  clientAccessProjections,
  clientModeProjections,
  clientPlanProjections,
  clientTeamProjections,
  itemProjections,
  nodeProjections,
  platformAccessProjections,
  technicianProjections,
} from '../database/maintenance-schema';
import { InvalidEventError } from '../shared/event';
import {
  lockWorkOrderSiteUsage,
  queueWorkOrderSiteUsage,
} from '../work-orders/work-order-site-usage';
import type {
  ClientStateEvent,
  ItemEvent,
  NodeChangedEvent,
  ProjectionEvent,
  UserStateEvent,
} from './projection-events';
import type {
  ClientAccessSnapshotEvent,
  ClientPlanSnapshotEvent,
  ItemSnapshotEvent,
  NodeSnapshotEvent,
} from './snapshot-events';
import type { ClientTeamSnapshotEvent, PlatformTeamMemberSnapshotEvent } from './team-events';

type ProjectionTransaction = Parameters<Parameters<Database['client']['transaction']>[0]>[0];

function excluded(column: AnyPgColumn) {
  return sql`excluded.${sql.identifier(column.name)}`;
}

function newerEvent({ occurredAt, eventId }: { occurredAt: AnyPgColumn; eventId: AnyPgColumn }) {
  return sql`(${occurredAt}, ${eventId}) < (${excluded(occurredAt)}, ${excluded(eventId)})`;
}

function saveTeamTechnicians(
  transaction: ProjectionTransaction | Database['client'],
  rows: (typeof technicianProjections.$inferInsert)[],
) {
  return transaction
    .insert(technicianProjections)
    .values(rows)
    .onConflictDoUpdate({
      target: technicianProjections.userId,
      set: {
        orgId: excluded(technicianProjections.orgId),
        role: excluded(technicianProjections.role),
        skills: excluded(technicianProjections.skills),
        cityCodes: excluded(technicianProjections.cityCodes),
        allSkills: excluded(technicianProjections.allSkills),
        active: excluded(technicianProjections.active),
        teamRevision: excluded(technicianProjections.teamRevision),
        occurredAt: excluded(technicianProjections.occurredAt),
        eventId: excluded(technicianProjections.eventId),
      },
      setWhere: or(
        isNull(technicianProjections.teamRevision),
        lt(technicianProjections.teamRevision, excluded(technicianProjections.teamRevision)),
      ),
    });
}

function saveLocations(
  transaction: ProjectionTransaction,
  rows: (typeof itemProjections.$inferInsert)[],
) {
  return transaction
    .insert(itemProjections)
    .values(rows)
    .onConflictDoUpdate({
      target: itemProjections.itemId,
      set: {
        nodeId: excluded(itemProjections.nodeId),
        covered: excluded(itemProjections.covered),
        unitId: excluded(itemProjections.unitId),
        locationPath: excluded(itemProjections.locationPath),
        archived: excluded(itemProjections.archived),
        occurredAt: excluded(itemProjections.occurredAt),
        eventId: excluded(itemProjections.eventId),
      },
      setWhere: and(
        eq(itemProjections.clientId, excluded(itemProjections.clientId)),
        isNull(itemProjections.itemTypeId),
        newerEvent(itemProjections),
      ),
    });
}

@Injectable()
export class MaintenanceProjections {
  constructor(
    private readonly database: Database,
    private readonly dashboard: DashboardCache,
  ) {}

  async saveItem({ data, type, occurredAt, eventId }: ProjectionEvent<ItemEvent>) {
    const { itemId, clientId, nodeId, category, covered, unitId, locationPath } = data;
    await this.database.client.transaction(async (transaction) => {
      await saveLocations(transaction, [
        {
          itemId,
          clientId,
          nodeId,
          covered,
          unitId,
          locationPath,
          archived: type === 'ItemRemoved',
          occurredAt,
          eventId,
        },
      ]);
      await transaction
        .update(itemProjections)
        .set({ category, categoryOccurredAt: occurredAt, categoryEventId: eventId })
        .where(
          and(
            eq(itemProjections.itemId, itemId),
            eq(itemProjections.clientId, clientId),
            isNull(itemProjections.itemTypeId),
            or(
              isNull(itemProjections.categoryOccurredAt),
              sql`(${itemProjections.categoryOccurredAt}, ${itemProjections.categoryEventId}) < (${occurredAt.toISOString()}::timestamptz, ${eventId})`,
            ),
          ),
        );
    });
  }

  async saveItemSnapshot({ data, occurredAt, eventId }: ProjectionEvent<ItemSnapshotEvent>) {
    const { itemId, clientId, nodeId, itemTypeId, siteRef, city, category, covered, unitId } = data;
    if (data.locationPath.at(-1)?.id !== nodeId) {
      throw new InvalidEventError('ItemSnapshot path does not match its node');
    }
    const fields = {
      nodeId,
      itemTypeId,
      siteRef,
      city,
      category,
      covered,
      unitId,
      locationPath: data.locationPath,
      archived: data.archivedAt !== null,
      categoryOccurredAt: occurredAt,
      categoryEventId: eventId,
      occurredAt,
      eventId,
    };
    await this.database.client
      .insert(itemProjections)
      .values({ itemId, clientId, ...fields })
      .onConflictDoUpdate({
        target: itemProjections.itemId,
        set: fields,
        setWhere: and(
          eq(itemProjections.clientId, clientId),
          or(isNull(itemProjections.itemTypeId), newerEvent(itemProjections)),
        ),
      });
  }

  async saveNodeSnapshot({ data, occurredAt, eventId }: ProjectionEvent<NodeSnapshotEvent>) {
    const { nodeId, clientId, siteRef, city, unitId, path, effectiveCovered, active, archivedAt } =
      data;
    const rootId = path[0]?.id;
    if (!rootId || path.at(-1)?.id !== nodeId) {
      throw new InvalidEventError('NodeSnapshot path does not match its node');
    }
    const fields = {
      rootId,
      siteRef,
      city,
      unitId,
      locationPath: path,
      covered: effectiveCovered,
      active: active && archivedAt === null,
      occurredAt,
      eventId,
    };
    const { rowCount } = await this.database.client
      .insert(nodeProjections)
      .values({ nodeId, clientId, ...fields })
      .onConflictDoUpdate({
        target: nodeProjections.nodeId,
        set: fields,
        setWhere: and(eq(nodeProjections.clientId, clientId), newerEvent(nodeProjections)),
      });
    if (rowCount) await this.dashboard.invalidate(clientId);
  }

  async saveClientAccess(snapshot: ClientAccessSnapshotEvent) {
    const { orgId, membershipRevision: revision } = snapshot;
    const { rowCount } = await this.database.client
      .insert(clientAccessProjections)
      .values({ orgId, revision, snapshot })
      .onConflictDoUpdate({
        target: clientAccessProjections.orgId,
        set: { revision, snapshot },
        setWhere: lt(clientAccessProjections.revision, revision),
      });
    if (rowCount) await this.dashboard.invalidate(orgId);
  }

  async saveClientPlan(snapshot: ClientPlanSnapshotEvent) {
    const { orgId, membershipRevision: revision } = snapshot;
    const changed = await this.database.client.transaction(async (transaction) => {
      await lockWorkOrderSiteUsage(transaction, orgId);
      const [previous] = await transaction
        .select({ snapshot: clientPlanProjections.snapshot })
        .from(clientPlanProjections)
        .where(eq(clientPlanProjections.orgId, orgId));
      const { rowCount } = await transaction
        .insert(clientPlanProjections)
        .values({ orgId, revision, snapshot })
        .onConflictDoUpdate({
          target: clientPlanProjections.orgId,
          set: { revision, snapshot },
          setWhere: lt(clientPlanProjections.revision, revision),
        });
      if (!rowCount) return false;

      const sites = new Set(
        [...(previous?.snapshot.sites ?? []), ...snapshot.sites].map(({ ref }) => ref),
      );
      const now = new Date();
      for (const ref of sites) await queueWorkOrderSiteUsage(transaction, orgId, ref, now);
      return true;
    });
    if (changed) await this.dashboard.invalidate(orgId);
  }

  async saveClientTeam({
    data: snapshot,
    occurredAt,
    eventId,
  }: ProjectionEvent<ClientTeamSnapshotEvent>) {
    const { orgId, membershipRevision: revision } = snapshot;
    const changed = await this.database.client.transaction(async (transaction) => {
      const [saved] = await transaction
        .insert(clientTeamProjections)
        .values({ orgId, revision, snapshot })
        .onConflictDoUpdate({
          target: clientTeamProjections.orgId,
          set: { revision, snapshot },
          setWhere: lt(clientTeamProjections.revision, revision),
        })
        .returning({ orgId: clientTeamProjections.orgId });
      if (!saved) return false;

      const members = snapshot.members.filter(({ role }) => role === 'client_technician');
      const ids = members.map(({ userId }) => userId);
      await transaction
        .update(technicianProjections)
        .set({ active: false, teamRevision: revision, occurredAt, eventId })
        .where(
          and(
            eq(technicianProjections.orgId, orgId),
            ids.length ? notInArray(technicianProjections.userId, ids) : undefined,
          ),
        );
      if (members.length) {
        await saveTeamTechnicians(
          transaction,
          members.map((member) => ({
            userId: member.userId,
            orgId,
            role: 'client_technician',
            skills: member.skills,
            cityCodes: member.cityCodes,
            allSkills: member.allSkills,
            active:
              snapshot.active &&
              snapshot.mode === 'self' &&
              member.active &&
              member.status === 'active',
            teamRevision: revision,
            occurredAt,
            eventId,
          })),
        );
      }
      return true;
    });
    if (changed) await this.dashboard.invalidate(orgId);
  }

  async savePlatformTeamMember({
    data,
    occurredAt,
    eventId,
  }: ProjectionEvent<PlatformTeamMemberSnapshotEvent>) {
    const { userId, role, membershipRevision: revision } = data;
    const active = data.active && data.status === 'active';
    await this.database.client.transaction(async (transaction) => {
      const { rowCount } = await transaction
        .insert(platformAccessProjections)
        .values({ userId, role, active, revision })
        .onConflictDoUpdate({
          target: platformAccessProjections.userId,
          set: { role, active, revision },
          setWhere: lt(platformAccessProjections.revision, revision),
        });
      if (!rowCount) return;
      if (role === 'our_technician') {
        await saveTeamTechnicians(transaction, [
          {
            userId,
            orgId: null,
            role,
            skills: data.skills,
            cityCodes: data.cityCodes,
            allSkills: data.allSkills,
            active,
            teamRevision: revision,
            occurredAt,
            eventId,
          },
        ]);
        return;
      }
      await transaction
        .update(technicianProjections)
        .set({ active: false, teamRevision: revision, occurredAt, eventId })
        .where(
          and(
            eq(technicianProjections.userId, userId),
            isNull(technicianProjections.orgId),
            or(
              isNull(technicianProjections.teamRevision),
              lt(technicianProjections.teamRevision, revision),
            ),
          ),
        );
    });
  }

  async saveNodeChange({ data, occurredAt, eventId }: ProjectionEvent<NodeChangedEvent>) {
    if (!data.items.length) return;

    const batchSize = 500;
    const items = data.items.toSorted((left, right) => left.itemId.localeCompare(right.itemId));
    await this.database.client.transaction(async (transaction) => {
      for (let index = 0; index < items.length; index += batchSize) {
        await saveLocations(
          transaction,
          items.slice(index, index + batchSize).map((item) => ({
            itemId: item.itemId,
            clientId: data.clientId,
            nodeId: item.nodeId,
            covered: item.effectiveCovered,
            unitId: item.unitId,
            locationPath: item.path,
            archived: item.archivedAt !== null,
            occurredAt,
            eventId,
          })),
        );
      }
    });
  }

  async saveTechnician({ data, type, occurredAt, eventId }: ProjectionEvent<UserStateEvent>) {
    const { userId, orgId, role, skills, active } = data;
    if (role !== 'our_technician' && role !== 'client_technician') return;

    const fields = {
      orgId,
      role,
      skills,
      active: active && type !== 'UserDeactivated',
      occurredAt,
      eventId,
    };
    await this.database.client
      .insert(technicianProjections)
      .values({ userId, ...fields })
      .onConflictDoUpdate({
        target: technicianProjections.userId,
        set: fields,
        setWhere: and(
          isNull(technicianProjections.teamRevision),
          newerEvent(technicianProjections),
        ),
      });
  }

  async saveClientMode({ data, occurredAt, eventId }: ProjectionEvent<ClientStateEvent>) {
    const { orgId, maintenanceMode } = data;
    const fields = { maintenanceMode, occurredAt, eventId };
    const { rowCount } = await this.database.client
      .insert(clientModeProjections)
      .values({ orgId, ...fields })
      .onConflictDoUpdate({
        target: clientModeProjections.orgId,
        set: fields,
        setWhere: newerEvent(clientModeProjections),
      });
    if (rowCount) await this.dashboard.invalidate(orgId);
  }
}
