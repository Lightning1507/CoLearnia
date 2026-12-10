import { useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import type { AuthenticatedData, TextHistoryMessage, DirectMessage } from '@colearnia/contracts';
import { TextTimeline } from '../text/TextTimeline';
import { createTextAttachmentApi } from '../text/text-attachment-api';
import { createTextConnection } from '../text/text-connection';
import { createDirectApi } from './direct-api';
import { createDirectSync, type DirectSyncState } from './direct-sync';
import { useTransientNotice } from '../../app/useTransientNotice';

function directTimelineMessage(
  message: DirectMessage,
  senderId: string,
  senderName: string,
  recipientName: string,
): TextHistoryMessage {
  // Presentation DTO only: channelId is not sent to any API or used for authority.
  return {
    ...message,
    channelId: message.conversationId,
    rootMessageId: null,
    replyCount: 0,
    senderDisplayName: message.senderId === senderId ? senderName : recipientName,
  };
}
export function DirectConversation({
  workspaceId,
  conversationId,
  recipientName,
  session,
  onRevoked,
}: {
  workspaceId: string;
  conversationId: string;
  recipientName: string;
  session: AuthenticatedData;
  onRevoked(): void;
}) {
  const [state, setState] = useState<DirectSyncState>({
    phase: 'syncing',
    messages: [],
    older: null,
  });
  const [runtime, setRuntime] = useState<{
    sync: ReturnType<typeof createDirectSync>;
    api: ReturnType<typeof createDirectApi>;
    attachments: ReturnType<typeof createTextAttachmentApi>;
    connection: ReturnType<typeof createTextConnection>;
  }>();
  const [online, setOnline] = useState(false),
    [error, setError] = useState('');
  const notice = useTransientNotice(error);
  useEffect(() => {
    let active = true;
    const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';
    const socket = io(new URL(base, window.location.href).origin, {
      autoConnect: false,
      transports: ['websocket'],
      auth: { csrfToken: session.csrfToken },
    });
    const scope = { workspaceId, conversationId },
      api = createDirectApi(session.csrfToken, base);
    const sync = createDirectSync(scope, api.attach(socket, scope), (next) => {
      if (!active) return;
      setState(next);
      if (next.phase === 'revoked') {
        connection.disconnect();
        onRevoked();
      }
    });
    const attachments = createTextAttachmentApi(base, '', session.csrfToken, undefined, scope);
    const connection = createTextConnection(socket, sync, {
      connected() {
        if (active) {
          setRuntime({ api, sync, connection, attachments });
          setOnline(true);
          setError('');
        }
      },
      unavailable() {
        if (active) setError('Chưa kết nối được trò chuyện riêng.');
      },
      accessLost() {
        if (active) {
          setState({ phase: 'revoked', messages: [], older: null });
          onRevoked();
        }
      },
    });
    const disconnected = () => {
      if (active) setOnline(false);
    };
    socket.on('disconnect', disconnected);
    socket.connect();
    return () => {
      active = false;
      socket.off('disconnect', disconnected);
      connection.dispose();
    };
  }, [workspaceId, conversationId, session.csrfToken, onRevoked]);
  if (state.phase === 'revoked')
    return (
      <section className="direct-panel" role="alert">
        <h2>Hội thoại không còn khả dụng</h2>
        <p>
          Cả hai người cần còn là thành viên Workspace để đọc và gửi tin. Có thể chọn lại hội thoại
          sau khi quyền được khôi phục.
        </p>
      </section>
    );
  const projection = state.messages.map((m) =>
    directTimelineMessage(m, session.user.id, session.user.displayName, recipientName),
  );
  return (
    <section className="direct-panel">
      <header>
        <h2>{recipientName}</h2>
        <p>
          Trò chuyện riêng · {online && state.phase === 'live' ? 'Đã kết nối' : 'Đang chờ đồng bộ'}
        </p>
      </header>
      {(state.phase !== 'live' || !online || notice) && (
        <div className="text-channel-status" role={notice ? 'alert' : 'status'}>
          <p>
            {notice ||
              (state.phase === 'blocked'
                ? 'Bộ nhớ hội thoại đã đạt giới hạn. Đóng và mở lại để tải các tin gần nhất.'
                : 'Đang đồng bộ trò chuyện riêng…')}
          </p>
          {state.phase !== 'blocked' && (
            <button type="button" onClick={() => runtime?.connection.retry()}>
              Thử kết nối lại
            </button>
          )}
        </div>
      )}
      {runtime && state.phase !== 'blocked' && (
        <TextTimeline
          direct
          channelName={recipientName}
          senderId={session.user.id}
          displayName={session.user.displayName}
          projection={projection}
          connected={online && state.phase === 'live'}
          attachmentApi={runtime.attachments}
          {...(state.older && { onLoadOlder: () => void runtime.sync.loadOlder() })}
          port={{
            history: async () => projection,
            send: async (payload, signal) => {
              try {
                const message = await runtime.api.send(
                  { workspaceId, conversationId },
                  payload,
                  signal,
                );
                runtime.sync.confirm(message);
                return directTimelineMessage(
                  message,
                  session.user.id,
                  session.user.displayName,
                  recipientName,
                );
              } catch (failure) {
                if (
                  !signal.aborted &&
                  failure &&
                  typeof failure === 'object' &&
                  'code' in failure &&
                  ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(String(failure.code))
                ) {
                  runtime.sync.stop();
                  runtime.connection.disconnect();
                  setState({ phase: 'revoked', messages: [], older: null });
                  onRevoked();
                }
                throw failure;
              }
            },
          }}
        />
      )}
    </section>
  );
}
