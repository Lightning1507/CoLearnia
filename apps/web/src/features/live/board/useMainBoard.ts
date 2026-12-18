import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  mainBoardAckSchema,
  mainBoardDeliverySchema,
  boardIntentAckSchema,
  sameSessionScope,
  boardFrameContextSchema,
  commonErrorCodeSchema,
  mainBoardLimits,
} from '@colearnia/contracts';
import type {
  MainBoardAck,
  MainBoardCommand,
  MainBoardDelivery,
  MainBoardSource,
  MainBoardStroke,
  SessionProjection,
  BoardIntentCommand,
} from '@colearnia/contracts';
import { boardTime, observeBoardTime } from './boardClock';
import type { BoardClock } from './boardClock';
import type { BoardFrameApi, FrameRequest } from './boardFrameApi';
import type { BoardFrameCaptureLimits } from './captureBoardFrame';
import { BoardFrameFailure, describeBoardFreezeFailure } from './boardFrameFailure';
import type { BoardFreezeStep } from './boardFrameFailure';

export type MainBoardTransport = {
  frames?: BoardFrameApi;
  requestBoard(input: MainBoardCommand, signal: AbortSignal): Promise<unknown>;
  subscribeBoard(listener: (packet: unknown) => void): () => void;
  requestFreeze?(input: BoardIntentCommand, signal: AbortSignal): Promise<unknown>;
};

type Snapshot = Extract<Extract<MainBoardAck, { data: unknown }>['data'], { kind: 'SNAPSHOT' }>;
type Preview = Extract<MainBoardDelivery['board'], { kind: 'PREVIEW' }>;
type Brush = Pick<MainBoardStroke, 'color' | 'width' | 'points'>;
type State = {
  frameUrl?: string | undefined;
  frameError?: string | undefined;
  clock?: BoardClock | undefined;
  bindingKey?: string;
  snapshot?: Snapshot | undefined;
  preview?: Preview | undefined;
  status?: string | undefined;
  busy?: boolean;
  pendingStroke?: Brush | undefined;
};
const emptyBoardState: State = {};

type Operations = {
  commit(stroke: Brush, temporary?: boolean): void;
  erase(strokeId: string): void;
  preview(stroke: Brush): void;
  undo(): void;
  clear(): void;
  begin(): void;
  cancel(): void;
  resume(): void;
  reloadFrame(): void;
};

