import 'reflect-metadata';
import { MetadataScanner, ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { before } from '@nestjs/swagger/plugin';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import process from 'node:process';
import { format, resolveConfig } from 'prettier';
import ts from 'typescript';

const output = resolve('dist/openapi');
const require = createRequire(import.meta.url);
const string = { type: 'string' };
const httpError = { $ref: '#/components/schemas/HttpError' };

function compileControllers() {
  const report = (diagnostic) => {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
  };
  const config = ts.getParsedCommandLineOfConfigFile(
    'tsconfig.build.json',
    { outDir: output },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: report },
  );
  if (!config) throw new Error('Could not read the build configuration');
  if (config.errors.length) report(config.errors[0]);
  const program = ts.createProgram(config.fileNames, config.options);
  const emit = program.emit(undefined, undefined, undefined, false, {
    before: [
      before(
        {
          dtoFileNameSuffix: ['-dto.ts', 'work-order-controller.ts'],
          controllerFileNameSuffix: [],
          classValidatorShim: true,
        },
        program,
      ),
    ],
  });
  const errors = [...ts.getPreEmitDiagnostics(program), ...emit.diagnostics];
  if (errors.length) report(errors[0]);
}

function controllerAccess(app, publicRouteKey, rolesKey) {
  const scanner = new MetadataScanner();
  const access = new Map();
  for (const module of app.get(ModulesContainer).values()) {
    for (const { metatype } of module.controllers.values()) {
      for (const method of scanner.getAllMethodNames(metatype.prototype)) {
        const handler = metatype.prototype[method];
        const read = (key) =>
          Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, metatype);
        access.set(metatype.name + '.' + method, {
          public: read(publicRouteKey),
          roles: read(rolesKey),
        });
      }
    }
  }
  return access;
}

function errorResponse(description, example) {
  return {
    description,
    content: { 'application/json': { schema: httpError, ...(example && { example }) } },
  };
}

function errorExample(path, statusCode, error, code, message, details = null) {
  return {
    statusCode,
    code,
    error,
    message,
    details,
    path,
    timestamp: '2026-11-29T10:30:00.000Z',
    correlationId: 'maintenance-api-example',
  };
}

function documentAccess(document, access) {
  document.components.schemas.HttpError = {
    type: 'object',
    required: ['statusCode', 'error', 'message', 'details', 'path', 'timestamp', 'correlationId'],
    properties: {
      statusCode: { type: 'integer' },
      code: string,
      error: string,
      message: string,
      details: {
        nullable: true,
        description: 'Additional error information or validation messages.',
      },
      path: string,
      timestamp: { ...string, format: 'date-time' },
      correlationId: string,
    },
  };
  document.components.responses = {
    InvalidInput: errorResponse('Invalid input or unknown field.'),
    Unauthorized: errorResponse('Missing, invalid, or stale access token.'),
    Forbidden: errorResponse('Inactive membership or insufficient permission.'),
    NotFound: errorResponse('Resource unavailable in the current scope.'),
  };
  for (const [path, item] of Object.entries(document.paths)) {
    for (const operation of Object.values(item)) {
      const route = access.get(operation.operationId);
      if (!route)
        throw new Error('Could not resolve ' + operation.operationId + ' to its controller');
      if (route.public) continue;
      operation.security = [{ accessToken: [] }];
      if (route.roles?.length) operation['x-roles'] = route.roles;
      operation.responses['400'] = { $ref: '#/components/responses/InvalidInput' };
      operation.responses['401'] = { $ref: '#/components/responses/Unauthorized' };
      operation.responses['403'] = { $ref: '#/components/responses/Forbidden' };
      if (path.includes('{'))
        operation.responses['404'] = { $ref: '#/components/responses/NotFound' };
    }
  }
}

