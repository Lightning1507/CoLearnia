import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Router } from 'express';
import { createUploadRuntime } from './upload-runtime.js';
import { loadUploadConfig, preflightUpload, prepareUploadScratch } from './upload-preflight.js';
import { preflightIndexes } from '../lib/database-preflight.js';
import { createR2Storage } from '../object-storage/r2-storage.js';
import { createUploadService } from './upload-service.js';
import { createAttachmentDownload } from './download-router.js';
import { createUploadRouter } from './upload-router.js';
import { createMeetingArtifactSweeper } from './meeting-artifact-sweeper.js';
import { createBoardFrameService, boardFrameFileValidator } from './board-frame-service.js';
import { createRecordingFinalizationWorker } from '../recording/recording-finalization-worker.js';
import { preflightRecordingInspector } from '../recording/recording-media.js';
import { verifyPrivateUploadBucket } from './upload-privacy.js';
import { logger } from '../lib/logger.js';

vi.mock('./upload-preflight.js');
vi.mock('../lib/database-preflight.js');
vi.mock('../object-storage/r2-storage.js');
vi.mock('./upload-service.js');
vi.mock('./download-router.js');
vi.mock('./upload-router.js');
vi.mock('./meeting-artifact-sweeper.js');
vi.mock('./upload-privacy.js');
vi.mock('../recording/recording-media.js');
vi.mock('../lib/logger.js', () => ({ logger: { warn: vi.fn() } }));
vi.mock('./board-frame-service.js', async (original) => ({
  ...(await original<typeof import('./board-frame-service.js')>()),
  createBoardFrameService: vi.fn(),
}));
vi.mock('../recording/recording-finalization-worker.js', async (original) => ({
  ...(await original<typeof import('../recording/recording-finalization-worker.js')>()),
  createRecordingFinalizationWorker: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  'indexes reject',
  'validator lookup rejects',
  'success',
  'direct preflight rejects',
] as const)(
  'isolates FRAME preflight (%s) from attachment admission, refresh and recording startup',
  async (failure) => {
    const root = await mkdtemp(join(tmpdir(), 'colearnia-upload-runtime-'));
    const uploadRoot = join(root, 'uploads');
    const recordingRoot = join(root, 'recordings');
    const ffprobe = join(root, 'ffprobe-fixture');
    await mkdir(uploadRoot, { mode: 0o700 });
    await mkdir(recordingRoot, { mode: 0o700 });
    await writeFile(ffprobe, 'fixture: never executed', { mode: 0o700 });
    vi.useFakeTimers();
    const sweep = vi.fn(async () => {});
    const stop = vi.fn(async () => {});
    const recordingSweep = vi.fn(async () => {});
    let uploadReady: (() => boolean) | undefined;
    let downloadReady: (() => boolean) | undefined;
    let frameReady: (() => boolean) | undefined;
    // Exercise the real startup orchestration/timers/filesystem path checks.
    // DB/storage/provider collaborators are explicit doubles; no Mongo/R2 proof.
    vi.mocked(loadUploadConfig).mockReturnValue({
      budget: {
        scratchRoot: uploadRoot,
        processInFlight: 1,
        perWorkspaceInFlight: 1,
        processBytes: 12_000_000,
        imagePixels: 10000,
        queryMs: 1000,
        executionMs: 5000,
      },
      privacyToken: 'synthetic',
      account: 'synthetic',
      r2: {
        bucket: 'fixture-private',
        endpoint: 'https://example.invalid',
        timeoutMs: 1000,
        credentials: { accessKeyId: 'synthetic', secretAccessKey: 'synthetic' },
      },
    });
    vi.mocked(prepareUploadScratch).mockResolvedValue(undefined);
    vi.mocked(preflightUpload).mockResolvedValue(failure !== 'direct preflight rejects');
    vi.mocked(preflightRecordingInspector).mockResolvedValue(undefined);
    vi.mocked(verifyPrivateUploadBucket).mockResolvedValue(undefined);
    vi.mocked(preflightIndexes).mockImplementation(async (_connection, indexes) => {
      if (
        indexes.some((index) => index.name === 'uq_board_frame_intent') &&
        failure === 'indexes reject'
      )
        throw new Error('FRAME index lookup timed out');
      return { ready: true, issues: [] };
    });
    const lookup = vi.fn(async () => {
      if (failure === 'validator lookup rejects')
        throw new Error('FRAME validator lookup timed out');
      return { options: { validator: boardFrameFileValidator } };
    });
    const storage = { checkBucket: vi.fn(async () => {}), close: vi.fn() };
    vi.mocked(createR2Storage).mockReturnValue(
      storage as unknown as ReturnType<typeof createR2Storage>,
    );
    vi.mocked(createUploadService).mockImplementation((input) => {
      uploadReady = input.ready;
      return { sweep, stop } as unknown as ReturnType<typeof createUploadService>;
    });
    vi.mocked(createAttachmentDownload).mockImplementation((input) => {
      downloadReady = input.ready;
      return { handle() {}, stop } as unknown as ReturnType<typeof createAttachmentDownload>;
    });
    vi.mocked(createUploadRouter).mockImplementation(() => Router());
    vi.mocked(createMeetingArtifactSweeper).mockReturnValue({ sweep });
    vi.mocked(createBoardFrameService).mockImplementation((input) => {
      frameReady = input.ready;
      return { sweep, stop } as unknown as ReturnType<typeof createBoardFrameService>;
    });
    vi.mocked(createRecordingFinalizationWorker).mockReturnValue({ sweep: recordingSweep });
    const directReady = vi.fn(() => true);
    const runtime = createUploadRuntime({
      direct: vi.fn(),
      directReady,
      database: {
        isConnected: () => true,
        connection: { db: { listCollections: () => ({ next: lookup }) } },
      } as unknown as Parameters<typeof createUploadRuntime>[0]['database'],
      httpAuth: { requireAuth: vi.fn() } as unknown as Parameters<
        typeof createUploadRuntime
      >[0]['httpAuth'],
      coordinator: {} as Parameters<typeof createUploadRuntime>[0]['coordinator'],
      access: {} as Parameters<typeof createUploadRuntime>[0]['access'],
      authReady: () => true,
      poolSize: 10,
      env: {
        BOARD_FRAME_CONFIG_JSON: JSON.stringify({
          maxBytes: 10000,
          maxWidth: 100,
          maxHeight: 100,
          maxPixels: 10000,
          workspaceBytes: 1000000,
          processInFlight: 1,
        }),
        ATTACHMENT_DOWNLOAD_BUDGET_JSON: JSON.stringify({
          processInFlight: 1,
          perWorkspaceInFlight: 1,
        }),
        RECORDING_SCRATCH_ROOT: recordingRoot,
        RECORDING_FFPROBE_PATH: ffprobe,
      },
    });
    try {
      const capability = vi
        .mocked(createUploadRouter)
        .mock.calls.find((call) => call[4] === true)![2];
      expect(capability()).toBe(false);
      await runtime.start();
      expect(capability()).toBe(failure !== 'direct preflight rejects');
      directReady.mockReturnValue(false);
      expect(capability()).toBe(false);
      directReady.mockReturnValue(true);
      expect(preflightUpload).toHaveBeenCalledOnce();
      expect(runtime.ready()).toBe(true);
      expect(uploadReady?.()).toBe(true);
      expect(downloadReady?.()).toBe(true);
      expect(frameReady?.()).toBe(failure === 'success' || failure === 'direct preflight rejects');
      expect(createRecordingFinalizationWorker).toHaveBeenCalledOnce();
      expect(preflightRecordingInspector).toHaveBeenCalledWith(ffprobe);
      expect(runtime.recordingReady()).toBe(true);
      if (failure === 'indexes reject' || failure === 'validator lookup rejects')
        expect(logger.warn).toHaveBeenCalledWith(
          'Board FRAME preflight failed. FRAME admission remains closed.',
        );
      await vi.advanceTimersByTimeAsync(5000);
      expect(recordingSweep).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(80_000);
      expect(storage.checkBucket).toHaveBeenCalledOnce();
      expect(runtime.ready()).toBe(true);
      expect(frameReady?.()).toBe(failure === 'success' || failure === 'direct preflight rejects');
    } finally {
      await runtime.stop();
      vi.useRealTimers();
      await rm(root, { recursive: true, force: true });
    }
  },
);
