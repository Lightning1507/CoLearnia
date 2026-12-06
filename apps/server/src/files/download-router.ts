import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  attachmentBytes,
  attachmentMimeSchema,
  directMessageScopeSchema,
  workspaceDocumentIdSchema,
} from '@colearnia/contracts';
import type { Request } from 'express';
import { Types } from 'mongoose';
import { authFailure, requireVerifiedSession, type AuthResponse } from '../auth/http-auth.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import { logger } from '../lib/logger.js';
import type { ResolveDirectAccess } from '../messaging/direct-access.js';
import { conversationModel } from '../messaging/conversation.js';
import { WorkspaceAccessError } from '../workspaces/access-service.js';
import { ObjectStorageError } from '../object-storage/r2-storage.js';
import type { createR2Storage } from '../object-storage/r2-storage.js';
import type { createUploadService } from './upload-service.js';
import type { AttachmentUploadDocument } from './upload-model.js';
import { UploadError } from './upload-error.js';
import { createDownloadRegistry } from './download-registry.js';
import { downloadRange } from './download-range.js';

function storageErrorOccurred(error: unknown) {
  return error instanceof ObjectStorageError && error.code !== 'ABORTED';
}

type Dependencies = Pick<
  Parameters<typeof createUploadService>[0],
  'database' | 'access' | 'coordinator'
>;

