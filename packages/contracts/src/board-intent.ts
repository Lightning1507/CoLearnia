import { z } from 'zod';
import { boardFrameContextSchema } from './board.js';
import { commandAckSchema } from './common.js';
import { authenticatedContextSchema } from './auth.js';
import { liveContextSchema } from './session-context.js';
import { sessionCommandEnvelopeSchema } from './session.js';

// source-s2-m5-03. No production TTL is selected implicitly.
export const boardIntentConfigSchema = z.strictObject({
  ttlMs: z.number().int().min(1000).max(120_000),
});
export const groupBoardConfigSchema = z.strictObject({
  liveStrokeTtlMs: z.number().int().min(100).max(120_000),
});
const revision = z.number().int().nonnegative();
const owner = liveContextSchema.pick({
  participantId: true,
  callGeneration: true,
  audienceEpoch: true,
  policyRevision: true,
});
export const boardIntentSchema = z.strictObject({
  intentId: z.uuid(),
  operationId: z.uuid(),
  context: boardFrameContextSchema,
  owner,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  state: z.literal('RESERVED'),
});
export const boardIntentCommandSchema = z.discriminatedUnion('kind', [
  sessionCommandEnvelopeSchema({ board: boardFrameContextSchema, baseVersion: revision }).extend({
    kind: z.literal('BEGIN'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema({ board: boardFrameContextSchema, intentId: z.uuid() }).extend({
    kind: z.literal('CANCEL'),
    audienceEpoch: revision,
  }),
]);
export const boardIntentAckSchema = commandAckSchema(
  z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('BEGIN'), intent: boardIntentSchema }),
    z.strictObject({
      kind: z.literal('CANCEL'),
      intentId: z.uuid(),
      state: z.literal('CANCELLED'),
    }),
  ]),
);
// Server-only M2 lookup. The adapter authenticates socketId + auth under the M4 gate.
export const boardIntentResolveSchema = z.strictObject({
  auth: authenticatedContextSchema,
  socketId: z.string().min(1).max(256),
  context: boardFrameContextSchema,
  owner,
  intentId: z.uuid(),
});
export const boardIntentInvalidationSchema = z.strictObject({
  intent: boardIntentSchema,
  reason: z.enum([
    'LEFT',
    'ACCESS_REVOKED',
    'SCOPE_CLOSED',
    'SESSION_ENDED',
    'SOURCE_CHANGED',
    'SOURCE_ENDED',
    'INTENT_EXPIRED',
    'CANCELLED',
    'DISABLED',
    'RUNTIME_RESTART',
  ]),
});
export type BoardIntent = z.infer<typeof boardIntentSchema>;
export type BoardIntentCommand = z.infer<typeof boardIntentCommandSchema>;
export type BoardIntentAck = z.infer<typeof boardIntentAckSchema>;
export type BoardIntentConfig = z.infer<typeof boardIntentConfigSchema>;
export type BoardIntentResolve = z.infer<typeof boardIntentResolveSchema>;
export type BoardIntentInvalidation = z.infer<typeof boardIntentInvalidationSchema>;
export type BoardIntentResolution =
  | { ok: true; intent: BoardIntent }
  | { ok: false; errorCode: 'FORBIDDEN' | 'CONFLICT' | 'DEPENDENCY_UNAVAILABLE' | 'SERVER_BUSY' };
export type ResolveBoardIntent = (input: BoardIntentResolve) => Promise<BoardIntentResolution>;
