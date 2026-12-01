import { expect, it } from 'vitest';
import {
  invitationStateSchema,
  invitationMutationSchema,
  invitationCreateSchema,
  invitationPreviewInputSchema,
} from './workspace-invitations.js';
const operationId = 'f0000000-0000-4000-8000-000000000001';
it('uses operationId for invitation commands and rejects the legacy requestId body alias', () => {
  expect(invitationCreateSchema.parse({ operationId })).toEqual({ operationId });
  expect(invitationMutationSchema.parse({ operationId, expectedRevision: 2 })).toEqual({
    operationId,
    expectedRevision: 2,
  });
  for (const input of [{ requestId: operationId }, { operationId, requestId: operationId }]) {
    expect(invitationCreateSchema.safeParse(input).success).toBe(false);
    expect(invitationMutationSchema.safeParse({ ...input, expectedRevision: 2 }).success).toBe(
      false,
    );
  }
});
it('never permits a token on disabled/absent state and rejects fields that claim authority', () => {
  const state = { workspaceId: 'a'.repeat(24), status: 'disabled', revision: 0, token: null };
  expect(invitationStateSchema.safeParse(state).success).toBe(true);
  expect(invitationStateSchema.safeParse({ ...state, token: 'A'.repeat(43) }).success).toBe(false);
  expect(invitationCreateSchema.safeParse({ operationId, actorId: 'a'.repeat(24) }).success).toBe(
    false,
  );
  expect(invitationMutationSchema.safeParse({ operationId }).success).toBe(false);
  expect(invitationMutationSchema.safeParse({ operationId, expectedRevision: -1 }).success).toBe(
    false,
  );
  expect(invitationPreviewInputSchema.safeParse({ token: 'A'.repeat(43) + '\n' }).success).toBe(
    false,
  );
});
