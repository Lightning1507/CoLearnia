import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { activityDraftSaveInputSchema } from './activity-draft.js';

const a = 'a'.repeat(24),
  b = 'b'.repeat(24);
const input = {
  requestId: randomUUID(),
  sessionId: '1'.repeat(24),
  epoch: randomUUID(),
  callGeneration: 1,
  expectedPolicyRevision: 2,
  payload: {
    draftId: null,
    expectedDraftRevision: null,
    durationMinutes: 30,
    assignment: { mode: 'RANDOM', participantIds: [a, b], groupCount: 2 },
  },
};
describe('ACTIVITY draft contract', () => {
  it.each([1, 120])('accepts duration %i and random assignment', (durationMinutes) => {
    expect(
      activityDraftSaveInputSchema.parse({
        ...input,
        payload: { ...input.payload, durationMinutes },
      }),
    ).toHaveProperty('payload.durationMinutes', durationMinutes);
  });
  it.each([0, 121, 1.5, '30'])('rejects invalid duration %j', (durationMinutes) => {
    expect(
      activityDraftSaveInputSchema.safeParse({
        ...input,
        payload: { ...input.payload, durationMinutes },
      }).success,
    ).toBe(false);
  });
  it.each([
    { mode: 'RANDOM', participantIds: [a, a.toUpperCase()], groupCount: 1 },
    { mode: 'RANDOM', participantIds: [a], groupCount: 2 },
    {
      mode: 'MANUAL',
      groups: [
        { name: 'A', participantIds: [a] },
        { name: 'B', participantIds: [a] },
      ],
    },
    { mode: 'MANUAL', groups: [{ name: 'A', participantIds: [] }] },
  ])('rejects duplicate/empty or impossible assignment %j', (assignment) => {
    expect(
      activityDraftSaveInputSchema.safeParse({
        ...input,
        payload: { ...input.payload, assignment },
      }).success,
    ).toBe(false);
  });
  it('accepts manual edits and requires paired draft identity/revision', () => {
    const manual = {
      ...input,
      payload: {
        ...input.payload,
        assignment: {
          mode: 'MANUAL',
          groups: [{ name: ' Nhóm A ', participantIds: [a, b] }],
        },
      },
    };
    expect(activityDraftSaveInputSchema.parse(manual).payload.assignment).toMatchObject({
      groups: [{ name: 'Nhóm A' }],
    });
    expect(
      activityDraftSaveInputSchema.safeParse({
        ...manual,
        payload: { ...manual.payload, draftId: randomUUID() },
      }).success,
    ).toBe(false);
  });
  it('rejects client deadline or actor authority fields', () => {
    expect(
      activityDraftSaveInputSchema.safeParse({
        ...input,
        payload: { ...input.payload, deadline: '2099-01-01T00:00:00Z' },
      }).success,
    ).toBe(false);
    expect(activityDraftSaveInputSchema.safeParse({ ...input, role: 'HOST' }).success).toBe(false);
  });
});
