import { Transform } from 'class-transformer';
import { IsIn, IsString, Length } from 'class-validator';
import { workOrderPriority } from '../database/work-order-schema';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class ReportWorkOrderDto {
  @Transform(trim)
  @IsString()
  @Length(1, 128)
  itemId!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 160)
  title!: string;

  @Transform(trim)
  @IsString()
  @Length(1, 5000)
  description!: string;

  @IsIn(workOrderPriority.enumValues)
  priority: (typeof workOrderPriority.enumValues)[number] = 'normal';
}
