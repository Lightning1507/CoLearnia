import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  boardIntentAckSchema,
  mainBoardAckSchema,
  mainBoardCommandSchema,
  mainBoardEventSchema,
} from '@colearnia/contracts';
import type {
  LiveContext,
  MainBoardCommand,
  MainBoardContext,
  MainBoardSource,
  BoardIntentCommand,
  SessionCleanupRequest,
} from '@colearnia/contracts';
import { createMainBoardRuntime } from './main-board-runtime.js';

const groupA = randomUUID();
const groupB = randomUUID();
const actor: LiveContext = {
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
  role: 'MEMBER',
  host: null,
  audienceEpoch: 1,
  policyRevision: 4,
  scope: { type: 'GROUP', groupId: groupA, mode: 'DISCUSSION' },
};
const other = {
  ...actor,
  participantId: '8'.repeat(24),
  auth: { ...actor.auth, userId: '9'.repeat(24) },
};
const source: MainBoardSource = {
  scope: { type: 'MAIN' },
  sourceId: randomUUID(),
  sourceGeneration: 1,
  sourceRevision: 1,
};
const brush = { color: '#ff4655', width: 0.008, points: [{ x: 0.1, y: 0.2 }] };
function stamp(context = actor) {
  return {
    requestId: randomUUID(),
    sessionId: context.sessionId,
    epoch: context.epoch,
    callGeneration: context.callGeneration,
    audienceEpoch: context.audienceEpoch,
    expectedPolicyRevision: context.policyRevision,
  };
}
function fixture() {
  let time = Date.parse('2026-12-07T10:00:00Z');
  const runtime = createMainBoardRuntime({
    enabled: true,
    intentConfig: { ttlMs: 5000 },
    groupConfig: { liveStrokeTtlMs: 2000 },
    wallClock: () => time,
  });
  const resolved = (context = actor, screen: MainBoardSource | undefined = source) => ({
    context,
    phase:
      context.scope.type === 'GROUP' && context.scope.mode === 'ACTIVITY'
        ? ('ACTIVITY' as const)
        : ('GUIDANCE' as const),
    source: screen,
    sourceOwnerId: actor.participantId,
  });
  const snapshot = (context = actor, screen = source) => {
    const { ack } = runtime.execute(
      { ...stamp(context), kind: 'SNAPSHOT', payload: { source: screen, scope: context.scope } },
      resolved(context, screen),
    );
    expect(mainBoardAckSchema.safeParse(ack).success).toBe(true);
    if ('error' in ack || ack.data.kind !== 'SNAPSHOT') throw new Error(JSON.stringify(ack));
    return ack.data;
  };
  const begin = (
    board: MainBoardContext,
    context = actor,
    baseVersion = 0,
  ): Extract<BoardIntentCommand, { kind: 'BEGIN' }> => {
    if (board.scope.type !== 'GROUP') throw new Error('Group expected');
    return {
      ...stamp(context),
      kind: 'BEGIN',
      payload: { board: { ...board, scope: board.scope }, baseVersion },
    };
  };
  return {
    runtime,
    resolved,
    snapshot,
    begin,
    advance: (ms: number) => {
      time += ms;
      runtime.sweep();
    },
  };
}
it('validates chat capture context against current source, scope, frame and kill switch', () => {
  const f = fixture();
  const snapshot = f.snapshot();
  const capture = { board: snapshot.context, frameId: null };
  expect(() => f.runtime.validateCapture(capture, f.resolved())).not.toThrow();
  expect(() =>
    f.runtime.validateCapture(capture, f.resolved(actor, { ...source, sourceRevision: 2 })),
  ).toThrow('SOURCE_CHANGED');
  expect(() =>
    f.runtime.validateCapture(
      capture,
      f.resolved({ ...actor, scope: { type: 'GROUP', groupId: groupB, mode: 'DISCUSSION' } }),
    ),
  ).toThrow('FORBIDDEN');
  expect(() =>
    f.runtime.validateCapture({ ...capture, frameId: randomUUID() }, f.resolved()),
  ).toThrow('CONFLICT');
  expect(() =>
    f.runtime.validateCapture(
      { ...capture, board: { ...capture.board, epoch: randomUUID() } },
      f.resolved(),
    ),
  ).toThrow('CONFLICT');
  f.runtime.setEnabled(false);
  expect(() => f.runtime.validateCapture(capture, f.resolved())).toThrow('DEPENDENCY_UNAVAILABLE');
});

