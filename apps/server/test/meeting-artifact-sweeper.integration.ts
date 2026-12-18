import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import {
  createMeetingArtifactSweeper,
  meetingArtifactIndexes,
} from '../src/files/meeting-artifact-sweeper.js';
import { createMainArtifactCloser } from '../src/live/session-manager/main-artifact-guard.js';
import { createStaleSessionArtifactReconciler } from '../src/files/stale-session-artifacts.js';
import { testReplicaUri } from './replica-uri.js';
import { boardFrameIndexes } from '../src/files/board-frame-service.js';
import { frameCleanupIndex } from '../src/files/frame-cleanup-index.js';

const name = 'colearnia_test_artifact_sweep_' + randomUUID().replaceAll('-', '');
const database = createDatabase(testReplicaUri(name));
const past = new Date('2026-01-01T01:00:00Z');
const now = new Date('2026-01-02T01:00:00Z');
beforeAll(async () => {
  await database.connect();
  expect(database.connection.name).toBe(name);
  expect((await database.connection.db!.admin().command({ hello: 1 })).setName).toBe('rs0');
  for (const { collection, name: indexName, key } of meetingArtifactIndexes)
    await database.connection.db!.collection(collection).createIndex(key, { name: indexName });
});
afterAll(async () => {
  try {
    if (database.connection.name === name) await database.connection.dropDatabase();
  } finally {
    await database.close();
  }
});

it('provisions the FRAME and meeting cleanup manifests on the same database', async () => {
  const files = database.connection.db!.collection('files');
  for (const { key, collection: _, ...options } of boardFrameIndexes) {
    void _;
    await files.createIndex(key, options);
  }
  const indexes = await files.listIndexes().toArray();
  expect(
    indexes.filter((index) => JSON.stringify(index.key) === JSON.stringify(frameCleanupIndex.key)),
  ).toMatchObject([{ name: frameCleanupIndex.name }]);
});

async function fixture() {
  const db = database.connection.db!;
  const bucket = 'fixture-' + randomUUID();
  const workspaceId = new Types.ObjectId();
  const channelId = new Types.ObjectId();
  const session = {
    _id: new Types.ObjectId(),
    workspaceId,
    channelId,
    epoch: randomUUID(),
    status: 'ENDED',
  };
  await db.collection('liveSessions').insertOne(session);
  const remove = vi.fn(async (_key: string) => {});
  const reportFailure = vi.fn();
  const sweeper = createMeetingArtifactSweeper({
    database,
    bucket,
    storage: { delete: remove, matchesAttachment: async () => false },
    coordinator: createOperationCoordinator(),
    queryMs: 2000,
    ready: () => true,
    reportFailure,
  });
  const frame = {
    _id: new Types.ObjectId(),
    workspaceId,
    storageBucket: bucket,
    storageKey: randomUUID(),
    scope: { sessionId: session._id, epoch: session.epoch },
    purpose: 'FRAME',
    state: 'DELETE_PENDING',
    objectState: 'STORED',
    cleanupAfter: past,
    binding: { kind: 'BOARD_FRAME', intentId: randomUUID() },
  };
  const chat = {
    _id: new Types.ObjectId(),
    workspaceId,
    kind: 'HOST_PRIVATE',
    scope: { sessionId: session._id, channelId },
    closedAt: past,
    purgeAt: now,
  };
  const message = {
    _id: new Types.ObjectId(),
    conversationId: chat._id,
    attachmentIds: [new Types.ObjectId()],
  };
  const image = {
    ...frame,
    _id: message.attachmentIds[0]!,
    storageKey: randomUUID(),
    purpose: 'ATTACHMENT',
    state: 'READY',
    cleanupAfter: null,
    scope: { conversationId: chat._id },
    binding: { kind: 'MESSAGE', messageId: message._id },
  };
  return { db, session, frame, chat, message, image, remove, reportFailure, sweeper };
}

