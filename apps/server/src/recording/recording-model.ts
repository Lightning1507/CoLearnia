import type { Types } from 'mongoose';
import type { Database } from '../lib/database.js';
import type { IndexRequirement } from '../lib/database-preflight.js';

export const recordingIndexes: IndexRequirement[] = [
  {
    collection: 'files',
    name: 'uq_recording_process_slot',
    key: { purpose: 1 },
    unique: true,
    partialFilterExpression: {
      purpose: 'RECORDING',
      'recordingArtifact.temporary.deletedAt': { $type: 'null' },
    },
  },
  { collection: 'recordings', name: 'ix_recording_recovery', key: { state: 1, _id: 1 } },
  {
    collection: 'recordings',
    name: 'ix_recording_session_history',
    key: { sessionId: 1, epoch: 1, createdAt: -1 },
  },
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

export type RecordingMedia = {
  container: 'MP4';
  videoCodec: 'H264';
  audioCodec: 'AAC';
  durationMs: number;
  width: number;
  height: number;
};

export type RecordingReceipt = {
  receiptId: string;
  operationId: string;
  attemptId: string;
  generation: number;
  fileId: Types.ObjectId;
  committedAt: Date;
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
  commitOperationId?: string;
  transferBucket?: string;
  transferStarted?: boolean;
  finalizationFailure?: 'INVALID_ARTIFACT' | 'CAPTURE_FAILED';
  readyAt?: Date;
  storedReceipt?: RecordingReceipt;
};

export type RecordingFile = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  purpose: 'RECORDING';
  state: 'STAGED' | 'READY' | 'DELETE_PENDING';
  binding: { recordingId: Types.ObjectId; attemptId: string; generation: number };
  storageKey: string;
  storageBucket?: string;
  mimeType: 'video/mp4' | null;
  byteSize: number | null;
  reservedBytes: number;
  expiresAt: Date | null;
  cleanupAfter: Date | null;
  createdAt: Date;
  updatedAt: Date;
  media?: RecordingMedia;
  integrity?: { algorithm: 'SHA256'; digest: string };
  recordingArtifact: {
    temporary: {
      key: string;
      reservedBytes: number;
      byteSize: number | null;
      leaseExpiresAt: Date;
      writerClaimedAt: Date | null;
      writerClaimId?: string;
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

export const playbackIndexes: IndexRequirement[] = [
  {
    collection: 'recordings',
    name: 'ix_recording_channel_ready',
    key: { workspaceId: 1, channelId: 1, readyAt: -1, _id: -1 },
    partialFilterExpression: { state: 'READY' },
  },
  {
    collection: 'recordings',
    name: 'ix_recording_session_ready',
    key: { workspaceId: 1, channelId: 1, sessionId: 1, readyAt: -1, _id: -1 },
    partialFilterExpression: { state: 'READY' },
  },
];
