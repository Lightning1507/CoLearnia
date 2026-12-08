import { z } from 'zod';
import { workspaceDocumentIdSchema } from './workspace.js';

export const recordingListSchema = z.strictObject({
  recordings: z
    .array(
      z.strictObject({
        recordingId: workspaceDocumentIdSchema,
        sessionId: workspaceDocumentIdSchema,
        readyAt: z.iso.datetime(),
      }),
    )
    .max(20),
  cursor: z.string().max(60).nullable(),
});
