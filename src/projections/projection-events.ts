import { Type } from 'class-transformer';
import {
  Allow,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsString,
  IsUUID,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { maintenanceMode, technicianRole } from '../database/maintenance-schema';
import type { EventEnvelope } from '../shared/event';

export const nodeTypes = ['location', 'building', 'floor', 'room', 'area', 'unit'] as const;
const userRoles = [
  ...technicianRole.enumValues,
  'platform_admin',
  'dispatcher',
  'client_admin',
  'client_user',
] as const;

export type ProjectionEvent<T> = Omit<EventEnvelope<T>, 'occurredAt'> & { occurredAt: Date };

export class LocationSegment {
  @IsString()
  @IsNotEmpty()
  id!: string;

  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsIn(nodeTypes)
  type!: (typeof nodeTypes)[number];
}

class ItemLocation {
  @IsString()
  @IsNotEmpty()
  itemId!: string;

  @IsString()
  @IsNotEmpty()
  nodeId!: string;

  @ValidateIf((_, value: unknown) => value !== null)
  @IsString()
  @IsNotEmpty()
  unitId!: string | null;
}

export class ItemEvent extends ItemLocation {
  @IsString()
  @IsNotEmpty()
  clientId!: string;

  @IsString()
  @IsNotEmpty()
  category!: string;

  @Allow()
  name?: unknown;

  @IsBoolean()
  covered!: boolean;

  @IsArray()
  @ArrayNotEmpty()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => LocationSegment)
  locationPath!: LocationSegment[];
}

class NodeChangedItem extends ItemLocation {
  @IsBoolean()
  effectiveCovered!: boolean;

  @ValidateIf((_, value: unknown) => value !== null)
  @IsISO8601({ strict: true, strictSeparator: true })
  archivedAt!: string | null;

  @IsArray()
  @ArrayNotEmpty()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => LocationSegment)
  path!: LocationSegment[];
}

export class NodeChangedEvent {
  @IsString()
  @IsNotEmpty()
  clientId!: string;

  @IsString()
  @IsNotEmpty()
  nodeId!: string;

  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((item: NodeChangedItem | null) => item?.itemId)
  @ValidateNested({ each: true })
  @Type(() => NodeChangedItem)
  items!: NodeChangedItem[];
}

export class UserStateEvent {
  @IsUUID()
  userId!: string;

  @ValidateIf((_, value: unknown) => value !== null)
  @IsUUID()
  orgId!: string | null;

  @IsIn(userRoles)
  role!: (typeof userRoles)[number];

  @IsArray()
  @IsString({ each: true })
  skills!: string[];

  @IsBoolean()
  active!: boolean;

  @Allow()
  email?: unknown;

  @Allow()
  fullName?: unknown;

  @Allow()
  phone?: unknown;

  @Allow()
  unitIds?: unknown;

  @Allow()
  language?: unknown;
}

export class ClientStateEvent {
  @IsUUID()
  orgId!: string;

  @IsIn(maintenanceMode.enumValues)
  maintenanceMode!: (typeof maintenanceMode.enumValues)[number];

  @Allow()
  name?: unknown;

  @Allow()
  type?: unknown;

  @Allow()
  status?: unknown;

  @Allow()
  businessNumber?: unknown;

  @Allow()
  buildingName?: unknown;

  @Allow()
  unitCount?: unknown;

  @Allow()
  createdAt?: unknown;
}
