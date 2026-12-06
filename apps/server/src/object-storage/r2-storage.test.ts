import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { loadR2Config } from './r2-config.js';
import { createR2Storage } from './r2-storage.js';

let endpoint: string;
let stored: Buffer | undefined;
let storedAttachmentId: string | undefined;
const uploads = new EventEmitter();
const server = createServer(async (request, response) => {
  const path = request.url?.split('?')[0];
  if (path === '/test-bucket/slow-upload' || path === '/test-bucket/source-error') {
    let bytes = 0;
    request.on('data', (chunk: Buffer) => {
      bytes += chunk.byteLength;
      uploads.emit('data:' + path);
    });
    request.on('close', () =>
      uploads.emit('closed:' + path, {
        bytes,
        complete: request.complete,
        socketDestroyed: request.socket.destroyed,
      }),
    );
    request.on('error', () => undefined);
    request.resume();
    return;
  }
  if (path === '/test-bucket/slow') {
    response.writeHead(200);
    response.write('first chunk');
    return;
  }
  if (path !== '/test-bucket/probe' || !request.headers.authorization) {
    response.writeHead(403).end();
    return;
  }
  if (request.method === 'PUT') {
    stored = await buffer(request);
    const attachmentId = request.headers['x-amz-meta-colearnia-file-id'];
    storedAttachmentId = typeof attachmentId === 'string' ? attachmentId : undefined;
    response.writeHead(200).end();
  } else if (request.method === 'DELETE') {
    stored = undefined;
    response.writeHead(204).end();
  } else if (stored) {
    if (request.method === 'HEAD') {
      response
        .writeHead(200, {
          'Content-Length': stored.length,
          ...(storedAttachmentId && { 'x-amz-meta-colearnia-file-id': storedAttachmentId }),
        })
        .end();
      return;
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      const part = stored.subarray(start, end + 1);
      response
        .writeHead(206, {
          'Content-Range': 'bytes ' + start + '-' + end + '/' + stored.length,
          'Content-Length': part.length,
        })
        .end(part);
    } else response.writeHead(200).end(stored);
  } else {
    response
      .writeHead(404, { 'Content-Type': 'application/xml' })
      .end('<Error><Code>NoSuchKey</Code></Error>');
  }
});

beforeAll(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No fixture address');
  endpoint = 'http://127.0.0.1:' + address.port;
});

afterAll(async () => {
  const stopped = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await stopped;
});

function fixture(timeoutMs = 1000) {
  return createR2Storage({
    endpoint,
    bucket: 'test-bucket',
    credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
    timeoutMs,
  });
}

it('uses a private R2 endpoint and reports invalid settings without credential values', () => {
  const account = 'a'.repeat(32);
  const input = {
    R2_ACCOUNT_ID: account,
    R2_BUCKET: 'test-bucket',
    R2_ACCESS_KEY_ID: 'fixture',
    R2_SECRET_ACCESS_KEY: 'fixture-secret',
  };
  expect(loadR2Config(input)).toMatchObject({
    endpoint: 'https://' + account + '.r2.cloudflarestorage.com',
    timeoutMs: 15_000,
  });
  expect(() => loadR2Config({ ...input, R2_BUCKET: 'https://example.com' })).toThrow(
    /^Missing or invalid R2 configuration: R2_BUCKET$/,
  );
});

it('uploads a stream, reads the same bytes, and deletes the object using signed requests', async () => {
  const storage = fixture();
  const contents = Buffer.from('fixture object');
  const chunks: Buffer[] = [];
  try {
    await storage.put('probe', Readable.from([contents]), contents.byteLength);
    expect((await fetch(endpoint + '/test-bucket/probe')).status).toBe(403);
    const destination = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    });
    await storage.readTo('probe', destination);
    expect(Buffer.concat(chunks)).toEqual(contents);
    await storage.delete('probe');
    await expect(storage.readTo('probe', new Writable())).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  } finally {
    storage.close();
  }
});

