import { useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { mainBoardLimits } from '@colearnia/contracts';
import type { MainBoardSource, SessionProjection } from '@colearnia/contracts';
import { attachLocalBoard } from './localBoard';
import { useMainBoard } from './useMainBoard';
import type { MainBoardTransport } from './useMainBoard';
import type { StageVideoContentRect } from '../room/stageVideoContentRect';
import { boardTime } from './boardClock';
import { containVideoRect } from '../room/stageVideoContentRect';
import { captureBoardFrame } from './captureBoardFrame';
import type { BoardFrameCaptureLimits } from './captureBoardFrame';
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
      if (!video?.current || !stream) return Promise.reject(new Error('VIDEO_NOT_READY'));
      return captureBoardFrame({ video: video.current, stream, limits, signal, isCurrent });
    },
    [video, stream],
  );
  const { state, actions } = useMainBoard(transport, source, projection, canDraw, capture);
  const bridge = useContext(BoardCaptureContext);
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
  const contentRect = frame
    ? containVideoRect(size.width, size.height, frame.width, frame.height)
    : rect;
  const canvas = useRef<HTMLCanvasElement>(null);
  const control = useRef<HTMLButtonElement>(null);
  const renderer = useRef<ReturnType<typeof attachLocalBoard>>(undefined);
  const [drawing, setDrawing] = useState(false);
  const [color, setColor] = useState('#ff4655');
  const [width, setWidth] = useState(0.008);
  const [renderStatus, setRenderStatus] = useState<'ready' | 'full' | 'error'>('ready');
  const [clock, setClock] = useState(() => performance.now());
  const brush = useRef({ color, width });
  const enabled = Boolean(
    canDraw && drawing && contentRect && state.snapshot && !state.busy && renderStatus !== 'error',
  );
  useLayoutEffect(() => {
    brush.current = { color, width };
  }, [color, width]);

  useLayoutEffect(() => {
    if (!canvas.current) return;
    const current = attachLocalBoard(canvas.current, setRenderStatus, {
      brush: () => brush.current,
      commit: (stroke) => actions.current?.commit(stroke),
      preview: (stroke) => {
        const count = Math.min(stroke.points.length, mainBoardLimits.previewPoints);
        const points =
          count < 2
            ? stroke.points
            : Array.from(
                { length: count },
                (_, index) =>
                  stroke.points[Math.round((index * (stroke.points.length - 1)) / (count - 1))]!,
              );
        actions.current?.preview({ ...stroke, points });
      },
    });
    renderer.current = current;
    return () => {
      renderer.current = undefined;
      current?.dispose();
    };
  }, [actions]);
  useLayoutEffect(() => {
    renderer.current?.project(
      state.snapshot?.strokes.filter(
        (stroke) =>
          !stroke.expiresAt ||
          (state.clock && Date.parse(stroke.expiresAt) > boardTime(state.clock, performance.now())),
      ) ?? [],
      state.preview,
    );
  }, [state.snapshot, state.preview, state.clock, clock]);
  useLayoutEffect(() => {
    if (projection.viewer.scope.type !== 'GROUP') return;
    const timer = setInterval(() => setClock(performance.now()), 100);
    return () => clearInterval(timer);
  }, [projection.viewer.scope.type]);
  useLayoutEffect(
    () => renderer.current?.enable(enabled && displayReady, enabled && !displayReady),
    [enabled, displayReady],
  );

  return (
    <div
      ref={root}
      className="pointer-events-none absolute inset-0"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && enabled) {
          event.stopPropagation();
          setDrawing(false);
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
              ? 'Không tải được frame. Hãy thử lại.'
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
        <div className="pointer-events-auto absolute right-2 top-2 z-20 flex flex-wrap gap-1 rounded-lg bg-slate-950/90 p-1 text-xs text-white">
          <button
            ref={control}
            type="button"
            aria-pressed={drawing && Boolean(state.snapshot)}
            disabled={!state.snapshot || renderStatus === 'error'}
            className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
            onClick={() => setDrawing((on) => !on)}
          >
            Vẽ trên màn hình
          </button>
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
          <button
            type="button"
            disabled={!state.snapshot || state.busy}
            className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
            onClick={() => actions.current?.undo()}
          >
            Hoàn tác nét của tôi
          </button>
          <button
            type="button"
            disabled={
              !(frozen
                ? frame?.ownerParticipantId === projection.viewer.participantId ||
                  projection.viewer.role === 'HOST'
                : canClear) ||
              !state.snapshot?.strokes.length ||
              state.busy
            }
            className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
            onClick={() => {
              const clear = actions.current?.clear;
              if (clear && window.confirm('Xóa toàn bộ nét vẽ trên màn hình này?')) clear();
            }}
          >
            Xóa nét vẽ
          </button>
          {projection.viewer.scope.type === 'GROUP' &&
            projection.permissions.freezeBoard &&
            transport.requestFreeze && (
              <>
                <button
                  type="button"
                  className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
                  disabled={
                    !state.snapshot || state.busy || Boolean(state.snapshot.intent) || frozen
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
                {state.snapshot?.intent?.owner.participantId ===
                  projection.viewer.participantId && (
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
