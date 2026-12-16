import { StrictMode, useState, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { TextHistoryMessage } from '@colearnia/contracts';
import { WorkspaceShell } from '../../../src/features/workspaces/WorkspaceShell';
import {
  sidebarFixture,
  workspaceFixture,
} from '../../../src/features/workspaces/workspace-fixture';
import { TextTimeline } from '../../../src/features/text/TextTimeline';
import { createTextFixture } from '../../../src/features/text/text-fixture';
import { NavigateDirect } from '../../../src/features/direct/DirectNavigation';
import '../../../src/features/direct/direct.css';
import '../../../src/styles/global.css';

const channel = sidebarFixture.find(({ channel }) => channel.type === 'TEXT')!.channel;
const viewer = '200000000000000000000007';
const fixture = createTextFixture(channel.id, viewer);
const port = fixture.port('messages');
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
  const [selected, setSelected] = useState('0');
  const [thread, setThread] = useState<TextHistoryMessage>();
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
      }
      chatPanel={
        <section className="text-channel text-with-thread">
          <div className="text-channel-main">
            <TextTimeline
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
          </div>
          {thread && (
            <aside className="text-thread-panel" aria-label="Thread kiểm thử">
              <header>
                <h2>Thread</h2>
                <button
                  onClick={() => {
                    setThread(undefined);
                    opener.current?.focus();
                  }}
                >
                  Đóng thread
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
            </aside>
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
