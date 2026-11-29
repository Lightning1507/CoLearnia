import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useBlocker } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { MainCall } from './runtime/mainCall';
import { useWorkspaceTheme } from '../workspaces/workspace-appearance';

function workspaceId(path: string) {
  return /^\/workspaces\/([a-f0-9]{24})(?:\/|$)/i.exec(path)?.[1]?.toLowerCase();
}

export function WorkspaceDepartureGuard({ call }: { call: MainCall }) {
  const state = useSyncExternalStore(call.subscribe, call.getSnapshot, call.getSnapshot);
  const client = useQueryClient();
  const { theme } = useWorkspaceTheme();
  const dialog = useRef<HTMLDialogElement>(null);
  const [previousTarget, setPreviousTarget] = useState(state.target);
  if (state.target && state.target !== previousTarget) setPreviousTarget(state.target);
  const [confirmedContext, setConfirmedContext] = useState('');
  const blocker = useBlocker(({ nextLocation }) => {
    const current = call.getSnapshot();
    const next = workspaceId(nextLocation.pathname);
    return Boolean(
      next &&
      current.target &&
      next !== current.target.workspaceId.toLowerCase() &&
      current.phase !== 'idle' &&
      current.phase !== 'transferred' &&
      !current.cleanupPending,
    );
  });
  const context = JSON.stringify([
    state.target,
    state.phase === 'joining',
    state.projection?.epoch,
    state.projection?.viewer.callGeneration,
    state.projection?.viewer.role,
  ]);
  const blocked = blocker.state === 'blocked';
  const [wasBlocked, setWasBlocked] = useState(false);
  if (blocked !== wasBlocked) {
    setWasBlocked(blocked);
    if (blocked) setConfirmedContext(context);
  }
  useEffect(() => {
    if (!blocked) return;
    const element = dialog.current;
    const origin = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus();
    };
  }, [blocked]);
  if (!blocked) return null;
  const target = state.target ?? previousTarget;
  const destination = workspaceId(blocker.location.pathname)!;
  function name(id: string) {
    for (const query of client.getQueryCache().findAll({ queryKey: ['workspaces'] })) {
      const data = query.state.data as
        | {
            id?: string;
            name?: string;
            workspace?: { id: string; name: string };
            pages?: { items: { id: string; name: string }[] }[];
          }
        | undefined;
      const match =
        data?.id === id && typeof data.name === 'string'
          ? data
          : data?.workspace?.id === id
            ? data.workspace
            : data?.pages?.flatMap((page) => page.items).find((row) => row.id === id);
      if (match) return match.name;
    }
    return id;
  }
  const host = state.projection?.viewer.role === 'HOST';
  const unknown = call.canResume() && !state.projection;
  const changed = confirmedContext !== context;
  return (
    <dialog
      ref={dialog}
      className="live-v11 meeting-departure"
      data-workspace-theme={theme}
      aria-labelledby="workspace-departure-title"
      onCancel={(event) => {
        event.preventDefault();
        blocker.reset();
      }}
    >
      <h2 id="workspace-departure-title">Chuyển Workspace?</h2>
      <p>
        Đang mở phòng {target?.channelName} trong Workspace {target && name(target.workspaceId)}.
      </p>
      <p>Đích đến: Workspace {name(destination)}.</p>
      <p>
        {host
          ? 'Rời phòng sẽ kết thúc phiên cho mọi người.'
          : call.canResume()
            ? 'Bạn sẽ rời cuộc gọi. Những người khác tiếp tục học.'
            : state.phase === 'joining' || state.cleanupPending
              ? 'Yêu cầu tham gia đang được xác nhận. Hệ thống sẽ đối soát rồi rời phòng; nếu bạn là host, phiên sẽ kết thúc cho mọi người.'
              : 'Hủy bước chuẩn bị và tắt thiết bị xem trước.'}
      </p>
      {unknown && <p role="status">Đang xác nhận vai trò trong cuộc gọi. Hãy chờ kết nối lại.</p>}
      {changed && (
        <p role="status">Trạng thái cuộc gọi đã thay đổi. Hãy đọc lại thông tin và xác nhận lại.</p>
      )}
      <div>
        <button type="button" autoFocus className="auth-secondary" onClick={() => blocker.reset()}>
          Ở lại
        </button>
        <button
          type="button"
          className="auth-secondary meeting-confirm-leave"
          disabled={unknown}
          onClick={() => {
            if (changed) {
              setConfirmedContext(context);
              return;
            }
            if (call.getSnapshot() !== state) return;
            call.departForNavigation();
            blocker.proceed();
          }}
        >
          {changed ? 'Đã đọc thông tin mới' : host ? 'Kết thúc phiên và chuyển' : 'Rời và chuyển'}
        </button>
      </div>
    </dialog>
  );
}
