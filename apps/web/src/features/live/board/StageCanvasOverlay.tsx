import { useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { observeStageVideoContentRect } from '../room/stageVideoContentRect';
import type { StageVideoContentRect } from '../room/stageVideoContentRect';
import { attachLocalBoard } from './localBoard';
import { MainBoardDrawingLayer } from './MainBoardDrawingLayer';
import type { MainBoardView } from './MainBoardDrawingLayer';

export function StageCanvasOverlay({
  video,
  stream,
  board,
  onFrozenChange,
}: {
  video: RefObject<HTMLVideoElement | null>;
  stream: MediaStream | undefined;
  board?: MainBoardView | undefined;
  onFrozenChange?: ((frozen: boolean) => void) | undefined;
}) {
  const [rect, setRect] = useState<StageVideoContentRect | null>(null);
  const [readyStream, setReadyStream] = useState<MediaStream>();

  const hasBoard = Boolean(board);
  useLayoutEffect(() => {
    const element = video.current;
    const track = stream?.getVideoTracks()[0];
    if (!element || !stream || !track) return;
    const update = () => {
      setReadyStream(
        element.srcObject === stream &&
          element.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
          element.videoWidth > 0 &&
          element.videoHeight > 0 &&
          !track.muted &&
          track.readyState === 'live'
          ? stream
          : undefined,
      );
    };
    const reset = () => setReadyStream(undefined);
    const unobserve = observeStageVideoContentRect(element, (next) => {
      if (next || !hasBoard) setRect(next);
    });
    const videoEvents = ['loadeddata', 'playing', 'resize'];
    for (const event of videoEvents) element.addEventListener(event, update);
    element.addEventListener('emptied', reset);
    track.addEventListener('mute', reset);
    track.addEventListener('unmute', update);
    track.addEventListener('ended', reset);
    update();
    return () => {
      unobserve();
      for (const event of videoEvents) element.removeEventListener(event, update);
      element.removeEventListener('emptied', reset);
      track.removeEventListener('mute', reset);
      track.removeEventListener('unmute', update);
      track.removeEventListener('ended', reset);
    };
  }, [video, stream, hasBoard]);

  const ready = Boolean(stream && readyStream === stream);
  if (board)
    return (
      <MainBoardDrawingLayer
        rect={rect}
        ready={ready}
        video={video}
        stream={stream}
        onFrozenChange={onFrozenChange}
        {...board}
      />
    );

  return ready ? (
    <LocalDrawingLayer rect={rect} />
  ) : (
    <span className="sr-only" role="status">
      Đang chờ hình ảnh để vẽ.
    </span>
  );
}

function LocalDrawingLayer({ rect }: { rect: StageVideoContentRect | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawingButton = useRef<HTMLButtonElement>(null);
  const board = useRef<ReturnType<typeof attachLocalBoard>>(undefined);
  const [drawing, setDrawing] = useState(false);
  const [status, setStatus] = useState<'ready' | 'full' | 'error'>('ready');
  const usable = !!rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite);
  const enabled = drawing && usable && status !== 'error';

  useLayoutEffect(() => {
    const local = attachLocalBoard(canvas.current!, setStatus);
    board.current = local;
    return () => {
      local?.dispose();
      board.current = undefined;
    };
  }, []);

  useLayoutEffect(() => {
    board.current?.enable(enabled);
  }, [enabled]);

  return (
    <div
      className="pointer-events-none absolute inset-0"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && drawing) {
          event.stopPropagation();
          setDrawing(false);
          drawingButton.current?.focus();
        }
      }}
    >
      <canvas
        ref={canvas}
        aria-hidden="true"
        className={`absolute z-10 ${enabled ? 'pointer-events-auto touch-none cursor-crosshair' : 'pointer-events-none'}`}
        style={
          usable
            ? { left: rect.x, top: rect.y, width: rect.width, height: rect.height }
            : { width: 0, height: 0 }
        }
      />
      <div className="pointer-events-auto absolute top-2 right-2 z-20 flex flex-wrap gap-1 rounded-lg bg-slate-950/90 p-1 text-xs text-white">
        <button
          type="button"
          ref={drawingButton}
          className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
          aria-pressed={enabled}
          disabled={!usable || status === 'error'}
          onClick={() => setDrawing((current) => !current)}
        >
          Vẽ trên máy này
        </button>
        <button
          type="button"
          className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
          disabled={!usable || status === 'error'}
          onClick={() => {
            if (window.confirm('Xóa toàn bộ nét vẽ trên máy này?')) board.current?.clear();
          }}
        >
          Xóa nét vẽ
        </button>
        {status !== 'ready' && (
          <span role="status" className="self-center px-2">
            {status === 'full' ? 'Đã đạt giới hạn nét vẽ.' : 'Không thể mở vùng vẽ.'}
          </span>
        )}
      </div>
    </div>
  );
}
