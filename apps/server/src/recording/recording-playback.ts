import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { workspaceDocumentIdSchema } from '@colearnia/contracts';
import { Router } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { AuthResponse, createHttpAuth } from '../auth/http-auth.js';
import { downloadRange } from '../files/download-range.js';
import type { createDownloadRegistry } from '../files/download-registry.js';
import { UploadError } from '../files/upload-error.js';
import type { Database } from '../lib/database.js';
import { CoordinationError, type OperationCoordinator } from '../lib/operation-coordinator.js';
import { ObjectStorageError, type createR2Storage } from '../object-storage/r2-storage.js';
import {
  WorkspaceAccessError,
  type createWorkspaceAccessService,
} from '../workspaces/access-service.js';
import { recordingCollections } from './recording-model.js';

const listQuery = z.strictObject({
  cursor: z.string().max(60).optional(),
  sessionId: workspaceDocumentIdSchema.optional(),
});

export function createRecordingPlayback(input: {
  httpAuth: Pick<ReturnType<typeof createHttpAuth>, 'requireAuth'>;
  database: Database;
  coordinator: OperationCoordinator;
  access: {
    resolveChannelAccessHeld(
      ...args: Parameters<
        ReturnType<typeof createWorkspaceAccessService>['resolveChannelAccessHeld']
      >
    ): Promise<{ channelType: 'LIVE' | 'TEXT'; canReadContent: boolean }>;
  };
  register: ReturnType<typeof createDownloadRegistry>['register'];
  storage: Pick<ReturnType<typeof createR2Storage>, 'readTo'>;
  bucket: string;
  queryMs: number;
  processLimit: number;
  ready: () => boolean;
}) {
  const router = Router();
  const query = { timeoutMS: input.queryMs };
  let pending = 0;
  const waiting = new Set<{ grant: () => void }>();
  const acquireAdmission = async (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (pending < input.processLimit) pending++;
    else {
      if (waiting.size >= input.processLimit * 2) throw new UploadError('SERVER_BUSY');
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
        };
        const cancel = (error: unknown) => {
          if (!waiting.delete(waiter)) return;
          cleanup();
          reject(error);
        };
        const abort = () => cancel(signal.reason);
        const waiter = {
          grant() {
            cleanup();
            resolve();
          },
        };
        const timer = setTimeout(
          () => cancel(new UploadError('SERVER_BUSY')),
          Math.min(1000, input.queryMs),
        );
        waiting.add(waiter);
        signal.addEventListener('abort', abort, { once: true });
      });
    }
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next.grant();
      } else pending--;
    };
  };

  const open = (list: boolean) => async (req: import('express').Request, res: AuthResponse) => {
    const actor = requireVerifiedSession(res)?.context;
    if (!actor) return;
    if (!input.ready()) {
      authFailure(res, 'DEPENDENCY_UNAVAILABLE', 'Chưa thể mở bản ghi.');
      return;
    }
    let releaseAdmission: (() => void) | undefined;
    const disconnect = new AbortController();
    const onClose = () => disconnect.abort();
    res.once('close', onClose);
    if (res.destroyed) onClose();
    const deadline = AbortSignal.any([
      disconnect.signal,
      AbortSignal.timeout(Math.max(0, Math.min(120_000, Date.parse(actor.expiresAt) - Date.now()))),
    ]);
    let slot: ReturnType<typeof input.register> | undefined;
    const objectId = (value: unknown) =>
      Types.ObjectId.createFromHexString(workspaceDocumentIdSchema.parse(value).toLowerCase());
    try {
      releaseAdmission = await acquireAdmission(deadline);
      deadline.throwIfAborted();
      if (!input.ready()) throw new UploadError('DEPENDENCY_UNAVAILABLE');
      const workspace = objectId(req.params.workspaceId);
      const channel = objectId(req.params.channelId);
      const workspaceId = workspace.toHexString();
      const channelId = channel.toHexString();
      const { recordings, files } = recordingCollections(input.database);
      const base = { workspaceId: workspace, channelId: channel, state: 'READY' as const };
      const result = await input.coordinator.run(
        { userId: actor.userId, workspaceId },
        async (held) => {
          const access = await input.access.resolveChannelAccessHeld(
            { identity: actor, workspaceId, channelId },
            held,
            () => input.queryMs,
          );
          if (access.channelType !== 'LIVE' || !access.canReadContent)
            throw new UploadError('NOT_FOUND');
          deadline.throwIfAborted();
          if (list) {
            const filters = listQuery.parse(req.query);
            const [timestamp, lastId, extra] = filters.cursor?.split('_') ?? [];
            const readyAt = timestamp ? new Date(timestamp) : undefined;
            if (
              filters.cursor &&
              (!readyAt || !Number.isFinite(readyAt.getTime()) || !lastId || extra !== undefined)
            ) {
              throw new z.ZodError([]);
            }
            const rows = await recordings
              .find(
                {
                  ...base,
                  readyAt: { $type: 'date' },
                  ...(filters.sessionId && { sessionId: objectId(filters.sessionId) }),
                  ...(readyAt &&
                    lastId && {
                      $or: [
                        { readyAt: { $lt: readyAt } },
                        { readyAt, _id: { $lt: objectId(lastId) } },
                      ],
                    }),
                },
                query,
              )
              .sort({ readyAt: -1, _id: -1 })
              .limit(21)
              .toArray();
            const page = rows.slice(0, 20);
            const last = page.at(-1);
            deadline.throwIfAborted();
            res.set('Cache-Control', 'private, no-store').json({
              recordings: page.map((row) => ({
                recordingId: row._id.toHexString(),
                sessionId: row.sessionId.toHexString(),
                readyAt: row.readyAt!.toISOString(),
              })),
              cursor:
                rows.length > 20 && last
                  ? last.readyAt!.toISOString() + '_' + last._id.toHexString()
                  : null,
            });
            return undefined;
          }
          const recording = await recordings.findOne(
            { ...base, _id: objectId(req.params.recordingId) },
            query,
          );
          if (!recording?.storedReceipt?.fileId.equals(recording.fileId))
            throw new UploadError('NOT_FOUND');
          const file = await files.findOne(
            {
              _id: recording.fileId,
              workspaceId: workspace,
              purpose: 'RECORDING',
              state: 'READY',
              storageBucket: input.bucket,
              mimeType: 'video/mp4',
              'binding.recordingId': recording._id,
              'binding.attemptId': recording.attemptId,
              'binding.generation': recording.generation,
            },
            query,
          );
          if (!file?.byteSize || !Number.isSafeInteger(file.byteSize) || file.byteSize < 1) {
            throw new UploadError('NOT_FOUND');
          }
          const range = downloadRange(
            req.method === 'GET' && req.get('If-Range') === undefined
              ? req.get('Range')
              : undefined,
            file.byteSize,
          );
          if (!range) {
            res
              .status(416)
              .set({
                'Content-Range': 'bytes */' + file.byteSize,
                'Cache-Control': 'private, no-store',
              })
              .end();
            return undefined;
          }
          deadline.throwIfAborted();
          if (req.method !== 'HEAD') slot = input.register({ actor, workspaceId, channelId });
          return { file, range };
        },
        { signal: deadline },
      );
      // Metadata admission ends before streaming. Active byte transfers remain
      // bounded by the shared download registry and its Workspace quota.
      releaseAdmission();
      if (!result) return;
      const { file, range } = result;
      const headers = {
        'Content-Type': 'video/mp4',
        'Cache-Control': 'private, no-store',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(range.end - range.start + 1),
        'X-Accel-Buffering': 'no',
        ...(range.partial && {
          'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + range.size,
        }),
      };
      if (req.method === 'HEAD') {
        deadline.throwIfAborted();
        res.status(200).set(headers).end();
        return;
      }
      const signal = slot ? AbortSignal.any([deadline, slot.signal]) : deadline;
      signal.throwIfAborted();
      const buffer = new PassThrough({ highWaterMark: 64 * 1024 });
      const source = buffer.iterator();
      let storageError: unknown;
      const reading = input.storage
        .readTo(file.storageKey, buffer, signal, range)
        .catch((error: unknown) => {
          storageError = error;
          buffer.destroy(error instanceof Error ? error : new Error('Recording read failed'));
        });
      try {
        const first = await source.next();
        signal.throwIfAborted();
        if (first.done) throw new UploadError('DEPENDENCY_UNAVAILABLE');
        res.status(range.partial ? 206 : 200).set(headers);
        await pipeline(
          (async function* () {
            yield first.value;
            yield* source;
          })(),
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
      if (res.headersSent) {
        if (!res.destroyed) res.destroy();
      } else if (!res.destroyed) {
        const code =
          error instanceof z.ZodError
            ? 'VALIDATION_ERROR'
            : error instanceof UploadError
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
        authFailure(res, code, 'Không thể mở bản ghi.');
      }
    } finally {
      slot?.release();
      res.off('close', onClose);
      releaseAdmission?.();
    }
  };

  const base = '/:workspaceId/channels/:channelId/recordings';
  router.get(base, input.httpAuth.requireAuth, open(true));
  router.get(base + '/:recordingId/content', input.httpAuth.requireAuth, open(false));
  return router;
}
