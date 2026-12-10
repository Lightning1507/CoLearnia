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
import { Router } from 'express';
import { io as connectSocket } from 'socket.io-client';
import type { AddressInfo } from 'node:net';
import { createDirectAccess } from '../src/messaging/direct-access.js';
import {
  createDirectChat,
  createDirectChatRouter,
  createDirectSocket,
} from '../src/messaging/direct-chat.js';
import {
  createDirectConversationRouter,
  createDirectConversationService,
} from '../src/messaging/direct-conversation.js';
import { createRealtime } from '../src/realtime/server.js';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  attachmentBytes,
  attachmentRequestBytes,
  textAttachmentsHeader,
  textMessageSendResponseSchema,
  textConversationSubscribeAckSchema,
} from '@colearnia/contracts';
import { createApp } from '../src/app.js';
import { createHttpAuth } from '../src/auth/http-auth.js';
import { createSessionReader } from '../src/auth/read-session.js';
import { attachmentUploadIndexes, attachmentUploadValidator } from '../src/files/upload-model.js';
import type { AttachmentUploadDocument } from '../src/files/upload-model.js';
import { createAttachmentDownload } from '../src/files/download-router.js';
import { createUploadRouter } from '../src/files/upload-router.js';
import { createUploadService } from '../src/files/upload-service.js';
import { preflightIndexes } from '../src/lib/database-preflight.js';
import { loadR2Config } from '../src/object-storage/r2-config.js';
import { createR2Storage, ObjectStorageError } from '../src/object-storage/r2-storage.js';
import { verifyPrivateUploadBucket } from '../src/files/upload-privacy.js';
import { createWorkspaceAccessService } from '../src/workspaces/access-service.js';
import { channelModels } from '../src/workspaces/channel-models.js';
import { createTextSendLedger, textSendLedgerIndex } from '../src/messaging/text-send-ledger.js';
import {
  closeDatabase,
  config,
  database,
  disposeFixtures,
  initializeDatabase,
  origin,
  registerDisposer,
  setup,
  Message,
  Membership,
  Conversation,
} from './main-auth-media-harness.js';

function socketEvent(socket: ReturnType<typeof connectSocket>, event: string) {
  return new Promise<unknown[]>((resolve) =>
    socket.once(event, (...args: unknown[]) => resolve(args)),
  );
}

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
  const { collection, name, key, unique } = textSendLedgerIndex;
  await db.createCollection(collection);
  await db.collection(collection).createIndex(key, { name, unique });
});
afterEach(disposeFixtures);
afterAll(closeDatabase);

