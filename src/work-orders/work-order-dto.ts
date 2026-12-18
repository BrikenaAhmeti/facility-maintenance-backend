import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { workOrderPriority } from '../database/work-order-schema';
import {
  technicianWorkOrderStatuses,
  workOrderStatuses,
  type WorkOrderStatus,
} from './work-order-status';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);
const normalizeUuid = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.toLowerCase() : value;
const queryInteger = ({ value }: { value: unknown }) =>
  typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
const dateFilter = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const sortFields = ['createdAt', 'dueAt', 'number', 'priority', 'status', 'title'] as const;
export type WorkOrderPriority = (typeof workOrderPriority.enumValues)[number];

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
  priority: WorkOrderPriority = 'normal';
}

export class ListWorkOrdersDto {
  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  page = 1;

  @Transform(queryInteger)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize = 20;

  @IsOptional()
  @IsIn(workOrderStatuses)
  status?: WorkOrderStatus;

  @IsOptional()
  @IsIn(workOrderPriority.enumValues)
  priority?: WorkOrderPriority;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 128)
  category?: string;

  @IsOptional()
  @Transform(normalizeUuid)
  @IsUUID()
  assigneeId?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 128)
  nodeId?: string;

  @IsOptional()
  @Matches(dateFilter)
  @IsISO8601({ strict: true, strictSeparator: true })
  from?: string;

  @IsOptional()
  @Matches(dateFilter)
  @IsISO8601({ strict: true, strictSeparator: true })
  to?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  search?: string;

  @IsIn(sortFields)
  sortBy: (typeof sortFields)[number] = 'createdAt';

  @IsIn(['asc', 'desc'])
  sortOrder: 'asc' | 'desc' = 'desc';
}

export class AssignWorkOrderDto {
  @Transform(normalizeUuid)
  @IsUUID()
  assigneeId!: string;
}

export class UpdateWorkOrderStatusDto {
  @IsIn(technicianWorkOrderStatuses)
  status!: (typeof technicianWorkOrderStatuses)[number];
}

export class CancelWorkOrderDto {
  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  reason!: string;
}
