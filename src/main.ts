import 'reflect-metadata';
import { RequestMethod, type NestApplicationOptions } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { loadEnvFile } from 'node:process';
import { AppModule } from './app-module';
import {
  AuditAttemptGuard,
  AuditExceptionFilter,
  MaintenanceMembershipGuard,
  MaintenanceReads,
} from './audit/audit-http';
import { apiPrefix, demoServedByEnabled, parsePort } from './environment';
import { JwtGuard, RolesGuard } from './shared/auth-guards';
import { metricsPath } from './shared/metrics';
import { SharedModule } from './shared/shared-module';

export async function createApp(options: NestApplicationOptions = {}) {
  const demo = demoServedByEnabled(process.env.DEMO_SERVED_BY);
  const app = await NestFactory.create(AppModule, {
    abortOnError: false,
    bufferLogs: options.logger === undefined,
    ...options,
  });
  const servedByHeader = 'X-Served-By';
  if (demo) {
    const pod = hostname();
    app.use((_request: Request, response: Response, next: NextFunction) => {
      response.setHeader(servedByHeader, pod);
      next();
    });
  }
  SharedModule.configure(app, options, demo ? [servedByHeader] : []);
  app.useGlobalGuards(
    app.get(AuditAttemptGuard),
    app.get(JwtGuard),
    app.get(MaintenanceMembershipGuard),
    app.get(RolesGuard),
  );
  app.useGlobalInterceptors(app.get(MaintenanceReads));
  app.useGlobalFilters(app.get(AuditExceptionFilter));
  app.setGlobalPrefix(apiPrefix, {
    exclude: [
      { path: 'health', method: RequestMethod.GET },
      { path: metricsPath, method: RequestMethod.GET },
    ],
  });

  return app;
}

async function bootstrap() {
  if (existsSync('.env')) loadEnvFile();

  const port = parsePort(process.env.PORT);
  const app = await createApp();
  app.enableShutdownHooks();
  await app.listen(port);
}

if (require.main === module) void bootstrap();
