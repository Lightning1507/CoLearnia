import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { workspaceNameSchema } from '@colearnia/contracts';
import type { AuthenticatedData } from '@colearnia/contracts';
import { authApi, sessionKey } from '../auth/session';
import { WorkspaceApiError, workspaceApi, workspaceListOptions } from './workspace-api';
import './workspace-picker.css';
import { ChannelWorkspace } from '../channels/ChannelWorkspace';
import { useTextMemory } from '../text/text-memory';
import { useTransientNotice } from '../../app/useTransientNotice';
import { PickerDialog, WorkspacePickerFrame, WorkspacePickerGallery } from './WorkspacePickerView';
const retryWindowMs = 600_000;
type Attempt = { name: string; requestId: string; startedAt: number };
type CreateIssue =
  'invalid' | 'csrf' | 'unknown' | 'conflict' | 'forbidden' | 'busy' | 'replay-unavailable';

const issueMessages: Record<CreateIssue, string> = {
  invalid: 'Tên Workspace cần từ 2 đến 80 ký tự.',
  csrf: 'Chưa xác nhận được phiên gửi yêu cầu. Hãy kiểm tra phiên rồi thử lại.',
  unknown: 'Chưa xác nhận được kết quả tạo. Hãy kiểm tra danh sách trước khi gửi lại.',
  conflict: 'Yêu cầu này xung đột với một lần tạo trước. Hãy kiểm tra danh sách.',
  forbidden: 'Bạn không còn quyền truy cập Workspace của lần tạo trước.',
  busy: 'Hệ thống đang bận. Vui lòng thử lại sau.',
  'replay-unavailable': 'Không thể đối chiếu yêu cầu cũ. Hãy kiểm tra danh sách trước khi tạo mới.',
};

