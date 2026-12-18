import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  type OnModuleDestroy,
} from '@nestjs/common';

function readStorage() {
  const endpoint = process.env.S3_ENDPOINT?.trim();
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim();
  if (!endpoint && !bucket && !accessKeyId && !secretAccessKey) return;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      'S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together',
    );
  }

  const url = URL.parse(endpoint);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'S3_ENDPOINT must be an HTTP or HTTPS URL without credentials, a query or a fragment',
    );
  }

  return {
    bucket,
    client: new S3Client({
      endpoint: url.href,
      region: process.env.S3_REGION?.trim() || 'us-east-1',
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
    }),
  };
}

@Injectable()
export class WorkOrderStorage implements OnModuleDestroy {
  private readonly logger = new Logger(WorkOrderStorage.name);
  private readonly storage = readStorage();

  onModuleDestroy() {
    this.storage?.client.destroy();
  }

  async upload(key: string, body: Buffer, contentType: string) {
    const { client, bucket } = this.requireStorage();
    try {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentLength: body.length,
          ContentType: contentType,
          ContentDisposition: 'attachment',
          CacheControl: 'private, no-store',
        }),
        { abortSignal: AbortSignal.timeout(15_000) },
      );
    } catch (error) {
      this.logger.warn(
        `Work order image upload failed (${error instanceof Error ? error.name : 'unknown error'})`,
      );
      throw new ServiceUnavailableException({
        code: 'WORK_ORDER_STORAGE_UNAVAILABLE',
        message: 'The work order image could not be stored',
      });
    }
  }

  async remove(key: string) {
    const { client, bucket } = this.requireStorage();
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: AbortSignal.timeout(5_000),
    });
  }

  downloadUrl(key: string) {
    const { client, bucket } = this.requireStorage();
    return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
      expiresIn: 300,
    });
  }

  private requireStorage() {
    if (!this.storage) {
      throw new ServiceUnavailableException({
        code: 'WORK_ORDER_STORAGE_UNAVAILABLE',
        message: 'Work order image storage is unavailable',
      });
    }
    return this.storage;
  }
}
