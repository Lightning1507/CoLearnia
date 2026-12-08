import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { Types } from 'mongoose';
import type { IncomingMessage } from 'node:http';
import type {
  BoardFrameCommand,
  BoardFramePort,
  BoardFrameConfig,
  BoardFrozenFrame,
  BoardIntent,
  LiveContext,
  BoardFrameResume,
  SessionCleanupRequest,
} from '@colearnia/contracts';
import { matchesBoardFrameAck } from '@colearnia/contracts';
import type { BoardFrameAck } from '@colearnia/contracts';
import type { Database } from '../lib/database.js';
import type { createR2Storage } from '../object-storage/r2-storage.js';
import type { UploadBudget } from './upload-config.js';
import { inspectUpload, spoolUpload } from './upload-content.js';
import { UploadError } from './upload-error.js';
import { resolveBoardFrameRetirement } from './board-frame-retirement.js';
import { createDownloadRegistry } from './download-registry.js';

type Allocation = Pick<BoardFrameCommand, 'context' | 'owner' | 'intentId' | 'frameId'>;
export type FrameFile = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  purpose: 'FRAME';
  scope: { sessionId: Types.ObjectId; epoch: string; groupId: string };
  state: 'STAGED' | 'READY' | 'DELETE_PENDING';
  objectState: 'NONE' | 'WRITING' | 'STORED';
  storageBucket: string;
  storageKey: string;
  reservedBytes: number;
  byteSize: number;
  expectedBytes?: number;
  sha256?: string;
  dimensions?: { width: number; height: number };
  cleanupAfter: Date | null;
  boardFrame: {
    releaseOperationId: string;
    publishedAt?: Date;
    allocation: Allocation;
    intent: Extract<BoardFrameCommand, { kind: 'INTENT' }>;
    bind?: Extract<BoardFrameCommand, { kind: 'BIND' }>;
    retired?: Extract<BoardFrameCommand, { kind: 'RELEASE' | 'INVALIDATE' }>;
    references: string[];
  };
};
export const boardFrameIndexes = [
  {
    collection: 'files',
    name: 'uq_board_frame_intent',
    key: { 'boardFrame.allocation.intentId': 1 },
    unique: true,
    partialFilterExpression: {
      purpose: 'FRAME',
      'boardFrame.allocation.intentId': { $exists: true },
    },
  },
  {
    collection: 'files',
    name: 'ix_board_frame_cleanup',
    key: { purpose: 1, storageBucket: 1, cleanupAfter: 1, _id: 1 },
  },
] as const;
export const boardFrameFileValidator = {
  $or: [
    { boardFrame: { $exists: false } },
    {
      $jsonSchema: {
        bsonType: 'object',
        required: [
          'purpose',
          'workspaceId',
          'scope',
          'state',
          'objectState',
          'storageBucket',
          'storageKey',
          'reservedBytes',
          'byteSize',
          'cleanupAfter',
          'boardFrame',
        ],
        properties: {
          purpose: { enum: ['FRAME'] },
          workspaceId: { bsonType: 'objectId' },
          state: { enum: ['STAGED', 'READY', 'DELETE_PENDING'] },
          objectState: { enum: ['NONE', 'WRITING', 'STORED'] },
          scope: {
            bsonType: 'object',
            required: ['sessionId', 'epoch', 'groupId'],
            properties: {
              sessionId: { bsonType: 'objectId' },
              epoch: { bsonType: 'string' },
              groupId: { bsonType: 'string' },
            },
          },
          storageBucket: { bsonType: 'string' },
          storageKey: { bsonType: 'string', pattern: '^board-frames/' },
          byteSize: { bsonType: ['int', 'long', 'double'], minimum: 0, maximum: 10 * 1024 * 1024 },
          reservedBytes: {
            bsonType: ['int', 'long', 'double'],
            minimum: 0,
            maximum: 10 * 1024 * 1024,
          },
          cleanupAfter: { bsonType: ['date', 'null'] },
          boardFrame: {
            bsonType: 'object',
            required: ['allocation', 'intent', 'references'],
            properties: {
              allocation: {
                bsonType: 'object',
                required: ['context', 'owner', 'intentId', 'frameId'],
              },
              intent: { bsonType: 'object' },
              bind: { bsonType: 'object' },
              retired: { bsonType: 'object' },
              references: {
                bsonType: 'array',
                uniqueItems: true,
                maxItems: 16,
                items: { bsonType: 'string' },
              },
            },
          },
        },
      },
    },
  ],
};

