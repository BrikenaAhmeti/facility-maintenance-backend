import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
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
  ValidateBy,
  ValidateIf,
} from 'class-validator';
import {
  maxWorkOrderMessageLength,
  workOrderAttachmentKind,
  workOrderPriority,
} from '../database/work-order-schema';
import { cityCode } from '../scheduling/schedule-team';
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
const dateFilter =
  /^(?!0000)\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const normalizeCity = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? cityCode(value) : value;
const assigneeList = ({ value }: { value: unknown }) =>
  (Array.isArray(value) ? value : [value]).flatMap((item: unknown) =>
    typeof item === 'string' ? item.split(',').map((id) => id.trim().toLowerCase()) : [item],
  );
const maintenanceModes = ['managed', 'self', 'all'] as const;
const sortFields = [
  'createdAt',
  'dueAt',
  'number',
  'priority',
  'status',
  'title',
  'assignment',
  'elapsedMinutes',
] as const;
export type WorkOrderPriority = (typeof workOrderPriority.enumValues)[number];

export class ReportWorkOrderDto {
  @ValidateIf((_, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 128)
  itemId?: string;

  @Transform(trim)
  @ValidateBy({
    name: 'workOrderTarget',
    validator: {
      validate: (nodeId: unknown, args) => {
        const { itemId } = (args?.object as ReportWorkOrderDto | undefined) ?? {};
        return nodeId === undefined
          ? typeof itemId === 'string'
          : itemId === undefined &&
              typeof nodeId === 'string' &&
              nodeId.length > 0 &&
              nodeId.length <= 128;
      },
      defaultMessage: () => 'Provide either itemId or nodeId',
    },
  })
  nodeId?: string;

  @ValidateIf(
    (input: ReportWorkOrderDto, value: unknown) =>
      input.nodeId !== undefined || value !== undefined,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 128)
  category?: string;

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

export class WorkOrderPaginationDto {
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
}

export class WorkOrderFiltersDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toUpperCase() : value,
  )
  @Matches(/^WO-\d{4}-\d{5,}$/)
  @MaxLength(32)
  number?: string;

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
  @Transform(assigneeList)
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(50)
  @IsUUID(undefined, { each: true })
  assigneeIds?: string[];

  @IsOptional()
  @Transform(normalizeUuid)
  @IsUUID()
  reporterId?: string;

  @IsOptional()
  @Transform(normalizeUuid)
  @IsUUID()
  clientId?: string;

  @IsOptional()
  @Transform(normalizeUuid)
  @IsUUID()
  siteRef?: string;

  @IsOptional()
  @Transform(normalizeCity)
  @IsString()
  @Length(1, 128)
  city?: string;

  @IsOptional()
  @IsIn(maintenanceModes)
  mode?: (typeof maintenanceModes)[number];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 128)
  nodeId?: string;

  @IsOptional()
  @Matches(/^(?!0000)\d{4}-\d{2}-\d{2}$/)
  @IsISO8601({ strict: true })
  day?: string;

  @IsOptional()
  @Matches(/^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/)
  month?: string;

  @IsOptional()
  @Matches(/^(?!0000)\d{4}$/)
  year?: string;

  @IsOptional()
  @Matches(dateFilter)
  @IsISO8601({ strict: true, strictSeparator: true })
  from?: string;

  @IsOptional()
  @Matches(dateFilter)
  @IsISO8601({ strict: true, strictSeparator: true })
  to?: string;

  @IsOptional()
  @Transform(queryInteger)
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  minElapsedMinutes?: number;

  @IsOptional()
  @Transform(queryInteger)
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  maxElapsedMinutes?: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(254)
  search?: string;
}

export class ListWorkOrdersDto extends WorkOrderFiltersDto {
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

  @ValidateIf(
    (input: UpdateWorkOrderStatusDto, value: unknown) =>
      input.status === 'en_route' || value !== undefined,
  )
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  etaMinMinutes?: number;

  @ValidateIf(
    (input: UpdateWorkOrderStatusDto, value: unknown) =>
      input.status === 'en_route' || value !== undefined,
  )
  @IsInt()
  @Min(0)
  @Max(2_147_483_647)
  etaMaxMinutes?: number;

  @ValidateIf(
    (input: UpdateWorkOrderStatusDto, value: unknown) =>
      input.status === 'en_route' || value !== undefined,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  note?: string;

  @ValidateIf(
    (input: UpdateWorkOrderStatusDto, value: unknown) =>
      input.status === 'done' || value !== undefined,
  )
  @Transform(trim)
  @IsString()
  @Length(1, 5000)
  workSummary?: string;
}

export class WorkOrderReasonDto {
  @Transform(trim)
  @IsString()
  @Length(1, 1000)
  reason!: string;
}

export class AddWorkOrderLogDto {
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  minutes!: number;

  @Transform(trim)
  @IsString()
  @Length(1, 5000)
  note!: string;
}

export class PostWorkOrderMessageDto {
  @Transform(normalizeUuid)
  @IsUUID()
  clientMessageId!: string;

  @Transform(trim)
  @IsString()
  @Length(1, maxWorkOrderMessageLength)
  @ValidateBy({
    name: 'plainText',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'string' &&
        !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\t\r\n]/g, '')) &&
        !/<(?:\/?[a-z][\w:-]*(?:\s[^<>]*|\/)?>|!|\?)/iu.test(value),
      defaultMessage: () => 'Message must be plain text',
    },
  })
  text!: string;
}

export class AddWorkOrderPartDto {
  @Transform(trim)
  @IsString()
  @Length(1, 160)
  name!: string;

  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  quantity!: number;

  @ValidateBy({
    name: 'unitPrice',
    validator: {
      validate: (value: unknown) =>
        typeof value === 'number' && /^\d{1,10}(?:\.\d{1,2})?$/.test(String(value)),
      defaultMessage: () =>
        'unitPrice must be nonnegative with up to ten integer and two decimal digits',
    },
  })
  unitPrice!: number;
}

export class AddWorkOrderAttachmentDto {
  @IsIn(workOrderAttachmentKind.enumValues)
  kind!: (typeof workOrderAttachmentKind.enumValues)[number];
}
