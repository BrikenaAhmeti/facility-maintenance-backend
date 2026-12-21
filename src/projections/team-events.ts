import { Type } from 'class-transformer';
import {
  ArrayUnique,
  Equals,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export const clientRoles = ['client_admin', 'client_user', 'client_technician'] as const;
export const platformRoles = ['platform_admin', 'dispatcher', 'our_technician'] as const;

class TeamMember {
  @IsUUID()
  userId!: string;

  @IsIn(['invited', 'active', 'deactivated'])
  status!: 'invited' | 'active' | 'deactivated';

  @IsBoolean()
  active!: boolean;

  @IsArray()
  @IsString({ each: true })
  unitIds!: string[];

  @IsArray()
  @IsString({ each: true })
  cityCodes!: string[];

  @IsArray()
  @IsString({ each: true })
  skills!: string[];

  @IsBoolean()
  allSkills!: boolean;

  @IsArray()
  @IsIn(['manage_maintenance'], { each: true })
  permissions!: 'manage_maintenance'[];
}

class ClientTeamMember extends TeamMember {
  @IsIn(clientRoles)
  role!: (typeof clientRoles)[number];
}

class SiteCity {
  @IsUUID()
  ref!: string;

  @ValidateIf((_, value: unknown) => value !== null)
  @IsString()
  cityCode!: string | null;
}

export class ClientTeamSnapshotEvent {
  @IsUUID()
  orgId!: string;

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  membershipRevision!: number;

  @IsIn(['self', 'managed'])
  mode!: 'self' | 'managed';

  @IsBoolean()
  active!: boolean;

  @IsArray()
  @ArrayUnique((member: ClientTeamMember | null) => member?.userId)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ClientTeamMember)
  members!: ClientTeamMember[];

  @IsArray()
  @ArrayUnique((site: SiteCity | null) => site?.ref)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SiteCity)
  siteCities!: SiteCity[];
}

export class PlatformTeamMemberSnapshotEvent extends TeamMember {
  @Equals(null)
  orgId!: null;

  @IsIn(platformRoles)
  role!: (typeof platformRoles)[number];

  @IsInt()
  @Min(0)
  @Max(Number.MAX_SAFE_INTEGER)
  membershipRevision!: number;
}