// Uses the same private R2 adapter, scratch parser and image inspector as chat
// uploads. FRAME has its own authority and durable workflow in the files collection.
export function createBoardFrameService(input: {
  database: Database;
  storage: Pick<
    ReturnType<typeof createR2Storage>,
    'put' | 'readTo' | 'delete' | 'matchesAttachment'
  >;
  bucket: string;
  budget: UploadBudget;
  config: BoardFrameConfig;
  ready(): boolean;
}) {
  const { config, budget } = input;
  const query = { timeoutMS: budget.queryMs, readConcern: { level: 'majority' as const } };
  const write = { timeoutMS: budget.queryMs, writeConcern: { w: 'majority' as const } };
  const files = () => {
    if (!input.database.isConnected() || !input.database.connection.db)
      throw new UploadError('DEPENDENCY_UNAVAILABLE');
    return input.database.connection.db.collection<FrameFile>('files');
  };
  const id = (value: string) => new Types.ObjectId(value);
  const active = new Set<string>();
  let operations = 0;
  let sweeping = false;
  let tombstoneCursor: Types.ObjectId | undefined;
  const pendingReleases = new Set<string>();
  const transfers = createDownloadRegistry(config.processInFlight, config.processInFlight);
  async function admitted<T>(work: () => Promise<T>) {
    if (!input.ready()) throw new UploadError('DEPENDENCY_UNAVAILABLE');
    if (operations >= config.processInFlight) throw new UploadError('SERVER_BUSY');
    operations++;
    try {
      return await work();
    } finally {
      operations--;
    }
  }
  async function row(fileId: string) {
    const file = await files().findOne(
      { _id: id(fileId), purpose: 'FRAME', storageBucket: input.bucket },
      query,
    );
    if (!file) throw new UploadError('NOT_FOUND');
    return file;
  }
  const allocationMatches = (command: BoardFrameCommand, file: FrameFile) => {
    const { context, owner, intentId, frameId } = command;
    if (!isDeepStrictEqual({ context, owner, intentId, frameId }, file.boardFrame.allocation))
      throw new UploadError('CONFLICT');
  };
  const rawPort: BoardFramePort = {
    async intent(command) {
      const file = await files().findOne(
        { 'boardFrame.allocation.intentId': command.intentId },
        query,
      );
      if (
        !file ||
        !isDeepStrictEqual(file.boardFrame.intent, command) ||
        file.state === 'DELETE_PENDING'
      )
        throw new UploadError('CONFLICT');
      return { status: 'completed', command };
    },
    async bind(command) {
      const file = await row(command.artifact.fileId);
      allocationMatches(command, file);
      if (file.boardFrame.bind) {
        if (!isDeepStrictEqual(file.boardFrame.bind, command) || file.state !== 'READY')
          throw new UploadError('CONFLICT');
        return { status: 'completed', command };
      }
      if (
        file.state !== 'STAGED' ||
        file.objectState !== 'STORED' ||
        !file.dimensions ||
        Date.parse(file.boardFrame.intent.expiresAt) <= Date.now()
      )
        throw new UploadError('CONFLICT');
      const result = await files().updateOne(
        {
          _id: file._id,
          state: 'STAGED',
          objectState: 'STORED',
          'boardFrame.bind': { $exists: false },
          cleanupAfter: { $gt: new Date() },
        },
        {
          $set: {
            state: 'READY',
            'boardFrame.bind': command,
            'boardFrame.references': [command.artifact.referenceId],
          },
        },
        write,
      );
      if (result.matchedCount !== 1) throw new UploadError('CONFLICT');
      return { status: 'completed', command };
    },
    async release(command) {
      return retire(command);
    },
    async invalidate(command) {
      return retire(command);
    },
  };
  function failure<C extends BoardFrameCommand>(command: C, error: unknown) {
    return error instanceof UploadError
      ? { status: 'rejected' as const, command, errorCode: error.code, retryable: false }
      : { status: 'pending' as const, command };
  }
  const port: BoardFramePort = {
    async intent(command) {
      try {
        return await rawPort.intent(command);
      } catch (error) {
        return failure(command, error);
      }
    },
    async bind(command) {
      try {
        return await rawPort.bind(command);
      } catch (error) {
        return failure(command, error);
      }
    },
    async release(command) {
      try {
        return await rawPort.release(command);
      } catch (error) {
        return failure(command, error);
      }
    },
    async invalidate(command) {
      try {
        return await rawPort.invalidate(command);
      } catch (error) {
        return failure(command, error);
      }
    },
  };
  function completed(command: BoardFrameCommand, ack: BoardFrameAck) {
    if (!matchesBoardFrameAck(command, ack)) throw new UploadError('CONFLICT');
    if (ack.status !== 'completed')
      throw new UploadError(ack.status === 'rejected' ? ack.errorCode : 'DEPENDENCY_UNAVAILABLE');
  }
  async function retire<C extends Extract<BoardFrameCommand, { kind: 'RELEASE' | 'INVALIDATE' }>>(
    command: C,
  ) {
    const file = command.artifact
      ? await row(command.artifact.fileId)
      : await files().findOne({ 'boardFrame.allocation.intentId': command.intentId }, query);
    if (!file) throw new UploadError('NOT_FOUND');
    allocationMatches(command, file);
    if (file.boardFrame.retired) {
      if (!isDeepStrictEqual(file.boardFrame.retired, command)) throw new UploadError('CONFLICT');
    } else {
      const decision = resolveBoardFrameRetirement(command, {
        ...file.boardFrame.allocation,
        ...(file.boardFrame.publishedAt && file.boardFrame.bind
          ? {
              phase: 'PUBLISHED' as const,
              artifact: file.boardFrame.bind.artifact,
              contextEnded: file.state === 'DELETE_PENDING',
            }
          : { phase: 'UNPUBLISHED' as const, artifact: file.boardFrame.bind?.artifact ?? null }),
      });
      if (decision.action === 'REJECT') throw new UploadError('CONFLICT');
      const references = file.boardFrame.references.filter(
        (ref) => ref !== command.artifact?.referenceId,
      );
      const retired = await files().updateOne(
        {
          _id: file._id,
          'boardFrame.retired': { $exists: false },
          'boardFrame.references': file.boardFrame.references,
        },
        {
          $set: {
            'boardFrame.retired': command,
            'boardFrame.references': references,
            ...(references.length ? {} : { state: 'DELETE_PENDING', cleanupAfter: new Date() }),
          },
        },
        write,
      );
      if (retired.matchedCount !== 1) throw new UploadError('CONFLICT');
    }
    return {
      status: 'completed' as const,
      command,
      permissionRevoked: true as const,
      pendingInvalidated: true as const,
      cleanupPending: file.objectState !== 'NONE' || file.boardFrame.references.length > 0,
    };
  }
  const describe = (file: FrameFile): BoardFrozenFrame => {
    if (!file.dimensions) throw new UploadError('CONFLICT');
    return {
      fileId: file._id.toHexString(),
      frameId: file.boardFrame.allocation.frameId,
      intentId: file.boardFrame.allocation.intentId,
      ownerParticipantId: file.boardFrame.allocation.owner.participantId,
      ...file.dimensions,
      mimeType: 'image/png',
    };
  };
  return {
    config,
    port,
    admitted,
    row,
    describe,
    register(context: LiveContext) {
      return transfers.register({
        actor: context.auth,
        workspaceId: context.access.workspaceId,
        channelId: context.access.channelId,
        runtime: {
          sessionId: context.sessionId,
          epoch: context.epoch,
          scope: context.scope,
          participantId: context.participantId,
          callGeneration: context.callGeneration,
          audienceEpoch: context.audienceEpoch,
          policyRevision: context.policyRevision,
        },
      });
    },
    fence: transfers.fence,
    async closeSessionResources(request: SessionCleanupRequest) {
      await transfers.closeSessionResources(request);
      const target = request.target;
      if (target.type === 'SCOPE' || !('callGeneration' in request)) return;
      const filter = {
        purpose: 'FRAME' as const,
        storageBucket: input.bucket,
        'scope.sessionId': id(request.sessionId),
        'scope.epoch': request.epoch,
        'boardFrame.allocation.owner.participantId': target.participantId,
        'boardFrame.allocation.owner.callGeneration': request.callGeneration,
        state: 'STAGED' as const,
        ...(target.type === 'PARTICIPANT_SCOPE' && {
          'boardFrame.allocation.owner.audienceEpoch': target.audienceEpoch,
          'scope.groupId': target.scope.type === 'GROUP' ? target.scope.groupId : '',
        }),
      };
      // Only the leaving actor's unpublished uploads, never the group-owned ref.
      await files().updateMany(
        filter,
        { $set: { state: 'DELETE_PENDING', cleanupAfter: new Date() } },
        write,
      );
    },
    async cleanupPending(request: SessionCleanupRequest) {
      const target = request.target;
      return Boolean(
        await files().findOne(
          {
            purpose: 'FRAME',
            storageBucket: input.bucket,
            'scope.sessionId': id(request.sessionId),
            'scope.epoch': request.epoch,
            state: 'DELETE_PENDING',
            objectState: { $ne: 'NONE' },
            ...(target.type === 'SCOPE'
              ? request.reason === 'SESSION_ENDED'
                ? {}
                : {
                    'scope.groupId': target.scope.type === 'GROUP' ? target.scope.groupId : '',
                  }
              : { 'boardFrame.allocation.owner.participantId': target.participantId }),
          },
          { ...query, projection: { _id: 1 } },
        ),
      );
    },
    stop: transfers.stop,
    async resumed(request: BoardFrameResume, context: LiveContext) {
      const file = await files().findOne(
        {
          purpose: 'FRAME',
          storageBucket: input.bucket,
          'boardFrame.allocation.frameId': request.frameId,
        },
        query,
      );
      return Boolean(
        file &&
        file.boardFrame.retired?.kind === 'RELEASE' &&
        context.scope.type === 'GROUP' &&
        context.scope.groupId === file.scope.groupId &&
        request.sessionId === context.sessionId &&
        request.epoch === context.epoch &&
        request.audienceEpoch === context.audienceEpoch &&
        request.callGeneration === context.callGeneration &&
        request.expectedPolicyRevision === context.policyRevision &&
        isDeepStrictEqual(request.payload.board, file.boardFrame.allocation.context),
      );
    },
    async verifyObject(file: FrameFile) {
      if (
        file.objectState !== 'STORED' ||
        file.byteSize < 1 ||
        !(await input.storage.matchesAttachment(
          file.storageKey,
          file._id.toHexString(),
          file.byteSize,
        ))
      )
        throw new UploadError('CONFLICT');
    },
    // Called under the existing Workspace authority gate, not an upload lock.
    async prepare(intent: BoardIntent, context: LiveContext) {
      if (pendingReleases.size >= 16) throw new UploadError('SERVER_BUSY');
      const prior = await files().findOne(
        { 'boardFrame.allocation.intentId': intent.intentId },
        query,
      );
      if (prior) {
        if (
          !isDeepStrictEqual(prior.boardFrame.allocation.context, intent.context) ||
          !isDeepStrictEqual(prior.boardFrame.allocation.owner, intent.owner) ||
          prior.state !== 'STAGED'
        )
          throw new UploadError('CONFLICT');
        return prior;
      }
      const usage = await files()
        .aggregate<{ total: number }>(
          [
            { $match: { workspaceId: id(context.access.workspaceId) } },
            {
              $group: {
                _id: null,
                total: {
                  $sum: {
                    $max: [{ $ifNull: ['$byteSize', 0] }, { $ifNull: ['$reservedBytes', 0] }],
                  },
                },
              },
            },
          ],
          query,
        )
        .next();
      if ((usage?.total ?? 0) + config.maxBytes > config.workspaceBytes)
        throw new UploadError('CONFLICT', 'Workspace không còn đủ quota frame.');
      const frameId = randomUUID();
      const allocation = {
        context: intent.context,
        owner: intent.owner,
        intentId: intent.intentId,
        frameId,
      };
      const command = {
        ...allocation,
        operationId: intent.operationId,
        kind: 'INTENT' as const,
        expiresAt: intent.expiresAt,
      };
      const file: FrameFile = {
        _id: new Types.ObjectId(),
        workspaceId: id(context.access.workspaceId),
        purpose: 'FRAME',
        scope: {
          sessionId: id(intent.context.sessionId),
          epoch: intent.context.epoch,
          groupId: intent.context.scope.groupId,
        },
        state: 'STAGED',
        objectState: 'NONE',
        storageBucket: input.bucket,
        storageKey: `board-frames/${frameId}`,
        reservedBytes: config.maxBytes,
        byteSize: 0,
        cleanupAfter: new Date(intent.expiresAt),
        boardFrame: {
          allocation,
          intent: command,
          references: [],
          releaseOperationId: randomUUID(),
        },
      };
      await files().insertOne(file, write);
      completed(command, await port.intent(command));
      return file;
    },
    async upload(
      file: FrameFile,
      req: IncomingMessage,
      byteSize: number,
      sha256: string,
      signal: AbortSignal,
      recheck: () => Promise<void>,
    ) {
      const fileId = file._id.toHexString();
      if (active.has(fileId)) throw new UploadError('SERVER_BUSY');
      if (byteSize > config.maxBytes) throw new UploadError('PAYLOAD_TOO_LARGE');
      if (file.objectState === 'STORED') {
        if (file.sha256 !== sha256 || file.byteSize !== byteSize) throw new UploadError('CONFLICT');
        await recheck();
        return describe(file);
      }
      active.add(fileId);
      const path = join(budget.scratchRoot, `upload-${fileId}`);
      try {
        if (file.objectState !== 'NONE') throw new UploadError('CONFLICT');
        await spoolUpload(req, path, byteSize, sha256, signal);
        const inspected = await inspectUpload(path, byteSize, config.maxPixels, signal);
        if (
          inspected.mimeType !== 'image/png' ||
          !inspected.dimensions ||
          inspected.dimensions.width > config.maxWidth ||
          inspected.dimensions.height > config.maxHeight
        )
          throw new UploadError('UNSUPPORTED_MEDIA_TYPE');
        await recheck();
        const claimed = await files().updateOne(
          { _id: file._id, state: 'STAGED', objectState: 'NONE' },
          { $set: { objectState: 'WRITING', expectedBytes: byteSize, sha256 } },
          write,
        );
        if (claimed.matchedCount !== 1) throw new UploadError('CONFLICT');
        await input.storage.put(file.storageKey, createReadStream(path), byteSize, signal, fileId);
        await recheck();
        signal.throwIfAborted();
        const completed = await files().updateOne(
          { _id: file._id, state: 'STAGED', objectState: 'WRITING' },
          { $set: { objectState: 'STORED', byteSize, dimensions: inspected.dimensions } },
          write,
        );
        if (completed.matchedCount !== 1) throw new UploadError('CONFLICT');
        return describe({ ...file, dimensions: inspected.dimensions });
      } catch (error) {
        // Keep ownership and object key durable even if the PUT outcome is
        // unknown. Deletion retries this exact allocation after admission closes.
        await files().updateOne(
          { _id: file._id, state: 'STAGED', 'boardFrame.bind': { $exists: false } },
          { $set: { state: 'DELETE_PENDING', cleanupAfter: new Date() } },
          write,
        );
        throw error;
      } finally {
        try {
          await unlink(path).catch((error: unknown) => {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
              throw error;
          });
        } finally {
          active.delete(fileId);
        }
      }
    },
    async bind(file: FrameFile) {
      const command = {
        ...file.boardFrame.allocation,
        operationId: file.boardFrame.allocation.frameId,
        kind: 'BIND' as const,
        artifact: {
          fileId: file._id.toHexString(),
          referenceId: file.boardFrame.allocation.frameId,
        },
      };
      // Confirm the private object before entering the short publication gate.
      completed(command, await port.bind(command));
      return describe(file);
    },
    async publish(file: FrameFile) {
      const result = await files().updateOne(
        {
          _id: file._id,
          state: 'READY',
          $or: [
            { 'boardFrame.publishedAt': { $type: 'date' } },
            { cleanupAfter: { $gt: new Date() } },
          ],
        },
        { $set: { 'boardFrame.publishedAt': new Date(), cleanupAfter: null } },
        write,
      );
      if (result.matchedCount !== 1) throw new UploadError('CONFLICT');
    },
    async release(file: FrameFile) {
      if (!file.boardFrame.bind) throw new UploadError('CONFLICT');
      const command = {
        ...file.boardFrame.allocation,
        operationId: file.boardFrame.releaseOperationId,
        kind: 'RELEASE' as const,
        artifact: file.boardFrame.bind.artifact,
      };
      const fileId = file._id.toHexString();
      if (!pendingReleases.has(fileId) && pendingReleases.size >= 16 + config.processInFlight)
        throw new UploadError('SERVER_BUSY');
      pendingReleases.add(fileId);
      if (file.boardFrame.publishedAt) completed(command, await port.release(command));
      else {
        const cancel = {
          ...command,
          kind: 'INVALIDATE' as const,
          target: 'UNPUBLISHED_INTENT' as const,
          reason: 'CANCELLED' as const,
        };
        completed(cancel, await port.invalidate(cancel));
      }
      pendingReleases.delete(fileId);
    },
    async read(file: FrameFile, signal: AbortSignal) {
      if (
        file.state !== 'READY' ||
        file.objectState !== 'STORED' ||
        !file.boardFrame.references.length
      )
        throw new UploadError('NOT_FOUND');
      const chunks: Buffer[] = [];
      let bytes = 0;
      await input.storage.readTo(
        file.storageKey,
        new Writable({
          write(chunk: Buffer, _encoding, callback) {
            bytes += chunk.length;
            if (bytes > config.maxBytes || bytes > file.byteSize)
              return callback(new UploadError('PAYLOAD_TOO_LARGE'));
            chunks.push(Buffer.from(chunk));
            callback();
          },
        }),
        signal,
      );
      if (bytes !== file.byteSize) throw new UploadError('DEPENDENCY_UNAVAILABLE');
      return Buffer.concat(chunks);
    },
    async sweep() {
      if (!input.ready() || sweeping) return;
      sweeping = true;
      try {
        for (const fileId of [...pendingReleases]) {
          const file = await row(fileId);
          await this.release(file);
        }
        const rows = await files()
          .find(
            {
              purpose: 'FRAME',
              storageBucket: input.bucket,
              'boardFrame.allocation.intentId': { $exists: true },
              cleanupAfter: { $lte: new Date() },
              $expr: { $eq: [{ $type: '$cleanupAfter' }, 'date'] },
            },
            { ...query, limit: 8 },
          )
          .toArray();
        for (const file of rows) {
          if (active.has(file._id.toHexString())) continue;
          if (
            file.objectState === 'WRITING' &&
            (!file.expectedBytes ||
              !(await input.storage.matchesAttachment(
                file.storageKey,
                file._id.toHexString(),
                file.expectedBytes,
              )))
          )
            continue; // Unknown PUT is still pending, not a completed byte cleanup.
          // Cold invalidation/scope close has already fenced the whole context.
          // Expired staging never owns a published group reference.
          if (file.state !== 'DELETE_PENDING' && file.boardFrame.publishedAt) continue;
          if (
            file.boardFrame.references.some(
              (ref) => ref !== file.boardFrame.bind?.artifact.referenceId,
            )
          )
            continue;
          const claimed = await files().updateOne(
            {
              _id: file._id,
              state: file.state,
              cleanupAfter: file.cleanupAfter,
              'boardFrame.references': file.boardFrame.references,
            },
            { $set: { state: 'DELETE_PENDING', 'boardFrame.references': [] } },
            write,
          );
          if (claimed.matchedCount !== 1) continue;
          await input.storage.delete(file.storageKey);
          // Keep the receipt/tombstone (no TTL on files) so old commands cannot resurrect it.
          await files().updateOne(
            { _id: file._id, state: 'DELETE_PENDING' },
            { $set: { objectState: 'NONE', byteSize: 0, reservedBytes: 0, cleanupAfter: null } },
            write,
          );
        }
        const tombstones = await files()
          .find(
            {
              purpose: 'FRAME',
              storageBucket: input.bucket,
              state: 'DELETE_PENDING',
              objectState: 'NONE',
              cleanupAfter: null,
              'boardFrame.references': [],
              ...(tombstoneCursor && { _id: { $gt: tombstoneCursor } }),
            },
            { ...query, limit: 8, sort: { _id: 1 } },
          )
          .toArray();
        for (const file of tombstones) {
          tombstoneCursor = file._id;
          const ended = await input.database.connection.db!.collection('liveSessions').findOne(
            {
              _id: file.scope.sessionId,
              epoch: file.scope.epoch,
              workspaceId: file.workspaceId,
              status: 'ENDED',
            },
            { ...query, projection: { _id: 1 } },
          );
          if (ended)
            await files().deleteOne(
              {
                _id: file._id,
                state: 'DELETE_PENDING',
                objectState: 'NONE',
                'boardFrame.references': [],
                cleanupAfter: null,
              },
              write,
            );
        }
        if (tombstones.length < 8) tombstoneCursor = undefined;
      } finally {
        sweeping = false;
      }
    },
  };
}