async function fixture(
  store?: Parameters<typeof createUploadService>[0]['storage'],
  bucket = 'fixture-private-bucket',
  bind = false,
  {
    downloadStorage,
    privateAccess = false,
    direct = false,
  }: {
    downloadStorage?: Parameters<typeof createAttachmentDownload>[0]['storage'];
    privateAccess?: boolean;
    direct?: boolean;
  } = {},
) {
  const ledger = bind ? createTextSendLedger(database, 2) : undefined;
  if (ledger) await ledger.start(() => 2500);
  const f = await setup({
    text: true,
    members: direct,
    privateAccess,
    ...(ledger && {
      textSendLedger: ledger,
      bindAttachments: (...args) => service.bindStagedAttachmentsHeld(...args),
    }),
  });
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
  const access = createWorkspaceAccessService(
    database,
    f.coordinator,
    () => true,
    f.revocations.barrier,
    config.SESSION_SECRET,
  );
  const directAccess = createDirectAccess(database, access, () => true);
  const serviceOptions: Parameters<typeof createUploadService>[0] = {
    coordinator: f.coordinator,
    access,
    direct: directAccess,
    database,
    storage: store ?? { put, delete: remove, matchesAttachment: async () => false },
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
  };
  const service = createUploadService(serviceOptions);
  const download =
    downloadStorage &&
    createAttachmentDownload({
      ...serviceOptions,
      storage: downloadStorage,
      processLimit: 2,
      workspaceLimit: 1,
      queryMs: 2500,
    });
  const handler = {
    processInFlight: 4,
    processQueued: 4,
    processBytes: 8_000_000,
    perUserInFlight: 2,
    perScopeInFlight: 4,
    payloadBytes: 32768,
    queueWaitMs: 1000,
    executionMs: 5000,
  };
  const dmBudget = {
    process: { inFlight: 8, queued: 8, bytes: 16_000_000 },
    database: { maxPoolSize: 8, waitQueueTimeoutMs: 5000, queryTimeoutMs: 2000 },
    revocation: { reservedInFlight: 1, cleanupBatchSize: 8, executionMs: 1000 },
    handlers: { text: handler, history: handler, subscription: handler },
  };
  const chat =
    direct &&
    createDirectChat({
      database,
      coordinator: f.coordinator,
      resolve: directAccess,
      ready,
      sendReady: ready,
      ledger,
      budget: dmBudget,
      syncLimits: { subscriptions: 16, perUser: 4, leaseMs: 60_000, revocationRecords: 16 },
      bind: service.bindDirectAttachmentsHeld,
    });
  const workspaceRouter = Router();
  if (chat) {
    workspaceRouter.use(
      createDirectConversationRouter(
        httpAuth,
        createDirectConversationService(database, f.coordinator, access, ready, dmBudget),
      ),
    );
    workspaceRouter.use(createDirectChatRouter(httpAuth, chat));
    workspaceRouter.use(createUploadRouter(httpAuth, () => service, ready, undefined, true));
    if (download)
      workspaceRouter.get(
        '/:workspaceId/direct-conversations/:conversationId/files/:fileId/content',
        httpAuth.requireAuth,
        download.handle,
      );
  }
  f.revocations.bindUploadFence(async (target) => {
    if (chat) chat.fence(target);
    await Promise.all([service.fence(target), download?.fence(target)]);
  });
  const router = createUploadRouter(httpAuth, () => service, ready);
  if (download)
    router.get('/:channelId/files/:fileId/content', httpAuth.requireAuth, download.handle);
  registerDisposer(async () => {
    await Promise.all([service.stop(), download?.stop()]);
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
    workspaceRouter,
    undefined,
    undefined,
    undefined,
    {
      router,
      ready,
    },
  );
  const dmServer = chat ? createServer(app) : undefined;
  let dmConnect:
    ((account: typeof f.host) => Promise<ReturnType<typeof connectSocket>>) | undefined;
  if (chat && dmServer) {
    const realtime = createRealtime(
      dmServer,
      config,
      readSession,
      undefined,
      undefined,
      undefined,
      undefined,
      createDirectSocket(chat),
    );
    await new Promise<void>((resolve) => dmServer.listen(0, '127.0.0.1', resolve));
    const { port } = dmServer.address() as AddressInfo;
    dmConnect = async (account) => {
      const socket = connectSocket('http://127.0.0.1:' + port, {
        transports: ['websocket'],
        reconnection: false,
        extraHeaders: { Origin: origin, Cookie: account.cookie },
        auth: { csrfToken: account.data.csrfToken },
      });
      await socketEvent(socket, 'connect');
      return socket;
    };
    registerDisposer(async () => {
      chat.stop();
      await realtime.close();
    });
  }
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
  const path = (id: string, channelId = general.id) =>
    `/api/v1/channels/${channelId}/uploads/${id}`;
  function upload(
    id: string,
    body: Buffer,
    filename: string,
    contentType: string,
    channelId?: string,
  ) {
    return api
      .put(path(id, channelId))
      .set('Origin', origin)
      .set('Cookie', f.host.cookie)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .set('X-Upload-Bytes', String(body.length))
      .set('X-Upload-Sha256', createHash('sha256').update(body).digest('hex'))
      .attach('file', body, { filename, contentType });
  }
  const messagesPath = `/api/v1/channels/${general.id}/messages`;
  function send(
    payload: {
      clientMessageId: string;
      text: string;
      attachmentIds?: string[];
      rootMessageId?: string;
    },
    channelId = general.id,
  ) {
    return f.http
      .post(`/api/v1/channels/${channelId}/messages`)
      .set('Origin', origin)
      .set('Cookie', f.host.cookie)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send(payload);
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
    send,
    messagesPath,
    dmConnect,
    async restartSweeper() {
      await service.stop();
      const restarted = createUploadService(serviceOptions);
      registerDisposer(restarted.stop);
      return restarted;
    },
  };
}

it('sends DIRECT text and files, catches up after reconnect and revokes both sides on removal', async () => {
  const bytes = Buffer.from('DM attachment');
  const readTo = vi
    .fn<Parameters<typeof createAttachmentDownload>[0]['storage']['readTo']>()
    .mockImplementationOnce(async (_key, destination, _signal, range) => {
      destination.end(bytes.subarray(range!.start, range!.end + 1));
    })
    .mockImplementationOnce(async (_key, _destination, signal) => {
      if (!signal) throw new Error('Missing cancellation');
      if (!signal.aborted) await once(signal, 'abort');
      signal.throwIfAborted();
    })
    .mockImplementation(async (_key, destination) => {
      destination.end(bytes);
    });
  const f = await fixture(undefined, 'fixture-direct-file', true, {
    direct: true,
    downloadStorage: { readTo },
  });
  const peer = await f.signUp('Peer');
  const admin = await f.signUp('Unrelated admin');
  const member = (userId: string, role: 'MEMBER' | 'ADMIN') =>
    Membership.create({
      workspaceId: f.workspaceId,
      userId,
      role,
      status: 'ACTIVE',
      incarnation: 1,
      revision: 0,
      joinedAt: new Date(),
      removedAt: null,
    });
  const membership = await member(peer.auth.userId, 'MEMBER');
  await member(admin.auth.userId, 'ADMIN');
  const routes = '/api/v1/workspaces/' + f.workspaceId + '/direct-conversations';
  const write = (url: string, account = f.host) =>
    f.api
      .post(url)
      .set('Origin', origin)
      .set('Cookie', account.cookie)
      .set('X-CSRF-Token', account.data.csrfToken);
  const opened = await write(routes).send({ recipientId: peer.auth.userId }).expect(200);
  const conversationId = opened.body.data.id as string;
  const conversation = routes + '/' + conversationId;
  await f.api.get(conversation + '/uploads').expect(401);
  expect(
    (
      await f.api
        .get(conversation + '/uploads')
        .set('Cookie', f.host.cookie)
        .expect(200)
    ).body.data,
  ).toEqual({ ready: true });
  f.ready.mockReturnValue(false);
  expect(
    (
      await f.api
        .get(conversation + '/uploads')
        .set('Cookie', f.host.cookie)
        .expect(200)
    ).body.data,
  ).toEqual({ ready: false });
  f.ready.mockReturnValue(true);
  const messages = conversation + '/messages';
  const payload = { workspaceId: f.workspaceId, conversationId };
  const b = await f.dmConnect!(peer);
  const c = await f.dmConnect!(admin);
  const command = (socket: typeof b, event: string, body: object = payload) =>
    socket.timeout(5000).emitWithAck(event, { requestId: randomUUID(), payload: body });
  expect(await command(c, 'dm.subscribe')).toMatchObject({ error: { code: 'NOT_FOUND' } });
  const sub = await command(b, 'dm.subscribe');
  expect(sub).toMatchObject({ data: { through: 0 } });
  const unexpected = vi.fn();
  c.on('dm.message.created', unexpected);
  const event = socketEvent(b, 'dm.message.created');
  const body = { clientMessageId: randomUUID(), text: 'Tin riêng' };
  const sent = await write(messages).send(body).expect(201);
  const first = sent.body.data.message;
  expect(await event).toMatchObject([{ subscriptionId: sub.data.subscriptionId, message: first }]);
  expect(unexpected).not.toHaveBeenCalled();
  expect((await write(messages).send(body).expect(200)).body.data.message).toEqual(first);
  await write(messages)
    .send({ ...body, text: 'Khác' })
    .expect(409);
  await write(messages, admin).send(body).expect(404);
  const replyEvent = socketEvent(b, 'dm.message.created');
  expect(
    await command(b, 'dm.send', {
      ...payload,
      clientMessageId: randomUUID(),
      text: 'Trả lời qua socket',
    }),
  ).toMatchObject({ data: { outcome: 'created' } });
  await replyEvent;
  b.disconnect();

  const upload = await f.api
    .put(conversation + '/uploads/' + uploadId())
    .set('Origin', origin)
    .set('Cookie', f.host.cookie)
    .set('X-CSRF-Token', f.host.data.csrfToken)
    .set('X-Upload-Bytes', String(bytes.length))
    .set('X-Upload-Sha256', createHash('sha256').update(bytes).digest('hex'))
    .attach('file', bytes, { filename: 'dm.txt', contentType: 'text/plain' })
    .expect(200);
  const fileId = upload.body.data.fileId as string;
  await f
    .send({ clientMessageId: randomUUID(), text: 'Sai đích', attachmentIds: [fileId] })
    .expect(409);
  await write(messages)
    .send({ clientMessageId: randomUUID(), text: '', attachmentIds: [fileId] })
    .expect(201);

  const read = (account = peer) => f.api.get(messages).set('Cookie', account.cookie);
  const latest = await read().query({ limit: 1 }).expect(200);
  expect(latest.body.data.messages).toMatchObject([{ text: '', attachments: [{ fileId }] }]);
  const older = await read().query({ before: latest.body.data.nextBefore, limit: 2 }).expect(200);
  expect(older.body.data.messages.map((item: { text: string }) => item.text)).toEqual([
    'Trả lời qua socket',
    'Tin riêng',
  ]);
  await read(admin).expect(404);
  const reconnected = await f.dmConnect!(peer);
  const current = await command(reconnected, 'dm.subscribe');
  expect(current).toMatchObject({ data: { through: 3 } });
  const catchUp = await read()
    .query({ mode: 'catch-up', after: 1, through: current.data.through, limit: 1 })
    .expect(200);
  expect(catchUp.body.data).toMatchObject({
    messages: [{ commitSeq: 2 }],
    through: 3,
    nextAfter: 2,
  });
  const rest = await read().query({ mode: 'catch-up', after: 2, through: 3 }).expect(200);
  expect(rest.body.data).toMatchObject({
    messages: [{ commitSeq: 3, attachments: [{ fileId }] }],
    nextAfter: null,
  });

  const content = conversation + '/files/' + fileId + '/content';
  await f.api
    .head(content)
    .set('Cookie', peer.cookie)
    .set('Range', 'bytes=0-1')
    .expect(200)
    .expect('Content-Length', String(bytes.length));
  expect(readTo).not.toHaveBeenCalled();
  await f.api.get(content).set('Cookie', admin.cookie).expect(404);
  await f.api
    .get('/api/v1/channels/' + f.general.id + '/files/' + fileId + '/content')
    .set('Cookie', f.host.cookie)
    .expect(404);
  const range = await f.api
    .get(content)
    .set('Cookie', peer.cookie)
    .set('Range', 'bytes=0-1')
    .expect(206);
  expect(range.text).toBe('DM');

  const hostSocket = await f.dmConnect!(f.host);
  expect(await command(hostSocket, 'dm.subscribe')).toMatchObject({ data: { through: 3 } });
  const invalidHost = socketEvent(hostSocket, 'dm.invalidated');
  const invalidPeer = socketEvent(reconnected, 'dm.invalidated');
  const pending = f.api
    .get(content)
    .set('Cookie', f.host.cookie)
    .then((response) => response);
  await vi.waitFor(() => expect(readTo).toHaveBeenCalledTimes(2));
  const removal = await f.http
    .delete('/api/v1/workspaces/' + f.workspaceId + '/members/' + peer.auth.userId)
    .set('Origin', origin)
    .set('Cookie', f.host.cookie)
    .set('X-CSRF-Token', f.host.data.csrfToken)
    .send({
      operationId: randomUUID(),
      expectedMembershipId: membership.id,
      expectedIncarnation: 1,
      expectedRevision: 0,
    })
    .expect(200);
  expect(removal.body.data).toMatchObject({ status: 'completed', permissionRevoked: true });
  await expect(invalidHost).resolves.toMatchObject([{ reason: 'ACCESS_REVOKED' }]);
  await expect(invalidPeer).resolves.toMatchObject([{ reason: 'ACCESS_REVOKED' }]);
  expect(readTo.mock.calls[1]![2]?.aborted).toBe(true);
  expect((await pending).status).toBe(404);
  await read(f.host).expect(404);
  await f.api.get(content).set('Cookie', f.host.cookie).expect(404);
  await write(messages).send({ clientMessageId: randomUUID(), text: 'Đã mất quyền' }).expect(404);

  await Membership.updateOne(
    { _id: membership._id },
    {
      $set: { status: 'ACTIVE', removedAt: null },
      $inc: { incarnation: 1 },
    },
  );
  expect((await read().expect(200)).body.data.messages).toHaveLength(3);
  await f.api.get(content).set('Cookie', peer.cookie).expect(200, bytes.toString());
});

it('reserves and verifies an image, reconciles replay and denies a user outside the Workspace', async () => {
  const f = await fixture();
  const id = uploadId();
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#448866' } })
    .png()
    .toBuffer();
  await f.api.get('/health/uploads').expect(200);
  const availability = `/api/v1/channels/${f.general.id}/uploads`;
  await f.api.get(availability).expect(401);
  const status = await f.api.get(availability).set('Cookie', f.host.cookie).expect(200);
  expect(status.body.data).toEqual({ ready: true });
  expect(status.headers['cache-control']).toBe('no-store');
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

it('binds verified image and file with the message and replays the same receipt after an ignored ACK', async () => {
  const f = await fixture(undefined, 'fixture-text-attachments', true);
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#448866' } })
    .png()
    .toBuffer();
  const image = await f.upload(uploadId(), png, 'image.png', 'image/png').expect(200);
  const file = await f
    .upload(uploadId(), Buffer.from('test attachment'), 'notes.txt', 'text/plain')
    .expect(200);
  const attachmentIds = [image.body.data.fileId as string, file.body.data.fileId as string];
  const payload = { clientMessageId: randomUUID(), text: 'Tài liệu buổi học', attachmentIds };
  const socket = await f.connect(f.host, { textAttachments: true });
  const subscribed = textConversationSubscribeAckSchema.parse(
    await socket.timeout(5000).emitWithAck('conversation.subscribe', {
      requestId: randomUUID(),
      payload: { channelId: f.general.id, rootMessageId: null },
    }),
  );
  expect(subscribed).not.toHaveProperty('error');
  const delivered = vi.fn();
  socket.once('message.created', delivered);
  await f.send(payload).expect(201);
  const replay = textMessageSendResponseSchema.parse((await f.send(payload).expect(200)).body).data;
  expect(replay).toMatchObject({
    outcome: 'existing',
    message: {
      attachments: [
        { fileId: attachmentIds[0], originalName: 'image.png', mimeType: 'image/png' },
        { fileId: attachmentIds[1], originalName: 'notes.txt', mimeType: 'text/plain' },
      ],
    },
  });
  await f.send({ ...payload, attachmentIds: [...attachmentIds].reverse() }).expect(409);
  const { message } = replay;
  await vi.waitFor(() =>
    expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ message })),
  );
  expect(await Message.countDocuments({ conversationId: message.conversationId })).toBe(1);
  const rows = await f.files
    .find({ _id: { $in: attachmentIds.map((id) => new Types.ObjectId(id)) } })
    .toArray();
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row).toMatchObject({
      state: 'READY',
      expiresAt: null,
      cleanupAfter: null,
      binding: { kind: 'MESSAGE' },
    });
    expect(row.binding?.messageId.toHexString()).toBe(message.id);
  }
  expect(f.put).toHaveBeenCalledTimes(2);
  const latest = () => f.http.get(f.messagesPath).set('Cookie', f.host.cookie);
  const history = await latest().set(textAttachmentsHeader, '1').expect(200);
  expect(history.body.data.items[0]).toEqual(message);
  expect((await latest().expect(200)).body.data.items[0]).not.toHaveProperty('attachments');
});

