import type { Types } from 'mongoose';
import type { Database } from '../lib/database.js';
import type { IndexRequirement } from '../lib/database-preflight.js';

export const recordingIndexes: IndexRequirement[] = [
  {
    collection: 'recordings',
    name: 'uq_recording_start',
    key: { sessionId: 1, startedByUserId: 1, startRequestId: 1 },
    unique: true,
  },
  {
    collection: 'recordings',
    name: 'uq_recording_open_session',
    key: { sessionId: 1 },
    unique: true,
    partialFilterExpression: {
      state: { $in: ['STARTING', 'RECORDING', 'STOPPING', 'PROCESSING'] },
    },
  },
  {
    collection: 'recordings',
    name: 'uq_recording_file',
    key: { fileId: 1 },
    unique: true,
  },
  {
    collection: 'files',
    name: 'uq_file_recording_binding',
    key: { 'binding.recordingId': 1 },
    unique: true,
    partialFilterExpression: { purpose: 'RECORDING' },
  },
];

export type RecordingIdentity = {
  recordingId: string;
  attemptId: string;
  generation: number;
  artifactRef: string;
};

export type Recording = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  channelId: Types.ObjectId;
  sessionId: Types.ObjectId;
  startedByUserId: Types.ObjectId;
  startRequestId: string;
  startPayloadHash: string;
  epoch: string;
  attemptId: string;
  generation: number;
  fileId: Types.ObjectId;
  state: 'STARTING' | 'RECORDING' | 'STOPPING' | 'PROCESSING' | 'READY' | 'FAILED';
  revision: number;
  createdAt: Date;
  updatedAt: Date;
  writerClaimedAt: Date | null;
  captureStartedAt: Date | null;
  captureDeadlineAt: Date | null;
  inputStoppedAt: Date | null;
};

export type RecordingFile = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  purpose: 'RECORDING';
  state: 'STAGED' | 'READY' | 'DELETE_PENDING';
  binding: { recordingId: Types.ObjectId; attemptId: string; generation: number };
  storageKey: string;
  mimeType: 'video/mp4' | null;
  byteSize: number | null;
  reservedBytes: number;
  expiresAt: Date | null;
  cleanupAfter: Date | null;
  createdAt: Date;
  updatedAt: Date;
  recordingArtifact: {
    temporary: {
      key: string;
      reservedBytes: number;
      byteSize: number | null;
      leaseExpiresAt: Date;
      writerClaimedAt: Date | null;
      closedAt: Date | null;
      deletedAt: Date | null;
    };
  };
};

export function recordingCollections(database: Database) {
  const db = database.connection.db;
  if (!db) throw new Error('Recording database is disconnected');
  return {
    recordings: db.collection<Recording>('recordings'),
    files: db.collection<RecordingFile>('files'),
  };
}
