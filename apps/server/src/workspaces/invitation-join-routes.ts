import { Router } from 'express';
import {
  invitationPreviewResponseSchema,
  invitationAcceptResponseSchema,
} from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { createHttpAuth } from '../auth/http-auth.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import { InvitationError } from './invitation-service.js';
import type { createInvitationJoinService } from './invitation-join-service.js';

export function createInvitationJoinRouter(
  auth: ReturnType<typeof createHttpAuth>,
  service: ReturnType<typeof createInvitationJoinService>,
) {
  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  for (const action of ['preview', 'accept', 'accept-status'] as const) {
    router.post(
      '/' + action,
      action === 'preview' ? auth.optionalAuth : auth.requireAuth,
      action === 'preview' ? auth.requireBootstrapCsrf : auth.requireCsrf,
      async (req, res, next) => {
        try {
          const verified = action === 'preview' ? res.locals.auth : requireVerifiedSession(res);
          if (action !== 'preview' && !verified) return;
          const data =
            action === 'preview'
              ? await service.preview(req.body, verified?.context)
              : action === 'accept'
                ? await service.accept(verified!.context, req.body)
                : await service.status(verified!.context, req.body);
          const schema =
            action === 'preview' ? invitationPreviewResponseSchema : invitationAcceptResponseSchema;
          res.json(schema.parse({ data, requestId: res.locals.requestId }));
        } catch (error) {
          if (error instanceof InvitationError)
            return authFailure(
              res,
              error.code,
              error.code === 'NOT_FOUND'
                ? 'Link mời không còn hợp lệ.'
                : error.code === 'CONFLICT'
                  ? 'Lời mời hoặc trạng thái thành viên đã thay đổi. Hãy kiểm tra lại trước khi xác nhận.'
                  : 'Chưa xác nhận được kết quả. Hãy kiểm tra lại.',
            );
          if (error instanceof CoordinationError)
            return authFailure(res, 'SERVER_BUSY', 'Hệ thống đang bận. Hãy kiểm tra lại kết quả.');
          next(error);
        }
      },
    );
  }
  return router;
}
