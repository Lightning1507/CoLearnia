import { useEffect, useId, useRef, useState } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AuthenticatedData,
  PrivateAccessMutation,
  PrivateAccessOperation,
} from '@colearnia/contracts';
import { privateAccessApi } from './private-access-api';
import { memberApi } from '../workspaces/member-api';
import { WorkspaceApiError } from '../workspaces/workspace-api';
import { authApi, sessionKey } from '../auth/session';
import '../workspaces/workspace-members.css';
import './private-channel-access.css';

type Attempt = {
  name: string;
  membershipId: string;
  action: 'ADD' | 'REMOVE';
  input: PrivateAccessMutation;
};
const labels = {
  GRANTED: 'Đã cấp quyền',
  REVOKING: 'Đang thu quyền',
  REVOKED: 'Đã gỡ quyền',
  STALE: 'Lượt thành viên cũ — cần cấp lại khi còn trong Workspace',
};
export function PrivateChannelAccess(props: {
  workspaceId: string;
  channelId: string;
  channelName: string;
  userId: string;
  expiresAt: string;
  onClose: () => void;
}) {
  const { workspaceId, channelId, userId, expiresAt } = props;
  const client = useQueryClient();
  const key = ['workspaces', userId, 'private-access', workspaceId, expiresAt, channelId];
  const attemptKey = [...key, 'operation'];
  const [attempt, setAttempt] = useState<Attempt | null>(
    () => client.getQueryData<Attempt>(attemptKey) ?? null,
  );
  const [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [chosen, setChosen] = useState('');
  const [confirmation, setConfirmation] = useState<Attempt>();
  const dialog = useRef<HTMLDialogElement>(null);
  const abandonDialog = useRef<HTMLDialogElement>(null);
  const abandonTrigger = useRef<HTMLButtonElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const title = useId();
  const active = useRef(true),
    sending = useRef(false);
  const reads = useRef({ operationId: '', count: 0 });
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const grants = useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      privateAccessApi.list(workspaceId, channelId, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    gcTime: 0,
    refetchInterval: 15_000,
  });
  const members = useInfiniteQuery({
    queryKey: ['workspaces', userId, 'private-member-picker', workspaceId, expiresAt],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => memberApi.list(workspaceId, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    gcTime: 0,
    refetchInterval: 15_000,
  });
  function current() {
    const value = client.getQueryData<AuthenticatedData | null>(sessionKey);
    return active.current &&
      value?.user.id === userId &&
      value.expiresAt === expiresAt &&
      Date.parse(expiresAt) > Date.now()
      ? value
      : null;
  }
  const denied =
    grants.error instanceof WorkspaceApiError && [401, 403, 404].includes(grants.error.status);
  function save(value: Attempt | null) {
    client.setQueryData(attemptKey, value);
    if (active.current) setAttempt(value);
  }
  function result(value: PrivateAccessOperation) {
    if (!current()) return;
    if (value.status === 'completed') {
      save(null);
      setNotice(
        value.cleanupPending
          ? 'Quyền đã được cập nhật; máy chủ còn dọn tài nguyên cũ.'
          : 'Đã cập nhật quyền truy cập.',
      );
      void grants.refetch();
      void client.invalidateQueries({ queryKey: ['channels', userId] });
    } else setNotice('Đang thu quyền. Kiểm tra kết quả trước khi thực hiện yêu cầu khác.');
  }
  async function check(value: Attempt) {
    if (!current() || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      result(
        await privateAccessApi.operation(
          workspaceId,
          channelId,
          value.input.operationId,
          new AbortController().signal,
        ),
      );
    } catch {
      if (current())
        setNotice(
          'Chưa xác nhận được kết quả hoặc quyền đã thay đổi. Không tự tạo yêu cầu thay thế; hãy kiểm tra lại.',
        );
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }
  useEffect(() => {
    if (!attempt) return;
    if (reads.current.operationId !== attempt.input.operationId)
      reads.current = { operationId: attempt.input.operationId, count: 0 };
    const timer = setInterval(() => {
      if (++reads.current.count <= 4) void check(attempt);
      else clearInterval(timer);
    }, 4000);
    return () => clearInterval(timer);
  });
  async function send(value: Attempt) {
    const session = current();
    if (!session || sending.current || denied) return;
    sending.current = true;
    setBusy(true);
    save(value);
    try {
      result(
        await privateAccessApi.mutate(
          workspaceId,
          channelId,
          value.membershipId,
          value.action,
          value.input,
          session.csrfToken,
          new AbortController().signal,
        ),
      );
    } catch (error) {
      if (!current()) return;
      if (
        error instanceof WorkspaceApiError &&
        ([400, 401, 403, 409].includes(error.status) ||
          (error.status === 404 && error.code === 'NOT_FOUND'))
      ) {
        save(null);
        setNotice(
          'Yêu cầu bị từ chối hoặc dữ liệu đã thay đổi. Tải lại và xác nhận ý định mới; không coi thao tác trước đó là đã hoàn tất.',
        );
        if (error.code === 'CSRF_INVALID') {
          try {
            const refreshed = await authApi.me(new AbortController().signal);
            if (
              current() &&
              (!refreshed || (refreshed.user.id === userId && refreshed.expiresAt === expiresAt))
            )
              client.setQueryData(sessionKey, refreshed);
          } catch {
            /* A failed recheck does not confirm expiry. */
          }
        }
        void grants.refetch();
        void members.refetch();
      } else setNotice('Chưa xác nhận được kết quả. Hãy kiểm tra kết quả trước khi gửi lại.');
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function abandon() {
    if (!current() || sending.current || !attempt) return;
    sending.current = true;
    setBusy(true);
    try {
      const refreshed = await grants.refetch();
      if (!current()) return;
      if (!refreshed.isSuccess || refreshed.isError) {
        setNotice('Chưa tải lại được quyền hiện hành; vẫn giữ yêu cầu để kiểm tra kết quả.');
        return;
      }
      save(null);
      setNotice(
        'Đã bỏ theo dõi yêu cầu trên panel. Chưa xác nhận kết quả yêu cầu cũ; thao tác này không hủy yêu cầu hoặc xác nhận thu quyền đã hoàn tất.',
      );
      void members.refetch();
      void client.invalidateQueries({ queryKey: ['channels', userId] });
    } finally {
      sending.current = false;
      if (active.current) setBusy(false);
    }
  }
  const items = [
    ...new Map(
      (grants.data?.pages ?? []).flatMap((p) => p.items).map((i) => [i.membershipId, i]),
    ).values(),
  ];
  const candidates = [
    ...new Map(
      (members.data?.pages ?? []).flatMap((p) => p.items).map((i) => [i.membershipId, i]),
    ).values(),
  ];
  const revision = grants.data?.pages[0]?.channelRevision;
  const stalePages = grants.data?.pages.some((p) => p.channelRevision !== revision) ?? false;
  const blocked =
    busy ||
    !!attempt ||
    denied ||
    revision === undefined ||
    stalePages ||
    grants.isFetching ||
    grants.isError;
  const addBlocked = blocked || members.isFetching || !members.isSuccess || members.isError;
  function prepare(membershipId: string, action: 'ADD' | 'REMOVE', button: HTMLButtonElement) {
    const member =
      action === 'ADD'
        ? candidates.find((m) => m.membershipId === membershipId)
        : items
            .filter((row) => row.state === 'GRANTED')
            .map((row) => ({ ...row, revision: row.membershipRevision }))
            .find((row) => row.membershipId === membershipId);
    if (!member || (action === 'ADD' ? addBlocked : blocked) || revision === undefined) {
      setNotice('Hãy tải danh sách thành viên hiện hành trước khi thao tác.');
      return;
    }
    if (
      action === 'ADD' &&
      items.some(
        (row) =>
          row.membershipId === membershipId &&
          row.incarnation === member.incarnation &&
          row.state === 'GRANTED',
      )
    ) {
      setNotice('Thành viên đã có quyền truy cập kênh này.');
      return;
    }
    const value: Attempt = {
      name: member.displayName,
      membershipId,
      action,
      input: {
        operationId: crypto.randomUUID(),
        expectedIncarnation: member.incarnation,
        expectedMembershipRevision: member.revision,
        expectedChannelRevision: revision,
      },
    };
    if (action === 'ADD') void send(value);
    else {
      trigger.current = button;
      setConfirmation(value);
      dialog.current?.showModal();
    }
  }
  useEffect(() => {
    if (denied) {
      dialog.current?.close();
      abandonDialog.current?.close();
      const session = client.getQueryData<AuthenticatedData | null>(sessionKey);
      if (
        grants.error instanceof WorkspaceApiError &&
        grants.error.status === 401 &&
        active.current &&
        session?.user.id === userId &&
        session.expiresAt === expiresAt
      )
        client.setQueryData(sessionKey, null);
    }
  }, [denied, grants.error, client, userId, expiresAt]);
  return (
    <section
      className="ws-members private-channel-access"
      aria-label={`Quyền truy cập ${props.channelName}`}
    >
      <header className="ws-members-heading">
        <h3>Quyền truy cập · {props.channelName}</h3>
        <button type="button" onClick={props.onClose}>
          Đóng quản lý quyền
        </button>
      </header>
      <p>
        Quyền quản trị không cấp quyền nội dung. Bạn có thể thêm chính mình. Thêm lại cho xem lịch
        sử còn lưu, không khôi phục cuộc gọi cũ.
      </p>
      {notice && <p role="status">{notice}</p>}
      {grants.isPending && <p role="status">Đang tải quyền truy cập…</p>}
      {grants.isError && (
        <p role="alert">
          {denied
            ? 'Không còn quyền quản lý kênh này.'
            : 'Chưa tải được quyền. Dữ liệu cũ chưa được xác nhận lại.'}
        </p>
      )}
      <button
        type="button"
        disabled={busy || grants.isFetching || members.isFetching}
        onClick={() => {
          void grants.refetch();
          void members.refetch();
        }}
      >
        Tải lại danh sách
      </button>
      {stalePages && (
        <p role="alert">Quyền thay đổi trong lúc phân trang. Tải lại trước khi thao tác.</p>
      )}
      {!denied && (
        <>
          <label htmlFor={title + '-picker'}>Thành viên Workspace</label>
          <select
            id={title + '-picker'}
            value={chosen}
            onChange={(e) => setChosen(e.target.value)}
            disabled={addBlocked}
          >
            <option value="">Chọn thành viên</option>
            {candidates.map((m) => (
              <option key={m.membershipId} value={m.membershipId}>
                {m.displayName}
                {m.userId === userId ? ' (Bạn)' : ''}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={addBlocked || !chosen}
            onClick={(e) => prepare(chosen, 'ADD', e.currentTarget)}
          >
            Thêm / cấp lại quyền
          </button>
          {members.isError && <p role="alert">Chưa tải được danh sách thành viên hiện hành.</p>}
          {members.hasNextPage && (
            <button
              type="button"
              disabled={members.isFetching}
              onClick={() => void members.fetchNextPage()}
            >
              Xem thêm thành viên
            </button>
          )}
          {grants.isSuccess && items.length === 0 && (
            <p>Chưa có ai được cấp quyền trong trang này.</p>
          )}
          <ul>
            {items.map((row) => (
              <li key={row.membershipId}>
                <strong>{row.displayName}</strong> · {labels[row.state]}
                {row.state === 'GRANTED' && (
                  <button
                    type="button"
                    disabled={blocked}
                    onClick={(e) => prepare(row.membershipId, 'REMOVE', e.currentTarget)}
                  >
                    Gỡ quyền {row.displayName}
                  </button>
                )}
              </li>
            ))}
          </ul>
          {grants.hasNextPage && (
            <button
              type="button"
              disabled={grants.isFetching}
              onClick={() => void grants.fetchNextPage()}
            >
              Xem thêm quyền truy cập
            </button>
          )}
        </>
      )}
      {attempt && !denied && (
        <div>
          <button type="button" disabled={busy} onClick={() => void check(attempt)}>
            Kiểm tra kết quả
          </button>
          <button type="button" disabled={busy} onClick={() => void send(attempt)}>
            Gửi lại đúng yêu cầu
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={(e) => {
              abandonTrigger.current = e.currentTarget;
              abandonDialog.current?.showModal();
            }}
          >
            Bỏ theo dõi và tải lại
          </button>
        </div>
      )}
      <dialog
        className="ws-member-dialog"
        ref={abandonDialog}
        aria-labelledby={title + '-abandon'}
        onClose={() => abandonTrigger.current?.focus()}
      >
        <h3 id={title + '-abandon'}>Bỏ theo dõi yêu cầu chưa rõ kết quả?</h3>
        <p>
          Yêu cầu cũ có thể đã chạy hoặc còn đang xử lý. Chưa tìm thấy kết quả không có nghĩa là
          chưa thực hiện. Bỏ theo dõi không hủy yêu cầu và không xác nhận đã thu quyền. Cần tải lại
          quyền hiện hành trước khi thao tác tiếp; yêu cầu xung đột vẫn bị từ chối.
        </p>
        <button type="button" onClick={() => abandonDialog.current?.close()}>
          Tiếp tục theo dõi
        </button>
        <button
          type="button"
          disabled={busy || !attempt}
          onClick={() => {
            abandonDialog.current?.close();
            void abandon();
          }}
        >
          Xác nhận bỏ theo dõi
        </button>
      </dialog>
      <dialog
        className="ws-member-dialog"
        ref={dialog}
        aria-labelledby={title}
        onClose={() => {
          setConfirmation(undefined);
          trigger.current?.focus();
        }}
      >
        <h3 id={title}>Gỡ quyền truy cập?</h3>
        <p>
          {confirmation?.name ?? 'Thành viên đã chọn'} sẽ mất quyền nội dung và kết nối tại kênh{' '}
          {props.channelName}; quyền Workspace và các kênh khác được giữ.
        </p>
        <button type="button" onClick={() => dialog.current?.close()}>
          Hủy
        </button>
        <button
          type="button"
          disabled={blocked || !confirmation}
          onClick={() => {
            const value = confirmation;
            dialog.current?.close();
            if (value) void send(value);
          }}
        >
          Xác nhận gỡ quyền
        </button>
      </dialog>
    </section>
  );
}
