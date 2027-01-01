import {
  ExecutionContext,
  INestApplication,
  Logger,
  ValidationPipe,
  VersioningType,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { DualAuthGuard } from '../../guards/dual-auth.guard';
import { AllExceptionsFilter } from '../../utils/all-exceptions.filter';
import { VideoController } from './video.controller';
import { VideoService } from './video.service';
import { uploadCompletionJson } from './upload-completion-json';

describe('Upload HTTP contracts', () => {
  let app: INestApplication;
  const initVideo = jest.fn().mockResolvedValue({});
  const completeVideo = jest.fn().mockResolvedValue({});
  const init = '/api/v1/videos/init';
  const complete = '/api/v1/videos/complete';
  const metadata = { title: 'Video', slug: 'video', size: 100 };
  let captured: Buffer | undefined;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [VideoController],
      providers: [
        { provide: VideoService, useValue: { initVideo, completeVideo } },
      ],
    })
      .overrideGuard(DualAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          const req = context.switchToHttp().getRequest();
          req.user = { id: 'owner' };
          captured = req.rawBody;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication({ rawBody: true });
    app.useGlobalFilters(new AllExceptionsFilter());
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.use(uploadCompletionJson);
    await app.init();
  });
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    await app.close();
  });

  it('preserves raw bytes and accepts all 10000 quoted checksums on completion', async () => {
    const payload = JSON.stringify({
      videoId: randomUUID(),
      storageKey: 'raw/local/video.mp4',
      duration: 0,
      uploadId: 'multipart',
      parts: Array.from({ length: 10000 }, (_, i) => ({
        PartNumber: i + 1,
        ETag: '"' + 'a'.repeat(64) + '"',
      })),
    });
    await request(app.getHttpServer())
      .post(complete)
      .type('json')
      .send(payload)
      .expect(200);
    expect(captured?.equals(Buffer.from(payload))).toBe(true);
    expect(completeVideo.mock.calls[0][1].parts).toHaveLength(10000);
    expect(completeVideo.mock.calls[0][1].parts[9999].ETag).toBe(
      '"' + 'a'.repeat(64) + '"',
    );
  }, 15000);

  it('masks malformed completion JSON and keeps both parser limits', async () => {
    const response = await request(app.getHttpServer())
      .post(complete)
      .type('json')
      .send('{"uploadId":"private-id",')
      .expect(400);
    expect(response.body.message).toBe('Invalid upload completion JSON');
    expect(
      JSON.stringify([
        response.body,
        jest.mocked(Logger.prototype.error).mock.calls,
      ]),
    ).not.toContain('private-id');
    await request(app.getHttpServer())
      .post(complete)
      .send({ padding: 'x'.repeat(2 * 1024 * 1024) })
      .expect(413);
    await request(app.getHttpServer())
      .post(init)
      .send({ ...metadata, description: 'x'.repeat(110 * 1024) })
      .expect(413);
    expect(initVideo).not.toHaveBeenCalled();
    expect(completeVideo).not.toHaveBeenCalled();
  });

  it('keeps malformed init payload fragments out of errors and logs', async () => {
    const response = await request(app.getHttpServer())
      .post(init)
      .type('json')
      .send('{"title":private-fragment}')
      .expect(400);
    expect(response.body.message).toBe('Invalid upload initialization JSON');
    expect(
      JSON.stringify([
        response.body,
        jest.mocked(Logger.prototype.error).mock.calls,
      ]),
    ).not.toContain('private-fragment');
    expect(initVideo).not.toHaveBeenCalled();
  });

  it('forwards one optional init key and rejects duplicate headers', async () => {
    const post = () => request(app.getHttpServer()).post(init);
    await post().send(metadata).expect(201);
    expect(initVideo).toHaveBeenLastCalledWith(
      'owner',
      expect.objectContaining(metadata),
      undefined,
    );
    await post().set('Idempotency-Key', 'retry').send(metadata).expect(201);
    expect(initVideo).toHaveBeenLastCalledWith(
      'owner',
      expect.objectContaining(metadata),
      'retry',
    );
    await post()
      .set({ 'Idempotency-Key': ['one', 'two'] })
      .send(metadata)
      .expect(400);
    expect(initVideo).toHaveBeenCalledTimes(2);
  });
  it('describes the retry header exactly once as optional', () => {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    const params = doc.paths[init].post?.parameters?.filter(
      (p) => 'name' in p && p.name.toLowerCase() === 'idempotency-key',
    );
    expect(params).toEqual([
      expect.objectContaining({ in: 'header', required: false }),
    ]);
  });
});
