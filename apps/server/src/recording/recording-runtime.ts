import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Types, mongo } from 'mongoose';
import type { Database } from '../lib/database.js';
import { preflightIndexes } from '../lib/database-preflight.js';
import type { CoordinationContext, OperationCoordinator } from '../lib/operation-coordinator.js';
import { recordingCollections, recordingIndexes } from './recording-model.js';
import type { Recording, RecordingFile, RecordingIdentity } from './recording-model.js';
import {
  hasRecordingDiskBudget,
  openRecordingWriter,
  RecordingWriterError,
} from './recording-writer.js';

type Start = {
  workspaceId: string;
  channelId: string;
  sessionId: string;
  epoch: string;
  actorId: string;
  startRequestId: string;
  reservedBytes: number;
};

type Options = {
  database: Database;
  coordinator: OperationCoordinator;
  // M4 verifies the active session, host and epoch under the shared Workspace gate.
  verifyStart: (start: Start, held: CoordinationContext) => Promise<void>;
  root: string;
  processBytes: number;
  maxRecordingBytes: number;
  maxChunkBytes: number;
  leaseMs: number;
  queryMs: number;
  now?: () => number;
};

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const id = Types.ObjectId.createFromHexString;
const writableStates = ['STARTING', 'RECORDING'];
export class RecordingStartUncertainError extends Error {}

function fail(code: ConstructorParameters<typeof RecordingWriterError>[0]): never {
  throw new RecordingWriterError(code);
}

