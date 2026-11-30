import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { attachmentRequestBytes } from '@colearnia/contracts';

export const uploadBudgetSchema = z
  .strictObject({
    processInFlight: z.number().int().min(1).max(8),
    perWorkspaceInFlight: z.number().int().min(1).max(8),
    processBytes: z
      .number()
      .int()
      .min(attachmentRequestBytes)
      .max(8 * attachmentRequestBytes),
    imagePixels: z.number().int().min(1).max(16_000_000),
    executionMs: z.number().int().min(1000).max(120_000),
    queryMs: z.number().int().min(100).max(5000),
    scratchRoot: z.string().refine(isAbsolute),
  })
  .refine((budget) => budget.perWorkspaceInFlight <= budget.processInFlight);

export type UploadBudget = z.infer<typeof uploadBudgetSchema>;

export function readUploadBudget(value: string | undefined, poolSize: number) {
  if (!value) return undefined;
  const budget = uploadBudgetSchema.parse(JSON.parse(value));
  if (budget.processInFlight + 1 >= poolSize)
    throw new Error(
      'Upload admission and cleanup must leave MongoDB pool capacity for other operations',
    );
  return budget;
}
