import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { recordingCollections } from './recording-model.js';
import { createRecordingFinalizer } from './recording-finalizer.js';
import { inspectRecordingMedia } from './recording-media.js';

export const recordingFinalizationIndex = {
  collection: 'recordings',
  name: 'ix_recording_finalization',
  key: { state: 1, _id: 1 },
} as const;

export function createRecordingFinalizationWorker(
  input: Omit<Parameters<typeof createRecordingFinalizer>[0], 'inspectMedia' | 'verifyPublish'> & {
    ffprobe: string;
    signal: AbortSignal;
    reportFailure: () => void;
  },
) {
  if (!isAbsolute(input.ffprobe)) throw new TypeError('Recording ffprobe path must be absolute');
  const { recordings, files } = recordingCollections(input.database);
  const db = input.database.connection.db!;
  const query = { timeoutMS: input.queryMs };
  const finalizer = createRecordingFinalizer({
    ...input,
    inspectMedia: (path, signal) => inspectRecordingMedia(input.ffprobe, path, signal),
    async verifyPublish(recording) {
      // Publication belongs to the LIVE channel, not the original host's login session.
      // The finalizer invokes this check under the same Workspace gate as channel mutations.
      const workspace = await db.collection('workspaces').findOne(
        {
          _id: recording.workspaceId,
          deletedAt: { $type: 'null' },
        },
        query,
      );
      const channel = await db.collection('channels').findOne(
        {
          _id: recording.channelId,
          workspaceId: recording.workspaceId,
          type: 'LIVE',
          deletedAt: { $type: 'null' },
        },
        query,
      );
      if (!workspace || !channel) throw new Error('Recording destination is unavailable');
    },
  });
  let cursor: import('mongoose').Types.ObjectId | undefined;
  let tick: Promise<void> | undefined;

  async function run() {
    const rows = await recordings
      .find(
        {
          state: { $in: ['PROCESSING', 'READY', 'FAILED'] },
          ...(cursor && { _id: { $gt: cursor } }),
        },
        query,
      )
      .sort({ _id: 1 })
      .limit(4)
      .toArray();
    for (const row of rows) {
      if (input.signal.aborted) return;
      cursor = row._id;
      if (row.state === 'FAILED' && !row.finalizationFailure) continue;
      try {
        const file = await files.findOne(
          {
            _id: row.fileId,
            purpose: 'RECORDING',
            'binding.recordingId': row._id,
            'binding.attemptId': row.attemptId,
            'binding.generation': row.generation,
            'recordingArtifact.temporary.closedAt': { $type: 'date' },
            'recordingArtifact.temporary.deletedAt': { $type: 'null' },
          },
          query,
        );
        if (!file) continue;
        await finalizer.finalize(
          {
            recordingId: row._id.toHexString(),
            attemptId: row.attemptId,
            generation: row.generation,
            artifactRef: file.recordingArtifact.temporary.key,
          },
          row.commitOperationId ?? randomUUID(),
          row.revision,
        );
      } catch {
        if (!input.signal.aborted) input.reportFailure();
      }
    }
    if (rows.length < 4) cursor = undefined;
  }

  return {
    sweep() {
      if (input.signal.aborted) return Promise.resolve();
      tick ??= run().finally(() => {
        tick = undefined;
      });
      return tick;
    },
  };
}
