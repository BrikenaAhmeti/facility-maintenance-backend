import { S3Client, HeadBucketCommand, CreateBucketCommand } from '@aws-sdk/client-s3';
import console from 'node:console';
import process from 'node:process';

const { S3_ENDPOINT, S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
const client = new S3Client({
  endpoint: S3_ENDPOINT,
  region: S3_REGION,
  forcePathStyle: true,
  credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY },
});
const bucket = { Bucket: S3_BUCKET };

async function ensureBucket() {
  try {
    await client.send(new HeadBucketCommand(bucket));
  } catch (error) {
    if (error.$metadata?.httpStatusCode !== 404) throw error;
    try {
      await client.send(new CreateBucketCommand(bucket));
    } catch (createError) {
      if (createError.name !== 'BucketAlreadyOwnedByYou') throw createError;
      await client.send(new HeadBucketCommand(bucket));
    }
  }
}

ensureBucket()
  .finally(() => client.destroy())
  .catch((error) => {
    console.error('Storage bucket initialization failed:', error.name);
    process.exitCode = 1;
  });
