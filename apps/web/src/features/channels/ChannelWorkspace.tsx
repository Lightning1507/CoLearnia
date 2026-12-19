import { PrivateChannelAccess } from './PrivateChannelAccess';
import { WorkspaceMembers } from '../workspaces/WorkspaceMembers';
import { WorkspaceInvitations } from '../workspaces/WorkspaceInvitations';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useMainCall } from '../live/runtime/mainCallContext';
import type {
  AuthenticatedData,
  ChannelSummary,
  TextHistoryMessage,
  WorkspaceRole,
  WorkspaceSummary,
} from '@colearnia/contracts';
import { WorkspaceShell } from '../workspaces/WorkspaceShell';
import { WorkspaceIcon } from '../workspaces/WorkspaceIcon';
import type { WorkspacePanel } from '../workspaces/shell-contract';
import { sessionKey, sessionOptions } from '../auth/session';
import { CreateChannelForm } from './CreateChannelForm';
import { ChannelApiError } from './channel-api';
import { channelListOptions } from './channel-list-query';
import './channel-list.css';
import { TextChannel } from '../text/TextChannel';
import { WorkspaceApiError, workspaceListOptions } from '../workspaces/workspace-api';
import { useTextMemory } from '../text/text-memory';
import { useTransientNotice } from '../../app/useTransientNotice';
import { useDirectWorkspace } from '../direct/DirectWorkspace';
import { RecordingPage } from '../workspaces/RecordingPage';
import { recordingPageUrl } from '../workspaces/recording-links';

function accessRejected(error: unknown): error is ChannelApiError {
  return error instanceof ChannelApiError && [401, 403, 404].includes(error.status);
}

function message(error: unknown) {
  if (error instanceof ChannelApiError) {
    if (error.status === 401) return 'Phiên đăng nhập đã hết hạn.';
    if (error.status === 403) return 'Bạn không còn quyền quản lý kênh.';
    if (error.status === 404)
      return 'Workspace không còn tồn tại hoặc bạn không còn quyền truy cập.';
    if (error.status === 400) return 'Vị trí trang đã thay đổi. Hãy tải lại danh sách.';
  }
  return 'Chưa tải được danh sách kênh. Vui lòng thử lại.';
}

