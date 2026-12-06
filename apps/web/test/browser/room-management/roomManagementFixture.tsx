import { StrictMode, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { CallControllerOwner } from '../../../src/features/live/runtime/callController';
import { CallControllerProvider } from '../../../src/features/live/runtime/CallControllerProvider';
import { DiscussionRuntime } from '../../../src/features/live/runtime/discussionRuntime';
import { RoomShell } from '../../../src/features/live/room/RoomShell';
import {
  RoomManagementPanel,
  CurrentHost,
} from '../../../src/features/live/room/RoomManagementPanel';
import { RoomCollaborationPanel } from '../../../src/features/live/room/RoomCollaborationSlots';
import { roomProjection, roomCursor, eligibilityParticipants } from './fixtures';
import type { SessionProjectionState } from '../../../src/features/live/runtime/sessionProjectionRuntime';
import '../../../src/styles/global.css';
import '../../../src/features/live/live-v11.css';

// UI/protocol fixture only: no auth, server, capture, private artifact or RTP.
let snapshot: SessionProjectionState = {
  status: 'ready',
  projection: roomProjection,
  cursor: roomCursor(),
};
const listeners = new Set<() => void>();
const projection = {
  getSnapshot: () => snapshot,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  resync: () => {},
};
const lifetime = new AbortController();
const runtime = new DiscussionRuntime(
  projection,
  async (event, input) =>
    event === 'session.eligibility'
      ? {
          requestId: input.requestId,
          data: {
            status: 'completed',
            result: {
              policyRevision: snapshot.cursor!.policyRevision,
              participants: eligibilityParticipants,
            },
          },
        }
      : {
          requestId: input.requestId,
          error: { code: 'CONFLICT', message: 'Fixture stale outcome' },
        },
  lifetime.signal,
);
const owner = new CallControllerOwner();
const handle = await owner.acquire(roomCursor(), () => () => {});
const dispose = () => {
  lifetime.abort();
  owner.shutdown();
};
window.addEventListener('pagehide', dispose, { once: true });
export function App() {
  const { projection: view } = useSyncExternalStore(projection.subscribe, projection.getSnapshot);
  const [panel, setPanel] = useState<'participants' | 'chat' | 'board' | undefined>('participants');
  const [dark, setDark] = useState(false);
  return (
    <CallControllerProvider owner={owner}>
      <div
        className="live-v11"
        data-workspace-theme={dark ? 'dark' : 'light'}
        style={{ height: '100vh' }}
      >
        <RoomShell
          channelName="SCRUM-120 · UI fixture"
          sessionId={handle.identity.sessionId}
          meetingLayout
          participantProjection={view ?? undefined}
          participantNames={{}}
          localParticipantId={handle.identity.participantId}
          stage={<p>Fixture UI: không có server, mic/camera hoặc RTP thật.</p>}
          header={{ description: <CurrentHost projection={view} /> }}
          controls={
            <>
              <button type="button" onClick={() => setDark(!dark)}>
                Đổi theme
              </button>
              <button
                type="button"
                onClick={() => {
                  snapshot = snapshot.projection
                    ? { status: 'syncing', projection: null, cursor: null }
                    : { status: 'ready', projection: roomProjection, cursor: roomCursor() };
                  for (const listener of listeners) listener();
                }}
              >
                Đổi trạng thái đồng bộ
              </button>
            </>
          }
          secondaryControls={
            <>
              {(['participants', 'chat', 'board'] as const).map((p) => (
                <button type="button" key={p} onClick={() => setPanel(p)}>
                  {p === 'participants' ? 'Người tham gia' : p === 'chat' ? 'Chat' : 'Bảng'}
                </button>
              ))}
            </>
          }
          sidePanel={
            panel
              ? {
                  label:
                    panel === 'participants'
                      ? 'Người tham gia'
                      : panel === 'chat'
                        ? 'Chat cuộc họp'
                        : 'Bảng cộng tác',
                  onBackToStage: () => setPanel(undefined),
                  content:
                    panel === 'participants' ? (
                      <RoomManagementPanel runtime={runtime} projection={view} />
                    ) : (
                      <RoomCollaborationPanel kind={panel} projection={view} />
                    ),
                }
              : undefined
          }
        />
      </div>
    </CallControllerProvider>
  );
}
const root = createRoot(document.getElementById('root')!);
root.render(
  <StrictMode>
    <App />
  </StrictMode>,
);
import.meta.hot?.dispose(() => {
  window.removeEventListener('pagehide', dispose);
  root.unmount();
  dispose();
});
