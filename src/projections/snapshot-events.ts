import { Type } from 'class-transformer';
import {
  Allow,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsTimeZone,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { maintenanceMode } from '../database/maintenance-schema';
import { ItemEvent, LocationSegment, nodeTypes } from './projection-events';

const clientRoles = ['client_admin', 'client_user', 'client_technician'] as const;
const siteScopes = ['home', 'common_areas', 'building_with_units', 'business'] as const;
const whenNotNull = (_: unknown, value: unknown) => value !== null;
const dateOptions = { strict: true, strictSeparator: true };

class ClientSnapshotEvent {
  @IsUUID()
  orgId!: string;

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  membershipRevision!: number;

  @IsIn(maintenanceMode.enumValues)
  mode!: (typeof maintenanceMode.enumValues)[number];

  @Allow()
  startsAt?: unknown;

  @Allow()
  paidThrough?: unknown;

  @IsOptional()
  @IsISO8601(dateOptions)
  endsAt?: string | null;

  @IsOptional()
  @IsISO8601(dateOptions)
  graceEndsAt?: string | null;

  @IsOptional()
  @IsISO8601(dateOptions)
  cancelAt?: string | null;

  @IsOptional()
  @IsISO8601(dateOptions)
  grantExpiresAt?: string | null;
}

export class ClientMember {
  @IsUUID()
  userId!: string;

  @IsIn(clientRoles)
  role!: (typeof clientRoles)[number];

  @IsArray()
  @IsString({ each: true })
  unitIds!: string[];

  @IsBoolean()
  active!: boolean;

  @Allow()
  skills?: unknown;

  @Allow()
  status?: unknown;
}

export class ClientAccessSnapshotEvent extends ClientSnapshotEvent {
  @IsBoolean()
  active!: boolean;

  @IsBoolean()
  manualHold!: boolean;

  @ValidateIf(whenNotNull)
  @IsISO8601(dateOptions)
  billingSuspendedAt!: string | null;

  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((member: ClientMember | null) => member?.userId)
  @ValidateNested({ each: true })
  @Type(() => ClientMember)
  members!: ClientMember[];
}

class SiteAddOn {
  @IsString()
  @IsNotEmpty()
  code!: string;

  @IsInt()
  @Min(1)
  quantity!: number;
}

export class PlanSite {
  @IsUUID()
  ref!: string;

  @IsIn(siteScopes)
  scope!: (typeof siteScopes)[number];

  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsString()
  @IsNotEmpty()
  city!: string;

  @IsString()
  @IsNotEmpty()
  address!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  coveredUnitCount?: number;

  @Allow()
  staffCount?: unknown;

  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SiteAddOn)
  addOns!: SiteAddOn[];
}

class PlanCoverage {
  @IsBoolean()
  covered!: boolean;

  @IsBoolean()
  emergencyOnly!: boolean;
}

class PlanCategoryCoverage extends PlanCoverage {
  @IsString()
  @IsNotEmpty()
  categoryCode!: string;
}

class PlanItemCoverage extends PlanCoverage {
  @IsString()
  @IsNotEmpty()
  itemTypeId!: string;
}

class PlanHours {
  @IsInt()
  @Min(1)
  @Max(7)
  isoWeekday!: number;

  @Matches(/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/)
  opensAt!: string;

  @Matches(/^(?:(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?|24:00(?::00)?)$/)
  closesAt!: string;

  @IsTimeZone()
  timeZone!: string;
}

export class ClientPlanSnapshotEvent extends ClientSnapshotEvent {
  @ValidateIf(whenNotNull)
  @IsUUID()
  subscriptionId!: string | null;

  @ValidateIf(whenNotNull)
  @IsUUID()
  planVersionId!: string | null;

  @ValidateIf(whenNotNull)
  @IsString()
  segmentCode!: string | null;

  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((site: PlanSite | null) => site?.ref)
  @ValidateNested({ each: true })
  @Type(() => PlanSite)
  sites!: PlanSite[];

  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((category: PlanCategoryCoverage | null) => category?.categoryCode)
  @ValidateNested({ each: true })
  @Type(() => PlanCategoryCoverage)
  categories!: PlanCategoryCoverage[];

  @IsArray()
  @IsObject({ each: true })
  @ArrayUnique((item: PlanItemCoverage | null) => item?.itemTypeId)
  @ValidateNested({ each: true })
  @Type(() => PlanItemCoverage)
  items!: PlanItemCoverage[];

  @Allow()
  demo?: unknown;

  @Allow()
  planCode?: unknown;

  @Allow()
  planVersion?: unknown;

  @Allow()
  billingPeriod?: unknown;

  @Allow()
  addOns?: unknown;

  @Allow()
  limits?: unknown;

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => PlanHours)
  hours?: PlanHours[];
}

export class ItemSnapshotEvent extends ItemEvent {
  @IsString()
  @IsNotEmpty()
  itemTypeId!: string;

  @ValidateIf(whenNotNull)
  @IsUUID()
  siteRef!: string | null;

  @ValidateIf(whenNotNull)
  @IsString()
  city!: string | null;

  @ValidateIf(whenNotNull)
  @IsISO8601(dateOptions)
  archivedAt!: string | null;
}

export class NodeSnapshotEvent {
  @IsString()
  @IsNotEmpty()
  nodeId!: string;

  @IsUUID()
  clientId!: string;

  @ValidateIf(whenNotNull)
  @IsUUID()
  siteRef!: string | null;

  @ValidateIf(whenNotNull)
  @IsString()
  city!: string | null;

  @ValidateIf(whenNotNull)
  @IsString()
  unitId!: string | null;

  @IsArray()
  @ArrayNotEmpty()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => LocationSegment)
  path!: LocationSegment[];

  @IsBoolean()
  effectiveCovered!: boolean;

  @IsBoolean()
  active!: boolean;

  @ValidateIf(whenNotNull)
  @IsISO8601(dateOptions)
  archivedAt!: string | null;

  @Allow()
  id?: unknown;

  @Allow()
  name?: unknown;

  @Allow()
  parentId?: unknown;

  @Allow()
  ancestors?: unknown;

  @IsIn(nodeTypes)
  type!: (typeof nodeTypes)[number];

  @Allow()
  address?: unknown;

  @Allow()
  siteBinding?: unknown;

  @Allow()
  isUnit?: unknown;

  @Allow()
  covered?: unknown;
}