function documentReports(document, prefix, attachmentKinds, maxImageBytes) {
  const base = '/' + prefix + '/work-orders';
  const id = '5ee04377-d318-4671-9ecb-053393f4f78f';
  const report = document.paths[base].post;
  report.description = 'Report a covered item or a place and category in the current scope.';
  report.parameters = [
    ...report.parameters.filter(({ name }) => name.toLowerCase() !== 'idempotency-key'),
    {
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      schema: { ...string, minLength: 1, maxLength: 255 },
      description:
        'Reuse the same key for a retry. The first result is retained for 24 hours per reporter and organization.',
      example: '9b13311b-5def-4135-bd17-1c3e09ab6335',
    },
  ];
  const order = {
    title: 'Stairwell light is out',
    description: 'The light stopped working this morning.',
  };
  const reportBody = report.requestBody.content['application/json'];
  reportBody.schema = {
    allOf: [
      reportBody.schema,
      {
        oneOf: [
          { required: ['itemId'], not: { required: ['nodeId'] } },
          { required: ['nodeId', 'category'], not: { required: ['itemId'] } },
        ],
      },
    ],
  };
  reportBody.examples = {
    item: { value: { itemId: '507f191e810c19729de860e3', ...order } },
    place: { value: { nodeId: '507f191e810c19729de860e2', category: 'electrical', ...order } },
  };
  report.responses['201'].description = 'Work order created or its original response replayed.';
  report.responses['400'] = errorResponse(
    'Invalid input or missing Idempotency-Key.',
    errorExample(
      base,
      400,
      'Bad Request',
      'IDEMPOTENCY_KEY_REQUIRED',
      'Idempotency-Key must contain 1 to 255 characters',
    ),
  );
  report.responses['401'] = errorResponse(
    'Missing, invalid, or stale access token.',
    errorExample(
      base,
      401,
      'Unauthorized',
      'MEMBERSHIP_STALE',
      'Request a new access token for the current membership',
    ),
  );
  report.responses['403'] = errorResponse(
    'Inactive membership or insufficient permission.',
    errorExample(
      base,
      403,
      'Forbidden',
      'MEMBERSHIP_REQUIRED',
      'Active maintenance membership is required',
    ),
  );
  report.responses['422'] = errorResponse(
    'The item, location, or category cannot be reported under the current plan.',
    errorExample(base, 422, 'Unprocessable Entity', 'ITEM_NOT_COVERED', 'Item is not covered'),
  );
  report.responses['404'] = errorResponse(
    'The item or location is unavailable in the current scope.',
  );
  report.responses['503'] = errorResponse('A required projection or SLA rule is unavailable.');

  const attachment = document.paths[base + '/{id}/attachments'].post;
  attachment.description =
    'The reporter and owning client admin can add report photos. The assigned technician can add before and after photos.';
  attachment.requestBody = {
    required: true,
    content: {
      'multipart/form-data': {
        schema: {
          type: 'object',
          required: ['file', 'kind'],
          properties: {
            file: {
              ...string,
              format: 'binary',
              description:
                'JPEG, PNG, GIF, WebP, AVIF, or HEIC/HEIF, up to ' +
                maxImageBytes / 1024 ** 2 +
                ' MiB.',
            },
            kind: { ...string, enum: [...attachmentKinds] },
          },
        },
        encoding: {
          file: {
            contentType:
              'image/jpeg, image/png, image/gif, image/webp, image/avif, image/heic, image/heif',
          },
        },
      },
    },
  };
  attachment.responses['201'] = {
    description: 'Photo attached. The private download URL expires after five minutes.',
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {
            id: { ...string, format: 'uuid' },
            workOrderId: { ...string, format: 'uuid' },
            authorId: { ...string, format: 'uuid' },
            kind: { ...string, enum: [...attachmentKinds] },
            contentType: string,
            size: { type: 'integer' },
            createdAt: { ...string, format: 'date-time' },
            downloadUrl: { ...string, format: 'uri' },
          },
        },
      },
    },
  };
  attachment.responses['413'] = errorResponse('The image exceeds the upload limit.');
  attachment.responses['415'] = errorResponse('The file contents are not a supported image.');
  attachment.responses['503'] = errorResponse('The image storage is unavailable.');

  document.paths[base + '/{id}/status'].patch.responses['409'] = errorResponse(
    'The requested transition is unavailable from the current status.',
    errorExample(
      base + '/' + id + '/status',
      409,
      'Conflict',
      'WORK_ORDER_INVALID_TRANSITION',
      'A work order cannot go from assigned to done',
    ),
  );
  const claimPath = base + '/{id}/claim';
  document.paths[claimPath].post.responses['409'] = errorResponse(
    'The offer was already claimed or is no longer available.',
    errorExample(
      base + '/' + id + '/claim',
      409,
      'Conflict',
      'WORK_ORDER_OFFER_UNAVAILABLE',
      'This work order is no longer available to claim',
    ),
  );
  document.paths[base + '/{id}/pdf'].get.responses['200'] = {
    description: 'Authorized ticket download in English or Albanian.',
    content: { 'application/pdf': { schema: { ...string, format: 'binary' } } },
  };
  document.paths[base + '/export.csv'].get.responses['200'] = {
    description: 'CSV of all matching tickets in the current scope.',
    content: { 'text/csv': { schema: string } },
  };
  document.paths['/health'].get.responses['503'] = errorResponse(
    'PostgreSQL or Redis health check failed.',
  );
  document.paths['/metrics'].get.responses['200'] = {
    description: 'Prometheus metrics.',
    content: { 'text/plain': { schema: string } },
  };
}

