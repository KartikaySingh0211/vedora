import { writeFileSync } from 'fs';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFile } from 'child_process';
import {
  StorageService,
  StorageTransferError,
} from '../../infra/storage/storage.service';
import { FfmpegService } from './ffmpeg.service';
import { MAX_ATTEMPT } from './job-lifecycle';
import {
  classifyFailure,
  decideRetry,
  failureSummary,
  TranscodeFailure,
} from './retry-policy';

jest.mock('fs', () => ({
  ...jest.requireActual('fs'),
  writeFileSync: jest.fn(),
}));
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn(),
}));

describe('Transcode policy preview', () => {
  it.each([
    'timeout',
    'reset',
    'throttled',
    'provider_unavailable',
    'lease_expired',
  ] as const)(
    'previews a replacement for %s without changing its input',
    (reason) => {
      const position = Object.freeze({ attempt: 4, cycle_attempt: 1 });
      const sample = jest.fn(() => 0.5);
      expect(decideRetry(reason, position, sample)).toEqual({
        action: 'retry',
        reason,
        attempt: 5,
        cycle_attempt: 2,
        delayMs: 22500,
      });
      expect(sample).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [1, 0, 15000],
    [1, 1, 30000],
    [2, 0, 30000],
    [2, 0.5, 45000],
    [2, 1, 60000],
  ])('cycle %i sample %f yields %i ms', (cycle_attempt, value, delayMs) => {
    expect(
      decideRetry(
        'timeout',
        { attempt: MAX_ATTEMPT - 1, cycle_attempt },
        () => value,
      ),
    ).toMatchObject({
      action: 'retry',
      attempt: MAX_ATTEMPT,
      cycle_attempt: cycle_attempt + 1,
      delayMs,
    });
  });

  it.each([-1, 1.01, NaN, Infinity])('rejects invalid jitter %f', (value) => {
    expect(() =>
      decideRetry('reset', { attempt: 1, cycle_attempt: 1 }, () => value),
    ).toThrow(RangeError);
  });

  it.each([
    [6, 3],
    [MAX_ATTEMPT, 1],
    [1, 2],
    [0, 0],
    [1.5, 1],
    [1, NaN],
  ])(
    'does not advance an exhausted or invalid position %f/%f',
    (attempt, cycle_attempt) => {
      const sample = jest.fn();
      expect(decideRetry('reset', { attempt, cycle_attempt }, sample)).toEqual({
        action: 'terminal',
        reason: 'reset',
      });
      expect(sample).not.toHaveBeenCalled();
    },
  );

  it.each([
    'source_missing',
    'invalid_media',
    'unsupported',
    'configuration',
    'callback',
    'unknown',
  ] as const)('does not retry %s', (reason) => {
    const sample = jest.fn();
    expect(
      decideRetry(reason, { attempt: 1, cycle_attempt: 1 }, sample),
    ).toEqual({ action: 'terminal', reason });
    expect(sample).not.toHaveBeenCalled();
  });

  it.each(['publication', 'database', 'ownership_lost'] as const)(
    'preserves recoverable intent for %s even at the last cycle position',
    (reason) => {
      const sample = jest.fn();
      expect(
        decideRetry(reason, { attempt: 6, cycle_attempt: 3 }, sample),
      ).toEqual({ action: 'preserve', reason });
      expect(sample).not.toHaveBeenCalled();
    },
  );

  it('rejects provider-looking text and untrusted reason objects', () => {
    for (const error of [
      new Error('ETIMEDOUT'),
      'SlowDown',
      { reason: 'timeout' },
      { code: 'ECONNRESET' },
      null,
    ]) {
      expect(classifyFailure(error)).toBe('unknown');
      expect(failureSummary(error)).toBe(
        'Unknown execution failure [redacted]',
      );
    }
    expect(
      failureSummary(new TranscodeFailure('unsupported', 'private diagnostic')),
    ).toBe('Unsupported media');
  });
});

describe('Structured adapter evidence', () => {
  afterEach(() => jest.restoreAllMocks());
  it.each([
    [{ code: 'ETIMEDOUT' }, 'timeout'],
    [{ code: 'ECONNRESET' }, 'reset'],
    [{ name: 'SlowDown' }, 'throttled'],
    [{ $metadata: { httpStatusCode: 429 } }, 'throttled'],
    [{ $metadata: { httpStatusCode: 503 } }, 'provider_unavailable'],
    [{ $metadata: { httpStatusCode: 403 } }, 'configuration'],
    [{ name: 'NoSuchKey' }, 'source_missing'],
    [{ message: 'ETIMEDOUT' }, 'unknown'],
    [{ code: 'unexpected' }, 'unknown'],
  ] as const)('normalizes %p as %s', (evidence, reason) => {
    const error = StorageTransferError.fromProvider(evidence, 'download');
    expect(classifyFailure(error)).toBe(reason);
  });

  it('preserves the boolean download interface and exposes typed, safe opt-in errors', async () => {
    const config = new ConfigService();
    jest.spyOn(config, 'get').mockReturnValue(undefined);
    const service = new StorageService(config);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const send = jest
      .fn()
      .mockRejectedValue({ code: 'ECONNRESET', message: 'private-marker' });
    Object.assign(service, { s3Client: { send }, r2BucketName: 'fixture' });
    await expect(
      service.downloadObjectToFile('private-marker-12a', 'unused'),
    ).resolves.toBe(false);
    await expect(
      service.downloadObjectToFile('private-marker-12a', 'unused', true),
    ).rejects.toMatchObject({
      reason: 'reset',
      message: 'Storage transfer failed',
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-marker');
  });

  it('rejects a failed sole write but accepts a successful R2 fallback without leaking paths', async () => {
    const config = new ConfigService();
    jest.spyOn(config, 'get').mockReturnValue(undefined);
    const service = new StorageService(config);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const write = writeFileSync as jest.Mock;
    write.mockImplementation(() => {
      throw new Error('private-marker');
    });
    await expect(
      service.uploadDirectBuffer('asset', Buffer.from('x')),
    ).rejects.toMatchObject({ reason: 'unknown' });
    const send = jest.fn().mockResolvedValue({});
    Object.assign(service, { s3Client: { send }, r2BucketName: 'fixture' });
    await expect(
      service.uploadDirectBuffer('asset', Buffer.from('x')),
    ).resolves.toEqual({ key: 'asset', success: true });
    expect(write).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-marker');
  });

  it.each([
    [null, { streams: [] }, 'unsupported'],
    [
      null,
      { streams: [{ codec_type: 'video', width: 0, height: 480 }] },
      'invalid_media',
    ],
    [{ code: 'ENOENT' }, {}, 'configuration'],
    [{ code: 1, message: 'ETIMEDOUT' }, {}, 'unknown'],
  ] as const)(
    'maps probe failure %p and metadata %p to %s',
    async (error, data, reason) => {
      (execFile as unknown as jest.Mock).mockImplementationOnce(
        (_bin, _args, _opts, callback) =>
          callback(error, JSON.stringify(data), 'private-marker'),
      );
      const log = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const ffmpeg = new FfmpegService(new ConfigService());
      await expect(ffmpeg.probeMedia(__filename)).rejects.toMatchObject({
        reason,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-marker');
    },
  );
});
