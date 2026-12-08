import {
  findRecordingFinalizationWork,
  recordingFinalizationIndex,
} from '../src/recording/recording-finalization-worker.js';
import { InvalidRecordingMediaError } from '../src/recording/recording-media.js';
import express from 'express';
import request from 'supertest';
import { createRecordingPlayback } from '../src/recording/recording-playback.js';
import { createDownloadRegistry } from '../src/files/download-registry.js';
import { createRecordingFinalizer } from '../src/recording/recording-finalizer.js';
import { ObjectStorageError } from '../src/object-storage/r2-storage.js';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import {
  playbackIndexes,
  recordingCollections,
  recordingIndexes,
} from '../src/recording/recording-model.js';
import { createRecordingRuntime } from '../src/recording/recording-runtime.js';
import { testReplicaUri } from './replica-uri.js';

const name = 'colearnia_test_recording_' + randomUUID().replaceAll('-', '');
const database = createDatabase(testReplicaUri(name));
let root: string | undefined;
let ownsDatabase = false;

beforeAll(async () => {
  await database.connect();
  const db = database.connection.db!;
  expect((await db.admin().command({ hello: 1 })).setName).toBe('rs0');
  expect(db.databaseName).toBe(name);
  ownsDatabase = true;
  root = await mkdtemp(join(tmpdir(), 'colearnia-recording-'));
  for (const { collection, key, ...options } of [
    ...recordingIndexes,
    recordingFinalizationIndex,
    ...playbackIndexes,
  ]) {
    await db.collection(collection).createIndex(key, options);
  }
});

afterAll(async () => {
  try {
    if (ownsDatabase) await database.connection.dropDatabase();
  } finally {
    await database.close();
    if (root) await rm(root, { recursive: true });
  }
});

afterEach(async () => {
  // Independent cases own a UUID test DB; do not retain its global recording slot.
  if (!ownsDatabase) return;
  const { recordings, files } = recordingCollections(database);
  await recordings.deleteMany({});
  await files.deleteMany({ purpose: 'RECORDING' });
});

it('deduplicates Start, fences an expired writer, and releases its quota after cleanup', async () => {
  let at = Date.now();
  let allowed = true;
  const runtime = await createRecordingRuntime({
    root: root!,
    database,
    coordinator: createOperationCoordinator(),
    leaseMs: 2_000,
    queryMs: 4_000,
    processBytes: 16,
    maxRecordingBytes: 16,
    maxChunkBytes: 8,
    now: () => at,
    async verifyStart() {
      if (!allowed) throw new Error('not current host');
    },
  });
  const useId = () => new Types.ObjectId().toHexString();
  const start = {
    workspaceId: useId(),
    channelId: useId(),
    sessionId: useId(),
    actorId: useId(),
    epoch: randomUUID(),
    startRequestId: randomUUID(),
    reservedBytes: 16,
  };
  const [first, retry] = await Promise.all([
    runtime.reserveRecording(start),
    runtime.reserveRecording(start),
  ]);
  expect(retry).toEqual(first);
  await expect(runtime.reserveRecording({ ...start, reservedBytes: 15 })).rejects.toMatchObject({
    code: 'STALE',
  });
  const writer = await runtime.openRecordingSink(first);
  try {
    await expect(runtime.openRecordingSink(first)).rejects.toMatchObject({ code: 'STALE' });
    const write = writer.write(Buffer.from('sample'));
    await expect(writer.write(Buffer.from('second'))).rejects.toMatchObject({ code: 'BUSY' });
    await write;
    expect(await readFile(join(root!, first.artifactRef), 'utf8')).toBe('sample');

    at += 2_001;
    expect(await runtime.reserveRecording(start)).toEqual(first);
    await runtime.stopRecording(first, 0);
    await expect(runtime.captureReady(first, 0, new Date(at))).rejects.toMatchObject({
      code: 'STALE',
    });
    const secondStart = { ...start, startRequestId: randomUUID() };
    await expect(runtime.reserveRecording(secondStart)).rejects.toMatchObject({ code: 'CAPACITY' });
    await expect(runtime.discardStoppedRecording(first, 1)).rejects.toMatchObject({ code: 'BUSY' });
    await expect(writer.write(Buffer.from('late'))).rejects.toMatchObject({ code: 'STALE' });
    await runtime.discardStoppedRecording(first, 1);
    await runtime.cleanDiscardedRecording(first);
    const second = await runtime.reserveRecording(secondStart);
    expect(second.artifactRef).not.toBe(first.artifactRef);
    await writer.close();
    const { files } = recordingCollections(database);
    const reserved = await files.findOne({ 'recordingArtifact.temporary.key': second.artifactRef });
    expect(reserved).toMatchObject({ state: 'STAGED', reservedBytes: 16 });
    allowed = false;
    await expect(runtime.reserveRecording(secondStart)).rejects.toThrow('not current host');
  } finally {
    await writer.cancel();
  }
});

