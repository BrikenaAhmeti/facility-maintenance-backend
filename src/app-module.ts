import { Module } from '@nestjs/common';
import {
  AuditAttemptGuard,
  AuditExceptionFilter,
  MaintenanceMembershipGuard,
  MaintenanceReads,
} from './audit/audit-http';
import { DashboardCache } from './dashboard/dashboard-cache';
import { DashboardController } from './dashboard/dashboard-controller';
import {
  ReadDashboardSummaryHandler,
  ReadDashboardTechniciansHandler,
} from './dashboard/dashboard-queries';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { MaintenanceConsumer } from './projections/maintenance-consumer';
import { MaintenanceProjections } from './projections/maintenance-projections';
import {
  ListPreventiveHandler,
  PreventiveController,
  SavePreventiveHandler,
} from './scheduling/preventive-controller';
import { PreventiveWorker } from './scheduling/preventive-worker';
import { ChangeScheduleHandler, ReadScheduleHandler } from './scheduling/schedule-commands';
import { ScheduleController } from './scheduling/schedule-controller';
import { WorkOrderDispatch } from './scheduling/work-order-dispatch';
import { SharedModule } from './shared/shared-module';
import { ChangeWorkOrderHandler } from './work-orders/change-work-order';
import { ReportWorkOrderHandler } from './work-orders/report-work-order';
import { WorkOrderController } from './work-orders/work-order-controller';
import { WorkOrderDownloads } from './work-orders/work-order-downloads';
import {
  AddWorkOrderAttachmentHandler,
  AddWorkOrderLogHandler,
  AddWorkOrderPartHandler,
} from './work-orders/work-order-entries';
import {
  ChangeWorkOrderEstimateHandler,
  EditWorkOrderRatesHandler,
  ReadWorkOrderEstimateHandler,
  ReadWorkOrderRatesHandler,
} from './work-orders/work-order-estimates';
import { WorkOrderEvents } from './work-orders/work-order-events';
import {
  ListWorkOrderMessagesHandler,
  PostWorkOrderMessageHandler,
} from './work-orders/work-order-messages';
import { ListWorkOrderOffersHandler } from './work-orders/work-order-offers';
import {
  GetWorkOrderHandler,
  ListDispatchNoticesHandler,
  ListSharedWorkOrdersHandler,
  ListWorkOrdersHandler,
  SuggestTechniciansHandler,
} from './work-orders/work-order-queries';
import { WorkOrderStorage } from './work-orders/work-order-storage';

@Module({
  imports: [SharedModule.forService('maintenance')],
  controllers: [
    HealthController,
    ScheduleController,
    PreventiveController,
    WorkOrderController,
    DashboardController,
  ],
  providers: [
    Database,
    AuditAttemptGuard,
    AuditExceptionFilter,
    MaintenanceMembershipGuard,
    MaintenanceReads,
    DashboardCache,
    ReadDashboardSummaryHandler,
    ReadDashboardTechniciansHandler,
    MaintenanceProjections,
    MaintenanceConsumer,
    ReadScheduleHandler,
    ChangeScheduleHandler,
    ListPreventiveHandler,
    SavePreventiveHandler,
    PreventiveWorker,
    WorkOrderDispatch,
    ReportWorkOrderHandler,
    ChangeWorkOrderHandler,
    ListWorkOrdersHandler,
    ListSharedWorkOrdersHandler,
    GetWorkOrderHandler,
    ListDispatchNoticesHandler,
    ListWorkOrderOffersHandler,
    SuggestTechniciansHandler,
    AddWorkOrderLogHandler,
    AddWorkOrderPartHandler,
    AddWorkOrderAttachmentHandler,
    ReadWorkOrderEstimateHandler,
    ChangeWorkOrderEstimateHandler,
    ReadWorkOrderRatesHandler,
    EditWorkOrderRatesHandler,
    ListWorkOrderMessagesHandler,
    PostWorkOrderMessageHandler,
    WorkOrderEvents,
    WorkOrderDownloads,
    WorkOrderStorage,
  ],
})
export class AppModule {}