it('checks attachment identity and byte length using a signed HEAD request', async () => {
  const storage = fixture();
  const contents = Buffer.from('fixture object');
  try {
    await storage.put('probe', contents, contents.length, undefined, 'fixture-file');
    await expect(storage.matchesAttachment('probe', 'fixture-file', contents.length)).resolves.toBe(
      true,
    );
    await expect(storage.matchesAttachment('probe', 'different', contents.length)).resolves.toBe(
      false,
    );
    await expect(
      storage.matchesAttachment('probe', 'fixture-file', contents.length + 1),
    ).resolves.toBe(false);
  } finally {
    await storage.delete('probe');
    storage.close();
  }
});

it('times out a stalled response body and tears down the destination', async () => {
  const storage = fixture(250);
  let received = false;
  const destination = new Writable({
    write(_chunk, _encoding, done) {
      received = true;
      done();
    },
  });
  try {
    await expect(storage.readTo('slow', destination)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(received).toBe(true);
    expect(destination.destroyed).toBe(true);
  } finally {
    storage.close();
  }
});

it('cancels an active download without waiting for the timeout', async () => {
  const storage = fixture();
  const controller = new AbortController();
  const destination = new Writable({
    write(_chunk, _encoding, done) {
      controller.abort();
      done();
    },
  });
  try {
    await expect(storage.readTo('slow', destination, controller.signal)).rejects.toMatchObject({
      code: 'ABORTED',
    });
    expect(destination.destroyed).toBe(true);
  } finally {
    storage.close();
  }
});

it('times out a stalled upload and destroys its source', async () => {
  const storage = fixture(250);
  const source = new PassThrough();
  source.write('first chunk');
  try {
    await expect(storage.put('slow-upload', source, 1024)).rejects.toMatchObject({
      code: 'TIMEOUT',
    });
    expect(source.destroyed).toBe(true);
  } finally {
    storage.close();
  }
});

it('rejects and closes a partial HTTP upload when its encoder source emits an error', async () => {
  const storage = fixture(2000);
  const source = new PassThrough();
  const dataReceived = once(uploads, 'data:/test-bucket/source-error');
  const requestClosed = once(uploads, 'closed:/test-bucket/source-error');
  source.write('partial encoder output');
  const rejected = expect(storage.put('source-error', source, 1024)).rejects.toMatchObject({
    code: 'UNAVAILABLE',
  });
  try {
    await dataReceived;
    source.destroy(new Error('fixture encoder failed'));
    await rejected;
    const [closed] = await requestClosed;
    expect(closed).toMatchObject({ complete: false, socketDestroyed: true });
    expect(closed.bytes).toBeGreaterThan(0);
    expect(source.destroyed).toBe(true);
    // A signed request still works after the source error in this process.
    await storage.put('probe', Buffer.from('still alive'), 11);
    await storage.delete('probe');
  } finally {
    source.destroy();
    storage.close();
  }
});

it('preserves ABORTED when a caller cancels a partial upload', async () => {
  const storage = fixture(2000);
  const source = new PassThrough();
  const caller = new AbortController();
  const dataReceived = once(uploads, 'data:/test-bucket/source-error');
  const requestClosed = once(uploads, 'closed:/test-bucket/source-error');
  source.write('partial cancelled output');
  const rejected = expect(
    storage.put('source-error', source, 1024, caller.signal),
  ).rejects.toMatchObject({ code: 'ABORTED' });
  try {
    await dataReceived;
    caller.abort();
    await rejected;
    const [closed] = await requestClosed;
    expect(closed.complete).toBe(false);
    expect(closed.bytes).toBeGreaterThan(0);
    expect(source.destroyed).toBe(true);
  } finally {
    source.destroy();
    storage.close();
  }
});

it('sends a single Range and validates the private storage response before copying bytes', async () => {
  const storage = fixture();
  try {
    await storage.put('probe', Buffer.from('0123456789'), 10);
    const destination = new PassThrough();
    const bytes = buffer(destination);
    await storage.readTo('probe', destination, undefined, {
      start: 2,
      end: 5,
      size: 10,
      partial: true,
    });
    expect((await bytes).toString()).toBe('2345');

    await expect(
      storage.readTo('probe', new PassThrough(), undefined, {
        start: 2,
        end: 5,
        size: 11,
        partial: true,
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  } finally {
    await storage.delete('probe');
    storage.close();
  }
});