it('deletes acknowledged bytes before removing file, message and conversation refs', async () => {
  const f = await fixture();
  const files = f.db.collection('files');
  const messages = f.db.collection('messages');
  const chats = f.db.collection('conversations');
  await chats.insertOne(f.chat);
  await messages.insertOne(f.message);
  await files.insertMany([f.frame, f.image]);
  f.remove.mockImplementationOnce(async () => {
    throw new Error('Simulated lost DELETE acknowledgement');
  });
  f.remove.mockImplementationOnce(async () => {
    expect(await messages.findOne({ _id: f.message._id })).not.toBeNull();
    expect(await files.findOne({ _id: f.image._id })).toMatchObject({
      state: 'DELETE_PENDING',
      binding: f.image.binding,
    });
    throw new Error('Simulated lost DELETE acknowledgement');
  });
  await f.sweeper.sweep(now);
  expect(await files.findOne({ _id: f.frame._id })).not.toBeNull();
  expect(await files.findOne({ _id: f.image._id })).not.toBeNull();
  expect(await chats.findOne({ _id: f.chat._id })).not.toBeNull();

  await f.sweeper.sweep(now);
  expect(f.remove.mock.calls.map(([key]) => key)).toEqual([
    f.frame.storageKey,
    f.image.storageKey,
    f.frame.storageKey,
    f.image.storageKey,
  ]);
  expect(await files.findOne({ _id: f.frame._id })).toBeNull();
  expect(await files.findOne({ _id: f.image._id })).toBeNull();
  expect(await messages.findOne({ _id: f.message._id })).not.toBeNull();
  await f.sweeper.sweep(now);
  expect(await messages.findOne({ _id: f.message._id })).toBeNull();
  expect(await chats.findOne({ _id: f.chat._id })).not.toBeNull();
  await f.sweeper.sweep(now);
  expect(await chats.findOne({ _id: f.chat._id })).toBeNull();
});

it('retains live frames, recording bytes, current history and files referenced outside the meeting', async () => {
  const f = await fixture();
  const files = f.db.collection('files');
  const messages = f.db.collection('messages');
  const chats = f.db.collection('conversations');
  const active = { ...f.session, _id: new Types.ObjectId(), status: 'ACTIVE' };
  const activeFrame = { ...f.frame, scope: { sessionId: active._id, epoch: active.epoch } };
  const recording = {
    ...f.frame,
    _id: new Types.ObjectId(),
    storageKey: randomUUID(),
    purpose: 'RECORDING',
  };
  const channel = { ...f.chat, _id: new Types.ObjectId(), kind: 'CHANNEL' };
  const direct = { ...f.chat, _id: new Types.ObjectId(), kind: 'DIRECT' };
  const notDue = { ...f.chat, _id: new Types.ObjectId(), purgeAt: new Date(now.getTime() + 1000) };
  const external = { ...f.message, _id: new Types.ObjectId(), conversationId: channel._id };
  await f.db.collection('liveSessions').insertOne(active);
  await chats.insertMany([f.chat, channel, direct, notDue]);
  await messages.insertMany([f.message, external]);
  await files.insertMany([activeFrame, recording, f.image]);
  await f.sweeper.sweep(now);
  expect(f.remove).not.toHaveBeenCalled();
  expect(await files.countDocuments({ storageBucket: f.frame.storageBucket })).toBe(3);
  expect(
    await chats.countDocuments({ _id: { $in: [f.chat._id, channel._id, direct._id, notDue._id] } }),
  ).toBe(4);
  expect(await messages.findOne({ _id: external._id })).not.toBeNull();
  expect(f.reportFailure).toHaveBeenCalled();
});

