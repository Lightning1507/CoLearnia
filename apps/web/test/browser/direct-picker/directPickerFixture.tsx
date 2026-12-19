import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useDirectWorkspace } from '../../../src/features/direct/DirectWorkspace';
import { WorkspaceShell } from '../../../src/features/workspaces/WorkspaceShell';
import {
  currentUserFixture,
  workspaceFixture,
} from '../../../src/features/workspaces/workspace-fixture';
import '../../../src/styles/global.css';

// UI-only fixture: actual hook/API parsers/dialog/shell, synthetic HTTP responses.
// This does not prove server ACL, database persistence or socket interoperability.
const id = (n: number) => String(n).padStart(24, '0');
const peers = Array.from({ length: 19 }, (_, n) => ({
  userId: id(n + 10),
  membershipId: id(n + 100),
  incarnation: 1,
  revision: 1,
  displayName: n === 18 ? 'Đặng Ánh' : n === 0 ? 'Minh An' : `Thành viên ${n}`,
  role: 'MEMBER',
  canChangeRole: false,
  canRemove: false,
}));
const controls = {
  failNextPage: true,
  failInitial: new URLSearchParams(location.search).has('initialError'),
  empty: new URLSearchParams(location.search).has('empty'),
  openRequests: [] as string[],
  selected: '',
  completeOpen: (_ok: boolean) => {},
};
const response = (data: unknown) => Response.json({ data, requestId: crypto.randomUUID() });
const failure = () =>
  Response.json(
    {
      error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'Fixture failure' },
      requestId: crypto.randomUUID(),
    },
    { status: 503 },
  );
const originalFetch = window.fetch.bind(window);
if (import.meta.env.DEV) {
  Object.assign(window, { directPickerFixture: controls });
  window.fetch = async (input, init) => {
    const url = new URL(String(input), location.origin);
    if (url.pathname.endsWith('/members')) {
      if (controls.failInitial) {
        return failure();
      }
      const next = url.searchParams.has('after');
      if (next && controls.failNextPage) {
        controls.failNextPage = false;
        return failure();
      }
      return response({
        items: controls.empty ? [] : next ? [peers[17], peers[18]] : peers.slice(0, 18),
        nextCursor: controls.empty || next ? null : 'next-page',
      });
    }
    if (url.pathname.endsWith('/direct-conversations')) {
      const conversation = (recipientId: string) => ({
        id: id(500),
        workspaceId: workspaceFixture.id,
        recipientId,
      });
      if (init?.method === 'POST') {
        const { recipientId } = JSON.parse(String(init.body)) as { recipientId: string };
        controls.openRequests.push(recipientId);
        // Intentionally resolve even after abort to exercise the hook's late-result fence.
        return new Promise<Response>((resolve) => {
          controls.completeOpen = (ok) =>
            resolve(ok ? response(conversation(recipientId)) : failure());
        });
      }
      return response({
        conversations: controls.empty ? [] : [conversation(peers[0]!.userId)],
        nextBefore: null,
      });
    }
    return originalFetch(input, init);
  };
}
const session = {
  user: currentUserFixture,
  expiresAt: '2099-01-01T00:00:00Z',
  csrfToken: 'synthetic-fixture',
};
export function DirectPickerFixture() {
  const [selected, setSelected] = useState('');
  const direct = useDirectWorkspace(workspaceFixture.id, session, undefined, (conversationId) => {
    controls.selected = conversationId;
    setSelected(conversationId);
  });
  return (
    <WorkspaceShell
      workspace={workspaceFixture}
      channels={[]}
      panel={{ kind: 'empty' }}
      onSelectChannel={() => {}}
      onOpenWorkspaceList={() => {}}
      directSidebar={direct.sidebar}
      contentOverride={<p data-selected={selected}>Dữ liệu kiểm thử giao diện</p>}
      chatPanel={null}
      callPanel={null}
      persistentCallControls={null}
    />
  );
}
if (import.meta.env.DEV)
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <QueryClientProvider client={new QueryClient()}>
        <DirectPickerFixture />
      </QueryClientProvider>
    </StrictMode>,
  );
