import { describe, expect, it } from 'vitest';
import {
  boardFrameAckSchema,
  boardFrameCommandSchema,
  boardFrameInvalidationSchema,
  boardPointSchema,
  matchesBoardFrameAck,
} from './board.js';
import type { BoardFrameCommand, BoardFramePort } from './board.js';

const uuid = (end: number) => `10000000-0000-4000-8000-00000000000${end}`;
const context = {
  sessionId: '1'.repeat(24),
  epoch: uuid(1),
  boardId: uuid(2),
  contextVersion: 3,
  scope: { type: 'GROUP', mode: 'DISCUSSION', groupId: uuid(4) },
  source: { sourceId: 'screen', sourceGeneration: 2, sourceRevision: 7, scope: { type: 'MAIN' } },
} as const;
const allocation = {
  context,
  owner: { participantId: '2'.repeat(24), callGeneration: 3, audienceEpoch: 4, policyRevision: 5 },
  intentId: uuid(5),
  frameId: uuid(6),
};
const artifact = { fileId: '3'.repeat(24), referenceId: uuid(7) };
const intent = {
  ...allocation,
  operationId: uuid(8),
  kind: 'INTENT',
  expiresAt: '2026-12-06T10:05:00.000Z',
} satisfies BoardFrameCommand;
const bind = {
  ...allocation,
  operationId: uuid(9),
  kind: 'BIND',
  artifact,
} satisfies BoardFrameCommand;
const release = {
  ...allocation,
  operationId: uuid(0),
  kind: 'RELEASE',
  artifact,
} satisfies BoardFrameCommand;
const invalidate = {
  ...release,
  kind: 'INVALIDATE',
  target: 'UNPUBLISHED_INTENT',
  reason: 'RUNTIME_RESTART',
} satisfies BoardFrameCommand;

