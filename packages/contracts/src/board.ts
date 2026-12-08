import { z } from 'zod';
import { commonErrorCodeSchema } from './errors.js';
import { mediaSourceDescriptorSchema } from './media-source.js';
import {
  sessionEpochSchema,
  sessionIdSchema,
  sessionParticipantIdSchema,
  sessionScopeRefSchema,
} from './session.js';
import { workspaceDocumentIdSchema } from './workspace.js';

const groupScope = sessionScopeRefSchema.options[1];
const sourceFields = mediaSourceDescriptorSchema.shape;
export const boardPointSchema = z.strictObject({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
});
export const boardSourceRefSchema = z.strictObject({
  sourceId: sourceFields.sourceId,
  sourceGeneration: sourceFields.sourceGeneration,
  sourceRevision: sourceFields.sourceRevision,
  scope: sessionScopeRefSchema,
});
export const boardContextSchema = z.strictObject({
  sessionId: sessionIdSchema,
  epoch: sessionEpochSchema,
  boardId: z.uuid(),
  contextVersion: z.number().int().nonnegative(),
  scope: sessionScopeRefSchema,
  source: boardSourceRefSchema,
});

// FRAME operations belong to groups. DISCUSSION inherits MAIN, while ACTIVITY uses its own source.
export const boardFrameContextSchema = boardContextSchema
  .extend({
    scope: groupScope.extend({ mode: z.enum(['DISCUSSION', 'ACTIVITY']) }),
  })
  .refine(
    ({ scope, source }) =>
      scope.mode === 'DISCUSSION'
        ? source.scope.type === 'MAIN'
        : source.scope.type === 'GROUP' && source.scope.groupId === scope.groupId,
    { path: ['source', 'scope'], message: 'Source must belong to the board mode.' },
  );

// The adapter supplies these stamps after resolving authority. They are never client grants.
const frameOwner = z.strictObject({
  participantId: sessionParticipantIdSchema,
  callGeneration: z.number().int().positive(),
  audienceEpoch: z.number().int().nonnegative(),
  policyRevision: z.number().int().nonnegative(),
});
const frameIdentity = z.strictObject({
  context: boardFrameContextSchema,
  owner: frameOwner,
  intentId: z.uuid(),
  frameId: z.uuid(),
});
const operation = frameIdentity.extend({ operationId: z.uuid() });
const intent = operation.extend({ kind: z.literal('INTENT'), expiresAt: z.iso.datetime() });
const artifact = z.strictObject({ fileId: workspaceDocumentIdSchema, referenceId: z.uuid() });
const bind = operation.extend({ kind: z.literal('BIND'), artifact });
const release = operation.extend({ kind: z.literal('RELEASE'), artifact });
const contextEndReasons = ['SESSION_ENDED', 'SCOPE_CLOSED', 'RUNTIME_RESTART'] as const;
const invalidation = operation.extend({ kind: z.literal('INVALIDATE') });

// A bind can still be provisional. Consumers must fence publication and verify the
// stored target state before applying or replaying invalidation.
export const boardFrameInvalidationSchema = z.discriminatedUnion('target', [
  invalidation.extend({
    target: z.literal('UNPUBLISHED_INTENT'),
    artifact: artifact.nullable(),
    reason: z.enum([
      ...contextEndReasons,
      'LEFT',
      'ACCESS_REVOKED',
      'SOURCE_CHANGED',
      'SOURCE_ENDED',
      'INTENT_EXPIRED',
      'CANCELLED',
    ]),
  }),
  invalidation.extend({
    target: z.literal('PUBLISHED_FRAME'),
    artifact,
    reason: z.enum(contextEndReasons),
  }),
]);

export const boardFrameCommandSchema = z.discriminatedUnion('kind', [
  intent,
  bind,
  release,
  boardFrameInvalidationSchema,
]);
export const boardFrameAckSchema = z.union([
  z.strictObject({ status: z.literal('pending'), command: boardFrameCommandSchema }),
  z.strictObject({
    status: z.literal('completed'),
    command: z.discriminatedUnion('kind', [intent, bind]),
  }),
  z.strictObject({
    status: z.literal('completed'),
    command: z.discriminatedUnion('kind', [release, boardFrameInvalidationSchema]),
    permissionRevoked: z.literal(true),
    pendingInvalidated: z.literal(true),
    cleanupPending: z.boolean(),
  }),
  z.strictObject({
    status: z.literal('rejected'),
    command: boardFrameCommandSchema,
    errorCode: commonErrorCodeSchema,
    retryable: z.boolean(),
  }),
]);

export type BoardPoint = z.infer<typeof boardPointSchema>;
export type BoardFrameCommand = z.infer<typeof boardFrameCommandSchema>;
export type BoardFrameInvalidation = z.infer<typeof boardFrameInvalidationSchema>;
export type BoardFrameAck = z.infer<typeof boardFrameAckSchema>;

// Inputs are parsed DTOs. Reparse to canonicalize object key order after storage or transport.
export function matchesBoardFrameAck(command: BoardFrameCommand, ack: BoardFrameAck): boolean {
  return (
    JSON.stringify(boardFrameCommandSchema.parse(command)) ===
    JSON.stringify(boardFrameCommandSchema.parse(ack.command))
  );
}

type Command<Kind extends BoardFrameCommand['kind']> = Extract<BoardFrameCommand, { kind: Kind }>;
type Ack<
  Kind extends BoardFrameCommand['kind'],
  Receipt extends BoardFrameAck = BoardFrameAck,
> = Receipt extends BoardFrameAck
  ? Command<Kind> extends Receipt['command']
    ? Omit<Receipt, 'command'> & { command: Command<Kind> }
    : never
  : never;

export interface BoardFramePort {
  intent(command: Command<'INTENT'>): Promise<Ack<'INTENT'>>;
  bind(command: Command<'BIND'>): Promise<Ack<'BIND'>>;
  release(command: Command<'RELEASE'>): Promise<Ack<'RELEASE'>>;
  invalidate(command: BoardFrameInvalidation): Promise<Ack<'INVALIDATE'>>;
}
