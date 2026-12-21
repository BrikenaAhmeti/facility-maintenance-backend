import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsIn, IsOptional } from 'class-validator';
import type { Request } from 'express';
import { Audited } from '../audit/audit-http';
import { maxWorkOrderImageBytes } from '../database/work-order-schema';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { ChangeWorkOrderCommand } from './change-work-order';
import { ReportWorkOrderCommand } from './report-work-order';
import {
  workOrderAssignmentRoles,
  workOrderMemberRoles,
  workOrderRoles,
  workOrderTechnicianRoles,
} from './work-order-access';
import {
  AddWorkOrderAttachmentDto,
  AddWorkOrderLogDto,
  AddWorkOrderPartDto,
  AssignWorkOrderDto,
  ListWorkOrdersDto,
  PostWorkOrderMessageDto,
  ReportWorkOrderDto,
  UpdateWorkOrderStatusDto,
  WorkOrderPaginationDto,
  WorkOrderReasonDto,
} from './work-order-dto';
import { WorkOrderDownloads } from './work-order-downloads';
import {
  AddWorkOrderAttachmentCommand,
  AddWorkOrderLogCommand,
  AddWorkOrderPartCommand,
  type WorkOrderImage,
} from './work-order-entries';
import {
  DecideWorkOrderEstimateDto,
  EditWorkOrderRatesDto,
  ProposeWorkOrderEstimateDto,
} from './work-order-estimate-dto';
import {
  ChangeWorkOrderEstimateCommand,
  EditWorkOrderRatesCommand,
  ReadWorkOrderEstimateQuery,
  ReadWorkOrderRatesQuery,
} from './work-order-estimates';
import { exportLanguages, type ExportLanguage } from './work-order-export-format';
import { ListWorkOrderMessagesQuery, PostWorkOrderMessageCommand } from './work-order-messages';
import { ListWorkOrderOffersQuery } from './work-order-offers';
import {
  GetWorkOrderQuery,
  ListDispatchNoticesQuery,
  ListSharedWorkOrdersQuery,
  ListWorkOrdersQuery,
  SuggestTechniciansQuery,
} from './work-order-queries';

class TicketPdfQuery {
  @IsOptional()
  @IsIn(exportLanguages)
  lang?: ExportLanguage;
}

