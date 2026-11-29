import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { createServer, request as requestHttp } from 'node:http';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import request from 'supertest';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { attachmentBytes, attachmentRequestBytes } from '@colearnia/contracts';
import { createApp } from '../src/app.js';
import { createHttpAuth } from '../src/auth/http-auth.js';
import { createSessionReader } from '../src/auth/read-session.js';
import { attachmentUploadIndexes, attachmentUploadValidator } from '../src/files/upload-model.js';
import type { AttachmentUploadDocument } from '../src/files/upload-model.js';
import { createUploadRouter } from '../src/files/upload-router.js';
import { createUploadService } from '../src/files/upload-service.js';
import { preflightIndexes } from '../src/lib/database-preflight.js';
import { loadR2Config } from '../src/object-storage/r2-config.js';
import { createR2Storage } from '../src/object-storage/r2-storage.js';
import { verifyPrivateUploadBucket } from '../src/files/upload-privacy.js';
import { createWorkspaceAccessService } from '../src/workspaces/access-service.js';
import { channelModels } from '../src/workspaces/channel-models.js';
import {
  closeDatabase,
  config,
  database,
  disposeFixtures,
  initializeDatabase,
  origin,
  registerDisposer,
  setup,
} from './main-auth-media-harness.js';

function uploadId() {
  const timestamp = Date.now().toString(16).padStart(12, '0');
  return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${randomUUID().slice(15)}`;
}

beforeAll(async () => {
  await initializeDatabase();
  const db = database.connection.db!;
  expect((await preflightIndexes(database.connection, attachmentUploadIndexes)).ready).toBe(false);
  await db.createCollection('files', { validator: attachmentUploadValidator });
  for (const index of attachmentUploadIndexes) {
    const { collection, key, ...options } = index;
    await db.collection(collection).createIndex(key, options);
  }
  expect((await preflightIndexes(database.connection, attachmentUploadIndexes)).ready).toBe(true);
});
afterEach(disposeFixtures);
afterAll(closeDatabase);

async function fixture(
  store?: Parameters<typeof createUploadService>[0]['storage'],
  bucket = 'fixture-private-bucket',
) {
  const f = await setup({ text: true });
  const scratchRoot = await mkdtemp(join(tmpdir(), 'colearnia-upload-test-'));
  const readSession = createSessionReader(database, () => true);
  const httpAuth = createHttpAuth(origin, config.SESSION_SECRET!, readSession);
  const put = vi.fn<Parameters<typeof createUploadService>[0]['storage']['put']>(
    async (_key, stream, size, signal) => {
      let consumed = 0;
      for await (const chunk of stream) {
        signal?.throwIfAborted();
        consumed += (chunk as Buffer).length;
      }
      expect(consumed).toBe(size);
    },
  );
  const remove = vi.fn(async () => {});
  const ready = vi.fn(() => true);
  const service = createUploadService({
    coordinator: f.coordinator,
    access: createWorkspaceAccessService(
      database,
      f.coordinator,
      () => true,
      f.revocations.barrier,
      config.SESSION_SECRET,
    ),
    database,
    storage: store ?? { put, delete: remove },
    bucket,
    budget: {
      scratchRoot,
      imagePixels: 32_000,
      executionMs: 10_000,
      queryMs: 2500,
      processInFlight: 1,
      perWorkspaceInFlight: 1,
      processBytes: attachmentRequestBytes,
    },
    ready,
    reportCleanupFailure: vi.fn(),
    reportScratchFailure: vi.fn(),
  });
  f.revocations.bindUploadFence(service.fence);
  registerDisposer(async () => {
    await service.stop();
    await rm(scratchRoot, { recursive: true, force: true });
  });
  const app = createApp(
    config,
    () => ({
      name: 'CoLearnia',
      database: 'connected',
      media: 'disabled',
      ready: true,
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      router: createUploadRouter(httpAuth, () => service),
      ready,
    },
  );
  const api = request(app);
  const workspace = await f.http
    .post('/api/v1/workspaces')
    .set('Origin', origin)
    .set('Cookie', f.host.cookie)
    .set('X-CSRF-Token', f.host.data.csrfToken)
    .send({ requestId: randomUUID(), name: 'Upload fixture' })
    .expect(201);
  const workspaceId: string = workspace.body.data.id;
  const { Channel } = channelModels(database.connection);
  const general = await Channel.findOne({ workspaceId, name: 'general', type: 'TEXT' }).orFail();
  const files = database.connection.db!.collection<AttachmentUploadDocument>('files');
  const path = (id: string) => `/api/v1/channels/${general.id}/uploads/${id}`;
  function upload(id: string, body: Buffer, filename: string, contentType: string) {
    return api
      .put(path(id))
      .set('Origin', origin)
      .set('Cookie', f.host.cookie)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .set('X-Upload-Bytes', String(body.length))
      .set('X-Upload-Sha256', createHash('sha256').update(body).digest('hex'))
      .attach('file', body, { filename, contentType });
  }
  return {
    ...f,
    app,
    api,
    path,
    upload,
    put,
    remove,
    ready,
    workspaceId,
    general,
    files,
    scratchRoot,
    service,
  };
}

it('reserves and verifies an image, reconciles replay and denies a user outside the Workspace', async () => {
  const f = await fixture();
  const id = uploadId();
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#448866' } })
    .png()
    .toBuffer();
  await f.api.get('/health/uploads').expect(200);
  const result = await f.upload(id, png, 'hello.png', 'image/png').expect(200);
  expect(result.body.data).toMatchObject({
    uploadId: id,
    state: 'STAGED',
    mimeType: 'image/png',
    byteSize: png.length,
    dimensions: { width: 8, height: 8 },
  });
  expect(result.body.data).not.toHaveProperty('storageKey');
  const row = await f.files.findOne({ uploadId: id });
  expect(row).toMatchObject({
    state: 'STAGED',
    objectState: 'STORED',
    binding: null,
    reservedBytes: 0,
  });
  expect(await readdir(f.scratchRoot)).toEqual([]);
  expect((await f.api.get(f.path(id)).set('Cookie', f.host.cookie).expect(200)).body.data).toEqual(
    result.body.data,
  );
  expect((await f.upload(id, png, 'hello.png', 'image/png').expect(200)).body.data).toEqual(
    result.body.data,
  );
  await f.upload(id, Buffer.from('Changed bytes'), 'x.txt', 'text/plain').expect(409);
  expect(f.put).toHaveBeenCalledTimes(1);
  const consumer = {
    workspaceId: f.workspaceId,
    channelId: f.general.id,
    conversationId: row!.scope.conversationId.toHexString(),
    actor: f.host.auth,
    fileId: result.body.data.fileId as string,
  };
  await expect(
    f.coordinator.run({ userId: f.host.auth.userId, workspaceId: f.workspaceId }, (held) =>
      f.service.findStagedAttachmentHeld(consumer, held),
    ),
  ).resolves.toEqual(result.body.data);
  const outsider = await f.signUp();
  await f.api.get(f.path(id)).set('Cookie', outsider.cookie).expect(404);
  await f.api
    .get(`/api/v1/files/${result.body.data.fileId}/content`)
    .set('Cookie', f.host.cookie)
    .expect(404);
});

it('rejects spoofed and damaged images, pixels over budget, and unconfigured admission', async () => {
  const f = await fixture();
  const fake = uploadId();
  await f.upload(fake, Buffer.from('not an image'), 'fake.png', 'image/png').expect(415);
  expect(
    (await f.api.get(f.path(fake)).set('Cookie', f.host.cookie).expect(200)).body.data.state,
  ).toBe('CLEANUP_PENDING');
  const large = await sharp({
    create: { width: 200, height: 200, channels: 3, background: '#118844' },
  })
    .png()
    .toBuffer();
  await f.upload(uploadId(), large, 'too-many-pixels.png', 'image/png').expect(415);
  await f.upload(uploadId(), large.subarray(0, 40), 'corrupt.png', 'image/png').expect(415);
  expect(f.put).not.toHaveBeenCalled();
  expect(await readdir(f.scratchRoot)).toEqual([]);
  f.ready.mockReturnValue(false);
  await f.api.get('/health/uploads').expect(503);
  await f.upload(uploadId(), Buffer.from('text'), 'doc.txt', 'text/plain').expect(503);
});

it('rejects overload, aborts a writer on revoke and retains uncertain R2 bytes in quota', async () => {
  let reached!: () => void;
  const started = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const put = vi.fn<Parameters<typeof createUploadService>[0]['storage']['put']>(
    async (_key, stream, _size, signal) => {
      for await (const chunk of stream) {
        if (!Buffer.isBuffer(chunk) || !chunk.length) continue;
        reached();
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason);
          else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
    },
  );
  const f = await fixture({ put, delete: async () => {} });
  const id = uploadId();
  const data = Buffer.from('quota retained after a possibly committed put');
  const pending = f.upload(id, data, 'doc.txt', 'text/plain').then((response) => response);
  await started;
  await f.upload(uploadId(), data, 'second.txt', 'text/plain').expect(503);
  await f.revocations.revoke({
    event: {
      kind: 'CHANNEL_DELETED',
      operationId: randomUUID(),
      revision: 1,
      workspaceId: f.workspaceId,
      channelId: f.general.id,
    },
    userId: f.host.auth.userId,
    persistence: {
      prepareHeld: async () => ({ authSessionIds: [] }),
      commitHeld: async () => 'committed',
      reconcileHeld: async () => 'not_committed',
    },
  });
  expect((await pending).status).toBe(403);
  expect(await f.files.findOne({ uploadId: id })).toMatchObject({
    state: 'DELETE_PENDING',
    objectState: 'WRITING',
    reservedBytes: data.length,
  });
  expect(await readdir(f.scratchRoot)).toEqual([]);
});

it('refuses reserve when earlier stored or pending bytes fill Workspace quota', async () => {
  const f = await fixture();
  await database.connection.db!.collection('files').insertOne({
    workspaceId: new Types.ObjectId(f.workspaceId),
    state: 'DELETE_PENDING',
    reservedBytes: 500 * 1024 * 1024,
  });
  await f.upload(uploadId(), Buffer.from('text'), 'doc.txt', 'text/plain').expect(409);
  expect(f.put).not.toHaveBeenCalled();
});

it('releases quota only after confirmed R2 deletion and retains retryable cleanup after storage faults', async () => {
  const f = await fixture();
  const id = uploadId();
  const body = Buffer.from('short valid text');
  await f.upload(id, body, 'doc.txt', 'text/plain').expect(200);
  await f.files.updateOne(
    { uploadId: id },
    { $set: { expiresAt: new Date(0), cleanupAfter: new Date(0) } },
  );
  f.remove.mockRejectedValueOnce(new Error('synthetic storage outage'));
  await f.service.sweep();
  expect(await f.files.findOne({ uploadId: id })).toMatchObject({
    state: 'DELETE_PENDING',
    objectState: 'STORED',
    byteSize: body.length,
  });
  await f.service.sweep();
  expect(await f.files.findOne({ uploadId: id })).toBeNull();
});

it('checks exact size, authentication, CSRF and PRIVATE grant before the writer', async () => {
  const f = await fixture();
  const body = Buffer.alloc(attachmentBytes, 'a');
  await f.api.put(f.path(uploadId())).expect(401);
  await f.api.put(f.path(uploadId())).set('Cookie', f.host.cookie).expect(403);
  await f.upload(uploadId(), body, 'max.txt', 'text/plain').expect(200);
  await f
    .upload(uploadId(), Buffer.from('declared over limit'), 'too-big.txt', 'text/plain')
    .set('X-Upload-Bytes', String(attachmentBytes + 1))
    .expect(413);
  await f
    .upload(uploadId(), Buffer.from('body exceeds declaration'), 'larger.txt', 'text/plain')
    .set('X-Upload-Bytes', '4')
    .expect(413);

  const { Channel } = channelModels(database.connection);
  const privateWithoutGrant = await Channel.create({
    workspaceId: f.workspaceId,
    name: 'Restricted fixture',
    type: 'TEXT',
    accessMode: 'PRIVATE',
  });
  await f.api
    .get(`/api/v1/channels/${privateWithoutGrant.id}/uploads/${uploadId()}`)
    .set('Cookie', f.host.cookie)
    .expect(403);
  expect(f.put).toHaveBeenCalledTimes(1);
});

it('stops the multipart writer and cleans scratch when the HTTP client disconnects mid-body', async () => {
  const f = await fixture();
  const server = createServer(f.app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  const id = uploadId();
  const body = Buffer.from(
    '--cut-fixture\r\nContent-Disposition: form-data; name="file"; filename="doc.txt"\r\n' +
      'Content-Type: text/plain\r\n\r\npartial file contents',
  );
  const client = requestHttp({
    hostname: '127.0.0.1',
    port: address.port,
    path: f.path(id),
    method: 'PUT',
    headers: {
      Origin: origin,
      Cookie: f.host.cookie,
      'X-CSRF-Token': f.host.data.csrfToken,
      'Content-Type': 'multipart/form-data; boundary=cut-fixture',
      'Content-Length': 10_000,
      'X-Upload-Bytes': '5000',
      'X-Upload-Sha256': 'a'.repeat(64),
    },
  });
  client.on('error', () => {});
  client.write(body);
  try {
    await vi.waitFor(async () => {
      expect(await f.files.findOne({ uploadId: id })).toMatchObject({
        state: 'STAGED',
        objectState: 'NONE',
        reservedBytes: 5000,
      });
      expect(await readdir(f.scratchRoot)).toHaveLength(1);
    });
    client.destroy();
    await vi.waitFor(async () => {
      expect(await f.files.findOne({ uploadId: id })).toMatchObject({
        state: 'DELETE_PENDING',
        objectState: 'NONE',
      });
      expect(await readdir(f.scratchRoot)).toEqual([]);
    });
    expect(f.put).not.toHaveBeenCalled();
  } finally {
    client.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.runIf(process.env.COLEARNIA_UPLOAD_TEST_BUCKET !== undefined)(
  'stores and removes a synthetic product upload in an explicitly designated private R2 test bucket',
  async () => {
    const r2 = loadR2Config();
    expect(r2.bucket).toBe(process.env.COLEARNIA_UPLOAD_TEST_BUCKET);
    const account = process.env.R2_ACCOUNT_ID;
    const token = process.env.R2_PRIVACY_API_TOKEN;
    if (!account || !token) throw new Error('The private R2 test needs its privacy token');
    await verifyPrivateUploadBucket(account, r2.bucket, token, AbortSignal.timeout(5000));
    const storage = createR2Storage(r2);
    const f = await fixture(storage, r2.bucket);
    const id = uploadId();
    const body = Buffer.from('Synthetic upload through the authenticated product route.');
    try {
      await f.upload(id, body, 'test.txt', 'text/plain').expect(200);
      const row = await f.files.findOne({ uploadId: id });
      expect(row?.byteSize).toBe(body.length);
      const read: Buffer[] = [];
      await storage.readTo(
        row!.storageKey,
        new Writable({
          write(chunk: Buffer, _encoding, callback) {
            read.push(chunk);
            callback();
          },
        }),
      );
      expect(Buffer.concat(read)).toEqual(body);
    } finally {
      try {
        await f.files.updateOne(
          { uploadId: id },
          { $set: { expiresAt: new Date(0), cleanupAfter: new Date(0) } },
        );
        await f.service.sweep();
        expect(await f.files.findOne({ uploadId: id })).toBeNull();
      } finally {
        storage.close();
      }
    }
  },
);
