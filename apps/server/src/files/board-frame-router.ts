import { Router, json } from 'express';
import { ZodError } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  boardFramePrepareSchema,
  boardFrameCommitSchema,
  boardFrameResumeSchema,
  boardFrameRequestSchema,
  workspaceDocumentIdSchema,
  attachmentUploadInputSchema,
  commonErrorCodeSchema,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  BoardFrameRequest,
  LiveContext,
  MainBoardEvent,
} from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { AuthResponse, createHttpAuth } from '../auth/http-auth.js';
import type { createMainBoardRuntime } from '../live/board/main-board-runtime.js';
import { UploadError } from './upload-error.js';
import type { createBoardFrameService, FrameFile } from './board-frame-service.js';

type BoardRuntime = ReturnType<typeof createMainBoardRuntime>;
export type BoardFrameGate = <T>(
  request: BoardFrameRequest,
  actor: AuthenticatedContext,
  work: (access: {
    context: LiveContext;
    board: BoardRuntime;
    resolved: Parameters<BoardRuntime['execute']>[1];
    refresh(): Parameters<BoardRuntime['execute']>[1];
    publish(event: MainBoardEvent): void;
  }) => Promise<T> | T,
) => Promise<T>;

export function createBoardFrameRouter(input: {
  auth: ReturnType<typeof createHttpAuth>;
  service: ReturnType<typeof createBoardFrameService>;
  gate: BoardFrameGate;
}) {
  const router = Router();
  const { service, gate } = input;
  const failure = (res: AuthResponse, error: unknown) => {
    const code =
      error instanceof ZodError || error instanceof SyntaxError
        ? 'VALIDATION_ERROR'
        : error instanceof UploadError
          ? error.code
          : (commonErrorCodeSchema.safeParse(error instanceof Error ? error.message : '').data ??
            'DEPENDENCY_UNAVAILABLE');
    if (!res.headersSent && !res.destroyed)
      authFailure(res, code, 'Không thể xử lý frame của nhóm.');
  };
  function assertIntent(
    file: FrameFile,
    request: BoardFrameRequest,
    actor: AuthenticatedContext,
    access: Parameters<Parameters<BoardFrameGate>[2]>[0],
    allowBound = false,
  ) {
    const allocation = file.boardFrame.allocation;
    if (
      !isDeepStrictEqual(allocation.context, request.payload.board) ||
      allocation.owner.participantId !== access.context.participantId ||
      (file.state !== 'STAGED' && !(allowBound && file.state === 'READY' && file.boardFrame.bind))
    )
      throw new UploadError('FORBIDDEN');
    const result = access.board.resolveIntent(
      {
        auth: actor,
        socketId: request.socketId,
        context: allocation.context,
        intentId: allocation.intentId,
        owner: allocation.owner,
      },
      access.context,
      access.refresh().source,
    );
    if (!result.ok) throw new UploadError(result.errorCode);
  }
  router.post(
    '/frames/prepare',
    input.auth.requireAuth,
    input.auth.requireCsrf,
    json({ limit: '16kb' }),
    async (req, res: AuthResponse) => {
      const actor = requireVerifiedSession(res)?.context;
      if (!actor) return;
      try {
        const parsed = boardFramePrepareSchema.safeParse(req.body);
        if (!parsed.success) throw new UploadError('VALIDATION_ERROR');
        const request = parsed.data;
        const data = await service.admitted(() =>
          gate(request, actor, async (access) => {
            access.board.validateFrame(request, access.resolved);
            const resolved = access.board.resolveIntent(
              {
                auth: actor,
                socketId: request.socketId,
                context: request.intent.context,
                owner: request.intent.owner,
                intentId: request.intent.intentId,
              },
              access.context,
              access.resolved.source,
            );
            if (!resolved.ok) throw new UploadError(resolved.errorCode);
            if (!isDeepStrictEqual(request.payload.board, resolved.intent.context))
              throw new UploadError('CONFLICT');
            const file = await service.prepare(resolved.intent, access.context);
            return { fileId: file._id.toHexString(), limits: service.config };
          }),
        );
        res.setHeader('Cache-Control', 'no-store');
        res.json({ data, requestId: res.locals.requestId });
      } catch (error) {
        failure(res, error);
      }
    },
  );
  router.put(
    '/frames/:fileId',
    input.auth.requireAuth,
    input.auth.requireCsrf,
    async (req, res: AuthResponse) => {
      const actor = requireVerifiedSession(res)?.context;
      if (!actor) return;
      const cancellation = new AbortController();
      const abort = () => cancellation.abort();
      req.once('aborted', abort);
      res.once('close', abort);
      try {
        if (!req.is('multipart/form-data') || req.get('Content-Encoding'))
          throw new UploadError('UNSUPPORTED_MEDIA_TYPE');
        const fileId = workspaceDocumentIdSchema.safeParse(req.params.fileId);
        const header = req.get('X-Board-Context');
        if (!header || header.length > 8192 || !fileId.success)
          throw new UploadError('VALIDATION_ERROR');
        const request = boardFrameRequestSchema.parse(JSON.parse(header));
        const claim = attachmentUploadInputSchema.safeParse({
          byteSize: req.get('X-Upload-Bytes'),
          sha256: req.get('X-Upload-Sha256'),
        });
        if (!claim.success) throw new UploadError('VALIDATION_ERROR');
        const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(30_000)]);
        const data = await service.admitted(async () => {
          const file = await service.row(fileId.data);
          const recheck = () =>
            gate(request, actor, (access) => {
              access.board.validateFrame(request, access.resolved);
              assertIntent(file, request, actor, access);
            });
          const slot = await gate(request, actor, (access) => {
            access.board.validateFrame(request, access.resolved);
            assertIntent(file, request, actor, access);
            return service.register(access.context);
          });
          try {
            return await service.upload(
              file,
              req,
              claim.data.byteSize,
              claim.data.sha256,
              AbortSignal.any([signal, slot.signal]),
              recheck,
            );
          } finally {
            slot.release();
          }
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json({ data, requestId: res.locals.requestId });
      } catch (error) {
        failure(res, error);
      } finally {
        req.off('aborted', abort);
        res.off('close', abort);
      }
    },
  );
  router.post(
    '/frames/commit',
    input.auth.requireAuth,
    input.auth.requireCsrf,
    json({ limit: '16kb' }),
    async (req, res: AuthResponse) => {
      const actor = requireVerifiedSession(res)?.context;
      if (!actor) return;
      try {
        const request = boardFrameCommitSchema.parse(req.body);
        const data = await service.admitted(async () => {
          const file = await service.row(request.fileId);
          await service.verifyObject(file);
          // Storage I/O happens before the short gate. No object can be bound if
          // its identity/length is missing, even when metadata claims STORED.
          return gate(request, actor, async (access) => {
            const intent = access.board.validateFrameCommit(request, access.resolved);
            if (
              file.boardFrame.allocation.owner.participantId !== access.context.participantId ||
              file.boardFrame.allocation.intentId !== request.intentId ||
              !isDeepStrictEqual(file.boardFrame.allocation.context, request.payload.board)
            )
              throw new UploadError('FORBIDDEN');
            if (intent) assertIntent(file, request, actor, access, true);
            const frame = await service.bind(file);
            try {
              access.board.validateFrameCommit(request, access.refresh());
              await service.publish(file);
              const event = access.board.publishFrame(request, access.refresh(), frame);
              access.publish(event);
              return event;
            } catch (error) {
              // Exact owned ref; a late compensation cannot retire a replacement.
              await service.release(await service.row(request.fileId));
              throw error;
            }
          });
        });
        res.setHeader('Cache-Control', 'no-store');
        res.json({ data, requestId: res.locals.requestId });
      } catch (error) {
        failure(res, error);
      }
    },
  );
  router.post(
    '/frames/resume',
    input.auth.requireAuth,
    input.auth.requireCsrf,
    json({ limit: '16kb' }),
    async (req, res: AuthResponse) => {
      const actor = requireVerifiedSession(res)?.context;
      if (!actor) return;
      try {
        const request = boardFrameResumeSchema.parse(req.body);
        await service.admitted(() =>
          gate(request, actor, async (access) => {
            const released = await service.resumed(request, access.context);
            let state: ReturnType<typeof access.board.validateFrame>;
            try {
              state = access.board.validateFrame(request, access.resolved);
            } catch (error) {
              if (released) return;
              throw error;
            }
            if (released && state.frame?.frameId !== request.frameId) return;
            if (
              !state.frame ||
              state.frame.frameId !== request.frameId ||
              state.version !== request.baseVersion
            )
              throw new UploadError('CONFLICT');
            const file = await service.row(state.frame.fileId);
            access.board.beginFrameResume(request, access.resolved);
            // Revoke reads durably before removing the runtime frame. A retry of
            // the same release is safe if the first ACK was lost.
            if (!released) await service.release(file);
            const { event } = access.board.resumeFrame(request, access.refresh());
            access.publish(event);
          }),
        );
        res.setHeader('Cache-Control', 'no-store');
        res.json({ data: { resumed: true }, requestId: res.locals.requestId });
      } catch (error) {
        failure(res, error);
      }
    },
  );
  router.get('/frames/:fileId/content', input.auth.requireAuth, async (req, res: AuthResponse) => {
    const actor = requireVerifiedSession(res)?.context;
    if (!actor) return;
    const cancellation = new AbortController();
    const abort = () => cancellation.abort();
    res.once('close', abort);
    try {
      const header = req.get('X-Board-Context');
      if (!header || header.length > 8192) throw new UploadError('VALIDATION_ERROR');
      const request = boardFrameRequestSchema.parse(JSON.parse(header));
      const fileId = workspaceDocumentIdSchema.parse(req.params.fileId);
      await service.admitted(async () => {
        const check = () =>
          gate(request, actor, (access) => {
            const state = access.board.validateFrame(request, access.resolved);
            if (state.frame?.fileId !== fileId) throw new UploadError('NOT_FOUND');
          });
        await check();
        const slot = await gate(request, actor, (access) => {
          const state = access.board.validateFrame(request, access.resolved);
          if (state.frame?.fileId !== fileId) throw new UploadError('NOT_FOUND');
          return service.register(access.context);
        });
        const abortTransfer = () => {
          res.destroy();
        };
        slot.signal.addEventListener('abort', abortTransfer, { once: true });
        let settle = () => {};
        const flushed = new Promise<void>((resolve) => {
          settle = () => {
            res.off('finish', settle);
            res.off('close', settle);
            resolve();
          };
          res.once('finish', settle);
          res.once('close', settle);
        });
        try {
          const file = await service.row(fileId);
          const bytes = await service.read(
            file,
            AbortSignal.any([cancellation.signal, slot.signal, AbortSignal.timeout(15_000)]),
          );
          // Complete sending under the authority gate, after the storage wait.
          await gate(request, actor, (access) => {
            const state = access.board.validateFrame(request, access.resolved);
            if (
              state.frame?.fileId !== fileId ||
              cancellation.signal.aborted ||
              slot.signal.aborted
            )
              throw new UploadError('NOT_FOUND');
            res.set({
              'Cache-Control': 'no-store, private',
              'Content-Type': 'image/png',
              'Content-Length': String(bytes.length),
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(bytes);
          });
          // Keep the abortable transfer registered through backpressure/flush,
          // while the Workspace gate is already free for revocation.
          await flushed;
        } finally {
          settle();
          slot.signal.removeEventListener('abort', abortTransfer);
          slot.release();
        }
      });
    } catch (error) {
      failure(res, error);
    } finally {
      res.off('close', abort);
    }
  });
  return router;
}
