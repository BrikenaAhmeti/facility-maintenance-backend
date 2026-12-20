import { Injectable } from '@nestjs/common';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Database } from '../database/database';
import {
  clientAccessProjections,
  clientModeProjections,
  clientPlanProjections,
  itemProjections,
  nodeProjections,
  technicianProjections,
} from '../database/maintenance-schema';
import { InvalidEventError } from '../shared/event';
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

type ProjectionTransaction = Parameters<Parameters<Database['client']['transaction']>[0]>[0];

function excluded(column: AnyPgColumn) {
  return sql`excluded.${sql.identifier(column.name)}`;
}

function newerEvent({ occurredAt, eventId }: { occurredAt: AnyPgColumn; eventId: AnyPgColumn }) {
  return sql`(${occurredAt}, ${eventId}) < (${excluded(occurredAt)}, ${excluded(eventId)})`;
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
  constructor(private readonly database: Database) {}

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
    await this.database.client
      .insert(nodeProjections)
      .values({ nodeId, clientId, ...fields })
      .onConflictDoUpdate({
        target: nodeProjections.nodeId,
        set: fields,
        setWhere: and(eq(nodeProjections.clientId, clientId), newerEvent(nodeProjections)),
      });
  }

  async saveClientAccess(snapshot: ClientAccessSnapshotEvent) {
    const { orgId, membershipRevision: revision } = snapshot;
    await this.database.client
      .insert(clientAccessProjections)
      .values({ orgId, revision, snapshot })
      .onConflictDoUpdate({
        target: clientAccessProjections.orgId,
        set: { revision, snapshot },
        setWhere: lt(clientAccessProjections.revision, revision),
      });
  }

  async saveClientPlan(snapshot: ClientPlanSnapshotEvent) {
    const { orgId, membershipRevision: revision } = snapshot;
    await this.database.client
      .insert(clientPlanProjections)
      .values({ orgId, revision, snapshot })
      .onConflictDoUpdate({
        target: clientPlanProjections.orgId,
        set: { revision, snapshot },
        setWhere: lt(clientPlanProjections.revision, revision),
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
        setWhere: newerEvent(technicianProjections),
      });
  }

  async saveClientMode({ data, occurredAt, eventId }: ProjectionEvent<ClientStateEvent>) {
    const { orgId, maintenanceMode } = data;
    const fields = { maintenanceMode, occurredAt, eventId };
    await this.database.client
      .insert(clientModeProjections)
      .values({ orgId, ...fields })
      .onConflictDoUpdate({
        target: clientModeProjections.orgId,
        set: fields,
        setWhere: newerEvent(clientModeProjections),
      });
  }
}
