import { randomUUID } from 'node:crypto';
import express from 'express';
import type { ErrorRequestHandler, Router } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { commonErrorHttpStatus, systemStatusSchema } from '@colearnia/contracts';
import type { SystemStatus } from '@colearnia/contracts';
import type { AppConfig } from './config/env.js';
import { logger } from './lib/logger.js';
import { createHttpAdmission } from './security/admission.js';
import { createSecurityAudit } from './security/audit.js';

export function createApp(
  config: AppConfig,
  getStatus: () => SystemStatus,
  authRouter?: Router,
  workspaceRouter?: Router,
  mediaRouter?: Router,
  textRouter?: Router,
  liveChannelRouter?: Router,
  upload?: { router: Router; ready: () => boolean },
  invitationJoinRouter?: Router,
) {
  const app = express();
  const securityAudit = createSecurityAudit();
  app.disable('x-powered-by');
  if (config.AUTH_TRUST_PROXY) app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.locals.requestId = randomUUID();
    res.setHeader('X-Request-Id', res.locals.requestId as string);
    // Mounted routers temporarily strip their prefix from req.url. Capture the
    // original path before dispatch, without retaining the request in log data.
    const requestPath = req.path;
    res.once('finish', () =>
      securityAudit(requestPath, req.method, res.statusCode, res.locals.requestId as string),
    );
    next();
  });
  app.use(helmet());
  app.use(cors({ origin: config.APP_ORIGIN, credentials: true }));
  app.use(createHttpAdmission(config.SECURITY_LIMITS_JSON?.http));
  app.use('/api/v1/auth', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  if (mediaRouter) {
    app.use('/api/v1/live-sessions', (_req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    });
  }
  app.use(express.json({ limit: '32kb' }));
  if (authRouter) app.use('/api/v1/auth', authRouter);
  if (upload) {
    app.use('/api/v1/channels', upload.router);
    app.get('/health/uploads', (_req, res) => {
      const ready = upload.ready();
      res.setHeader('Cache-Control', 'no-store');
      res.status(ready ? 200 : 503).json({ data: { ready }, requestId: res.locals.requestId });
    });
  }
  if (textRouter) app.use('/api/v1/channels', textRouter);
  if (liveChannelRouter) app.use('/api/v1/channels', liveChannelRouter);
  if (invitationJoinRouter) app.use('/api/v1/invitations', invitationJoinRouter);
  if (workspaceRouter) app.use('/api/v1/workspaces', workspaceRouter);
  if (mediaRouter) app.use('/api/v1/live-sessions', mediaRouter);

  app.get('/health/live', (_req, res) => {
    res.json({ data: { status: 'alive' }, requestId: res.locals.requestId });
  });

  app.get('/health/ready', (_req, res) => {
    const status = systemStatusSchema.parse(getStatus());
    res.status(status.ready ? 200 : 503).json({ data: status, requestId: res.locals.requestId });
  });

  app.get('/api/v1/system/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ data: systemStatusSchema.parse(getStatus()), requestId: res.locals.requestId });
  });

  // Feature modules register verified handlers before the generic 404.
  app.use((_req, res) => {
    res.status(commonErrorHttpStatus.NOT_FOUND).json({
      error: { code: 'NOT_FOUND', message: 'Không tìm thấy đường dẫn.' },
      requestId: res.locals.requestId,
    });
  });

  const handleError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    if (error instanceof SyntaxError && 'body' in error) {
      res.status(commonErrorHttpStatus.INVALID_JSON).json({
        error: { code: 'INVALID_JSON', message: 'Nội dung JSON không hợp lệ.' },
        requestId: res.locals.requestId,
      });
      return;
    }
    const tooLarge =
      typeof error === 'object' &&
      error !== null &&
      'type' in error &&
      error.type === 'entity.too.large';
    if (tooLarge) {
      res.status(commonErrorHttpStatus.PAYLOAD_TOO_LARGE).json({
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Nội dung gửi vượt giới hạn.' },
        requestId: res.locals.requestId,
      });
      return;
    }
    logger.error({ requestId: res.locals.requestId }, 'Request failed');
    res.status(commonErrorHttpStatus.INTERNAL_ERROR).json({
      error: { code: 'INTERNAL_ERROR', message: 'Có lỗi xử lý yêu cầu.' },
      requestId: res.locals.requestId,
    });
  };
  app.use(handleError);
  return app;
}
