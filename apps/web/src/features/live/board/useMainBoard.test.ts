// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { MainBoardAck, MainBoardContext, SessionProjection } from '@colearnia/contracts';
import { useMainBoard } from './useMainBoard';
import type { MainBoardTransport } from './useMainBoard';

it('commits a released stroke after a pending periodic snapshot with the current policy revision', async () => {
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
  let reading = false;
  let snapshots = 0;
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
        }
        return { requestId, data: snapshot };
      }
      return {
        requestId,
        data: {
          kind: 'MUTATION',
          duplicate: false,
          context,
          sequence: 1,
          version: 1,
          event: {
            kind: 'COMMIT',
            context,
            sequence: 1,
            version: 1,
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
    expect(request.mock.calls.map(([command]) => command.kind)).toEqual(['SNAPSHOT', 'SNAPSHOT']);
    await act(async () => root.render(createElement(Board, { policyRevision: 6 })));
    await act(async () => release?.());
    expect(request.mock.calls.map(([command]) => command.kind)).toEqual([
      'SNAPSHOT',
      'SNAPSHOT',
      'COMMIT',
    ]);
    expect(request.mock.lastCall?.[0]).toMatchObject({
      kind: 'COMMIT',
      expectedPolicyRevision: 6,
      payload: { board: context, baseVersion: 0, stroke },
    });
    expect(button.textContent).toBe('1');
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
