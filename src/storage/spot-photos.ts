import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import imageSize from 'image-size';
import type * as AzureStorageBlob from '@azure/storage-blob';
import { env } from '../config/env.js';
import { MediaType } from '../utils/media-mime.js';
import { R2_CACHE_CONTROL, r2Client, r2Key, r2PublicUrl, s3 } from './r2.js';

// Plan 125c: @azure/storage-blob (~1 s to load) is required only when Azure storage is used.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const azureBlob = (): typeof AzureStorageBlob => require('@azure/storage-blob');

export interface SpotMediaSaveResult {
  object_key: string;
  url: string;
  size_bytes: number;
  mime_type: string;
  media_type: MediaType;
  width: number;
  height: number;
}

export type SpotPhotoSaveResult = SpotMediaSaveResult;

export interface SpotPhotoStorageProvider {
  readonly name: 'local' | 'azure' | 'r2';
  savePhoto(buffer: Buffer, mimeType: string, extension: string, mediaType?: MediaType): Promise<SpotMediaSaveResult>;
  deletePhoto(objectKey: string): Promise<void>;
}

export class LocalStorageProvider implements SpotPhotoStorageProvider {
  readonly name = 'local' as const;
  private uploadDir: string;

  constructor() {
    this.uploadDir = path.resolve(process.cwd(), env.LOCAL_UPLOAD_DIR || 'uploads/spot-photos');
    this.ensureUploadDir();
  }

  private ensureUploadDir(): string {
    const resolved = path.resolve(process.cwd(), env.LOCAL_UPLOAD_DIR || 'uploads/spot-photos');
    if (!fs.existsSync(resolved)) {
      fs.mkdirSync(resolved, { recursive: true });
    }
    return resolved;
  }

  getUploadDir(): string {
    return this.ensureUploadDir();
  }

  async savePhoto(
    buffer: Buffer,
    mimeType: string,
    extension: string,
    mediaType: MediaType = 'image',
  ): Promise<SpotMediaSaveResult> {
    const dir = this.getUploadDir();
    const cleanExt = extension.replace(/^\.+/, '') || (mediaType === 'video' ? 'mp4' : 'jpg');
    const prefix = mediaType === 'video' ? 'spot_video' : 'spot_photo';
    const objectKey = `${prefix}_${randomUUID()}.${cleanExt}`;
    const filePath = path.resolve(dir, objectKey);

    // Prevent path traversal
    if (!filePath.startsWith(dir)) {
      throw new Error('PATH_TRAVERSAL_ATTEMPT');
    }

    await fs.promises.writeFile(filePath, buffer);

    let width = 0;
    let height = 0;
    if (mediaType === 'image') {
      try {
        const dimensions = imageSize(buffer);
        width = dimensions.width || 0;
        height = dimensions.height || 0;
      } catch (_e) {
        // Fallback 0 dimensions if image header parsing fails
      }
    }

    const url = `/api/v1/uploads/spot-photos/${objectKey}`;

    return {
      object_key: objectKey,
      url,
      size_bytes: buffer.length,
      mime_type: mimeType,
      media_type: mediaType,
      width,
      height,
    };
  }

  async deletePhoto(objectKey: string): Promise<void> {
    const dir = this.getUploadDir();
    const filePath = path.resolve(dir, objectKey);

    if (!filePath.startsWith(dir)) {
      throw new Error('PATH_TRAVERSAL_ATTEMPT');
    }

    if (fs.existsSync(filePath)) {
      await fs.promises.unlink(filePath);
    }
  }
}

export class AzureBlobStorageProvider implements SpotPhotoStorageProvider {
  readonly name = 'azure' as const;
  private containerName: string;
  private connectionString: string;

  constructor() {
    if (!env.AZURE_STORAGE_CONNECTION_STRING) {
      throw new Error('STORAGE_CONFIG_ERROR: AZURE_STORAGE_CONNECTION_STRING is missing');
    }
    this.connectionString = env.AZURE_STORAGE_CONNECTION_STRING;
    this.containerName = env.AZURE_STORAGE_CONTAINER_NAME || 'spot-photos';
  }

