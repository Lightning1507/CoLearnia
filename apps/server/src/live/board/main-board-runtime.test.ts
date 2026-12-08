import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { LiveContext } from '@colearnia/contracts';
import {
  mainBoardAckSchema,
  mainBoardCommandSchema,
  mainBoardEventSchema,
  mainBoardLimits,
} from '@colearnia/contracts';
import type {
  MainBoardAck,
  MainBoardCommand,
  MainBoardContext,
  MainBoardSource,
} from '@colearnia/contracts';
import { createMainBoardRuntime } from './main-board-runtime.js';

const host: LiveContext = {
  auth: {
    userId: '1'.repeat(24),
    authSessionId: '2'.repeat(24),
    expiresAt: '2099-01-01T00:00:00Z',
  },
  access: {
    workspaceId: '3'.repeat(24),
    channelId: '4'.repeat(24),
    channelType: 'LIVE',
    membershipId: '5'.repeat(24),
    membershipIncarnation: 1,
    membershipRevision: 0,
    channelRevision: 0,
    canReadContent: true,
    canManageChannel: false,
  },
  sessionId: '6'.repeat(24),
  participantId: '7'.repeat(24),
  epoch: randomUUID(),
  callGeneration: 1,
  role: 'HOST',
  host: { participantId: '7'.repeat(24), userId: '1'.repeat(24) },
  scope: { type: 'MAIN' },
  audienceEpoch: 0,
  policyRevision: 0,
};
const source: MainBoardSource = {
  sourceId: randomUUID(),
  sourceGeneration: 1,
  sourceRevision: 1,
  scope: { type: 'MAIN' },
};
const style = { color: '#ff4655', width: 0.008, points: [{ x: 0.1, y: 0.2 }] };
const commandContext = (actor: LiveContext) => ({
  requestId: randomUUID(),
  sessionId: actor.sessionId,
  epoch: actor.epoch,
  callGeneration: actor.callGeneration,
  audienceEpoch: actor.audienceEpoch,
  expectedPolicyRevision: actor.policyRevision,
});
const commit = (actor: LiveContext, board: MainBoardContext, baseVersion = 0) =>
  ({
    ...commandContext(actor),
    kind: 'COMMIT',
    payload: { board, baseVersion, stroke: style },
  }) satisfies MainBoardCommand;

function data(ack: MainBoardAck) {
  expect(mainBoardAckSchema.safeParse(ack).success).toBe(true);
  if ('error' in ack) throw new Error(ack.error.code);
  return ack.data;
}
function fixture() {
  let now = 0;
  const board = createMainBoardRuntime({ enabled: true, now: () => now });
  const execute = (
    input: MainBoardCommand,
    context = host,
    screen: MainBoardSource | undefined = source,
  ) => board.execute(input, { context, phase: 'GUIDANCE', source: screen });
  const snapshot = (actor = host, screen = source) => {
    const result = data(
      execute(
        {
          ...commandContext(actor),
          kind: 'SNAPSHOT',
          payload: { source: screen },
        },
        actor,
        screen,
      ).ack,
    );
    if (result.kind !== 'SNAPSHOT') throw new Error('Snapshot required');
    return result;
  };
  return {
    board,
    execute,
    snapshot,
    tick: () => {
      now += mainBoardLimits.previewIntervalMs;
    },
  };
}

