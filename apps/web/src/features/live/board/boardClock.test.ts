// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { MainBoardTransport } from './useMainBoard';
import type { MainBoardContext, SessionProjection } from '@colearnia/contracts';
import { MainBoardDrawingLayer } from './MainBoardDrawingLayer';
import { useMainBoard } from './useMainBoard';
import { boardTime } from './boardClock';

const renderers = vi.hoisted(() => [] as { project: ReturnType<typeof vi.fn> }[]);
vi.mock('./localBoard', () => ({
  attachLocalBoard: () => {
    const renderer = { project: vi.fn(), enable: vi.fn(), dispose: vi.fn() };
    renderers.push(renderer);
    return renderer;
  },
}));

it('keeps LIVE ink and bounded intent expiry reads for two clients ahead/behind server time and clock jumps', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
  });
  const base = Date.parse('2026-12-08T00:00:00Z');
  let offset = 2000;
  vi.spyOn(Date, 'now').mockImplementation(() => base + performance.now() + offset);
  const participantId = '1'.repeat(24);
  const scope = {
    type: 'GROUP' as const,
    mode: 'DISCUSSION' as const,
    groupId: crypto.randomUUID(),
  };
  const context: MainBoardContext = {
    sessionId: '2'.repeat(24),
    epoch: crypto.randomUUID(),
    scope,
    boardId: crypto.randomUUID(),
    contextVersion: 1,
    source: {
      scope: { type: 'MAIN' },
      sourceId: crypto.randomUUID(),
      sourceGeneration: 1,
      sourceRevision: 1,
    },
  };
  const projection: SessionProjection = {
    sessionId: context.sessionId,
    epoch: context.epoch,
    policyRevision: 1,
    phase: 'GUIDANCE',
    hostParticipantId: null,
    viewer: { participantId, role: 'MEMBER', callGeneration: 1, audienceEpoch: 1, scope },
    participants: [],
    groups: [],
    permissions: {
      publishMic: true,
      publishCamera: true,
      publishScreen: false,
      readBoard: true,
      drawBoard: true,
      freezeBoard: true,
    },
  };
  const stroke = {
    id: crypto.randomUUID(),
    authorId: participantId,
    color: '#ff4655',
    width: 0.008,
    points: [{ x: 0.2, y: 0.3 }],
    expiresAt: new Date(base + 1000).toISOString(),
  };
  const intent = {
    intentId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    context,
    owner: { participantId, callGeneration: 1, audienceEpoch: 1, policyRevision: 1 },
    state: 'RESERVED',
    createdAt: new Date(base).toISOString(),
    expiresAt: new Date(base + 1000).toISOString(),
  };
  const clients = [2000, -2000].map((skew) => {
    let reads = 0;
    let receive: ((packet: unknown) => void) | undefined;
    const transport: MainBoardTransport = {
      subscribeBoard(listener) {
        receive = listener;
        return () => {
          receive = undefined;
        };
      },
      async requestBoard(input) {
        offset = skew;
        reads++;
        // Deliberately return the same stale intent at its expiry read.
        return {
          requestId: input.requestId,
          data: {
            kind: 'SNAPSHOT',
            context,
            sequence: 0,
            version: 0,
            serverTime: new Date(base).toISOString(),
            strokes: [stroke],
            intent,
          },
        };
      },
    };
    return {
      transport,
      reads: () => reads,
      deliver: (board: unknown) =>
        receive?.({ callGeneration: 1, audienceEpoch: 1, policyRevision: 1, board }),
    };
  });
  const roots = clients.map(() => createRoot(document.createElement('div')));
  const ink = () => renderers.map((renderer) => renderer.project.mock.lastCall?.[0].length);
  try {
    for (const [index, client] of clients.entries()) {
      await act(async () =>
        roots[index]!.render(
          createElement(MainBoardDrawingLayer, {
            transport: client.transport,
            source: context.source,
            projection,
            canDraw: true,
            ready: true,
            rect: { x: 0, y: 0, width: 640, height: 360 },
          }),
        ),
      );
    }
    expect(ink()).toEqual([1, 1]);
    offset = 86_400_000;
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(ink()).toEqual([1, 1]);
    offset = -86_400_000;
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(ink()).toEqual([0, 0]);
    expect(clients.map((client) => client.reads())).toEqual([2, 2]);
    await act(async () => vi.advanceTimersByTimeAsync(1900));
    expect(clients.map((client) => client.reads())).toEqual([2, 2]);
    // A new COMMIT and INTENT delivery establish server-relative deadlines too.
    await act(async () => {
      for (const client of clients) {
        client.deliver({
          kind: 'COMMIT',
          context,
          sequence: 1,
          version: 1,
          serverTime: new Date(base + 3000).toISOString(),
          stroke: {
            ...stroke,
            id: crypto.randomUUID(),
            expiresAt: new Date(base + 4000).toISOString(),
          },
        });
        client.deliver({
          kind: 'INTENT',
          context,
          sequence: 2,
          version: 2,
          serverTime: new Date(base + 3000).toISOString(),
          intent: {
            ...intent,
            intentId: crypto.randomUUID(),
            expiresAt: new Date(base + 4000).toISOString(),
          },
        });
      }
    });
    expect(ink()).toEqual([1, 1]);
    await act(async () => vi.advanceTimersByTimeAsync(900));
    expect(ink()).toEqual([1, 1]);
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(ink()).toEqual([0, 0]);
    expect(clients.map((client) => client.reads())).toEqual([3, 3]);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(clients.map((client) => client.reads())).toEqual([3, 3]);
  } finally {
    for (const root of roots) await act(async () => root.unmount());
    renderers.length = 0;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('anchors a queued snapshot at ACK receipt and does not age a following packet by the request wait', async () => {
  await delayedSnapshots(false);
});

it('compares interleaved events and two delayed snapshot ACKs at the same receipt instant', async () => {
  await delayedSnapshots(true);
});

async function delayedSnapshots(interleave: boolean) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
  });
  const base = Date.parse('2026-12-08T00:00:00Z');
  const participantId = '1'.repeat(24);
  const scope = {
    type: 'GROUP' as const,
    mode: 'DISCUSSION' as const,
    groupId: crypto.randomUUID(),
  };
  const context: MainBoardContext = {
    sessionId: '2'.repeat(24),
    epoch: crypto.randomUUID(),
    scope,
    boardId: crypto.randomUUID(),
    contextVersion: 1,
    source: {
      scope: { type: 'MAIN' },
      sourceId: crypto.randomUUID(),
      sourceGeneration: 1,
      sourceRevision: 1,
    },
  };
  const projection: SessionProjection = {
    sessionId: context.sessionId,
    epoch: context.epoch,
    policyRevision: 1,
    phase: 'GUIDANCE',
    hostParticipantId: null,
    viewer: { participantId, role: 'MEMBER', callGeneration: 1, audienceEpoch: 1, scope },
    participants: [],
    groups: [],
    permissions: {
      publishMic: true,
      publishCamera: true,
      publishScreen: false,
      readBoard: true,
      drawBoard: true,
      freezeBoard: true,
    },
  };
  const iso = (ms: number) => new Date(base + ms).toISOString();
  const stroke = (expires: number) => ({
    id: crypto.randomUUID(),
    authorId: participantId,
    color: '#ff4655',
    width: 0.008,
    points: [{ x: 0.2, y: 0.3 }],
    expiresAt: iso(expires),
  });
  const intent = (expires: number) => ({
    intentId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    context,
    owner: { participantId, callGeneration: 1, audienceEpoch: 1, policyRevision: 1 },
    state: 'RESERVED' as const,
    createdAt: iso(expires - 1000),
    expiresAt: iso(expires),
  });
  let reads = 0;
  let sequence = 0;
  let strokes = interleave ? [] : [stroke(1500)];
  let reservation = interleave ? null : intent(1500);
  let release: ((stamp: number) => void) | undefined;
  let receive: ((packet: unknown) => void) | undefined;
  let view: ReturnType<typeof useMainBoard>['state'] = {};
  const transport: MainBoardTransport = {
    subscribeBoard(listener) {
      receive = listener;
      return () => {
        receive = undefined;
      };
    },
    async requestBoard(input) {
      reads++;
      const stamp =
        interleave && reads === 1
          ? 0
          : await new Promise<number>((resolve) => {
              release = resolve;
            });
      return {
        requestId: input.requestId,
        data: {
          kind: 'SNAPSHOT',
          context,
          sequence,
          version: sequence,
          serverTime: iso(stamp),
          strokes,
          intent: reservation,
        },
      };
    },
  };
  function View() {
    const { state } = useMainBoard(transport, context.source, projection, true);
    view = state;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  const advance = async (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  const deliver = async (stamp: number, expires: number) =>
    act(async () => {
      strokes = [stroke(expires)];
      reservation = intent(expires);
      for (const event of [
        { kind: 'COMMIT', stroke: strokes[0] },
        { kind: 'INTENT', intent: reservation },
      ])
        receive?.({
          callGeneration: 1,
          audienceEpoch: 1,
          policyRevision: 1,
          board: {
            ...event,
            context,
            sequence: ++sequence,
            version: sequence,
            serverTime: iso(stamp),
          },
        });
    });
  const estimated = () => boardTime(view.clock!) - base;
  const ink = () =>
    view.snapshot!.strokes.filter((value) => Date.parse(value.expiresAt!) > boardTime(view.clock!))
      .length;
  try {
    await act(async () => root.render(createElement(View)));
    if (!interleave) {
      // Request at 0, queued until server stamp 500, ACK received at 1200.
      await advance(1200);
      await act(async () => release?.(500));
      expect(estimated()).toBe(500);
      expect(ink()).toBe(1);
      expect(reads).toBe(1);
      await advance(100);
      await deliver(1300, 2300);
      expect(estimated()).toBe(1300);
      await advance(900);
      expect(ink()).toBe(1);
      expect(reads).toBe(1);
      await advance(100);
      expect(ink()).toBe(0);
      await advance(51);
      expect(reads).toBe(2);
    } else {
      // Each periodic read waits 2s; a newer event arrives while it is pending.
      for (const start of [15000, 30000]) {
        await advance(start - performance.now());
        expect(reads).toBe(start === 15000 ? 2 : 4);
        await advance(500);
        await deliver(start + 500, start + 5000);
        await advance(1500);
        await act(async () => release?.(start + 1000));
        expect(estimated()).toBe(start + 2000);
        expect(ink()).toBe(1);
        const before = reads;
        await advance(2900);
        expect(ink()).toBe(1);
        expect(reads).toBe(before);
        await advance(151);
        expect(ink()).toBe(0);
        expect(reads).toBe(before + 1);
        // Complete the expiry read without the old intent before the next round.
        reservation = null;
        strokes = [];
        await act(async () => release?.(performance.now()));
      }
    }
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}
