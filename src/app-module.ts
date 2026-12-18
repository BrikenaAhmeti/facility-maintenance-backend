import { Module } from '@nestjs/common';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { MaintenanceConsumer } from './projections/maintenance-consumer';
import { MaintenanceProjections } from './projections/maintenance-projections';
import { SharedModule } from './shared/shared-module';
import { ReportWorkOrderHandler } from './work-orders/report-work-order';
import { WorkOrderController } from './work-orders/work-order-controller';
import { WorkOrderEvents } from './work-orders/work-order-events';

@Module({
  imports: [SharedModule.forService('maintenance')],
  controllers: [HealthController, WorkOrderController],
  providers: [
    Database,
    MaintenanceProjections,
    MaintenanceConsumer,
    ReportWorkOrderHandler,
    WorkOrderEvents,
  ],
})
export class AppModule {}
