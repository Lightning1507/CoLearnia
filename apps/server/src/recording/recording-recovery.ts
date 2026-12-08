import { randomUUID } from 'node:crypto';
import type { Database } from '../lib/database.js';
import type { OperationCoordinator } from '../lib/operation-coordinator.js';
import { recordingCollections } from './recording-model.js';

// Invoke once AFTER cold session bootstrap, BEFORE recording admission in the
// single application process. PDEATHSIG fences the previous process's helper;
// Node's writer descriptors die with that process. Partial output is never READY.
export async function recoverAbandonedCaptures(
  database: Database,
  coordinator: OperationCoordinator,
  timeoutMS: number,
) {
  const { recordings, files } = recordingCollections(database);
  const query = { timeoutMS };
  const candidates = await recordings
    .find(
      { state: { $in: ['STARTING', 'RECORDING', 'STOPPING'] } },
      {
        ...query,
        sort: { _id: 1 },
        limit: 32,
      },
    )
    .toArray();
  for (const candidate of candidates) {
    await coordinator.run({ workspaceId: candidate.workspaceId.toHexString() }, async () => {
      const session = await database.connection.db!.collection('liveSessions').findOne(
        {
          _id: candidate.sessionId,
          epoch: candidate.epoch,
          status: 'ENDED',
        },
        query,
      );
      if (!session) throw new Error('Recording cold input stop not proven');
      const at = new Date();
      await database.transaction(async (transaction) => {
        const changed = await recordings.updateOne(
          {
            _id: candidate._id,
            attemptId: candidate.attemptId,
            generation: candidate.generation,
            revision: candidate.revision,
            state: candidate.state,
          },
          {
            $inc: { revision: 1 },
            $set: {
              state: 'FAILED',
              finalizationFailure: 'CAPTURE_FAILED',
              commitOperationId: randomUUID(),
              inputStoppedAt: at,
              updatedAt: at,
            },
          },
          { ...query, session: transaction },
        );
        if (changed.modifiedCount !== 1) throw new Error('Recording recovery fence changed');
        const artifact = await files.updateOne(
          {
            _id: candidate.fileId,
            purpose: 'RECORDING',
            state: 'STAGED',
            'binding.recordingId': candidate._id,
            'binding.attemptId': candidate.attemptId,
            'binding.generation': candidate.generation,
            'recordingArtifact.temporary.deletedAt': null,
          },
          {
            $set: {
              state: 'DELETE_PENDING',
              cleanupAfter: at,
              updatedAt: at,
              'recordingArtifact.temporary.closedAt': at,
              'recordingArtifact.temporary.byteSize': null,
            },
          },
          { ...query, session: transaction },
        );
        if (artifact.modifiedCount !== 1) throw new Error('Recording recovery artifact changed');
      });
    });
  }
  if (candidates.length === 32)
    throw new Error('Recording recovery backlog requires another offline pass');
}
