import type { Router } from 'express';
import {
  memberListQuerySchema,
  memberMutationSchema,
  memberRoleMutationSchema,
  memberPageResponseSchema,
  memberOperationResponseSchema,
  workspaceParamsSchema,
  workspaceMemberParamsSchema,
  requestIdSchema,
} from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { createHttpAuth } from '../auth/http-auth.js';
import { MemberError } from './member-service.js';
import type { createMemberService } from './member-service.js';
import { WorkspaceAccessError } from './access-service.js';
import { AccessRevocationError } from './access-revocation.js';
import { CoordinationError } from '../lib/operation-coordinator.js';

export function installMemberRoutes(
  router: Router,
  auth: ReturnType<typeof createHttpAuth>,
  service: ReturnType<typeof createMemberService>,
) {
  router.get('/:workspaceId/members', auth.requireAuth, async (req, res, next) => {
    const verified = requireVerifiedSession(res);
    if (!verified) return;
    const params = workspaceParamsSchema.safeParse(req.params);
    if (!params.success) return authFailure(res, 'NOT_FOUND', 'Không tìm thấy Workspace.');
    const query = memberListQuerySchema.safeParse(req.query);
    if (!query.success)
      return authFailure(res, 'VALIDATION_ERROR', 'Tham số danh sách không hợp lệ.');
    try {
      res.json(
        memberPageResponseSchema.parse({
          data: await service.list(
            verified.context,
            params.data.workspaceId.toLowerCase(),
            query.data,
          ),
          requestId: res.locals.requestId,
        }),
      );
    } catch (error) {
      failure(error, res, next);
    }
  });
  for (const action of ['patch', 'delete'] as const) {
    router[action](
      '/:workspaceId/members/:userId',
      auth.requireAuth,
      auth.requireCsrf,
      async (req, res, next) => {
        const verified = requireVerifiedSession(res);
        if (!verified) return;
        const params = workspaceMemberParamsSchema.safeParse(req.params);
        if (!params.success) return authFailure(res, 'NOT_FOUND', 'Không tìm thấy thành viên.');
        const input = (
          action === 'patch' ? memberRoleMutationSchema : memberMutationSchema
        ).safeParse(req.body);
        if (!input.success)
          return authFailure(res, 'VALIDATION_ERROR', 'Yêu cầu thành viên không hợp lệ.');
        try {
          const result = await service.mutate(
            verified.context,
            params.data.workspaceId.toLowerCase(),
            params.data.userId.toLowerCase(),
            input.data,
          );
          res.status(result.status === 'pending' ? 202 : 200).json(
            memberOperationResponseSchema.parse({
              data: result,
              requestId: res.locals.requestId,
            }),
          );
        } catch (error) {
          failure(error, res, next);
        }
      },
    );
  }
  router.get(
    '/:workspaceId/member-operations/:operationId',
    auth.requireAuth,
    async (req, res, next) => {
      const verified = requireVerifiedSession(res);
      if (!verified) return;
      const params = workspaceParamsSchema.safeParse({ workspaceId: req.params['workspaceId'] });
      const operation = requestIdSchema.safeParse(req.params['operationId']);
      if (!params.success || !operation.success)
        return authFailure(res, 'NOT_FOUND', 'Không tìm thấy thao tác.');
      try {
        res.json(
          memberOperationResponseSchema.parse({
            data: await service.readOperation(
              verified.context,
              params.data.workspaceId.toLowerCase(),
              operation.data,
            ),
            requestId: res.locals.requestId,
          }),
        );
      } catch (error) {
        failure(error, res, next);
      }
    },
  );
}
function failure(
  error: unknown,
  res: Parameters<typeof authFailure>[0],
  next: (error: unknown) => void,
) {
  if (
    error instanceof MemberError ||
    error instanceof WorkspaceAccessError ||
    error instanceof AccessRevocationError
  ) {
    return authFailure(
      res,
      error.code,
      error.code === 'CONFLICT'
        ? 'Dữ liệu đã thay đổi. Hãy kiểm tra kết quả hoặc tải lại danh sách trước khi thao tác mới.'
        : 'Chưa xử lý được yêu cầu thành viên. Hãy kiểm tra quyền và thử lại phù hợp.',
    );
  }
  if (error instanceof CoordinationError)
    return authFailure(res, 'SERVER_BUSY', 'Hệ thống đang bận. Vui lòng kiểm tra lại kết quả.');
  next(error);
}
