import { StrictMode, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RecordingPage } from '../../../src/features/workspaces/RecordingPage';
import { WorkspaceShell } from '../../../src/features/workspaces/WorkspaceShell';
import {
  workspaceFixture,
  sidebarFixture,
} from '../../../src/features/workspaces/workspace-fixture';
import {
  RecordingControls,
  RecordingIndicator,
} from '../../../src/features/live/room/RecordingControls';
import { MeetingHeaderActions } from '../../../src/features/live/room/MeetingHeaderActions';
import type {
  RecordingRuntime,
  RecordingView,
} from '../../../src/features/live/runtime/recordingRuntime';
import '../../../src/styles/global.css';
import '../../../src/features/live/live-v11.css';
import '../../../src/features/live/meeting-v3.css';

// UI fixture only: no session, capture, server authority or R2. Never claim playback acceptance.
const channel = '/workspaces/' + '3'.repeat(24) + '/channels/' + '2'.repeat(24) + '/recordings';
const rows = [
  { recordingId: 'a'.repeat(24), sessionId: '1'.repeat(24), readyAt: '2026-12-19T03:30:00.000Z' },
  { recordingId: 'b'.repeat(24), sessionId: '1'.repeat(24), readyAt: '2026-12-18T04:15:00.000Z' },
];
window.fetch = async () =>
  new Response(JSON.stringify({ recordings: rows, cursor: null }), { status: 200 });
let state: RecordingView = {
  phase: 'ready',
  synchronized: true,
  pending: null,
  canControl: true,
  deadline: performance.now() + 3600_000,
  recording: {
    recordingId: 'a'.repeat(24),
    attemptId: '10000000-0000-4000-8000-000000000004',
    generation: 1,
    revision: 1,
    state: 'RECORDING',
    captureStartedAt: new Date().toISOString(),
    captureDeadlineAt: new Date(Date.now() + 3600_000).toISOString(),
    inputStoppedAt: null,
    cleanupPending: true,
  },
};
const listeners = new Set<() => void>();
function update(next: RecordingView) {
  state = next;
  for (const listener of listeners) listener();
}
const runtime = {
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot: () => state,
  refresh: async () => {},
  run: async () => update({ ...state, recording: { ...state.recording!, state: 'PROCESSING' } }),
  retry: async () => {},
} as unknown as RecordingRuntime;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
function FixtureRecordingWorkspace({ live = false }: { live?: boolean }) {
  const navigate = useNavigate();
  const source = {
    ...sidebarFixture.find(({ channel }) => channel.type === 'LIVE')!.channel,
    id: '2'.repeat(24),
    workspaceId: '3'.repeat(24),
    name: 'Test ghi hình',
  };
  return (
    <WorkspaceShell
      workspace={{ ...workspaceFixture, id: source.workspaceId, name: 'Recording Test Local' }}
      channels={[{ channel: source, canReadContent: true, canManageChannel: true }]}
      panel={{ kind: live ? 'live' : 'recordings', channelId: source.id }}
      onSelectChannel={() => navigate(channel.replace('/recordings', '/live'))}
      onSelectRecordings={() => navigate(channel)}
      onOpenWorkspaceList={() => {}}
      user={{ displayName: 'An Recording', role: 'OWNER' }}
      chatPanel={null}
      callPanel={null}
      persistentCallControls={null}
      contentOverride={live ? <p>Phòng họp fixture</p> : <RecordingPage embedded />}
    />
  );
}
export function App() {
  const [watch, setWatch] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const target = useRef<HTMLDivElement>(null);
  return (
    <QueryClientProvider client={client}>
      <div ref={target} className="live-v11 meeting-v3-screen flex h-screen flex-col">
        <div className="flex flex-wrap items-center gap-3 border-b bg-amber-50 p-3 text-xs text-amber-900">
          Fixture UI — không phải bằng chứng recording/R2 thật.
          <button onClick={() => dialog.current?.showModal()}>Mở điều khiển</button>
          <button onClick={() => update({ ...state, canControl: !state.canControl })}>
            Đổi host (fixture)
          </button>
          <button onClick={() => setWatch(!watch)}>Đổi trang (fixture)</button>
          <button
            onClick={() => update({ ...state, recording: { ...state.recording!, state: 'READY' } })}
          >
            Hoàn tất (fixture)
          </button>
        </div>
        <div className="flex justify-end border-b p-3">
          <MeetingHeaderActions
            target={target}
            theme="light"
            onToggleTheme={() => {}}
            onMinimize={() => {}}
            count={2}
          >
            <RecordingIndicator runtime={runtime} compact />
          </MeetingHeaderActions>
        </div>
        <dialog ref={dialog} className="meeting-settings-dialog" aria-label="Ghi hình">
          <header>
            <h3>Ghi hình</h3>
            <button aria-label="Đóng ghi hình" onClick={() => dialog.current?.close()}>
              ×
            </button>
          </header>
          <RecordingControls runtime={runtime} onOpenPlayback={() => dialog.current?.close()} />
        </dialog>
        <div className="min-h-0 flex-1 [&_.ws-v8]:h-full!">
          <MemoryRouter
            key={String(watch)}
            initialEntries={[channel + (watch ? '/' + rows[0]!.recordingId : '')]}
          >
            <Routes>
              <Route
                path="/workspaces/:workspaceId/channels/:channelId/recordings"
                element={<FixtureRecordingWorkspace />}
              />
              <Route
                path="/workspaces/:workspaceId/channels/:channelId/recordings/:recordingId"
                element={<FixtureRecordingWorkspace />}
              />
              <Route
                path="/workspaces/:workspaceId/channels/:channelId/live"
                element={<FixtureRecordingWorkspace live />}
              />
            </Routes>
          </MemoryRouter>
        </div>
      </div>
    </QueryClientProvider>
  );
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
