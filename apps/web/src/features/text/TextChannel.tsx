import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { AuthenticatedData, TextHistoryMessage } from '@colearnia/contracts';
import { io } from 'socket.io-client';
import { WorkspaceIcon } from '../workspaces/WorkspaceIcon';
import { TextTimeline } from './TextTimeline';
import { ThreadPanel } from './ThreadPanel';
import { ChatConnectionStatus } from './ChatConnectionStatus';
import { createTextAttachmentApi } from './text-attachment-api';
import { createTextApi } from './text-api';
import { createTextSynchronizer, type TextSyncState } from './text-sync';
import { createTextConnection } from './text-connection';
import { useTextMemory } from './text-memory';
import { ChatImage } from './ChatImage';
import { TextAttachmentDownload } from './TextAttachmentDownload';

// Bounded in-memory projection. These budgets do not establish server capacity.
const limits = {
  events: 128,
  messages: 500,
  bytes: 2_000_000,
  pages: 64,
  pageSize: 30,
  roundMs: 12_000,
};
const narrowQuery = '(max-width: 900px)';
function watchNarrow(changed: () => void) {
  const query = window.matchMedia?.(narrowQuery);
  query?.addEventListener('change', changed);
  return () => query?.removeEventListener('change', changed);
}
function isNarrow() {
  return window.matchMedia?.(narrowQuery).matches ?? false;
}

