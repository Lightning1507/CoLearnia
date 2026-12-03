import { expect, it } from 'vitest';
import {
  hostHelpEnterInputSchema,
  hostHelpLeaveInputSchema,
  announcementStopInputSchema,
  hostControlsAckSchema,
} from './host-controls.js';

const input = {
  requestId: '00000000-0000-4000-8000-000000000001',
  sessionId: 'a'.repeat(24),
  epoch: '00000000-0000-4000-8000-000000000002',
  callGeneration: 1,
  expectedPolicyRevision: 0,
  payload: { groupId: '00000000-0000-4000-8000-000000000003' },
};
it('rejects client supplied role, scope and malformed group IDs', () => {
  expect(hostHelpEnterInputSchema.safeParse(input).success).toBe(true);
  expect(hostHelpEnterInputSchema.safeParse({ ...input, role: 'HOST' }).success).toBe(false);
  expect(
    hostHelpEnterInputSchema.safeParse({ ...input, payload: { ...input.payload, scope: 'GROUP' } })
      .success,
  ).toBe(false);
  expect(
    hostHelpEnterInputSchema.safeParse({ ...input, payload: { groupId: 'a'.repeat(24) } }).success,
  ).toBe(false);
  expect(hostHelpLeaveInputSchema.safeParse(input).success).toBe(false);
  expect(announcementStopInputSchema.safeParse({ ...input, payload: {} }).success).toBe(false);
});
it('binds help result to its generation/audience without granting a pending scope', () => {
  const ack = {
    requestId: input.requestId,
    data: {
      status: 'pending',
      result: {
        policyRevision: 1,
        callGeneration: 1,
        audienceEpoch: 2,
        scope: null,
        cleanupPending: true,
        microphone: 'preserve',
        announcement: null,
      },
    },
  };
  expect(hostControlsAckSchema.safeParse(ack).success).toBe(true);
  expect(
    hostControlsAckSchema.safeParse({
      ...ack,
      data: { ...ack.data, result: { ...ack.data.result, audienceEpoch: -1 } },
    }).success,
  ).toBe(false);
});
