// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { MainBoardTransport } from './useMainBoard';
import type { MainBoardContext, SessionProjection } from '@colearnia/contracts';
import { MainBoardDrawingLayer } from './MainBoardDrawingLayer';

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
