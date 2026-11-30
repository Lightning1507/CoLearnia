import { z } from 'zod';
import { commandAckSchema } from './common.js';
import { sessionCommandEnvelopeSchema, sessionParticipantIdSchema } from './session.js';

const revision = z.number().int().nonnegative();
const ids = z
  .array(sessionParticipantIdSchema)
  .min(1)
  .refine(
    (values) => new Set(values.map((id) => id.toLowerCase())).size === values.length,
    'Participant IDs must be unique',
  );
const name = z
  .string()
  .trim()
  .refine((value) => Array.from(value).length >= 1 && Array.from(value).length <= 80);
export const activityDraftGroupSchema = z.strictObject({ name, participantIds: ids });
const groups = z
  .array(activityDraftGroupSchema)
  .min(1)
  .refine((values) => {
    const all = values.flatMap((group) => group.participantIds.map((id) => id.toLowerCase()));
    return new Set(all).size === all.length;
  }, 'A participant may be assigned only once');
export const activityDraftSaveInputSchema = sessionCommandEnvelopeSchema({
  draftId: z.uuid().nullable(),
  expectedDraftRevision: revision.nullable(),
  durationMinutes: z.number().int().min(1).max(120),
  assignment: z.discriminatedUnion('mode', [
    z.strictObject({ mode: z.literal('MANUAL'), groups }),
    z
      .strictObject({
        mode: z.literal('RANDOM'),
        participantIds: ids,
        groupCount: z.number().int().positive(),
      })
      .refine(
        (value) => value.groupCount <= value.participantIds.length,
        'Each group needs a participant',
      ),
  ]),
}).refine(
  (value) => (value.payload.draftId === null) === (value.payload.expectedDraftRevision === null),
  'Draft ID and revision must be paired',
);
export const activityDraftGetInputSchema = sessionCommandEnvelopeSchema({}).omit({
  expectedPolicyRevision: true,
});
export const activityDraftSchema = z.strictObject({
  draftId: z.uuid(),
  draftRevision: revision,
  preparedPolicyRevision: revision,
  durationMinutes: z.number().int().min(1).max(120),
  groups,
  stale: z.boolean(),
});
export const activityDraftAckSchema = commandAckSchema(
  z.strictObject({
    status: z.literal('completed'),
    result: z.strictObject({ policyRevision: revision, draft: activityDraftSchema.nullable() }),
  }),
);
export type ActivityDraftSaveInput = z.infer<typeof activityDraftSaveInputSchema>;
export type ActivityDraft = z.infer<typeof activityDraftSchema>;
export type ActivityDraftAck = z.infer<typeof activityDraftAckSchema>;
