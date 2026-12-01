import type { createHttpAuth } from '../auth/http-auth.js';
import { logger } from '../lib/logger.js';
import { createR2Storage } from '../object-storage/r2-storage.js';
import { loadUploadConfig, preflightUpload, prepareUploadScratch } from './upload-preflight.js';
import { verifyPrivateUploadBucket } from './upload-privacy.js';
import { createUploadRouter } from './upload-router.js';
import { createUploadService } from './upload-service.js';

export function createUploadRuntime(input: {
  httpAuth: ReturnType<typeof createHttpAuth>;
  database: Parameters<typeof createUploadService>[0]['database'];
  coordinator: Parameters<typeof createUploadService>[0]['coordinator'];
  access: Parameters<typeof createUploadService>[0]['access'];
  authReady: () => boolean;
  poolSize: number;
  env: NodeJS.ProcessEnv;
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
  let scratchFailure = false;
  let tick: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const ready = () =>
    !lifetime.signal.aborted &&
    !scratchFailure &&
    input.authReady() &&
    input.database.isConnected() &&
    Date.now() < validUntil;
  const service =
    config &&
    storage &&
    createUploadService({
      ...input,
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
    if (ready())
      await service?.sweep().catch(() => logger.warn('Attachment cleanup could not run.'));
  }
  return {
    ready,
    router: createUploadRouter(input.httpAuth, () => service, ready),
    bindStagedAttachmentsHeld: service?.bindStagedAttachmentsHeld,
    fence: (target: Parameters<NonNullable<typeof service>['fence']>[0]) =>
      service?.fence(target) ?? Promise.resolve(),
    async start() {
      if (!config || !storage || !input.authReady() || lifetime.signal.aborted) return;
      try {
        await prepareUploadScratch(config.budget.scratchRoot, true);
        await preflightUpload(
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
        tick = service
          ?.sweep()
          .catch(() => logger.warn('Cold attachment cleanup could not run.'))
          .finally(() => {
            tick = undefined;
          });
      } catch {
        logger.warn('Attachment upload preflight failed. Admission remains closed.');
      }
    },
    async stop() {
      lifetime.abort();
      clearInterval(timer);
      await service?.stop();
      await tick?.catch(() => {});
      storage?.close();
    },
  };
}