describe('MAIN board runtime', () => {
  it('assigns the server actor and sequence, deduplicates a lost ACK and snapshots committed state', () => {
    const { snapshot, execute } = fixture();
    const input = commit(host, snapshot().context);
    const first = execute(input);
    expect(mainBoardEventSchema.parse(first.event)).toMatchObject({
      kind: 'COMMIT',
      sequence: 1,
      version: 1,
      stroke: { authorId: host.participantId, points: style.points },
    });
    expect(data(first.ack)).toMatchObject({ sequence: 1, duplicate: false });
    const retry = execute(input);
    expect(retry.event).toBeUndefined();
    expect(data(retry.ack)).toMatchObject({ sequence: 1, duplicate: true });
    expect(snapshot()).toMatchObject({ sequence: 1, strokes: [expect.anything()] });
    expect(
      execute({ ...input, payload: { ...input.payload, stroke: { ...style, width: 0.01 } } }).ack,
    ).toMatchObject({ error: { code: 'CONFLICT' } });
  });

  it('denies members, host in help, and commands carried across an audience change', () => {
    const { snapshot, execute } = fixture();
    const context = snapshot().context;
    const member: LiveContext = { ...host, role: 'MEMBER', participantId: '8'.repeat(24) };
    const helper: LiveContext = {
      ...host,
      scope: {
        type: 'GROUP',
        mode: 'ACTIVITY',
        groupId: randomUUID(),
        roundId: randomUUID(),
        deadline: '2099-01-01T00:00:00Z',
      },
    };
    expect(execute(commit(member, context), member).ack).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(execute(commit(helper, context), helper).ack).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
    expect(
      execute(
        {
          ...commandContext(helper),
          kind: 'SNAPSHOT',
          payload: { source },
        },
        helper,
      ).ack,
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(execute(commit(host, context), { ...host, audienceEpoch: 2 }).ack).toMatchObject({
      error: { code: 'CONFLICT' },
    });
    expect(execute(commit(host, context), { ...host, callGeneration: 2 }).ack).toMatchObject({
      error: { code: 'CONFLICT' },
    });
  });

  it('rechecks clear after host transfer and only undoes the current host’s own stroke', () => {
    const { snapshot, execute } = fixture();
    const context = snapshot().context;
    execute(commit(host, context));
    const pendingClear = {
      ...commandContext(host),
      kind: 'CLEAR',
      payload: { board: context, baseVersion: 1 },
    } satisfies MainBoardCommand;
    const newHost: LiveContext = {
      ...host,
      participantId: '8'.repeat(24),
      policyRevision: 1,
      host: { participantId: '8'.repeat(24), userId: '9'.repeat(24) },
    };
    const previousHost: LiveContext = {
      ...host,
      role: 'MEMBER',
      host: newHost.host,
      policyRevision: 1,
    };
    expect(execute(pendingClear, previousHost).ack).toMatchObject({ error: { code: 'CONFLICT' } });
    const undo = (baseVersion: number) =>
      execute(
        {
          ...commandContext(newHost),
          kind: 'UNDO',
          payload: { board: context, baseVersion },
        },
        newHost,
      );
    expect(undo(1).ack).toMatchObject({ error: { code: 'CONFLICT' } });
    const second = execute(commit(newHost, context, 1), newHost).event;
    if (second?.kind !== 'COMMIT') throw new Error('Commit required');
    expect(undo(2).event).toMatchObject({ kind: 'UNDO', strokeId: second.stroke.id, sequence: 3 });
    expect(snapshot(newHost).strokes.map(({ authorId }) => authorId)).toEqual([host.participantId]);
    expect(
      execute(
        {
          ...commandContext(newHost),
          kind: 'CLEAR',
          payload: { board: context, baseVersion: 3 },
        },
        newHost,
      ).event,
    ).toMatchObject({ kind: 'CLEAR', sequence: 4 });
    expect(snapshot(newHost).strokes).toEqual([]);
  });

  it('retains shared strokes on participant cleanup and fences old source/end callbacks', () => {
    const { board, snapshot, execute } = fixture();
    const context = snapshot().context;
    execute(commit(host, context));
    const identity = {
      sessionId: host.sessionId,
      epoch: host.epoch,
      operationId: randomUUID(),
      transitionToken: randomUUID(),
    };
    expect(
      board.revoke({
        ...identity,
        reason: 'HOST_CHANGED',
        callGeneration: host.callGeneration,
        target: { type: 'HOST_ROLE', participantId: host.participantId, policyRevision: 0 },
      }).outcome,
    ).toEqual({ permissionRevoked: true, pendingInvalidated: true, cleanupPending: false });
    expect(snapshot().strokes).toHaveLength(1);
    const next = { ...source, sourceRevision: 2 };
    const newBoard = snapshot(host, next).context;
    expect(newBoard.boardId).not.toBe(context.boardId);
    expect(execute(commit(host, context), host, next).ack).toMatchObject({
      error: { code: 'SOURCE_CHANGED' },
    });
    board.endSource(host.sessionId, host.epoch, source);
    expect(snapshot(host, next).context).toEqual(newBoard);
    board.endSource(host.sessionId, host.epoch, next);
    expect(snapshot(host, next).context.boardId).not.toBe(newBoard.boardId);
    const current = snapshot(host, next).context;
    board.revoke({
      ...identity,
      reason: 'SESSION_ENDED',
      target: { type: 'SCOPE', scope: { type: 'MAIN' } },
    });
    expect(snapshot(host, next).context.boardId).not.toBe(current.boardId);
  });

  it('bounds preview rate and payload without changing the authoritative sequence', () => {
    const { snapshot, execute, tick } = fixture();
    const context = snapshot().context;
    const preview = {
      ...commandContext(host),
      kind: 'PREVIEW',
      payload: { board: context, ...style },
    } satisfies MainBoardCommand;
    expect(execute(preview).preview?.points).toEqual(style.points);
    expect(execute(preview).ack).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    tick();
    expect(execute(preview).preview).toBeDefined();
    expect(snapshot()).toMatchObject({ sequence: 0, strokes: [] });
    expect(
      mainBoardCommandSchema.safeParse({
        ...preview,
        payload: {
          ...preview.payload,
          points: Array(mainBoardLimits.previewPoints + 1).fill(style.points[0]),
        },
      }).success,
    ).toBe(false);
    const input = commit(host, context);
    expect(
      mainBoardCommandSchema.safeParse({
        ...input,
        payload: { ...input.payload, stroke: { ...style, authorId: host.participantId } },
      }).success,
    ).toBe(false);
  });

  it('fences retries after receipt eviction and drops board state immediately on disable', () => {
    const { board, snapshot, execute } = fixture();
    const context = snapshot().context;
    const first = commit(host, context);
    execute(first);
    for (let index = 1; index <= mainBoardLimits.receipts; index++) {
      const result = execute({
        ...commandContext(host),
        kind: 'CLEAR',
        payload: { board: context, baseVersion: index },
      });
      expect(result.event).toBeDefined();
    }
    expect(execute(first).ack).toMatchObject({ error: { code: 'CONFLICT' } });
    board.setEnabled(false);
    expect(execute(first).ack).toMatchObject({ error: { code: 'DEPENDENCY_UNAVAILABLE' } });
    board.setEnabled(true);
    expect(snapshot()).toMatchObject({ sequence: 0, strokes: [] });
    expect(snapshot().context.boardId).not.toBe(context.boardId);
  });
});
