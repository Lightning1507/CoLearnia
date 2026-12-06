import { useEffect, useRef, useState } from 'react';
import { mainBoardAckSchema, mainBoardDeliverySchema } from '@colearnia/contracts';
import type {
  MainBoardAck,
  MainBoardCommand,
  MainBoardDelivery,
  MainBoardSource,
  MainBoardStroke,
  SessionProjection,
} from '@colearnia/contracts';

export type MainBoardTransport = {
  requestBoard(input: MainBoardCommand, signal: AbortSignal): Promise<unknown>;
  subscribeBoard(listener: (packet: unknown) => void): () => void;
};

type Snapshot = Extract<Extract<MainBoardAck, { data: unknown }>['data'], { kind: 'SNAPSHOT' }>;
type Preview = Extract<MainBoardDelivery['board'], { kind: 'PREVIEW' }>;
type Brush = Pick<MainBoardStroke, 'color' | 'width' | 'points'>;
type State = {
  snapshot?: Snapshot;
  preview?: Preview | undefined;
  status?: string | undefined;
  busy?: boolean;
};
type Operations = {
  commit(stroke: Brush): void;
  preview(stroke: Brush): void;
  undo(): void;
  clear(): void;
};

export function useMainBoard(
  transport: MainBoardTransport,
  source: MainBoardSource,
  projection: SessionProjection,
  canDraw: boolean,
) {
  const {
    sessionId,
    epoch,
    policyRevision,
    viewer: { callGeneration, audienceEpoch },
  } = projection;
  const { sourceId, sourceGeneration, sourceRevision } = source;
  const [state, setState] = useState<State>({});
  const actions = useRef<Operations | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let view: State = {};
    let reading = false;
    let previewTask: Promise<unknown> | undefined;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let wanted = 0;
    const stamp = () => ({
      requestId: crypto.randomUUID(),
      sessionId,
      epoch,
      callGeneration,
      audienceEpoch,
      expectedPolicyRevision: policyRevision,
    });
    const source: MainBoardSource = {
      sourceId,
      sourceGeneration,
      sourceRevision,
      scope: { type: 'MAIN' },
    };
    const apply = (update: State) => {
      view = { ...view, ...update };
      if (!signal.aborted) setState(view);
    };
    const belongs = (context: Snapshot['context']) =>
      context.sessionId === sessionId &&
      context.epoch === epoch &&
      context.source.sourceId === sourceId &&
      context.source.sourceGeneration === sourceGeneration &&
      context.source.sourceRevision === sourceRevision;
    async function resync() {
      if (reading || signal.aborted) return;
      reading = true;
      let timedOut = false;
      try {
        const input = { ...stamp(), kind: 'SNAPSHOT' as const, payload: { source } };
        const ack = mainBoardAckSchema.parse(await transport.requestBoard(input, signal));
        signal.throwIfAborted();
        if (ack.requestId !== input.requestId) return;
        if ('error' in ack) {
          if (ack.error.code !== 'SERVER_BUSY') {
            wanted = 0;
            view = { status: 'Bảng vẽ chưa sẵn sàng.' };
            setState(view);
          } else timedOut = true;
          return;
        }
        if (ack.data.kind !== 'SNAPSHOT' || !belongs(ack.data.context)) return;
        const current = view.snapshot;
        if (
          current?.context.boardId === ack.data.context.boardId &&
          current.sequence > ack.data.sequence
        )
          return;
        apply({ snapshot: ack.data, preview: undefined, status: undefined });
      } catch {
        timedOut = !signal.aborted;
      } finally {
        reading = false;
        if (!signal.aborted && (timedOut || wanted > (view.snapshot?.sequence ?? 0))) {
          clearTimeout(retry);
          retry = setTimeout(() => void resync(), 1000);
        }
      }
    }
    const receive = (raw: unknown) => {
      const decoded = mainBoardDeliverySchema.safeParse(raw);
      if (signal.aborted || !decoded.success) return;
      const packet = decoded.data;
      const event = packet.board;
      if (
        packet.callGeneration !== callGeneration ||
        packet.audienceEpoch !== audienceEpoch ||
        packet.policyRevision !== policyRevision ||
        !belongs(event.context)
      )
        return;
      const current = view.snapshot;
      if (event.kind === 'PREVIEW') {
        if (event.context.boardId !== current?.context.boardId) return;
        clearTimeout(previewTimer);
        apply({ preview: event.points.length ? event : undefined });
        if (event.points.length)
          previewTimer = setTimeout(() => apply({ preview: undefined }), 500);
        return;
      }
      wanted = Math.max(wanted, event.sequence);
      if (
        !current ||
        current.context.boardId !== event.context.boardId ||
        event.sequence > current.sequence + 1
      ) {
        void resync();
        return;
      }
      if (event.sequence <= current.sequence) return;
      const strokes =
        event.kind === 'COMMIT'
          ? [...current.strokes, event.stroke]
          : event.kind === 'UNDO'
            ? current.strokes.filter(({ id }) => id !== event.strokeId)
            : [];
      apply({
        snapshot: { ...current, strokes, sequence: event.sequence, version: event.version },
        preview: undefined,
      });
    };
    const unsubscribe = transport.subscribeBoard(receive);
    async function mutate(kind: 'COMMIT' | 'UNDO' | 'CLEAR', stroke?: Brush) {
      const snapshot = view.snapshot;
      if (!canDraw || !snapshot || signal.aborted || view.busy) return;
      const base = {
        ...stamp(),
        payload: { board: snapshot.context, baseVersion: snapshot.version },
      };
      const command: MainBoardCommand | undefined =
        kind === 'COMMIT'
          ? stroke && { ...base, kind, payload: { ...base.payload, stroke } }
          : { ...base, kind };
      if (!command) return;
      apply({ busy: true });
      try {
        await previewTask;
        signal.throwIfAborted();
        const ack = mainBoardAckSchema.parse(await transport.requestBoard(command, signal));
        signal.throwIfAborted();
        if (ack.requestId !== command.requestId || 'error' in ack) {
          apply({ status: 'Thao tác chưa được áp dụng. Đang đồng bộ bảng vẽ.' });
          void resync();
          return;
        }
        if (ack.data.kind === 'MUTATION') {
          if (ack.data.event)
            receive({ callGeneration, policyRevision, audienceEpoch, board: ack.data.event });
          wanted = Math.max(wanted, ack.data.sequence);
          if ((view.snapshot?.sequence ?? 0) < wanted) void resync();
        }
      } catch {
        if (!signal.aborted) void resync();
      } finally {
        if (!signal.aborted) apply({ busy: false });
      }
    }
    actions.current = {
      commit: (stroke) => void mutate('COMMIT', stroke),
      undo: () => void mutate('UNDO'),
      clear: () => void mutate('CLEAR'),
      preview(stroke) {
        if (!canDraw || !view.snapshot || signal.aborted || previewTask || view.busy || reading)
          return;
        previewTask = transport
          .requestBoard(
            {
              ...stamp(),
              kind: 'PREVIEW',
              payload: { ...stroke, board: view.snapshot.context },
            },
            signal,
          )
          .catch(() => {})
          .finally(() => {
            previewTask = undefined;
          });
      },
    };
    void resync();
    // Repair a dropped terminal event even if no further sequence is published.
    const refresh = setInterval(() => {
      if (!view.busy && !previewTask) void resync();
    }, 15000);
    return () => {
      controller.abort();
      actions.current = undefined;
      unsubscribe();
      clearInterval(refresh);
      clearTimeout(retry);
      clearTimeout(previewTimer);
    };
  }, [
    transport,
    sessionId,
    epoch,
    callGeneration,
    audienceEpoch,
    policyRevision,
    sourceId,
    sourceGeneration,
    sourceRevision,
    canDraw,
  ]);
  return { state, actions };
}
