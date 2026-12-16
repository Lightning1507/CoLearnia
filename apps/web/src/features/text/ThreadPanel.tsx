// Lucian UX/UI Prompt #101 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#101
import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

export function ThreadPanel({
  children,
  onClose,
  preferredWidth,
  onWidthChange,
}: {
  children: ReactNode;
  onClose: () => void;
  preferredWidth?: number;
  onWidthChange?: (width: number) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const [available, setAvailable] = useState(1000);
  const [localWidth, setLocalWidth] = useState(380);
  const preferred = preferredWidth ?? localWidth;
  const setPreferred = onWidthChange ?? setLocalWidth;
  const help = useId();
  const panelId = useId();
  const max = Math.max(260, Math.min(680, available - 320));
  const min = Math.min(280, max);
  const width = Math.max(min, Math.min(max, preferred));
  useLayoutEffect(() => {
    const parent = panel.current?.parentElement;
    if (!parent) return;
    const update = () => setAvailable(parent.getBoundingClientRect().width);
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    update();
    return () => observer.disconnect();
  }, []);
  return (
    <section
      ref={panel}
      id={panelId}
      className="text-thread-panel ux u101"
      style={{ flexBasis: width }}
      aria-label="Thảo luận trong thread"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <button
        type="button"
        className="text-thread-resizer sep"
        role="separator"
        aria-label="Độ rộng thread"
        aria-orientation="vertical"
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={Math.round(width)}
        aria-valuetext={`${Math.round(width)} pixel`}
        aria-describedby={help}
        aria-controls={panelId}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            const rect = panel.current?.parentElement?.getBoundingClientRect();
            if (rect) setPreferred(Math.max(min, Math.min(max, rect.right - event.clientX)));
          }
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onPointerCancel={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onDoubleClick={() => setPreferred(380)}
        onKeyDown={(event) => {
          if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) {
            event.preventDefault();
            event.stopPropagation();
            setPreferred(
              event.key === 'Escape'
                ? 380
                : event.key === 'Home'
                  ? min
                  : event.key === 'End'
                    ? max
                    : Math.max(min, Math.min(max, width + (event.key === 'ArrowLeft' ? 24 : -24))),
            );
          }
        }}
      >
        <span aria-hidden="true">⋮</span>
      </button>
      <span id={help} className="sr-only">
        Kéo để đổi độ rộng. Phím trái mở rộng, phím phải thu gọn, Home/End tới giới hạn, Escape hoặc
        nhấp đúp để đặt lại.
      </span>
      {children}
    </section>
  );
}
