import type { Router } from 'express';
import {
  invitationStateResponseSchema,
  invitationOperationResponseSchema,
  workspaceParamsSchema,
  requestIdSchema,
} from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { createHttpAuth } from '../auth/http-auth.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import { WorkspaceAccessError } from './access-service.js';
import { InvitationError } from './invitation-service.js';
import type { createInvitationService } from './invitation-service.js';

export function installInvitationRoutes(
  router: Router,
  auth: ReturnType<typeof createHttpAuth>,
  service: ReturnType<typeof createInvitationService>,
) {
  const base = '/:workspaceId/invitations';
  for (const [method, suffix, action] of [
    ['get', '', null],
    ['get', '/operations/:operationId', null],
    ['post', '', 'CREATE'],
    ['delete', '/current', 'DISABLE'],
    ['post', '/regenerate', 'ROTATE'],
  ] as const) {
    router[method](
      base + suffix,
      auth.requireAuth,
      ...(action ? [auth.requireCsrf] : []),
      async (req, res, next) => {
        const verified = requireVerifiedSession(res);
        if (!verified) return;
        const params = workspaceParamsSchema.safeParse({ workspaceId: req.params['workspaceId'] });
        if (!params.success) return authFailure(res, 'NOT_FOUND', 'Không tìm thấy Workspace.');
        const rawOperation = req.params['operationId'];
        const operation =
          rawOperation === undefined ? undefined : requestIdSchema.safeParse(rawOperation);
        if (operation && !operation.success)
          return authFailure(res, 'VALIDATION_ERROR', 'Mã thao tác không hợp lệ.');
        try {
          const data = action
            ? await service.mutate(verified.context, params.data.workspaceId, action, req.body)
            : await service.read(verified.context, params.data.workspaceId, operation?.data);
          const schema =
            action || operation ? invitationOperationResponseSchema : invitationStateResponseSchema;
          res.json(schema.parse({ data, requestId: res.locals.requestId }));
        } catch (error) {
          if (error instanceof InvitationError || error instanceof WorkspaceAccessError)
            return authFailure(
              res,
              error.code,
              error.code === 'CONFLICT'
                ? 'Link mời đã thay đổi. Hãy tải trạng thái hiện hành trước thao tác mới.'
                : 'Chưa xử lý được link mời. Hãy kiểm tra quyền hoặc kiểm tra lại kết quả.',
            );
          if (error instanceof CoordinationError)
            return authFailure(res, 'SERVER_BUSY', 'Hệ thống đang bận. Hãy kiểm tra lại kết quả.');
          next(error);
        }
      },
    );
  }
}
