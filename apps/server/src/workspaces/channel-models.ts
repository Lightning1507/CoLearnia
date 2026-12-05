import { channelAccessSchema, channelNameSchema, channelTypeSchema } from '@colearnia/contracts';
import { Schema } from 'mongoose';
import type { Connection } from 'mongoose';
import type { IndexRequirement } from '../lib/database-preflight.js';

export const channelIndexRequirements: readonly IndexRequirement[] = [
  {
    collection: 'channels',
    name: 'ix_channel_workspace',
    key: { workspaceId: 1, deletedAt: 1, order: 1, _id: 1 },
  },
  {
    collection: 'channelAccessGrants',
    name: 'uq_channel_membership_grant',
    key: { channelId: 1, membershipId: 1 },
    unique: true,
  },
  {
    collection: 'channelAccessGrants',
    name: 'ix_grant_member',
    key: { membershipId: 1, membershipIncarnation: 1, revokedAt: 1, channelId: 1 },
  },
];

const integer = (minimum: number) => ({
  type: Number,
  required: true as const,
  cast: false,
  validate: { validator: (value: number) => Number.isSafeInteger(value) && value >= minimum },
});
const reference = { type: Schema.Types.ObjectId, required: true } as const;

const channelSchema = new Schema(
  {
    workspaceId: { ...reference, immutable: true },
    name: {
      type: String,
      required: true,
      cast: false,
      trim: true,
      validate: { validator: (value: string) => channelNameSchema.safeParse(value).success },
    },
    type: {
      type: String,
      enum: channelTypeSchema.options,
      required: true,
      immutable: true,
      cast: false,
    },
    accessMode: {
      type: String,
      enum: channelAccessSchema.options,
      required: true,
      immutable: true,
      cast: false,
    },
    order: { ...integer(0), default: 0 },
    revision: { ...integer(0), default: 0 },
    deletedAt: { type: Date, default: null },
  },
  { collection: 'channels', strict: 'throw', timestamps: true, versionKey: false },
);

const grantOperationSchema = new Schema(
  {
    revocationId: { type: String, required: true },
    operationId: { type: String, required: true },
    fingerprint: { type: String, required: true },
    actorUserId: { type: String, required: true },
    userId: { type: String, required: true },
    incarnation: integer(1),
    revision: integer(0),
    action: { type: String, enum: ['ADD', 'REMOVE'], required: true },
    state: { type: String, enum: ['PENDING', 'COMMITTED', 'SETTLED'], required: true },
    startedAt: { type: Date, required: true },
  },
  { _id: false, strict: 'throw' },
);

// Shared durable deny: raw grants must never admit a pending removal after restart.
export const privateGrantAdmission = { 'grantOperation.state': { $ne: 'PENDING' } } as const;

const grantSchema = new Schema(
  {
    workspaceId: { ...reference, immutable: true },
    channelId: { ...reference, immutable: true },
    membershipId: { ...reference, immutable: true },
    membershipIncarnation: integer(1),
    grantedByUserId: reference,
    grantedAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    grantOperation: { type: grantOperationSchema, default: undefined },
  },
  { collection: 'channelAccessGrants', strict: 'throw', timestamps: true, versionKey: false },
);

export const privateAccessIndexRequirements: readonly IndexRequirement[] = [
  {
    collection: 'channelAccessGrants',
    name: 'uq_grant_operation',
    key: { 'grantOperation.operationId': 1 },
    unique: true,
    partialFilterExpression: { 'grantOperation.operationId': { $exists: true } },
  },
  {
    collection: 'channelAccessGrants',
    name: 'ix_grant_pending',
    key: { 'grantOperation.state': 1, _id: 1 },
  },
];
for (const { collection, key, ...options } of [
  ...channelIndexRequirements,
  ...privateAccessIndexRequirements,
]) {
  (collection === 'channels' ? channelSchema : grantSchema).index(key, options);
}

// Provision only through a reviewed migration or a disposable test database.
// These rules also guard raw updates/$inc, which Mongoose path validators cannot fully check.
const safeInteger = (minimum: number) => ({
  bsonType: ['int', 'long', 'double'],
  minimum,
  maximum: Number.MAX_SAFE_INTEGER,
  multipleOf: 1,
});
const timestamps = {
  _id: { bsonType: 'objectId' },
  createdAt: { bsonType: 'date' },
  updatedAt: { bsonType: 'date' },
};
const objectId = { bsonType: 'objectId' };
const nullableDate = { bsonType: ['date', 'null'] };

// ECMAScript WhiteSpace + LineTerminator, exactly the characters String.trim removes.
const trimCharacters =
  '\\x{0009}-\\x{000D}\\x{0020}\\x{00A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}';
const nameEdge = `[^${trimCharacters}]`;

export const channelCollectionValidators = {
  channels: {
    $jsonSchema: {
      bsonType: 'object',
      additionalProperties: false,
      required: [
        '_id',
        'workspaceId',
        'name',
        'type',
        'accessMode',
        'order',
        'revision',
        'deletedAt',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        ...timestamps,
        workspaceId: objectId,
        name: {
          bsonType: 'string',
          minLength: 1,
          maxLength: 80,
          pattern: `\\A${nameEdge}(?:[\\s\\S]*${nameEdge})?\\z`,
        },
        type: { enum: [...channelTypeSchema.options] },
        accessMode: { enum: [...channelAccessSchema.options] },
        order: safeInteger(0),
        revision: safeInteger(0),
        deletedAt: nullableDate,
      },
    },
  },
  channelAccessGrants: {
    $jsonSchema: {
      bsonType: 'object',
      additionalProperties: false,
      required: [
        '_id',
        'workspaceId',
        'channelId',
        'membershipId',
        'membershipIncarnation',
        'grantedByUserId',
        'grantedAt',
        'revokedAt',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        ...timestamps,
        workspaceId: objectId,
        channelId: objectId,
        membershipId: objectId,
        membershipIncarnation: safeInteger(1),
        grantedByUserId: objectId,
        grantOperation: {
          bsonType: 'object',
          additionalProperties: false,
          required: [
            'operationId',
            'revocationId',
            'fingerprint',
            'actorUserId',
            'userId',
            'incarnation',
            'revision',
            'action',
            'state',
            'startedAt',
          ],
          properties: {
            revocationId: {
              bsonType: 'string',
              pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$',
            },
            operationId: {
              bsonType: 'string',
              pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',
            },
            fingerprint: { bsonType: 'string', pattern: '^[a-f0-9]{64}$' },
            actorUserId: { bsonType: 'string', pattern: '^[a-f0-9]{24}$' },
            userId: { bsonType: 'string', pattern: '^[a-f0-9]{24}$' },
            incarnation: safeInteger(1),
            revision: safeInteger(0),
            action: { enum: ['ADD', 'REMOVE'] },
            state: { enum: ['PENDING', 'COMMITTED', 'SETTLED'] },
            startedAt: { bsonType: 'date' },
          },
        },
        grantedAt: { bsonType: 'date' },
        revokedAt: nullableDate,
      },
    },
  },
} as const;

function registerChannelModels(connection: Connection) {
  return {
    Channel: connection.model('Channel', channelSchema),
    ChannelAccessGrant: connection.model('ChannelAccessGrant', grantSchema),
  };
}

const registeredModels = new WeakMap<Connection, ReturnType<typeof registerChannelModels>>();

export function channelModels(connection: Connection) {
  const existing = registeredModels.get(connection);
  if (existing) return existing;
  const models = registerChannelModels(connection);
  registeredModels.set(connection, models);
  return models;
}
