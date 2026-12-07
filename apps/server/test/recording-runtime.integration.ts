import { InvalidRecordingMediaError } from '../src/recording/recording-media.js';
import { createRecordingFinalizer } from '../src/recording/recording-finalizer.js';
import { ObjectStorageError } from '../src/object-storage/r2-storage.js';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Types } from 'mongoose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import { recordingCollections, recordingIndexes } from '../src/recording/recording-model.js';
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
  for (const { collection, key, ...options } of recordingIndexes) {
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
});

it('fails invalid closed media and releases the session and scratch reservation', async () => {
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
  const operation = randomUUID();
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
});
