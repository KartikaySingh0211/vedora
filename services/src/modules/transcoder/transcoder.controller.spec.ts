import {
  ConflictException,
  INestApplication,
  NotFoundException,
  ServiceUnavailableException,
  type ExecutionContext,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DualAuthGuard } from '../../guards/dual-auth.guard';
import { TranscoderController } from './transcoder.controller';
import { TranscoderService } from './transcoder.service';

describe('POST /transcoder/process/:videoId', () => {
  let app: INestApplication;
  const videoId = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
  const enqueueManualTranscode = jest.fn();
  const trigger = () =>
    request(app.getHttpServer())
      .post(`/transcoder/process/${videoId}`)
      .send({ userId: 'spoofed', storageKey: 'untrusted.mp4' });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TranscoderController],
      providers: [
        { provide: TranscoderService, useValue: { enqueueManualTranscode } },
      ],
    })
      .overrideGuard(DualAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          ctx.switchToHttp().getRequest().user = { id: 'owner' };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('uses only the authenticated owner and route ID and preserves the accepted response', async () => {
    enqueueManualTranscode.mockResolvedValueOnce(undefined);
    await trigger().expect(202, { status: 'enqueued', videoId });
    expect(enqueueManualTranscode).toHaveBeenCalledWith(videoId, 'owner');
  });

  it.each([
    [404, new NotFoundException()],
    [409, new ConflictException()],
    [503, new ServiceUnavailableException()],
  ] as const)(
    'propagates a %i dispatch error instead of acknowledging',
    async (status, error) => {
      enqueueManualTranscode.mockRejectedValueOnce(error);
      await trigger().expect(status);
    },
  );
});
