import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { RecordingStatus, SessionProjection } from '@colearnia/contracts';
import { roomProjection, roomCursor, memberId } from '../room-management/fixtures';
import type { SessionProjectionState } from '../../../src/features/live/runtime/sessionProjectionRuntime';
import { RecordingRuntime } from '../../../src/features/live/runtime/recordingRuntime';
import { RecordingControls } from '../../../src/features/live/room/RecordingControls';
import { RoomShell } from '../../../src/features/live/room/RoomShell';
import { CallControllerOwner } from '../../../src/features/live/runtime/callController';
import { CallControllerProvider } from '../../../src/features/live/runtime/CallControllerProvider';
import '../../../src/styles/global.css';
import '../../../src/features/live/live-v11.css';

// Local UI/protocol fixture only. No auth, server recorder, capture, media or R2.
let view: SessionProjection = roomProjection;
let snapshot: SessionProjectionState = {
  status: 'ready',
  projection: view,
  cursor: roomCursor(view),
};
const listeners = new Set<() => void>();
let recording: RecordingStatus | null = null;
const abort = new AbortController();
const runtime = new RecordingRuntime(
  {
    getSnapshot: () => snapshot,
    subscribe: (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
  },
  async (input) => {
    if (input.action === 'START')
      recording = {
        recordingId: 'a'.repeat(24),
        attemptId: '10000000-0000-4000-8000-000000000004',
        generation: 1,
        revision: 0,
        state: 'STARTING',
        captureStartedAt: null,
        captureDeadlineAt: null,
        inputStoppedAt: null,
        cleanupPending: true,
      };
    if (input.action === 'STOP' && recording)
      recording = {
        ...recording,
        state: 'PROCESSING',
        revision: 3,
        inputStoppedAt: new Date().toISOString(),
      };
    if (input.action === 'CANCEL' && recording)
      recording = { ...recording, state: 'FAILED', revision: 2, cleanupPending: true };
    return {
      requestId: input.requestId,
      data: { status: 'completed', result: recording, serverTime: new Date().toISOString() },
    };
  },
  abort.signal,
);
const owner = new CallControllerOwner();
const handle = await owner.acquire(roomCursor(), () => () => {});
window.addEventListener(
  'pagehide',
  () => {
    abort.abort();
    owner.shutdown();
  },
  { once: true },
);
export function App() {
  const [dark, setDark] = useState(false);
  const [panel, setPanel] = useState(false);
  const [member, setMember] = useState(false);
  return (
    <CallControllerProvider owner={owner}>
      <div
        className="live-v11"
        data-workspace-theme={dark ? 'dark' : 'light'}
        style={{ height: '100vh' }}
      >
        <RoomShell
          channelName="SCRUM-124 · kiểm UI bằng port giả"
          sessionId={handle.identity.sessionId}
          meetingLayout
          stage={<p>Fixture UI/protocol — không có recorder, camera/mic, R2 hoặc video thật.</p>}
          participantNames={{
            [roomProjection.viewer.participantId]: 'An · host',
            [memberId]: 'Bình · thành viên',
          }}
          header={{ description: 'Chỉ kiểm UI; chưa là nghiệm thu recording.' }}
          recordingControls={
            <RecordingControls runtime={runtime} onOpenPlayback={() => setPanel(true)} />
          }
          controls={
            <>
              <button type="button" onClick={() => setDark(!dark)}>
                Đổi theme
              </button>
              <button
                type="button"
                onClick={() => {
                  if (recording) {
                    recording = {
                      ...recording,
                      state: 'RECORDING',
                      revision: 1,
                      captureStartedAt: new Date(Date.now() - 10_560_000).toISOString(),
                      captureDeadlineAt: new Date(Date.now() + 240_000).toISOString(),
                    };
                    void runtime.refresh();
                  }
                }}
              >
                Capture sẵn sàng (fixture)
              </button>
              <button
                type="button"
                onClick={() => {
                  setMember(!member);
                  view = {
                    ...roomProjection,
                    policyRevision: view.policyRevision + 1,
                    viewer: {
                      ...roomProjection.viewer,
                      role: member ? 'HOST' : 'MEMBER',
                      participantId: member ? roomProjection.viewer.participantId : memberId,
                    },
                  };
                  snapshot = { status: 'ready', projection: view, cursor: roomCursor(view) };
                  for (const l of listeners) l();
                }}
              >
                Đổi vai trò (fixture)
              </button>
            </>
          }
          sidePanel={
            panel
              ? {
                  label: 'Bản ghi cuộc họp',
                  content: (
                    <p>
                      Fixture chỉ kiểm bố cục panel. Player/ACL được kiểm riêng; không có video
                      READY giả.
                    </p>
                  ),
                  onBackToStage: () => setPanel(false),
                }
              : undefined
          }
        />
      </div>
    </CallControllerProvider>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
