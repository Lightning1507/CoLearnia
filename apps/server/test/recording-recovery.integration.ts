import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Types, mongo } from 'mongoose';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import { recordingCollections, recordingIndexes } from '../src/recording/recording-model.js';
import { createRecordingRuntime } from '../src/recording/recording-runtime.js';
import { RecordingStartUncertainError } from '../src/recording/recording-runtime.js';
import { recoverAbandonedCaptures } from '../src/recording/recording-recovery.js';
import { createRecordingFinalizer } from '../src/recording/recording-finalizer.js';
import {
  recordingFinalizationIndex,
  findRecordingFinalizationWork,
} from '../src/recording/recording-finalization-worker.js';
import { testReplicaUri } from './replica-uri.js';

const name = 'colearnia_test_rec_recovery_' + randomUUID().replaceAll('-', '');
const database = createDatabase(testReplicaUri(name));
const coordinator = createOperationCoordinator();
let root: string;
let owns = false;
beforeAll(async () => {
  await database.connect();
  expect(database.connection.name).toBe(name);
  owns = true;
  root = await mkdtemp(join(tmpdir(), 'scrum123-recovery-'));
  for (const { collection, key, ...options } of [...recordingIndexes, recordingFinalizationIndex])
    await database.connection.db!.collection(collection).createIndex(key, options);
});
afterEach(async () => {
  const { recordings, files } = recordingCollections(database);
  await recordings.deleteMany({});
  await files.deleteMany({});
  await database.connection.db!.collection('liveSessions').deleteMany({});
});
afterAll(async () => {
  try {
    if (owns) await database.connection.dropDatabase();
  } finally {
    await database.close();
    if (root) await rm(root, { recursive: true });
  }
});

async function fixture() {
  const store = await createRecordingRuntime({
    database,
    coordinator,
    root,
    processBytes: 4096,
    maxRecordingBytes: 1024,
    maxChunkBytes: 64,
    leaseMs: 60_000,
    queryMs: 4000,
    verifyStart: async () => {},
  });
  const id = () => new Types.ObjectId().toHexString();
  const start = {
    workspaceId: id(),
    channelId: id(),
    sessionId: id(),
    actorId: id(),
    epoch: randomUUID(),
    startRequestId: randomUUID(),
    reservedBytes: 1024,
  };
  const identity = await store.reserveRecording(start);
  const writer = await store.openRecordingSink(identity);
  await writer.write(Buffer.from('media fixture'));
  await store.captureReady(identity, 0, new Date());
  return { store, start, identity, writer };
}

it('persists confirmed input cut separately from delayed writer close/handoff', async () => {
  const f = await fixture();
  const cut = new Date();
  await f.store.stopRecording(f.identity, 1, cut);
  const { recordings } = recordingCollections(database);
  expect(
    await recordings.findOne({ _id: new Types.ObjectId(f.identity.recordingId) }),
  ).toMatchObject({ state: 'STOPPING', inputStoppedAt: cut });
  await f.writer.close();
  await f.store.handoffClosedRecording(f.identity, 2);
  expect(
    await recordings.findOne({ _id: new Types.ObjectId(f.identity.recordingId) }),
  ).toMatchObject({ state: 'PROCESSING', inputStoppedAt: cut });
});