@Controller('work-orders')
@Roles(...workOrderRoles)
export class WorkOrderController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
    private readonly downloads: WorkOrderDownloads,
  ) {}

  @Post()
  @Audited('work_order.report', 'work_order')
  @Header('Cache-Control', 'no-store')
  async report(
    @CurrentUser() user: AuthenticatedUser,
    @Headers('idempotency-key') header: string | string[] | undefined,
    @Body() input: ReportWorkOrderDto,
  ) {
    const key = typeof header === 'string' ? header.trim() : '';
    if (!key || key.length > 255) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Idempotency-Key must contain 1 to 255 characters',
      });
    }

    const { status, body } = await this.commands.execute(
      new ReportWorkOrderCommand(user, key, input),
    );
    if (status !== 201) throw new HttpException(body, status);
    return body;
  }

  @Get()
  @Audited('work_order.list', 'work_order', true)
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: AuthenticatedUser, @Query() filters: ListWorkOrdersDto) {
    return this.queries.execute(new ListWorkOrdersQuery(user, filters));
  }

  @Get('export.csv')
  @Audited('work_order.csv_download', 'work_order_export')
  @Header('Cache-Control', 'no-store')
  async csv(@CurrentUser() user: AuthenticatedUser, @Query() filters: ListWorkOrdersDto) {
    return new StreamableFile(await this.downloads.csv(user, filters), {
      type: 'text/csv; charset=utf-8',
      disposition: 'attachment; filename="work-orders.csv"',
    });
  }

  @Get('shared')
  @Audited('work_order.list_shared', 'work_order', true)
  @Roles(...workOrderMemberRoles)
  @Header('Cache-Control', 'no-store')
  listShared(@CurrentUser() user: AuthenticatedUser) {
    return this.queries.execute(new ListSharedWorkOrdersQuery(user));
  }

  @Get('dispatch-notices')
  @Audited('work_order.read_dispatch_notices', 'work_order', true)
  @Roles('dispatcher', 'our_technician', 'client_admin', 'client_technician')
  @Header('Cache-Control', 'no-store')
  dispatchNotices(@CurrentUser() user: AuthenticatedUser) {
    return this.queries.execute(new ListDispatchNoticesQuery(user));
  }

  @Get('offers')
  @Audited('work_order.read_offers', 'work_order', true)
  @Roles(...workOrderTechnicianRoles)
  @Header('Cache-Control', 'no-store')
  offers(@CurrentUser() user: AuthenticatedUser) {
    return this.queries.execute(new ListWorkOrderOffersQuery(user));
  }

  @Get('rates')
  @Audited('work_order.read_rates', 'work_order_rates', true)
  @Roles('platform_admin')
  @Header('Cache-Control', 'no-store')
  rates() {
    return this.queries.execute(new ReadWorkOrderRatesQuery());
  }

  @Patch('rates')
  @Audited('work_order.update_rates', 'work_order_rates')
  @Roles('platform_admin')
  editRates(@CurrentUser() user: AuthenticatedUser, @Body() input: EditWorkOrderRatesDto) {
    return this.commands.execute(new EditWorkOrderRatesCommand(user, input));
  }

  @Get(':id')
  @Audited('work_order.read', 'work_order', true)
  @Header('Cache-Control', 'no-store')
  get(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queries.execute(new GetWorkOrderQuery(user, id));
  }

  @Get(':id/pdf')
  @Audited('work_order.pdf_download', 'work_order')
  @Header('Cache-Control', 'no-store')
  async pdf(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() { lang }: TicketPdfQuery,
    @Req() request: Request,
  ) {
    const language = lang ?? (request.acceptsLanguages('en', 'sq') === 'sq' ? 'sq' : 'en');
    const { content, number } = await this.downloads.pdf(user, id, language);
    return new StreamableFile(content, {
      type: 'application/pdf',
      disposition: `attachment; filename="${number.replace(/[^a-zA-Z0-9_-]/g, '_')}.pdf"`,
    });
  }

  @Get(':id/estimate')
  @Audited('work_order.read_estimate', 'work_order')
  @Header('Cache-Control', 'no-store')
  estimate(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.queries.execute(new ReadWorkOrderEstimateQuery(user, id));
  }

  @Post(':id/estimate')
  @Audited('work_order.propose_estimate', 'work_order')
  @Roles('platform_admin', 'dispatcher', 'our_technician')
  @Header('Cache-Control', 'no-store')
  proposeEstimate(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ProposeWorkOrderEstimateDto,
  ) {
    return this.commands.execute(
      new ChangeWorkOrderEstimateCommand(user, id, { type: 'propose', input }),
    );
  }

  @Post(':id/estimate/decision')
  @Audited('work_order.decide_estimate', 'work_order')
  @Roles('client_admin')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  decideEstimate(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: DecideWorkOrderEstimateDto,
  ) {
    return this.commands.execute(
      new ChangeWorkOrderEstimateCommand(user, id, { type: 'decide', input }),
    );
  }

  @Get(':id/messages')
  @Audited('work_order.read_messages', 'work_order')
  @Header('Cache-Control', 'no-store')
  messages(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() pagination: WorkOrderPaginationDto,
  ) {
    return this.queries.execute(new ListWorkOrderMessagesQuery(user, id, pagination));
  }

  @Post(':id/messages')
  @Audited('work_order.post_message', 'work_order_message')
  @Header('Cache-Control', 'no-store')
  postMessage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: PostWorkOrderMessageDto,
  ) {
    return this.commands.execute(new PostWorkOrderMessageCommand(user, id, input));
  }

  @Patch(':id/assignment')
  @Audited('work_order.assigned', 'work_order')
  @Roles(...workOrderAssignmentRoles)
  assign(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { assigneeId }: AssignWorkOrderDto,
  ) {
    return this.commands.execute(
      new ChangeWorkOrderCommand(user, id, { type: 'assigned', assigneeId }),
    );
  }

  @Get(':id/suggested-technicians')
  @Audited('work_order.suggest_technicians', 'work_order', true)
  @Roles(...workOrderAssignmentRoles)
  @Header('Cache-Control', 'no-store')
  suggestTechnicians(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.queries.execute(new SuggestTechniciansQuery(user, id));
  }

  @Post(':id/acknowledge')
  @Audited('work_order.acknowledged', 'work_order')
  @Roles(...workOrderTechnicianRoles)
  @HttpCode(HttpStatus.OK)
  acknowledge(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new ChangeWorkOrderCommand(user, id, { type: 'acknowledged' }));
  }

  @Post(':id/claim')
  @Audited('work_order.claimed', 'work_order')
  @Roles(...workOrderTechnicianRoles)
  @HttpCode(HttpStatus.OK)
  claim(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new ChangeWorkOrderCommand(user, id, { type: 'claimed' }));
  }

  @Patch(':id/status')
  @Audited('work_order.status_changed', 'work_order')
  @Roles(...workOrderTechnicianRoles)
  updateStatus(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: UpdateWorkOrderStatusDto,
  ) {
    return this.commands.execute(
      new ChangeWorkOrderCommand(user, id, { type: 'status_changed', input }),
    );
  }

  @Post(':id/confirm')
  @Audited('work_order.confirmed', 'work_order')
  @HttpCode(HttpStatus.OK)
  confirm(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new ChangeWorkOrderCommand(user, id, { type: 'confirmed' }));
  }

  @Post(':id/reopen')
  @Audited('work_order.reopened', 'work_order')
  @HttpCode(HttpStatus.OK)
  reopen(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { reason }: WorkOrderReasonDto,
  ) {
    return this.commands.execute(
      new ChangeWorkOrderCommand(user, id, { type: 'reopened', reason }),
    );
  }

  @Post(':id/cancel')
  @Audited('work_order.cancelled', 'work_order')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { reason }: WorkOrderReasonDto,
  ) {
    return this.commands.execute(
      new ChangeWorkOrderCommand(user, id, { type: 'cancelled', reason }),
    );
  }

  @Post(':id/logs')
  @Audited('work_order.add_log', 'work_order_log')
  @Roles(...workOrderTechnicianRoles)
  logTime(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: AddWorkOrderLogDto,
  ) {
    return this.commands.execute(new AddWorkOrderLogCommand(user, id, input));
  }

  @Post(':id/parts')
  @Audited('work_order.add_part', 'work_order_part')
  @Roles(...workOrderTechnicianRoles)
  addPart(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: AddWorkOrderPartDto,
  ) {
    return this.commands.execute(new AddWorkOrderPartCommand(user, id, input));
  }

  @Post(':id/attachments')
  @Audited('work_order.add_attachment', 'work_order_attachment')
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: maxWorkOrderImageBytes + 1, files: 1, fields: 1, fieldSize: 32 },
    }),
  )
  attachImage(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { kind }: AddWorkOrderAttachmentDto,
    @UploadedFile() file?: WorkOrderImage,
  ) {
    return this.commands.execute(new AddWorkOrderAttachmentCommand(user, id, kind, file));
  }
}
