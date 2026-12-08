import type { createHttpAuth } from '../auth/http-auth.js';
import { z } from 'zod';
import { authFailure } from '../auth/http-auth.js';
import { createAttachmentDownload } from './download-router.js';
import { logger } from '../lib/logger.js';
import { createR2Storage } from '../object-storage/r2-storage.js';
import { loadUploadConfig, preflightUpload, prepareUploadScratch } from './upload-preflight.js';
import { verifyPrivateUploadBucket } from './upload-privacy.js';
import { createUploadRouter } from './upload-router.js';
import { createUploadService } from './upload-service.js';
import { UploadError } from './upload-error.js';
import type { ResolveMeetingFile } from './meeting-file-context.js';
import type { SessionCleanupRequest } from '@colearnia/contracts';
import { createMeetingArtifactSweeper } from './meeting-artifact-sweeper.js';

export function createUploadRuntime(input: {
  httpAuth: ReturnType<typeof createHttpAuth>;
  database: Parameters<typeof createUploadService>[0]['database'];
  coordinator: Parameters<typeof createUploadService>[0]['coordinator'];
  access: Parameters<typeof createUploadService>[0]['access'];
  authReady: () => boolean;
  direct?: Parameters<typeof createUploadService>[0]['direct'];
  poolSize: number;
  env: NodeJS.ProcessEnv;
  resolveMeetingFile?: ResolveMeetingFile;
}) {
  let config: ReturnType<typeof loadUploadConfig>;
  try {
    config = loadUploadConfig(input.env, input.poolSize);
  } catch {
    logger.warn('Attachment upload configuration is missing or invalid. Admission remains closed.');
  }
  const storage = config && createR2Storage(config.r2);
  const lifetime = new AbortController();
  let validUntil = 0;
  let directFilesReady = false;
  let scratchFailure = false;
  let tick: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const ready = () =>
    !lifetime.signal.aborted &&
    !scratchFailure &&
    input.authReady() &&
    input.database.isConnected() &&
    Date.now() < validUntil;
  const direct: NonNullable<typeof input.direct> = (actor, scope, held, remaining) => {
    if (!directFilesReady || !input.direct) throw new UploadError('DEPENDENCY_UNAVAILABLE');
    return input.direct(actor, scope, held, remaining);
  };
  const service =
    config &&
    storage &&
    createUploadService({
      ...input,
      direct,
      storage,
      bucket: config.r2.bucket,
      budget: config.budget,
      ready,
      reportCleanupFailure: () => logger.warn('An attachment still requires byte cleanup.'),
      reportScratchFailure: () => {
        scratchFailure = true;
        logger.warn('Attachment scratch cleanup failed. Admission is closed.');
      },
    });
  const meetingArtifacts =
    config &&
    storage &&
    createMeetingArtifactSweeper({
      ...input,
      storage,
      bucket: config.r2.bucket,
      queryMs: config.budget.queryMs,
      ready,
      reportFailure: () => logger.warn('A meeting artifact still requires cleanup.'),
    });
  const limits = z
    .strictObject({
      processInFlight: z.number().int().min(1).max(8),
      perWorkspaceInFlight: z.number().int().min(1).max(8),
    })
    .refine(
      (value) =>
        value.perWorkspaceInFlight <= value.processInFlight &&
        value.processInFlight + (config?.budget.processInFlight ?? 0) + 1 < input.poolSize,
    );
  const downloadBudget = (() => {
    if (!input.env.ATTACHMENT_DOWNLOAD_BUDGET_JSON) return undefined;
    try {
      return limits.parse(JSON.parse(input.env.ATTACHMENT_DOWNLOAD_BUDGET_JSON));
    } catch {
      logger.warn('Attachment download budget is invalid. Admission remains closed.');
      return undefined;
    }
  })();
  const download =
    config &&
    storage &&
    downloadBudget &&
    createAttachmentDownload({
      ...input,
      direct,
      ready,
      bucket: config.r2.bucket,
      storage,
      queryMs: config.budget.queryMs,
      processLimit: downloadBudget.processInFlight,
      workspaceLimit: downloadBudget.perWorkspaceInFlight,
    });
  const router = createUploadRouter(input.httpAuth, () => service, ready, input.resolveMeetingFile);
  router.get(
    '/:channelId/files/:fileId/content',
    input.httpAuth.requireAuth,
    download?.handle ??
      ((_req, res) => {
        authFailure(res, 'DEPENDENCY_UNAVAILABLE', 'Chưa thể tải tệp.');
      }),
  );

  const directRouter = createUploadRouter(input.httpAuth, () => service, ready, undefined, true);
  directRouter.get(
    '/:workspaceId/direct-conversations/:conversationId/files/:fileId/content',
    input.httpAuth.requireAuth,
    download?.handle ??
      ((_req, res) => authFailure(res, 'DEPENDENCY_UNAVAILABLE', 'Chưa thể tải tệp.')),
  );

  async function refresh() {
    if (!config || !storage || lifetime.signal.aborted || !input.database.isConnected()) return;
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]);
      await verifyPrivateUploadBucket(
        config.account,
        config.r2.bucket,
        config.privacyToken,
        signal,
      );
      await storage.checkBucket(signal);
      validUntil = Date.now() + 80_000;
    } catch {
      validUntil = 0;
      logger.warn('Attachment R2 preflight failed. Admission is closed.');
      return;
    }
    await sweep();
  }
  async function sweep() {
    if (!ready()) return;
    await service?.sweep().catch(() => logger.warn('Attachment cleanup could not run.'));
    await meetingArtifacts?.sweep(new Date());
  }
  return {
    ready,
    router,
    directRouter,
    bindDirectAttachmentsHeld:
      service &&
      ((...args: Parameters<typeof service.bindDirectAttachmentsHeld>) => {
        if (!directFilesReady) throw new UploadError('DEPENDENCY_UNAVAILABLE');
        return service.bindDirectAttachmentsHeld(...args);
      }),
    bindStagedAttachmentsHeld: service?.bindStagedAttachmentsHeld,
    registerDownload: download?.register,
    bindMeetingImage: service?.bindMeetingImage,
    async closeRuntimeDownloads(request: SessionCleanupRequest) {
      service?.closeMeetingUploads(request);
      await download?.closeSessionResources(request);
    },
    async fence(target: Parameters<NonNullable<typeof service>['fence']>[0]) {
      await Promise.all([service?.fence(target), download?.fence(target)]);
    },
    async start() {
      if (!config || !storage || !input.authReady() || lifetime.signal.aborted) return;
      try {
        await prepareUploadScratch(config.budget.scratchRoot, true);
        directFilesReady = await preflightUpload(
          input.database,
          config,
          storage,
          AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
        );
        if (lifetime.signal.aborted) return;
        validUntil = Date.now() + 80_000;
        timer = setInterval(() => {
          tick ??= refresh().finally(() => {
            tick = undefined;
          });
        }, 60_000).unref();
        tick = sweep().finally(() => {
          tick = undefined;
        });
      } catch {
        logger.warn('Attachment upload preflight failed. Admission remains closed.');
      }
    },
    async stop() {
      lifetime.abort();
      clearInterval(timer);
      await Promise.all([service?.stop(), download?.stop()]);
      await tick?.catch(() => {});
      storage?.close();
    },
  };
}
