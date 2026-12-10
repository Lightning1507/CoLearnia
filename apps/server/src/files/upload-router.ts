import { Router } from 'express';
import {
  attachmentBytes,
  attachmentRequestBytes,
  attachmentUploadIdSchema,
  attachmentUploadInputSchema,
  attachmentUploadStatusSchema,
  directMessageScopeSchema,
  workspaceDocumentIdSchema,
} from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { AuthResponse, createHttpAuth } from '../auth/http-auth.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import { WorkspaceAccessError } from '../workspaces/access-service.js';
import { requestMeetingGate } from './meeting-file-context.js';
import type { ResolveMeetingFile } from './meeting-file-context.js';
import { SendDenied } from '../messaging/meeting-send.js';
import { UploadError } from './upload-error.js';
import type { createUploadService } from './upload-service.js';

function sendFailure(res: AuthResponse, error: unknown) {
  if (
    error instanceof UploadError ||
    error instanceof WorkspaceAccessError ||
    error instanceof SendDenied
  ) {
    authFailure(
      res,
      error.code,
      error instanceof UploadError ? error.message : 'Không thể mở phạm vi upload.',
    );
  } else if (error instanceof CoordinationError && error.code === 'BUSY') {
    authFailure(res, 'SERVER_BUSY', 'Upload đang quá tải.');
  } else {
    authFailure(res, 'DEPENDENCY_UNAVAILABLE', 'Upload chưa xác nhận được. Tra lại bằng uploadId.');
  }
}

export function createUploadRouter(
  auth: ReturnType<typeof createHttpAuth>,
  service: () => ReturnType<typeof createUploadService> | undefined,
  ready: () => boolean,
  resolveMeetingFile?: ResolveMeetingFile,
  direct = false,
) {
  const router = Router();
  router.get(
    direct ? '/:workspaceId/direct-conversations/:conversationId/uploads' : '/:channelId/uploads',
    auth.requireAuth,
    (_req, res: AuthResponse) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ data: { ready: ready() }, requestId: res.locals.requestId });
    },
  );
  const url = direct
    ? '/:workspaceId/direct-conversations/:conversationId/uploads/:uploadId'
    : '/:channelId/uploads/:uploadId';
  function scope(params: Record<string, unknown>) {
    if (direct) {
      const parsed = directMessageScopeSchema.safeParse({
        workspaceId: params.workspaceId,
        conversationId: params.conversationId,
      });
      if (!parsed.success) throw new UploadError('VALIDATION_ERROR');
      return parsed.data;
    }
    const channelId = workspaceDocumentIdSchema.safeParse(params.channelId);
    if (!channelId.success) throw new UploadError('VALIDATION_ERROR');
    return { channelId: channelId.data };
  }
  router.get(url, auth.requireAuth, async (req, res: AuthResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = requireVerifiedSession(res)?.context;
    if (!actor) return;
    const uploadId = attachmentUploadIdSchema.safeParse(req.params.uploadId);
    try {
      if (!uploadId.success) throw new UploadError('VALIDATION_ERROR');
      const backend = service();
      if (!backend) throw new UploadError('DEPENDENCY_UNAVAILABLE');
      const data = await backend.status(
        {
          actor,
          ...scope(req.params),
          uploadId: uploadId.data.toLowerCase(),
          ...(!direct && { meeting: requestMeetingGate(req, actor, resolveMeetingFile) }),
        },
        AbortSignal.timeout(5000),
      );
      res.json({ data: attachmentUploadStatusSchema.parse(data), requestId: res.locals.requestId });
    } catch (error) {
      sendFailure(res, error);
    }
  });
  // Close early-rejected connections instead of draining a body the server has not admitted.
  router.put(
    url,
    (req, res, next) => {
      if (!req.complete) res.setHeader('Connection', 'close');
      next();
    },
    auth.requireAuth,
    auth.requireCsrf,
    async (req, res: AuthResponse) => {
      const actor = requireVerifiedSession(res)?.context;
      if (!actor) return;
      const cancellation = new AbortController();
      const abort = () => cancellation.abort(new UploadError('DEPENDENCY_UNAVAILABLE'));
      req.once('aborted', abort);
      res.once('close', abort);
      try {
        if (req.destroyed || res.destroyed) return;
        const uploadId = attachmentUploadIdSchema.safeParse(req.params.uploadId);
        if (!uploadId.success) throw new UploadError('VALIDATION_ERROR');
        if (!req.is('multipart/form-data') || req.get('Content-Encoding'))
          throw new UploadError('UNSUPPORTED_MEDIA_TYPE');
        const length = req.get('Content-Length');
        const byteSize = req.get('X-Upload-Bytes');
        if (
          (length && Number(length) > attachmentRequestBytes) ||
          Number(byteSize) > attachmentBytes
        )
          throw new UploadError('PAYLOAD_TOO_LARGE');
        const input = attachmentUploadInputSchema.safeParse({
          byteSize,
          sha256: req.get('X-Upload-Sha256'),
        });
        if (!input.success) throw new UploadError('VALIDATION_ERROR');
        const backend = service();
        if (!backend) throw new UploadError('DEPENDENCY_UNAVAILABLE');
        const data = attachmentUploadStatusSchema.parse(
          await backend.upload(
            {
              actor,
              ...scope(req.params),
              uploadId: uploadId.data.toLowerCase(),
              ...(!direct && { meeting: requestMeetingGate(req, actor, resolveMeetingFile) }),
            },
            { ...input.data, request: req, signal: cancellation.signal },
            length ? Number(length) : attachmentRequestBytes,
          ),
        );
        res.status(data.state === 'UPLOADING' ? 202 : 200).json({
          data,
          requestId: res.locals.requestId,
        });
      } catch (error) {
        if (!res.destroyed) sendFailure(res, error);
      } finally {
        req.off('aborted', abort);
        res.off('close', abort);
      }
    },
  );
  return router;
}