function cleanup(context = actor): SessionCleanupRequest {
  return {
    sessionId: context.sessionId,
    epoch: context.epoch,
    operationId: randomUUID(),
    transitionToken: randomUUID(),
    callGeneration: context.callGeneration,
    reason: 'SCOPE_CHANGED',
    target: {
      type: 'PARTICIPANT_SCOPE',
      participantId: context.participantId,
      scope: context.scope,
      audienceEpoch: context.audienceEpoch,
    },
  };
}
function reserved(
  ack: ReturnType<ReturnType<typeof createMainBoardRuntime>['executeIntent']>['ack'],
) {
  expect(boardIntentAckSchema.safeParse(ack).success).toBe(true);
  if ('error' in ack || ack.data.kind !== 'BEGIN') throw new Error(JSON.stringify(ack));
  return ack.data.intent;
}

describe.each(['DISCUSSION', 'ACTIVITY'] as const)('%s published frame lifecycle', (mode) => {
  const actor: LiveContext = {
    ...other,
    participantId: '7'.repeat(24),
    scope:
      mode === 'DISCUSSION'
        ? { type: 'GROUP', groupId: groupA, mode }
        : {
            type: 'GROUP',
            groupId: groupA,
            mode,
            roundId: randomUUID(),
            deadline: '2026-12-07T10:01:00Z',
          },
  };
  const source: MainBoardSource = {
    sourceId: randomUUID(),
    sourceGeneration: 1,
    sourceRevision: 1,
    scope: mode === 'DISCUSSION' ? { type: 'MAIN' } : { type: 'GROUP', groupId: groupA },
  };
  const otherMember = { ...actor, participantId: other.participantId };
  function frozen() {
    const f = fixture();
    const snapshot = f.snapshot(actor, source);
    const intent = reserved(
      f.runtime.executeIntent(f.begin(snapshot.context, actor), f.resolved(actor, source)).ack,
    );
    const frame = {
      fileId: 'a'.repeat(24),
      frameId: randomUUID(),
      intentId: intent.intentId,
      ownerParticipantId: actor.participantId,
      width: 1280,
      height: 720,
      mimeType: 'image/png' as const,
    };
    const request = {
      ...stamp(actor),
      socketId: 'actor',
      payload: { board: intent.context },
      fileId: frame.fileId,
      intentId: intent.intentId,
      baseVersion: 1,
    };
    return {
      ...f,
      intent,
      frame,
      request,
      snapshot: (context = actor, screen = source) => f.snapshot(context, screen),
      resolved: (context = actor, screen: MainBoardSource | undefined = source) =>
        f.resolved(context, screen),
    };
  }
  it('rejects a source race and revoked owner between begin and publication', () => {
    const f = frozen();
    expect(() =>
      f.runtime.publishFrame(
        f.request,
        f.resolved(actor, { ...source, sourceRevision: 2 }),
        f.frame,
      ),
    ).toThrow('SOURCE_CHANGED');
    f.runtime.revoke(cleanup(actor));
    expect(() => f.runtime.publishFrame(f.request, f.resolved(), f.frame)).toThrow('CONFLICT');
    expect(f.snapshot().frame).toBeNull();
  });
  it.runIf(mode === 'ACTIVITY')(
    'rechecks the deadline at publication, reads and resume, even before cleanup',
    () => {
      const pending = frozen();
      pending.advance(60_000);
      expect(() =>
        pending.runtime.publishFrame(pending.request, pending.resolved(), pending.frame),
      ).toThrow('CONFLICT');
      const published = frozen();
      published.runtime.publishFrame(published.request, published.resolved(), published.frame);
      published.advance(60_000);
      expect(() =>
        published.runtime.validateFrame(published.request, published.resolved()),
      ).toThrow('CONFLICT');
      expect(() =>
        published.runtime.resumeFrame(
          {
            ...published.request,
            frameId: published.frame.frameId,
            baseVersion: 2,
          },
          published.resolved(),
        ),
      ).toThrow('CONFLICT');
    },
  );
  it.runIf(mode === 'ACTIVITY')(
    'denies a different group and non-active phases on the frame boundary',
    () => {
      const f = frozen();
      expect(() =>
        f.runtime.validateFrame(
          f.request,
          f.resolved({
            ...actor,
            scope: {
              ...actor.scope,
              type: 'GROUP',
              groupId: groupB,
              mode: 'ACTIVITY',
              roundId: randomUUID(),
              deadline: '2026-12-07T10:01:00Z',
            },
          }),
        ),
      ).toThrow('CONFLICT');
      for (const phase of ['GUIDANCE', 'ACTIVITY_STARTING', 'ACTIVITY_ENDING'] as const)
        expect(() =>
          f.runtime.publishFrame(f.request, { ...f.resolved(), phase }, f.frame),
        ).toThrow('CONFLICT');
    },
  );
  it('keeps published frame/strokes through source changes and one member leaving', () => {
    const f = frozen();
    const first = f.runtime.publishFrame(f.request, f.resolved(), f.frame);
    expect(f.runtime.publishFrame(f.request, f.resolved(), f.frame)).toEqual(first);
    const snapshot = f.snapshot();
    const ink = f.runtime.execute(
      {
        ...stamp(otherMember),
        kind: 'COMMIT',
        payload: {
          board: snapshot.context,
          baseVersion: snapshot.version,
          stroke: brush,
        },
      },
      f.resolved(otherMember),
    );
    expect(ink.event).toMatchObject({
      stroke: { frameId: f.frame.frameId, authorId: other.participantId },
    });
    if (ink.event?.kind !== 'COMMIT') throw new Error('Stroke required');
    expect(ink.event.stroke.expiresAt).toBeUndefined();
    f.runtime.endSource(actor.sessionId, actor.epoch, source);
    f.runtime.sourceChanged(actor.sessionId, actor.epoch, { ...source, sourceRevision: 2 });
    f.runtime.revoke(cleanup(actor));
    f.advance(3000);
    const retained = f.snapshot(otherMember);
    expect(retained.frame).toEqual(f.frame);
    expect(retained.strokes).toHaveLength(1);
    const noSource = { ...f.resolved(otherMember), source: undefined };
    const resume = {
      ...stamp(otherMember),
      socketId: 'other',
      payload: { board: f.intent.context },
      frameId: f.frame.frameId,
      baseVersion: retained.version,
    };
    expect(f.runtime.resumeFrame(resume, noSource).event).toMatchObject({
      kind: 'FRAME',
      frame: null,
    });
    expect(() => f.runtime.publishFrame(f.request, f.resolved(), f.frame)).toThrow('CONFLICT');
  });
  it('uses the frame owner for clear and preserves actor-only undo while frozen', () => {
    const f = frozen();
    f.runtime.publishFrame(f.request, f.resolved(), f.frame);
    expect(
      f.runtime.execute(
        {
          ...stamp(otherMember),
          kind: 'CLEAR',
          payload: {
            board: f.intent.context,
            baseVersion: 2,
          },
        },
        { ...f.resolved(otherMember), sourceOwnerId: other.participantId },
      ).ack,
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(
      f.runtime.execute(
        {
          ...stamp(actor),
          kind: 'COMMIT',
          payload: {
            board: f.intent.context,
            baseVersion: 2,
            stroke: brush,
          },
        },
        f.resolved(),
      ).event,
    ).toBeDefined();
    expect(
      f.runtime.execute(
        {
          ...stamp(otherMember),
          kind: 'UNDO',
          payload: {
            board: f.intent.context,
            baseVersion: 3,
          },
        },
        f.resolved(otherMember),
      ).ack,
    ).toMatchObject({ error: { code: 'CONFLICT' } });
  });
  it('fences ink while a durable resume outcome is being reconciled', () => {
    const f = frozen();
    f.runtime.publishFrame(f.request, f.resolved(), f.frame);
    const resume = {
      ...stamp(actor),
      socketId: 'actor',
      payload: { board: f.intent.context },
      frameId: f.frame.frameId,
      baseVersion: 2,
    };
    f.runtime.beginFrameResume(resume, f.resolved());
    expect(
      f.runtime.execute(
        {
          ...stamp(actor),
          kind: 'COMMIT',
          payload: {
            board: f.intent.context,
            baseVersion: 2,
            stroke: brush,
          },
        },
        f.resolved(),
      ).ack,
    ).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(f.runtime.resumeFrame(resume, f.resolved()).event).toMatchObject({
      frame: null,
      version: 3,
    });
  });
});

describe('group boards: shared runtime and scope isolation', () => {
  it('stamps TTL snapshots and deliveries with server time and rejects TTL packets without it', () => {
    const f = fixture();
    const first = f.snapshot();
    const committed = f.runtime.execute(
      {
        ...stamp(),
        kind: 'COMMIT',
        payload: { board: first.context, baseVersion: 0, stroke: brush },
      },
      f.resolved(),
    );
    expect(committed.event).toMatchObject({ serverTime: first.serverTime });
    if (committed.event?.kind !== 'COMMIT') throw new Error('Commit expected');
    expect(
      Date.parse(committed.event.stroke.expiresAt!) - Date.parse(committed.event.serverTime!),
    ).toBe(2000);
    expect(
      mainBoardEventSchema.safeParse({ ...committed.event, serverTime: undefined }).success,
    ).toBe(false);
    f.advance(500);
    const current = f.snapshot();
    expect(Date.parse(current.serverTime!) - Date.parse(first.serverTime!)).toBe(500);
    expect(
      mainBoardAckSchema.safeParse({
        requestId: randomUUID(),
        data: { ...current, serverTime: undefined },
      }).success,
    ).toBe(false);
    const reserved = f.runtime.executeIntent(f.begin(first.context, actor, 1), f.resolved());
    expect(reserved.event).toMatchObject({ kind: 'INTENT', serverTime: current.serverTime });
    expect(mainBoardEventSchema.safeParse(reserved.event).success).toBe(true);
    expect(
      mainBoardEventSchema.safeParse({ ...reserved.event, serverTime: undefined }).success,
    ).toBe(false);
  });
  it('shares a DISCUSSION board between current members, isolates MAIN and other groups, deduplicates ACK loss', () => {
    const f = fixture();
    const board = f.snapshot().context;
    expect(f.snapshot(other).context).toEqual(board);
    const command: MainBoardCommand = {
      ...stamp(),
      kind: 'COMMIT',
      payload: { board, baseVersion: 0, stroke: brush },
    };
    const first = f.runtime.execute(command, f.resolved());
    expect(first.event).toMatchObject({
      kind: 'COMMIT',
      sequence: 1,
      stroke: { authorId: actor.participantId },
    });
    expect(f.runtime.execute(command, f.resolved()).ack).toMatchObject({
      data: { duplicate: true, sequence: 1 },
    });
    expect(f.snapshot(other).strokes).toHaveLength(1);
    const b = {
      ...other,
      scope: { type: 'GROUP' as const, groupId: groupB, mode: 'DISCUSSION' as const },
    };
    expect(f.snapshot(b).strokes).toEqual([]);
    expect(f.snapshot({ ...other, scope: { type: 'MAIN' } }).strokes).toEqual([]);
    expect(f.runtime.execute(command, f.resolved(b)).ack).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
  });
  it('undoes only the current author and checks clear ownership independently of draw', () => {
    const f = fixture();
    const board = f.snapshot().context;
    f.runtime.execute(
      { ...stamp(), kind: 'COMMIT', payload: { board, baseVersion: 0, stroke: brush } },
      f.resolved(),
    );
    expect(
      f.runtime.execute(
        { ...stamp(other), kind: 'UNDO', payload: { board, baseVersion: 1 } },
        f.resolved(other),
      ).ack,
    ).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(
      f.runtime.execute(
        { ...stamp(other), kind: 'CLEAR', payload: { board, baseVersion: 1 } },
        f.resolved(other),
      ).ack,
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(
      f.runtime.execute(
        { ...stamp(), kind: 'CLEAR', payload: { board, baseVersion: 1 } },
        f.resolved(),
      ).ack,
    ).toMatchObject({ data: { kind: 'MUTATION', sequence: 2 } });
    expect(
      mainBoardCommandSchema.safeParse({
        ...stamp(other),
        kind: 'UNDO',
        payload: { board, baseVersion: 2, strokeId: randomUUID() },
      }).success,
    ).toBe(false);
  });
  it('never accepts ACTIVITY fallback to MAIN or a source of another group', () => {
    const f = fixture();
    const activity: LiveContext = {
      ...actor,
      scope: {
        type: 'GROUP',
        groupId: groupA,
        mode: 'ACTIVITY',
        roundId: randomUUID(),
        deadline: '2026-12-07T11:00:00Z',
      },
    };
    const input: MainBoardCommand = {
      ...stamp(activity),
      kind: 'SNAPSHOT',
      payload: { scope: activity.scope, source },
    };
    for (const screen of [
      undefined,
      source,
      { ...source, scope: { type: 'GROUP' as const, groupId: groupB } },
    ])
      expect(
        f.runtime.execute(input, { ...f.resolved(activity), source: screen }).ack,
      ).toMatchObject({ error: { code: 'SOURCE_CHANGED' } });
    const own = { ...source, scope: { type: 'GROUP' as const, groupId: groupA } };
    const ownContext = f.snapshot(activity, own).context;
    expect(ownContext).toMatchObject({
      scope: { mode: 'ACTIVITY' },
      source: { scope: own.scope },
    });
    reserved(f.runtime.executeIntent(f.begin(ownContext, activity), f.resolved(activity, own)).ack);
  });
  it('expires group LIVE strokes without applying their TTL to ordinary MAIN strokes', () => {
    const f = fixture();
    const board = f.snapshot().context;
    f.runtime.execute(
      { ...stamp(), kind: 'COMMIT', payload: { board, baseVersion: 0, stroke: brush } },
      f.resolved(),
    );
    const host: LiveContext = {
      ...actor,
      scope: { type: 'MAIN' },
      role: 'HOST',
      host: { participantId: actor.participantId, userId: actor.auth.userId },
    };
    const main = f.snapshot(host).context;
    f.runtime.execute(
      { ...stamp(host), kind: 'COMMIT', payload: { board: main, baseVersion: 0, stroke: brush } },
      f.resolved(host),
    );
    f.advance(2001);
    expect(f.snapshot().strokes).toEqual([]);
    expect(f.snapshot(host).strokes).toHaveLength(1);
  });
});

describe('freeze intent reservations', () => {
  it('has one atomic winner, no frame/FROZEN, independent groups and exact duplicate ACK', async () => {
    const f = fixture();
    const board = f.snapshot().context;
    const input = f.begin(board);
    const [a, b] = await Promise.all([
      Promise.resolve().then(() => f.runtime.executeIntent(input, f.resolved())),
      Promise.resolve().then(() =>
        f.runtime.executeIntent(f.begin(board, other), f.resolved(other)),
      ),
    ]);
    const intent = reserved(a.ack);
    expect(b.ack).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(intent).not.toHaveProperty('frameId');
    expect(intent.state).toBe('RESERVED');
    expect(f.runtime.executeIntent(input, f.resolved())).toEqual({ ack: a.ack });
    const bActor = {
      ...other,
      scope: { type: 'GROUP' as const, groupId: groupB, mode: 'DISCUSSION' as const },
    };
    reserved(
      f.runtime.executeIntent(f.begin(f.snapshot(bActor).context, bActor), f.resolved(bActor)).ack,
    );
    expect(f.snapshot().intent?.intentId).toBe(intent.intentId);
  });
  it('cancels idempotently without clearing strokes, denies another actor and preserves a newer reservation', () => {
    const f = fixture();
    const board = f.snapshot().context;
    const intent = reserved(f.runtime.executeIntent(f.begin(board), f.resolved()).ack);
    const cancel: BoardIntentCommand = {
      ...stamp(),
      kind: 'CANCEL',
      payload: { board: intent.context, intentId: intent.intentId },
    };
    expect(
      f.runtime.executeIntent({ ...cancel, ...stamp(other) }, f.resolved(other)).ack,
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    const first = f.runtime.executeIntent(cancel, f.resolved());
    expect(first.ack).toMatchObject({ data: { kind: 'CANCEL', state: 'CANCELLED' } });
    const next = reserved(
      f.runtime.executeIntent(f.begin(board, actor, f.snapshot().version), f.resolved()).ack,
    );
    expect(f.runtime.executeIntent(cancel, f.resolved())).toEqual({ ack: first.ack });
    expect(f.snapshot().intent?.intentId).toBe(next.intentId);
  });
  it('expires reservations, denies late resolver/cancel and allows a fresh begin', () => {
    const f = fixture();
    const board = f.snapshot().context;
    const intent = reserved(f.runtime.executeIntent(f.begin(board), f.resolved()).ack);
    f.advance(5001);
    const input = {
      auth: actor.auth,
      socketId: 'socket',
      context: intent.context,
      owner: intent.owner,
      intentId: intent.intentId,
    };
    expect(f.runtime.resolveIntent(input, actor, source)).toEqual({
      ok: false,
      errorCode: 'CONFLICT',
    });
    const next = reserved(
      f.runtime.executeIntent(f.begin(board, actor, f.snapshot().version), f.resolved()).ack,
    );
    expect(
      f.runtime.executeIntent(
        {
          ...stamp(),
          kind: 'CANCEL',
          payload: { board: intent.context, intentId: intent.intentId },
        },
        f.resolved(),
      ).ack,
    ).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(f.snapshot().intent?.intentId).toBe(next.intentId);
  });
  it.each(['callGeneration', 'audienceEpoch', 'expectedPolicyRevision'] as const)(
    'rejects stale %s',
    (field) => {
      const f = fixture();
      const command = f.begin(f.snapshot().context);
      expect(
        f.runtime.executeIntent({ ...command, [field]: command[field] + 1 }, f.resolved()).ack,
      ).toMatchObject({ error: { code: 'CONFLICT' } });
    },
  );
  it('rejects stale context/source, MAIN, forged ownership and resolver access from other actors', () => {
    const f = fixture();
    const command = f.begin(f.snapshot().context);
    expect(
      f.runtime.executeIntent(
        {
          ...command,
          payload: { ...command.payload, board: { ...command.payload.board, contextVersion: 999 } },
        },
        f.resolved(),
      ).ack,
    ).toMatchObject({ error: { code: 'SOURCE_CHANGED' } });
    const intent = reserved(f.runtime.executeIntent(command, f.resolved()).ack);
    expect(
      f.runtime.executeIntent(command, f.resolved({ ...actor, scope: { type: 'MAIN' } })).ack,
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    const input = {
      auth: actor.auth,
      socketId: 'socket',
      context: intent.context,
      owner: intent.owner,
      intentId: intent.intentId,
    };
    expect(f.runtime.resolveIntent(input, actor, source)).toMatchObject({ ok: true, intent });
    expect(f.runtime.resolveIntent(input, other, source)).toMatchObject({
      ok: false,
      errorCode: 'FORBIDDEN',
    });
    expect(f.runtime.resolveIntent(input, actor, { ...source, sourceRevision: 2 })).toMatchObject({
      ok: false,
    });
    expect(
      boardIntentAckSchema.safeParse({
        requestId: randomUUID(),
        data: { kind: 'BEGIN', intent: { ...intent, frameId: randomUUID() } },
      }).success,
    ).toBe(false);
  });
  it('invalidates actor intents on leave while preserving shared strokes and other groups', () => {
    const f = fixture();
    const board = f.snapshot().context;
    f.runtime.execute(
      { ...stamp(), kind: 'COMMIT', payload: { board, baseVersion: 0, stroke: brush } },
      f.resolved(),
    );
    const intent = reserved(f.runtime.executeIntent(f.begin(board, actor, 1), f.resolved()).ack);
    f.runtime.revoke(cleanup());
    expect(f.snapshot(other).intent).toBeNull();
    expect(f.snapshot(other).strokes).toHaveLength(1);
    expect(
      f.runtime.resolveIntent(
        {
          auth: actor.auth,
          socketId: 'socket',
          context: intent.context,
          owner: intent.owner,
          intentId: intent.intentId,
        },
        actor,
        source,
      ).ok,
    ).toBe(false);
    const b = {
      ...actor,
      scope: { type: 'GROUP' as const, groupId: groupB, mode: 'DISCUSSION' as const },
    };
    const bBoard = f.snapshot(b).context;
    f.runtime.revoke({
      ...cleanup(),
      reason: 'SCOPE_CLOSED',
      target: { type: 'SCOPE', scope: actor.scope },
    });
    expect(f.snapshot(b).context).toEqual(bBoard);
    expect(f.snapshot(other).context.boardId).not.toBe(board.boardId);
  });
  it('ignores stale cleanup generations and source callbacks, and disables without media side effects', () => {
    const f = fixture();
    const board = f.snapshot().context;
    const intent = reserved(f.runtime.executeIntent(f.begin(board), f.resolved()).ack);
    f.runtime.revoke({ ...cleanup(), callGeneration: 2 });
    expect(f.snapshot().intent?.intentId).toBe(intent.intentId);
    const replacement = { ...source, sourceRevision: 2 };
    const fresh = f.snapshot(actor, replacement).context;
    f.runtime.endSource(actor.sessionId, actor.epoch, source);
    expect(f.snapshot(actor, replacement).context).toEqual(fresh);
    f.runtime.setEnabled(false);
    expect(
      f.runtime.executeIntent(f.begin(fresh), f.resolved(actor, replacement)).ack,
    ).toMatchObject({ error: { code: 'DEPENDENCY_UNAVAILABLE' } });
    f.runtime.setEnabled(true);
    expect(f.snapshot(actor, replacement).intent).toBeNull();
  });
  it('does not enable group drawing or intents using guessed production TTLs', () => {
    const f = fixture();
    const board = f.snapshot().context;
    const runtime = createMainBoardRuntime({ enabled: true });
    expect(
      runtime.execute(
        { ...stamp(), kind: 'SNAPSHOT', payload: { scope: actor.scope, source } },
        f.resolved(),
      ).ack,
    ).toMatchObject({ error: { code: 'DEPENDENCY_UNAVAILABLE' } });
    expect(runtime.executeIntent(f.begin(board), f.resolved()).ack).toMatchObject({
      error: { code: 'DEPENDENCY_UNAVAILABLE' },
    });
  });
  it('revalidates current authority without stranding cancellation after an unrelated policy revision', () => {
    const f = fixture();
    const board = f.snapshot().context;
    const intent = reserved(f.runtime.executeIntent(f.begin(board), f.resolved()).ack);
    const current = { ...actor, policyRevision: actor.policyRevision + 1 };
    expect(
      f.runtime.resolveIntent(
        {
          auth: actor.auth,
          socketId: 'socket',
          context: intent.context,
          owner: intent.owner,
          intentId: intent.intentId,
        },
        current,
        source,
      ),
    ).toMatchObject({ ok: true });
    expect(
      f.runtime.executeIntent(
        {
          ...stamp(current),
          kind: 'CANCEL',
          payload: { board: intent.context, intentId: intent.intentId },
        },
        f.resolved(current),
      ).ack,
    ).toMatchObject({ data: { kind: 'CANCEL' } });
  });
  it('bounds contexts and releases their intent/receipt slots when the scope closes', () => {
    const f = fixture();
    const board = f.snapshot().context;
    reserved(f.runtime.executeIntent(f.begin(board), f.resolved()).ack);
    for (let i = 1; i < 16; i++) {
      const member = {
        ...actor,
        scope: { type: 'GROUP' as const, groupId: randomUUID(), mode: 'DISCUSSION' as const },
      };
      const context = f.snapshot(member).context;
      reserved(f.runtime.executeIntent(f.begin(context, member), f.resolved(member)).ack);
    }
    const excess = {
      ...actor,
      scope: { type: 'GROUP' as const, groupId: randomUUID(), mode: 'DISCUSSION' as const },
    };
    const command: MainBoardCommand = {
      ...stamp(excess),
      kind: 'SNAPSHOT',
      payload: { source, scope: excess.scope },
    };
    expect(f.runtime.execute(command, f.resolved(excess)).ack).toMatchObject({
      error: { code: 'SERVER_BUSY' },
    });
    f.runtime.revoke({
      ...cleanup(),
      reason: 'SCOPE_CLOSED',
      target: { type: 'SCOPE', scope: actor.scope },
    });
    const next = f.snapshot(excess).context;
    reserved(f.runtime.executeIntent(f.begin(next, excess), f.resolved(excess)).ack);
  });
});
