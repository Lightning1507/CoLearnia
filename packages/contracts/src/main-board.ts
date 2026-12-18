import { z } from 'zod';
import {
  boardContextSchema,
  boardFrameContextSchema,
  boardPointSchema,
  boardSourceRefSchema,
} from './board.js';
import { commandAckSchema } from './common.js';
import { boardIntentSchema } from './board-intent.js';
import { boardFrozenFrameSchema } from './board-frame.js';
import {
  sessionCommandEnvelopeSchema,
  sessionParticipantIdSchema,
  sessionScopeRefSchema,
} from './session.js';

export const mainBoardLimits = {
  boards: 16,
  strokes: 128,
  boardBytes: 256 * 1024,
  strokePoints: 512,
  strokeBytes: 16 * 1024,
  receipts: 128,
  previewPoints: 32,
  previewIntervalMs: 50,
  mainTemporaryStrokeMs: 3000,
} as const;

const revision = z.number().int().nonnegative();
const mainScope = z.strictObject({ type: z.literal('MAIN') });
// Historical wire names stay compatible with MAIN; the same protocol serves group boards.
export const mainBoardSourceSchema = boardSourceRefSchema;
export const mainBoardContextSchema = z.union([
  boardContextSchema.extend({
    scope: mainScope,
    source: boardSourceRefSchema.extend({ scope: mainScope }),
  }),
  boardFrameContextSchema,
]);
const style = {
  color: z.string().regex(/^#[\da-f]{6}$/i),
  width: z.number().min(0.001).max(0.05),
};
const strokeDraft = z.strictObject({
  ...style,
  points: z.array(boardPointSchema).min(1).max(mainBoardLimits.strokePoints),
});
const stroke = strokeDraft.extend({
  id: z.uuid(),
  authorId: sessionParticipantIdSchema,
  expiresAt: z.iso.datetime().optional(),
  frameId: z.uuid().optional(),
});
const sequence = {
  context: mainBoardContextSchema,
  sequence: revision,
  version: revision,
  // Additive for non-expiring MAIN packets; required below when a TTL is present.
  serverTime: z.iso.datetime().optional(),
};
const mutationContext = { board: mainBoardContextSchema, baseVersion: revision };

export const mainBoardCommandSchema = z.discriminatedUnion('kind', [
  sessionCommandEnvelopeSchema({
    source: mainBoardSourceSchema.optional(),
    scope: sessionScopeRefSchema.optional(),
  }).extend({
    kind: z.literal('SNAPSHOT'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema({
    ...mutationContext,
    stroke: strokeDraft,
    temporary: z.literal(true).optional(),
  }).extend({
    kind: z.literal('COMMIT'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema(mutationContext).extend({
    kind: z.literal('UNDO'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema({ ...mutationContext, strokeId: z.uuid() }).extend({
    kind: z.literal('ERASE'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema(mutationContext).extend({
    kind: z.literal('CLEAR'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema({
    board: mainBoardContextSchema,
    ...style,
    points: z.array(boardPointSchema).max(mainBoardLimits.previewPoints),
  }).extend({
    kind: z.literal('PREVIEW'),
    audienceEpoch: revision,
  }),
]);

export const mainBoardEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('FRAME'),
    ...sequence,
    context: boardFrameContextSchema,
    frame: boardFrozenFrameSchema.nullable(),
  }),
  z
    .strictObject({ kind: z.literal('COMMIT'), ...sequence, stroke })
    .refine((event) => !event.stroke.expiresAt || Boolean(event.serverTime)),
  z.strictObject({ kind: z.literal('UNDO'), ...sequence, strokeId: z.uuid() }),
  z.strictObject({ kind: z.literal('CLEAR'), ...sequence }),
  z
    .strictObject({ kind: z.literal('INTENT'), ...sequence, intent: boardIntentSchema.nullable() })
    .refine((event) => !event.intent || Boolean(event.serverTime)),
]);
export const mainBoardPreviewSchema = z.strictObject({
  context: mainBoardContextSchema,
  authorId: sessionParticipantIdSchema,
  policyRevision: revision,
  ...style,
  points: z.array(boardPointSchema).max(mainBoardLimits.previewPoints),
});
export const mainBoardAckSchema = commandAckSchema(
  z.discriminatedUnion('kind', [
    z
      .strictObject({
        kind: z.literal('SNAPSHOT'),
        ...sequence,
        strokes: z.array(stroke).max(mainBoardLimits.strokes),
        intent: boardIntentSchema.nullable().optional(),
        frame: boardFrozenFrameSchema.nullable().optional(),
      })
      .refine(
        (snapshot) =>
          Boolean(snapshot.serverTime) ||
          (!snapshot.intent && snapshot.strokes.every((stroke) => !stroke.expiresAt)),
      )
      .refine(
        (snapshot) =>
          snapshot.context.scope.type === 'GROUP' ||
          (!snapshot.frame && snapshot.strokes.every((stroke) => !stroke.frameId)),
      ),
    z.strictObject({
      kind: z.literal('MUTATION'),
      duplicate: z.boolean(),
      ...sequence,
      event: mainBoardEventSchema.optional(),
    }),
    z.strictObject({ kind: z.literal('PREVIEW') }),
  ]),
);

export type MainBoardSource = z.infer<typeof mainBoardSourceSchema>;
export type MainBoardContext = z.infer<typeof mainBoardContextSchema>;
export type MainBoardCommand = z.infer<typeof mainBoardCommandSchema>;
export type MainBoardAck = z.infer<typeof mainBoardAckSchema>;
export type MainBoardEvent = z.infer<typeof mainBoardEventSchema>;
export type MainBoardPreview = z.infer<typeof mainBoardPreviewSchema>;
export type MainBoardStroke = z.infer<typeof stroke>;

export const mainBoardDeliverySchema = z.strictObject({
  callGeneration: z.number().int().positive(),
  audienceEpoch: revision,
  policyRevision: revision,
  board: z.union([
    mainBoardEventSchema,
    mainBoardPreviewSchema.extend({ kind: z.literal('PREVIEW') }),
  ]),
});
export type MainBoardDelivery = z.infer<typeof mainBoardDeliverySchema>;
