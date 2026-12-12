import { isAbsolute } from 'node:path';
import { Types } from 'mongoose';
import { z } from 'zod';
import { recordingStatusSchema } from '@colearnia/contracts';
import type { createMainRecorder } from './main-recorder.js';
import type { Database } from '../lib/database.js';
import { recordingCollections } from './recording-model.js';

const absolute = z.string().refine(isAbsolute);
export const recordingRuntimeConfigSchema = z
  .strictObject({
    pythonPath: absolute,
    helperPath: absolute,
    processBytes: z.number().int().positive(),
    reservedBytes: z.number().int().min(1).max(5_000_000_000),
    maxChunkBytes: z.number().int().min(65_536).max(1_048_576),
    sourceLimit: z.number().int().min(1).max(64),
    leaseMs: z.number().int().min(10_860_000).max(14_400_000),
    queryMs: z.number().int().min(100).max(10_000),
  })
  .refine((config) => config.processBytes >= config.reservedBytes);

// No local READY inference: this reads the M2 committed state and retained quota.
export function recordingReadModel(
  database: Database,
  queryMs: number,
): Pick<Parameters<typeof createMainRecorder>[0], 'status' | 'processBusy' | 'replayStart'> {
  const { recordings, files } = recordingCollections(database);
  const query = { timeoutMS: queryMs };
  return {
    async replayStart(sessionId, epoch, actorId, startRequestId) {
      const recording = await recordings.findOne(
        {
          sessionId: new Types.ObjectId(sessionId),
          epoch,
          startedByUserId: new Types.ObjectId(actorId),
          startRequestId,
        },
        { ...query, readConcern: { level: 'majority' } },
      );
      return recording ? this.status(sessionId, epoch, recording._id.toHexString()) : null;
    },
    async status(sessionId, epoch, recordingId) {
      const recording = await recordings.findOne(
        {
          sessionId: new Types.ObjectId(sessionId),
          epoch,
          ...(recordingId ? { _id: new Types.ObjectId(recordingId) } : {}),
        },
        { ...query, sort: { createdAt: -1 } },
      );
      if (!recording) return null;
      const file = await files.findOne(
        {
          _id: recording.fileId,
          purpose: 'RECORDING',
          'binding.recordingId': recording._id,
          'binding.attemptId': recording.attemptId,
          'binding.generation': recording.generation,
        },
        query,
      );
      if (!file) throw new Error('Recording artifact binding unavailable');
      return recordingStatusSchema.parse({
        recordingId: recording._id.toHexString(),
        attemptId: recording.attemptId,
        generation: recording.generation,
        revision: recording.revision,
        state: recording.state,
        captureStartedAt: recording.captureStartedAt?.toISOString() ?? null,
        captureDeadlineAt: recording.captureDeadlineAt?.toISOString() ?? null,
        inputStoppedAt: recording.inputStoppedAt?.toISOString() ?? null,
        cleanupPending: !file.recordingArtifact.temporary.deletedAt,
      });
    },
    async processBusy() {
      // Includes READY/FAILED whose temporary bytes have not yet been reclaimed.
      return !!(await files.findOne(
        { purpose: 'RECORDING', 'recordingArtifact.temporary.deletedAt': null },
        query,
      ));
    },
  };
}
