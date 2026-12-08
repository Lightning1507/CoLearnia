import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Writable } from 'node:stream';
import { Types } from 'mongoose';
import type { Database } from '../lib/database.js';
import type { CoordinationContext, OperationCoordinator } from '../lib/operation-coordinator.js';
import { ObjectStorageError } from '../object-storage/r2-storage.js';
import type { createR2Storage } from '../object-storage/r2-storage.js';
import { recordingCollections } from './recording-model.js';
import type {
  Recording,
  RecordingFile,
  RecordingIdentity,
  RecordingMedia,
  RecordingReceipt,
} from './recording-model.js';

import { InvalidRecordingMediaError } from './recording-media.js';

type Outcome =
  | { status: 'FAILED'; cleanupPending: boolean }
  | { status: 'PENDING' }
  | { status: 'READY'; receipt: RecordingReceipt; cleanupPending: boolean };

type Options = {
  database: Database;
  coordinator: OperationCoordinator;
  storage: Pick<ReturnType<typeof createR2Storage>, 'put' | 'readTo'>;
  verifyPublish: (recording: Recording, held: CoordinationContext) => Promise<void>;
  inspectMedia: (path: string, signal: AbortSignal) => Promise<RecordingMedia>;
  scratchRoot: string;
  bucket: string;
  deadlineMs: number;
  signal?: AbortSignal;
  queryMs: number;
  maxBytes: number;
};

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;

