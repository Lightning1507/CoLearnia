import { constants } from 'node:fs';
import { access as checkPath, lstat, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { preflightRecordingInspector } from '../recording/recording-media.js';
import {
  createRecordingFinalizationWorker,
  recordingFinalizationIndex,
} from '../recording/recording-finalization-worker.js';
import { createRecordingPlayback } from '../recording/recording-playback.js';
import { playbackIndexes } from '../recording/recording-model.js';
import type { createHttpAuth } from '../auth/http-auth.js';
import { z } from 'zod';
import { boardFrameConfigSchema } from '@colearnia/contracts';
import {
  createBoardFrameService,
  boardFrameIndexes,
  boardFrameFileValidator,
} from './board-frame-service.js';
import { isDeepStrictEqual } from 'node:util';
import { preflightIndexes } from '../lib/database-preflight.js';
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
import { frameCleanupIndex, legacyFrameCleanupIndex } from './frame-cleanup-index.js';
import { createMeetingArtifactSweeper } from './meeting-artifact-sweeper.js';

export function createUploadRuntime(input: {
  httpAuth: ReturnType<typeof createHttpAuth>;
  database: Parameters<typeof createUploadService>[0]['database'];
  coordinator: Parameters<typeof createUploadService>[0]['coordinator'];
  access: Parameters<typeof createUploadService>[0]['access'];
  authReady: () => boolean;
  direct?: Parameters<typeof createUploadService>[0]['direct'];
  directReady?: () => boolean;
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
  let recordingWorker: ReturnType<typeof createRecordingFinalizationWorker> | undefined;
  let playbackReady = false;
  let scratchFailure = false;
  let tick: Promise<void> | undefined;
  let framesReady = false;
  let timer: NodeJS.Timeout | undefined;
  let recordingTimer: NodeJS.Timeout | undefined;
  let recordingTick: Promise<void> | undefined;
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
  const frameConfig = (() => {
    if (!input.env.BOARD_FRAME_CONFIG_JSON) return;
    try {
      const frame = boardFrameConfigSchema.parse(JSON.parse(input.env.BOARD_FRAME_CONFIG_JSON));
      const downloadSlots = z
        .object({ processInFlight: z.number().int().min(1).max(8) })
        .parse(JSON.parse(input.env.ATTACHMENT_DOWNLOAD_BUDGET_JSON ?? '')).processInFlight;
      if (
        !config ||
        frame.maxBytes * frame.processInFlight > config.budget.processBytes ||
        frame.processInFlight + config.budget.processInFlight + downloadSlots + 1 >= input.poolSize
      )
        throw new Error('Insufficient FRAME pool budget');
      return frame;
    } catch {
      logger.warn('Board FRAME configuration is invalid; admission remains closed.');
    }
  })();
  const frames =
    config &&
    storage &&
    frameConfig &&
    createBoardFrameService({
      ...input,
      storage,
      config: frameConfig,
      bucket: config.r2.bucket,
      budget: config.budget,
      ready: () => framesReady && ready(),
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

  const recordingRouter =
    input.env.RECORDING_PLAYBACK_ENABLED === 'true' &&
    config &&
    storage &&
    download &&
    downloadBudget
      ? createRecordingPlayback({
          ...input,
          register: download.register,
          ready: () => playbackReady && ready(),
          bucket: config.r2.bucket,
          storage,
          queryMs: config.budget.queryMs,
          processLimit: downloadBudget.processInFlight,
        })
      : undefined;

  const directRouter = createUploadRouter(
    input.httpAuth,
    () => service,
    () => Boolean(service && input.direct && input.directReady?.() && directFilesReady && ready()),
    undefined,
    true,
  );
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
    await frames?.sweep().catch(() => logger.warn('A board FRAME still requires byte cleanup.'));
  }
  return {
    frames,
    ready,
    recordingReady: () => !!recordingWorker && ready(),
    router,
    directRouter,
    recordingRouter,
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
      await frames?.closeSessionResources(request);
    },
    async fence(target: Parameters<NonNullable<typeof service>['fence']>[0]) {
      await Promise.all([service?.fence(target), download?.fence(target), frames?.fence(target)]);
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
        framesReady = false;
        try {
          if (frames) {
            const indexes = await preflightIndexes(input.database.connection, boardFrameIndexes);
            framesReady = indexes.ready;
            if (
              !indexes.ready &&
              indexes.issues.every(
                ({ index, code }) => index === frameCleanupIndex.name && code === 'MISSING_INDEX',
              )
            ) {
              framesReady = (
                await preflightIndexes(input.database.connection, [legacyFrameCleanupIndex])
              ).ready;
            }
          }
          if (framesReady) {
            const collection = await input.database.connection
              .db!.listCollections({ name: 'files' }, { nameOnly: false })
              .next();
            const validator = collection?.options?.validator as { $and?: unknown[] } | undefined;
            framesReady =
              (collection?.options?.validationAction ?? 'error') === 'error' &&
              (collection?.options?.validationLevel ?? 'strict') === 'strict' &&
              (isDeepStrictEqual(validator, boardFrameFileValidator) ||
                (validator?.$and?.some((rule) =>
                  isDeepStrictEqual(rule, boardFrameFileValidator),
                ) ??
                  false));
          }
        } catch {
          framesReady = false;
          logger.warn('Board FRAME preflight failed. FRAME admission remains closed.');
        }
        const recordingRoot = input.env.RECORDING_SCRATCH_ROOT;
        const ffprobe = input.env.RECORDING_FFPROBE_PATH;
        if (recordingRoot && ffprobe && recordingRoot !== config.budget.scratchRoot) {
          try {
            if (
              !(await preflightIndexes(input.database.connection, [recordingFinalizationIndex]))
                .ready
            ) {
              throw new Error('Recording finalization index unavailable');
            }
            if (!isAbsolute(recordingRoot) || !isAbsolute(ffprobe)) {
              throw new Error('Recording paths must be absolute');
            }
            const scratch = await lstat(recordingRoot);
            if (
              !scratch.isDirectory() ||
              (process.platform !== 'win32' && (scratch.mode & 0o077) !== 0)
            ) {
              throw new Error('Recording scratch must be a private directory');
            }
            const canonicalPath = await realpath(recordingRoot);
            if (canonicalPath === (await realpath(config.budget.scratchRoot))) {
              throw new Error('Recording scratch must be separate');
            }
            await checkPath(ffprobe, constants.X_OK);
            await preflightRecordingInspector(ffprobe);
            recordingWorker = createRecordingFinalizationWorker({
              ...input,
              storage,
              scratchRoot: canonicalPath,
              ffprobe,
              signal: lifetime.signal,
              bucket: config.r2.bucket,
              queryMs: config.budget.queryMs,
              maxBytes: 5_000_000_000,
              deadlineMs: 10 * 60 * 1000,
              reportFailure: () =>
                logger.warn('A recording still requires finalization or cleanup.'),
            });
          } catch {
            logger.warn('Recording finalization configuration or preflight failed.');
          }
        }
        if (recordingRouter) {
          try {
            playbackReady = (await preflightIndexes(input.database.connection, playbackIndexes))
              .ready;
          } catch {
            playbackReady = false;
          }
        }
        if (lifetime.signal.aborted) return;
        if (recordingWorker) {
          const worker = recordingWorker;
          const runRecordingSweep = () => {
            if (!ready()) return;
            recordingTick ??= worker
              .sweep()
              .catch(() => logger.warn('Recording finalization sweep could not run.'))
              .finally(() => {
                recordingTick = undefined;
              });
          };
          recordingTimer = setInterval(runRecordingSweep, 5_000).unref();
        }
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
      clearInterval(recordingTimer);
      await Promise.all([service?.stop(), download?.stop(), frames?.stop()]);
      await tick?.catch(() => {});
      await recordingTick;
      storage?.close();
    },
  };
}