export function TextChannel({
  channelId,
  workspaceId,
  channelName,
  session,
  selected,
  onAccessLost,
  onSubscriptionBusy,
  onSearchProjection,
  rootMessage,
}: {
  channelId: string;
  workspaceId?: string;
  channelName?: string | undefined;
  session: AuthenticatedData;
  selected: boolean;
  onAccessLost: (channelId: string) => void;
  onSubscriptionBusy: (channelId: string) => boolean;
  rootMessage?: TextHistoryMessage;
  onSearchProjection?: (projection: {
    channelId: string;
    messages: readonly TextHistoryMessage[];
  }) => void;
}) {
  const memory = useTextMemory();
  const narrow = useSyncExternalStore(watchNarrow, isNarrow, () => false);
  const [state, setState] = useState<TextSyncState>({
    phase: 'idle',
    messages: [],
    checkpoint: undefined,
    olderCursor: null,
  });
  const [runtime, setRuntime] = useState<{
    api: ReturnType<typeof createTextApi>;
    attachments: ReturnType<typeof createTextAttachmentApi>;
    controller: ReturnType<typeof createTextSynchronizer>;
    disconnect: () => void;
  }>();
  const [opened, setOpened] = useState(false);
  const [syncAttempt, setSyncAttempt] = useState(0);
  const [socketOnline, setSocketOnline] = useState(false);
  const [error, setError] = useState('');
  const [threadRoot, setThreadRoot] = useState<TextHistoryMessage>();
  const [threadWidth, setThreadWidth] = useState(380);
  const threadOpener = useRef<HTMLElement | null>(null);
  const restoreThreadFocus = useRef(false);
  function closeThread() {
    restoreThreadFocus.current = true;
    setThreadRoot(undefined);
  }
  useLayoutEffect(() => {
    if (threadRoot || !restoreThreadFocus.current) return;
    restoreThreadFocus.current = false;
    if (selected && threadOpener.current?.isConnected) threadOpener.current.focus();
  }, [threadRoot, selected]);
  const [wasSelected, setWasSelected] = useState(selected);
  if (wasSelected !== selected) {
    setWasSelected(selected);
    if (!selected) setThreadRoot(undefined);
  }
  const connectionRef = useRef<ReturnType<typeof createTextConnection> | null>(null);
  useEffect(() => {
    if (selected && onSearchProjection)
      onSearchProjection({ channelId, messages: state.phase === 'live' ? state.messages : [] });
  }, [channelId, onSearchProjection, selected, state.messages, state.phase]);
  const reportAccessLost = useEffectEvent(() => onAccessLost(channelId));
  const isSelected = useEffectEvent(() => selected);
  const releaseHidden = useEffectEvent(() => selected && onSubscriptionBusy(channelId));
  useEffect(() => {
    let active = true;
    const origin = new URL(import.meta.env.VITE_API_BASE_URL ?? '/api/v1', window.location.href)
      .origin;
    const socket = io(origin, {
      autoConnect: false,
      transports: ['websocket'],
      withCredentials: true,
      auth: {
        csrfToken: session.csrfToken,
        textSenderNames: true,
        textAttachments: true,
        textPersistentSubscription: true,
      },
    });
    const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';
    const api = createTextApi(
      socket,
      channelId,
      session.csrfToken,
      base,
      fetch,
      rootMessage?.id ?? null,
    );
    const attachments = createTextAttachmentApi(base, channelId, session.csrfToken);
    const controller = createTextSynchronizer(
      api.sync,
      channelId,
      limits,
      (value) => {
        if (active) {
          setState(value);
          if (value.phase === 'live') setOpened(true);
          if (value.phase === 'revoked' || value.phase === 'blocked')
            connectionRef.current?.disconnect();
          if (value.phase === 'revoked') reportAccessLost();
        }
      },
      () => {
        if (!active || !isSelected()) return;
        releaseHidden();
        return () => active && isSelected();
      },
      rootMessage?.id ?? null,
    );
    const connection = createTextConnection(socket, controller, {
      connected() {
        if (!active) return;
        setRuntime({ api, attachments, controller, disconnect: connection.disconnect });
        setSocketOnline(true);
        setError('');
      },
      unavailable() {
        if (active) setError('Chưa kết nối được dịch vụ chat. Hãy kiểm tra phiên và thử lại.');
      },
      accessLost() {
        if (!active) return;
        setState({ phase: 'revoked', messages: [], checkpoint: undefined, olderCursor: null });
        reportAccessLost();
      },
    });
    const onDisconnect = () => setSocketOnline(false);
    socket.on('disconnect', onDisconnect);
    connectionRef.current = connection;
    socket.connect();
    return () => {
      active = false;
      socket.off('disconnect', onDisconnect);
      if (connectionRef.current === connection) connectionRef.current = null;
      connection.dispose();
    };
  }, [channelId, session.csrfToken, syncAttempt, rootMessage?.id]);

  if (state.phase === 'revoked') return <p role="alert">Bạn không còn quyền đọc kênh này.</p>;
  if (state.phase === 'blocked')
    return (
      <div role="alert">
        <p>Không thể tải thêm tin nhắn.</p>
        <button
          type="button"
          onClick={() => {
            setRuntime(undefined);
            setOpened(false);
            setSocketOnline(false);
            setError('');
            setState({ phase: 'idle', messages: [], checkpoint: undefined, olderCursor: null });
            setSyncAttempt((value) => value + 1);
          }}
        >
          Tải lại cuộc trò chuyện
        </button>
      </div>
    );
  return (
    <div
      className={rootMessage ? 'text-channel text-thread-content' : 'text-channel text-with-thread'}
    >
      <div className="text-channel-main" inert={!rootMessage && selected && !!threadRoot && narrow}>
        {rootMessage && (
          <article className="text-thread-root" aria-label="Tin nhắn gốc">
            <strong>{rootMessage.senderDisplayName ?? 'Tin nhắn gốc'}</strong>
            <p>{rootMessage.text}</p>
            {rootMessage.attachments?.map((file) => (
              <div key={file.fileId}>
                {runtime && file.mimeType.startsWith('image/') && (
                  <ChatImage
                    api={runtime.attachments}
                    fileId={file.fileId}
                    name={file.originalName}
                    byteSize={file.byteSize}
                    enabled={selected && socketOnline && state.phase === 'live'}
                  />
                )}
                {file.originalName}{' '}
                {runtime && (
                  <TextAttachmentDownload
                    api={runtime.attachments}
                    fileId={file.fileId}
                    name={file.originalName}
                    enabled={selected && socketOnline && state.phase === 'live'}
                  />
                )}
              </div>
            ))}
          </article>
        )}
        <ChatConnectionStatus
          needsRetry={state.phase === 'resync'}
          initial={!opened && state.phase !== 'live'}
          offline={opened && !socketOnline}
          {...(error ? { error: 'Không thể kết nối. Vui lòng thử lại.' } : {})}
          onRetry={() => connectionRef.current?.retry()}
        />
        {runtime && opened && (
          <TextTimeline
            {...(!rootMessage && {
              onOpenThread: (message: TextHistoryMessage, opener: HTMLButtonElement) => {
                threadOpener.current = opener;
                setThreadRoot(message);
              },
            })}
            {...(rootMessage && { rootMessageId: rootMessage.id })}
            attachmentApi={runtime.attachments}
            port={{
              history: async () => state.messages,
              send: async (payload, signal) => {
                try {
                  const message = await runtime.api.send(payload, signal);
                  signal.throwIfAborted();
                  if (runtime.controller.snapshot().phase === 'live')
                    runtime.controller.confirm(message);
                  else await runtime.controller.reconcile();
                  return message;
                } catch (failure) {
                  if (
                    !signal.aborted &&
                    failure &&
                    typeof failure === 'object' &&
                    'code' in failure &&
                    ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(String(failure.code))
                  ) {
                    runtime.controller.stop();
                    runtime.disconnect();
                    onAccessLost(channelId);
                    setState({
                      phase: 'revoked',
                      messages: [],
                      checkpoint: undefined,
                      olderCursor: null,
                    });
                  }
                  throw failure;
                }
              },
            }}
            senderId={session.user.id}
            displayName={session.user.displayName}
            projection={state.messages}
            visible={selected}
            connected={socketOnline && state.phase === 'live'}
            channelName={channelName}
            {...(!rootMessage &&
              memory &&
              workspaceId && { memory, scope: workspaceId + ':' + channelId })}
            {...(state.olderCursor &&
              state.phase === 'live' && { onLoadOlder: () => void runtime.controller.loadOlder() })}
          />
        )}
      </div>
      {!rootMessage && selected && threadRoot && (
        <ThreadPanel
          onClose={closeThread}
          preferredWidth={threadWidth}
          onWidthChange={setThreadWidth}
        >
          <header>
            <h2>Trả lời</h2>
            <button
              type="button"
              autoFocus
              className="text-thread-close"
              aria-label="Đóng thread"
              title="Đóng thread"
              onClick={closeThread}
            >
              <WorkspaceIcon name="close" />
            </button>
          </header>
          <TextChannel
            key={threadRoot.id}
            channelId={channelId}
            channelName={channelName}
            session={session}
            selected={selected}
            rootMessage={threadRoot}
            onAccessLost={() => setThreadRoot(undefined)}
            onSubscriptionBusy={onSubscriptionBusy}
          />
        </ThreadPanel>
      )}
    </div>
  );
}
