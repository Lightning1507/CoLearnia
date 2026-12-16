import { useEffect, useId, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AuthenticatedData,
  MemberMutation,
  MemberRoleMutation,
  MemberOperation,
  MemberSummary,
} from '@colearnia/contracts';
import { memberApi } from './member-api';
import { WorkspaceApiError } from './workspace-api';
import { authApi, sessionKey } from '../auth/session';
import './workspace-members.css';
import { WorkspaceIcon } from './WorkspaceIcon';

type Attempt = {
  userId: string;
  name: string;
  input: MemberMutation | MemberRoleMutation;
  expiresAt: string;
};
const roles = { OWNER: 'Chủ Workspace', ADMIN: 'Quản trị viên', MEMBER: 'Thành viên' };
export function WorkspaceMembers({
  workspaceId,
  workspaceName,
  userId,
  expiresAt,
  onAccessLost,
}: {
  workspaceId: string;
  workspaceName: string;
  userId: string;
  expiresAt: string;
  onAccessLost: () => void;
}) {
  const client = useQueryClient();
  const key = ['workspaces', userId, 'members', workspaceId, expiresAt] as const;
  const attemptKey = [...key, 'operation'] as const;
  const [attempt, setAttempt] = useState<Attempt | null>(
    () => client.getQueryData<Attempt>(attemptKey) ?? null,
  );
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const sending = useRef(false);
  const accessReported = useRef(false);
  const reads = useRef({ operationId: '', count: 0 });
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const [confirm, setConfirm] = useState<{ member: MemberSummary; role?: 'ADMIN' | 'MEMBER' }>();
  const title = useId();
  const data = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => memberApi.list(workspaceId, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    gcTime: 0,
    refetchInterval: 15_000,
  });
  const items = [
    ...new Map(
      (data.data?.pages ?? [])
        .flatMap((page) => page.items)
        .map((member) => [member.membershipId, member]),
    ).values(),
  ];
  const unavailable =
    data.error instanceof WorkspaceApiError && [401, 403, 404].includes(data.error.status);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (unavailable && !accessReported.current) {
      accessReported.current = true;
      onAccessLost();
    }
    if (!unavailable) accessReported.current = false;
  }, [unavailable, onAccessLost]);
  function save(value: Attempt | null) {
    client.setQueryData(attemptKey, value);
    if (active.current) setAttempt(value);
  }
  function current() {
    const session = client.getQueryData<AuthenticatedData | null>(sessionKey);
    return session?.user.id === userId &&
      session.expiresAt === expiresAt &&
      Date.parse(expiresAt) > Date.now()
      ? session
      : null;
  }
  function result(value: MemberOperation) {
    if (!active.current || !current()) return;
    if (value.status === 'completed') {
      save(null);
      setNotice(
        value.cleanupPending
          ? 'Thay đổi đã xác nhận; máy chủ đang dọn tài nguyên còn lại.'
          : 'Đã cập nhật thành viên.',
      );
      void client.invalidateQueries({ queryKey: ['workspaces', userId] });
      void client.invalidateQueries({ queryKey: ['channels', userId] });
    } else
      setNotice(
        'Đang xử lý thu quyền. Bạn có thể kiểm tra lại kết quả; chưa cần gửi thao tác mới.',
      );
  }
  async function readBack(value: Attempt) {
    if (sending.current || !current()) return;
    sending.current = true;
    setBusy(true);
    try {
      result(
        await memberApi.operation(
          workspaceId,
          value.input.operationId,
          new AbortController().signal,
        ),
      );
    } catch (error) {
      if (active.current && current())
        setNotice(
          error instanceof WorkspaceApiError && error.status === 404
            ? 'Chưa tìm thấy kết quả. Bạn có thể gửi lại đúng yêu cầu cũ; không tự tạo thao tác mới.'
            : 'Chưa xác nhận được kết quả hoặc quyền đã thay đổi. Hãy kiểm tra lại.',
        );
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }
  useEffect(() => {
    if (!attempt) return;
    // Bounded automatic reads only; accepted server work continues independently.
    if (reads.current.operationId !== attempt.input.operationId)
      reads.current = { operationId: attempt.input.operationId, count: 0 };
    const timer = setInterval(() => {
      if (++reads.current.count <= 4) void readBack(attempt);
      else clearInterval(timer);
    }, 4000);
    return () => clearInterval(timer);
    // Stable operation identity; no mutation automatically replayed by this effect.
  });
  async function send(value: Attempt) {
    const session = current();
    if (!session || sending.current) return;
    sending.current = true;
    setBusy(true);
    save(value);
    try {
      result(
        await memberApi.mutate(
          workspaceId,
          value.userId,
          value.input,
          session.csrfToken,
          new AbortController().signal,
        ),
      );
    } catch (error) {
      if (!active.current || !current()) return;
      if (
        error instanceof WorkspaceApiError &&
        ([400, 401, 403, 409].includes(error.status) ||
          (error.status === 404 && error.code === 'NOT_FOUND'))
      ) {
        save(null);
        setNotice(
          error.status === 404
            ? 'Thành viên hoặc quyền truy cập đã thay đổi. Hãy kiểm tra danh sách hiện tại; không xác nhận yêu cầu cũ đã hoàn tất.'
            : error.status === 409
              ? 'Dữ liệu đã thay đổi. Hãy tải lại và xác nhận thao tác mới.'
              : 'Yêu cầu bị từ chối. Kiểm tra lại phiên và quyền hiện hành.',
        );
        if (error.code === 'CSRF_INVALID') {
          try {
            const refreshed = await authApi.me(new AbortController().signal);
            if (active.current && current()) {
              if (!refreshed) client.setQueryData(sessionKey, null);
              else if (refreshed.user.id === userId && refreshed.expiresAt === expiresAt)
                client.setQueryData(sessionKey, refreshed);
            }
          } catch {
            // A failed session check is unknown; keep the current session and
            // leave the rejected mutation stopped, without an unhandled rejection.
          }
        }
        // This submission was rejected, not a successful resolution of any earlier
        // ambiguous write. Refresh current targets before enabling another command.
        await data.refetch();
      } else setNotice('Chưa xác nhận được kết quả. Hãy kiểm tra kết quả trước khi gửi lại.');
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }
  function open(member: MemberSummary, button: HTMLButtonElement, role?: 'ADMIN' | 'MEMBER') {
    trigger.current = button;
    setConfirm({ member, ...(role && { role }) });
    dialog.current?.showModal();
  }
  return (
    <section className="ws-members" aria-label="Danh sách thành viên">
      <div className="ws-members-heading">
        <strong>Thành viên</strong>
        <button
          type="button"
          aria-label="Cập nhật thành viên"
          title="Cập nhật thành viên"
          onClick={() => void data.refetch()}
          disabled={data.isFetching}
        >
          <WorkspaceIcon name="refresh" />
        </button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {data.isPending && <p role="status">Đang tải thành viên…</p>}
      {data.isError && (
        <p role="alert">Chưa tải được danh sách hoặc bạn không còn quyền truy cập.</p>
      )}
      {!unavailable && (
        <>
          {!data.isPending && !data.isError && !items.length && (
            <p>Chưa có thành viên để hiển thị.</p>
          )}
          <ul>
            {items.map((member) => (
              <li key={member.membershipId}>
                <span className="ws-monogram ws-avatar" aria-hidden="true">
                  {Array.from(member.displayName)[0]}
                </span>
                <div className="ws-member-identity">
                  <strong>
                    {member.displayName}
                    {member.userId === userId ? ' · Bạn' : ''}
                  </strong>
                  <small>{roles[member.role]}</small>
                </div>
                {(member.canChangeRole || member.canRemove) && (
                  <details
                    className="ws-member-menu"
                    name={title}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') {
                        event.currentTarget.open = false;
                        event.currentTarget.querySelector('summary')?.focus();
                        event.stopPropagation();
                      }
                    }}
                  >
                    <summary
                      aria-label={'Quản lý ' + member.displayName}
                      title={'Quản lý ' + member.displayName}
                    >
                      <WorkspaceIcon name="more" />
                    </summary>
                    <div className="ws-member-menu-items">
                      {member.canChangeRole && (
                        <button
                          type="button"
                          aria-label={`${member.role === 'ADMIN' ? 'Chuyển thành thành viên' : 'Đặt làm quản trị viên'} · ${member.displayName}`}
                          disabled={Boolean(attempt) || busy || data.isError}
                          onClick={(event) =>
                            open(
                              member,
                              event.currentTarget,
                              member.role === 'ADMIN' ? 'MEMBER' : 'ADMIN',
                            )
                          }
                        >
                          {member.role === 'ADMIN'
                            ? 'Chuyển thành thành viên'
                            : 'Đặt làm quản trị viên'}
                        </button>
                      )}
                      {member.canRemove && (
                        <button
                          type="button"
                          className="ws-member-danger"
                          aria-label={`Xóa ${member.displayName} khỏi Workspace`}
                          disabled={Boolean(attempt) || busy || data.isError}
                          onClick={(event) => open(member, event.currentTarget)}
                        >
                          Xóa khỏi Workspace
                        </button>
                      )}
                    </div>
                  </details>
                )}
              </li>
            ))}
          </ul>
          {data.hasNextPage && (
            <button
              type="button"
              disabled={data.isFetchingNextPage}
              onClick={() => void data.fetchNextPage()}
            >
              Tải thêm thành viên
            </button>
          )}
        </>
      )}
      {attempt && (
        <div className="ws-member-pending">
          <p>Yêu cầu cho {attempt.name} chưa được xác nhận.</p>
          <button type="button" disabled={busy} onClick={() => void readBack(attempt)}>
            Kiểm tra kết quả
          </button>
          <button type="button" disabled={busy || unavailable} onClick={() => void send(attempt)}>
            Gửi lại đúng yêu cầu
          </button>
        </div>
      )}
      <dialog
        ref={dialog}
        className="ws-member-dialog"
        aria-labelledby={title}
        onClose={() => {
          setConfirm(undefined);
          trigger.current?.focus();
        }}
      >
        <h2 id={title}>
          {confirm?.role
            ? confirm.role === 'ADMIN'
              ? 'Đặt làm quản trị viên?'
              : 'Chuyển thành thành viên?'
            : 'Xóa khỏi Workspace?'}
        </h2>
        <p>
          {confirm?.member.displayName} · {workspaceName}
        </p>
        <p>
          {confirm?.role
            ? 'Chỉ thay đổi quyền quản trị Workspace; không đổi vai trò host hoặc quyền nội dung hợp lệ.'
            : 'Người này sẽ mất quyền vào kênh, tệp và cuộc họp thuộc Workspace này. Workspace khác không bị ảnh hưởng. Nếu tham gia lại, kênh riêng cần được cấp lại quyền.'}
        </p>
        <div className="ws-member-actions">
          <button type="button" onClick={() => dialog.current?.close()}>
            Hủy
          </button>
          <button
            type="button"
            className={!confirm?.role ? 'ws-member-danger' : ''}
            disabled={busy || Boolean(attempt) || unavailable}
            onClick={() => {
              if (!confirm) return;
              const member = confirm.member;
              const input = {
                operationId: crypto.randomUUID(),
                expectedMembershipId: member.membershipId,
                expectedIncarnation: member.incarnation,
                expectedRevision: member.revision,
                ...(confirm.role && { role: confirm.role }),
              };
              dialog.current?.close();
              void send({ userId: member.userId, name: member.displayName, input, expiresAt });
            }}
          >
            Xác nhận
          </button>
        </div>
      </dialog>
    </section>
  );
}