async function generate() {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Generate OpenAPI in a local development environment');
  compileControllers();
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  Object.assign(process.env, {
    JWT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
    CORS_ORIGIN: 'http://localhost:5173',
    DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:1/maintenance',
    REDIS_URL: 'redis://127.0.0.1:1',
    RABBITMQ_URL: 'amqp://127.0.0.1:1',
    RABBITMQ_TLS: 'false',
    DEMO_SERVED_BY: 'false',
    S3_ENDPOINT: '',
    S3_PUBLIC_ENDPOINT: '',
    S3_BUCKET: '',
    S3_ACCESS_KEY_ID: '',
    S3_SECRET_ACCESS_KEY: '',
  });

  const { createApp } = require(resolve(output, 'main.js'));
  const { publicRouteKey, rolesKey } = require(resolve(output, 'shared/auth-decorators.js'));
  const { apiPrefix } = require(resolve(output, 'environment.js'));
  const { maxWorkOrderImageBytes, workOrderAttachmentKind } = require(
    resolve(output, 'database/work-order-schema.js'),
  );
  const app = await createApp({ logger: false });
  try {
    const config = new DocumentBuilder()
      .setTitle('Facility Maintenance API')
      .setDescription(
        'Use the RS256 bearer access token returned by Identity login for web or mobile. Protected routes verify active membership from the current Identity projection. Ticket scope also depends on the caller’s role and organization.',
      )
      .setVersion('1.0.0')
      .addBearerAuth({ bearerFormat: 'JWT' }, 'accessToken')
      .build();
    const document = SwaggerModule.createDocument(app, config, {
      operationIdFactory: (controller, method) => controller + '.' + method,
    });
    documentAccess(document, controllerAccess(app, publicRouteKey, rolesKey));
    documentReports(
      document,
      apiPrefix,
      workOrderAttachmentKind.enumValues,
      maxWorkOrderImageBytes,
    );
    const file = 'docs/openapi.json';
    await mkdir('docs', { recursive: true });
    await writeFile(
      file,
      await format(JSON.stringify(document), { ...(await resolveConfig(file)), filepath: file }),
    );
    process.stdout.write(
      'Wrote ' + file + ' with ' + Object.keys(document.paths).length + ' paths\n',
    );
  } finally {
    await app.close();
  }
}

await generate();