it('closes one group and purges it after retention while the session and another group stay active', async () => {
  const f = await fixture();
  const files = f.db.collection('files');
  const chats = f.db.collection('conversations');
  const messages = f.db.collection('messages');
  await f.db
    .collection('liveSessions')
    .updateOne({ _id: f.session._id }, { $set: { status: 'ACTIVE' } });
  const groupId = randomUUID();
  const frame = {
    ...f.frame,
    state: 'READY',
    cleanupAfter: null,
    scope: { ...f.frame.scope, groupId },
  };
  const other = {
    ...frame,
    _id: new Types.ObjectId(),
    storageKey: randomUUID(),
    scope: { ...frame.scope, groupId: randomUUID() },
  };
  const chat = {
    ...f.chat,
    kind: 'GROUP',
    closedAt: null,
    purgeAt: null,
    scope: { ...f.chat.scope, groupId },
  };
  const privateChat = { ...f.chat, _id: new Types.ObjectId(), closedAt: null, purgeAt: null };
  await files.insertMany([frame, other, f.image]);
  await chats.insertMany([chat, privateChat]);
  await messages.insertOne(f.message);
  const request = {
    operationId: randomUUID(),
    transitionToken: randomUUID(),
    sessionId: f.session._id.toHexString(),
    epoch: f.session.epoch,
    reason: 'SCOPE_CLOSED',
    target: { type: 'SCOPE', scope: { type: 'GROUP', groupId } },
  } as const;
  const messaging = createMainArtifactCloser(database, 'messaging');
  const board = createMainArtifactCloser(database, 'board');
  for (const close of [messaging, board])
    expect((await close(request)).outcome.permissionRevoked).toBe(true);
  const closed = await chats.findOne({ _id: chat._id });
  expect(closed?.purgeAt.getTime() - closed?.closedAt.getTime()).toBe(86400000);
  await messaging(request);
  expect((await chats.findOne({ _id: chat._id }))?.purgeAt).toEqual(closed?.purgeAt);
  await f.sweeper.sweep(new Date(closed!.closedAt.getTime() + 1000));
  expect(f.remove.mock.calls.map(([key]) => key)).toEqual([frame.storageKey]);
  expect(await messages.findOne({ _id: f.message._id })).not.toBeNull();
  for (let i = 0; i < 8; i++) await f.sweeper.sweep(closed!.purgeAt);
  expect(f.remove.mock.calls.map(([key]) => key)).toEqual([frame.storageKey, f.image.storageKey]);
  expect(await chats.findOne({ _id: chat._id })).toBeNull();
  expect(await files.findOne({ _id: other._id })).toMatchObject({ state: 'READY' });
  expect(await chats.findOne({ _id: privateChat._id })).toMatchObject({ closedAt: null });
});

it('picks up the original purge deadline repaired by the cold reconciler', async () => {
  const f = await fixture();
  const conversations = f.db.collection('conversations');
  const id = f.chat._id;
  const closedAt = new Date();
  const purgeAt = new Date(closedAt.getTime() + 86_400_000);
  await conversations.insertOne({ ...f.chat, closedAt, purgeAt: null });

  const reconcile = createStaleSessionArtifactReconciler(database);
  const input = {
    sessionId: f.session._id.toHexString(),
    workspaceId: f.session.workspaceId.toHexString(),
    channelId: f.session.channelId.toHexString(),
    epoch: f.session.epoch,
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(reconcile(input, AbortSignal.timeout(5_000))).resolves.toMatchObject({
      permissionRevoked: true,
    });
    expect(await conversations.findOne({ _id: id })).toMatchObject({ closedAt, purgeAt });
  }

  const before = new Date(purgeAt.getTime() - 1);
  for (let attempt = 0; attempt < 8; attempt++) await f.sweeper.sweep(before);
  expect(await conversations.findOne({ _id: id })).not.toBeNull();
  for (let attempt = 0; attempt < 8 && (await conversations.findOne({ _id: id })); attempt++) {
    await f.sweeper.sweep(purgeAt);
  }
  expect(await conversations.findOne({ _id: id })).toBeNull();
});
