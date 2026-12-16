import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { AuthenticatedData, InvitationAction, InvitationState } from '@colearnia/contracts';
import { sessionKey } from '../auth/session';
import { WorkspaceApiError } from './workspace-api';
import { invitationApi, invitationUrl } from './invitation-api';
import './workspace-invitations.css';

type Attempt = { action: InvitationAction; operationId: string; expectedRevision?: number };
export function WorkspaceInvitations({
  workspaceId,
  userId,
  expiresAt,
}: {
  workspaceId: string;
  userId: string;
  expiresAt: string;
}) {
  const client = useQueryClient();
  // Plaintext stays only in this mounted panel, never persisted or put in Query cache.
  const [state, setState] = useState<InvitationState>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [attempt, setAttempt] = useState<Attempt>();
  const [confirm, setConfirm] = useState<'ROTATE' | 'DISABLE'>();
  const generation = useRef(0);
  const sending = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const session = useCallback(() => {
    const value = client.getQueryData<AuthenticatedData | null>(sessionKey);
    return value?.user.id === userId &&
      value.expiresAt === expiresAt &&
      Date.parse(expiresAt) > Date.now()
      ? value
      : null;
  }, [client, userId, expiresAt]);
  const allowed = useCallback(
    (version: number) => generation.current === version && !!session(),
    [session],
  );
  function fail(error: unknown) {
    setState(undefined);
    if (
      error instanceof WorkspaceApiError &&
      ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code)
    ) {
      setDenied(true);
      setAttempt(undefined);
      setNotice('Bạn không còn quyền quản lý link mời.');
    } else
      setNotice(
        'Chưa tải được link mời. Hãy kiểm tra lại; không sử dụng link đã hiển thị trước đó.',
      );
  }
  const load = useCallback(async () => {
    if (sending.current || !session()) return;
    sending.current = true;
    const version = generation.current;
    setBusy(true);
    setState(undefined);
    setNotice('');
    try {
      const value = await invitationApi.read(workspaceId, new AbortController().signal);
      if (allowed(version)) {
        setState(value);
        setAttempt(undefined);
        setDenied(false);
      }
    } catch (error) {
      if (allowed(version)) {
        setState(undefined);
        if (
          error instanceof WorkspaceApiError &&
          ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code)
        ) {
          setDenied(true);
          setAttempt(undefined);
          setNotice('Bạn không còn quyền quản lý link mời.');
        } else setNotice('Chưa tải được link mời. Hãy thử tải lại.');
      }
    } finally {
      if (generation.current === version) sending.current = false;
      if (allowed(version)) setBusy(false);
    }
  }, [workspaceId, allowed, session]);
  useEffect(() => {
    const version = ++generation.current;
    sending.current = false;
    queueMicrotask(() => {
      if (allowed(version)) void load();
    });
    return () => {
      generation.current = version + 1;
      sending.current = false;
    };
  }, [load, allowed]);
  useEffect(() => {
    const timeout = setTimeout(
      () => {
        setState(undefined);
        setDenied(true);
        setNotice('Phiên đã hết hạn.');
      },
      Math.min(2_147_483_647, Math.max(0, Date.parse(expiresAt) - Date.now())),
    );
    return () => clearTimeout(timeout);
  }, [expiresAt]);
  useEffect(
    () =>
      client.getQueryCache().subscribe(() => {
        if (!session()) {
          setState(undefined);
          setAttempt(undefined);
          setDenied(true);
          setNotice('Phiên đăng nhập đã thay đổi.');
          dialog.current?.close();
        }
      }),
    [client, session],
  );
  async function mutate(action: InvitationAction) {
    const auth = session();
    if (sending.current || !auth || !state || attempt) return;
    const value: Attempt = {
      action,
      operationId: crypto.randomUUID(),
      ...(state.revision !== null && { expectedRevision: state.revision }),
    };
    const version = generation.current;
    sending.current = true;
    setBusy(true);
    setAttempt(value);
    setState(undefined);
    setNotice('');
    try {
      const result = await invitationApi.mutate(
        workspaceId,
        action,
        {
          operationId: value.operationId,
          ...(action !== 'CREATE' && { expectedRevision: value.expectedRevision }),
        },
        auth.csrfToken,
        new AbortController().signal,
      );
      if (allowed(version)) {
        setState(result.current);
        setAttempt(undefined);
        setNotice('Đã xác nhận trạng thái link mời.');
      }
    } catch (error) {
      if (allowed(version)) {
        fail(error);
        if (error instanceof WorkspaceApiError && error.code === 'CONFLICT') {
          setAttempt(undefined);
          setNotice('Link mời đã thay đổi. Hãy tải trạng thái hiện hành trước thao tác mới.');
        } else if (
          error instanceof WorkspaceApiError &&
          ['CSRF_INVALID', 'VALIDATION_ERROR'].includes(error.code)
        ) {
          setAttempt(undefined);
          setNotice(
            error.code === 'CSRF_INVALID'
              ? 'Mã bảo vệ không hợp lệ. Hãy tải lại trang trước khi thử lại.'
              : 'Yêu cầu không hợp lệ. Hãy tải trạng thái hiện hành trước khi thử lại.',
          );
        } else if (!(
          error instanceof WorkspaceApiError &&
          ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(error.code)
        ))
          setNotice(
            'Chưa xác nhận được kết quả. Hãy kiểm tra thao tác hoặc tải trạng thái hiện hành; không tự gửi lại lệnh.',
          );
      }
    } finally {
      if (generation.current === version) sending.current = false;
      if (allowed(version)) setBusy(false);
    }
  }
  async function reconcile() {
    if (!attempt || sending.current || !session()) return;
    const version = generation.current;
    sending.current = true;
    setBusy(true);
    setState(undefined);
    try {
      const value = await invitationApi.operation(
        workspaceId,
        attempt.operationId,
        new AbortController().signal,
      );
      if (allowed(version)) {
        if (value.status === 'confirmed') {
          setState(value.current);
          setAttempt(undefined);
          setNotice('Đã xác nhận thao tác.');
        } else
          setNotice(
            'Chưa xác nhận được thao tác này. Hãy tải trạng thái hiện hành để đối chiếu trước thao tác mới.',
          );
      }
    } catch (error) {
      if (allowed(version)) fail(error);
    } finally {
      if (generation.current === version) sending.current = false;
      if (allowed(version)) setBusy(false);
    }
  }
  async function copy() {
    if (state?.status !== 'enabled' || sending.current || !session()) return;
    const version = generation.current;
    // Revalidate permissions and current revision immediately before copying.
    sending.current = true;
    setBusy(true);
    setState(undefined);
    setNotice('');
    try {
      const current = await invitationApi.read(workspaceId, new AbortController().signal);
      if (!allowed(version)) return;
      setState(current);
      if (current.status !== 'enabled' || current.revision !== state.revision) {
        setNotice('Link đã thay đổi. Hãy xem lại trước khi sao chép.');
        return;
      }
      try {
        await navigator.clipboard.writeText(invitationUrl(current.token, window.location.origin));
      } catch {
        if (allowed(version)) {
          setState(undefined);
          setNotice('Chưa sao chép được link mời. Hãy kiểm tra quyền Clipboard và thử lại.');
        }
        return;
      }
      if (allowed(version)) setNotice('Đã sao chép link mời.');
    } catch (error) {
      if (allowed(version)) fail(error);
    } finally {
      if (generation.current === version) sending.current = false;
      if (allowed(version)) setBusy(false);
    }
  }
  return (
    <section className="ws-invitations" aria-labelledby={heading}>
      <h3 id={heading}>Link mời Workspace</h3>
      <p>
        Người có link đăng nhập rồi xác nhận tham gia. Kênh riêng tư vẫn cần được cấp quyền riêng.
      </p>
      {notice && <p role="status">{notice}</p>}
      {busy && <p role="status">Đang kiểm tra…</p>}
      {!denied && (
        <>
          <button type="button" disabled={busy} onClick={() => void load()}>
            Tải trạng thái hiện hành
          </button>
          {attempt && (
            <button type="button" disabled={busy} onClick={() => void reconcile()}>
              Kiểm tra thao tác
            </button>
          )}
          {!busy && !attempt && state?.status === 'absent' && (
            <button type="button" onClick={() => void mutate('CREATE')}>
              Tạo link mời
            </button>
          )}
          {!busy && !attempt && state?.status === 'enabled' && (
            <>
              <label>
                Link đang bật
                <input readOnly value={invitationUrl(state.token, window.location.origin)} />
              </label>
              <div className="ws-invitation-actions">
                <button type="button" onClick={() => void copy()}>
                  Sao chép
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirm('DISABLE');
                    dialog.current?.showModal();
                  }}
                >
                  Tắt link
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setConfirm('ROTATE');
                    dialog.current?.showModal();
                  }}
                >
                  Tạo lại link
                </button>
              </div>
            </>
          )}
          {state?.status === 'disabled' && (
            <p>Link đã tắt, không còn dùng để tham gia Workspace.</p>
          )}
          {!busy && !attempt && state && state.status === 'disabled' && (
            <button
              type="button"
              onClick={() => {
                setConfirm('ROTATE');
                dialog.current?.showModal();
              }}
            >
              Tạo lại link
            </button>
          )}
        </>
      )}
      <dialog ref={dialog} className="ws-member-dialog" aria-labelledby={`${heading}-confirm`}>
        <h3 id={`${heading}-confirm`}>
          {confirm === 'DISABLE' ? 'Tắt link mời?' : 'Tạo lại link mời?'}
        </h3>
        <p>Link cũ sẽ mất hiệu lực. Thành viên đã tham gia vẫn giữ quyền hiện có.</p>
        <button type="button" autoFocus onClick={() => dialog.current?.close()}>
          Hủy
        </button>
        <button
          type="button"
          onClick={() => {
            dialog.current?.close();
            if (confirm) void mutate(confirm);
          }}
        >
          Xác nhận
        </button>
      </dialog>
    </section>
  );
}
