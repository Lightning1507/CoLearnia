import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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
  const refreshSnapshot = useRef<(() => void) | undefined>(undefined);
  const revision = useRef(policyRevision);
  useLayoutEffect(() => {
    revision.current = policyRevision;
  }, [policyRevision]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let view: State = {};
    let snapshotTask: Promise<boolean> | undefined;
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
      expectedPolicyRevision: revision.current,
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
    async function readSnapshot() {
      let timedOut = false;
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          signal.throwIfAborted();
          const input = { ...stamp(), kind: 'SNAPSHOT' as const, payload: { source } };
          const ack = mainBoardAckSchema.parse(await transport.requestBoard(input, signal));
          signal.throwIfAborted();
          if (input.expectedPolicyRevision !== revision.current) continue;
          if (ack.requestId !== input.requestId) return false;
          if ('error' in ack) {
            if (ack.error.code !== 'SERVER_BUSY' && ack.error.code !== 'CONFLICT') {
              wanted = 0;
              view = { busy: view.busy ?? false, status: 'Bảng vẽ chưa sẵn sàng.' };
              setState(view);
              return false;
            }
            timedOut = true;
            // Retain the read slot and queued stroke during bounded transient retries.
            if (attempt < 3) {
              await new Promise<void>((resolve) => {
                const done = () => {
                  clearTimeout(timer);
                  signal.removeEventListener('abort', done);
                  resolve();
                };
                const timer = setTimeout(done, 1000);
                signal.addEventListener('abort', done, { once: true });
              });
            }
            continue;
          }
          if (ack.data.kind !== 'SNAPSHOT' || !belongs(ack.data.context)) return false;
          timedOut = false;
          const current = view.snapshot;
          if (
            current?.context.boardId === ack.data.context.boardId &&
            current.sequence > ack.data.sequence
          )
            return true;
          apply({ snapshot: ack.data, preview: undefined, status: undefined });
          return true;
        }
        timedOut = true;
      } catch {
        timedOut = !signal.aborted;
      } finally {
        if (!signal.aborted && (timedOut || wanted > (view.snapshot?.sequence ?? 0))) {
          clearTimeout(retry);
          retry = setTimeout(() => void resync(), 1000);
        }
      }
      return false;
    }
    function resync() {
      if (snapshotTask || previewTask || view.busy || signal.aborted) return;
      snapshotTask = readSnapshot().finally(() => {
        snapshotTask = undefined;
      });
    }
    const receive = (raw: unknown) => {
      const decoded = mainBoardDeliverySchema.safeParse(raw);
      if (signal.aborted || !decoded.success) return;
      const packet = decoded.data;
      const event = packet.board;
      if (
        packet.callGeneration !== callGeneration ||
        packet.audienceEpoch !== audienceEpoch ||
        packet.policyRevision !== revision.current ||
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
      const operation = kind === 'COMMIT' ? stroke && { kind, stroke } : { kind };
      if (!operation) return;
      apply({ busy: true });
      let recover = false;
      try {
        // Claim the write slot before draining the current reader or preview.
        if (snapshotTask) {
          if (!(await snapshotTask)) {
            recover = true;
            return;
          }
        } else await previewTask;
        signal.throwIfAborted();
        const current = view.snapshot;
        if (
          !current ||
          current.context.boardId !== snapshot.context.boardId ||
          current.context.contextVersion !== snapshot.context.contextVersion
        )
          return;
        // A new stroke can follow recovered edits. Undo and clear keep the version the user acted on.
        const payload = {
          board: current.context,
          baseVersion: operation.kind === 'COMMIT' ? current.version : snapshot.version,
        };
        const envelope = stamp();
        const command: MainBoardCommand =
          operation.kind === 'COMMIT'
            ? {
                ...envelope,
                kind: operation.kind,
                payload: { ...payload, stroke: operation.stroke },
              }
            : { ...envelope, kind: operation.kind, payload };
        const ack = mainBoardAckSchema.parse(await transport.requestBoard(command, signal));
        signal.throwIfAborted();
        if (ack.requestId !== command.requestId || 'error' in ack) {
          apply({ status: 'Thao tác chưa được áp dụng. Đang đồng bộ bảng vẽ.' });
          recover = true;
          return;
        }
        if (ack.data.kind === 'MUTATION') {
          if (ack.data.event)
            receive({
              callGeneration,
              policyRevision: command.expectedPolicyRevision,
              audienceEpoch,
              board: ack.data.event,
            });
          wanted = Math.max(wanted, ack.data.sequence);
        }
      } catch {
        recover = true;
      } finally {
        if (!signal.aborted) {
          apply({ busy: false });
          if (recover || (view.snapshot?.sequence ?? 0) < wanted) resync();
        }
      }
    }
    actions.current = {
      commit: (stroke) => void mutate('COMMIT', stroke),
      undo: () => void mutate('UNDO'),
      clear: () => void mutate('CLEAR'),
      preview(stroke) {
        if (
          !canDraw ||
          !view.snapshot ||
          signal.aborted ||
          previewTask ||
          view.busy ||
          snapshotTask
        )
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
    refreshSnapshot.current = resync;
    void resync();
    // Repair a dropped terminal event even if no further sequence is published.
    const refresh = setInterval(resync, 15000);
    return () => {
      controller.abort();
      actions.current = undefined;
      refreshSnapshot.current = undefined;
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
    sourceId,
    sourceGeneration,
    sourceRevision,
    canDraw,
  ]);
  useEffect(() => refreshSnapshot.current?.(), [policyRevision]);
  return { state, actions };
}
