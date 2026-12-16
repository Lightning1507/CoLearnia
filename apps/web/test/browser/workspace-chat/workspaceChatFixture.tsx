import { StrictMode, useState, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { TextHistoryMessage } from '@colearnia/contracts';
import { WorkspaceIcon } from '../../../src/features/workspaces/WorkspaceIcon';
import { WorkspaceShell } from '../../../src/features/workspaces/WorkspaceShell';
import {
  sidebarFixture,
  workspaceFixture,
} from '../../../src/features/workspaces/workspace-fixture';
import { ChatConnectionStatus } from '../../../src/features/text/ChatConnectionStatus';
import { ThreadPanel } from '../../../src/features/text/ThreadPanel';
import { TextTimeline } from '../../../src/features/text/TextTimeline';
import { createTextFixture } from '../../../src/features/text/text-fixture';
import { NavigateDirect } from '../../../src/features/direct/DirectNavigation';
import '../../../src/features/direct/direct.css';
import '../../../src/styles/global.css';

const channel = sidebarFixture.find(({ channel }) => channel.type === 'TEXT')!.channel;
const viewer = '200000000000000000000007';
const fixture = createTextFixture(channel.id, viewer);
const port = fixture.port('messages');
const connection = new URLSearchParams(location.search).get('connection');
const names = ['Minh Anh', 'Hoàng Quân', 'Thảo Linh', 'Ngọc Hà'];
const messages: TextHistoryMessage[] = names.map((name, index) => ({
  id: String(index + 1).repeat(24),
  channelId: channel.id,
  conversationId: '200000000000000000000001',
  rootMessageId: null,
  clientMessageId: crypto.randomUUID(),
  senderId: index === 0 ? viewer : String(index + 4).repeat(24),
  senderDisplayName: name,
  createdAt: '2026-12-16T08:20:00Z',
  commitSeq: index + 1,
  replyCount: index === 1 ? 3 : 0,
  text: [
    'Mọi người cùng trao đổi nội dung tuần này nhé.',
    'Mình đã tổng hợp các ý chính. Có thể thảo luận thêm trong thread này.',
    'Mình gửi ghi chú để nhóm cùng xem.\nDòng thứ hai được giữ nguyên.',
    'Nội dung dài kiểm thử: ' +
      'Một đoạn tin nhắn cần tận dụng chiều ngang của khung chat. '.repeat(12),
  ][index]!,
}));

export function WorkspaceChatFixture() {
  const [selected, setSelected] = useState('');
  const picker = useRef<HTMLDialogElement>(null);
  const [thread, setThread] = useState<TextHistoryMessage>();
  const [threadWidth, setThreadWidth] = useState(380);
  const opener = useRef<HTMLButtonElement | null>(null);
  return (
    <WorkspaceShell
      workspace={{ ...workspaceFixture, name: 'Workspace · dữ liệu kiểm thử' }}
      channels={sidebarFixture}
      panel={{ kind: 'text', channelId: channel.id }}
      onSelectChannel={() => {}}
      onOpenWorkspaceList={() => {}}
      persistentCallControls={null}
      callPanel={null}
      directSidebar={
        <section className="ws-channel-group" aria-label="Trò chuyện riêng">
          <div className="ws-section-heading">
            <h2>Trò chuyện</h2>
            <button
              type="button"
              className="ws-icon-button ws-small"
              aria-label="Bắt đầu trò chuyện riêng"
              aria-haspopup="dialog"
              onClick={() => picker.current?.showModal()}
            >
              <WorkspaceIcon name="plus" />
            </button>
          </div>
          <dialog
            ref={picker}
            className="direct-picker"
            aria-label="Chọn người trò chuyện · dữ liệu kiểm thử"
          >
            <h2>Trò chuyện mới</h2>
            <p>Dữ liệu kiểm thử</p>
            {names.map((name, index) => (
              <button
                type="button"
                key={name}
                onClick={() => {
                  setSelected(String(index));
                  picker.current?.close();
                }}
              >
                {name}
              </button>
            ))}
            <button type="button" onClick={() => picker.current?.close()}>
              Đóng
            </button>
          </dialog>
          <ul className="direct-list">
            {names.map((name, index) => (
              <li key={name}>
                <NavigateDirect
                  id={String(index)}
                  selected={selected === String(index)}
                  onSelect={setSelected}
                >
                  <span className="ws-monogram ws-avatar" aria-hidden="true">
                    {name
                      .split(' ')
                      .map((n) => n[0])
                      .join('')}
                  </span>
                  <span className="ws-truncate">{name}</span>
                </NavigateDirect>
              </li>
            ))}
          </ul>
        </section>
      }
      chatPanel={
        <section className="text-channel text-with-thread">
          <div className="text-channel-main">
            <ChatConnectionStatus
              initial={connection === 'loading'}
              offline={connection === 'offline'}
              onRetry={() => location.assign(location.pathname)}
            />
            {connection !== 'loading' && (
              <TextTimeline
                connected={connection !== 'offline'}
                port={port}
                senderId={viewer}
                displayName="Minh Anh"
                channelName={channel.name}
                projection={messages}
                onOpenThread={(message, button) => {
                  opener.current = button;
                  setThread(message);
                }}
              />
            )}
          </div>
          {thread && (
            <ThreadPanel
              preferredWidth={threadWidth}
              onWidthChange={setThreadWidth}
              onClose={() => {
                setThread(undefined);
                opener.current?.focus();
              }}
            >
              <header>
                <h2>Thread</h2>
                <button
                  className="text-thread-close"
                  aria-label="Đóng thread"
                  title="Đóng thread"
                  onClick={() => {
                    setThread(undefined);
                    opener.current?.focus();
                  }}
                >
                  <WorkspaceIcon name="close" />
                </button>
              </header>
              <div className="text-thread-root">
                <strong>{thread.senderDisplayName}</strong>
                <p>{thread.text}</p>
              </div>
              <TextTimeline
                port={port}
                senderId={viewer}
                displayName="Minh Anh"
                projection={[]}
                rootMessageId={thread.id}
                scope={'thread:' + thread.id}
              />
            </ThreadPanel>
          )}
        </section>
      }
    />
  );
}
if (import.meta.env.DEV)
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <WorkspaceChatFixture />
    </StrictMode>,
  );
