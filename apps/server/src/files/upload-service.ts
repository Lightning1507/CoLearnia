import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import {
  stagedAttachmentSchema,
  meetingChatImageSchema,
  meetingChatImageMimeSchema,
  meetingBoardCaptureSchema,
  textAttachmentIdsSchema,
  textAttachmentSchema,
} from '@colearnia/contracts';
import type { AuthenticatedContext, ChannelAccessSnapshot } from '@colearnia/contracts';
import type { Database, DatabaseDeadline } from '../lib/database.js';
import { databaseQueryOptions } from '../lib/database.js';
import type { CoordinationContext, OperationCoordinator } from '../lib/operation-coordinator.js';
import type { DirectAccess, ResolveDirectAccess } from '../messaging/direct-access.js';
import { conversationModel } from '../messaging/conversation.js';
import type { MessagingRevocationTarget } from '../messaging/ports.js';
import type { createR2Storage } from '../object-storage/r2-storage.js';
import type { createWorkspaceAccessService } from '../workspaces/access-service.js';
import { channelModels } from '../workspaces/channel-models.js';
import type { UploadBudget } from './upload-config.js';
import { checkUploadClaim, inspectUpload, spoolUpload } from './upload-content.js';
import type { MeetingFileGate } from './meeting-file-context.js';
import { meetingFileStamp } from './meeting-file-context.js';
import { prepareMeetingTarget } from '../messaging/meeting-send.js';
import type { MeetingImageBinder } from '../messaging/meeting-send.js';
import { matchesSessionResource } from './download-registry.js';
import type { RuntimeDownload } from './download-registry.js';
import type { SessionCleanupRequest } from '@colearnia/contracts';
import { UploadError } from './upload-error.js';
import type { AttachmentUploadDocument } from './upload-model.js';

type Route = { actor: AuthenticatedContext; uploadId: string } & (
  | { channelId: string; meeting?: MeetingFileGate | undefined }
  | { workspaceId: string; conversationId: string }
);
type UploadInput = {
  byteSize: number;
  sha256: string;
  request: IncomingMessage;
  signal: AbortSignal;
};
type Slot = {
  actor: AuthenticatedContext;
  channelId?: string;
  workspaceId?: string;
  conversationId?: string;
  recipientId?: string;
  bytes: number;
  controller: AbortController;
  done: Promise<void>;
  fileId?: Types.ObjectId;
  meeting?: MeetingFileGate | undefined;
  runtime?: RuntimeDownload | undefined;
  targetHostId?: string | undefined;
};
type Document = AttachmentUploadDocument;
type Storage = Pick<ReturnType<typeof createR2Storage>, 'put' | 'delete' | 'matchesAttachment'>;
const uploadLifetimeMs = 15 * 60_000;
const workspaceQuota = 500 * 1024 * 1024;
const cleanupBatchSize = 8;
const objectId = (value: string) => new Types.ObjectId(value);

function checkIntentDate(id: string) {
  const createdAt = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  if (createdAt > Date.now() + 60_000 || createdAt + uploadLifetimeMs <= Date.now())
    throw new UploadError('CONFLICT', 'Mã upload đã hết hạn hoặc đồng hồ lệch.');
  return new Date(createdAt + uploadLifetimeMs);
}

function matchesTarget(slot: Slot, target: MessagingRevocationTarget): boolean {
  const { actor, workspaceId, channelId } = slot;
  switch (target.kind) {
    case 'AUTH_SESSION':
      return target.authSessionId === actor.authSessionId && target.userId === actor.userId;
    case 'USER':
      return target.userId === actor.userId;
    case 'WORKSPACE':
      return (
        target.workspaceId === workspaceId &&
        (!target.userId || target.userId === actor.userId || target.userId === slot.recipientId)
      );
    case 'CHANNEL':
      return (
        target.workspaceId === workspaceId &&
        target.channelId === channelId &&
        (!target.userId || target.userId === actor.userId)
      );
    case 'RUNTIME':
      return false;
  }
}

