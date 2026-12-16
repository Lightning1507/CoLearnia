// Lucian UX/UI Prompt #437 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#437
import { useEffect, useId, useRef, useState } from 'react';
import { WorkspaceIcon } from '../workspaces/WorkspaceIcon';

export function ThreadReplyAction({
  label,
  onReply,
}: {
  label: string;
  onReply: (opener: HTMLButtonElement) => void;
}) {
  const id = useId();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [show, setShow] = useState(false);
  const hide = () => {
    clearTimeout(timer.current);
    setShow(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <div className="ux u437 text-message-actions">
      <div className="u437-bar" role="group" aria-label="Thao tác tin nhắn">
        <button
          type="button"
          className="u437-b"
          aria-label={label}
          aria-describedby={show ? id : undefined}
          onPointerEnter={(event) => {
            if (event.pointerType !== 'touch') timer.current = setTimeout(() => setShow(true), 400);
          }}
          onPointerLeave={hide}
          onFocus={() => setShow(true)}
          onBlur={hide}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              hide();
            }
          }}
          onClick={(event) => {
            hide();
            onReply(event.currentTarget);
          }}
        >
          <WorkspaceIcon name="chat" />
        </button>
      </div>
      <div className={`u437-tip${show ? ' is-on' : ''}`} role="tooltip" id={id} hidden={!show}>
        <div className="u437-in">
          Trả lời trong thread
          <i className="u437-ar" />
        </div>
      </div>
    </div>
  );
}