export function ChannelWorkspace({
  workspace,
  userId,
  expiresAt,
  account,
  onAccessLost,
}: {
  workspace: WorkspaceSummary & { role: WorkspaceRole };
  userId: string;
  expiresAt: string;
  account: ReactNode;
  onAccessLost: (message: string) => void;
}) {
  const mainCall = useMainCall();
  const client = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const { channelId, conversationId } = useParams();
  const [manage, setManage] = useState(false);
  const [accessChannel, setAccessChannel] = useState<ChannelSummary>();
  const [pickerOpened, setPickerOpened] = useState(false);
  const picker = useInfiniteQuery({ ...workspaceListOptions(userId), enabled: pickerOpened });
  const [searchProjection, setSearchProjection] = useState<{
    channelId: string;
    messages: readonly TextHistoryMessage[];
  }>();
  const textMemory = useTextMemory();
  const [recentText, setRecentText] = useState<string[]>([]);
  const [textAccessNotice, setTextAccessNotice] = useState('');
  const withdrawText = useCallback(
    (revokedChannelId: string) => {
      textMemory?.forget(workspace.id, revokedChannelId);
      setSearchProjection((current) =>
        current?.channelId === revokedChannelId ? undefined : current,
      );
      setRecentText((ids) => ids.filter((id) => id !== revokedChannelId));
      setTextAccessNotice(
        'Quyền truy cập chat đã thay đổi. Nội dung kênh đã được xóa khỏi bộ nhớ.',
      );
      const queryKey = ['channels', userId, workspace.id, expiresAt];
      if (channelId === revokedChannelId) {
        navigate(`/workspaces/${workspace.id}`, { replace: true });
        void client.resetQueries({ queryKey });
      } else {
        void client.invalidateQueries({ queryKey });
      }
      void client.invalidateQueries({ queryKey: sessionKey });
    },
    [channelId, client, userId, workspace.id, expiresAt, navigate, textMemory],
  );
  const notified = useRef<unknown>(null);
  const canManage = workspace.role === 'OWNER' || workspace.role === 'ADMIN';
  const content = useInfiniteQuery(
    channelListOptions(client, userId, workspace.id, expiresAt, 'content'),
  );
  const management = useInfiniteQuery({
    ...channelListOptions(client, userId, workspace.id, expiresAt, 'manage'),
    enabled: manage && canManage,
  });
  useEffect(() => {
    const key = ['channels', userId, workspace.id, expiresAt];
    return () => {
      void client.cancelQueries({ queryKey: key });
      client.removeQueries({ queryKey: key });
    };
  }, [client, userId, workspace.id, expiresAt]);
  const failure = content.error ?? (manage ? management.error : null);
  useEffect(() => {
    if (!accessRejected(failure) || notified.current === failure) return;
    const current = client.getQueryData<AuthenticatedData | null>(sessionKey);
    if (current?.user.id !== userId || current.expiresAt !== expiresAt) return;
    notified.current = failure;
    if (failure.status === 401) client.setQueryData(sessionKey, null);
    else {
      textMemory?.forget(workspace.id);
      onAccessLost(message(failure));
    }
  }, [failure, client, userId, expiresAt, workspace.id, onAccessLost, textMemory]);

  const contentRefreshError = useTransientNotice(
    content.isRefetchError ? content.error : undefined,
  );
  const managementRefreshError = useTransientNotice(
    management.isRefetchError ? management.error : undefined,
  );
  const accessNotice = useTransientNotice(textAccessNotice);
  // A network failure keeps the current view. An explicit access denial removes it.
  const channels = accessRejected(content.error)
    ? []
    : [
        ...new Map(
          content.data?.pages.flatMap((page) => page.items).map((row) => [row.id, row]) ?? [],
        ).values(),
      ];
  const selected = channels.find((row) => row.id === channelId);
  const recordingRoute = /\/recordings(?:\/[^/]+)?\/?$/.test(location.pathname);
  const { data: session } = useQuery({ ...sessionOptions, enabled: false });
  const hasSession = session?.user.id === userId && session.expiresAt === expiresAt;
  const direct = useDirectWorkspace(
    workspace.id,
    hasSession ? session : null,
    conversationId,
    (id) => {
      setManage(false);
      mainCall.expand(false);
      navigate(`/workspaces/${workspace.id}/direct/${id}`);
    },
  );
  useEffect(() => {
    // An incomplete page cannot prove that a channel's access was withdrawn.
    if (
      !hasSession ||
      !content.isFetchedAfterMount ||
      !content.isSuccess ||
      content.isFetching ||
      content.data.pageParams[0] !== null ||
      content.data.pages.at(-1)?.nextCursor !== null
    )
      return;
    const readableIds = new Set(
      content.data.pages.flatMap((page) => page.items.map((row) => row.id)),
    );
    textMemory?.forgetMissingChannels(workspace.id, readableIds);
  }, [
    hasSession,
    content.isFetchedAfterMount,
    content.isSuccess,
    content.isFetching,
    content.data,
    workspace.id,
    textMemory,
  ]);
  const selectedTextId = !recordingRoute && selected?.type === 'TEXT' ? selected.id : undefined;
  // Keep only the current and most recently visited authorized TEXT channels mounted.
  const retainedText = hasSession
    ? [
        ...(selectedTextId ? [selectedTextId] : []),
        ...recentText.filter(
          (id) =>
            id !== selectedTextId && channels.some((row) => row.id === id && row.type === 'TEXT'),
        ),
      ].slice(0, 2)
    : [];
  if (
    retainedText.length !== recentText.length ||
    retainedText.some((id, i) => id !== recentText[i])
  )
    setRecentText(retainedText);

  function releaseHiddenText(requestedChannelId: string) {
    if (requestedChannelId !== selectedTextId || retainedText.length < 2) return false;
    setRecentText([requestedChannelId]);
    return true;
  }
  const panel: WorkspacePanel = selected
    ? {
        kind: recordingRoute ? 'recordings' : selected.type === 'TEXT' ? 'text' : 'live',
        channelId: selected.id,
      }
    : { kind: 'empty' };
  const liveRoute = location.pathname.endsWith('/live');
  const handledLiveRoute = useRef<string | undefined>(undefined);
  useEffect(
    () => () => {
      handledLiveRoute.current = undefined;
    },
    [],
  );
  useEffect(() => {
    if (!liveRoute) {
      handledLiveRoute.current = undefined;
      return;
    }
    if (!selected || handledLiveRoute.current === location.key) return;
    if (selected.type !== 'LIVE') {
      navigate(`/workspaces/${workspace.id}/channels/${selected.id}`, { replace: true });
      return;
    }
    const auth = client.getQueryData<AuthenticatedData | null>(sessionKey);
    if (
      auth?.user.id !== userId ||
      auth.expiresAt !== expiresAt ||
      Date.parse(expiresAt) <= Date.now()
    )
      return;
    handledLiveRoute.current = location.key;
    // Channel came from the current authenticated content list, never URL data alone.
    mainCall.setAuth(auth);
    const current = mainCall.getSnapshot();
    if (
      current.target &&
      current.phase !== 'idle' &&
      current.phase !== 'lobby' &&
      current.target.channelId !== selected.id
    ) {
      navigate(
        `/workspaces/${current.target.workspaceId}/channels/${current.target.channelId}/live`,
        { replace: true },
      );
      return;
    }
    mainCall.open({
      channelId: selected.id,
      channelName: selected.name,
      workspaceId: workspace.id,
    });
  }, [
    liveRoute,
    selected,
    location.key,
    client,
    userId,
    expiresAt,
    mainCall,
    workspace.id,
    navigate,
  ]);
  // Resolve a deep link across bounded pages; the existing More button can continue.
  useEffect(() => {
    if (
      channelId &&
      /^[a-f\d]{24}$/i.test(channelId) &&
      !selected &&
      !content.isError &&
      !content.isFetching &&
      content.hasNextPage &&
      (content.data?.pages.length ?? 0) < 10
    )
      void content.fetchNextPage({ cancelRefetch: false });
  }, [channelId, selected, content]);
  const managed = accessRejected(management.error)
    ? []
    : [
        ...new Map(
          management.data?.pages.flatMap((page) => page.items).map((row) => [row.id, row]) ?? [],
        ).values(),
      ];
  function select(channel: ChannelSummary) {
    setTextAccessNotice('');
    setManage(false);
    const channelPath = `/workspaces/${workspace.id}/channels/${channel.id}`;
    navigate(channel.type === 'LIVE' ? channelPath + '/live' : channelPath);
  }
  function refresh() {
    void content.refetch({ cancelRefetch: false });
    if (manage && canManage) void management.refetch({ cancelRefetch: false });
  }
  const selectedPanel = selected && (
    <section
      className={`channel-detail${selected.type === 'LIVE' ? ' flex min-h-80 flex-1 flex-col items-center justify-center text-center' : ''}`}
    >
      <h2>{selected.type === 'TEXT' ? 'Kênh trò chuyện' : 'Phòng trực tiếp'}</h2>
      <p>
        {selected.accessMode === 'PRIVATE'
          ? 'Chỉ thành viên được cấp quyền truy cập.'
          : 'Dành cho thành viên Workspace.'}
      </p>
      <p>Bạn có quyền truy cập kênh này.</p>
      {selected.type === 'LIVE' && (
        <button
          type="button"
          className="auth-primary mt-4"
          onClick={() => navigate(`/workspaces/${workspace.id}/channels/${selected.id}/live`)}
        >
          Vào phòng trực tiếp
        </button>
      )}
    </section>
  );
  return (
    <WorkspaceShell
      workspace={workspace}
      channels={channels.map((channel) => ({
        channel,
        canReadContent: true,
        canManageChannel: canManage,
      }))}
      panel={manage && canManage ? { kind: 'empty' } : panel}
      onSelectChannel={select}
      onSelectRecordings={(channel) => {
        setManage(false);
        mainCall.expand(false);
        navigate(recordingPageUrl(workspace.id, channel.id));
      }}
      onOpenWorkspaceList={() => navigate('/workspaces')}
      onPickerOpen={() => setPickerOpened(true)}
      workspaceChoices={{
        items: [
          ...new Map(
            (picker.data?.pages ?? []).flatMap((page) =>
              page.items.map((item) => [item.id, item] as const),
            ),
          ).values(),
        ],
        pending: picker.isPending,
        failed:
          picker.isError &&
          (!picker.data ||
            (picker.error instanceof WorkspaceApiError &&
              [401, 403, 404].includes(picker.error.status))),
        loadingMore: picker.isFetchingNextPage,
        ...(picker.hasNextPage && { onMore: () => void picker.fetchNextPage() }),
        onRetry: () => void picker.refetch(),
        onChoose: (item) => navigate(`/workspaces/${item.id}`),
      }}
      {...(session?.user.id === userId && {
        user: { displayName: session.user.displayName, role: workspace.role },
      })}
      searchMessages={
        !manage && selectedTextId && searchProjection?.channelId === selectedTextId
          ? searchProjection.messages
          : []
      }
      chatPanel={selectedPanel}
      directSidebar={direct.sidebar}
      membersPanel={
        <WorkspaceMembers
          key={`${userId}:${expiresAt}:${workspace.id}`}
          workspaceId={workspace.id}
          workspaceName={workspace.name}
          userId={userId}
          expiresAt={expiresAt}
          onAccessLost={() => onAccessLost('Quyền Workspace đã thay đổi.')}
        />
      }
      workspaceInvitationsPanel={
        canManage ? (
          <WorkspaceInvitations
            key={`${userId}:${expiresAt}:${workspace.id}`}
            workspaceId={workspace.id}
            userId={userId}
            expiresAt={expiresAt}
          />
        ) : null
      }
      retainedChatPanel={
        hasSession && retainedText.length > 0
          ? retainedText.map((id) => {
              const visible = !conversationId && id === selectedTextId && !(manage && canManage);
              return (
                <div
                  key={`${userId}:${expiresAt}:${id}`}
                  hidden={!visible}
                  className={visible ? 'flex min-h-0 flex-1 flex-col' : undefined}
                >
                  <TextChannel
                    channelId={id}
                    workspaceId={workspace.id}
                    channelName={channels.find((channel) => channel.id === id)?.name}
                    session={session}
                    selected={visible}
                    onAccessLost={withdrawText}
                    onSubscriptionBusy={releaseHiddenText}
                    onSearchProjection={setSearchProjection}
                  />
                </div>
              );
            })
          : undefined
      }
      callPanel={selectedPanel}
      persistentCallControls={account}
      createChannel={
        canManage ? (
          <CreateChannelForm
            compact
            workspaceId={workspace.id}
            userId={userId}
            onAccessLost={onAccessLost}
          />
        ) : undefined
      }
      workspaceActions={
        <>
          <button
            type="button"
            className="channel-list-button"
            onClick={refresh}
            aria-busy={content.isRefetching || management.isRefetching}
            disabled={content.isFetching || management.isFetching}
          >
            <WorkspaceIcon name="refresh" />
            {content.isRefetching || management.isRefetching ? 'Đang cập nhật…' : 'Cập nhật kênh'}
          </button>
          {contentRefreshError && !accessRejected(contentRefreshError) && (
            <p className="ws-muted" role="alert">
              Chưa cập nhật được danh sách kênh.
            </p>
          )}
          {canManage && (
            <button
              type="button"
              data-workspace-option
              className="channel-list-button"
              aria-pressed={manage}
              onClick={() => setManage(!manage)}
            >
              <WorkspaceIcon name="settings" />
              Quyền truy cập kênh
            </button>
          )}
        </>
      }
      sidebarStatus={
        <div className="channel-sidebar-status">
          {accessNotice && <p role="status">{accessNotice}</p>}
          {content.isPending && <p role="status">Đang tải kênh…</p>}
          {content.isLoadingError && <p role="alert">{message(content.error)}</p>}
          {content.isSuccess && channels.length === 0 && (
            <p role="status">
              {content.hasNextPage
                ? 'Chưa có kênh có thể truy cập trong các trang đã tải. Xem thêm để tiếp tục kiểm tra.'
                : 'Bạn chưa có kênh nào có thể truy cập.'}
            </p>
          )}
          {content.hasNextPage && (
            <button
              className="channel-list-button"
              disabled={content.isFetching}
              onClick={() => void content.fetchNextPage()}
            >
              {content.isFetchingNextPage ? 'Đang tải…' : 'Xem thêm kênh'}
            </button>
          )}
        </div>
      }
      contentOverride={
        manage && canManage ? (
          <section className="channel-management">
            <header>
              <h2>Quyền truy cập kênh</h2>
              <p>
                Thêm hoặc gỡ thành viên ở kênh riêng tư trong {workspace.name}. Kênh toàn Workspace
                dành cho mọi thành viên.
              </p>
            </header>
            {management.isPending && <p role="status">Đang tải danh sách quản trị…</p>}
            {management.isLoadingError && <p role="alert">{message(management.error)}</p>}
            {managementRefreshError && !accessRejected(managementRefreshError) && (
              <p role="alert">Chưa cập nhật được danh sách quản trị.</p>
            )}
            {management.isSuccess && managed.length === 0 && <p>Chưa có kênh trong trang này.</p>}
            {accessChannel && (
              <PrivateChannelAccess
                key={`${userId}:${expiresAt}:${workspace.id}:${accessChannel.id}`}
                workspaceId={workspace.id}
                channelId={accessChannel.id}
                channelName={accessChannel.name}
                userId={userId}
                expiresAt={expiresAt}
                onClose={() => setAccessChannel(undefined)}
              />
            )}
            {management.isSuccess && !managed.some((row) => row.accessMode === 'PRIVATE') && (
              <p>
                Chưa có kênh riêng tư trong danh sách đã tải. Các kênh toàn Workspace không cần cấp
                quyền riêng.
              </p>
            )}
            <ul className="channel-management-list">
              {managed
                .filter((row) => row.accessMode === 'PRIVATE')
                .map((row) => (
                  <li key={row.id}>
                    <div>
                      <strong>{row.name}</strong>
                      <p>
                        {row.type === 'LIVE' ? 'Phòng trực tiếp' : 'Kênh trò chuyện'} ·{' '}
                        {row.accessMode === 'PRIVATE' ? 'Riêng tư' : 'Toàn Workspace'}
                      </p>
                    </div>
                    {row.accessMode === 'PRIVATE' && (
                      <button type="button" onClick={() => setAccessChannel(row)}>
                        Quản lý quyền truy cập
                      </button>
                    )}
                    {'canReadContent' in row && row.canReadContent === true ? (
                      <span>Có quyền truy cập nội dung</span>
                    ) : (
                      <span>Chưa được cấp quyền truy cập nội dung</span>
                    )}
                  </li>
                ))}
            </ul>
            {management.hasNextPage && (
              <button
                className="channel-list-button"
                disabled={management.isFetching}
                onClick={() => void management.fetchNextPage()}
              >
                {management.isFetchingNextPage ? 'Đang tải…' : 'Xem thêm kênh quản trị'}
              </button>
            )}
          </section>
        ) : recordingRoute && selected ? (
          selected.type === 'LIVE' ? (
            <RecordingPage key={`${userId}:${expiresAt}:${selected.id}`} embedded />
          ) : (
            <p role="alert">Bản ghi chỉ có trong phòng họp trực tiếp.</p>
          )
        ) : conversationId ? (
          direct.panel
        ) : channelId && !selected ? (
          <section
            className="grid min-h-80 flex-1 content-center gap-3 p-6 text-center"
            role="status"
          >
            <h2 className="text-lg font-semibold">
              {content.isPending || content.isFetching
                ? 'Đang mở kênh…'
                : content.hasNextPage
                  ? 'Kênh chưa có trong các trang đã tải'
                  : 'Kênh không còn khả dụng'}
            </h2>
            <p>
              {content.isPending || content.isFetching
                ? 'Đang kiểm tra kênh và quyền truy cập…'
                : content.isError
                  ? message(content.error)
                  : content.hasNextPage
                    ? 'Dùng Xem thêm kênh để tiếp tục kiểm tra quyền truy cập.'
                    : 'Kênh không tồn tại hoặc bạn không có quyền truy cập.'}
            </p>
          </section>
        ) : undefined
      }
    />
  );
}
