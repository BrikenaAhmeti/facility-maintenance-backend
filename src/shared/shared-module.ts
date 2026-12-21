import {
  Global,
  Module,
  ValidationPipe,
  type DynamicModule,
  type INestApplication,
  type NestApplicationOptions,
} from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { CqrsModule } from '@nestjs/cqrs';
import helmet from 'helmet';
import { JwtGuard, RolesGuard } from './auth-guards';
import { EventPublisher } from './event-publisher';
import { eventService } from './event';
import { Metrics, MetricsController } from './metrics';
import { RabbitMqClient } from './rabbitmq-client';
import { RedisClient } from './redis-client';
import { correlationIdHeader } from './request-context';
import { RequestMiddleware } from './request-middleware';
import { SharedConfig } from './shared-config';
import { SharedLogger } from './shared-logger';

@Global()
@Module({
  imports: [CqrsModule.forRoot()],
  controllers: [MetricsController],
  providers: [
    SharedConfig,
    SharedLogger,
    Metrics,
    RequestMiddleware,
    RedisClient,
    RabbitMqClient,
    EventPublisher,
    JwtGuard,
    RolesGuard,
    {
      provide: APP_PIPE,
      useFactory: () =>
        new ValidationPipe({
          transform: true,
          whitelist: true,
          forbidNonWhitelisted: true,
          forbidUnknownValues: true,
        }),
    },
  ],
  exports: [CqrsModule, RedisClient, RabbitMqClient, EventPublisher, JwtGuard, RolesGuard],
})
export class SharedModule {
  static forService(name: string): DynamicModule {
    return {
      module: SharedModule,
      providers: [{ provide: eventService, useValue: name }],
      exports: [eventService],
    };
  }

  static configure(
    app: INestApplication,
    options: NestApplicationOptions,
    exposedHeaders: string[] = [],
  ) {
    if (options.logger === undefined) app.useLogger(app.get(SharedLogger));

    const requests = app.get(RequestMiddleware);
    app.use(requests.use.bind(requests));
    app.use(helmet());
    app.enableCors({
      origin: [app.get(SharedConfig).corsOrigin],
      credentials: true,
      exposedHeaders: [correlationIdHeader, ...exposedHeaders],
    });
  }
}
