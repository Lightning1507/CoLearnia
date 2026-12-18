// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { boardFrameContextSchema } from '@colearnia/contracts';
import type { MainBoardAck, MainBoardContext, SessionProjection } from '@colearnia/contracts';
import { useMainBoard } from './useMainBoard';
import type { MainBoardTransport } from './useMainBoard';

const a = crypto.randomUUID(),
  b = crypto.randomUUID();
const context: MainBoardContext = {
  sessionId: '2'.repeat(24),
  epoch: crypto.randomUUID(),
  scope: { type: 'GROUP', groupId: a, mode: 'DISCUSSION' },
  boardId: crypto.randomUUID(),
  contextVersion: 1,
  source: {
    scope: { type: 'MAIN' },
    sourceId: crypto.randomUUID(),
    sourceGeneration: 1,
    sourceRevision: 1,
  },
};
const participantId = '1'.repeat(24);
const projection: SessionProjection = {
  sessionId: context.sessionId,
  epoch: context.epoch,
  policyRevision: 1,
  phase: 'GUIDANCE',
  hostParticipantId: null,
  viewer: {
    participantId,
    role: 'MEMBER',
    callGeneration: 1,
    audienceEpoch: 1,
    scope: { type: 'GROUP', groupId: a, mode: 'DISCUSSION' },
  },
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
};

it('drops ACTIVITY cache and an in-flight snapshot when the round changes, without replaying writes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const board: MainBoardContext = {
    ...context,
    scope: { type: 'GROUP', groupId: a, mode: 'ACTIVITY' },
    source: { ...context.source, scope: { type: 'GROUP', groupId: a } },
  };
  const first: SessionProjection = {
    ...projection,
    phase: 'ACTIVITY',
    viewer: {
      ...projection.viewer,
      scope: {
        type: 'GROUP',
        groupId: a,
        mode: 'ACTIVITY',
        roundId: crypto.randomUUID(),
        deadline: '2099-01-01T00:00:00Z',
      },
    },
  };
  let release: (() => void) | undefined;
  let count = 0;
  const signals: AbortSignal[] = [];
  const transport: MainBoardTransport = {
    subscribeBoard: () => () => {},
    async requestBoard(input, signal): Promise<MainBoardAck> {
      expect(input.kind).toBe('SNAPSHOT');
      signals.push(signal);
      count++;
      if (count === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          requestId: input.requestId,
          data: { kind: 'SNAPSHOT', context: board, sequence: 1, version: 1, strokes: [stroke] },
        };
      }
      return {
        requestId: input.requestId,
        error: { code: 'SOURCE_CHANGED', message: 'No source' },
      };
    },
  };
  function View({ value }: { value: SessionProjection }) {
    const { state } = useMainBoard(transport, undefined, value, true);
    return createElement('output', null, JSON.stringify(state.snapshot?.strokes ?? []));
  }
  const rootElement = document.createElement('div');
  const root = createRoot(rootElement);
  try {
    await act(async () => root.render(createElement(View, { value: first })));
    const next: SessionProjection = {
      ...first,
      viewer: {
        ...first.viewer,
        scope: {
          type: 'GROUP',
          groupId: a,
          mode: 'ACTIVITY',
          roundId: crypto.randomUUID(),
          deadline: '2099-01-01T01:00:00Z',
        },
      },
    };
    await act(async () => root.render(createElement(View, { value: next })));
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => release?.());
    expect(rootElement.textContent).toBe('[]');
    expect(count).toBe(2);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('clears private cache on a scope change, ignores late packets and balances StrictMode subscriptions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const listeners = new Set<(raw: unknown) => void>();
  let late: ((raw: unknown) => void) | undefined;
  let release: (() => void) | undefined;
  const next: MainBoardContext = {
    ...context,
    boardId: crypto.randomUUID(),
    scope: { type: 'GROUP', groupId: b, mode: 'DISCUSSION' },
  };
  const transport: MainBoardTransport = {
    subscribeBoard(listener) {
      listeners.add(listener);
      late ??= listener;
      return () => {
        listeners.delete(listener);
      };
    },
    async requestBoard(input): Promise<MainBoardAck> {
      if (input.kind !== 'SNAPSHOT') throw new Error('Read expected');
      const group = input.payload.scope;
      if (group?.type === 'GROUP' && group.groupId === b) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          requestId: input.requestId,
          data: { kind: 'SNAPSHOT', context: next, sequence: 0, version: 0, strokes: [] },
        };
      }
      return {
        requestId: input.requestId,
        data: { kind: 'SNAPSHOT', context, sequence: 1, version: 1, strokes: [stroke] },
      };
    },
  };
  function View({ value }: { value: SessionProjection }) {
    const { state } = useMainBoard(transport, context.source, value, true);
    return createElement(
      'output',
      null,
      JSON.stringify(state.snapshot?.strokes.map(({ id }) => id) ?? []),
    );
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(createElement(StrictMode, null, createElement(View, { value: projection }))),
    );
    expect(listeners.size).toBe(1);
    expect(container.textContent).toContain(stroke.id);
    const updated: SessionProjection = {
      ...projection,
      viewer: {
        ...projection.viewer,
        audienceEpoch: 2,
        scope: { type: 'GROUP', groupId: b, mode: 'DISCUSSION' },
      },
    };
    await act(async () =>
      root.render(createElement(StrictMode, null, createElement(View, { value: updated }))),
    );
    expect(container.textContent).toBe('[]');
    await act(async () => {
      late?.({
        callGeneration: 1,
        audienceEpoch: 1,
        policyRevision: 1,
        board: { context, sequence: 2, version: 2, kind: 'COMMIT', stroke },
      });
      release?.();
    });
    expect(container.textContent).toBe('[]');
    expect(listeners.size).toBe(1);
  } finally {
    await act(async () => root.unmount());
    expect(listeners.size).toBe(0);
    vi.unstubAllGlobals();
  }
});

