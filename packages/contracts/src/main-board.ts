import { z } from 'zod';
import { boardContextSchema, boardPointSchema, boardSourceRefSchema } from './board.js';
import { commandAckSchema } from './common.js';
import { sessionCommandEnvelopeSchema, sessionParticipantIdSchema } from './session.js';

export const mainBoardLimits = {
  boards: 16,
  strokes: 128,
  boardBytes: 256 * 1024,
  strokePoints: 512,
  strokeBytes: 16 * 1024,
  receipts: 128,
  previewPoints: 32,
  previewIntervalMs: 50,
} as const;

const revision = z.number().int().nonnegative();
const mainScope = z.strictObject({ type: z.literal('MAIN') });
export const mainBoardSourceSchema = boardSourceRefSchema.extend({ scope: mainScope });
export const mainBoardContextSchema = boardContextSchema.extend({
  scope: mainScope,
  source: mainBoardSourceSchema,
});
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
});
const sequence = { context: mainBoardContextSchema, sequence: revision, version: revision };
const mutationContext = { board: mainBoardContextSchema, baseVersion: revision };

export const mainBoardCommandSchema = z.discriminatedUnion('kind', [
  sessionCommandEnvelopeSchema({ source: mainBoardSourceSchema }).extend({
    kind: z.literal('SNAPSHOT'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema({ ...mutationContext, stroke: strokeDraft }).extend({
    kind: z.literal('COMMIT'),
    audienceEpoch: revision,
  }),
  sessionCommandEnvelopeSchema(mutationContext).extend({
    kind: z.literal('UNDO'),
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
  z.strictObject({ kind: z.literal('COMMIT'), ...sequence, stroke }),
  z.strictObject({ kind: z.literal('UNDO'), ...sequence, strokeId: z.uuid() }),
  z.strictObject({ kind: z.literal('CLEAR'), ...sequence }),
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
    z.strictObject({
      kind: z.literal('SNAPSHOT'),
      ...sequence,
      strokes: z.array(stroke).max(mainBoardLimits.strokes),
    }),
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
