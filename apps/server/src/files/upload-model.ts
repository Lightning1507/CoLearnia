import type { Types } from 'mongoose';
import { attachmentBytes, attachmentMimeSchema } from '@colearnia/contracts';
import type { MeetingChatFileContext, StagedAttachment } from '@colearnia/contracts';
import type { IndexRequirement } from '../lib/database-preflight.js';

export const attachmentUploadIndexes = [
  {
    collection: 'files',
    name: 'uq_attachment_upload_intent',
    key: { uploaderId: 1, uploadId: 1 },
    unique: true,
    partialFilterExpression: { purpose: 'ATTACHMENT', uploadId: { $exists: true } },
  },
  { collection: 'files', name: 'ix_file_workspace', key: { workspaceId: 1, _id: 1 } },
  {
    collection: 'files',
    name: 'ix_file_staged_expiry',
    key: { state: 1, expiresAt: 1, _id: 1 },
  },
  {
    collection: 'files',
    name: 'ix_attachment_upload_cleanup',
    key: { purpose: 1, storageBucket: 1, state: 1, objectState: 1, cleanupAfter: 1, _id: 1 },
  },
] satisfies IndexRequirement[];

const id = { bsonType: 'objectId' };
const bytes = {
  bsonType: ['int', 'long', 'double'],
  minimum: 0,
  maximum: attachmentBytes,
  multipleOf: 1,
};
const dateOrNull = { bsonType: ['date', 'null'] };
const object = (properties: Record<string, unknown>) => ({
  bsonType: 'object',
  required: Object.keys(properties),
  properties,
});
const version = {
  bsonType: ['int', 'long', 'double'],
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
  multipleOf: 1,
};

const makeAttachmentUploadValidator = (direct: boolean) => ({
  $or: [
    { uploadId: { $exists: false } },
    {
      $and: [
        {
          $jsonSchema: object({
            purpose: { enum: ['ATTACHMENT'] },
            state: { enum: ['STAGED', 'READY', 'DELETE_PENDING'] },
            objectState: { enum: ['NONE', 'WRITING', 'STORED'] },
            workspaceId: id,
            uploaderId: id,
            authSessionId: id,
            uploadId: {
              bsonType: 'string',
              pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$',
            },
            storageKey: { bsonType: 'string', pattern: '^chat-uploads/[a-f0-9-]{36}$' },
            storageBucket: { bsonType: 'string', minLength: 3, maxLength: 63 },
            reservedBytes: bytes,
            expectedBytes: { ...bytes, minimum: 1 },
            expectedSha256: { bsonType: 'string', pattern: '^[a-f0-9]{64}$' },
            originalName: { bsonType: ['string', 'null'], maxLength: 180 },
            mimeType: { enum: [...attachmentMimeSchema.options, null] },
            dimensions: {
              anyOf: [
                { bsonType: 'null' },
                object({ width: { ...version, minimum: 1 }, height: { ...version, minimum: 1 } }),
              ],
            },
            byteSize: { anyOf: [{ bsonType: 'null' }, { ...bytes, minimum: 1 }] },
            scope: object({
              conversationId: id,
              channelId: direct ? { bsonType: ['objectId', 'null'] } : id,
            }),
            authorization: object({
              memberships: {
                bsonType: 'array',
                minItems: 1,
                maxItems: direct ? 2 : 1,
                items: object({
                  membershipId: id,
                  incarnation: { ...version, minimum: 1 },
                  revision: version,
                }),
              },
              channel: direct
                ? { anyOf: [{ bsonType: 'null' }, object({ channelId: id, revision: version })] }
                : object({ channelId: id, revision: version }),
            }),
            binding: {
              anyOf: [{ bsonType: 'null' }, object({ kind: { enum: ['MESSAGE'] }, messageId: id })],
            },
            expiresAt: dateOrNull,
            cleanupAfter: dateOrNull,
            createdAt: { bsonType: 'date' },
          }),
        },
        ...(direct
          ? [
              {
                $or: [
                  {
                    'scope.channelId': { $type: 'objectId' },
                    'authorization.channel': { $type: 'object' },
                    'authorization.memberships': { $size: 1 },
                  },
                  {
                    'scope.channelId': { $type: 'null' },
                    'authorization.channel': { $type: 'null' },
                    'authorization.memberships': { $size: 2 },
                  },
                ],
              },
            ]
          : []),
        {
          $or: [
            {
              state: 'READY',
              binding: { $type: 'object' },
              objectState: 'STORED',
              byteSize: { $gt: 0 },
              mimeType: { $ne: null },
              reservedBytes: 0,
              expiresAt: null,
            },
            {
              state: 'STAGED',
              binding: null,
              expiresAt: { $type: 'date' },
              $or: [
                { byteSize: null, reservedBytes: { $gt: 0 } },
                {
                  byteSize: { $gt: 0 },
                  mimeType: { $ne: null },
                  objectState: 'STORED',
                  reservedBytes: 0,
                },
              ],
            },
            { state: 'DELETE_PENDING', cleanupAfter: { $type: 'date' } },
          ],
        },
      ],
    },
  ],
});

export const attachmentUploadValidator = makeAttachmentUploadValidator(true);
export const channelUploadValidator = makeAttachmentUploadValidator(false);

export type AttachmentUploadDocument = {
  _id: Types.ObjectId;
  purpose: 'ATTACHMENT';
  state: 'STAGED' | 'READY' | 'DELETE_PENDING';
  // WRITING is durable before PutObject. Without an ACK it stays charged for reconciliation.
  objectState: 'NONE' | 'WRITING' | 'STORED';
  workspaceId: Types.ObjectId;
  uploaderId: Types.ObjectId;
  authSessionId: Types.ObjectId;
  uploadId: string;
  storageKey: string;
  storageBucket: string;
  reservedBytes: number;
  expectedBytes: number;
  expectedSha256: string;
  originalName: string | null;
  mimeType: StagedAttachment['mimeType'] | null;
  dimensions: StagedAttachment['dimensions'];
  byteSize: number | null;
  scope: {
    conversationId: Types.ObjectId;
    channelId: Types.ObjectId | null;
    meetingStamp?: string;
    meetingCapture?: MeetingChatFileContext['boardCapture'];
  };
  authorization: {
    memberships: [
      { membershipId: Types.ObjectId; incarnation: number; revision: number },
      ...{ membershipId: Types.ObjectId; incarnation: number; revision: number }[],
    ];
    channel: { channelId: Types.ObjectId; revision: number } | null;
  };
  binding: { kind: 'MESSAGE'; messageId: Types.ObjectId } | null;
  expiresAt: Date | null;
  cleanupAfter: Date | null;
  createdAt: Date;
};