it('recovers a group sequence gap through its authorized scope snapshot and rejects old audience delivery', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let receive: ((raw: unknown) => void) | undefined;
  let reads = 0;
  const transport: MainBoardTransport = {
    subscribeBoard(listener) {
      receive = listener;
      return () => {
        receive = undefined;
      };
    },
    async requestBoard(input): Promise<MainBoardAck> {
      expect(input.kind).toBe('SNAPSHOT');
      expect(input.payload).toMatchObject({
        scope: { type: 'GROUP', groupId: a },
        source: context.source,
      });
      return {
        requestId: input.requestId,
        data: {
          kind: 'SNAPSHOT',
          context,
          sequence: ++reads === 1 ? 0 : 3,
          version: reads === 1 ? 0 : 3,
          strokes: reads === 1 ? [] : [stroke],
        },
      };
    },
  };
  function View() {
    const { state } = useMainBoard(transport, context.source, projection, true);
    return createElement('output', null, String(state.snapshot?.sequence));
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(View)));
    const event = {
      callGeneration: 1,
      audienceEpoch: 1,
      policyRevision: 1,
      board: { kind: 'COMMIT', context, sequence: 3, version: 3, stroke },
    };
    await act(async () => receive?.({ ...event, audienceEpoch: 0 }));
    expect(reads).toBe(1);
    await act(async () => receive?.(event));
    expect(reads).toBe(2);
    expect(container.textContent).toBe('3');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('returns to periodic snapshots after Resume replaces a high-sequence board while MAIN still shares', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const next = { ...context, boardId: crypto.randomUUID() };
  let receive: ((packet: unknown) => void) | undefined;
  let reads = 0;
  const frame = {
    fileId: '3'.repeat(24),
    frameId: crypto.randomUUID(),
    intentId: crypto.randomUUID(),
    ownerParticipantId: participantId,
    width: 1280,
    height: 720,
    mimeType: 'image/png' as const,
  };
  const transport: MainBoardTransport = {
    subscribeBoard(listener) {
      receive = listener;
      return () => {
        receive = undefined;
      };
    },
    async requestBoard(input): Promise<MainBoardAck> {
      expect(input.kind).toBe('SNAPSHOT');
      expect(input.payload).toMatchObject({ source: context.source });
      const frozen = ++reads === 1;
      return {
        requestId: input.requestId,
        data: {
          kind: 'SNAPSHOT',
          context: frozen ? context : next,
          strokes: [],
          frame: frozen ? frame : null,
          sequence: frozen ? 42 : 0,
          version: frozen ? 42 : 0,
        },
      };
    },
  };
  function View() {
    const { state } = useMainBoard(transport, context.source, projection, true);
    return createElement(
      'output',
      null,
      JSON.stringify({ id: state.snapshot?.context.boardId, sequence: state.snapshot?.sequence }),
    );
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(View)));
    expect(reads).toBe(1);
    await act(async () =>
      receive?.({
        callGeneration: 1,
        audienceEpoch: 1,
        policyRevision: 1,
        board: { kind: 'FRAME', context, frame: null, sequence: 43, version: 43 },
      }),
    );
    expect(reads).toBe(2);
    expect(JSON.parse(container.textContent!)).toEqual({ id: next.boardId, sequence: 0 });
    await act(async () => vi.advanceTimersByTimeAsync(14_999));
    expect(reads).toBe(2);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(reads).toBe(3);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(reads).toBe(3);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('discards a live snapshot for a source that changed during the read', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const next = {
    ...context,
    boardId: crypto.randomUUID(),
    source: { ...context.source, sourceRevision: 2 },
  };
  let finish: (() => void) | undefined;
  const requestBoard = vi.fn<MainBoardTransport['requestBoard']>(async (input) => {
    if (input.kind !== 'SNAPSHOT') throw new Error('Expected snapshot');
    const previous = input.payload.source?.sourceRevision === 1;
    if (previous)
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    return {
      requestId: input.requestId,
      data: {
        kind: 'SNAPSHOT',
        context: previous ? context : next,
        sequence: 0,
        version: 0,
        strokes: [],
      },
    } satisfies MainBoardAck;
  });
  const transport: MainBoardTransport = { requestBoard, subscribeBoard: () => () => {} };
  const displayed: Array<string | undefined> = [];
  function View({ source }: { source: MainBoardContext['source'] }) {
    const { state } = useMainBoard(transport, source, projection, true);
    displayed.push(state.snapshot?.context.boardId);
    return createElement('output', null, state.snapshot?.context.boardId);
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(View, { source: context.source })));
    await act(async () => root.render(createElement(View, { source: next.source })));
    await act(async () => finish?.());
    expect(requestBoard).toHaveBeenCalledTimes(2);
    expect(displayed).not.toContain(context.boardId);
    expect(container.textContent).toBe(next.boardId);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('keeps a repair request for a replacement board received during an older snapshot read', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const next = { ...context, boardId: crypto.randomUUID() };
  let receive: ((packet: unknown) => void) | undefined;
  let release: (() => void) | undefined;
  let reads = 0;
  const transport: MainBoardTransport = {
    subscribeBoard(listener) {
      receive = listener;
      return () => {
        receive = undefined;
      };
    },
    async requestBoard(input): Promise<MainBoardAck> {
      const read = ++reads;
      if (read === 2)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return {
        requestId: input.requestId,
        data: {
          kind: 'SNAPSHOT',
          context: read < 3 ? context : next,
          sequence: read === 1 ? 0 : read === 2 ? 3 : 1,
          version: read === 1 ? 0 : read === 2 ? 3 : 1,
          strokes: [],
        },
      };
    },
  };
  function View() {
    const { state } = useMainBoard(transport, context.source, projection, true);
    return createElement('output', null, state.snapshot?.context.boardId);
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  const deliver = (board: unknown) =>
    receive?.({ callGeneration: 1, audienceEpoch: 1, policyRevision: 1, board });
  try {
    await act(async () => root.render(createElement(View)));
    await act(async () => deliver({ kind: 'COMMIT', context, sequence: 3, version: 3, stroke }));
    expect(reads).toBe(2);
    await act(async () =>
      deliver({
        kind: 'FRAME',
        context: next,
        sequence: 1,
        version: 1,
        frame: {
          fileId: '3'.repeat(24),
          frameId: crypto.randomUUID(),
          intentId: crypto.randomUUID(),
          ownerParticipantId: participantId,
          width: 1280,
          height: 720,
          mimeType: 'image/png',
        },
      }),
    );
    await act(async () => release?.());
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(reads).toBe(3);
    expect(container.textContent).toBe(next.boardId);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(reads).toBe(3);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each([
  ['prepare', 'Chuẩn bị lưu ảnh thất bại [INVALID_FRAME_LIMITS · HTTP 200]'],
  ['capture', 'Chụp và mã hóa PNG thất bại [ENCODE_TIMEOUT]'],
  ['preUpload', 'Kiểm tra trước upload thất bại [INTENT_EXPIRED]'],
  ['upload', 'Tải ảnh lên thất bại [CONFLICT · HTTP 409]'],
  ['commit', 'Xác nhận tạm dừng thất bại [REQUEST_TIMEOUT]'],
] as const)('reports the failing freeze step %s on the board', async (step, expected) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const { BoardFrameFailure } = await import('./boardFrameFailure');
  const { BoardFrameCaptureError } = await import('./captureBoardFrame');
  const board = boardFrameContextSchema.parse(context);
  const intent = {
    context: board,
    owner: { participantId, callGeneration: 1, audienceEpoch: 1, policyRevision: 1 },
    intentId: crypto.randomUUID(),
    operationId: crypto.randomUUID(),
    state: 'RESERVED' as const,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 5000).toISOString(),
  };
  const fileId = '3'.repeat(24);
  const frame = {
    fileId,
    frameId: crypto.randomUUID(),
    intentId: intent.intentId,
    ownerParticipantId: participantId,
    width: 1728,
    height: 1080,
    mimeType: 'image/png' as const,
  };
  let reserved = false;
  const upload = vi.fn(async () => {
    if (step === 'upload') throw new BoardFrameFailure('CONFLICT', 409);
    return frame;
  });
  const transport: MainBoardTransport = {
    subscribeBoard: () => () => {},
    async requestBoard(input): Promise<MainBoardAck> {
      return {
        requestId: input.requestId,
        data: {
          kind: 'SNAPSHOT',
          context: board,
          sequence: 0,
          version: 0,
          strokes: [],
          intent: reserved ? intent : null,
          serverTime: new Date().toISOString(),
        },
      };
    },
    async requestFreeze(input) {
      reserved = true;
      return { requestId: input.requestId, data: { kind: 'BEGIN', intent } };
    },
    frames: {
      async prepare() {
        if (step === 'prepare') throw new BoardFrameFailure('INVALID_FRAME_LIMITS', 200);
        return {
          fileId,
          limits: {
            maxWidth: 1920,
            maxHeight: 1080,
            maxPixels: 2073600,
            maxBytes: 4194304,
            workspaceBytes: 20000000,
            processInFlight: 2,
          },
        };
      },
      upload,
      async commit() {
        throw new BoardFrameFailure('REQUEST_TIMEOUT');
      },
      download: vi.fn(),
      resume: vi.fn(),
    },
  };
  async function capture() {
    if (step === 'capture') throw new BoardFrameCaptureError('ENCODE_TIMEOUT');
    if (step === 'preUpload') await vi.advanceTimersByTimeAsync(5001);
    return { blob: new Blob(['png'], { type: 'image/png' }) };
  }
  function View() {
    const { state, actions } = useMainBoard(transport, board.source, projection, true, capture);
    return createElement('button', { onClick: () => actions.current?.begin() }, state.status);
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(View)));
    await act(async () => {
      container.querySelector('button')!.click();
    });
    expect(container.textContent).toContain(expected);
    if (step === 'prepare' || step === 'capture' || step === 'preUpload')
      expect(upload).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
