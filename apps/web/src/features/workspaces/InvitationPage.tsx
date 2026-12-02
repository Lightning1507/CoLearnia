import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthenticatedData } from '@colearnia/contracts';
import { useInvitation } from './invitation-context';
import { invitationJoinApi as api } from './invitation-join-api';
import { WorkspaceApiError } from './workspace-api';
import { sessionKey } from '../auth/session';
import './invitation-join.css';

export function InvitationPage({ session }: { session: AuthenticatedData | null }) {
  const { value, update } = useInvitation();
  const navigate = useNavigate();
  const client = useQueryClient();
  const token = value?.token;
  const actor = session ? session.user.id + ':' + session.expiresAt : '';
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [previewScope] = useState(() => crypto.randomUUID());
  const operation = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const pending = value?.pending?.actor === actor ? value.pending : undefined;
  const query = useQuery({
    queryKey: ['invitation-preview', previewScope, actor, reload],
    queryFn: ({ signal }) => api.preview(token!, signal),
    enabled: !!token,
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const preview = needsRefresh ? null : query.data;
  const loading = !!token && query.isFetching;
  const previewError = query.isError
    ? query.error instanceof WorkspaceApiError && query.error.code === 'NOT_FOUND'
      ? 'Link mời đã bị tắt, tạo lại hoặc không hợp lệ.'
      : 'Chưa tải được lời mời. Hãy kiểm tra kết nối và thử lại.'
    : '';
  const valid = () => mounted.current;
  function open(workspaceId: string) {
    if (!valid()) return;
    update(null);
    void client.invalidateQueries({ queryKey: ['workspaces'] });
    navigate(`/workspaces/${workspaceId}`);
  }
  async function accept() {
    if (!token || !preview || !session || pending || operation.current) return;
    operation.current = true;
    setBusy(true);
    setError('');
    const input = {
      token,
      operationId: crypto.randomUUID(),
      workspaceId: preview.workspaceId,
      expectedInvitationRevision: preview.invitationRevision,
      expectedActor: { userId: session.user.id, expiresAt: session.expiresAt },
      expectedMembership: preview.membership
        ? {
            membershipId: preview.membership.membershipId,
            incarnation: preview.membership.incarnation,
            revision: preview.membership.revision,
          }
        : null,
    };
    update({ token, pending: { actor, input } });
    try {
      const result = await api.accept(input, new AbortController().signal);
      if (!valid()) return;
      if (result.status === 'confirmed' && result.active) open(result.workspaceId);
      else
        setError(
          'Lượt tham gia cũ đã được xử lý nhưng hiện không còn quyền. Hãy tải lại lời mời để xác nhận một lượt mới.',
        );
    } catch (error) {
      if (!valid()) return;
      if (error instanceof WorkspaceApiError && error.code === 'AUTH_REQUIRED')
        void client.invalidateQueries({ queryKey: sessionKey, exact: true });
      // Neither a transport failure nor a generic HTTP error proves the operation never committed.
      // Keep its actor-bound receipt key until read-back or an explicit new confirmation.
      setNeedsRefresh(true);
      setError(
        'Chưa xác nhận được kết quả tham gia. Hãy kiểm tra kết quả; không gửi lại lệnh mới.',
      );
    } finally {
      operation.current = false;
      if (valid()) setBusy(false);
    }
  }
  async function check() {
    if (!pending || !token || operation.current) return;
    operation.current = true;
    setBusy(true);
    try {
      const result = await api.status(
        pending.input.workspaceId,
        pending.input.operationId,
        new AbortController().signal,
      );
      if (!valid()) return;
      if (result.status === 'confirmed') {
        if (result.active) open(result.workspaceId);
        else {
          update({ token });
          setError(
            'Lượt tham gia cũ đã được xử lý. Hiện không còn quyền; tải lại lời mời trước một lượt xác nhận mới.',
          );
          setNeedsRefresh(true);
        }
      } else
        setError(
          'Chưa có bằng chứng xác nhận lệnh cũ. Bạn có thể kiểm tra lại hoặc tải lời mời để xem quyền hiện hành.',
        );
    } catch (error) {
      if (valid()) {
        if (error instanceof WorkspaceApiError && error.code === 'AUTH_REQUIRED')
          void client.invalidateQueries({ queryKey: sessionKey, exact: true });
        setError('Chưa kiểm tra được kết quả. Vui lòng thử kiểm tra lại.');
      }
    } finally {
      operation.current = false;
      if (valid()) setBusy(false);
    }
  }
  return (
    <main className="invitation-page">
      <section className="invitation-card" aria-labelledby="invite-title">
        <p className="auth-eyebrow">LỜI MỜI WORKSPACE</p>
        <h1 id="invite-title">{preview?.workspaceName ?? 'Tham gia Workspace'}</h1>
        <p>Xác nhận tham gia để trao đổi và học tập cùng nhóm.</p>
        {loading && <p role="status">Đang kiểm tra lời mời…</p>}
        {!token && <p role="alert">Không có lời mời hợp lệ. Hãy mở lại link được chia sẻ.</p>}
        {(error || previewError) && <p role="alert">{error || previewError}</p>}
        {preview && (
          <dl>
            <dt>Tài khoản</dt>
            <dd>{session?.user.displayName ?? 'Tài khoản sau khi đăng nhập'}</dd>
            <dt>Vai trò</dt>
            <dd>
              {preview.membership?.status === 'ACTIVE' ? 'Thành viên hiện hành' : 'Thành viên'}
            </dd>
          </dl>
        )}
        {preview && !session && (
          <div className="invitation-actions">
            <Link className="auth-primary" to="/login">
              Đăng nhập
            </Link>
            <Link className="auth-secondary" to="/register">
              Đăng ký
            </Link>
          </div>
        )}
        {session && preview && (
          <button
            className="auth-primary"
            disabled={busy || loading || (!!pending && preview.membership?.status !== 'ACTIVE')}
            onClick={() =>
              preview.membership?.status === 'ACTIVE'
                ? void open(preview.workspaceId)
                : void accept()
            }
          >
            {busy
              ? 'Đang kiểm tra…'
              : preview.membership?.status === 'ACTIVE'
                ? 'Mở Workspace'
                : 'Xác nhận tham gia'}
          </button>
        )}
        {pending && (
          <button className="auth-secondary" disabled={busy} onClick={() => void check()}>
            Kiểm tra kết quả tham gia
          </button>
        )}
        {pending &&
          reload > 0 &&
          preview &&
          preview.membership?.status !== 'ACTIVE' &&
          !loading && (
            <button
              className="auth-secondary"
              disabled={busy}
              onClick={() => {
                update({ token: token! });
                setError(
                  'Lượt trước chưa rõ kết quả. Bạn đang xác nhận một lượt mới theo trạng thái vừa kiểm tra.',
                );
              }}
            >
              Bắt đầu lượt xác nhận mới
            </button>
          )}
        {token && (
          <button
            className="auth-secondary"
            disabled={busy || loading}
            onClick={() => {
              setNeedsRefresh(false);
              setError('');
              setReload((n) => n + 1);
            }}
          >
            Tải lại lời mời
          </button>
        )}
        <button
          className="auth-secondary"
          disabled={busy}
          onClick={() => {
            update(null);
            navigate(session ? '/workspaces' : '/login');
          }}
        >
          Hủy lời mời
        </button>
        <p className="auth-hint">
          Chỉ các kênh bạn có quyền mới được mở. Tham gia lại không khôi phục quyền PRIVATE cũ.
        </p>
      </section>
    </main>
  );
}