it('requires a live TEXT binding and current Workspace access before returning private attachment ranges', async () => {
  const body = Buffer.from('test download');
  const readTo = vi.fn<Parameters<typeof createAttachmentDownload>[0]['storage']['readTo']>(
    async (_key, destination, _signal, range) => {
      destination.end(body.subarray(range!.start, range!.end + 1));
    },
  );
  const f = await fixture(undefined, 'fixture-text-download', true, {
    downloadStorage: { readTo },
  });
  const upload = await f.upload(uploadId(), body, 'notes.txt', 'text/plain').expect(200);
  const fileId = upload.body.data.fileId as string;
  const url = '/api/v1/channels/' + f.general.id + '/files/' + fileId + '/content';
  await f.api.get(url).set('Cookie', f.host.cookie).expect(404);
  await f.api.head(url).expect(401);
  await f.api.head(url).set('Cookie', f.host.cookie).expect(404);
  await f
    .send({ clientMessageId: randomUUID(), text: 'Tài liệu', attachmentIds: [fileId] })
    .expect(201);
  const outsider = await f.signUp();
  await f.api.get(url).set('Cookie', outsider.cookie).set('Range', 'bytes=2-5').expect(404);
  await f.api.head(url).set('Cookie', outsider.cookie).set('Range', 'bytes=2-5').expect(404);
  const head = await f.api
    .head(url)
    .set('Cookie', f.host.cookie)
    .set('Range', 'bytes=2-5')
    .expect(200)
    .expect('Content-Length', String(body.length));
  expect(head.headers['content-range']).toBeUndefined();
  expect(head.text).toBeUndefined();
  expect(readTo).not.toHaveBeenCalled();
  const partial = await f.api
    .get(url)
    .set('Cookie', f.host.cookie)
    .set('Range', 'bytes=2-5')
    .expect(206);
  expect(partial.headers['content-range']).toBe('bytes 2-5/' + body.length);
  expect(partial.text).toBe('st d');
  await f.api.get(url).set('Cookie', f.host.cookie).set('Range', 'bytes=999-').expect(416);
});