  async savePhoto(
    buffer: Buffer,
    mimeType: string,
    extension: string,
    mediaType: MediaType = 'image',
  ): Promise<SpotMediaSaveResult> {
    const blobServiceClient = azureBlob().BlobServiceClient.fromConnectionString(this.connectionString);
    const containerClient = blobServiceClient.getContainerClient(this.containerName);
    await containerClient.createIfNotExists({ access: 'blob' });

    const cleanExt = extension.replace(/^\.+/, '') || (mediaType === 'video' ? 'mp4' : 'jpg');
    const prefix = mediaType === 'video' ? 'spot_video' : 'spot_photo';
    const objectKey = `${prefix}_${randomUUID()}.${cleanExt}`;
    const blockBlobClient = containerClient.getBlockBlobClient(objectKey);

    await blockBlobClient.uploadData(buffer, {
      blobHTTPHeaders: { blobContentType: mimeType },
    });

    let width = 0;
    let height = 0;
    if (mediaType === 'image') {
      try {
        const dimensions = imageSize(buffer);
        width = dimensions.width || 0;
        height = dimensions.height || 0;
      } catch (_e) {
        // Fallback 0
      }
    }

    return {
      object_key: objectKey,
      url: blockBlobClient.url,
      size_bytes: buffer.length,
      mime_type: mimeType,
      media_type: mediaType,
      width,
      height,
    };
  }

  async deletePhoto(objectKey: string): Promise<void> {
    const blobServiceClient = azureBlob().BlobServiceClient.fromConnectionString(this.connectionString);
    const containerClient = blobServiceClient.getContainerClient(this.containerName);
    const blockBlobClient = containerClient.getBlockBlobClient(objectKey);
    await blockBlobClient.deleteIfExists();
  }
}

// Plan 128.4: public spot media on Cloudflare R2, served from R2_PUBLIC_BASE_URL.
export class R2StorageProvider implements SpotPhotoStorageProvider {
  readonly name = 'r2' as const;

  async savePhoto(
    buffer: Buffer,
    mimeType: string,
    extension: string,
    mediaType: MediaType = 'image',
  ): Promise<SpotMediaSaveResult> {
    const cleanExt = extension.replace(/^\.+/, '') || (mediaType === 'video' ? 'mp4' : 'jpg');
    const prefix = mediaType === 'video' ? 'spot_video' : 'spot_photo';
    const objectKey = `${prefix}_${randomUUID()}.${cleanExt}`;

    await r2Client().send(
      new (s3().PutObjectCommand)({
        Bucket: env.R2_BUCKET,
        Key: r2Key(objectKey),
        Body: buffer,
        ContentType: mimeType,
        CacheControl: R2_CACHE_CONTROL,
      }),
    );

    let width = 0;
    let height = 0;
    if (mediaType === 'image') {
      try {
        const dimensions = imageSize(buffer);
        width = dimensions.width || 0;
        height = dimensions.height || 0;
      } catch (_e) {
        // Fallback 0
      }
    }

    return {
      object_key: objectKey,
      url: r2PublicUrl(objectKey),
      size_bytes: buffer.length,
      mime_type: mimeType,
      media_type: mediaType,
      width,
      height,
    };
  }

  async deletePhoto(objectKey: string): Promise<void> {
    await r2Client().send(new (s3().DeleteObjectCommand)({ Bucket: env.R2_BUCKET, Key: r2Key(objectKey) }));
  }
}

/** The configured provider, or the one a stored asset was saved with (Plan 128.4). */
export function getSpotPhotoStorageProvider(name: string = env.SPOT_PHOTO_STORAGE): SpotPhotoStorageProvider {
  if (name === 'azure') {
    return new AzureBlobStorageProvider();
  }
  if (name === 'r2') {
    return new R2StorageProvider();
  }
  return new LocalStorageProvider();
}
