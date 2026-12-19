import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { hitStroke } from './boardGeometry';
import type { MainBoardSource, SessionProjection } from '@colearnia/contracts';
import { attachLocalBoard } from './localBoard';
import { useMainBoard } from './useMainBoard';
import type { MainBoardTransport } from './useMainBoard';
import type { StageVideoContentRect } from '../room/stageVideoContentRect';
import { boardTime } from './boardClock';
import { containVideoRect } from '../room/stageVideoContentRect';
import { BoardFrameCaptureError, captureBoardFrame } from './captureBoardFrame';
import type { BoardFrameCaptureLimits } from './captureBoardFrame';
import { BoardPanelContext } from './boardPanelContext';
import './boardControls.css';
import { BoardClearButton } from './BoardClearButton';
import { BoardCaptureContext } from './boardCaptureContext';
import { captureBoardImage } from './captureBoardImage';

export type MainBoardView = {
  transport: MainBoardTransport;
  source: MainBoardSource | undefined;
  projection: SessionProjection;
  canDraw: boolean;
  canClear?: boolean;
};

export function MainBoardDrawingLayer({
  rect,
  ready,
  transport,
  source,
  projection,
  canDraw,
  canClear = canDraw,
  video,
  stream,
  onFrozenChange,
}: MainBoardView & {
  rect: StageVideoContentRect | null;
  ready: boolean;
  video?: RefObject<HTMLVideoElement | null>;
  stream?: MediaStream | undefined;
  onFrozenChange?: ((frozen: boolean) => void) | undefined;
}) {
  const capture = useCallback(
    (limits: BoardFrameCaptureLimits, signal: AbortSignal, isCurrent: () => boolean) => {
      if (!video?.current || !stream)
        return Promise.reject(new BoardFrameCaptureError('VIDEO_NOT_READY'));
      return captureBoardFrame({ video: video.current, stream, limits, signal, isCurrent });
    },
    [video, stream],
  );
  const { state, actions } = useMainBoard(transport, source, projection, canDraw, capture);
  const bridge = useContext(BoardCaptureContext);
  const panel = useContext(BoardPanelContext);
  const frozenImage = useRef<HTMLImageElement>(null);
  const latestCapture = useRef({ state, source, projection, stream });
  useLayoutEffect(() => {
    latestCapture.current = { state, source, projection, stream };
  });
  useLayoutEffect(() => {
    if (!bridge) return;
    return bridge.register(async (signal) => {
      const initial = latestCapture.current;
      const snapshot = initial.state.snapshot;
      const element = snapshot?.frame ? frozenImage.current : video?.current;
      if (!snapshot || !element || initial.state.busy) throw new Error('VIDEO_NOT_READY');
      const identity = (value: typeof initial) =>
        JSON.stringify([
          value.projection.sessionId,
          value.projection.epoch,
          value.projection.policyRevision,
          value.projection.viewer,
          value.projection.hostParticipantId,
          value.state.snapshot?.context,
          value.state.snapshot?.frame?.frameId,
          ...(value.state.snapshot?.frame ? [] : [value.source]),
        ]);
      const key = identity(initial);
      const isCurrent = () =>
        identity(latestCapture.current) === key &&
        Boolean(latestCapture.current.projection.permissions.readBoard) &&
        (snapshot.frame
          ? frozenImage.current === element
          : video?.current === element &&
            element instanceof HTMLVideoElement &&
            element.srcObject === initial.stream &&
            latestCapture.current.stream === initial.stream);
      const frame = snapshot.frame;
      const width = frame?.width ?? (element as HTMLVideoElement).videoWidth;
      const height = frame?.height ?? (element as HTMLVideoElement).videoHeight;
      const strokes = snapshot.strokes.filter(
        (stroke) =>
          !stroke.expiresAt ||
          (initial.state.clock &&
            Date.parse(stroke.expiresAt) > boardTime(initial.state.clock, performance.now())),
      );
      const blob = await captureBoardImage({
        source: element,
        width,
        height,
        strokes,
        signal,
        isCurrent,
      });
      return {
        file: new File([blob], 'board.png', { type: blob.type }),
        board: snapshot.context,
        frameId: frame?.frameId ?? null,
        isCurrent,
      };
    });
  }, [bridge, video]);
  const root = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const frame = state.snapshot?.frame;
  useLayoutEffect(() => {
    if (!root.current || !frame) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize(entry.contentRect);
    });
    observer.observe(root.current);
    return () => observer.disconnect();
  }, [frame]);
  const frozen = Boolean(frame);
  useLayoutEffect(() => {
    onFrozenChange?.(frozen);
  }, [frozen, onFrozenChange]);
  const displayReady = frozen ? Boolean(state.frameUrl) : ready;
  const group = projection.viewer.scope.type === 'GROUP';
  const ownsIntent =
    state.snapshot?.intent?.owner.participantId === projection.viewer.participantId;
  const canFreeze = Boolean(
    group && projection.permissions.freezeBoard && transport.requestFreeze && transport.frames,
  );
  useLayoutEffect(
    () =>
      panel?.expose({
        hasSource: Boolean(source),
        connected: Boolean(state.snapshot),
        frozen,
        loadingFrame: frozen && !state.frameUrl,
        frameError: state.frameError,
        pending: Boolean(state.snapshot?.intent),
        busy: state.busy ?? false,
        status: state.status,
        ...(canFreeze &&
          ready &&
          state.snapshot &&
          !frozen && { begin: () => actions.current?.begin() }),
        ...(canFreeze && ownsIntent && { cancel: () => actions.current?.cancel() }),
        ...(canFreeze && frozen && { resume: () => actions.current?.resume() }),
        ...(frozen && { reloadFrame: () => actions.current?.reloadFrame() }),
      }),
    [panel, actions, source, state, frozen, ready, canFreeze, ownsIntent],
  );
  const contentRect = frame
    ? containVideoRect(size.width, size.height, frame.width, frame.height)
    : rect;
  const canvas = useRef<HTMLCanvasElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  const renderer = useRef<ReturnType<typeof attachLocalBoard>>(undefined);
  const [tool, setTool] = useState<'pen' | 'eraser'>();
  const [temporary, setTemporary] = useState(false);
  const toolbarOptions = useRef({
    tool,
    temporary,
    strokes: state.snapshot?.strokes,
    actor: projection.viewer.participantId,
    clock: state.clock,
  });
  useLayoutEffect(() => {
    toolbarOptions.current = {
      tool,
      temporary: !group && temporary,
      strokes: state.snapshot?.strokes,
      actor: projection.viewer.participantId,
      clock: state.clock,
    };
  });
  const [color, setColor] = useState('#ff4655');
  const [width, setWidth] = useState(0.008);
  const [renderStatus, setRenderStatus] = useState<'ready' | 'full' | 'error'>('ready');
  const [clock, setClock] = useState(() => performance.now());
  const brush = useRef({ color, width });
  const enabled = Boolean(
    canDraw && tool && contentRect && state.snapshot && !state.busy && renderStatus !== 'error',
  );
  useLayoutEffect(() => {
    brush.current = { color, width };
  }, [color, width]);

  useLayoutEffect(() => {
    if (!canvas.current) return;
    const current = attachLocalBoard(canvas.current, setRenderStatus, {
      brush: () => brush.current,
      commit: (stroke) => actions.current?.commit(stroke, toolbarOptions.current.temporary),
      preview: (stroke) => actions.current?.preview(stroke),
      erase: (point, width, height) => {
        const { tool, strokes, actor, clock } = toolbarOptions.current;
        if (tool !== 'eraser') return false;
        const hit = strokes?.findLast(
          (stroke) =>
            stroke.authorId === actor &&
            (!stroke.expiresAt ||
              (clock && Date.parse(stroke.expiresAt) > boardTime(clock, performance.now()))) &&
            hitStroke(point, stroke, width, height),
        );
        if (hit) actions.current?.erase(hit.id);
        return true;
      },
    });
    renderer.current = current;
    return () => {
      renderer.current = undefined;
      current?.dispose();
    };
  }, [actions]);
  useLayoutEffect(() => {
    const acknowledged =
      state.snapshot?.strokes.filter(
        (stroke) =>
          !stroke.expiresAt ||
          (state.clock && Date.parse(stroke.expiresAt) > boardTime(state.clock, performance.now())),
      ) ?? [];
    renderer.current?.project(
      state.pendingStroke ? [...acknowledged, state.pendingStroke] : acknowledged,
      state.preview,
    );
  }, [state.snapshot, state.pendingStroke, state.preview, state.clock, clock]);
  useLayoutEffect(() => {
    if (!state.clock) return;
    const now = boardTime(state.clock, performance.now());
    let next = Infinity;
    for (const stroke of state.snapshot?.strokes ?? []) {
      if (!stroke.expiresAt) continue;
      const expiry = Date.parse(stroke.expiresAt);
      if (expiry > now) next = Math.min(next, expiry);
    }
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => setClock(performance.now()), Math.max(1, next - now + 1));
    return () => clearTimeout(timer);
  }, [state.clock, state.snapshot, clock]);
  const contextKey = state.snapshot?.context.boardId;
  useLayoutEffect(() => {
    renderer.current?.enable(false);
  }, [contextKey]);
  useLayoutEffect(
    () => renderer.current?.enable(enabled && displayReady),
    [enabled, displayReady, contextKey],
  );

  return (
    <div
      ref={root}
      className={`pointer-events-none absolute inset-0 ${frozen ? 'bg-slate-950' : ''}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && enabled) {
          event.stopPropagation();
          setTool(undefined);
          control.current?.focus();
        }
      }}
    >
      {frozen && state.frameUrl && (
        <img
          ref={frozenImage}
          alt="Hình đã tạm dừng của nhóm"
          src={state.frameUrl}
          className="absolute z-0"
          draggable={false}
          style={
            contentRect
              ? {
                  left: contentRect.x,
                  top: contentRect.y,
                  width: contentRect.width,
                  height: contentRect.height,
                }
              : { width: 0, height: 0 }
          }
        />
      )}
      {!displayReady && (
        <span role="status" className="absolute left-2 top-2 text-xs text-white">
          {frozen
            ? state.frameError
              ? state.frameError
              : 'Đang tải hình của nhóm…'
            : 'Chưa có nguồn chia sẻ sẵn sàng.'}
        </span>
      )}
      <canvas
        ref={canvas}
        aria-hidden="true"
        data-main-board-sequence={state.snapshot?.sequence}
        data-board-frame-id={frame?.frameId}
        className={`absolute z-10 ${displayReady && enabled ? 'pointer-events-auto touch-none cursor-crosshair' : 'pointer-events-none'} ${displayReady ? '' : 'opacity-0'}`}
        style={
          contentRect
            ? {
                left: contentRect.x,
                top: contentRect.y,
                width: contentRect.width,
                height: contentRect.height,
              }
            : { width: 0, height: 0 }
        }
      />
      {(ready || frozen) && canDraw && (
        <div className="live-board-toolbar">
          <button
            ref={control}
            type="button"
            aria-pressed={tool === 'pen'}
            disabled={!state.snapshot || renderStatus === 'error'}
            className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
            onClick={() => setTool((active) => (active === 'pen' ? undefined : 'pen'))}
          >
            Vẽ trên màn hình
          </button>
          <button
            type="button"
            aria-pressed={tool === 'eraser'}
            disabled={!displayReady || state.busy || !state.snapshot}
            onClick={() => setTool((active) => (active === 'eraser' ? undefined : 'eraser'))}
            title="Tẩy nét của bạn"
          >
            Tẩy nét
          </button>
          {tool === 'pen' && (
            <div className="live-board-options">
              <input
                aria-label="Màu nét vẽ"
                type="color"
                value={color}
                className="size-7"
                onChange={(event) => setColor(event.currentTarget.value)}
              />
              <select
                aria-label="Độ rộng nét vẽ"
                value={width}
                className="rounded bg-slate-950 px-1"
                onChange={(event) => setWidth(Number(event.currentTarget.value))}
              >
                <option value={0.004}>Mảnh</option>
                <option value={0.008}>Vừa</option>
                <option value={0.016}>Đậm</option>
              </select>
              {!group && (
                <button
                  type="button"
                  aria-pressed={temporary}
                  onClick={() => setTemporary((value) => !value)}
                >
                  Nét tạm
                </button>
              )}
            </div>
          )}
          <button
            type="button"
            disabled={!state.snapshot || state.busy}
            className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
            onClick={() => actions.current?.undo()}
          >
            Hoàn tác
          </button>
          <BoardClearButton
            context={JSON.stringify([
              contextKey,
              state.snapshot?.context.contextVersion,
              state.snapshot?.version,
              frame?.frameId,
              projection.policyRevision,
            ])}
            disabled={
              !(frozen
                ? frame?.ownerParticipantId === projection.viewer.participantId ||
                  projection.viewer.role === 'HOST'
                : canClear) ||
              !state.snapshot?.strokes.length ||
              Boolean(state.busy)
            }
            onClear={() => actions.current?.clear()}
          />
          {canFreeze && (
            <>
              <button
                type="button"
                className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
                disabled={
                  !ready ||
                  !state.snapshot ||
                  state.busy ||
                  Boolean(state.snapshot.intent) ||
                  frozen
                }
                onClick={() => actions.current?.begin()}
              >
                Tạm dừng hình của nhóm
              </button>
              {state.snapshot?.intent && (
                <span role="status" className="self-center px-2">
                  Đang giữ chỗ; hình vẫn trực tiếp.
                </span>
              )}
              {state.snapshot?.intent?.owner.participantId === projection.viewer.participantId && (
                <button
                  type="button"
                  className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
                  disabled={state.busy}
                  onClick={() => actions.current?.cancel()}
                >
                  Hủy giữ chỗ
                </button>
              )}
            </>
          )}
          {(renderStatus === 'error' || state.status) && (
            <span role="status" className="self-center px-2">
              {renderStatus === 'error' ? 'Không thể mở vùng vẽ.' : state.status}
            </span>
          )}
          {frozen && (
            <>
              <span role="status">Hình đã tạm dừng · Âm thanh trực tiếp</span>
              {state.frameError && (
                <button type="button" onClick={() => actions.current?.reloadFrame()}>
                  Tải lại hình
                </button>
              )}
              <button type="button" disabled={state.busy} onClick={() => actions.current?.resume()}>
                Cho nhóm trở lại trực tiếp
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