export function WorkspacePicker({
  session,
  account,
}: {
  session: AuthenticatedData;
  account: ReactNode;
}) {
  const location = useLocation();
  const routeNotice = (location.state as { workspaceAccessNotice?: unknown } | null)
    ?.workspaceAccessNotice;
  const accessNotice = useTransientNotice(
    typeof routeNotice === 'string' ? routeNotice : undefined,
  );
  const client = useQueryClient();
  const navigate = useNavigate();
  const [formOpen, setFormOpen] = useState(false);
  const [name, setName] = useState('');
  const [issue, setIssue] = useState<CreateIssue | null>(null);
  const temporaryIssue = issue === 'csrf' || issue === 'busy';
  const timedIssue = useTransientNotice(temporaryIssue ? issue : undefined);
  const visibleIssue = temporaryIssue ? timedIssue : issue;
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [reviewed, setReviewed] = useState(false);
  const [expiredAttempt, setExpiredAttempt] = useState<string>();
  useEffect(() => {
    if (!attempt) return;
    const timer = window.setTimeout(
      () => setExpiredAttempt(attempt.requestId),
      Math.max(0, retryWindowMs - (Date.now() - attempt.startedAt)),
    );
    return () => window.clearTimeout(timer);
  }, [attempt]);
  const retryExpired = attempt !== null && expiredAttempt === attempt.requestId;
  const [updating, setUpdating] = useState(false);
  const submitting = useRef(false);
  const options = workspaceListOptions(session.user.id);
  const key = options.queryKey;
  const list = useInfiniteQuery(options);
  const refreshError = useTransientNotice(list.isRefetchError ? list.error : undefined);
  const create = useMutation({
    mutationFn: async ({ input, replay }: { input: Attempt; replay: boolean }) => {
      function post(csrfToken: string) {
        if (Date.now() - input.startedAt >= retryWindowMs)
          throw new WorkspaceApiError(410, 'WORKSPACE_REPLAY_UNAVAILABLE');
        return workspaceApi.create(replay ? { ...input, replayOnly: true } : input, csrfToken);
      }
      try {
        return await post(session.csrfToken);
      } catch (error) {
        if (!(error instanceof WorkspaceApiError && error.code === 'CSRF_INVALID')) throw error;
        const refreshed = await authApi.me(AbortSignal.timeout(12_000));
        if (refreshed?.user.id !== session.user.id)
          throw new WorkspaceApiError(401, 'AUTH_REQUIRED');
        client.setQueryData(sessionKey, refreshed);
        return post(refreshed.csrfToken);
      }
    },
    networkMode: 'always',
    retry: false,
    gcTime: 0,
  });
  const items = [
    ...new Map(
      list.data?.pages.flatMap((page) => page.items.map((item) => [item.id, item] as const)),
    ).values(),
  ];

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || (attempt && (!reviewed || issue !== 'unknown'))) return;
    if (attempt && Date.now() - attempt.startedAt >= retryWindowMs) {
      setReviewed(false);
      return;
    }
    const parsed = workspaceNameSchema.safeParse(name);
    if (!parsed.success) {
      setIssue('invalid');
      return;
    }
    const input = attempt ?? {
      name: parsed.data,
      requestId: crypto.randomUUID(),
      startedAt: Date.now(),
    };
    submitting.current = true;
    setIssue(null);
    setReviewed(false);
    try {
      const workspace = await create.mutateAsync({ input, replay: attempt !== null });
      if (client.getQueryData<AuthenticatedData>(sessionKey)?.user.id !== session.user.id) return;
      void client.invalidateQueries({ queryKey: key });
      navigate(`/workspaces/${workspace.id}`);
    } catch (error) {
      if (client.getQueryData<AuthenticatedData>(sessionKey)?.user.id !== session.user.id) return;
      if (error instanceof WorkspaceApiError && error.status === 401) {
        client.setQueryData(sessionKey, null);
        navigate('/login', { replace: true, state: { checkWorkspaceList: true } });
        return;
      }
      const code = error instanceof WorkspaceApiError ? error.code : '';
      if (code === 'VALIDATION_ERROR' || code === 'CSRF_INVALID' || code === 'SERVER_BUSY') {
        setIssue(
          code === 'VALIDATION_ERROR' ? 'invalid' : code === 'CSRF_INVALID' ? 'csrf' : 'busy',
        );
        // A rejected retry does not settle an earlier ambiguous POST.
        if (attempt) {
          setAttempt(attempt);
          setIssue('unknown');
        }
      } else if (code === 'WORKSPACE_REPLAY_UNAVAILABLE') {
        setAttempt(input);
        setIssue('replay-unavailable');
      } else {
        setAttempt(input);
        setIssue(code === 'CONFLICT' ? 'conflict' : code === 'FORBIDDEN' ? 'forbidden' : 'unknown');
      }
    } finally {
      submitting.current = false;
    }
  }

  async function checkList() {
    setUpdating(true);
    setReviewed(false);
    try {
      const result = await list.refetch();
      setReviewed(result.isSuccess);
    } finally {
      setUpdating(false);
    }
  }

  const sessionLost = list.error instanceof WorkspaceApiError && list.error.status === 401;
  const listDenied =
    list.error instanceof WorkspaceApiError && [401, 403, 404].includes(list.error.status);
  function closeCreate() {
    if (create.isPending || updating) return;
    setFormOpen(false);
    setName('');
    setIssue(null);
    setAttempt(null);
    setReviewed(false);
  }
  return (
    <WorkspacePickerFrame session={session} account={account} onCreate={() => setFormOpen(true)}>
      {accessNotice && (
        <p className="picker-notice" role="status">
          {accessNotice}
        </p>
      )}
      <PickerDialog
        open={formOpen}
        title="Tạo workspace"
        description="Tạo không gian riêng cho lớp học hoặc nhóm của bạn."
        busy={create.isPending || updating}
        onClose={closeCreate}
      >
        {formOpen && (
          <form
            className="workspace-picker-form"
            onSubmit={(event) => void submit(event)}
            noValidate
            aria-busy={create.isPending}
          >
            <label className="field-label" htmlFor="workspace-name">
              Tên Workspace
            </label>
            <input
              className="field"
              autoFocus
              id="workspace-name"
              value={name}
              readOnly={Boolean(attempt)}
              disabled={create.isPending}
              aria-invalid={issue === 'invalid'}
              aria-describedby={visibleIssue ? 'workspace-create-error' : undefined}
              onChange={(event) => {
                setName(event.target.value);
                if (issue === 'invalid') setIssue(null);
              }}
            />
            {visibleIssue && (
              <p role="alert" id="workspace-create-error" className="field-error">
                {issueMessages[visibleIssue]}
              </p>
            )}
            {attempt && reviewed && (
              <p role="status">
                Đã tải lại danh sách. Kiểm tra kết quả trước khi quyết định gửi lại.
              </p>
            )}
            {retryExpired && (
              <p role="status">
                Đã hết thời gian gửi lại. Hãy kiểm tra danh sách trước khi tạo mới.
              </p>
            )}
            {attempt && issue === 'unknown' && !retryExpired && (
              <p className="auth-hint">
                Trong vòng 10 phút, máy chủ chỉ xử lý lại yêu cầu đã ghi nhận.
              </p>
            )}
            {attempt && reviewed && !listDenied && (
              <section className="picker-review" aria-label="Danh sách sau khi kiểm tra">
                <h3>Workspace đã tải lại</h3>
                <p>
                  Kiểm tra tên bên dưới trước khi gửi lại. Bạn có thể mở workspace nếu đã tìm thấy.
                </p>
                <ul>
                  {items.map((item) => (
                    <li key={item.id}>
                      <Link to={`/workspaces/${item.id}`}>{item.name}</Link>
                    </li>
                  ))}
                </ul>
                {items.length === 0 && <p>Chưa có workspace trong các trang đã tải.</p>}
                {list.hasNextPage && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={list.isFetching}
                    onClick={() => void list.fetchNextPage()}
                  >
                    {list.isFetchingNextPage ? 'Đang tải…' : 'Xem thêm Workspace'}
                  </button>
                )}
              </section>
            )}
            <div className="modal-actions">
              {(!attempt || (issue === 'unknown' && reviewed && !retryExpired)) && (
                <button className="btn btn-primary" disabled={create.isPending || updating}>
                  {create.isPending
                    ? 'Đang tạo…'
                    : attempt
                      ? 'Gửi lại yêu cầu cũ'
                      : 'Tạo Workspace'}
                </button>
              )}
              {attempt && (
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={updating || create.isPending}
                  onClick={() => void checkList()}
                >
                  {updating ? 'Đang kiểm tra…' : 'Tải lại danh sách'}
                </button>
              )}
              <button
                type="button"
                className="btn btn-secondary"
                disabled={create.isPending || updating}
                onClick={closeCreate}
              >
                {attempt ? 'Đóng yêu cầu này' : 'Hủy'}
              </button>
            </div>
          </form>
        )}
      </PickerDialog>
      {list.isPending && (
        <p className="picker-state" role="status">
          Đang tải Workspace…
        </p>
      )}
      {(list.isLoadingError || listDenied) && (
        <div className="picker-state" role="alert">
          <p>
            {sessionLost ? 'Phiên đăng nhập đã hết hạn.' : 'Chưa tải được danh sách Workspace.'}
          </p>
          {sessionLost ? (
            <button
              className="btn btn-secondary"
              onClick={() => client.setQueryData(sessionKey, null)}
            >
              Đăng nhập lại
            </button>
          ) : (
            <button
              className="btn btn-secondary"
              disabled={list.isFetching}
              onClick={() => void list.refetch()}
            >
              Thử lại
            </button>
          )}
        </div>
      )}
      {refreshError && !listDenied && <p role="alert">Chưa cập nhật được danh sách Workspace.</p>}

      {!listDenied && items.length > 0 && (
        <WorkspacePickerGallery items={items} hasMore={Boolean(list.hasNextPage)} />
      )}
      {list.isSuccess && items.length === 0 && !list.hasNextPage && (
        <section className="empty">
          <h2>Bạn chưa có Workspace nào</h2>
          <p>Tạo workspace mới hoặc tham gia bằng liên kết mời.</p>
          <button className="btn btn-primary" onClick={() => setFormOpen(true)}>
            Tạo Workspace đầu tiên
          </button>
        </section>
      )}
      {list.hasNextPage && !listDenied && (
        <button
          className="btn btn-secondary picker-load-more"
          disabled={list.isFetching}
          onClick={() => void list.fetchNextPage()}
        >
          {list.isFetchingNextPage ? 'Đang tải…' : 'Xem thêm Workspace'}
        </button>
      )}
    </WorkspacePickerFrame>
  );
}

