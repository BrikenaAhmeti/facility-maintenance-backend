import {
  IsBoolean,
  IsInt,
  IsISO8601,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

const dateOnly = /^\d{4}-\d{2}-\d{2}$/;

export class ScheduleQueryDto {
  @IsOptional()
  @Matches(dateOnly)
  @IsISO8601({ strict: true })
  weekStart?: string;
}

export class ShiftDto {
  @Matches(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/)
  @MaxLength(64)
  cityCode!: string;

  @IsInt()
  @Min(1)
  @Max(7)
  weekday!: number;

  @IsInt()
  @Min(0)
  @Max(1439)
  startMinute!: number;

  @IsInt()
  @Min(1)
  @Max(1440)
  endMinute!: number;

  @IsUUID()
  technicianId!: string;
}

export class AbsenceDto {
  @IsUUID()
  technicianId!: string;

  @Matches(dateOnly)
  @IsISO8601({ strict: true })
  date!: string;
}

export class ShiftDateDto {
  @IsUUID()
  id!: string;

  @Matches(dateOnly)
  @IsISO8601({ strict: true })
  date!: string;
}

export class SubstituteDto {
  @IsUUID()
  technicianId!: string;
}

export class ScheduleSettingsDto {
  @IsBoolean()
  notifyAllQualified!: boolean;
}