it('reads back a lost R2 response, checks authorization again and commits a stable receipt', async () => {
  const coordinator = createOperationCoordinator();
  const runtime = await createRecordingRuntime({
    root: root!,
    database,
    coordinator,
    leaseMs: 60_000,
    queryMs: 4_000,
    processBytes: 1024,
    maxRecordingBytes: 1024,
    maxChunkBytes: 64,
    verifyStart: async () => undefined,
  });
  const id = () => new Types.ObjectId().toHexString();
  const attempt = await runtime.reserveRecording({
    workspaceId: id(),
    channelId: id(),
    sessionId: id(),
    actorId: id(),
    epoch: randomUUID(),
    startRequestId: randomUUID(),
    reservedBytes: 64,
  });
  const writer = await runtime.openRecordingSink(attempt);
  await runtime.captureReady(attempt, 0, new Date());
  await writer.write(Buffer.from('closed media fixture'));
  await runtime.stopRecording(attempt, 1);
  await writer.close();
  const { revision } = await runtime.handoffClosedRecording(attempt, 2);
  let uploaded: Buffer | undefined;
  let uploads = 0;
  let allowed = true;
  const finalizer = createRecordingFinalizer({
    database,
    coordinator,
    scratchRoot: root!,
    bucket: 'recording-fixture',
    maxBytes: 1024,
    deadlineMs: 4_000,
    queryMs: 4_000,
    async verifyPublish() {
      if (!allowed) throw new Error('Publish denied');
    },
    async inspectMedia() {
      return {
        container: 'MP4',
        videoCodec: 'H264',
        audioCodec: 'AAC',
        durationMs: 1000,
        width: 1280,
        height: 720,
      };
    },
    storage: {
      async put(_key, input) {
        if (input instanceof Uint8Array) throw new Error('Expected a streamed upload');
        const chunks: Buffer[] = [];
        for await (const chunk of input) chunks.push(Buffer.from(chunk));
        uploaded = Buffer.concat(chunks);
        uploads++;
        allowed = false;
        throw new ObjectStorageError('TIMEOUT');
      },
      async readTo(_key, destination) {
        if (!uploaded) throw new ObjectStorageError('NOT_FOUND');
        await pipeline(Readable.from([uploaded]), destination);
      },
    },
  });
  const operation = randomUUID();
  expect(await finalizer.finalize(attempt, operation, revision)).toEqual({ status: 'PENDING' });
  expect(await readFile(join(root!, attempt.artifactRef), 'utf8')).toBe('closed media fixture');
  allowed = true;
  const ready = await finalizer.finalize(attempt, operation, revision);
  expect(ready).toMatchObject({ status: 'READY', cleanupPending: false });
  expect(await finalizer.finalize(attempt, operation, revision)).toEqual(ready);
  expect(uploads).toBe(1);
  await expect(readFile(join(root!, attempt.artifactRef))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  const recording = await recordingCollections(database).recordings.findOne({
    _id: Types.ObjectId.createFromHexString(attempt.recordingId),
  });
  if (!recording?.readyAt) throw new Error('Expected a READY recording');
  const actor = {
    userId: id(),
    authSessionId: id(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const registry = createDownloadRegistry(2, 2);
  let canReadContent = true;
  let keepStreamOpen = false;
  let streamingSignal: AbortSignal | undefined;
  let reads = 0;
  const playback = createRecordingPlayback({
    database,
    coordinator,
    bucket: 'recording-fixture',
    queryMs: 4_000,
    processLimit: 2,
    ready: () => true,
    register: registry.register,
    httpAuth: {
      async requireAuth(_req, res, next) {
        res.locals.auth = {
          context: actor,
          user: {
            id: actor.userId,
            email: 'fixture@example.test',
            displayName: 'Fixture',
            avatarUrl: null,
          },
        };
        next();
      },
    },
    access: {
      async resolveChannelAccessHeld() {
        return { channelType: 'LIVE', canReadContent };
      },
    },
    storage: {
      async readTo(_key, destination, signal, range) {
        reads++;
        const bytes = range ? uploaded!.subarray(range.start, range.end + 1) : uploaded!;
        if (keepStreamOpen) {
          streamingSignal = signal;
          await pipeline(
            Readable.from(
              (async function* () {
                yield bytes.subarray(0, 3);
                await delay(10_000, undefined, { signal });
                yield bytes.subarray(3);
              })(),
            ),
            destination,
            { signal },
          );
          return;
        }
        await pipeline(Readable.from([bytes]), destination, { signal });
      },
    },
  });
  const app = express().use(playback);
  const workspaceId = recording.workspaceId.toHexString();
  const channelId = recording.channelId.toHexString();
  const path = '/' + workspaceId + '/channels/' + channelId + '/recordings';
  await request(app)
    .get(path)
    .expect(200)
    .expect(({ body }) => {
      expect(body.recordings).toMatchObject([{ recordingId: attempt.recordingId }]);
    });
  const otherSession = new Types.ObjectId();
  const sameTimestamp = Array.from({ length: 40 }, (_, index) => ({
    ...recording,
    _id: new Types.ObjectId(),
    fileId: new Types.ObjectId(),
    sessionId: index < 7 ? otherSession : recording.sessionId,
    startRequestId: randomUUID(),
  }));
  await recordingCollections(database).recordings.insertMany(sameTimestamp);
  const expectedIds = [recording, ...sameTimestamp]
    .map((row) => row._id.toHexString())
    .sort()
    .reverse();
  let cursor: string | null = null;
  for (const offset of [0, 20, 40]) {
    const page: { body: { recordings: { recordingId: string }[]; cursor: string | null } } =
      await request(app)
        .get(path)
        .query(cursor ? { cursor } : {})
        .expect(200);
    expect(page.body.recordings.map((row) => row.recordingId)).toEqual(
      expectedIds.slice(offset, offset + 20),
    );
    cursor = page.body.cursor;
    if (offset < 40) expect(cursor).toEqual(expect.any(String));
    else expect(cursor).toBeNull();
  }
  const filtered = await request(app)
    .get(path)
    .query({ sessionId: otherSession.toHexString() })
    .expect(200);
  expect(filtered.body).toEqual({
    recordings: sameTimestamp
      .slice(0, 7)
      .reverse()
      .map((row) => ({
        recordingId: row._id.toHexString(),
        sessionId: otherSession.toHexString(),
        readyAt: recording.readyAt!.toISOString(),
      })),
    cursor: null,
  });

  const content = path + '/' + attempt.recordingId + '/content';
  await request(app)
    .head(content)
    .set('Range', 'bytes=0-2')
    .expect(200)
    .expect('Accept-Ranges', 'bytes')
    .expect('Content-Length', '20')
    .expect(({ headers }) => expect(headers['content-range']).toBeUndefined());
  expect(reads).toBe(0);
  await request(app)
    .get(content)
    .set('Range', 'bytes=0-2')
    .expect(206)
    .expect('Content-Range', 'bytes 0-2/20')
    .expect('Content-Length', '3');
  await request(app)
    .get(content)
    .set('Range', 'bytes=0-2')
    .set('If-Range', '"stale-version"')
    .responseType('blob')
    .expect(200)
    .expect('Content-Length', '20')
    .expect(({ headers, body }) => {
      expect(headers['content-range']).toBeUndefined();
      expect(body).toEqual(uploaded);
    });

  keepStreamOpen = true;
  await using server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local HTTP server');
  const response = await fetch('http://127.0.0.1:' + address.port + content);
  const reader = response.body!.getReader();
  try {
    expect(response.status).toBe(200);
    expect(await reader.read()).toEqual({
      value: new Uint8Array(uploaded!.subarray(0, 3)),
      done: false,
    });
    canReadContent = false;
    await registry.fence({ kind: 'CHANNEL', workspaceId, channelId, userId: actor.userId });
    expect(streamingSignal?.aborted).toBe(true);
    await expect(reader.read()).rejects.toThrow();
    await request(app).get(content).expect(404);
    expect(reads).toBe(3);
  } finally {
    await reader.cancel().catch(() => {});
  }
});

it.each(['invalid', 'missing', 'unknown transfer'])(
  'reconciles a %s recording',
  async (failure) => {
    const coordinator = createOperationCoordinator();
    const runtime = await createRecordingRuntime({
      root: root!,
      database,
      coordinator,
      leaseMs: 60_000,
      queryMs: 4_000,
      processBytes: 1024,
      maxRecordingBytes: 1024,
      maxChunkBytes: 64,
      verifyStart: async () => undefined,
    });
    const id = () => new Types.ObjectId().toHexString();
    const start = {
      workspaceId: id(),
      channelId: id(),
      sessionId: id(),
      actorId: id(),
      epoch: randomUUID(),
      startRequestId: randomUUID(),
      reservedBytes: 64,
    };
    const attempt = await runtime.reserveRecording(start);
    const writer = await runtime.openRecordingSink(attempt);
    await runtime.captureReady(attempt, 0, new Date());
    await writer.write(Buffer.from('invalid media'));
    await runtime.stopRecording(attempt, 1);
    await writer.close();
    const { revision } = await runtime.handoffClosedRecording(attempt, 2);
    if (failure !== 'invalid') await unlink(join(root!, attempt.artifactRef));
    const operation = randomUUID();
    if (failure === 'unknown transfer') {
      await recordingCollections(database).recordings.updateOne(
        { _id: new Types.ObjectId(attempt.recordingId) },
        {
          $set: {
            commitOperationId: operation,
            transferBucket: 'recording-fixture',
            transferStarted: true,
          },
        },
      );
    }
    const finalizer = createRecordingFinalizer({
      database,
      coordinator,
      scratchRoot: root!,
      bucket: 'recording-fixture',
      maxBytes: 1024,
      deadlineMs: 4_000,
      queryMs: 4_000,
      verifyPublish: async () => undefined,
      async inspectMedia() {
        throw new InvalidRecordingMediaError('invalid media');
      },
      storage: {
        async put() {
          throw new Error('Unexpected upload');
        },
        async readTo() {
          throw new Error('Unexpected object read');
        },
      },
    });
    if (failure === 'unknown transfer') {
      expect(await finalizer.finalize(attempt, operation, revision)).toEqual({ status: 'PENDING' });
      const persisted = await recordingCollections(database).recordings.findOne({
        _id: new Types.ObjectId(attempt.recordingId),
      });
      expect(persisted).toMatchObject({ state: 'PROCESSING', transferStarted: true });
      const file = await recordingCollections(database).files.findOne({ _id: persisted!.fileId });
      expect(file).toMatchObject({ state: 'STAGED', reservedBytes: 64 });
      return;
    }
    const failed = { status: 'FAILED', cleanupPending: false };
    expect(await finalizer.finalize(attempt, operation, revision)).toEqual(failed);
    expect(await finalizer.finalize(attempt, operation, revision)).toEqual(failed);
    const { recordings, files } = recordingCollections(database);
    const persisted = await recordings.findOne({ _id: new Types.ObjectId(attempt.recordingId) });
    expect(persisted).toMatchObject({ state: 'FAILED' });
    const file = await files.findOne({ _id: persisted!.fileId });
    expect(file).toMatchObject({
      state: 'DELETE_PENDING',
      reservedBytes: 0,
      recordingArtifact: { temporary: { reservedBytes: 0 } },
    });
    await expect(readFile(join(root!, attempt.artifactRef))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      runtime.reserveRecording({ ...start, startRequestId: randomUUID() }),
    ).resolves.toMatchObject({ state: 'STARTING' });
  },
);

it('selects pending finalization ahead of hundreds of cleaned recordings', async () => {
  const db = database.connection.db!;
  const recordings = db.collection('recordings');
  const files = db.collection('files');
  const history = Array.from({ length: 500 }, () => ({
    _id: new Types.ObjectId(),
    fileId: new Types.ObjectId(),
    attemptId: randomUUID(),
    sessionId: new Types.ObjectId(),
    startedByUserId: new Types.ObjectId(),
    startRequestId: randomUUID(),
    generation: 1,
    state: 'READY',
  }));
  await recordings.insertMany(history);
  await files.insertMany(
    history.map((row) => ({
      _id: row.fileId,
      purpose: 'RECORDING',
      state: 'READY',
      binding: { recordingId: row._id, attemptId: row.attemptId, generation: row.generation },
      recordingArtifact: { temporary: { closedAt: new Date(), deletedAt: new Date() } },
    })),
  );
  const current = {
    _id: new Types.ObjectId(),
    fileId: new Types.ObjectId(),
    attemptId: randomUUID(),
    sessionId: new Types.ObjectId(),
    startedByUserId: new Types.ObjectId(),
    startRequestId: randomUUID(),
    generation: 1,
    state: 'PROCESSING',
    revision: 3,
  };
  await recordings.insertOne(current);
  const artifactRef = randomUUID();
  await files.insertOne({
    _id: current.fileId,
    purpose: 'RECORDING',
    state: 'STAGED',
    binding: { recordingId: current._id, attemptId: current.attemptId, generation: 1 },
    recordingArtifact: { temporary: { closedAt: new Date(), deletedAt: null, key: artifactRef } },
  });
  const batch = await findRecordingFinalizationWork(recordingCollections(database).files, 4000);
  expect(batch).toContainEqual(
    expect.objectContaining({
      artifactRef,
      recording: expect.objectContaining({ _id: current._id }),
    }),
  );
  expect(batch.some(({ _id }) => history.some((row) => row.fileId.equals(_id)))).toBe(false);
});