export function WorkspaceOpen({
  userId,
  expiresAt,
  account,
}: {
  userId: string;
  expiresAt: string;
  account: ReactNode;
}) {
  const { workspaceId = '' } = useParams();
  const client = useQueryClient();
  const textMemory = useTextMemory();
  const navigate = useNavigate();
  const withdrawn = useRef<unknown>(null);
  const result = useQuery({
    queryKey: ['workspaces', userId, 'open', workspaceId],
    refetchInterval: 15_000,
    queryFn: ({ signal }) => workspaceApi.open(workspaceId, signal),
    gcTime: 0,
    retry: false,
  });
  const error = result.error;
  const denied = error instanceof WorkspaceApiError && [401, 403, 404].includes(error.status);
  useEffect(() => {
    if (!denied) {
      withdrawn.current = null;
      return;
    }
    if (withdrawn.current === error) return;
    const session = client.getQueryData<AuthenticatedData | null>(sessionKey);
    if (session?.user.id !== userId || session.expiresAt !== expiresAt) return;
    textMemory?.forget(workspaceId);
    if (error.status === 401) {
      withdrawn.current = error;
      client.setQueryData(sessionKey, null);
      return;
    }
    // An initially unknown URL retains its 404 page. Previously loaded content
    // has now been withdrawn: leave that scope without logging the user out.
    if (!result.data) return;
    withdrawn.current = error;
    const queries = new Set(
      client.getQueryCache().findAll({
        predicate: ({ queryKey: key }) =>
          key[1] === userId &&
          ((key[0] === 'channels' && key[2] === workspaceId) ||
            (key[0] === 'workspaces' &&
              ['open', 'members', 'private-access', 'private-member-picker'].includes(
                String(key[2]),
              ) &&
              key[3] === workspaceId)),
      }),
    );
    navigate('/workspaces', {
      replace: true,
      state: { workspaceAccessNotice: 'Bạn không còn quyền truy cập Workspace vừa mở.' },
    });
    // Capture query instances so a late cleanup cannot remove a freshly mounted
    // query after rejoin. Other Workspace/session caches remain intact.
    void client
      .cancelQueries({ predicate: (query) => queries.has(query) }, { revert: false })
      .then(() => client.removeQueries({ predicate: (query) => queries.has(query) }));
    void client.invalidateQueries({ queryKey: ['workspaces', userId, 'list'] });
  }, [denied, error, client, userId, expiresAt, textMemory, workspaceId, result.data, navigate]);
  if (denied && result.data)
    return (
      <main className="auth-state" role="status">
        Đang cập nhật quyền truy cập Workspace…
      </main>
    );
  if (result.isPending)
    return (
      <main className="auth-state" role="status">
        Đang mở Workspace…
      </main>
    );
  if (result.isError && (!result.data || denied)) {
    const status = result.error instanceof WorkspaceApiError ? result.error.status : 0;
    return (
      <main className="auth-state">
        <h1>
          {status === 404
            ? 'Không tìm thấy Workspace'
            : status === 401
              ? 'Phiên đăng nhập đã hết hạn'
              : 'Chưa mở được Workspace'}
        </h1>
        {status === 401 ? (
          <button className="auth-secondary" onClick={() => client.setQueryData(sessionKey, null)}>
            Đăng nhập lại
          </button>
        ) : (
          status !== 404 && (
            <button className="auth-secondary" onClick={() => void result.refetch()}>
              Thử lại
            </button>
          )
        )}
        <Link to="/workspaces">Về danh sách Workspace</Link>
      </main>
    );
  }
  return (
    <>
      {result.isRefetchError && (
        <div className="workspace-refresh-notice" role="status">
          Chưa kiểm tra lại được quyền Workspace. Bạn có thể thử lại.
          <button type="button" disabled={result.isFetching} onClick={() => void result.refetch()}>
            Thử lại
          </button>
        </div>
      )}
      <ChannelWorkspace
        key={`${userId}:${expiresAt}:${workspaceId}`}
        workspace={result.data}
        userId={userId}
        expiresAt={expiresAt}
        account={account}
        onAccessLost={() => {
          void result.refetch();
        }}
      />
    </>
  );
}
