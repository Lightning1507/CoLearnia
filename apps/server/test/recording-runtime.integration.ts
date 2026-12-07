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