export function createUploadService(options: {
  database: Database;
  access: Pick<ReturnType<typeof createWorkspaceAccessService>, 'resolveChannelAccessHeld'>;
  coordinator: OperationCoordinator;
  storage: Storage;
  bucket: string;
  budget: UploadBudget;
  ready: () => boolean;
  direct?: ResolveDirectAccess | undefined;
  reportCleanupFailure: () => void;
  reportScratchFailure: () => void;
}) {
  const { access, database, coordinator, storage, bucket, budget } = options;
  const { Channel } = channelModels(database.connection);
  const Conversation = conversationModel(database.connection);
  const active = new Set<Slot>();
  let stopped = false;
  let sweeping: Promise<void> | undefined;
  let cleanupCursor: { cleanupAfter: Date; _id: Types.ObjectId } | undefined;
  const dbOptions = { timeoutMS: budget.queryMs };
  const concern = { ...dbOptions, writeConcern: { w: 'majority' as const } };
  const files = () => {
    if (!database.isConnected() || !database.connection.db)
      throw new UploadError('DEPENDENCY_UNAVAILABLE');
    return database.connection.db.collection<Document>('files');
  };
  const filePath = (id: Types.ObjectId) => join(budget.scratchRoot, `upload-${id.toHexString()}`);

  function directFileScope(
    current: DirectAccess,
  ): Pick<Document, 'authorization' | 'scope' | 'workspaceId'> {
    const stamp = (member: DirectAccess['memberships'][number]) => ({
      membershipId: objectId(member.id),
      incarnation: member.incarnation,
      revision: member.revision,
    });
    return {
      workspaceId: objectId(current.workspaceId),
      scope: { conversationId: current.id, channelId: null },
      authorization: {
        memberships: [stamp(current.memberships[0]), stamp(current.memberships[1])],
        channel: null,
      },
    };
  }

  async function inScope<T>(
    slot: Slot,
    signal: AbortSignal,
    work: (
      scope: Pick<Document, 'authorization' | 'scope' | 'workspaceId'>,
      minimumRevision: number,
    ) => Promise<T>,
  ) {
    if (slot.meeting) {
      const { destination } = slot.meeting;
      if (!destination) throw new UploadError('VALIDATION_ERROR');
      return slot.meeting.run(async (context) => {
        signal.throwIfAborted();
        const current = context.access;
        if (current.channelId !== slot.channelId) throw new UploadError('FORBIDDEN');
        slot.workspaceId = current.workspaceId;
        slot.targetHostId = destination.type === 'HOST' ? destination.participantId : undefined;
        slot.runtime = {
          sessionId: context.sessionId,
          epoch: context.epoch,
          scope: context.scope,
          participantId: context.participantId,
          callGeneration: context.callGeneration,
          audienceEpoch: context.audienceEpoch,
          policyRevision: context.policyRevision,
          ...(destination.type === 'HOST_REPLY' && { requiresHostRole: true }),
        };
        if (
          [...active].filter((item) => item.workspaceId === slot.workspaceId).length >
          budget.perWorkspaceInFlight
        )
          throw new UploadError('SERVER_BUSY');
        const { id } = await prepareMeetingTarget(
          database,
          context,
          destination,
          () => budget.queryMs,
        );
        signal.throwIfAborted();
        return work(
          {
            workspaceId: objectId(current.workspaceId),
            scope: {
              conversationId: id,
              channelId: objectId(slot.channelId),
              meetingStamp: meetingFileStamp(context),
              ...(slot.meeting?.boardCapture && {
                meetingCapture: meetingBoardCaptureSchema.parse(slot.meeting.boardCapture),
              }),
            },
            authorization: {
              memberships: [
                {
                  membershipId: objectId(current.membershipId),
                  incarnation: current.membershipIncarnation,
                  revision: current.membershipRevision,
                },
              ],
              channel: { channelId: objectId(slot.channelId), revision: current.channelRevision },
            },
          },
          current.channelRevision,
        );
      });
    }
    if (!slot.workspaceId) {
      const channel = await Channel.findOne({ _id: slot.channelId, deletedAt: null })
        .select('workspaceId')
        .setOptions(dbOptions)
        .lean();
      if (!channel) throw new UploadError('NOT_FOUND');
      slot.workspaceId = channel.workspaceId.toHexString();
      if (
        [...active].filter((item) => item.workspaceId === slot.workspaceId).length >
        budget.perWorkspaceInFlight
      )
        throw new UploadError('SERVER_BUSY');
    }
    const workspaceId = slot.workspaceId;
    return coordinator.run(
      { userId: slot.actor.userId, workspaceId },
      async (held) => {
        signal.throwIfAborted();
        if (Date.parse(slot.actor.expiresAt) <= Date.now()) throw new UploadError('AUTH_REQUIRED');
        if (slot.conversationId) {
          if (!options.direct) throw new UploadError('DEPENDENCY_UNAVAILABLE');
          const current = await options.direct(
            slot.actor,
            { workspaceId, conversationId: slot.conversationId },
            held,
            () => budget.queryMs,
          );
          slot.recipientId = current.recipientId;
          signal.throwIfAborted();
          return work(directFileScope(current), 0);
        }
        const channelId = slot.channelId;
        if (!channelId) throw new UploadError('NOT_FOUND');
        const current = await access.resolveChannelAccessHeld(
          {
            identity: slot.actor,
            channelId,
            workspaceId,
          },
          held,
          () => budget.queryMs,
        );
        if (current.channelType !== 'TEXT') throw new UploadError('NOT_FOUND');
        if (!current.canReadContent) throw new UploadError('FORBIDDEN');
        const conversation = await Conversation.findOne({
          kind: 'CHANNEL',
          workspaceId,
          'scope.channelId': channelId,
          closedAt: null,
        })
          .select('_id')
          .setOptions(dbOptions)
          .lean();
        if (!conversation) throw new UploadError('NOT_FOUND');
        signal.throwIfAborted();
        return work(
          {
            workspaceId: objectId(workspaceId),
            scope: { conversationId: conversation._id, channelId: objectId(channelId) },
            authorization: {
              memberships: [
                {
                  membershipId: objectId(current.membershipId),
                  incarnation: current.membershipIncarnation,
                  revision: current.membershipRevision,
                },
              ],
              channel: { channelId: objectId(channelId), revision: current.channelRevision },
            },
          },
          current.privateGrantRevision ?? current.channelRevision,
        );
      },
      { noWait: true, signal },
    );
  }

  function lookup(route: Route) {
    return files().findOne(
      {
        uploaderId: objectId(route.actor.userId),
        uploadId: route.uploadId,
        purpose: 'ATTACHMENT',
      },
      dbOptions,
    );
  }

  function checkScope(
    row: Document,
    scope: Pick<Document, 'authorization' | 'scope' | 'workspaceId'>,
    actor: AuthenticatedContext,
    minimumRevision: number,
  ) {
    if (
      !row.workspaceId.equals(scope.workspaceId) ||
      (row.scope.channelId?.toHexString() ?? null) !==
        (scope.scope.channelId?.toHexString() ?? null) ||
      !row.scope.conversationId.equals(scope.scope.conversationId) ||
      row.scope.meetingStamp !== scope.scope.meetingStamp ||
      !isDeepStrictEqual(row.scope.meetingCapture, scope.scope.meetingCapture)
    )
      throw new UploadError('NOT_FOUND');
    const { memberships, channel } = scope.authorization;
    const previousChannel = row.authorization.channel;
    if (
      !row.authSessionId.equals(actor.authSessionId) ||
      row.authorization.memberships.length !== memberships.length ||
      row.authorization.memberships.some((before, position) => {
        const now = memberships[position]!;
        return (
          !before.membershipId.equals(now.membershipId) ||
          before.incarnation !== now.incarnation ||
          before.revision !== now.revision
        );
      }) ||
      (channel
        ? !previousChannel ||
          previousChannel.revision < minimumRevision ||
          previousChannel.revision > channel.revision
        : previousChannel !== null)
    )
      throw new UploadError('CONFLICT', 'Quyền hoặc phiên upload đã thay đổi.');
  }

  function receipt(row: Document) {
    if (!row.expiresAt || row.binding !== null || row.state === 'READY')
      throw new UploadError('CONFLICT');
    const expiresAt = row.expiresAt.toISOString();
    if (
      row.state === 'DELETE_PENDING' ||
      row.expiresAt.getTime() <= Date.now() ||
      (!row.byteSize && ![...active].some((slot) => slot.fileId?.equals(row._id)))
    )
      return { uploadId: row.uploadId, state: 'CLEANUP_PENDING' as const, expiresAt };
    if (row.byteSize === null)
      return { uploadId: row.uploadId, state: 'UPLOADING' as const, expiresAt };
    if (row.objectState !== 'STORED') throw new UploadError('DEPENDENCY_UNAVAILABLE');
    return stagedAttachmentSchema.parse({
      uploadId: row.uploadId,
      fileId: row._id.toHexString(),
      state: 'STAGED',
      expiresAt,
      originalName: row.originalName,
      mimeType: row.mimeType,
      byteSize: row.byteSize,
      dimensions: row.dimensions,
    });
  }

  async function admit<T>(
    route: Route,
    bytes: number,
    client: AbortSignal,
    work: (slot: Slot, signal: AbortSignal) => Promise<T>,
  ) {
    if (stopped || !options.ready() || !database.isConnected())
      throw new UploadError('DEPENDENCY_UNAVAILABLE');
    if (
      active.size >= budget.processInFlight ||
      [...active].reduce((sum, item) => sum + item.bytes, bytes) > budget.processBytes ||
      [...active].filter((item) => item.actor.userId === route.actor.userId).length >= 2
    )
      throw new UploadError('SERVER_BUSY');
    let complete!: () => void;
    const done = new Promise<void>((resolve) => {
      complete = resolve;
    });
    const controller = new AbortController();
    const slot: Slot = {
      actor: route.actor,
      ...('channelId' in route
        ? { channelId: objectId(route.channelId).toHexString(), meeting: route.meeting }
        : {
            workspaceId: objectId(route.workspaceId).toHexString(),
            conversationId: objectId(route.conversationId).toHexString(),
          }),
      bytes,
      controller,
      done,
    };
    const sessionMs = Date.parse(route.actor.expiresAt) - Date.now();
    if (sessionMs <= 0) throw new UploadError('AUTH_REQUIRED');
    const signal = AbortSignal.any([
      client,
      controller.signal,
      AbortSignal.timeout(Math.min(budget.executionMs, sessionMs)),
    ]);
    if (
      slot.workspaceId &&
      [...active].filter((item) => item.workspaceId === slot.workspaceId).length >=
        budget.perWorkspaceInFlight
    )
      throw new UploadError('SERVER_BUSY');
    active.add(slot);
    try {
      return await work(slot, signal);
    } finally {
      active.delete(slot);
      complete();
    }
  }

  function status(route: Route, signal: AbortSignal) {
    return admit(route, 0, signal, (slot, deadline) =>
      inScope(slot, deadline, async (scope, minimumRevision) => {
        const row = await lookup(route);
        if (!row) throw new UploadError('NOT_FOUND');
        checkScope(row, scope, route.actor, minimumRevision);
        return receipt(row);
      }),
    );
  }

  function upload(route: Route, input: UploadInput, requestBytes: number) {
    return admit(route, requestBytes, input.signal, async (slot, signal) => {
      const reserved = await inScope(slot, signal, async (scope, minimumRevision) => {
        const prior = await lookup(route);
        if (prior) {
          checkScope(prior, scope, route.actor, minimumRevision);
          if (prior.expectedBytes !== input.byteSize || prior.expectedSha256 !== input.sha256)
            throw new UploadError('CONFLICT', 'Mã upload đã dùng cho nội dung khác.');
          return { receipt: receipt(prior) } as const;
        }
        const expiresAt = checkIntentDate(route.uploadId);
        const usage = await files()
          .aggregate<{ total: number }>(
            [
              { $match: { workspaceId: scope.workspaceId } },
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
            dbOptions,
          )
          .next();
        if ((usage?.total ?? 0) + input.byteSize > workspaceQuota)
          throw new UploadError('CONFLICT', 'Workspace không còn đủ quota tệp.');
        signal.throwIfAborted();
        const row: Document = {
          ...scope,
          _id: new Types.ObjectId(),
          uploaderId: objectId(route.actor.userId),
          authSessionId: objectId(route.actor.authSessionId),
          uploadId: route.uploadId,
          purpose: 'ATTACHMENT',
          state: 'STAGED',
          objectState: 'NONE',
          storageBucket: bucket,
          storageKey: `chat-uploads/${randomUUID()}`,
          reservedBytes: input.byteSize,
          expectedBytes: input.byteSize,
          expectedSha256: input.sha256,
          originalName: null,
          byteSize: null,
          mimeType: null,
          dimensions: null,
          binding: null,
          expiresAt,
          cleanupAfter: expiresAt,
          createdAt: new Date(),
        };
        await files().insertOne(row, concern);
        slot.fileId = row._id;
        return { row } as const;
      });
      if ('receipt' in reserved) return reserved.receipt;
      const { row } = reserved;
      const path = filePath(row._id);
      const unfinished = { _id: row._id, state: 'STAGED' as const, binding: null, byteSize: null };
      let dispatched = false;
      try {
        const claim = await spoolUpload(input.request, path, input.byteSize, input.sha256, signal);
        const metadata = await inspectUpload(path, input.byteSize, budget.imagePixels, signal);
        checkUploadClaim(claim, metadata.mimeType);
        if (slot.meeting && !meetingChatImageMimeSchema.safeParse(metadata.mimeType).success)
          throw new UploadError('UNSUPPORTED_MEDIA_TYPE');
        await inScope(slot, signal, async (scope, minimumRevision) => {
          checkScope(row, scope, route.actor, minimumRevision);
          checkIntentDate(row.uploadId);
          const write = await files().updateOne(
            { ...unfinished, objectState: 'NONE' },
            { $set: { objectState: 'WRITING' } },
            concern,
          );
          if (write.matchedCount !== 1) throw new UploadError('CONFLICT');
        });
        signal.throwIfAborted();
        if (!options.ready()) throw new UploadError('DEPENDENCY_UNAVAILABLE');
        dispatched = true;
        await storage.put(
          row.storageKey,
          createReadStream(path),
          input.byteSize,
          signal,
          row._id.toHexString(),
        );
        const stored = await files().updateOne(
          { ...unfinished, objectState: 'WRITING' },
          { $set: { objectState: 'STORED' } },
          concern,
        );
        if (stored.matchedCount !== 1) throw new UploadError('CONFLICT');
        return await inScope(slot, signal, async (scope, minimumRevision) => {
          checkScope(row, scope, route.actor, minimumRevision);
          checkIntentDate(row.uploadId);
          const finalized = await files().findOneAndUpdate(
            { ...unfinished, objectState: 'STORED' },
            {
              $set: {
                ...metadata,
                originalName: claim.originalName,
                byteSize: input.byteSize,
                reservedBytes: 0,
              },
            },
            { ...concern, returnDocument: 'after' },
          );
          if (!finalized) throw new UploadError('CONFLICT');
          return receipt(finalized);
        });
      } catch (error) {
        // Do not invalidate a STAGED result if Mongo applied the final write but lost the ACK.
        await files()
          .updateOne(
            unfinished,
            { $set: { state: 'DELETE_PENDING', ...(!dispatched && { objectState: 'NONE' }) } },
            concern,
          )
          .catch(options.reportCleanupFailure);
        throw error;
      } finally {
        await unlink(path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') options.reportScratchFailure();
        });
      }
    });
  }

  async function sweepOnce() {
    const now = new Date();
    const findBatch = (after?: typeof cleanupCursor) =>
      files()
        .find(
          {
            purpose: 'ATTACHMENT',
            storageBucket: bucket,
            binding: null,
            state: { $in: ['STAGED', 'DELETE_PENDING'] },
            objectState: { $in: ['NONE', 'WRITING', 'STORED'] },
            cleanupAfter: { $lte: now },
            ...(after && {
              $or: [
                { cleanupAfter: { $gt: after.cleanupAfter } },
                { cleanupAfter: after.cleanupAfter, _id: { $gt: after._id } },
              ],
            }),
          },
          { ...dbOptions, limit: cleanupBatchSize, sort: { cleanupAfter: 1, _id: 1 } },
        )
        .toArray();
    let rows = await findBatch(cleanupCursor);
    if (cleanupCursor && rows.length === 0) {
      cleanupCursor = undefined;
      rows = await findBatch();
    }
    for (const row of rows) {
      if (stopped || !options.ready()) return;
      // Advance past attempted or skipped rows, including failures that still hold quota.
      if (row.cleanupAfter) cleanupCursor = { cleanupAfter: row.cleanupAfter, _id: row._id };
      if ([...active].some((slot) => slot.fileId?.equals(row._id))) continue;
      try {
        if (
          row.objectState === 'WRITING' &&
          !(await storage.matchesAttachment(
            row.storageKey,
            row._id.toHexString(),
            row.expectedBytes,
          ))
        ) {
          options.reportCleanupFailure();
          continue;
        }
        if (stopped || !options.ready()) return;

        const objectState = row.objectState === 'WRITING' ? 'STORED' : row.objectState;
        const identity = {
          _id: row._id,
          workspaceId: row.workspaceId,
          purpose: row.purpose,
          storageBucket: bucket,
          storageKey: row.storageKey,
          expectedBytes: row.expectedBytes,
          binding: null,
        };
        const removable = await coordinator.run(
          { workspaceId: row.workspaceId.toHexString() },
          async () => {
            return (
              (
                await files().updateOne(
                  {
                    ...identity,
                    state: row.state,
                    objectState: row.objectState,
                    expiresAt: { $lte: now },
                    cleanupAfter: { $lte: now },
                  },
                  { $set: { state: 'DELETE_PENDING', objectState } },
                  concern,
                )
              ).matchedCount === 1
            );
          },
          { noWait: true },
        );
        if (!removable) continue;
        if (objectState === 'STORED') await storage.delete(row.storageKey);
        await unlink(filePath(row._id)).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        await files().deleteOne({ ...identity, state: 'DELETE_PENDING', objectState }, concern);
      } catch {
        options.reportCleanupFailure();
      }
    }
    if (rows.length < cleanupBatchSize) cleanupCursor = undefined;
  }

  async function findStagedAttachmentHeld(
    input: {
      actor: AuthenticatedContext;
      workspaceId: string;
      channelId: string;
      conversationId: string;
      fileId: string;
    },
    held: CoordinationContext,
  ) {
    if (!options.ready() || stopped) throw new UploadError('DEPENDENCY_UNAVAILABLE');
    held.assertHeld({ userId: input.actor.userId, workspaceId: input.workspaceId });
    const accessNow = await access.resolveChannelAccessHeld(
      {
        identity: input.actor,
        workspaceId: input.workspaceId,
        channelId: input.channelId,
      },
      held,
      () => budget.queryMs,
    );
    if (accessNow.channelType !== 'TEXT' || !accessNow.canReadContent)
      throw new UploadError('FORBIDDEN');
    if (
      !(await Conversation.exists({
        _id: input.conversationId,
        kind: 'CHANNEL',
        workspaceId: input.workspaceId,
        'scope.channelId': input.channelId,
        closedAt: null,
      }).setOptions(dbOptions))
    )
      throw new UploadError('NOT_FOUND', 'Không tìm thấy hội thoại còn hiệu lực.');
    const row = await files().findOne(stagedFilter(input, accessNow, input.fileId), dbOptions);
    if (!row) throw new UploadError('NOT_FOUND', 'Tệp tạm không còn dùng được trong hội thoại.');
    return stagedAttachmentSchema.parse(receipt(row));
  }

  function stagedFilter(
    input: { actor: AuthenticatedContext; channelId: string; conversationId: string },
    accessNow: ChannelAccessSnapshot,
    fileId: string,
  ) {
    return {
      _id: objectId(fileId),
      workspaceId: objectId(accessNow.workspaceId),
      uploaderId: objectId(input.actor.userId),
      authSessionId: objectId(input.actor.authSessionId),
      'scope.channelId': objectId(input.channelId),
      'scope.conversationId': objectId(input.conversationId),
      'authorization.memberships.0.membershipId': objectId(accessNow.membershipId),
      'authorization.memberships.0.incarnation': accessNow.membershipIncarnation,
      'authorization.memberships.0.revision': accessNow.membershipRevision,
      'authorization.channel.channelId': objectId(input.channelId),
      'authorization.channel.revision':
        accessNow.privateGrantRevision === undefined
          ? accessNow.channelRevision
          : { $gte: accessNow.privateGrantRevision, $lte: accessNow.channelRevision },
      purpose: 'ATTACHMENT' as const,
      storageBucket: bucket,
      state: 'STAGED' as const,
      objectState: 'STORED' as const,
      reservedBytes: 0,
      binding: null,
      byteSize: { $gt: 0 },
      expiresAt: { $gt: new Date() },
    };
  }

  async function bindStagedAttachmentsHeld(
    input: {
      actor: AuthenticatedContext;
      conversationId: string;
      access: ChannelAccessSnapshot;
      fileIds: readonly string[];
      messageId: Types.ObjectId;
    },
    held: CoordinationContext,
    session: ClientSession,
    remaining: DatabaseDeadline,
  ) {
    held.assertHeld({ userId: input.actor.userId, workspaceId: input.access.workspaceId });
    if (!session.inTransaction() || stopped || !options.ready())
      throw new UploadError('DEPENDENCY_UNAVAILABLE');
    if (Date.parse(input.actor.expiresAt) <= Date.now()) throw new UploadError('AUTH_REQUIRED');
    if (input.access.channelType !== 'TEXT' || !input.access.canReadContent)
      throw new UploadError('FORBIDDEN');
    const scope = {
      actor: input.actor,
      channelId: input.access.channelId,
      conversationId: input.conversationId,
    };
    return commitAttachments(input.fileIds, input.messageId, session, remaining, (fileId) =>
      stagedFilter(scope, input.access, fileId),
    );
  }

  function bindDirectAttachmentsHeld(
    input: {
      actor: AuthenticatedContext;
      access: DirectAccess;
      fileIds: readonly string[];
      messageId: Types.ObjectId;
    },
    held: CoordinationContext,
    session: ClientSession,
    remaining: DatabaseDeadline,
  ) {
    held.assertHeld({ userId: input.actor.userId, workspaceId: input.access.workspaceId });
    if (!session.inTransaction() || stopped || !options.ready())
      throw new UploadError('DEPENDENCY_UNAVAILABLE');
    if (Date.parse(input.actor.expiresAt) <= Date.now()) throw new UploadError('AUTH_REQUIRED');
    const scope = directFileScope(input.access);
    return commitAttachments(input.fileIds, input.messageId, session, remaining, (fileId) => ({
      _id: objectId(fileId),
      workspaceId: scope.workspaceId,
      uploaderId: objectId(input.actor.userId),
      authSessionId: objectId(input.actor.authSessionId),
      'scope.channelId': { $type: 'null' as const },
      'scope.conversationId': scope.scope.conversationId,
      'authorization.channel': { $type: 'null' as const },
      'authorization.memberships': scope.authorization.memberships,
      purpose: 'ATTACHMENT' as const,
      storageBucket: bucket,
      state: 'STAGED' as const,
      objectState: 'STORED' as const,
      reservedBytes: 0,
      binding: null,
      byteSize: { $gt: 0 },
      expiresAt: { $gt: new Date() },
    }));
  }

  async function commitAttachments(
    fileIds: readonly string[],
    messageId: Types.ObjectId,
    session: ClientSession,
    remaining: DatabaseDeadline,
    filter: (fileId: string) => import('mongoose').mongo.Filter<Document>,
  ) {
    const attachments = [];
    for (const fileId of textAttachmentIdsSchema.parse(fileIds)) {
      const row = await files().findOneAndUpdate(
        filter(fileId),
        {
          $set: {
            state: 'READY',
            binding: { kind: 'MESSAGE', messageId },
            expiresAt: null,
            cleanupAfter: null,
          },
        },
        { session, returnDocument: 'after', ...databaseQueryOptions(remaining) },
      );
      if (!row) throw new UploadError('CONFLICT', 'Tệp tạm đã hết hạn, đổi quyền hoặc được gắn.');
      attachments.push(
        textAttachmentSchema.parse({
          fileId,
          originalName: row.originalName,
          mimeType: row.mimeType,
          byteSize: row.byteSize,
        }),
      );
    }
    return attachments;
  }

  const bindMeetingImage: MeetingImageBinder = async (
    { context, conversationId, fileId, messageId, boardCapture, validateCapture },
    session,
    remaining,
  ) => {
    if (stopped || !options.ready() || !session.inTransaction())
      throw new UploadError('DEPENDENCY_UNAVAILABLE');
    const filter = {
      ...stagedFilter(
        { actor: context.auth, conversationId, channelId: context.access.channelId },
        context.access,
        fileId,
      ),
      'scope.meetingStamp': meetingFileStamp(context),
      mimeType: { $in: meetingChatImageMimeSchema.options },
    };
    const staged = await files().findOne(filter, { session, ...databaseQueryOptions(remaining) });
    if (!staged || !isDeepStrictEqual(staged.scope.meetingCapture, boardCapture))
      throw new UploadError('CONFLICT');
    if (staged.scope.meetingCapture !== undefined) {
      const saved = meetingBoardCaptureSchema.safeParse(staged.scope.meetingCapture);
      if (!saved.success) throw new UploadError('CONFLICT');
      if (!validateCapture) throw new UploadError('DEPENDENCY_UNAVAILABLE');
      validateCapture(saved.data);
    }
    const row = await files().findOneAndUpdate(
      { ...filter, 'scope.meetingCapture': staged.scope.meetingCapture ?? { $exists: false } },
      {
        $set: {
          state: 'READY',
          binding: { kind: 'MESSAGE', messageId },
          expiresAt: null,
          cleanupAfter: null,
        },
      },
      { session, returnDocument: 'after', ...databaseQueryOptions(remaining) },
    );
    if (!row) throw new UploadError('CONFLICT', 'Ảnh tạm đã hết hạn hoặc đích chat đã đổi.');
    return meetingChatImageSchema.parse({ fileId, mimeType: row.mimeType, byteSize: row.byteSize });
  };

  return {
    bindMeetingImage,
    closeMeetingUploads(request: SessionCleanupRequest) {
      const matches = [...active].filter(
        (slot) =>
          matchesSessionResource(slot, request) ||
          (request.target.type === 'HOST_ROLE' &&
            slot.targetHostId === request.target.participantId &&
            slot.runtime?.sessionId === request.sessionId &&
            slot.runtime.epoch === request.epoch &&
            slot.runtime.policyRevision <= request.target.policyRevision),
      );
      for (const slot of matches) slot.controller.abort(new UploadError('CONFLICT'));
      // The worker observes the abort and moves unbound rows to reconciliation.
    },
    status,
    upload,
    findStagedAttachmentHeld,
    bindStagedAttachmentsHeld,
    bindDirectAttachmentsHeld,
    fence(target: MessagingRevocationTarget) {
      const matches = [...active].filter((slot) => matchesTarget(slot, target));
      for (const slot of matches) slot.controller.abort(new UploadError('FORBIDDEN'));
      return Promise.all(matches.map((slot) => slot.done)).then(() => {});
    },
    sweep() {
      sweeping ??= sweepOnce().finally(() => {
        sweeping = undefined;
      });
      return sweeping;
    },
    async stop() {
      stopped = true;
      for (const slot of active) slot.controller.abort(new UploadError('DEPENDENCY_UNAVAILABLE'));
      await Promise.all([...active].map((slot) => slot.done));
      await sweeping?.catch(() => {});
    },
  };
}
