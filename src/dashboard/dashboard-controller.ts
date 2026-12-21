import { Controller, Get, Header, Query } from '@nestjs/common';
import { QueryBus } from '@nestjs/cqrs';
import { Audited } from '../audit/audit-http';
import { CurrentUser, Roles, type AuthenticatedUser } from '../shared/auth-decorators';
import { WorkOrderFiltersDto } from '../work-orders/work-order-dto';
import { ReadDashboardSummaryQuery, ReadDashboardTechniciansQuery } from './dashboard-queries';

@Controller('dashboard')
@Roles('platform_admin', 'client_admin')
export class DashboardController {
  constructor(private readonly queries: QueryBus) {}

  @Get('summary')
  @Audited('dashboard.read_summary', 'dashboard')
  @Header('Cache-Control', 'no-store')
  summary(@CurrentUser() user: AuthenticatedUser, @Query() filters: WorkOrderFiltersDto) {
    return this.queries.execute(new ReadDashboardSummaryQuery(user, filters));
  }

  @Get('technicians')
  @Audited('dashboard.read_technicians', 'dashboard')
  @Header('Cache-Control', 'no-store')
  technicians(@CurrentUser() user: AuthenticatedUser, @Query() filters: WorkOrderFiltersDto) {
    return this.queries.execute(new ReadDashboardTechniciansQuery(user, filters));
  }
}