it('keeps the process slot across sessions until temporary cleanup is confirmed', async () => {
  const f = await fixture();
  await expect(
    f.store.reserveRecording({
      ...f.start,
      sessionId: new Types.ObjectId().toHexString(),
      startRequestId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: 'BUSY' });
  await f.store.stopRecording(f.identity, 1, new Date());
  await f.writer.cancel();
  await f.store.discardStoppedRecording(f.identity, 2);
  await expect(
    f.store.reserveRecording({
      ...f.start,
      sessionId: new Types.ObjectId().toHexString(),
      startRequestId: randomUUID(),
    }),
  ).resolves.toMatchObject({ state: 'STARTING' });
});

it('resolves the same durable reservation when the transaction committed but its acknowledgement was lost', async () => {
  const store = await createRecordingRuntime({
    database,
    coordinator,
    root,
    processBytes: 4096,
    maxRecordingBytes: 1024,
    maxChunkBytes: 64,
    leaseMs: 60_000,
    queryMs: 4000,
    verifyStart: async () => {},
  });
  const id = () => new Types.ObjectId().toHexString();
  const start = {
    workspaceId: id(),
    channelId: id(),
    sessionId: id(),
    actorId: id(),
    epoch: randomUUID(),
    startRequestId: randomUUID(),
    reservedBytes: 1024,
  };
  const transaction = database.transaction.bind(database);
  const fault = vi
    .spyOn(database, 'transaction')
    .mockImplementationOnce(async (...args: Parameters<typeof transaction>) => {
      await transaction(...args);
      const error = new mongo.MongoNetworkError('Injected lost commit ACK');
      error.addErrorLabel('UnknownTransactionCommitResult');
      throw error;
    });
  try {
    await expect(store.reserveRecording(start)).rejects.toBeInstanceOf(
      RecordingStartUncertainError,
    );
  } finally {
    fault.mockRestore();
  }
  const resolved = await store.resolveReservation(start);
  expect(resolved).toMatchObject({ state: 'STARTING', revision: 0, writerClaimed: false });
  expect(await recordingCollections(database).recordings.countDocuments()).toBe(1);
  await store.stopRecording(resolved!, 0, new Date());
  await store.discardStoppedRecording(resolved!, 1);
  expect(
    await recordingCollections(database).files.findOne({ purpose: 'RECORDING' }),
  ).toMatchObject({
    recordingArtifact: { temporary: { deletedAt: expect.any(Date) } },
  });
});

it('fails a cold abandoned capture only after its session is durably ENDED, retaining cleanup work', async () => {
  const f = await fixture();
  // Simulate old writer FD closure, independently of any media/READY assertion.
  await f.writer.cancel();
  await expect(recoverAbandonedCaptures(database, coordinator, 4000)).rejects.toThrow('not proven');
  const { recordings, files } = recordingCollections(database);
  expect(
    await recordings.findOne({ _id: new Types.ObjectId(f.identity.recordingId) }),
  ).toMatchObject({ state: 'RECORDING' });
  await database.connection.db!.collection('liveSessions').insertOne({
    _id: new Types.ObjectId(f.start.sessionId),
    epoch: f.start.epoch,
    status: 'ENDED',
  });
  await recoverAbandonedCaptures(database, coordinator, 4000);
  const record = await recordings.findOne({ _id: new Types.ObjectId(f.identity.recordingId) });
  expect(record).toMatchObject({
    state: 'FAILED',
    finalizationFailure: 'CAPTURE_FAILED',
    commitOperationId: expect.any(String),
  });
  expect(await files.findOne({ _id: record!.fileId })).toMatchObject({
    state: 'DELETE_PENDING',
    recordingArtifact: { temporary: { deletedAt: null } },
  });
  expect(await findRecordingFinalizationWork(files, 4000)).toHaveLength(1);
  await recoverAbandonedCaptures(database, coordinator, 4000);
  expect(await recordings.findOne({ _id: record!._id })).toMatchObject({
    revision: record!.revision,
  });
  const unexpected = async (): Promise<never> => {
    throw new Error('No publish/storage IO for confirmed capture failure');
  };
  const finalizer = createRecordingFinalizer({
    database,
    coordinator,
    scratchRoot: root,
    bucket: 'isolated-fixture',
    maxBytes: 4096,
    deadlineMs: 4000,
    queryMs: 4000,
    inspectMedia: unexpected,
    verifyPublish: unexpected,
    storage: { put: unexpected, readTo: unexpected },
  });
  expect(
    await finalizer.finalize(f.identity, record!.commitOperationId!, record!.revision),
  ).toEqual({ status: 'FAILED', cleanupPending: false });
  expect(
    await finalizer.finalize(f.identity, record!.commitOperationId!, record!.revision),
  ).toEqual({ status: 'FAILED', cleanupPending: false });
  expect(await files.findOne({ _id: record!.fileId })).toMatchObject({
    reservedBytes: 0,
    recordingArtifact: { temporary: { deletedAt: expect.any(Date) } },
  });
});
