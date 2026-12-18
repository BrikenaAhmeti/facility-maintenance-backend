import {
  BadRequestException,
  Body,
  Controller,
  Header,
  Headers,
  HttpException,
  Post,
} from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { ReportWorkOrderCommand, workOrderReporterRoles } from './report-work-order';
import { ReportWorkOrderDto } from './work-order-dto';

@Controller('work-orders')
@Roles(...workOrderReporterRoles)
export class WorkOrderController {
  constructor(private readonly commands: CommandBus) {}

  @Post()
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
}
