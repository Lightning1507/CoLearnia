import { StrictMode, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { CallControllerOwner } from '../../../src/features/live/runtime/callController';
import { CallControllerProvider } from '../../../src/features/live/runtime/CallControllerProvider';
import { DiscussionRuntime } from '../../../src/features/live/runtime/discussionRuntime';
import { RoomShell } from '../../../src/features/live/room/RoomShell';
import { ActivityRoundStatus } from '../../../src/features/live/room/ActivityRoundStatus';
import {
  RoomManagementPanel,
  CurrentHost,
} from '../../../src/features/live/room/RoomManagementPanel';
import { RoomCollaborationPanel } from '../../../src/features/live/room/RoomCollaborationSlots';
import {
  roomProjection,
  roomCursor,
  eligibilityParticipants,
  memberId,
} from '../room-management/fixtures';
import type { SessionProjectionState } from '../../../src/features/live/runtime/sessionProjectionRuntime';
import {
  activityDraftSaveInputSchema,
  type ActivityDraft,
  type SessionProjection,
} from '@colearnia/contracts';
import '../../../src/styles/global.css';
import '../../../src/features/live/live-v11.css';
import '../../../src/features/live/meeting-v3.css';

// UI/protocol fixture only: no auth, server, capture, private artifact or RTP.
const invited = new URLSearchParams(location.search).has('invite');
const initialProjection: SessionProjection = invited
  ? {
      ...roomProjection,
      viewer: { ...roomProjection.viewer, participantId: memberId, role: 'MEMBER' },
      groups: roomProjection.groups.map((group) => ({ ...group, canJoin: true })),
    }
  : roomProjection;
let snapshot: SessionProjectionState = {
  status: 'ready',
  projection: initialProjection,
  cursor: roomCursor(initialProjection),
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
let offline = false;
const people = new URLSearchParams(location.search).has('empty')
  ? [eligibilityParticipants[0]!]
  : new URLSearchParams(location.search).has('single')
    ? eligibilityParticipants
    : [
        ...eligibilityParticipants,
        ...['Châu Anh', 'Đức Minh', 'Hà Linh', 'Ngọc Mai', 'Quang Huy'].map((displayName, i) => ({
          participantId: String(i + 4).repeat(24),
          displayName,
          role: 'MEMBER' as const,
          connected: true,
          scope: { type: 'MAIN' as const },
        })),
      ];
let draft: ActivityDraft | null = null;
const runtime = new DiscussionRuntime(
  projection,
  async (event, input) => {
    if (offline) throw new Error('Fixture network unavailable');
    if (event === 'activity.draft.save') {
      const { payload } = activityDraftSaveInputSchema.parse(input);
      const assignment = payload.assignment;
      draft = {
        draftId: draft?.draftId ?? crypto.randomUUID(),
        draftRevision: (draft?.draftRevision ?? 0) + 1,
        preparedPolicyRevision: snapshot.cursor!.policyRevision,
        durationMinutes: payload.durationMinutes,
        stale: false,
        groups:
          assignment.mode === 'MANUAL'
            ? assignment.groups
            : Array.from({ length: assignment.groupCount }, (_, index) => ({
                name: 'Nhóm ' + (index + 1),
                participantIds: assignment.participantIds.filter(
                  (_, i) => i % assignment.groupCount === index,
                ),
              })),
      };
    }
    return event.startsWith('activity.draft.')
      ? {
          requestId: input.requestId,
          data: {
            status: 'completed',
            result: { policyRevision: snapshot.cursor!.policyRevision, draft },
          },
        }
      : event === 'session.eligibility'
        ? {
            requestId: input.requestId,
            data: {
              status: 'completed',
              result: {
                policyRevision: snapshot.cursor!.policyRevision,
                participants: people,
              },
            },
          }
        : {
            requestId: input.requestId,
            error: { code: 'CONFLICT', message: 'Fixture stale outcome' },
          };
  },
  lifetime.signal,
);
const owner = new CallControllerOwner();
const handle = await owner.acquire(roomCursor(initialProjection), () => () => {});
const dispose = () => {
  lifetime.abort();
  owner.shutdown();
};
window.addEventListener('pagehide', dispose, { once: true });
export function App() {
  const { projection: view } = useSyncExternalStore(projection.subscribe, projection.getSnapshot);
  const [panel, setPanel] = useState<'groups' | 'participants' | 'chat' | 'board' | undefined>(
    invited ? undefined : 'groups',
  );
  const [dark, setDark] = useState(false);
  return (
    <CallControllerProvider owner={owner}>
      <div
        className="live-v11 meeting-v3-screen"
        data-workspace-theme={dark ? 'dark' : 'light'}
        style={{ height: '100vh' }}
      >
        <RoomShell
          channelName="Quản lý nhóm · UI fixture"
          sessionId={handle.identity.sessionId}
          meetingLayout
          participantProjection={view ?? undefined}
          participantNames={{}}
          localParticipantId={handle.identity.participantId}
          stage={<p>Fixture UI: không có server, mic/camera hoặc RTP thật.</p>}
          header={{
            description: (
              <>
                <CurrentHost projection={view} />
                <ActivityRoundStatus runtime={runtime} projection={view} />
              </>
            ),
          }}
          controls={
            <>
              <button type="button" onClick={() => setDark(!dark)}>
                Đổi theme
              </button>
              <button
                type="button"
                onClick={() => {
                  offline = !offline;
                }}
              >
                Giả lập đổi kết nối
              </button>
              <button
                type="button"
                onClick={() => {
                  snapshot = snapshot.projection
                    ? { status: 'syncing', projection: null, cursor: null }
                    : {
                        status: 'ready',
                        projection: initialProjection,
                        cursor: roomCursor(initialProjection),
                      };
                  for (const listener of listeners) listener();
                }}
              >
                Đổi trạng thái đồng bộ
              </button>
            </>
          }
          secondaryControls={
            <>
              {(['groups', 'participants', 'chat', 'board'] as const).map((p) => (
                <button type="button" key={p} onClick={() => setPanel(p)}>
                  {p === 'groups'
                    ? 'Nhóm'
                    : p === 'participants'
                      ? 'Người tham gia'
                      : p === 'chat'
                        ? 'Chat'
                        : 'Bảng'}
                </button>
              ))}
            </>
          }
          sidePanel={
            panel
              ? {
                  label:
                    panel === 'groups'
                      ? 'Nhóm học tập'
                      : panel === 'participants'
                        ? 'Người tham gia'
                        : panel === 'chat'
                          ? 'Chat cuộc họp'
                          : 'Bảng cộng tác',
                  onBackToStage: () => setPanel(undefined),
                  content:
                    panel === 'participants' || panel === 'groups' ? (
                      <RoomManagementPanel runtime={runtime} projection={view} view={panel} />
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
