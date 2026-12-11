import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { recordingCommandSchema, recordingCommandAckSchema } from './recording.js';

const start = {
  action: 'START',
  sessionId: '111111111111111111111111',
  epoch: randomUUID(),
  requestId: randomUUID(),
  callGeneration: 1,
  expectedPolicyRevision: 1,
};
it('accepts an optional server clock sample for display without exposing internal recording metadata', () => {
  const ack = {
    requestId: start.requestId,
    data: { status: 'completed', result: null, serverTime: '2026-12-11T02:00:00.000Z' },
  };
  expect(recordingCommandAckSchema.safeParse(ack).success).toBe(true);
  expect(
    recordingCommandAckSchema.safeParse({ ...ack, data: { ...ack.data, serverTime: 'invalid' } })
      .success,
  ).toBe(false);
  expect(
    recordingCommandAckSchema.safeParse({
      ...ack,
      data: { ...ack.data, artifactRef: randomUUID() },
    }).success,
  ).toBe(false);
});
it('does not accept client actor, scope or internal artifact locators as recording authority', () => {
  expect(recordingCommandSchema.safeParse(start).success).toBe(true);
  for (const extra of [
    { actorId: 'fake' },
    { scope: { type: 'MAIN' } },
    { artifactRef: randomUUID() },
  ])
    expect(recordingCommandSchema.safeParse({ ...start, ...extra }).success).toBe(false);
});
it('requires an exact recording attempt for Stop and Cancel', () => {
  expect(recordingCommandSchema.safeParse({ ...start, action: 'STOP' }).success).toBe(false);
  expect(
    recordingCommandSchema.safeParse({
      ...start,
      action: 'CANCEL',
      recordingId: start.sessionId,
      attemptId: randomUUID(),
      generation: 1,
    }).success,
  ).toBe(true);
});
it('requires the original Start key for resolution and a matching outcome shape', () => {
  expect(recordingCommandSchema.safeParse({ ...start, action: 'RESOLVE_START' }).success).toBe(
    false,
  );
  expect(
    recordingCommandSchema.safeParse({
      ...start,
      action: 'RESOLVE_START',
      startRequestId: randomUUID(),
    }).success,
  ).toBe(true);
  const result = {
    state: 'START_RESOLVED',
    sessionId: start.sessionId,
    epoch: start.epoch,
    startRequestId: start.requestId,
    outcome: 'FENCED',
    recording: null,
  };
  expect(
    recordingCommandAckSchema.safeParse({
      requestId: randomUUID(),
      data: { status: 'completed', result },
    }).success,
  ).toBe(true);
  expect(
    recordingCommandAckSchema.safeParse({
      requestId: randomUUID(),
      data: { status: 'completed', result: { ...result, outcome: 'FOUND' } },
    }).success,
  ).toBe(false);
});
it('carries ambiguous Start as pending without manufacturing a recording identity', () => {
  const pending = {
    requestId: start.requestId,
    data: {
      status: 'pending',
      result: {
        state: 'START_UNCERTAIN',
        sessionId: start.sessionId,
        epoch: start.epoch,
        startRequestId: start.requestId,
        cleanupPending: true,
      },
    },
  };
  expect(recordingCommandAckSchema.safeParse(pending).success).toBe(true);
  expect(
    recordingCommandAckSchema.safeParse({
      ...pending,
      data: { ...pending.data, status: 'completed' },
    }).success,
  ).toBe(false);
});
