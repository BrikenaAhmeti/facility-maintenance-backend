import {
  IsBoolean,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ReportWorkOrderDto } from '../work-orders/work-order-dto';

const provided = (_: unknown, value: unknown) => value !== undefined;
const zonedTime = /T.*(?:Z|[+-]\d{2}:\d{2})$/;
const isoOptions = { strict: true, strictSeparator: true };

export class PreventiveFiltersDto {
  @IsOptional()
  @IsUUID()
  clientId?: string;
}

export class CreatePreventiveDto extends ReportWorkOrderDto {
  @IsInt()
  @Min(1)
  @Max(3650)
  intervalDays!: number;

  @IsISO8601(isoOptions)
  @Matches(zonedTime)
  nextRunAt!: string;
}

export class EditPreventiveDto {
  @ValidateIf(provided)
  @IsObject()
  @ValidateNested()
  @Type(() => ReportWorkOrderDto)
  report?: ReportWorkOrderDto;

  @ValidateIf(provided)
  @IsInt()
  @Min(1)
  @Max(3650)
  intervalDays?: number;

  @ValidateIf(provided)
  @IsISO8601(isoOptions)
  @Matches(zonedTime)
  nextRunAt?: string;

  @ValidateIf(provided)
  @IsBoolean()
  paused?: boolean;
}
