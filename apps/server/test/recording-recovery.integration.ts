import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import type { LiveContext } from '@colearnia/contracts';
import { createMainRecorder } from '../src/recording/main-recorder.js';
import { recordingReadModel } from '../src/recording/recording-admission.js';
import type { openRecordingHelper } from '../src/recording/recording-helper.js';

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

it.each(['captureReady', 'writerClaim', 'openFile'] as const)(
  'releases the real writer quota after startup failure at %s',
  async (fault) => {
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
    const sessionId = id(),
      epoch = randomUUID();
    const context = {
      auth: { userId: id() },
      access: { workspaceId: id(), channelId: id() },
    } as LiveContext;
    const read = recordingReadModel(database, 4000);
    const stop = vi.fn(store.stopRecording);
    const helper = vi.fn(() => ({
      ready: Promise.resolve(new Date()),
      add: async () => ({ rtpPort: 1, rtcpPort: 2 }),
      remove: async () => {},
      cut: async () => {},
      drain: async () => {},
      kill: async () => {},
    }));
    let claimProbe: ReturnType<typeof vi.spyOn> | undefined;
    // Real Mongo/writer; helper and actor ports are deliberately fake in this case.
    const recorder = createMainRecorder({
      store: {
        ...store,
        stopRecording: stop,
        async openRecordingSink(identity) {
          if (fault === 'writerClaim') {
            const transaction = database.transaction.bind(database);
            claimProbe = vi.spyOn(database, 'transaction').mockImplementationOnce(async (body) => {
              await transaction(body);
              const error = new mongo.MongoNetworkError('Injected lost writer claim ACK');
              error.addErrorLabel('UnknownTransactionCommitResult');
              throw error;
            });
          }
          if (fault === 'openFile')
            await writeFile(join(root, identity.artifactRef), 'occupied test file');
          return store.openRecordingSink(identity);
        },
        async captureReady(...args) {
          await store.captureReady(...args);
          throw new Error('Injected lost capture-ready ACK after DB update');
        },
      },
      ...read,
      python: '/unused',
      script: '/unused',
      reservedBytes: 1024,
      sourceLimit: 16,
      authorize: async () => context,
      snapshot: async () => {
        throw new Error('Not used');
      },
      ready: () => true,
      report: () => {},
      helper: helper as unknown as typeof openRecordingHelper,
    });
    try {
      await recorder.command('fixture', {
        action: 'START',
        requestId: randomUUID(),
        sessionId,
        epoch,
        callGeneration: 1,
        expectedPolicyRevision: 0,
      });
      await expect
        .poll(() => read.status(sessionId, epoch), { timeout: 5000 })
        .toMatchObject({
          state: 'FAILED',
          revision: fault === 'captureReady' ? 3 : 2,
          cleanupPending: false,
        });
      if (fault === 'captureReady') expect(stop.mock.calls.map((args) => args[1])).toEqual([0, 1]);
      else expect(helper).not.toHaveBeenCalled();
      expect(await read.processBusy()).toBe(false);
      const next = await store.reserveRecording({
        workspaceId: context.access.workspaceId,
        channelId: context.access.channelId,
        actorId: context.auth.userId,
        sessionId,
        epoch,
        startRequestId: randomUUID(),
        reservedBytes: 1024,
      });
      expect(next.state).toBe('STARTING');
      await store.stopRecording(next, 0);
      await store.discardStoppedRecording(next, 1);
      expect(
        await recordingCollections(database).files.findOne({ purpose: 'RECORDING' }),
      ).toMatchObject({
        reservedBytes: 0,
        recordingArtifact: { temporary: { deletedAt: expect.any(Date) } },
      });
    } finally {
      claimProbe?.mockRestore();
      await recorder.close();
    }
  },
);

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