it('cancels an attachment read on HTTP logout and gives the download slot back', async () => {
  const body = Buffer.from('logout download fixture');
  const readTo = vi
    .fn<Parameters<typeof createAttachmentDownload>[0]['storage']['readTo']>()
    .mockImplementationOnce(async (_key, _destination, signal) => {
      if (!signal) throw new Error('Missing download cancellation signal');
      if (!signal.aborted) await once(signal, 'abort');
      signal.throwIfAborted();
    })
    .mockImplementation(async (_key, destination) => {
      destination.end(body);
    });
  const f = await fixture(undefined, 'fixture-logout-download', true, {
    downloadStorage: { readTo },
  });
  const otherSession = await f.loginStandalone(f.host);
  const upload = await f.upload(uploadId(), body, 'logout.txt', 'text/plain').expect(200);
  const fileId = upload.body.data.fileId as string;
  const url = '/api/v1/channels/' + f.general.id + '/files/' + fileId + '/content';
  await f
    .send({ clientMessageId: randomUUID(), text: 'Tài liệu', attachmentIds: [fileId] })
    .expect(201);

  const pending = f.api
    .get(url)
    .set('Cookie', f.host.cookie)
    .then((response) => response);
  try {
    await vi.waitFor(() => expect(readTo).toHaveBeenCalledTimes(1));
    await f.api.get(url).set('Cookie', otherSession.cookie).expect(503);

    await f.http
      .post('/api/v1/auth/logout')
      .set('Origin', origin)
      .set('Cookie', f.host.cookie)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send({})
      .expect(200);

    expect(readTo.mock.calls[0]![2]?.aborted).toBe(true);
    expect((await pending).status).toBe(404);
    await f.api.get(url).set('Cookie', f.host.cookie).expect(401);
    const downloaded = await f.api.get(url).set('Cookie', otherSession.cookie).expect(200);
    expect(downloaded.text).toBe(body.toString());
  } finally {
    await pending;
  }
});

