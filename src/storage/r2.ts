// Plan 128.4: Cloudflare R2 (S3-compatible) for public spot media. Objects live under
// `spot-photos/<object_key>` and are served from R2_PUBLIC_BASE_URL (a Cloudflare custom domain).
// @aws-sdk/client-s3 is required lazily so local runs and tests never load it.
import type * as ClientS3 from '@aws-sdk/client-s3';
import { env } from '../config/env.js';

export const R2_PREFIX = 'spot-photos/';

// eslint-disable-next-line @typescript-eslint/no-require-imports
export const s3 = (): typeof ClientS3 => require('@aws-sdk/client-s3');

let client: ClientS3.S3Client | null = null;

export function r2Client(): ClientS3.S3Client {
  if (!client) {
    client = new (s3().S3Client)({
      region: 'auto',
      endpoint: env.R2_ENDPOINT,
      forcePathStyle: true,
      credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
      // R2 does not need the SDK's default extra checksums.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  return client;
}

export const r2Key = (objectKey: string): string => `${R2_PREFIX}${objectKey}`;

export const r2PublicUrl = (objectKey: string): string =>
  `${env.R2_PUBLIC_BASE_URL.replace(/\/+$/, '')}/${r2Key(objectKey)}`;

// Object keys are random UUID names, so a stored object never changes.
export const R2_CACHE_CONTROL = 'public, max-age=31536000, immutable';