describe('shared board frame port', () => {
  it('validates intent, bind, release, and cold records through a JSON round trip', async () => {
    const port = {
      async intent(command) {
        return { status: 'completed', command };
      },
      async bind(command) {
        return { status: 'completed', command };
      },
      async release(command) {
        return {
          status: 'completed',
          command,
          permissionRevoked: true,
          pendingInvalidated: true,
          cleanupPending: true,
        };
      },
      async invalidate(command) {
        return { status: 'pending', command };
      },
    } satisfies BoardFramePort;
    const cold = boardFrameInvalidationSchema.parse(JSON.parse(JSON.stringify(invalidate)));
    expect(cold).toEqual(invalidate);
    expect(boardFrameInvalidationSchema.parse({ ...cold, artifact: null }).intentId).toBe(
      intent.intentId,
    );
    for (const result of [
      await port.intent(intent),
      await port.bind(bind),
      await port.release(release),
      await port.invalidate(cold),
    ]) {
      expect(boardFrameCommandSchema.parse(result.command)).toEqual(result.command);
      expect(boardFrameAckSchema.parse(result)).toEqual(result);
    }
  });

  it('rejects MAIN intents, cross-group sources, missing owners and invalid stamps', () => {
    for (const bad of [
      { ...intent, context: { ...context, scope: { type: 'MAIN' } } },
      { ...intent, context: { ...context, scope: { ...context.scope, mode: 'ACTIVITY' } } },
      { ...intent, context: { ...context, source: { ...context.source, sourceGeneration: 0 } } },
      { ...intent, owner: undefined },
      { ...release, artifact: { ...artifact, referenceId: 'invalid' } },
      { ...intent, context: { ...context, source: { ...context.source, scope: context.scope } } },
    ])
      expect(boardFrameCommandSchema.safeParse(bad).success).toBe(false);
    const ownGroup = { type: 'GROUP', groupId: context.scope.groupId };
    expect(
      boardFrameCommandSchema.safeParse({
        ...intent,
        context: {
          ...context,
          scope: { ...context.scope, mode: 'ACTIVITY' },
          source: { ...context.source, scope: ownGroup },
        },
      }).success,
    ).toBe(true);
  });

  it('requires both revoke confirmations for completion and keeps byte cleanup independent', () => {
    const ack = {
      status: 'completed',
      command: invalidate,
      permissionRevoked: true,
      pendingInvalidated: true,
      cleanupPending: true,
    };
    expect(boardFrameAckSchema.safeParse(ack).success).toBe(true);
    expect(boardFrameAckSchema.safeParse({ ...ack, cleanupPending: false }).success).toBe(true);
    expect(boardFrameAckSchema.safeParse({ ...ack, permissionRevoked: false }).success).toBe(false);
    expect(boardFrameAckSchema.safeParse({ ...ack, pendingInvalidated: false }).success).toBe(
      false,
    );
    expect(
      boardFrameAckSchema.safeParse({ status: 'completed', command: invalidate }).success,
    ).toBe(false);
    expect(boardFrameAckSchema.safeParse({ ...ack, status: 'pending' }).success).toBe(false);
  });

  it.each(['SOURCE_CHANGED', 'SOURCE_ENDED'] as const)(
    'accepts %s for staging and provisional binds of an unpublished intent',
    (reason) => {
      for (const provisional of [null, artifact]) {
        const command = { ...invalidate, reason, artifact: provisional };
        const record = boardFrameInvalidationSchema.parse(JSON.parse(JSON.stringify(command)));
        expect(record).toEqual(command);
        const ack = boardFrameAckSchema.parse({ status: 'pending', command: record });
        expect(matchesBoardFrameAck(command, ack)).toBe(true);
      }
    },
  );

  it.each(['SOURCE_CHANGED', 'SOURCE_ENDED'] as const)(
    'rejects %s for a published frame in the command, cold record, and ACK',
    (reason) => {
      const command = { ...invalidate, target: 'PUBLISHED_FRAME', reason };
      expect(boardFrameCommandSchema.safeParse(command).success).toBe(false);
      expect(boardFrameInvalidationSchema.safeParse(command).success).toBe(false);
      expect(
        boardFrameAckSchema.safeParse({
          status: 'completed',
          command,
          permissionRevoked: true,
          pendingInvalidated: true,
          cleanupPending: false,
        }).success,
      ).toBe(false);
    },
  );

  it('allows scope teardown of a published frame only with its exact artifact', () => {
    const command = {
      ...invalidate,
      target: 'PUBLISHED_FRAME',
      reason: 'SCOPE_CLOSED',
    } satisfies BoardFrameCommand;
    expect(boardFrameCommandSchema.parse(command)).toEqual(command);
    expect(boardFrameInvalidationSchema.safeParse({ ...command, artifact: null }).success).toBe(
      false,
    );
    const ack = boardFrameAckSchema.parse({ status: 'pending', command });
    expect(matchesBoardFrameAck({ ...command, target: 'UNPUBLISHED_INTENT' }, ack)).toBe(false);
  });

  it('matches exact retries and discards ACKs for another owner, ref, operation or source lifetime', () => {
    const ack = boardFrameAckSchema.parse({
      status: 'completed',
      command: release,
      permissionRevoked: true,
      pendingInvalidated: true,
      cleanupPending: true,
    });
    const retry = boardFrameCommandSchema.parse(JSON.parse(JSON.stringify(release)));
    expect(matchesBoardFrameAck(retry, ack)).toBe(true);
    for (const changed of [
      { ...release, operationId: invalidate.intentId },
      { ...release, owner: { ...release.owner, callGeneration: 20 } },
      { ...release, artifact: { ...artifact, referenceId: uuid(2) } },
      { ...release, context: { ...context, contextVersion: 8 } },
      { ...release, context: { ...context, source: { ...context.source, sourceGeneration: 8 } } },
    ]) {
      expect(matchesBoardFrameAck(changed, ack)).toBe(false);
    }
  });

  it('accepts the normalized edges and rejects malformed points', () => {
    expect(boardPointSchema.parse({ x: 0, y: 1 })).toEqual({ x: 0, y: 1 });
    for (const x of [-0.0001, 1.001, Infinity, NaN, '0.5']) {
      expect(boardPointSchema.safeParse({ x, y: 0 }).success).toBe(false);
    }
  });
});
