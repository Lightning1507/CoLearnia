import { describe, expect, it } from 'vitest';
import {
  discussionCloseAllInputSchema,
  discussionCommandAckSchema,
  discussionCreateInputSchema,
  discussionGroupInputSchema,
  sessionEligibilityAckSchema,
  sessionEligibilityInputSchema,
} from './session-discussion.js';

const requestId = '1c3b90f0-0c26-4e98-9a60-000000000001';
const sessionId = '507f1f77bcf86cd799439011';
const participantId = '507f1f77bcf86cd799439012';
const epoch = '1c3b90f0-0c26-4e98-9a60-000000000002';
const groupId = '1c3b90f0-0c26-4e98-9a60-000000000003';
const context = { requestId, sessionId, epoch, callGeneration: 1 };
const mutation = { ...context, expectedPolicyRevision: 0 };
const payload = {
  name: 'Nhóm học',
  purpose: 'Thảo luận bài giảng',
  rosterParticipantIds: [participantId],
};
const create = { ...mutation, payload };

describe('discussion commands', () => {
  it('trims text and counts Unicode characters at the name and purpose limits', () => {
    const input = {
      ...create,
      payload: { ...payload, name: `  ${'📚'.repeat(80)}  `, purpose: ` ${'あ'.repeat(500)} ` },
    };
    expect(discussionCreateInputSchema.parse(input).payload).toEqual({
      ...payload,
      name: '📚'.repeat(80),
      purpose: 'あ'.repeat(500),
    });
  });

  it.each([
    { name: ' \t\n' },
    { name: 'あ'.repeat(81) },
    { purpose: '  ' },
    { purpose: '📚'.repeat(501) },
    { rosterParticipantIds: [] },
    { rosterParticipantIds: [groupId] },
    { rosterParticipantIds: [participantId, participantId] },
    { rosterParticipantIds: [participantId, participantId.toUpperCase()] },
    { actorId: participantId },
  ])('rejects invalid text, roster or client authority (%j)', (override) => {
    expect(
      discussionCreateInputSchema.safeParse({ ...create, payload: { ...payload, ...override } })
        .success,
    ).toBe(false);
  });

  it.each([
    { callGeneration: 0 },
    { expectedPolicyRevision: -1 },
    { expectedPolicyRevision: 0.5 },
    { requestId: 'request' },
    { sessionId: epoch },
    { epoch: sessionId },
    { role: 'HOST' },
  ])('validates the mutation envelope (%j)', (override) => {
    expect(discussionCreateInputSchema.safeParse({ ...create, ...override }).success).toBe(false);
  });

  it('requires a UUID group target and an empty close-all payload', () => {
    expect(
      discussionGroupInputSchema.parse({ ...mutation, payload: { groupId } }).payload.groupId,
    ).toBe(groupId);
    expect(
      discussionGroupInputSchema.safeParse({ ...mutation, payload: { groupId: sessionId } })
        .success,
    ).toBe(false);
    expect(
      discussionGroupInputSchema.safeParse({ ...mutation, payload: { groupId, force: true } })
        .success,
    ).toBe(false);
    expect(discussionCloseAllInputSchema.parse({ ...mutation, payload: {} }).payload).toEqual({});
    expect(
      discussionCloseAllInputSchema.safeParse({ ...mutation, payload: { groupId } }).success,
    ).toBe(false);
  });

  it.each(['completed', 'pending'])('accepts %s lifecycle acknowledgements', (status) => {
    const ack = {
      requestId,
      data: {
        status,
        result: { groupId, policyRevision: 1, cleanupPending: status === 'pending' },
      },
    };
    expect(discussionCommandAckSchema.parse(ack)).toEqual(ack);
    expect(
      discussionCommandAckSchema.safeParse({
        ...ack,
        data: { ...ack.data, result: { ...ack.data.result, groupId: null } },
      }).success,
    ).toBe(true);
    expect(
      discussionCommandAckSchema.safeParse({
        ...ack,
        data: { ...ack.data, result: { ...ack.data.result, policyRevision: -1 } },
      }).success,
    ).toBe(false);
  });

  it('rejects extra lifecycle acknowledgement fields and invalid counters', () => {
    const result = { groupId, policyRevision: 0, cleanupPending: false };
    const ack = { requestId, data: { status: 'completed', result } };
    for (const override of [
      { groupId: sessionId },
      { policyRevision: 0.5 },
      { cleanupPending: 'false' },
      { actorId: participantId },
    ]) {
      expect(
        discussionCommandAckSchema.safeParse({
          ...ack,
          data: { ...ack.data, result: { ...result, ...override } },
        }).success,
      ).toBe(false);
    }
    expect(discussionCommandAckSchema.safeParse({ ...ack, auth: {} }).success).toBe(false);
  });
});

describe('session eligibility read model', () => {
  const participant = {
    participantId,
    displayName: 'Nguyễn An',
    role: 'MEMBER',
    scope: { type: 'MAIN' },
    connected: true,
  };
  const ack = {
    requestId,
    data: { status: 'completed', result: { policyRevision: 0, participants: [participant] } },
  };

  it('reads without an expected policy revision', () => {
    const input = { ...context, payload: {} };
    expect(sessionEligibilityInputSchema.parse(input)).toEqual(input);
    expect(
      sessionEligibilityInputSchema.safeParse({ ...input, expectedPolicyRevision: 0 }).success,
    ).toBe(false);
    expect(
      sessionEligibilityInputSchema.safeParse({ ...input, payload: { participantId } }).success,
    ).toBe(false);
    expect(sessionEligibilityAckSchema.parse(ack)).toEqual(ack);
    const groupedHost = {
      ...participant,
      role: 'HOST',
      scope: { type: 'GROUP', groupId },
      connected: false,
    };
    expect(
      sessionEligibilityAckSchema.safeParse({
        ...ack,
        data: { ...ack.data, result: { ...ack.data.result, participants: [groupedHost] } },
      }).success,
    ).toBe(true);
  });

  it.each([
    { auth: {} },
    { userId: participantId },
    { role: 'ADMIN' },
    { scope: { type: 'GROUP', groupId: sessionId } },
    { connected: 'true' },
  ])('rejects authority fields and invalid participant data (%j)', (override) => {
    expect(
      sessionEligibilityAckSchema.safeParse({
        ...ack,
        data: {
          ...ack.data,
          result: { ...ack.data.result, participants: [{ ...participant, ...override }] },
        },
      }).success,
    ).toBe(false);
  });

  it('accepts common errors and rejects pending reads or unknown result fields', () => {
    const error = { requestId, error: { code: 'FORBIDDEN', message: 'Không có quyền.' } };
    expect(sessionEligibilityAckSchema.parse(error)).toEqual(error);
    expect(discussionCommandAckSchema.parse(error)).toEqual(error);
    expect(
      sessionEligibilityAckSchema.safeParse({ ...ack, data: { ...ack.data, status: 'pending' } })
        .success,
    ).toBe(false);
    expect(
      sessionEligibilityAckSchema.safeParse({
        ...ack,
        data: { ...ack.data, result: { ...ack.data.result, auth: {} } },
      }).success,
    ).toBe(false);
  });
});
