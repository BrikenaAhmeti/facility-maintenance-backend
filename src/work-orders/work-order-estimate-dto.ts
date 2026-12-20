import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsObject,
  IsString,
  Length,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const maxInteger = 2_147_483_647;
const provided = (_: unknown, value: unknown) => value !== undefined;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class EstimatedPartDto {
  @Transform(trim)
  @IsString()
  @Length(1, 160)
  name!: string;

  @IsInt()
  @Min(1)
  @Max(maxInteger)
  quantity!: number;

  @IsInt()
  @Min(0)
  @Max(999_999_999_999)
  unitPriceCents!: number;
}

export class ProposeWorkOrderEstimateDto {
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  minutes!: number;

  @IsArray()
  @ArrayMaxSize(100)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => EstimatedPartDto)
  parts: EstimatedPartDto[] = [];
}

export class DecideWorkOrderEstimateDto {
  @IsIn(['approve', 'reject'])
  decision!: 'approve' | 'reject';

  @IsInt()
  @Min(1)
  @Max(maxInteger)
  revision!: number;

  @ValidateIf(provided)
  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  reason?: string;
}

export class EditWorkOrderRatesDto {
  @ValidateIf(provided)
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  hourlyRateCents?: number;

  @ValidateIf(provided)
  @IsInt()
  @Min(0)
  @Max(maxInteger)
  extraVisitCents?: number;
}