it('binds a TEXT reply attachment atomically with its count and authorizes its download', async () => {
  const bytes = Buffer.from('thread attachment');
  const f = await fixture(undefined, 'fixture-thread-file', true, {
    downloadStorage: {
      async readTo(_key, destination) {
        destination.end(bytes);
      },
    },
  });
  const staged = await f.upload(uploadId(), bytes, 'thread.txt', 'text/plain').expect(200);
  const fileId = staged.body.data.fileId as string;
  const root = await f.send({ clientMessageId: randomUUID(), text: 'Root' }).expect(201);
  const rootMessageId = root.body.data.message.id as string;
  const body = { clientMessageId: randomUUID(), text: 'Reply', rootMessageId };
  await f
    .send({ ...body, attachmentIds: [fileId, new Types.ObjectId().toHexString()] })
    .expect(409);
  expect(await Message.findById(rootMessageId).lean()).toMatchObject({ replyCount: 0 });
  expect(await f.files.findOne({ _id: new Types.ObjectId(fileId) })).toMatchObject({
    state: 'STAGED',
    binding: null,
  });
  const reply = await f.send({ ...body, attachmentIds: [fileId] }).expect(201);
  const repeated = await f.send({ ...body, attachmentIds: [fileId] }).expect(200);
  expect(repeated.body.data.message.id).toBe(reply.body.data.message.id);
  expect(await Message.findById(rootMessageId).lean()).toMatchObject({
    replyCount: 1,
    replyCountRevision: reply.body.data.message.commitSeq,
  });
  await f.api
    .get('/api/v1/channels/' + f.general.id + '/files/' + fileId + '/content')
    .set('Cookie', f.host.cookie)
    .expect(200, bytes.toString());
});

it('rolls back a partial batch, rejects a changed authorization stamp and lets a file bind only once', async () => {
  const f = await fixture(undefined, 'fixture-text-atomicity', true);
  const staged = async () => {
    const response = await f
      .upload(uploadId(), Buffer.from('rollback fixture'), 'doc.txt', 'text/plain')
      .expect(200);
    return response.body.data.fileId as string;
  };
  const send = (attachmentIds: string[]) =>
    f.send({ clientMessageId: randomUUID(), text: 'Gửi tài liệu', attachmentIds });
  const first = await staged();
  const conversation = await Conversation.findOne({ 'scope.channelId': f.general.id }).orFail();
  await send([first, new Types.ObjectId().toHexString()]).expect(409);
  expect(await f.files.findOne({ _id: new Types.ObjectId(first) })).toMatchObject({
    state: 'STAGED',
    binding: null,
  });
  expect(await Message.countDocuments({ conversationId: conversation.id })).toBe(0);
  expect((await Conversation.findById(conversation.id).orFail()).lastMessageCommitSeq ?? 0).toBe(0);

  const { Channel } = channelModels(database.connection);
  const otherChannel = await Channel.create({
    workspaceId: f.workspaceId,
    name: 'Other TEXT',
    type: 'TEXT',
    accessMode: 'WORKSPACE',
  });
  const otherConversation = await Conversation.create({
    workspaceId: f.workspaceId,
    kind: 'CHANNEL',
    scope: { channelId: otherChannel.id },
  });
  await f
    .send(
      { clientMessageId: randomUUID(), text: 'Sai hội thoại', attachmentIds: [first] },
      otherChannel.id,
    )
    .expect(409);
  expect(await Message.countDocuments({ conversationId: otherConversation.id })).toBe(0);
  await f.coordinator.run({ workspaceId: f.workspaceId }, async () => {
    await Channel.updateOne({ _id: f.general.id }, { $inc: { revision: 1 } });
  });
  await send([first]).expect(409);
  expect(await f.files.findOne({ _id: new Types.ObjectId(first) })).toMatchObject({
    state: 'STAGED',
    binding: null,
  });
  const fileId = await staged();
  const attempts = await Promise.all([send([fileId]), send([fileId])]);
  expect(attempts.map((response) => response.status).sort()).toEqual([201, 409]);
  const message = await Message.findOne({ conversationId: conversation.id }).orFail();
  expect(await Message.countDocuments({ conversationId: conversation.id })).toBe(1);
  expect(message.attachmentIds.map((id) => id.toHexString())).toEqual([fileId]);
  expect(message.commitSeq).toBe(1);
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
  const availability = await f.api
    .get(`/api/v1/channels/${f.general.id}/uploads`)
    .set('Cookie', f.host.cookie)
    .expect(200);
  expect(availability.body.data).toEqual({ ready: false });
  await f.api.get('/health/uploads').expect(503);
  await f.upload(uploadId(), Buffer.from('text'), 'doc.txt', 'text/plain').expect(503);
});

