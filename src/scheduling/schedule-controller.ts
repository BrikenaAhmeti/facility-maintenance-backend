import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { ChangeScheduleCommand, ReadScheduleQuery } from './schedule-commands';
import {
  AbsenceDto,
  ScheduleQueryDto,
  ScheduleSettingsDto,
  ShiftDateDto,
  ShiftDto,
  SubstituteDto,
} from './schedule-dto';
import { schedulerRoles } from './schedule-team';

@Controller('schedules')
@Roles(...schedulerRoles)
export class ScheduleController {
  constructor(
    private readonly commands: CommandBus,
    private readonly queries: QueryBus,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  read(@CurrentUser() user: AuthenticatedUser, @Query() { weekStart }: ScheduleQueryDto) {
    return this.queries.execute(new ReadScheduleQuery(user, weekStart));
  }

  @Post('shifts')
  @HttpCode(204)
  create(@CurrentUser() user: AuthenticatedUser, @Body() input: ShiftDto) {
    return this.commands.execute(new ChangeScheduleCommand(user, { type: 'saveShift', input }));
  }

  @Put('shifts/:id')
  @HttpCode(204)
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: ShiftDto,
  ) {
    return this.commands.execute(new ChangeScheduleCommand(user, { type: 'saveShift', id, input }));
  }

  @Delete('shifts/:id')
  @HttpCode(204)
  remove(@CurrentUser() user: AuthenticatedUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.commands.execute(new ChangeScheduleCommand(user, { type: 'deleteShift', id }));
  }

  @Put('absences/:technicianId/:date')
  @HttpCode(204)
  markAbsent(@CurrentUser() user: AuthenticatedUser, @Param() input: AbsenceDto) {
    return this.commands.execute(
      new ChangeScheduleCommand(user, { type: 'absence', input, absent: true }),
    );
  }

  @Delete('absences/:technicianId/:date')
  @HttpCode(204)
  clearAbsence(@CurrentUser() user: AuthenticatedUser, @Param() input: AbsenceDto) {
    return this.commands.execute(
      new ChangeScheduleCommand(user, { type: 'absence', input, absent: false }),
    );
  }

  @Put('shifts/:id/substitutions/:date')
  @HttpCode(204)
  replace(
    @CurrentUser() user: AuthenticatedUser,
    @Param() { id, date }: ShiftDateDto,
    @Body() { technicianId }: SubstituteDto,
  ) {
    return this.commands.execute(
      new ChangeScheduleCommand(user, { type: 'substitute', id, date, technicianId }),
    );
  }

  @Delete('shifts/:id/substitutions/:date')
  @HttpCode(204)
  clearReplacement(@CurrentUser() user: AuthenticatedUser, @Param() { id, date }: ShiftDateDto) {
    return this.commands.execute(new ChangeScheduleCommand(user, { type: 'substitute', id, date }));
  }

  @Patch('settings')
  @HttpCode(204)
  settings(
    @CurrentUser() user: AuthenticatedUser,
    @Body() { notifyAllQualified }: ScheduleSettingsDto,
  ) {
    return this.commands.execute(
      new ChangeScheduleCommand(user, { type: 'settings', enabled: notifyAllQualified }),
    );
  }
}