export async function createRecordingRuntime(options: Options) {
  const { database, coordinator, root, queryMs } = options;
  const now = options.now ?? Date.now;
  for (const value of [
    options.processBytes,
    options.maxRecordingBytes,
    options.maxChunkBytes,
    options.leaseMs,
    queryMs,
  ]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Invalid recording budget');
  }
  if (!isAbsolute(root)) throw new TypeError('Recording scratch must be an absolute private path');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new Error('Recording scratch must be a private directory');
  }
  if (!(await preflightIndexes(database.connection, recordingIndexes)).ready) {
    throw new Error('Recording index preflight failed');
  }

  const { recordings, files } = recordingCollections(database);
  const query = { timeoutMS: queryMs };
  let allocating = false;
  // Only this process can prove that its own claim never opened an FD or closed it.
  const writerProofs = new Map<string, { claimId: string; ioClosed: boolean }>();

  async function reconcileClosedWriter(identity: RecordingIdentity) {
    const proof = writerProofs.get(identity.artifactRef);
    if (!proof?.ioClosed) return;
    await files.updateOne(
      {
        ...locator(identity),
        state: 'STAGED',
        'recordingArtifact.temporary.writerClaimId': proof.claimId,
        'recordingArtifact.temporary.closedAt': null,
      },
      {
        $set: {
          'recordingArtifact.temporary.closedAt': new Date(now()),
          'recordingArtifact.temporary.byteSize': null,
        },
      },
      query,
    );
  }

  function locator(identity: RecordingIdentity) {
    if (!uuid.test(identity.artifactRef) || !uuid.test(identity.attemptId)) fail('STALE');
    return {
      'binding.recordingId': id(identity.recordingId),
      'binding.attemptId': identity.attemptId,
      'binding.generation': identity.generation,
      'recordingArtifact.temporary.key': identity.artifactRef,
      purpose: 'RECORDING' as const,
    };
  }

  async function findFile(identity: RecordingIdentity) {
    const file = await files.findOne(locator(identity), query);
    if (!file) fail('STALE');
    return file;
  }

  function recordingSelector(identity: RecordingIdentity) {
    return {
      _id: id(identity.recordingId),
      attemptId: identity.attemptId,
      generation: identity.generation,
    };
  }

  function describe(recording: Recording, file: RecordingFile) {
    return {
      recordingId: recording._id.toHexString(),
      attemptId: recording.attemptId,
      generation: recording.generation,
      artifactRef: file.recordingArtifact.temporary.key,
      leaseExpiresAt: file.recordingArtifact.temporary.leaseExpiresAt,
      revision: recording.revision,
      state: recording.state,
    };
  }

  async function reserveRecording(start: Start) {
    if (!uuid.test(start.epoch) || !uuid.test(start.startRequestId)) fail('STALE');
    if (
      !Number.isSafeInteger(start.reservedBytes) ||
      start.reservedBytes <= 0 ||
      start.reservedBytes > options.maxRecordingBytes
    )
      fail('CAPACITY');
    const key = {
      sessionId: id(start.sessionId),
      startedByUserId: id(start.actorId),
      startRequestId: start.startRequestId,
    };
    const workspaceId = id(start.workspaceId);
    const channelId = id(start.channelId);
    const hash = createHash('sha256')
      .update(JSON.stringify([workspaceId, channelId, start.epoch, start.reservedBytes]))
      .digest('hex');

    return coordinator
      .run(
        { userId: key.startedByUserId.toHexString(), workspaceId: workspaceId.toHexString() },
        async (held) => {
          await options.verifyStart(start, held);
          const old = await recordings.findOne(key, query);
          if (old) {
            if (old.startPayloadHash !== hash) fail('STALE');
            const file = await files.findOne({ _id: old.fileId, purpose: 'RECORDING' }, query);
            if (!file) fail('STALE');
            return describe(old, file);
          }
          if (allocating) fail('BUSY');
          allocating = true;
          try {
            const used = await files
              .aggregate<{ bytes: number }>(
                [
                  {
                    $match: { purpose: 'RECORDING', 'recordingArtifact.temporary.deletedAt': null },
                  },
                  {
                    $group: {
                      _id: null,
                      bytes: { $sum: '$recordingArtifact.temporary.reservedBytes' },
                    },
                  },
                ],
                query,
              )
              .next();
            if (
              (used?.bytes ?? 0) > options.processBytes - start.reservedBytes ||
              !(await hasRecordingDiskBudget(root, start.reservedBytes))
            )
              fail('CAPACITY');

            const at = new Date(now());
            const leaseExpiresAt = new Date(at.getTime() + options.leaseMs);
            const recordingId = new Types.ObjectId();
            const fileId = new Types.ObjectId();
            const attemptId = randomUUID();
            const generation = 1;
            const recording: Recording = {
              ...key,
              _id: recordingId,
              workspaceId,
              channelId,
              epoch: start.epoch,
              startPayloadHash: hash,
              attemptId,
              generation,
              fileId,
              state: 'STARTING',
              revision: 0,
              createdAt: at,
              updatedAt: at,
              writerClaimedAt: null,
              captureStartedAt: null,
              captureDeadlineAt: null,
              inputStoppedAt: null,
            };
            const file: RecordingFile = {
              _id: fileId,
              workspaceId,
              purpose: 'RECORDING',
              state: 'STAGED',
              binding: { recordingId, attemptId, generation },
              storageKey: 'recordings/' + fileId.toHexString(),
              mimeType: null,
              byteSize: null,
              reservedBytes: start.reservedBytes,
              expiresAt: leaseExpiresAt,
              cleanupAfter: null,
              createdAt: at,
              updatedAt: at,
              recordingArtifact: {
                temporary: {
                  key: randomUUID(),
                  reservedBytes: start.reservedBytes,
                  byteSize: null,
                  leaseExpiresAt,
                  writerClaimedAt: null,
                  closedAt: null,
                  deletedAt: null,
                },
              },
            };
            await options.verifyStart(start, held);
            await database.transaction(async (session) => {
              if (
                await recordings.findOne(
                  {
                    sessionId: key.sessionId,
                    state: { $in: ['STARTING', 'RECORDING', 'STOPPING', 'PROCESSING'] },
                  },
                  { ...query, session },
                )
              ) {
                fail('BUSY');
              }
              await recordings.insertOne(recording, { ...query, session });
              await files.insertOne(file, { ...query, session });
            });
            return describe(recording, file);
          } finally {
            allocating = false;
          }
        },
      )
      .catch((error: unknown) => {
        if (
          error instanceof mongo.MongoError &&
          error.hasErrorLabel('UnknownTransactionCommitResult')
        )
          throw new RecordingStartUncertainError('Recording Start requires read-back');
        if (error instanceof mongo.MongoServerError && error.code === 11000) fail('BUSY');
        throw error;
      });
  }

  async function openRecordingSink(identity: RecordingIdentity) {
    const file = await findFile(identity);
    if (writerProofs.has(identity.artifactRef)) fail('STALE');
    const proof = { claimId: randomUUID(), ioClosed: false };
    writerProofs.set(identity.artifactRef, proof);
    const at = new Date(now());
    const filter = locator(identity);
    try {
      await database.transaction(async (session) => {
        const recordingClaim = await recordings.updateOne(
          { ...recordingSelector(identity), state: 'STARTING', writerClaimedAt: null },
          { $set: { writerClaimedAt: at } },
          { ...query, session },
        );
        if (recordingClaim.modifiedCount !== 1) fail('STALE');
        const claimed = await files.updateOne(
          {
            ...filter,
            state: 'STAGED',
            'recordingArtifact.temporary.writerClaimedAt': null,
            'recordingArtifact.temporary.deletedAt': null,
            'recordingArtifact.temporary.leaseExpiresAt': { $gt: at },
          },
          {
            $set: {
              'recordingArtifact.temporary.writerClaimedAt': at,
              'recordingArtifact.temporary.writerClaimId': proof.claimId,
            },
          },
          { ...query, session },
        );
        if (claimed.modifiedCount !== 1) fail('STALE');
      });
    } catch (error) {
      // Awaited transaction settled; this invocation has never attempted open().
      proof.ioClosed = true;
      await reconcileClosedWriter(identity).catch(() => {});
      throw error;
    }
    let writer: Awaited<ReturnType<typeof openRecordingWriter>>;
    try {
      writer = await openRecordingWriter({
        path: join(root, identity.artifactRef),
        reservedBytes: file.recordingArtifact.temporary.reservedBytes,
        maxChunkBytes: options.maxChunkBytes,
        leaseExpiresAt: file.recordingArtifact.temporary.leaseExpiresAt.getTime(),
        now,
        async onClosed(bytes, complete) {
          // openRecordingWriter invokes this only after file.close() succeeds.
          proof.ioClosed = true;
          await files.updateOne(
            {
              ...filter,
              state: 'STAGED',
              'recordingArtifact.temporary.writerClaimedAt': at,
              'recordingArtifact.temporary.writerClaimId': proof.claimId,
              'recordingArtifact.temporary.closedAt': null,
            },
            {
              $set: {
                'recordingArtifact.temporary.closedAt': new Date(now()),
                'recordingArtifact.temporary.byteSize': complete ? bytes : null,
              },
            },
            query,
          );
          writerProofs.delete(identity.artifactRef);
        },
      });
    } catch (error) {
      proof.ioClosed = true; // open() rejected: no FD was returned.
      await reconcileClosedWriter(identity).catch(() => {});
      throw error;
    }
    try {
      if (
        !(await recordings.findOne({ ...recordingSelector(identity), state: 'STARTING' }, query))
      ) {
        fail('STALE');
      }
      return writer;
    } catch (error) {
      await writer.cancel();
      throw error;
    }
  }

  async function captureReady(
    identity: RecordingIdentity,
    revision: number,
    captureStartedAt: Date,
  ) {
    const file = await findFile(identity);
    const at = now();
    if (
      file.recordingArtifact.temporary.closedAt ||
      !file.recordingArtifact.temporary.writerClaimedAt ||
      file.recordingArtifact.temporary.leaseExpiresAt.getTime() <= at ||
      !Number.isFinite(captureStartedAt.getTime()) ||
      captureStartedAt.getTime() > at
    )
      fail('STALE');
    const result = await recordings.updateOne(
      {
        ...recordingSelector(identity),
        state: 'STARTING',
        revision,
      },
      {
        $inc: { revision: 1 },
        $set: {
          state: 'RECORDING',
          captureStartedAt,
          captureDeadlineAt: new Date(captureStartedAt.getTime() + 10_800_000),
          updatedAt: new Date(at),
        },
      },
      query,
    );
    if (result.modifiedCount !== 1) fail('STALE');
  }

  async function stopRecording(
    identity: RecordingIdentity,
    revision: number,
    inputStoppedAt?: Date,
  ) {
    await findFile(identity);
    if (
      inputStoppedAt &&
      (!Number.isFinite(inputStoppedAt.getTime()) || inputStoppedAt.getTime() > now())
    )
      fail('STALE');
    const result = await recordings.updateOne(
      {
        ...recordingSelector(identity),
        state: { $in: writableStates as Recording['state'][] },
        revision,
      },
      {
        $inc: { revision: 1 },
        $set: {
          state: 'STOPPING',
          updatedAt: new Date(now()),
          ...(inputStoppedAt && { inputStoppedAt }),
        },
      },
      query,
    );
    if (result.modifiedCount !== 1) fail('STALE');
  }

  // Called only by the source owner after it has confirmed input is stopped.
  async function handoffClosedRecording(identity: RecordingIdentity, revision: number) {
    const file = await findFile(identity);
    const temp = file.recordingArtifact.temporary;
    if (file.state !== 'STAGED' || !temp.closedAt || !temp.byteSize || temp.deletedAt)
      fail('STALE');
    const at = new Date(now());
    const recording = await recordings.findOne(recordingSelector(identity), query);
    const result = await recordings.updateOne(
      {
        ...recordingSelector(identity),
        state: 'STOPPING',
        revision,
        captureStartedAt: { $ne: null },
      },
      {
        $inc: { revision: 1 },
        $set: {
          state: 'PROCESSING',
          inputStoppedAt: recording?.inputStoppedAt ?? at,
          updatedAt: at,
        },
      },
      query,
    );
    if (result.modifiedCount !== 1) fail('STALE');
    return { revision: revision + 1, bytes: temp.byteSize };
  }

  async function discardStoppedRecording(identity: RecordingIdentity, revision: number) {
    await reconcileClosedWriter(identity);
    const file = await findFile(identity);
    const filter = locator(identity);
    const temp = file.recordingArtifact.temporary;
    if (temp.writerClaimedAt && !temp.closedAt) fail('BUSY');
    await database.transaction(async (session) => {
      const result = await recordings.updateOne(
        {
          ...recordingSelector(identity),
          state: 'STOPPING',
          revision,
        },
        {
          $inc: { revision: 1 },
          $set: {
            state: 'FAILED',
            finalizationFailure: 'CAPTURE_FAILED',
            commitOperationId: randomUUID(),
            updatedAt: new Date(now()),
          },
        },
        { ...query, session },
      );
      if (result.modifiedCount !== 1) fail('STALE');
      const fenced = await files.updateOne(
        {
          ...filter,
          state: 'STAGED',
          'recordingArtifact.temporary.writerClaimedAt': temp.writerClaimedAt,
          'recordingArtifact.temporary.closedAt': temp.closedAt,
        },
        {
          $set: {
            state: 'DELETE_PENDING',
            cleanupAfter: new Date(now()),
            'recordingArtifact.temporary.closedAt': temp.closedAt ?? new Date(now()),
          },
        },
        { ...query, session },
      );
      if (fenced.modifiedCount !== 1) fail('STALE');
    });
    await cleanDiscardedRecording(identity);
    writerProofs.delete(identity.artifactRef);
  }

  async function cleanDiscardedRecording(identity: RecordingIdentity) {
    const file = await findFile(identity);
    if (file.state !== 'DELETE_PENDING') fail('STALE');
    if (file.recordingArtifact.temporary.deletedAt) return;
    await unlink(join(root, identity.artifactRef)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    await files.updateOne(
      { ...locator(identity), state: 'DELETE_PENDING' },
      {
        $set: {
          reservedBytes: 0,
          'recordingArtifact.temporary.reservedBytes': 0,
          'recordingArtifact.temporary.deletedAt': new Date(now()),
        },
      },
      query,
    );
  }

  return {
    // Service-only resolution of an already accepted operation, never a new grant.
    async resolveReservation(start: Start) {
      const recording = await recordings.findOne(
        {
          sessionId: id(start.sessionId),
          epoch: start.epoch,
          startedByUserId: id(start.actorId),
          startRequestId: start.startRequestId,
          workspaceId: id(start.workspaceId),
          channelId: id(start.channelId),
        },
        { ...query, readConcern: { level: 'majority' } },
      );
      if (!recording) return null;
      const file = await files.findOne(
        {
          _id: recording.fileId,
          purpose: 'RECORDING',
          'binding.recordingId': recording._id,
          'binding.attemptId': recording.attemptId,
          'binding.generation': recording.generation,
        },
        query,
      );
      if (!file || file.recordingArtifact.temporary.reservedBytes !== start.reservedBytes)
        fail('STALE');
      return {
        ...describe(recording, file),
        writerClaimed: !!file.recordingArtifact.temporary.writerClaimedAt,
      };
    },
    reserveRecording,
    openRecordingSink,
    captureReady,
    stopRecording,
    handoffClosedRecording,
    discardStoppedRecording,
    cleanDiscardedRecording,
  };
}