export function createRecordingFinalizer(options: Options) {
  const { database, coordinator, storage } = options;
  if (
    !options.bucket ||
    !isAbsolute(options.scratchRoot) ||
    !Number.isSafeInteger(options.maxBytes) ||
    options.maxBytes <= 0 ||
    options.maxBytes > 5_000_000_000 ||
    !Number.isSafeInteger(options.deadlineMs) ||
    options.deadlineMs <= 0 ||
    !Number.isSafeInteger(options.queryMs) ||
    options.queryMs <= 0
  ) {
    throw new TypeError('Invalid recording transfer limits');
  }
  const { recordings, files } = recordingCollections(database);
  const query = { timeoutMS: options.queryMs };
  let active = false;

  async function matchesObject(key: string, bytes: number, digest: string, signal: AbortSignal) {
    const hash = createHash('sha256');
    let count = 0;
    try {
      await storage.readTo(
        key,
        new Writable({
          write(chunk: Buffer, _encoding, done) {
            count += chunk.byteLength;
            if (count > bytes) {
              done(new Error('Recording object exceeds expected size'));
              return;
            }
            hash.update(chunk);
            done();
          },
        }),
        signal,
      );
    } catch (error) {
      if (error instanceof ObjectStorageError && error.code === 'NOT_FOUND') return false;
      throw error;
    }
    if (count !== bytes || hash.digest('hex') !== digest) {
      throw new Error('Recording object differs from the verified artifact');
    }
    return true;
  }

  async function prepare(identity: RecordingIdentity, operationId: string, revision: number) {
    const selector = {
      _id: Types.ObjectId.createFromHexString(identity.recordingId),
      attemptId: identity.attemptId,
      generation: identity.generation,
    };
    const initial = await recordings.findOne(selector, query);
    if (!initial) throw new Error('Stale recording attempt');
    const scope = { workspaceId: initial.workspaceId.toHexString() };
    return coordinator.run(scope, async (held) => {
      const recording = await recordings.findOne(selector, query);
      if (!recording) throw new Error('Stale recording attempt');
      const file = await files.findOne(
        {
          _id: recording.fileId,
          purpose: 'RECORDING',
          'binding.recordingId': recording._id,
          'binding.attemptId': identity.attemptId,
          'binding.generation': identity.generation,
          'recordingArtifact.temporary.key': identity.artifactRef,
        },
        query,
      );
      if (!file) throw new Error('Stale recording artifact');
      if (
        recording.state === 'FAILED' &&
        recording.finalizationFailure &&
        recording.commitOperationId === operationId &&
        file.state === 'DELETE_PENDING'
      ) {
        return { selector, scope, recording, file };
      }
      await options.verifyPublish(recording, held);
      if (
        recording.storedReceipt?.operationId === operationId &&
        recording.state === 'READY' &&
        file.storageBucket === options.bucket &&
        file.state === 'READY'
      ) {
        return { selector, scope, recording, file, receipt: recording.storedReceipt };
      }
      if (
        recording.state !== 'PROCESSING' ||
        file.state !== 'STAGED' ||
        !recording.inputStoppedAt ||
        !file.recordingArtifact.temporary.closedAt ||
        !file.recordingArtifact.temporary.byteSize ||
        file.recordingArtifact.temporary.deletedAt ||
        (recording.commitOperationId
          ? recording.commitOperationId !== operationId ||
            recording.transferBucket !== options.bucket
          : recording.revision !== revision)
      ) {
        throw new Error('Stale or conflicting recording transfer');
      }
      if (!recording.commitOperationId) {
        const result = await recordings.updateOne(
          { ...selector, state: 'PROCESSING', revision, commitOperationId: { $exists: false } },
          {
            $set: {
              commitOperationId: operationId,
              transferBucket: options.bucket,
              transferStarted: false,
              updatedAt: new Date(),
            },
            $inc: { revision: 1 },
          },
          query,
        );
        if (result.modifiedCount !== 1) throw new Error('Recording transfer changed');
        recording.revision++;
        recording.transferStarted = false;
      }
      return { selector, scope, recording, file };
    });
  }

  async function releaseTemporary(
    file: RecordingFile,
    path: string,
    digest: string,
    signal: AbortSignal,
  ) {
    const temp = file.recordingArtifact.temporary;
    if (temp.deletedAt) return false;
    if (!temp.byteSize) return true;
    try {
      if (!(await matchesObject(file.storageKey, temp.byteSize, digest, signal))) return true;
      await unlink(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await files.updateOne(
        {
          _id: file._id,
          purpose: 'RECORDING',
          state: 'READY',
          'binding.attemptId': file.binding.attemptId,
          'binding.generation': file.binding.generation,
          'recordingArtifact.temporary.key': temp.key,
          'recordingArtifact.temporary.deletedAt': null,
        },
        {
          $set: {
            'recordingArtifact.temporary.deletedAt': new Date(),
            'recordingArtifact.temporary.reservedBytes': 0,
          },
        },
        query,
      );
      return false;
    } catch {
      return true;
    }
  }

  async function cleanupFailed(file: RecordingFile, path: string) {
    if (file.recordingArtifact.temporary.deletedAt) return false;
    try {
      await unlink(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      await files.updateOne(
        {
          _id: file._id,
          purpose: 'RECORDING',
          state: 'DELETE_PENDING',
          binding: file.binding,
          'recordingArtifact.temporary.key': file.recordingArtifact.temporary.key,
          'recordingArtifact.temporary.deletedAt': null,
        },
        {
          $set: {
            reservedBytes: 0,
            'recordingArtifact.temporary.reservedBytes': 0,
            'recordingArtifact.temporary.deletedAt': new Date(),
          },
        },
        query,
      );
      return false;
    } catch {
      return true;
    }
  }

  async function requireScratchArtifact<T>(work: () => Promise<T>) {
    try {
      return await work();
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException)?.code === 'ENOENT' &&
        (await lstat(options.scratchRoot)).isDirectory()
      ) {
        throw new InvalidRecordingMediaError('Closed recording artifact is missing', {
          cause: error,
        });
      }
      throw error;
    }
  }

  async function finalize(
    identity: RecordingIdentity,
    operationId: string,
    revision: number,
  ): Promise<Outcome> {
    if (
      !uuid.test(identity.artifactRef) ||
      !uuid.test(identity.attemptId) ||
      !uuid.test(operationId)
    ) {
      throw new Error('Invalid recording operation');
    }
    if (active) return { status: 'PENDING' };
    active = true;
    try {
      const context = await prepare(identity, operationId, revision);
      const { selector, scope, recording, file, receipt: existingReceipt } = context;
      const path = join(options.scratchRoot, identity.artifactRef);
      const timeout = AbortSignal.timeout(options.deadlineMs);
      const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
      if (recording.state === 'FAILED') {
        return { status: 'FAILED', cleanupPending: await cleanupFailed(file, path) };
      }
      if (existingReceipt && file.integrity) {
        return {
          status: 'READY',
          receipt: existingReceipt,
          cleanupPending: await releaseTemporary(file, path, file.integrity.digest, signal),
        };
      }
      const bytes = file.recordingArtifact.temporary.byteSize!;
      const operation = {
        ...selector,
        state: 'PROCESSING' as const,
        revision: recording.revision,
        commitOperationId: operationId,
      };
      let media: RecordingMedia;
      let digest: string;
      try {
        const stat = await requireScratchArtifact(() => lstat(path));
        if (!stat.isFile() || stat.size !== bytes || bytes > options.maxBytes) {
          throw new InvalidRecordingMediaError('Recording artifact size is invalid');
        }
        media = await options.inspectMedia(path, signal);
        digest = await requireScratchArtifact(async () => {
          const hash = createHash('sha256');
          for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
          return hash.digest('hex');
        });
      } catch (error) {
        if (
          !(error instanceof InvalidRecordingMediaError) ||
          signal.aborted ||
          recording.transferStarted !== false
        )
          return { status: 'PENDING' };
        try {
          await coordinator.run(scope, async () => {
            await database.transaction(async (session) => {
              const at = new Date();
              const failed = await recordings.updateOne(
                { ...operation, transferStarted: false },
                {
                  $set: { state: 'FAILED', finalizationFailure: 'INVALID_ARTIFACT', updatedAt: at },
                  $inc: { revision: 1 },
                },
                { ...query, session },
              );
              const discarded = await files.updateOne(
                {
                  _id: file._id,
                  purpose: 'RECORDING',
                  state: 'STAGED',
                  binding: file.binding,
                  'recordingArtifact.temporary.key': identity.artifactRef,
                },
                { $set: { state: 'DELETE_PENDING', cleanupAfter: at, updatedAt: at } },
                { ...query, session },
              );
              if (failed.modifiedCount !== 1 || discarded.modifiedCount !== 1) {
                throw new Error('Recording failure was superseded');
              }
            });
          });
        } catch {
          return { status: 'PENDING' };
        }
        return { status: 'FAILED', cleanupPending: await cleanupFailed(file, path) };
      }
      if (recording.transferStarted === false) {
        const marked = await recordings.updateOne(
          { ...operation, transferStarted: false },
          { $set: { transferStarted: true } },
          query,
        );
        if (marked.modifiedCount !== 1) return { status: 'PENDING' };
      }

      try {
        if (!(await matchesObject(file.storageKey, bytes, digest, signal))) {
          try {
            await storage.put(file.storageKey, createReadStream(path, { signal }), bytes, signal);
          } catch (error) {
            if (!(error instanceof ObjectStorageError)) throw error;
            // The object may have committed even though the client lost the response.
          }
          if (!(await matchesObject(file.storageKey, bytes, digest, signal)))
            return { status: 'PENDING' };
        }
      } catch (error) {
        if (error instanceof ObjectStorageError || signal.aborted) return { status: 'PENDING' };
        throw error;
      }

      const at = new Date();
      const receipt = {
        receiptId: randomUUID(),
        operationId,
        attemptId: identity.attemptId,
        generation: identity.generation,
        fileId: file._id,
        committedAt: at,
      };
      try {
        await coordinator.run(scope, async (held) => {
          signal.throwIfAborted();
          await options.verifyPublish(recording, held);
          signal.throwIfAborted();
          await database.transaction(async (session) => {
            const recorded = await recordings.updateOne(
              {
                ...selector,
                state: 'PROCESSING',
                revision: recording.revision,
                commitOperationId: operationId,
              },
              {
                $set: { state: 'READY', readyAt: at, updatedAt: at, storedReceipt: receipt },
                $inc: { revision: 1 },
              },
              { ...query, session },
            );
            if (recorded.modifiedCount !== 1) throw new Error('Recording transfer was superseded');
            const saved = await files.updateOne(
              {
                _id: file._id,
                purpose: 'RECORDING',
                state: 'STAGED',
                'binding.attemptId': identity.attemptId,
                'binding.generation': identity.generation,
                'recordingArtifact.temporary.key': identity.artifactRef,
              },
              {
                $set: {
                  state: 'READY',
                  storageBucket: options.bucket,
                  byteSize: bytes,
                  mimeType: 'video/mp4',
                  media,
                  integrity: { algorithm: 'SHA256', digest },
                  expiresAt: null,
                  reservedBytes: 0,
                  updatedAt: at,
                },
              },
              { ...query, session },
            );
            if (saved.modifiedCount !== 1) throw new Error('Recording file binding was superseded');
          });
        });
      } catch {
        // Retain the temp and the destination until an authorized retry can read the result.
        return { status: 'PENDING' };
      }
      return {
        status: 'READY',
        receipt,
        cleanupPending: await releaseTemporary(file, path, digest, signal),
      };
    } finally {
      active = false;
    }
  }

  return { finalize };
}
