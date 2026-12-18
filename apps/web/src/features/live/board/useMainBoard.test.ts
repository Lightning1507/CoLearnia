// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { MainBoardAck, MainBoardContext, SessionProjection } from '@colearnia/contracts';
import { useMainBoard } from './useMainBoard';
import type { MainBoardTransport } from './useMainBoard';

async function releaseDuringSnapshot({
  revision,
  snapshotVersion,
  replacesBoard,
  busyOnce = false,
}: {
  revision: number;
  snapshotVersion: number;
  replacesBoard: boolean;
  busyOnce?: boolean;
}) {
  const participantId = '1'.repeat(24);
  const context: MainBoardContext = {
    sessionId: '2'.repeat(24),
    epoch: crypto.randomUUID(),
    boardId: crypto.randomUUID(),
    contextVersion: 0,
    scope: { type: 'MAIN' },
    source: {
      scope: { type: 'MAIN' },
      sourceId: crypto.randomUUID(),
      sourceGeneration: 1,
      sourceRevision: 0,
    },
  };
  const projection: SessionProjection = {
    sessionId: context.sessionId,
    epoch: context.epoch,
    policyRevision: 5,
    phase: 'GUIDANCE',
    hostParticipantId: participantId,
    viewer: {
      participantId,
      role: 'HOST',
      callGeneration: 1,
      audienceEpoch: 0,
      scope: context.scope,
    },
    participants: [],
    groups: [],
    permissions: {
      publishMic: true,
      publishCamera: true,
      publishScreen: true,
      readBoard: true,
      drawBoard: true,
      freezeBoard: false,
    },
  };
  const snapshot = { kind: 'SNAPSHOT' as const, context, sequence: 0, version: 0, strokes: [] };
  const stroke = { color: '#ff4655', width: 0.008, points: [{ x: 0.2, y: 0.3 }] };
  let release: (() => void) | undefined;
  let releaseCurrent: (() => void) | undefined;
  let reading = false;
  let snapshots = 0;
  let serverVersion = 0;
  const request = vi.fn<MainBoardTransport['requestBoard']>(
    async (input): Promise<MainBoardAck> => {
      const { requestId } = input;
      if (reading) return { requestId, error: { code: 'SERVER_BUSY', message: 'Busy' } };
      if (input.kind === 'SNAPSHOT') {
        if (++snapshots === 2) {
          reading = true;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          reading = false;
          serverVersion = snapshotVersion;
          return {
            requestId,
            data: {
              ...snapshot,
              context: replacesBoard ? { ...context, boardId: crypto.randomUUID() } : context,
              sequence: serverVersion,
              version: serverVersion,
            },
          };
        }
        if (snapshots === 3 && busyOnce)
          return { requestId, error: { code: 'SERVER_BUSY', message: 'Busy' } };
        if (snapshots === (busyOnce ? 4 : 3) && revision === 6 && snapshotVersion === 1) {
          reading = true;
          await new Promise<void>((resolve) => {
            releaseCurrent = resolve;
          });
          reading = false;
        }
        return {
          requestId,
          data: {
            ...snapshot,
            context: replacesBoard ? { ...context, boardId: crypto.randomUUID() } : context,
            version: serverVersion,
            sequence: serverVersion,
          },
        };
      }
      if (input.kind !== 'COMMIT' || input.payload.baseVersion !== serverVersion)
        return { requestId, error: { code: 'CONFLICT', message: 'Stale board version' } };
      const version = ++serverVersion;
      return {
        requestId,
        data: {
          kind: 'MUTATION',
          duplicate: false,
          context,
          sequence: version,
          version,
          event: {
            kind: 'COMMIT',
            context,
            sequence: version,
            version,
            stroke: { ...stroke, id: crypto.randomUUID(), authorId: participantId },
          },
        },
      };
    },
  );
  const transport: MainBoardTransport = { requestBoard: request, subscribeBoard: () => () => {} };
  function Board(props: { policyRevision: number }) {
    const { state, actions } = useMainBoard(
      transport,
      context.source,
      { ...projection, policyRevision: props.policyRevision },
      true,
    );
    return createElement(
      'button',
      {
        onClick: () => actions.current?.commit(stroke),
        'data-pending-stroke': Boolean(state.pendingStroke),
      },
      String(state.snapshot?.sequence),
    );
  }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(Board, { policyRevision: 5 })));
    const button = container.querySelector('button')!;
    expect(button.textContent).toBe('0');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(reading).toBe(true);
    await act(async () => button.click());
    expect(button.dataset.pendingStroke).toBe('true');
    expect(request.mock.calls.map(([command]) => command.kind)).toEqual(['SNAPSHOT', 'SNAPSHOT']);
    if (revision !== projection.policyRevision) {
      await act(async () => root.render(createElement(Board, { policyRevision: revision })));
    }
    await act(async () => release?.());
    if (revision === 6 && snapshotVersion === 1) {
      expect(request.mock.calls.map(([command]) => command.kind)).toEqual([
        'SNAPSHOT',
        'SNAPSHOT',
        'SNAPSHOT',
      ]);
      expect(request.mock.lastCall?.[0].expectedPolicyRevision).toBe(6);
      if (busyOnce) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(999);
        });
        expect(request.mock.calls.every(([command]) => command.kind === 'SNAPSHOT')).toBe(true);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1);
        });
        expect(request.mock.calls.map(([command]) => command.kind)).toEqual([
          'SNAPSHOT',
          'SNAPSHOT',
          'SNAPSHOT',
          'SNAPSHOT',
        ]);
      }
      await act(async () => releaseCurrent?.());
    }
    if (replacesBoard) {
      expect(request.mock.calls.every(([command]) => command.kind === 'SNAPSHOT')).toBe(true);
      return;
    }
    expect(request.mock.calls.map(([command]) => command.kind)).toEqual([
      'SNAPSHOT',
      'SNAPSHOT',
      ...(revision !== projection.policyRevision ? ['SNAPSHOT'] : []),
      ...(busyOnce ? ['SNAPSHOT'] : []),
      'COMMIT',
    ]);
    expect(request.mock.lastCall?.[0]).toMatchObject({
      kind: 'COMMIT',
      expectedPolicyRevision: revision,
      payload: { board: context, baseVersion: snapshotVersion, stroke },
    });
    expect(button.textContent).toBe(String(snapshotVersion + 1));
    expect(button.dataset.pendingStroke).toBe('false');
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
}

it.each([
  {
    scenario: 'drops a replaced board after a busy snapshot retry',
    revision: 6,
    snapshotVersion: 1,
    replacesBoard: true,
    busyOnce: true,
  },
  {
    scenario: 'holds the stroke while replacement snapshot is busy once',
    revision: 6,
    snapshotVersion: 1,
    replacesBoard: false,
    busyOnce: true,
  },
  {
    scenario: 'recovers version and revision together',
    revision: 6,
    snapshotVersion: 1,
    replacesBoard: false,
  },
  {
    scenario: 'uses the latest policy revision',
    revision: 6,
    snapshotVersion: 0,
    replacesBoard: false,
  },
  {
    scenario: 'uses the version recovered from a pending snapshot',
    revision: 5,
    snapshotVersion: 1,
    replacesBoard: false,
  },
  {
    scenario: 'drops the draft when the pending snapshot replaces the board',
    revision: 5,
    snapshotVersion: 0,
    replacesBoard: true,
  },
])('$scenario when a stroke is released during a periodic snapshot', releaseDuringSnapshot);
