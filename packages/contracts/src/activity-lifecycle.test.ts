import { expect, it } from 'vitest';
import {
  activityStartInputSchema,
  activityCancelInputSchema,
  activityMembershipInputSchema,
  activityLifecycleAckSchema,
} from './activity-lifecycle.js';
const uuid = '10000000-0000-4000-8000-000000000001';
const envelope = {
  requestId: uuid,
  sessionId: '000000000000000000000001',
  epoch: uuid,
  callGeneration: 1,
  expectedPolicyRevision: 1,
};
it('validates strict versioned start/cancel/membership commands without client deadline or actor', () => {
  const input = { ...envelope, payload: { draftId: uuid, draftRevision: 1 } };
  expect(activityStartInputSchema.safeParse(input).success).toBe(true);
  for (const payload of [
    { ...input.payload, deadline: '2099-01-01T00:00:00Z' },
    { ...input.payload, draftRevision: 0 },
    { ...input.payload, actorId: envelope.sessionId },
  ])
    expect(activityStartInputSchema.safeParse({ ...input, payload }).success).toBe(false);
  expect(
    activityCancelInputSchema.safeParse({ ...envelope, payload: { roundId: uuid } }).success,
  ).toBe(true);
  expect(
    activityMembershipInputSchema.safeParse({
      ...envelope,
      payload: { roundId: uuid, groupId: uuid },
    }).success,
  ).toBe(true);
  expect(
    activityMembershipInputSchema.safeParse({
      ...envelope,
      payload: { roundId: uuid, groupId: uuid, participantId: envelope.sessionId },
    }).success,
  ).toBe(false);
});
it('separates cancellation/pending from remaining byte cleanup in public ACK', () => {
  expect(
    activityLifecycleAckSchema.safeParse({
      requestId: uuid,
      data: {
        status: 'completed',
        result: {
          round: { roundId: uuid, deadline: '2099-01-01T00:00:00Z' },
          serverTime: '2026-11-30T00:00:00Z',
          outcome: 'CANCELLED',
          cleanupPending: true,
          policyRevision: 2,
        },
      },
    }).success,
  ).toBe(true);
});
