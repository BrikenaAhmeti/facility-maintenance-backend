import { Module } from '@nestjs/common';
import { Database } from './database/database';
import { HealthController } from './health/health-controller';
import { MaintenanceConsumer } from './projections/maintenance-consumer';
import { MaintenanceProjections } from './projections/maintenance-projections';
import { SharedModule } from './shared/shared-module';

@Module({
  imports: [SharedModule.forService('maintenance')],
  controllers: [HealthController],
  providers: [Database, MaintenanceProjections, MaintenanceConsumer],
})
export class AppModule {}
