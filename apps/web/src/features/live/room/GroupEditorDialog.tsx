import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';

export function GroupEditorDialog({
  title,
  children,
  disabled = false,
  completed = false,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  disabled?: boolean;
  completed?: boolean;
  wide?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useId();
  useEffect(() => {
    if (completed && dialog.current?.open) dialog.current.close();
  }, [completed]);
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="group-editor-trigger"
        disabled={disabled}
        aria-haspopup="dialog"
        onClick={() => dialog.current?.showModal()}
      >
        <WorkspaceIcon name="plus" />
        {title}
      </button>
      <dialog
        ref={dialog}
        className={wide ? 'meeting-group-dialog meeting-group-dialog-wide' : 'meeting-group-dialog'}
        aria-labelledby={heading}
        onClose={() => trigger.current?.focus()}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const box = event.currentTarget.getBoundingClientRect();
          if (
            event.clientX < box.left ||
            event.clientX > box.right ||
            event.clientY < box.top ||
            event.clientY > box.bottom
          )
            event.currentTarget.close();
        }}
      >
        <header>
          <h3 id={heading}>{title}</h3>
          <button
            type="button"
            aria-label={'Đóng ' + title.toLocaleLowerCase('vi')}
            onClick={() => dialog.current?.close()}
          >
            <WorkspaceIcon name="close" />
          </button>
        </header>
        <div className="meeting-group-dialog-body">{children}</div>
        <footer>
          <button type="button" onClick={() => dialog.current?.close()}>
            Xong
          </button>
        </footer>
      </dialog>
    </>
  );
}