it.each([
  ['lowercase', (id: string) => id],
  ['uppercase', (id: string) => id.toUpperCase()],
  ['mixed-case', (id: string) => id.replace(/[a-f]/, (digit) => digit.toUpperCase())],
])(
  'aborts and drains a writer using a %s channel ID while retaining uncertain R2 bytes',
  async (form, formatId) => {
    let markStarted!: (signal: AbortSignal | undefined) => void;
    let releaseWriter!: () => void;
    const started = new Promise<AbortSignal | undefined>((resolve) => {
      markStarted = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseWriter = resolve;
    });
    const put = vi.fn<Parameters<typeof createUploadService>[0]['storage']['put']>(
      async (_key, stream, _size, signal) => {
        for await (const chunk of stream) expect(chunk).toBeDefined();
        markStarted(signal);
        await release;
        signal?.throwIfAborted();
      },
    );
    const f = await fixture({ put, delete: async () => {}, matchesAttachment: async () => false });
    const id = uploadId();
    const data = Buffer.from('quota retained after a possibly committed put');
    const channelId = formatId(f.general.id);
    if (form !== 'lowercase') expect(channelId).not.toBe(f.general.id);
    if (form === 'mixed-case') expect(channelId).not.toBe(f.general.id.toUpperCase());
    const pending = f
      .upload(id, data, 'doc.txt', 'text/plain', channelId)
      .then((response) => response);
    const revokeChannel = (targetChannelId: string) =>
      f.revocations.revoke({
        event: {
          kind: 'CHANNEL_DELETED',
          operationId: randomUUID(),
          revision: 1,
          workspaceId: f.workspaceId,
          channelId: targetChannelId,
        },
        userId: f.host.auth.userId,
        persistence: {
          prepareHeld: async () => ({ authSessionIds: [] }),
          commitHeld: async () => 'committed',
          reconcileHeld: async () => 'not_committed',
        },
      });
    try {
      await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
      const signal = await started;
      if (!signal) throw new Error('Upload adapter did not receive a cancellation signal');
      await f.upload(uploadId(), data, 'second.txt', 'text/plain').expect(503);
      await revokeChannel(new Types.ObjectId().toHexString());
      expect(signal.aborted).toBe(false);

      const revocation = revokeChannel(f.general.id);
      const drained = vi.fn();
      void revocation.then(drained, drained);
      try {
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        expect(drained).not.toHaveBeenCalled();
      } finally {
        releaseWriter();
        await expect(revocation).resolves.toMatchObject({
          permissionRevoked: true,
          pendingInvalidated: true,
          cleanupPending: false,
        });
      }
    } finally {
      releaseWriter();
      await pending;
    }
    expect((await pending).status).toBe(403);
    expect(await f.files.findOne({ uploadId: id })).toMatchObject({
      state: 'DELETE_PENDING',
      objectState: 'WRITING',
      byteSize: null,
      reservedBytes: data.length,
    });
    expect(await readdir(f.scratchRoot)).toEqual([]);
  },
);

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

it('reconciles an abandoned WRITING row only after the object identity is confirmed', async () => {
  const put = vi.fn<Parameters<typeof createUploadService>[0]['storage']['put']>(
    async (_key, stream, size) => {
      let consumed = 0;
      for await (const chunk of stream) consumed += (chunk as Buffer).length;
      expect(consumed).toBe(size);
      throw new ObjectStorageError('UNAVAILABLE');
    },
  );
  const matchesAttachment = vi.fn(async () => false);
  const remove = vi.fn(async () => {});
  const f = await fixture(
    { put, matchesAttachment, delete: remove },
    'fixture-ambiguous-write-cleanup',
  );
  const id = uploadId();
  const body = Buffer.from('fixture upload');
  await f.upload(id, body, 'file.txt', 'text/plain').expect(503);
  const pending = await f.files.findOne({ uploadId: id });
  expect(pending).toMatchObject({
    state: 'DELETE_PENDING',
    objectState: 'WRITING',
    reservedBytes: body.length,
  });
  const fileId = pending!._id.toHexString();
  expect(put.mock.calls[0]?.[4]).toBe(fileId);
  await f.files.updateOne(
    { uploadId: id },
    { $set: { expiresAt: new Date(0), cleanupAfter: new Date(0) } },
  );
  const restarted = await f.restartSweeper();

  matchesAttachment.mockRejectedValueOnce(new ObjectStorageError('NOT_FOUND'));
  await restarted.sweep();
  await restarted.sweep();
  expect(remove).not.toHaveBeenCalled();
  expect(matchesAttachment).toHaveBeenLastCalledWith(pending!.storageKey, fileId, body.length);
  expect(await f.files.findOne({ uploadId: id })).toMatchObject({
    objectState: 'WRITING',
    reservedBytes: body.length,
  });

  matchesAttachment.mockResolvedValueOnce(true);
  remove.mockRejectedValueOnce(new ObjectStorageError('UNAVAILABLE'));
  await restarted.sweep();
  expect(await f.files.findOne({ uploadId: id })).toMatchObject({
    objectState: 'STORED',
    reservedBytes: body.length,
  });
  matchesAttachment.mockClear();
  await restarted.sweep();
  expect(matchesAttachment).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledTimes(2);
  expect(await f.files.findOne({ uploadId: id })).toBeNull();
});

