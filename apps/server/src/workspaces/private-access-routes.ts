import type { Router } from 'express';
import { z } from 'zod';
import {
  privateAccessMutationSchema,
  privateAccessQuerySchema,
  privateAccessPageResponseSchema,
  privateAccessOperationResponseSchema,
  requestIdSchema,
  workspaceDocumentIdSchema,
} from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { createHttpAuth } from '../auth/http-auth.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import { isDatabaseUnavailableError } from '../lib/database.js';
import { PrivateAccessError } from './private-access-service.js';
import type { createPrivateAccessService } from './private-access-service.js';
import { WorkspaceAccessError } from './access-service.js';
import { AccessRevocationError } from './access-revocation.js';
const paramsSchema = z.object({
  workspaceId: workspaceDocumentIdSchema,
  channelId: workspaceDocumentIdSchema,
});
export function installPrivateAccessRoutes(
  router: Router,
  auth: ReturnType<typeof createHttpAuth>,
  service: ReturnType<typeof createPrivateAccessService>,
) {
  const root = '/:workspaceId/channels/:channelId';
  router.get(root + '/access-grants', auth.requireAuth, async (req, res, next) => {
    const verified = requireVerifiedSession(res);
    if (!verified) return;
    const params = paramsSchema.safeParse(req.params),
      query = privateAccessQuerySchema.safeParse(req.query);
    if (!params.success) return authFailure(res, 'NOT_FOUND', 'Không tìm thấy kênh.');
    if (!query.success)
      return authFailure(res, 'VALIDATION_ERROR', 'Tham số danh sách không hợp lệ.');
    try {
      res.json(
        privateAccessPageResponseSchema.parse({
          data: await service.list(
            verified.context,
            params.data.workspaceId.toLowerCase(),
            params.data.channelId.toLowerCase(),
            query.data,
          ),
          requestId: res.locals.requestId,
        }),
      );
    } catch (error) {
      failure(error, res, next);
    }
  });
  for (const method of ['put', 'delete'] as const)
    router[method](
      root + '/access-grants/:membershipId',
      auth.requireAuth,
      auth.requireCsrf,
      async (req, res, next) => {
        const verified = requireVerifiedSession(res);
        if (!verified) return;
        const params = paramsSchema
          .extend({ membershipId: workspaceDocumentIdSchema })
          .safeParse(req.params);
        const input = privateAccessMutationSchema.safeParse(req.body);
        if (!params.success)
          return authFailure(res, 'NOT_FOUND', 'Không tìm thấy kênh hoặc thành viên.');
        if (!input.success)
          return authFailure(res, 'VALIDATION_ERROR', 'Yêu cầu cấp quyền không hợp lệ.');
        try {
          const result = await service.mutate(
            verified.context,
            params.data.workspaceId.toLowerCase(),
            params.data.channelId.toLowerCase(),
            params.data.membershipId.toLowerCase(),
            method === 'put' ? 'ADD' : 'REMOVE',
            input.data,
          );
          res.status(result.status === 'pending' ? 202 : 200).json(
            privateAccessOperationResponseSchema.parse({
              data: result,
              requestId: res.locals.requestId,
            }),
          );
        } catch (error) {
          failure(error, res, next);
        }
      },
    );
  router.get(root + '/access-operations/:operationId', auth.requireAuth, async (req, res, next) => {
    const verified = requireVerifiedSession(res);
    if (!verified) return;
    const params = paramsSchema.extend({ operationId: requestIdSchema }).safeParse(req.params);
    if (!params.success) return authFailure(res, 'NOT_FOUND', 'Không tìm thấy thao tác.');
    try {
      res.json(
        privateAccessOperationResponseSchema.parse({
          data: await service.readOperation(
            verified.context,
            params.data.workspaceId.toLowerCase(),
            params.data.channelId.toLowerCase(),
            params.data.operationId,
          ),
          requestId: res.locals.requestId,
        }),
      );
    } catch (error) {
      failure(error, res, next);
    }
  });
}
function failure(
  error: unknown,
  res: Parameters<typeof authFailure>[0],
  next: (error: unknown) => void,
) {
  if (
    error instanceof PrivateAccessError ||
    error instanceof WorkspaceAccessError ||
    error instanceof AccessRevocationError
  )
    return authFailure(
      res,
      error.code,
      error.code === 'CONFLICT'
        ? 'Quyền đã thay đổi. Kiểm tra kết quả hoặc tải lại trước khi thực hiện yêu cầu mới.'
        : 'Chưa xử lý được yêu cầu quyền PRIVATE.',
    );
  if (error instanceof CoordinationError)
    return authFailure(res, 'SERVER_BUSY', 'Hệ thống đang bận. Hãy kiểm tra lại kết quả.');
  if (isDatabaseUnavailableError(error))
    return authFailure(
      res,
      'DEPENDENCY_UNAVAILABLE',
      'Chưa xác nhận được kết quả. Hãy kiểm tra lại thao tác.',
    );
  next(error);
}
