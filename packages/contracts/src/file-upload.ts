import { z } from 'zod';
import { workspaceDocumentIdSchema } from './workspace.js';

export const attachmentBytes = 10 * 1024 * 1024;
export const attachmentRequestBytes = attachmentBytes + 64 * 1024;
export const attachmentUploadIdSchema = z.uuidv7();
export const attachmentUploadInputSchema = z.strictObject({
  byteSize: z.coerce.number().int().positive().max(attachmentBytes),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
export const attachmentMimeSchema = z.enum([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
  'text/plain',
]);
export const stagedAttachmentSchema = z.strictObject({
  uploadId: attachmentUploadIdSchema,
  fileId: workspaceDocumentIdSchema,
  expiresAt: z.iso.datetime(),
  state: z.literal('STAGED'),
  originalName: z.string(),
  mimeType: attachmentMimeSchema,
  byteSize: z.number().int().positive().max(attachmentBytes),
  dimensions: z
    .strictObject({ width: z.number().int().positive(), height: z.number().int().positive() })
    .nullable(),
});
export const attachmentUploadStatusSchema = z.union([
  stagedAttachmentSchema,
  stagedAttachmentSchema.pick({ uploadId: true, expiresAt: true }).extend({
    state: z.enum(['UPLOADING', 'CLEANUP_PENDING']),
  }),
]);
export type StagedAttachment = z.infer<typeof stagedAttachmentSchema>;
