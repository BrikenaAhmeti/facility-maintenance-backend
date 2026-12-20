import { Inject, Injectable } from '@nestjs/common';
import type { ClassConstructor } from 'class-transformer';
import { eventService, InvalidEventError } from '../shared/event';
import { EventConsumer } from '../shared/event-consumer';
import { eventSubscription, type EventSubscription } from '../shared/event-subscription';
import { RabbitMqClient } from '../shared/rabbitmq-client';
import { RedisClient } from '../shared/redis-client';
import { MaintenanceProjections } from './maintenance-projections';
import {
  ClientStateEvent,
  ItemEvent,
  NodeChangedEvent,
  UserStateEvent,
  type ProjectionEvent,
} from './projection-events';
import {
  ClientAccessSnapshotEvent,
  ClientPlanSnapshotEvent,
  ItemSnapshotEvent,
  NodeSnapshotEvent,
} from './snapshot-events';
import { ClientTeamSnapshotEvent, PlatformTeamMemberSnapshotEvent } from './team-events';

function subscribe<T extends object>(
  producer: 'identity' | 'property',
  type: string,
  schema: ClassConstructor<T>,
  handle: (event: ProjectionEvent<T>) => Promise<void>,
) {
  return eventSubscription(type, 1, schema, (event) => {
    const occurredAt = new Date(event.occurredAt);
    if (event.producer !== producer || !Number.isFinite(occurredAt.getTime())) {
      throw new InvalidEventError(`Invalid metadata for ${type}`);
    }
    return handle({ ...event, occurredAt });
  });
}

@Injectable()
export class MaintenanceConsumer extends EventConsumer {
  protected readonly subscriptions: readonly EventSubscription[];

  constructor(
    rabbitMq: RabbitMqClient,
    redis: RedisClient,
    @Inject(eventService) service: string,
    projections: MaintenanceProjections,
  ) {
    super(rabbitMq, redis, service);
    this.subscriptions = [
      ...['ItemCreated', 'ItemUpdated', 'ItemRemoved'].map((type) =>
        subscribe('property', type, ItemEvent, (event) => projections.saveItem(event)),
      ),
      subscribe('property', 'NodeChanged', NodeChangedEvent, (event) =>
        projections.saveNodeChange(event),
      ),
      subscribe('property', 'ItemSnapshot', ItemSnapshotEvent, (event) =>
        projections.saveItemSnapshot(event),
      ),
      subscribe('property', 'NodeSnapshot', NodeSnapshotEvent, (event) =>
        projections.saveNodeSnapshot(event),
      ),
      subscribe('identity', 'ClientAccessSnapshot', ClientAccessSnapshotEvent, ({ data }) =>
        projections.saveClientAccess(data),
      ),
      subscribe('identity', 'ClientPlanSnapshot', ClientPlanSnapshotEvent, ({ data }) =>
        projections.saveClientPlan(data),
      ),
      subscribe('identity', 'ClientTeamSnapshot', ClientTeamSnapshotEvent, (event) =>
        projections.saveClientTeam(event),
      ),
      subscribe(
        'identity',
        'PlatformTeamMemberSnapshot',
        PlatformTeamMemberSnapshotEvent,
        (event) => projections.savePlatformTeamMember(event),
      ),
      ...['UserActivated', 'UserUpdated', 'UserDeactivated'].map((type) =>
        subscribe('identity', type, UserStateEvent, (event) => projections.saveTechnician(event)),
      ),
      ...['ClientModeChanged', 'ClientUpdated'].map((type) =>
        subscribe('identity', type, ClientStateEvent, (event) => projections.saveClientMode(event)),
      ),
    ];
  }
}
