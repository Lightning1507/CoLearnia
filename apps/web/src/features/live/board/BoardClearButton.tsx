import { useId, useLayoutEffect, useRef, useState } from 'react';
import { useWorkspaceTheme } from '../../workspaces/workspace-appearance';

export function BoardClearButton({
  context,
  disabled,
  local = false,
  onClear,
}: {
  context: string;
  disabled: boolean;
  local?: boolean;
  onClear(): void;
}) {
  const { theme } = useWorkspaceTheme();
  const title = useId();
  const description = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [confirmation, setConfirmation] = useState<string | null>(null);
  if (confirmation !== null && (disabled || confirmation !== context)) {
    setConfirmation(null);
  }
  const open = confirmation === context && !disabled;

  useLayoutEffect(() => {
    if (!open || !dialog.current) return;
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, [open]);

  return (
    <>
      <button
        type="button"
        className="rounded px-2 py-1 hover:bg-white/20 disabled:opacity-50"
        disabled={disabled}
        aria-haspopup="dialog"
        onClick={() => setConfirmation(context)}
      >
        {local ? 'Xóa nét vẽ' : 'Xóa hết'}
      </button>
      <dialog
        ref={dialog}
        className="live-v11 meeting-departure pointer-events-auto text-sm"
        data-workspace-theme={theme}
        aria-labelledby={title}
        aria-describedby={description}
        onKeyDown={(event) => {
          if (event.key === 'Escape') event.stopPropagation();
        }}
        onCancel={(event) => {
          event.preventDefault();
          setConfirmation(null);
        }}
      >
        <h2 id={title}>Xóa toàn bộ nét vẽ?</h2>
        <p id={description}>
          {local
            ? 'Thao tác này sẽ xóa các nét bạn đã vẽ trên máy này.'
            : 'Thao tác này sẽ xóa toàn bộ nét vẽ trên bảng hiện tại.'}
        </p>
        <div>
          <button
            type="button"
            autoFocus
            className="auth-secondary"
            onClick={() => setConfirmation(null)}
          >
            Hủy
          </button>
          <button
            type="button"
            className="auth-secondary meeting-confirm-leave"
            disabled={!open}
            onClick={() => {
              setConfirmation(null);
              if (open) onClear();
            }}
          >
            Xóa hết
          </button>
        </div>
      </dialog>
    </>
  );
}
