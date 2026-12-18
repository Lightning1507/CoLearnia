import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MainCallHost } from '../../../src/features/live/MainCallProvider';
import type { MainCall, MainCallState } from '../../../src/features/live/runtime/mainCall';
import { CallControllerOwner } from '../../../src/features/live/runtime/callController';
import { CallControllerContext } from '../../../src/features/live/runtime/callControllerContext';
import { DeviceMedia } from '../../../src/features/live/runtime/deviceMedia';
import { DiscussionRuntime } from '../../../src/features/live/runtime/discussionRuntime';
import { RecordingRuntime } from '../../../src/features/live/runtime/recordingRuntime';
import type { ParticipantMediaSnapshot } from '../../../src/features/live/runtime/participantMedia';
import { sessionKey } from '../../../src/features/auth/session';
import { roomProjection, roomCursor } from '../room-management/fixtures';
import type { SessionProjection, MeetingChatSendInput } from '@colearnia/contracts';
import '../../../src/styles/global.css';

async function start() {
  const asHost = new URLSearchParams(location.search).get('role') === 'host';
  const projection: SessionProjection = {
    ...roomProjection,
    viewer: { ...roomProjection.viewer, role: asHost ? 'HOST' : 'MEMBER' },
    hostParticipantId: asHost ? roomProjection.viewer.participantId : '4'.repeat(24),
    permissions: { ...roomProjection.permissions, drawBoard: asHost },
    participants: Array.from({ length: 5 }, (_, i) => ({
      participantId: i === 0 ? roomProjection.viewer.participantId : String(i + 3).repeat(24),
      displayName: ['Minh Anh', 'Hoàng Đức', 'Thảo Linh', 'Hoàng Quân', 'Ngọc Hà'][i]!,
      role: i === (asHost ? 0 : 1) ? 'HOST' : 'MEMBER',
    })),
  };
  const fixtureScope = new URLSearchParams(location.search).get('scope');
  if (fixtureScope === 'discussion') {
    projection.viewer.scope = {
      type: 'GROUP',
      groupId: projection.groups[0]!.groupId,
      mode: 'DISCUSSION',
    };
    projection.permissions = { ...projection.permissions, publishScreen: false, freezeBoard: true };
  }
  if (fixtureScope === 'activity') {
    const roundId = crypto.randomUUID();
    projection.phase = 'ACTIVITY';
    projection.round = { roundId, deadline: new Date(Date.now() + 15 * 60_000).toISOString() };
    projection.serverTime = new Date().toISOString();
    projection.groups = projection.groups.map((group) => ({ ...group, mode: 'ACTIVITY' }));
    projection.viewer.scope = {
      type: 'GROUP',
      groupId: projection.groups[0]!.groupId,
      mode: 'ACTIVITY',
      roundId,
      deadline: projection.round.deadline,
    };
  }
  let activityDraft: import('@colearnia/contracts').ActivityDraft | null = null;
  const cursor = roomCursor(projection),
    owner = new CallControllerOwner();
  const handle = await owner.acquire(cursor, () => () => {}),
    abort = new AbortController();
  const metadata = {
    getSnapshot: () => ({ status: 'ready' as const, cursor, projection }),
    getActivityDeadline: () =>
      projection.round ? Date.parse(projection.round.deadline) - performance.timeOrigin : null,
    subscribe: () => () => {},
    resync: () => {},
  };
  const discussion = new DiscussionRuntime(
    metadata,
    async (event, input) => {
      if (event === 'activity.draft.get' || event === 'activity.draft.save') {
        if (event === 'activity.draft.save') {
          const payload =
            input.payload as import('@colearnia/contracts').ActivityDraftSaveInput['payload'];
          activityDraft = {
            draftId: payload.draftId ?? crypto.randomUUID(),
            draftRevision: (payload.expectedDraftRevision ?? 0) + 1,
            preparedPolicyRevision: projection.policyRevision,
            durationMinutes: payload.durationMinutes,
            groups: payload.assignment.mode === 'MANUAL' ? payload.assignment.groups : [],
            stale: false,
          };
        }
        return {
          requestId: input.requestId,
          data: {
            status: 'completed',
            result: { policyRevision: projection.policyRevision, draft: activityDraft },
          },
        };
      }
      return {
        requestId: input.requestId,
        data: {
          status: 'completed',
          result: {
            policyRevision: projection.policyRevision,
            participants: projection.participants.map((p) => ({
              ...p,
              connected: true,
              scope: { type: 'MAIN' as const },
            })),
          },
        },
      };
    },
    abort.signal,
  );
  const recording = new RecordingRuntime(
    metadata,
    async (input) => ({
      requestId: input.requestId,
      data: { status: 'completed', result: null, serverTime: new Date().toISOString() },
    }),
    abort.signal,
  );
  await recording.refresh();
  let captureAttempts = 0;
  const devices = new DeviceMedia(
    async () => {
      captureAttempts++;
      throw new DOMException('Thiết bị kiểm thử', 'NotAllowedError');
    },
    async () => {
      throw new Error('Không publish trong fixture');
    },
  );
  devices.updateContext(cursor);
  devices.setPermissions({ camera: true, microphone: true });
  const pickerState = { status: 'idle' as const };
  const resources = {
    devices,
    discussion,
    recording,
    picker: {
      subscribe: () => () => {},
      getSnapshot: () => pickerState,
      start: () => {},
      cancel: () => {},
    },
  } as unknown as NonNullable<MainCallState['resources']>;
  let state: MainCallState = {
    phase: 'active',
    expanded: true,
    projection,
    handle,
    resources,
    target: {
      workspaceId: 'a'.repeat(24),
      channelId: 'b'.repeat(24),
      channelName: 'Cuộc họp · dữ liệu kiểm thử',
    },
  };
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((fn) => fn());
  const holdChatAck = new URLSearchParams(location.search).has('holdChatAck');
  const chatAcks: { resolve(): void; reject(error: Error): void }[] = [];
  const rows: { id: string; senderId: string; text: string; createdAt: string }[] = [];
  rows.push(
    {
      id: 'c'.repeat(24),
      senderId: projection.participants[1]!.participantId,
      text: 'Tin nhắn kiểm thử từ người tham gia.',
      createdAt: new Date().toISOString(),
    },
    {
      id: 'd'.repeat(24),
      senderId: projection.participants[2]!.participantId,
      text: 'Giao diện chat đang được kiểm tra.',
      createdAt: new Date().toISOString(),
    },
  );
  const call = {
    getSnapshot: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    canResume: () => true,
    expand: (expanded: boolean) => {
      state = { ...state, expanded };
      emit();
    },
    clear: () => {},
    leave: () => {},
    subscribeBoard: () => () => {},
    async requestBoard(input: { requestId: string }) {
      return {
        requestId: input.requestId,
        error: {
          code: 'DEPENDENCY_UNAVAILABLE',
          message: 'Board transport is outside this fixture.',
        },
      };
    },
    subscribeMeetingChat: () => () => {},
    subscribeBoard: () => () => {},
    requestBoard: async () => {
      throw new Error('Fixture bố cục không cung cấp backend board');
    },
    async meetingChatCommand(_context: unknown, event: string, input: MeetingChatSendInput) {
      let data: unknown = { messages: rows, nextBefore: null };
      if (event === 'meeting.chat.send') {
        if (holdChatAck)
          await new Promise<void>((resolve, reject) => chatAcks.push({ resolve, reject }));
        const message = {
          id: String(rows.length + 10).padStart(24, '0'),
          senderId: cursor.participantId,
          text: input.text,
          createdAt: new Date().toISOString(),
        };
        rows.push(message);
        data = { message };
      }
      if (event === 'meeting.chat.inbox') data = { conversations: [], nextBefore: null };
      return { requestId: crypto.randomUUID(), data };
    },
  } as unknown as MainCall;
  Object.assign(window, {
    settleMeetingChat(success = true) {
      const ack = chatAcks.shift();
      if (!ack) throw new Error('No pending fixture chat ACK');
      if (success) ack.resolve();
      else ack.reject(new Error('Fixture chat ACK unavailable'));
    },
    meetingFixtureDiagnostics: () => ({
      owner: owner.getSnapshot(),
      expanded: state.expanded,
      captureAttempts,
      deviceIds: {
        camera: devices.getDeviceId('camera'),
        microphone: devices.getDeviceId('microphone'),
      },
      participants: projection.participants,
    }),
  });
  let media: ParticipantMediaSnapshot = {
    synchronized: true,
    context: cursor,
    participants: Object.fromEntries(
      projection.participants.map((p) => [
        p.participantId,
        { microphone: 'off', camera: 'Camera tắt', speaking: 'silent' },
      ]),
    ),
  };
  const cameras = { synchronized: true, cameras: [] };
  const mediaListeners = new Set<() => void>();
  let presentation: MediaStream | undefined;
  let drawing: ReturnType<typeof setInterval> | undefined;
  const showPresentation = (enabled: boolean) => {
    if (drawing !== undefined) clearInterval(drawing);
    presentation?.getTracks().forEach((track) => track.stop());
    presentation = undefined;
    if (enabled) {
      const canvas = document.createElement('canvas');
      canvas.width = 960;
      canvas.height = 540;
      const context = canvas.getContext('2d')!;
      let frame = 0;
      const draw = () => {
        context.fillStyle = '#142a4b';
        context.fillRect(0, 0, 960, 540);
        context.fillStyle = '#91cfff';
        context.font = 'bold 38px sans-serif';
        context.fillText('CoLearnia · TRÌNH CHIẾU KIỂM THỬ', 45, 90);
        context.fillStyle = '#ffffff';
        context.font = '26px sans-serif';
        context.fillText('Khung hình trực tiếp ' + ++frame, 45, 155);
        context.fillStyle = '#29b48a';
        context.fillRect(45, 220, 180 + (frame % 5) * 100, 80);
        context.fillStyle = '#c8dcf5';
        context.fillText('Nguồn canvas tổng hợp · không dùng camera', 45, 430);
      };
      draw();
      drawing = setInterval(draw, 1000);
      presentation = canvas.captureStream(5);
    }
    state = { ...state, stream: presentation };
    emit();
  };
  Object.assign(window, {
    meetingFixtureShowShare: showPresentation,
    meetingFixtureSpeak: (participantId: string | null) => {
      media = {
        ...media,
        participants: Object.fromEntries(
          projection.participants.map((person) => [
            person.participantId,
            {
              microphone: person.participantId === participantId ? 'on' : 'off',
              camera: 'Camera tắt',
              speaking: person.participantId === participantId ? 'speaking' : 'silent',
            },
          ]),
        ),
      };
      mediaListeners.forEach((fn) => fn());
    },
    meetingFixturePresentation: () => ({
      id: presentation?.id,
      tracks: presentation?.getTracks().map((track) => ({ id: track.id, state: track.readyState })),
    }),
  });
  const source = {
    subscribe: (fn: () => void) => {
      const off = owner.subscribe(fn);
      mediaListeners.add(fn);
      return () => {
        off();
        mediaListeners.delete(fn);
      };
    },
    getSnapshot: owner.getSnapshot,
    getAudioBlocked: () => false,
    enableAudio: () => {},
    getCameraSnapshot: () => cameras,
    getParticipantMediaSnapshot: () => media,
  };
  function Fixture() {
    const [dock, setDock] = useState<HTMLDivElement | null>(null);
    const [navigation, setNavigation] = useState(false);
    const location = useLocation();
    useEffect(() => {
      if (location.pathname.endsWith('/live')) {
        state = { ...state, expanded: true };
        emit();
      }
    }, [location.key, location.pathname]);
    return (
      <div style={{ minHeight: '100vh', background: '#f6f8fc' }}>
        <aside style={{ width: 278, paddingTop: 30 }}>
          <h2>Dữ liệu kiểm thử</h2>
          <p>Không phải phiên học thật.</p>
          <div ref={setDock} />
        </aside>
        <MainCallHost
          call={call}
          owner={owner}
          navigationOpen={navigation}
          onOpenNavigation={() => setNavigation(!navigation)}
          dock={dock}
          onReturnToWorkspace={() => {
            state = { ...state, expanded: false };
            emit();
          }}
        />
        {navigation && (
          <dialog open style={{ position: 'fixed', top: 12, left: 12, zIndex: 60 }}>
            <p>Điều hướng kiểm thử</p>
            <button onClick={() => setNavigation(false)}>Đóng điều hướng kiểm thử</button>
          </dialog>
        )}
      </div>
    );
  }
  const root = createRoot(document.getElementById('root')!);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const expiresAt = '2099-01-01T00:00:00.000Z';
  client.setQueryData(sessionKey, {
    user: {
      id: cursor.participantId,
      displayName: 'Minh Anh kiểm thử',
      email: 'fixture@example.test',
      avatarUrl: null,
    },
    csrfToken: 'fixture',
    expiresAt,
  });
  client.setQueryData(
    ['workspaces', cursor.participantId, 'meeting-chat-authors', 'a'.repeat(24), expiresAt],
    projection.participants.map((p) => ({ userId: p.participantId, displayName: p.displayName })),
  );
  root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CallControllerContext.Provider value={source}>
          <Fixture />
        </CallControllerContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  window.addEventListener(
    'pagehide',
    () => {
      if (drawing !== undefined) clearInterval(drawing);
      presentation?.getTracks().forEach((track) => track.stop());
      abort.abort();
      devices.dispose();
      owner.shutdown();
      client.clear();
    },
    { once: true },
  );
}
if (import.meta.env.DEV) void start();
