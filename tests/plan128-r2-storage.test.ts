// Plan 128.4: R2 storage provider, env checks and the legacy upload redirect (S3 client mocked).
import request from 'supertest';

const send = jest.fn();
jest.mock('@aws-sdk/client-s3', () => {
  const cmd = (name: string) =>
    class {
      readonly name = name;
      constructor(readonly input: Record<string, unknown>) {}
    };
  return {
    S3Client: jest.fn().mockImplementation(() => ({ send })),
    PutObjectCommand: cmd('put'),
    DeleteObjectCommand: cmd('delete'),
    HeadBucketCommand: cmd('head'),
  };
});

// This suite reloads modules after changing env, so it loads them with require.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const load = (path: string) => require(path);

const R2_ENV = {
  SPOT_PHOTO_STORAGE: 'r2',
  R2_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
  R2_ACCESS_KEY_ID: 'test-key',
  R2_SECRET_ACCESS_KEY: 'test-secret',
  R2_BUCKET: 'jdq-media',
  R2_PUBLIC_BASE_URL: 'https://media.example.test/',
};

describe('Plan 128.4 R2 spot media storage', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.resetModules();
    send.mockReset();
    Object.assign(process.env, R2_ENV);
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('saves to spot-photos/<key> with an immutable cache header and returns the public URL', async () => {
    const { getSpotPhotoStorageProvider } = load('../src/storage/spot-photos');
    const provider = getSpotPhotoStorageProvider();
    expect(provider.name).toBe('r2');
    const result = await provider.savePhoto(Buffer.from('not-an-image'), 'image/jpeg', 'jpg');
    expect(result.object_key).toMatch(/^spot_photo_[0-9a-f-]+\.jpg$/);
    expect(result.url).toBe(`https://media.example.test/spot-photos/${result.object_key}`);
    const input = send.mock.calls[0][0].input;
    expect(input).toMatchObject({
      Bucket: 'jdq-media',
      Key: `spot-photos/${result.object_key}`,
      ContentType: 'image/jpeg',
      CacheControl: 'public, max-age=31536000, immutable',
    });
  });

  it('deletes through the provider an asset was saved with', async () => {
    const { getSpotPhotoStorageProvider } = load('../src/storage/spot-photos');
    await getSpotPhotoStorageProvider('r2').deletePhoto('spot_photo_x.jpg');
    expect(send.mock.calls[0][0].input).toEqual({ Bucket: 'jdq-media', Key: 'spot-photos/spot_photo_x.jpg' });
    expect(getSpotPhotoStorageProvider('local').name).toBe('local');
  });

  it('refuses to start without the R2 settings', () => {
    delete process.env.R2_SECRET_ACCESS_KEY;
    expect(() => load('../src/config/env')).toThrow(/R2_SECRET_ACCESS_KEY required/);
  });

  it('redirects old upload links to R2 only when R2_LEGACY_UPLOAD_REDIRECT is on', async () => {
    process.env.R2_LEGACY_UPLOAD_REDIRECT = 'true';
    const { app } = load('../src/app');
    const res = await request(app).get('/api/v1/uploads/spot-photos/spot_photo_abc.jpg');
    expect(res.status).toBe(301);
    expect(res.headers.location).toBe('https://media.example.test/spot-photos/spot_photo_abc.jpg');
    const catalog = await request(app).get('/api/v1/uploads/spot-photos/catalog/36/36973515c4d8-w640.webp');
    expect(catalog.status).toBe(301);
    expect(catalog.headers.location).toBe('https://media.example.test/spot-photos/catalog/36/36973515c4d8-w640.webp');
    const traversal = await request(app).get('/api/v1/uploads/spot-photos/..%2F..%2F.env');
    expect(traversal.status).not.toBe(301);
  });
});
