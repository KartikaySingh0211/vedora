import { test, describe, it } from 'node:test';
import assert from 'node:assert';
import { VedoraClient, VedoraError } from '../dist/index.js';

describe('Vedora SDK', () => {
  it('should initialize VedoraClient with default config', () => {
    const client = new VedoraClient();
    assert.ok(client.videos);
    assert.strictEqual(typeof client.videos.init, 'function');
    assert.strictEqual(typeof client.videos.upload, 'function');
    assert.strictEqual(typeof client.videos.complete, 'function');
    assert.strictEqual(typeof client.videos.list, 'function');
    assert.strictEqual(typeof client.videos.get, 'function');
    assert.strictEqual(typeof client.videos.delete, 'function');
  });

  it('should accept custom baseUrl and apiKey', () => {
    const client = new VedoraClient({
      baseUrl: 'https://api.vedora.com/api/v1',
      apiKey: 'VDR_test_key_123',
    });
    assert.ok(client);
  });

  it('should reject empty or zero-byte file in client.videos.upload', async () => {
    const client = new VedoraClient();
    const emptyFile = new Blob([], { type: 'video/mp4' });

    await assert.rejects(
      async () => {
        await client.videos.upload(emptyFile, {
          title: 'Empty',
          slug: 'empty',
        });
      },
      (err: unknown) => {
        assert.ok(err instanceof VedoraError);
        assert.strictEqual(err.phase, 'init');
        return true;
      },
    );
  });
});

describe('Upload recovery', () => {
  const client = new VedoraClient({ baseUrl: 'https://api.example.test' });
  const metadata = { title: 'Video', slug: 'video', size: 3 };
  const file = new Blob(['abc']);
  const init = {
    video: { id: 'video' },
    uploadData: {
      key: 'raw/local/video.mp4',
      uploadId: 'provider-id',
      partSize: 5242880,
      parts: [{ partNumber: 1, url: 'https://storage.example.test/put' }],
    },
  };

  it('keeps the opt-in key on init only, including high-level uploads and direct completion defaults', async (t) => {
    const calls: RequestInit[] = [];
    t.mock.method(
      globalThis,
      'fetch',
      async (url: string, options: RequestInit) => {
        calls.push(options);
        if (url.endsWith('/init')) return Response.json(init);
        if (url.endsWith('/put'))
          return new Response('', { headers: { etag: '"proof"' } });
        return Response.json({ id: 'video' });
      },
    );
    await client.videos.init(metadata);
    await client.videos.init(metadata, { idempotencyKey: 'retry' });
    await client.videos.upload(file, metadata, { idempotencyKey: 'retry' });
    const receipt = {
      videoId: 'video',
      storageKey: init.uploadData.key,
      uploadId: 'provider-id',
      parts: [{ PartNumber: 1, ETag: 'proof' }],
    };
    await client.videos.complete(receipt);
    assert.deepStrictEqual(
      calls.map((c) => new Headers(c.headers).get('Idempotency-Key')),
      [null, 'retry', 'retry', null, null, null],
    );
    for (const i of [0, 1, 2])
      assert.deepStrictEqual(JSON.parse(String(calls[i].body)), metadata);
    for (const i of [4, 5])
      assert.deepStrictEqual(JSON.parse(String(calls[i].body)), {
        ...receipt,
        duration: 0,
      });
  });

  it('rejects malformed keys before network calls and missing ETags before completion', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async (url: string) =>
      url.endsWith('/init') ? Response.json(init) : new Response(''),
    );
    for (const idempotencyKey of ['', 'two words', 'a,b', 'x'.repeat(256)]) {
      await assert.rejects(client.videos.init(metadata, { idempotencyKey }), {
        phase: 'init',
      });
    }
    assert.strictEqual(fetch.mock.callCount(), 0);
    await assert.rejects(client.videos.upload(file, metadata), {
      phase: 'upload',
      message: /ETag/,
    });
    assert.strictEqual(fetch.mock.callCount(), 2);
  });
});