export function createAttachmentDownload(
  input: Dependencies & {
    ready: () => boolean;
    direct?: ResolveDirectAccess | undefined;
    bucket: string;
    storage: Pick<ReturnType<typeof createR2Storage>, 'readTo'>;
    processLimit: number;
    workspaceLimit: number;
    queryMs: number;
  },
) {
  const { database, coordinator, access } = input;
  const Conversation = conversationModel(database.connection);
  const registry = createDownloadRegistry(input.processLimit, input.workspaceLimit);
  let pending = 0;

  async function handle(req: Request, res: AuthResponse) {
    const actor = requireVerifiedSession(res)?.context;
    if (!actor) return;
    if (!input.ready()) {
      authFailure(res, 'DEPENDENCY_UNAVAILABLE', 'Chưa thể tải tệp.');
      return;
    }
    if (pending >= input.processLimit) {
      authFailure(res, 'SERVER_BUSY', 'Đã đạt giới hạn tải tệp. Vui lòng thử lại.');
      return;
    }

    pending++;
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    res.once('close', abort);
    if (res.destroyed) abort();
    const deadline = AbortSignal.any([
      cancellation.signal,
      AbortSignal.timeout(Math.max(0, Math.min(120_000, Date.parse(actor.expiresAt) - Date.now()))),
    ]);
    let slot: ReturnType<typeof registry.register> | undefined;
    let committed = false;
    try {
      deadline.throwIfAborted();
      const direct =
        req.params.conversationId === undefined
          ? undefined
          : directMessageScopeSchema.safeParse({
              workspaceId: req.params.workspaceId,
              conversationId: req.params.conversationId,
            });
      const channel = workspaceDocumentIdSchema.safeParse(req.params.channelId);
      const file = workspaceDocumentIdSchema.safeParse(req.params.fileId);
      if (!file.success || (direct ? !direct.success : !channel.success))
        throw new UploadError('NOT_FOUND');
      const directScope = direct?.success
        ? {
            workspaceId: direct.data.workspaceId.toLowerCase(),
            conversationId: direct.data.conversationId.toLowerCase(),
          }
        : undefined;
      const channelId = channel.success ? channel.data.toLowerCase() : null;
      const db = database.connection.db;
      if (!db) throw new UploadError('DEPENDENCY_UNAVAILABLE');
      const fileId = new Types.ObjectId(file.data);
      const query = { timeoutMS: input.queryMs };
      const filter = {
        _id: fileId,
        purpose: 'ATTACHMENT' as const,
        state: 'READY' as const,
        objectState: 'STORED' as const,
        storageBucket: input.bucket,
        ...(directScope
          ? {
              workspaceId: new Types.ObjectId(directScope.workspaceId),
              'scope.conversationId': new Types.ObjectId(directScope.conversationId),
              'scope.channelId': { $type: 'null' as const },
              'authorization.channel': { $type: 'null' as const },
            }
          : { 'scope.channelId': new Types.ObjectId(channelId!) }),
        'binding.kind': 'MESSAGE',
      };
      const files = db.collection<AttachmentUploadDocument>('files');
      const initial = await files.findOne(filter, { ...query, projection: { workspaceId: 1 } });
      if (!initial) throw new UploadError('NOT_FOUND');
      const workspaceId = initial.workspaceId.toHexString();
      const download = await coordinator.run(
        { userId: actor.userId, workspaceId },
        async (held) => {
          deadline.throwIfAborted();
          let recipientId: string | undefined;
          if (directScope) {
            if (!input.direct) throw new UploadError('DEPENDENCY_UNAVAILABLE');
            const current = await input.direct(actor, directScope, held, () => input.queryMs);
            recipientId = current.recipientId;
          } else {
            const current = await access.resolveChannelAccessHeld(
              { identity: actor, workspaceId, channelId: channelId! },
              held,
              () => input.queryMs,
            );
            if (current.channelType !== 'TEXT' || !current.canReadContent)
              throw new UploadError('NOT_FOUND');
          }
          const row = await files.findOne({ ...filter, workspaceId: initial.workspaceId }, query);
          if (
            !row ||
            !row.binding ||
            !row.byteSize ||
            row.byteSize < 1 ||
            row.byteSize > attachmentBytes ||
            !Number.isSafeInteger(row.byteSize)
          )
            throw new UploadError('NOT_FOUND');
          const mime = attachmentMimeSchema.safeParse(row.mimeType);
          if (!mime.success) throw new UploadError('NOT_FOUND');
          const conversationId = row.scope.conversationId;
          const conversation =
            directScope ||
            (await Conversation.exists({
              _id: conversationId,
              workspaceId,
              kind: 'CHANNEL',
              'scope.channelId': channelId,
              closedAt: null,
            }).setOptions(query));
          if (
            !conversation ||
            !(await db.collection('messages').findOne(
              {
                _id: row.binding.messageId,
                conversationId,
                rootMessageId: null,
                attachmentIds: fileId,
              },
              { ...query, projection: { _id: 1 } },
            ))
          )
            throw new UploadError('NOT_FOUND');
          deadline.throwIfAborted();
          const range = downloadRange(
            req.method === 'GET' && !req.get('If-Range') ? req.get('Range') : undefined,
            row.byteSize,
          );
          if (!range) return { row, range, mime: mime.data };
          if (req.method !== 'HEAD')
            slot = registry.register({
              actor,
              workspaceId,
              channelId,
              ...(recipientId && { recipientId }),
            });
          return { row, range, mime: mime.data };
        },
        { noWait: true, signal: deadline },
      );

      if (!download.range) {
        res.setHeader('Content-Range', 'bytes */' + download.row.byteSize);
        res.status(416).json({
          error: { code: 'RANGE_NOT_SATISFIABLE', message: 'Khoảng byte không hợp lệ.' },
          requestId: res.locals.requestId,
        });
        return;
      }
      const { row, range, mime } = download;
      const signal = slot ? AbortSignal.any([deadline, slot.signal]) : deadline;
      signal.throwIfAborted();
      const encodedName = encodeURIComponent(
        Buffer.from(row.originalName ?? 'download').toString('utf8'),
      ).replace(/['()*]/g, (character) => '%' + character.charCodeAt(0).toString(16));
      const headers = {
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, no-store',
        'Content-Type': mime,
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodedName,
        'Content-Length': String(range.end - range.start + 1),
        'X-Accel-Buffering': 'no',
        ...(range.partial && {
          'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + range.size,
        }),
      };
      if (req.method === 'HEAD') {
        res.status(200).set(headers).end();
        return;
      }
      const buffer = new PassThrough({ highWaterMark: 64 * 1024 });
      const source = buffer.iterator();
      let storageError: unknown;
      const reading = input.storage
        .readTo(row.storageKey, buffer, signal, range)
        .catch((error: unknown) => {
          storageError = error;
          buffer.destroy(error instanceof Error ? error : new Error('Object read failed'));
        });
      try {
        const first = await source.next();
        signal.throwIfAborted();
        if (first.done) throw new UploadError('DEPENDENCY_UNAVAILABLE');
        res.status(range.partial ? 206 : 200).set(headers);
        committed = true;
        await pipeline(
          Readable.from(
            (async function* () {
              yield first.value as Buffer;
              yield* source;
            })(),
            { objectMode: false },
          ),
          res,
          { signal },
        );
      } catch (error) {
        buffer.destroy();
        await reading;
        throw storageError ?? error;
      } finally {
        buffer.destroy();
        await reading;
      }
    } catch (error) {
      if (committed) {
        if (!res.destroyed) res.destroy();
        if (!res.writableFinished && !slot?.signal.aborted && storageErrorOccurred(error))
          logger.warn('Attachment download terminated during streaming.');
      } else if (!res.destroyed) {
        const code =
          error instanceof UploadError
            ? error.code
            : error instanceof WorkspaceAccessError
              ? error.code === 'FORBIDDEN'
                ? 'NOT_FOUND'
                : error.code
              : error instanceof CoordinationError && error.code === 'BUSY'
                ? 'SERVER_BUSY'
                : error instanceof ObjectStorageError && error.code === 'NOT_FOUND'
                  ? 'NOT_FOUND'
                  : 'DEPENDENCY_UNAVAILABLE';
        authFailure(res, code, 'Không thể tải tệp.');
      }
    } finally {
      res.off('close', abort);
      slot?.release();
      pending--;
    }
  }

  return {
    handle,
    register: registry.register,
    fence: registry.fence,
    closeSessionResources: registry.closeSessionResources,
    stop: registry.stop,
  };
}
