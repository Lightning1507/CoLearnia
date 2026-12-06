import type { BoardFrameCommand } from '@colearnia/contracts';
import { expect, it } from 'vitest';
import { resolveBoardFrameRetirement } from './board-frame-retirement.js';
import type { BoardFrameRetirementState } from './board-frame-retirement.js';

const uuid = (end: number) => `10000000-0000-4000-8000-00000000000${end}`;
const allocation = {
  context: {
    sessionId: '1'.repeat(24),
    epoch: uuid(1),
    boardId: uuid(2),
    contextVersion: 3,
    scope: { type: 'GROUP', mode: 'DISCUSSION', groupId: uuid(3) },
    source: {
      sourceId: 'screen',
      scope: { type: 'MAIN' },
      sourceGeneration: 4,
      sourceRevision: 7,
    },
  },
  owner: {
    participantId: '2'.repeat(24),
    callGeneration: 3,
    audienceEpoch: 4,
    policyRevision: 5,
  },
  intentId: uuid(4),
  frameId: uuid(5),
} as const;
const ref = { fileId: '3'.repeat(24), referenceId: uuid(6) };
const release = { ...allocation, operationId: uuid(7), kind: 'RELEASE', artifact: ref } as const;
const unpublished = {
  ...release,
  kind: 'INVALIDATE',
  target: 'UNPUBLISHED_INTENT',
  reason: 'SOURCE_CHANGED',
} satisfies BoardFrameCommand;
const cold = {
  ...release,
  kind: 'INVALIDATE',
  target: 'PUBLISHED_FRAME',
  reason: 'RUNTIME_RESTART',
} satisfies BoardFrameCommand;
const bound = { ...allocation, phase: 'UNPUBLISHED', artifact: ref } as const;
const published = {
  ...allocation,
  phase: 'PUBLISHED',
  artifact: ref,
  contextEnded: false,
} as const;
const conflict = { action: 'REJECT', errorCode: 'CONFLICT' };

it('cancels a matching provisional intent and identifies only its exact temporary reference', () => {
  expect(resolveBoardFrameRetirement(unpublished, bound)).toEqual({
    action: 'CANCEL_INTENT',
    reference: ref,
  });
  const staged = { ...unpublished, artifact: null };
  expect(resolveBoardFrameRetirement(staged, { ...bound, artifact: null })).toEqual({
    action: 'CANCEL_INTENT',
    reference: null,
  });
  expect(resolveBoardFrameRetirement(staged, bound)).toEqual(conflict);
});

it('rejects delayed source or member invalidation after publication wins', () => {
  expect(resolveBoardFrameRetirement(unpublished, published)).toEqual(conflict);
  expect(resolveBoardFrameRetirement({ ...unpublished, reason: 'LEFT' }, published)).toEqual(
    conflict,
  );
  expect(resolveBoardFrameRetirement(release, bound)).toEqual(conflict);
});

it('requires proof that the context ended for a published cold invalidation', () => {
  expect(resolveBoardFrameRetirement(cold, published)).toEqual(conflict);
  expect(resolveBoardFrameRetirement(cold, { ...published, contextEnded: true })).toEqual({
    action: 'RELEASE_REFERENCE',
    reference: ref,
  });
  expect(resolveBoardFrameRetirement(release, published)).toEqual({
    action: 'RELEASE_REFERENCE',
    reference: ref,
  });
});

it('rejects a stale owner, context, or reference, even when the same bytes are shared', () => {
  const stale: BoardFrameRetirementState[] = [
    { ...published, owner: { ...allocation.owner, callGeneration: 4 } },
    { ...published, owner: { ...allocation.owner, audienceEpoch: 5 } },
    { ...published, context: { ...allocation.context, epoch: uuid(9) } },
    { ...published, context: { ...allocation.context, contextVersion: 4 } },
    {
      ...published,
      context: {
        ...allocation.context,
        source: { ...allocation.context.source, sourceRevision: 8 },
      },
    },
    { ...published, intentId: uuid(8) },
    { ...published, artifact: { ...ref, referenceId: uuid(9) } },
  ];
  for (const state of stale) expect(resolveBoardFrameRetirement(release, state)).toEqual(conflict);
});
