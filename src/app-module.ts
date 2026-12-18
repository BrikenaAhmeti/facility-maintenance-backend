import { Module } from '@nestjs/common';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { MaintenanceConsumer } from './projections/maintenance-consumer';
import { MaintenanceProjections } from './projections/maintenance-projections';
import { SharedModule } from './shared/shared-module';
import { ChangeWorkOrderHandler } from './work-orders/change-work-order';
import { ReportWorkOrderHandler } from './work-orders/report-work-order';
import { WorkOrderController } from './work-orders/work-order-controller';
import { WorkOrderEvents } from './work-orders/work-order-events';
import {
  GetWorkOrderHandler,
  ListWorkOrdersHandler,
  SuggestTechniciansHandler,
} from './work-orders/work-order-queries';

@Module({
  imports: [SharedModule.forService('maintenance')],
  controllers: [HealthController, WorkOrderController],
  providers: [
    Database,
    MaintenanceProjections,
    MaintenanceConsumer,
    ReportWorkOrderHandler,
    ChangeWorkOrderHandler,
    ListWorkOrdersHandler,
    GetWorkOrderHandler,
    SuggestTechniciansHandler,
    WorkOrderEvents,
  ],
})
export class AppModule {}