export function useMainBoard(
  transport: MainBoardTransport,
  source: MainBoardSource | undefined,
  projection: SessionProjection,
  canDraw: boolean,
  capture?: (
    limits: BoardFrameCaptureLimits,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ) => Promise<{ blob: Blob }>,
) {
  const {
    sessionId,
    epoch,
    policyRevision,
    viewer: { callGeneration, audienceEpoch, participantId },
  } = projection;
  const { sourceId, sourceGeneration, sourceRevision } = source ?? {};
  const sourceScopeKey = JSON.stringify(source?.scope);
  const boardScopeKey = JSON.stringify(
    projection.viewer.scope.type === 'MAIN'
      ? { type: 'MAIN' }
      : { type: 'GROUP', groupId: projection.viewer.scope.groupId },
  );
  const bindingKey = JSON.stringify([
    sessionId,
    epoch,
    callGeneration,
    audienceEpoch,
    ...(projection.viewer.scope.type === 'GROUP'
      ? []
      : [sourceId, sourceGeneration, sourceRevision, sourceScopeKey]),
    boardScopeKey,
    projection.viewer.scope.type === 'GROUP' && projection.viewer.scope.mode === 'ACTIVITY'
      ? projection.viewer.scope.roundId
      : null,
    canDraw,
  ]);
  const [state, setState] = useState<State>({});
  const actions = useRef<Operations | undefined>(undefined);
  const refreshSnapshot = useRef<(() => void) | undefined>(undefined);
  const revision = useRef(policyRevision);
  const liveSource = useRef(source);
  const captureFrame = useRef(capture);
  useLayoutEffect(() => {
    liveSource.current = source;
    captureFrame.current = capture;
  }, [source, capture]);
  useLayoutEffect(() => {
    revision.current = policyRevision;
  }, [policyRevision]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let view: State = {};
    let snapshotTask: Promise<boolean> | undefined;
    let previewTask: Promise<unknown> | undefined;
    let lastPreview = -Infinity;
    let resolvePendingOnSnapshot = false;
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    let expiryReadIntentId: string | undefined;
    const scope = JSON.parse(boardScopeKey) as SessionProjection['viewer']['scope'];
    let wanted: { boardId: string; sequence: number } | undefined;
    const expectSequence = (boardId: string, sequence: number) => {
      wanted = {
        boardId,
        sequence: wanted?.boardId === boardId ? Math.max(wanted.sequence, sequence) : sequence,
      };
    };
    const needsRepair = () =>
      Boolean(
        wanted &&
        (wanted.boardId !== view.snapshot?.context.boardId ||
          wanted.sequence > view.snapshot.sequence),
      );
    const stamp = () => ({
      requestId: crypto.randomUUID(),
      sessionId,
      epoch,
      callGeneration,
      audienceEpoch,
      expectedPolicyRevision: revision.current,
    });
    const source = liveSource.current;
    const apply = (update: State) => {
      view = { ...view, ...update };
      if (!signal.aborted) setState({ ...view, bindingKey });
    };
    const matchesSource = (current: MainBoardSource | undefined, expected: MainBoardSource) =>
      Boolean(
        current &&
        sameSessionScope(current.scope, expected.scope) &&
        current.sourceId === expected.sourceId &&
        current.sourceGeneration === expected.sourceGeneration &&
        current.sourceRevision === expected.sourceRevision,
      );
    const belongs = (context: Snapshot['context']) =>
      context.sessionId === sessionId &&
      context.epoch === epoch &&
      sameSessionScope(context.scope, scope) &&
      (scope.type === 'GROUP' || matchesSource(source, context.source));
    let frameUrl: string | undefined;
    let frameLoad: AbortController | undefined;
    const frameRequest = (): FrameRequest => ({
      ...stamp(),
      payload: { board: boardFrameContextSchema.parse(view.snapshot!.context) },
    });
    async function loadFrame() {
      frameLoad?.abort();
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      frameUrl = undefined;
      apply({ frameUrl: undefined, frameError: undefined });
      const frame = view.snapshot?.frame;
      if (!frame || !transport.frames) return;
      const loading = new AbortController();
      frameLoad = loading;
      try {
        const blob = await transport.frames.download(
          frame.fileId,
          frameRequest(),
          AbortSignal.any([signal, loading.signal]),
        );
        if (
          signal.aborted ||
          loading.signal.aborted ||
          view.snapshot?.frame?.frameId !== frame.frameId
        )
          return;
        frameUrl = URL.createObjectURL(blob);
        apply({ frameUrl });
      } catch (error) {
        if (!signal.aborted && !loading.signal.aborted)
          apply({ frameError: describeBoardFreezeFailure('download', error) });
      }
    }
    function scheduleIntentExpiry() {
      clearTimeout(expiryTimer);
      const intent = view.snapshot?.intent;
      if (!intent || !view.clock || intent.intentId === expiryReadIntentId) return;
      expiryTimer = setTimeout(
        () => {
          // One expiry read per intent, even if a delayed snapshot still contains it.
          // The existing periodic repair handles a dropped terminal delivery.
          expiryReadIntentId = intent.intentId;
          resync();
        },
        Math.max(0, Date.parse(intent.expiresAt) - boardTime(view.clock)) + 50,
      );
    }
    async function readSnapshot() {
      let timedOut = false;
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          signal.throwIfAborted();
          const input = {
            ...stamp(),
            kind: 'SNAPSHOT' as const,
            payload: { source: liveSource.current, scope },
          };
          const repairBoardAtRequest = wanted?.boardId;
          const raw = await transport.requestBoard(input, signal);
          const receivedAt = performance.now();
          const ack = mainBoardAckSchema.parse(raw);
          signal.throwIfAborted();
          if (
            input.expectedPolicyRevision !== revision.current ||
            (input.payload.source !== liveSource.current &&
              !(input.payload.source && matchesSource(liveSource.current, input.payload.source)))
          )
            continue;
          if (ack.requestId !== input.requestId) return false;
          if ('error' in ack) {
            if (ack.error.code !== 'SERVER_BUSY' && ack.error.code !== 'CONFLICT') {
              wanted = undefined;
              apply({
                snapshot: undefined,
                pendingStroke: undefined,
                preview: undefined,
                status:
                  ack.error.code === 'SOURCE_CHANGED' && !liveSource.current
                    ? undefined
                    : 'Bảng vẽ chưa sẵn sàng.',
              });
              if (frameUrl || frameLoad) void loadFrame();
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
          const oldFrame = view.snapshot?.frame?.frameId;
          // Resume/source replacement starts a new board sequence. A repair
          // watermark from the retired board must not keep polling its successor.
          if (
            wanted?.boardId !== ack.data.context.boardId &&
            wanted?.boardId === repairBoardAtRequest
          )
            wanted = undefined;
          clearTimeout(retry);
          apply({
            snapshot: ack.data,
            clock: observeBoardTime(view.clock, ack.data.serverTime, receivedAt),
            preview: undefined,
            ...((resolvePendingOnSnapshot ||
              (current && current.context.boardId !== ack.data.context.boardId)) && {
              pendingStroke: undefined,
            }),
            ...((ack.data.frame ||
              view.status === 'Bảng vẽ chưa sẵn sàng.' ||
              (current && current.context.boardId !== ack.data.context.boardId)) && {
              status: undefined,
            }),
          });
          resolvePendingOnSnapshot = false;
          scheduleIntentExpiry();
          if (oldFrame !== view.snapshot?.frame?.frameId) void loadFrame();
          return true;
        }
        timedOut = true;
      } catch {
        timedOut = !signal.aborted;
      } finally {
        if (!signal.aborted && (timedOut || needsRepair())) {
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
      if (event.kind === 'FRAME') {
        // Only a snapshot can replace a board. A delayed FRAME/RESUME from an
        // earlier publication must not clear ink or revoke the current image.
        if (!current || current.context.boardId !== event.context.boardId) {
          expectSequence(event.context.boardId, event.sequence);
          void resync();
          return;
        }
        expectSequence(event.context.boardId, event.sequence);
        if (
          current &&
          event.context.boardId === current.context.boardId &&
          event.sequence <= current.sequence
        )
          return;
        // Publication/resume resets the stroke context. Snapshot is the source
        // of truth even when this state event skips one or more ink events.
        if (current && event.frame) {
          apply({
            snapshot: {
              ...current,
              frame: event.frame,
              intent: null,
              strokes: [],
              context: event.context,
              sequence: event.sequence,
              version: event.version,
            },
            preview: undefined,
            pendingStroke: undefined,
          });
          void loadFrame();
        }
        if (!event.frame) {
          apply({ snapshot: undefined, pendingStroke: undefined });
          void loadFrame();
        }
        void resync();
        return;
      }
      if (!current?.frame && !matchesSource(liveSource.current, event.context.source)) {
        void resync();
        return;
      }
      if (event.kind === 'PREVIEW') {
        if (event.context.boardId !== current?.context.boardId) return;
        clearTimeout(previewTimer);
        apply({ preview: event.points.length ? event : undefined });
        if (event.points.length)
          previewTimer = setTimeout(() => apply({ preview: undefined }), 500);
        return;
      }
      expectSequence(event.context.boardId, event.sequence);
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
            : event.kind === 'CLEAR'
              ? []
              : current.strokes;
      const pending = view.pendingStroke;
      const replacesPending =
        event.kind === 'COMMIT' &&
        event.stroke.authorId === participantId &&
        pending &&
        event.stroke.color === pending.color &&
        event.stroke.width === pending.width &&
        JSON.stringify(event.stroke.points) === JSON.stringify(pending.points);
      apply({
        ...(replacesPending && { pendingStroke: undefined }),
        clock: observeBoardTime(view.clock, event.serverTime, performance.now()),
        snapshot: {
          ...current,
          strokes,
          sequence: event.sequence,
          version: event.version,
          ...(event.kind === 'INTENT' && { intent: event.intent }),
        },
        preview: undefined,
      });
      if (event.kind === 'INTENT') {
        scheduleIntentExpiry();
      }
    };
    const unsubscribe = transport.subscribeBoard(receive);
    async function mutate(
      operation:
        | { kind: 'COMMIT'; stroke: Brush; temporary?: boolean }
        | { kind: 'ERASE'; strokeId: string }
        | { kind: 'UNDO' | 'CLEAR' },
    ) {
      const snapshot = view.snapshot;
      if (!canDraw || !snapshot || signal.aborted || view.busy) return;
      apply({
        busy: true,
        ...(operation.kind === 'COMMIT' && { pendingStroke: operation.stroke }),
      });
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
        ) {
          apply({ pendingStroke: undefined });
          return;
        }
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
                payload: {
                  ...payload,
                  stroke: operation.stroke,
                  ...(operation.temporary && { temporary: true }),
                },
              }
            : operation.kind === 'ERASE'
              ? {
                  ...envelope,
                  kind: operation.kind,
                  payload: { ...payload, strokeId: operation.strokeId },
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
          expectSequence(ack.data.context.boardId, ack.data.sequence);
        }
      } catch {
        recover = true;
      } finally {
        if (!signal.aborted) {
          if (recover || needsRepair() || view.pendingStroke) resolvePendingOnSnapshot = true;
          apply({ busy: false });
          if (resolvePendingOnSnapshot || recover || needsRepair()) resync();
        }
      }
    }
    async function freeze(kind: 'BEGIN' | 'CANCEL') {
      const snapshot = view.snapshot;
      const requestIntent = transport.requestFreeze;
      if (
        !canDraw ||
        !requestIntent ||
        (kind === 'BEGIN' && (!transport.frames || !captureFrame.current || !liveSource.current)) ||
        !snapshot ||
        scope.type !== 'GROUP' ||
        view.busy ||
        signal.aborted
      )
        return;
      const board = boardFrameContextSchema.safeParse(snapshot.context);
      if (!board.success) return;
      const intent = snapshot.intent;
      if (kind === 'CANCEL' && !intent) return;
      const command: BoardIntentCommand =
        kind === 'BEGIN'
          ? { ...stamp(), kind, payload: { board: board.data, baseVersion: snapshot.version } }
          : { ...stamp(), kind, payload: { board: board.data, intentId: intent!.intentId } };
      const expectedSource = snapshot.context.source;
      const originalSource = () => matchesSource(liveSource.current, expectedSource);
      const currentPolicy = () =>
        !signal.aborted && revision.current === command.expectedPolicyRevision;
      let step: BoardFreezeStep = kind === 'BEGIN' ? 'reserve' : 'cancel';
      apply({ busy: true, status: undefined });
      try {
        await snapshotTask;
        await previewTask;
        signal.throwIfAborted();
        if (!currentPolicy() || (kind === 'BEGIN' && !originalSource())) return;
        const parsed = boardIntentAckSchema.safeParse(await requestIntent(command, signal));
        if (!currentPolicy() || (kind === 'BEGIN' && !originalSource())) return;
        if (!parsed.success) throw new BoardFrameFailure('INVALID_INTENT_ACK');
        const ack = parsed.data;
        if (ack.requestId !== command.requestId) throw new BoardFrameFailure('INTENT_ACK_MISMATCH');
        if ('error' in ack) {
          const code = commonErrorCodeSchema.safeParse(ack.error.code);
          throw new BoardFrameFailure(code.success ? code.data : 'INTENT_REJECTED');
        }
        if (ack.data.kind !== kind) throw new BoardFrameFailure('INTENT_ACK_MISMATCH');
        if (ack.data.kind === 'CANCEL') {
          apply({ status: 'Đã hủy giữ chỗ.' });
          return;
        }
        const frames = transport.frames;
        if (!frames || !captureFrame.current) throw new BoardFrameFailure('DEPENDENCY_UNAVAILABLE');
        const intent = ack.data.intent;
        const expired = () =>
          Boolean(view.clock && Date.parse(intent.expiresAt) <= boardTime(view.clock));
        step = 'sync';
        apply({ status: 'Đã giữ chỗ; hình vẫn đang trực tiếp.' });
        if (!(await readSnapshot())) throw new BoardFrameFailure('SNAPSHOT_UNAVAILABLE');
        if (view.snapshot?.intent?.intentId !== intent.intentId)
          throw new BoardFrameFailure(expired() ? 'INTENT_EXPIRED' : 'INTENT_NOT_CURRENT');
        const request = frameRequest();
        const baseVersion = view.snapshot.version;
        const contextFailure = () => {
          if (!currentPolicy() || !originalSource()) return 'SOURCE_CHANGED';
          if (expired()) return 'INTENT_EXPIRED';
          if (view.snapshot?.intent?.intentId !== intent.intentId) return 'INTENT_NOT_CURRENT';
          if (
            view.snapshot.context.boardId !== snapshot.context.boardId ||
            view.snapshot.version !== baseVersion
          )
            return 'BOARD_CHANGED';
        };
        const assertCurrent = () => {
          signal.throwIfAborted();
          const failure = contextFailure();
          if (failure) throw new BoardFrameFailure(failure);
        };
        assertCurrent();
        step = 'prepare';
        apply({ status: 'Đang chuẩn bị lưu hình của nhóm…' });
        const prepared = await frames.prepare({ ...request, intent }, signal);
        step = 'capture';
        assertCurrent();
        const capture = captureFrame.current;
        if (!capture) throw new BoardFrameFailure('CAPTURE_UNAVAILABLE');
        apply({ status: 'Đang chụp hình của nhóm…' });
        let captureFence: string | undefined;
        const captured = await capture(
          { ...prepared.limits, mimeType: 'image/png', encodeTimeoutMs: 5000 },
          signal,
          () => {
            captureFence = contextFailure();
            return !captureFence;
          },
        ).catch((error: unknown) => {
          if (captureFence) throw new BoardFrameFailure(captureFence);
          throw error;
        });
        step = 'preUpload';
        assertCurrent();
        step = 'upload';
        apply({ status: 'Đang tải frame riêng tư…' });
        await frames.upload(prepared.fileId, request, captured.blob, signal);
        step = 'commit';
        assertCurrent();
        apply({ status: 'Đang xác nhận tạm dừng hình…' });
        const event = await frames.commit(
          {
            ...request,
            requestId: crypto.randomUUID(),
            fileId: prepared.fileId,
            intentId: intent.intentId,
            baseVersion,
          },
          signal,
        );
        signal.throwIfAborted();
        if (
          revision.current !== command.expectedPolicyRevision ||
          event.kind !== 'FRAME' ||
          event.frame?.fileId !== prepared.fileId ||
          !belongs(event.context)
        )
          throw new BoardFrameFailure('FRAME_COMMIT_MISMATCH');
        receive({
          callGeneration,
          audienceEpoch,
          policyRevision: command.expectedPolicyRevision,
          board: event,
        });
        if (view.snapshot?.frame?.fileId === prepared.fileId) apply({ status: undefined });
      } catch (error) {
        if (currentPolicy() && (kind === 'CANCEL' || originalSource())) {
          apply({ status: describeBoardFreezeFailure(step, error) });
        }
      } finally {
        if (!signal.aborted) {
          apply({
            busy: false,
            ...(!currentPolicy() || (kind === 'BEGIN' && !originalSource())
              ? { status: undefined }
              : {}),
          });
          resync();
        }
      }
    }
    actions.current = {
      commit: (stroke, temporary) =>
        void mutate({ kind: 'COMMIT', stroke, ...(temporary && { temporary }) }),
      erase: (strokeId) => void mutate({ kind: 'ERASE', strokeId }),
      undo: () => void mutate({ kind: 'UNDO' }),
      clear: () => void mutate({ kind: 'CLEAR' }),
      begin: () => void freeze('BEGIN'),
      cancel: () => void freeze('CANCEL'),
      reloadFrame: () => void loadFrame(),
      resume: () => {
        const frame = view.snapshot?.frame;
        if (!frame || !transport.frames || view.busy || signal.aborted) return;
        const request = {
          ...frameRequest(),
          frameId: frame.frameId,
          baseVersion: view.snapshot!.version,
        };
        apply({ busy: true, status: 'Đang trở lại hình trực tiếp…' });
        void transport.frames
          .resume(request, signal)
          .then((result) => {
            if (signal.aborted || revision.current !== request.expectedPolicyRevision) return;
            if (
              typeof result !== 'object' ||
              !result ||
              !('resumed' in result) ||
              result.resumed !== true
            )
              throw new BoardFrameFailure('INVALID_FRAME_RESPONSE');
            if (view.snapshot?.frame?.frameId === frame.frameId) {
              apply({ snapshot: undefined, pendingStroke: undefined, preview: undefined });
              void loadFrame();
            }
            apply({ status: undefined });
          })
          .catch((error: unknown) => {
            if (
              !signal.aborted &&
              revision.current === request.expectedPolicyRevision &&
              view.snapshot?.frame?.frameId === frame.frameId
            )
              apply({ status: describeBoardFreezeFailure('resume', error) });
          })
          .finally(() => {
            if (!signal.aborted) {
              apply({ busy: false });
              resync();
            }
          });
      },
      preview(stroke) {
        const now = performance.now();
        if (
          now - lastPreview < mainBoardLimits.previewIntervalMs ||
          !canDraw ||
          !view.snapshot ||
          signal.aborted ||
          previewTask ||
          view.busy ||
          snapshotTask
        )
          return;
        lastPreview = now;
        const count = Math.min(stroke.points.length, mainBoardLimits.previewPoints);
        const points =
          count < 2
            ? stroke.points
            : Array.from(
                { length: count },
                (_, index) =>
                  stroke.points[Math.round((index * (stroke.points.length - 1)) / (count - 1))]!,
              );
        previewTask = transport
          .requestBoard(
            {
              ...stamp(),
              kind: 'PREVIEW',
              payload: { ...stroke, points, board: view.snapshot.context },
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
      frameLoad?.abort();
      if (frameUrl) URL.revokeObjectURL(frameUrl);
      actions.current = undefined;
      refreshSnapshot.current = undefined;
      unsubscribe();
      clearInterval(refresh);
      clearTimeout(retry);
      clearTimeout(previewTimer);
      clearTimeout(expiryTimer);
    };
  }, [
    transport,
    sessionId,
    epoch,
    callGeneration,
    audienceEpoch,
    participantId,
    boardScopeKey,
    canDraw,
    bindingKey,
  ]);
  useEffect(() => refreshSnapshot.current?.(), [policyRevision]);
  useEffect(() => refreshSnapshot.current?.(), [sourceId, sourceGeneration, sourceRevision]);
  return { state: state.bindingKey === bindingKey ? state : emptyBoardState, actions };
}
