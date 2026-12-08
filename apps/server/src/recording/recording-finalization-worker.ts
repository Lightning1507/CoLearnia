import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { recordingCollections } from './recording-model.js';
import { createRecordingFinalizer } from './recording-finalizer.js';
import { inspectRecordingMedia } from './recording-media.js';

export const recordingFinalizationIndex = {
  collection: 'files',
  name: 'ix_recording_pending_finalization',
  key: { purpose: 1, 'recordingArtifact.temporary.deletedAt': 1, _id: 1 },
} as const;

type FinalizationWork = {
  _id: import('mongoose').Types.ObjectId;
  artifactRef: string;
  recording: Pick<
    import('./recording-model.js').Recording,
    '_id' | 'attemptId' | 'generation' | 'commitOperationId' | 'revision'
  >;
};

const batchSize = 4;

export function findRecordingFinalizationWork(
  files: ReturnType<typeof recordingCollections>['files'],
  timeoutMS: number,
  cursor?: FinalizationWork['_id'],
) {
  return files
    .aggregate<FinalizationWork>(
      [
        {
          $match: {
            purpose: 'RECORDING',
            'recordingArtifact.temporary.deletedAt': null,
            'recordingArtifact.temporary.closedAt': { $type: 'date' },
            ...(cursor && { _id: { $gt: cursor } }),
          },
        },
        { $sort: { _id: 1 } },
        {
          $lookup: {
            from: 'recordings',
            localField: 'binding.recordingId',
            foreignField: '_id',
            as: 'recording',
          },
        },
        { $unwind: '$recording' },
        {
          $match: {
            $expr: {
              $and: [
                { $eq: ['$_id', '$recording.fileId'] },
                { $eq: ['$binding.attemptId', '$recording.attemptId'] },
                { $eq: ['$binding.generation', '$recording.generation'] },
              ],
            },
            $or: [
              { state: 'STAGED', 'recording.state': 'PROCESSING' },
              { state: 'READY', 'recording.state': 'READY' },
              {
                state: 'DELETE_PENDING',
                'recording.state': 'FAILED',
                'recording.finalizationFailure': { $in: ['INVALID_ARTIFACT', 'CAPTURE_FAILED'] },
              },
            ],
          },
        },
        { $limit: batchSize },
        {
          $project: {
            _id: 1,
            artifactRef: '$recordingArtifact.temporary.key',
            'recording._id': 1,
            'recording.attemptId': 1,
            'recording.generation': 1,
            'recording.commitOperationId': 1,
            'recording.revision': 1,
          },
        },
      ],
      { timeoutMS },
    )
    .toArray();
}

export function createRecordingFinalizationWorker(
  input: Omit<Parameters<typeof createRecordingFinalizer>[0], 'inspectMedia' | 'verifyPublish'> & {
    ffprobe: string;
    signal: AbortSignal;
    reportFailure: () => void;
  },
) {
  if (!isAbsolute(input.ffprobe)) throw new TypeError('Recording ffprobe path must be absolute');
  const { files } = recordingCollections(input.database);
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
    const rows = await findRecordingFinalizationWork(files, input.queryMs, cursor);
    for (const row of rows) {
      if (input.signal.aborted) return;
      cursor = row._id;
      const recording = row.recording;
      try {
        await finalizer.finalize(
          {
            recordingId: recording._id.toHexString(),
            attemptId: recording.attemptId,
            generation: recording.generation,
            artifactRef: row.artifactRef,
          },
          recording.commitOperationId ?? randomUUID(),
          recording.revision,
        );
      } catch {
        if (!input.signal.aborted) input.reportFailure();
      }
    }
    if (rows.length < batchSize) cursor = undefined;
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