it('visits later expired uploads across Workspaces and retries earlier failures after restart', async () => {
  const blockedKeys = new Set<string>();
  const remove = vi.fn(async (key: string) => {
    if (blockedKeys.has(key)) throw new Error('synthetic per-object deletion failure');
  });
  const storage: Parameters<typeof createUploadService>[0]['storage'] = {
    put: async (_key, stream, size) => {
      let consumed = 0;
      for await (const chunk of stream) consumed += (chunk as Buffer).length;
      expect(consumed).toBe(size);
    },
    delete: remove,
    matchesAttachment: async () => false,
  };
  const bucket = 'fixture-cleanup-rotation';
  const f = await fixture(storage, bucket);
  const other = await f.http
    .post('/api/v1/workspaces')
    .set('Origin', origin)
    .set('Cookie', f.host.cookie)
    .set('X-CSRF-Token', f.host.data.csrfToken)
    .send({ requestId: randomUUID(), name: 'Later cleanup Workspace' })
    .expect(201);
  const { Channel } = channelModels(database.connection);
  const otherChannel = await Channel.findOne({
    workspaceId: other.body.data.id,
    name: 'general',
    type: 'TEXT',
  }).orFail();
  const body = Buffer.from('expired attachment');
  const cleanupAfter = new Date(0);
  const blockedIds: string[] = [];
  for (let index = 0; index < 8; index++) {
    const id = uploadId();
    await f.upload(id, body, 'doc.txt', 'text/plain').expect(200);
    const row = await f.files.findOne({ uploadId: id });
    blockedKeys.add(row!.storageKey);
    blockedIds.push(id);
  }
  const later = uploadId();
  await f.upload(later, body, 'doc.txt', 'text/plain', otherChannel.id).expect(200);
  await f.files.updateMany(
    { storageBucket: bucket },
    { $set: { expiresAt: cleanupAfter, cleanupAfter } },
  );

  await f.service.sweep();
  expect(remove.mock.calls.map(([key]) => key)).toEqual([...blockedKeys]);
  const restarted = await f.restartSweeper();
  remove.mockClear();

  await restarted.sweep();
  expect(remove.mock.calls.map(([key]) => key)).toEqual([...blockedKeys]);
  await restarted.sweep();
  expect(await f.files.findOne({ uploadId: later })).toBeNull();
  const retained = await f.files.find({ uploadId: { $in: blockedIds } }).toArray();
  expect(retained).toHaveLength(8);
  for (const row of retained) {
    expect(row).toMatchObject({
      state: 'DELETE_PENDING',
      objectState: 'STORED',
      byteSize: body.length,
    });
  }

  blockedKeys.clear();
  await restarted.sweep();
  expect(await f.files.countDocuments({ storageBucket: bucket })).toBe(0);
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
  'uploads, binds and removes a synthetic attachment in an explicitly designated private R2 test bucket',
  async () => {
    const r2 = loadR2Config();
    expect(r2.bucket).toBe(process.env.COLEARNIA_UPLOAD_TEST_BUCKET);
    const account = process.env.R2_ACCOUNT_ID;
    const token = process.env.R2_PRIVACY_API_TOKEN;
    if (!account || !token) throw new Error('The private R2 test needs its privacy token');
    await verifyPrivateUploadBucket(account, r2.bucket, token, AbortSignal.timeout(5000));
    const storage = createR2Storage(r2);
    const f = await fixture(storage, r2.bucket, true, { downloadStorage: storage });
    const id = uploadId();
    const body = Buffer.from('Synthetic upload through the authenticated product route.');
    try {
      await f.upload(id, body, 'test.txt', 'text/plain').expect(200);
      const row = await f.files.findOne({ uploadId: id });
      expect(row?.byteSize).toBe(body.length);
      await expect(
        storage.matchesAttachment(row!.storageKey, row!._id.toHexString(), body.length),
      ).resolves.toBe(true);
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
      const result = await f
        .send({
          clientMessageId: randomUUID(),
          text: 'Synthetic R2 attachment bind',
          attachmentIds: [row!._id.toHexString()],
        })
        .expect(201);
      expect(
        textMessageSendResponseSchema.parse(result.body).data.message.attachments,
      ).toHaveLength(1);
      expect(await f.files.findOne({ uploadId: id })).toMatchObject({ state: 'READY' });
      const url = '/api/v1/channels/' + f.general.id + '/files/' + row!._id + '/content';
      const ranged = await f.api
        .get(url)
        .set('Cookie', f.host.cookie)
        .set('Range', 'bytes=0-8')
        .expect(206);
      expect(ranged.text).toBe(body.subarray(0, 9).toString());
      const outsider = await f.signUp();
      await f.api.get(url).set('Cookie', outsider.cookie).expect(404);
    } finally {
      try {
        await f.files.updateOne(
          { uploadId: id },
          {
            $set: {
              state: 'DELETE_PENDING',
              binding: null,
              expiresAt: new Date(0),
              cleanupAfter: new Date(0),
            },
          },
        );
        await f.service.sweep();
        expect(await f.files.findOne({ uploadId: id })).toBeNull();
      } finally {
        storage.close();
      }
    }
  },
);

it('PRIVATE grant changes preserve peer uploads but revoke/re-add cannot bind older staged files or restore old media', async () => {
  const f = await fixture(undefined, 'fixture-private-revisions', true, { privateAccess: true });
  const { Channel } = channelModels(database.connection);
  await Channel.collection.updateOne({ _id: f.general._id }, { $set: { accessMode: 'PRIVATE' } });
  const peer = await f.signUp('Other member');
  await Membership.create({
    workspaceId: f.workspaceId,
    userId: peer.auth.userId,
    role: 'MEMBER',
    joinedAt: new Date(),
  });
  async function grant(account: typeof peer, remove = false, expectedStatus = 200) {
    const membership = await Membership.findOne({
      workspaceId: f.workspaceId,
      userId: account.auth.userId,
    }).orFail();
    const channel = await Channel.findById(f.general.id).orFail();
    const response = await f.http[remove ? 'delete' : 'put'](
      `/api/v1/workspaces/${f.workspaceId}/channels/${f.general.id}/access-grants/${membership.id}`,
    )
      .set('Cookie', f.host.cookie)
      .set('Origin', origin)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send({
        operationId: randomUUID(),
        expectedIncarnation: membership.incarnation,
        expectedMembershipRevision: membership.revision,
        expectedChannelRevision: channel.revision,
      })
      .expect(expectedStatus);
    if (expectedStatus === 200) expect(response.body.data.status).toBe('completed');
    else expect(response.body.error.code).toBe('CONFLICT');
  }
  await grant(f.host);
  const one = await f
    .upload(uploadId(), Buffer.from('still valid'), 'one.txt', 'text/plain')
    .expect(200);
  const old = await f
    .upload(uploadId(), Buffer.from('must not revive'), 'old.txt', 'text/plain')
    .expect(200);
  await grant(peer); // Changes channel revision but not the uploader's grant.
  await grant(f.host, false, 409); // Redundant ADD must preserve valid staged uploads.
  await f
    .send({
      clientMessageId: randomUUID(),
      text: 'valid after peer grant',
      attachmentIds: [one.body.data.fileId],
    })
    .expect(201);
  await grant(f.host, true);
  await f
    .send({ clientMessageId: randomUUID(), text: 'denied', attachmentIds: [old.body.data.fileId] })
    .expect(403);
  await grant(f.host);
  await f
    .send({
      clientMessageId: randomUUID(),
      text: 'old staged artifact',
      attachmentIds: [old.body.data.fileId],
    })
    .expect(409);
  // History already bound before revoke is still visible under the new grant.
  const history = await f.http
    .get(f.messagesPath)
    .set('Cookie', f.host.cookie)
    .set(textAttachmentsHeader, '1')
    .expect(200);
  expect(
    history.body.data.items.some((m: { text: string }) => m.text === 'valid after peer grant'),
  ).toBe(true);
});

it('PRIVATE revoke aborts an active object writer through the bound upload fence', async () => {
  let entered!: () => void;
  const writing = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const remove = vi.fn(async () => {});
  const f = await fixture(
    {
      async put(_key, stream, _size, signal) {
        for await (const chunk of stream) void chunk;
        signal?.throwIfAborted();
        entered();
        await new Promise<void>((_resolve, reject) => {
          const abort = () => reject(signal?.reason ?? new Error('test abort'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        });
      },
      delete: remove,
      matchesAttachment: async () => false,
    },
    'fixture-private-writer',
    false,
    { privateAccess: true },
  );
  const { Channel } = channelModels(database.connection);
  await Channel.collection.updateOne({ _id: f.general._id }, { $set: { accessMode: 'PRIVATE' } });
  const member = await Membership.findOne({
    workspaceId: f.workspaceId,
    userId: f.host.auth.userId,
  }).orFail();
  async function change(remove = false) {
    const channel = await Channel.findById(f.general.id).orFail();
    await f.http[remove ? 'delete' : 'put'](
      `/api/v1/workspaces/${f.workspaceId}/channels/${f.general.id}/access-grants/${member.id}`,
    )
      .set('Cookie', f.host.cookie)
      .set('Origin', origin)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send({
        operationId: randomUUID(),
        expectedIncarnation: member.incarnation,
        expectedMembershipRevision: member.revision,
        expectedChannelRevision: channel.revision,
      })
      .expect(200);
  }
  await change();
  const pending = f
    .upload(uploadId(), Buffer.from('private in-flight writer'), 'writer.txt', 'text/plain')
    .then((response) => response);
  await writing;
  await change(true);
  expect((await pending).status).toBe(403);
  const retained = await f.files.findOne({ workspaceId: new Types.ObjectId(f.workspaceId) });
  expect(retained).toMatchObject({ state: 'DELETE_PENDING', binding: null });
  expect(retained!.reservedBytes).toBeGreaterThan(0); // Unconfirmed object deletion must not release quota.
  expect(await readdir(f.scratchRoot)).toEqual([]);
});
