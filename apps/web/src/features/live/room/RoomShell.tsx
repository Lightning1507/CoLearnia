import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import type { MediaSourceDescriptor, SessionProjection } from '@colearnia/contracts';
import { sameSessionScope } from '@colearnia/contracts';
import type { FocusEvent, ReactNode } from 'react';
import type { CallHandle, CallIdentity, CallSnapshot } from '../runtime/callController';
import { MeetingLayoutContext } from './meetingLayoutContext';
import { WorkspaceIcon } from '../../workspaces/WorkspaceIcon';
import { DeviceMediaControls } from './DeviceMediaControls';
import type { DeviceMedia } from '../runtime/deviceMedia';
import {
  useCallAudio,
  useCallCameras,
  useCallSnapshot,
  useParticipantMedia,
  useCameraPlaybackReporter,
} from '../runtime/callControllerContext';
import { CameraTiles, MeetingTiles } from './CameraTiles';
import { observeStageVideoContentRect } from './stageVideoContentRect';
import type { StageVideoContentRect } from './stageVideoContentRect';
import { StageCanvasOverlay } from '../board/StageCanvasOverlay';
import type { MainBoardView } from '../board/MainBoardDrawingLayer';
import type { MainBoardTransport } from '../board/useMainBoard';
import { BoardPanelContext, createBoardPanelBridge } from '../board/boardPanelContext';
import { BoardCaptureContext, createBoardCaptureBridge } from '../board/boardCaptureContext';

const statusLabels: Record<CallSnapshot['status'], string> = {
  idle: 'Chưa tham gia cuộc gọi',
  starting: 'Đang chuẩn bị cuộc gọi…',
  active: 'Phiên gọi đang hoạt động',
};

type RoomShellProps = {
  channelName: string;
  sessionId: CallIdentity['sessionId'] | undefined;
  useWorkspaceWidth?: boolean;
  stage?: ReactNode;
  boardTransport?: MainBoardTransport;
  stageMedia?:
    | {
        call: CallHandle;
        stream: MediaStream | undefined;
        boardSource?: MediaSourceDescriptor | undefined;
      }
    | undefined;
  /** Use the video frame as the overlay origin. Treat null as no visible video content. */
  onStageVideoContentRect?: (rect: StageVideoContentRect | null) => void;
  sidePanel?:
    | {
        label: string;
        icon?: 'chat' | 'people' | 'pin' | 'video';
        count?: number;
        content: ReactNode;
        description?: string;
        fillContent?: boolean;
        onBackToStage: () => void;
      }
    | undefined;
  controls?: ReactNode;
  devices?: DeviceMedia;
  error?: string | undefined;
  header?: { navigation?: ReactNode; description?: ReactNode; position?: ReactNode };
  participantNames?: Readonly<Record<string, string>>;
  shareLabel?: string;
  secondaryControls?: ReactNode;
  duration?: ReactNode;
  volumeControls?: ReactNode;
  recordingControls?: ReactNode;
  meetingLayout?: boolean;
  localParticipantId?: string;
  participantProjection?: SessionProjection | undefined;
};

function StageVideo({
  stream,
  onContentRect,
  boardKey,
  board,
  onFrozenChange,
}: {
  stream: MediaStream | undefined;
  onContentRect: RoomShellProps['onStageVideoContentRect'];
  boardKey: string | undefined;
  board: MainBoardView | undefined;
  onFrozenChange(frozen: boolean): void;
}) {
  const video = useRef<HTMLVideoElement>(null);

  useLayoutEffect(() => {
    const element = video.current;
    if (!element) return;

    element.srcObject = stream ?? null;
    return () => {
      element.srcObject = null;
    };
  }, [stream]);

  useLayoutEffect(() => {
    if (video.current && onContentRect)
      return observeStageVideoContentRect(video.current, onContentRect);
  }, [stream, onContentRect]);

  // This is a visual binding to a borrowed stream. Audio output belongs to the call runtime.
  return (
    <div className="live-stage-video-frame relative size-full min-h-0 min-w-0">
      <video
        ref={video}
        aria-label="Hình ảnh sân khấu"
        className="absolute inset-0 size-full object-contain object-center"
        autoPlay
        muted
        playsInline
      />
      {boardKey && board && (
        <StageCanvasOverlay
          key={boardKey}
          video={video}
          stream={stream}
          board={board}
          onFrozenChange={onFrozenChange}
        />
      )}
    </div>
  );
}

export function RoomShell(props: RoomShellProps) {
  const [captureBridge] = useState(createBoardCaptureBridge);
  const [boardPanel] = useState(createBoardPanelBridge);
  const [pinnedId, setPinned] = useState<string>();
  // A DISCUSSION roster may omit the MAIN host whose accepted media is inherited.
  if (
    pinnedId &&
    !props.participantNames?.[pinnedId] &&
    pinnedId !== props.participantProjection?.hostParticipantId
  )
    setPinned(undefined);
  return (
    <MeetingLayoutContext value={{ pinnedId, setPinned }}>
      <BoardCaptureContext value={captureBridge}>
        <BoardPanelContext value={boardPanel}>
          <RoomContents {...props} />
        </BoardPanelContext>
      </BoardCaptureContext>
    </MeetingLayoutContext>
  );
}

function RoomContents({
  channelName,
  sessionId,
  useWorkspaceWidth = false,
  stage,
  stageMedia,
  boardTransport,
  onStageVideoContentRect,
  sidePanel,
  controls,
  devices,
  error,
  header,
  participantNames,
  shareLabel,
  secondaryControls,
  duration,
  volumeControls,
  recordingControls,
  meetingLayout = false,
  localParticipantId,
  participantProjection,
}: RoomShellProps) {
  const call = useCallSnapshot();
  const audio = useCallAudio();
  const cameras = useCallCameras();
  const participantMedia = useParticipantMedia();
  const reportPlayback = useCameraPlaybackReporter();
  const titleId = useId();
  const panelId = useId();
  const panelHeading = useRef<HTMLHeadingElement>(null);
  const roomElement = useRef<HTMLElement>(null);
  const stageElement = useRef<HTMLDivElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const toolbar = useRef<HTMLElement>(null);
  const audioButtonFocused = useRef(false);
  const panelLabel = sidePanel?.label;

  useLayoutEffect(() => {
    if (panelLabel) panelHeading.current?.focus({ preventScroll: true });
  }, [panelLabel]);

  useLayoutEffect(() => {
    const room = roomElement.current;
    if (!room || !panelLabel) return;
    const document = room.ownerDocument;
    let lastFocused = document.activeElement;

    const rememberFocus = () => {
      const active = document.activeElement;
      if (active !== document.body) lastFocused = room.contains(active) ? active : null;
    };
    const restoreHiddenFocus = () => {
      rememberFocus();
      const active = document.activeElement;
      if (
        lastFocused &&
        room.contains(lastFocused) &&
        lastFocused.getClientRects().length === 0 &&
        (active === lastFocused || active === document.body)
      ) {
        panelHeading.current?.focus({ preventScroll: true });
        lastFocused = panelHeading.current;
      }
    };
    const observer = new ResizeObserver(restoreHiddenFocus);
    observer.observe(room);
    if (stageElement.current) observer.observe(stageElement.current);
    if (backButton.current) observer.observe(backButton.current);
    document.addEventListener('focusin', rememberFocus);
    document.defaultView?.addEventListener('blur', rememberFocus);
    return () => {
      observer.disconnect();
      document.removeEventListener('focusin', rememberFocus);
      document.defaultView?.removeEventListener('blur', rememberFocus);
    };
  }, [panelLabel]);

  function restorePanelFocus({ currentTarget, relatedTarget }: FocusEvent<HTMLElement>) {
    const blurredToDocument = !relatedTarget || relatedTarget === currentTarget.ownerDocument.body;
    if (blurredToDocument && currentTarget.getClientRects().length === 0) {
      panelHeading.current?.focus({ preventScroll: true });
    }
  }

  const roomCall = call.status !== 'idle' && call.identity.sessionId === sessionId ? call : null;
  const showAudioRecovery = roomCall?.status === 'active' && audio.blocked;
  useLayoutEffect(() => {
    if (showAudioRecovery || !audioButtonFocused.current) return;
    audioButtonFocused.current = false;
    const element = toolbar.current;
    if (element && element.ownerDocument.activeElement === element.ownerDocument.body) {
      element.focus({ preventScroll: true });
    }
  }, [showAudioRecovery]);
  // The handle and snapshot share the identity of the same call generation.
  const currentStage =
    roomCall?.status === 'active' && stageMedia?.call.identity === roomCall.identity
      ? stageMedia
      : undefined;
  const stream = currentStage?.stream;
  const identity = roomCall?.identity;
  const source = currentStage?.boardSource;
  const projection = participantProjection;
  const board: MainBoardView | undefined =
    boardTransport &&
    identity &&
    (projection?.viewer.scope.type === 'GROUP' || !source || source.sourceKind === 'SCREEN') &&
    (projection?.viewer.scope.type === 'GROUP' && projection.viewer.scope.mode === 'ACTIVITY'
      ? !source || sameSessionScope(source.scope, projection.viewer.scope)
      : !source || source.scope.type === 'MAIN') &&
    (!source || source.publicationState === 'PUBLISHING') &&
    projection?.sessionId === identity.sessionId &&
    projection.epoch === identity.epoch &&
    projection.viewer.callGeneration === identity.callGeneration &&
    projection.viewer.participantId === identity.participantId &&
    projection.permissions.readBoard
      ? {
          transport: boardTransport,
          projection,
          source: source && {
            sourceId: source.sourceId,
            sourceGeneration: source.sourceGeneration,
            sourceRevision: source.sourceRevision,
            scope: source.scope,
          },
          canDraw:
            (projection.viewer.scope.type === 'GROUP' ||
              (projection.phase === 'GUIDANCE' &&
                projection.viewer.role === 'HOST' &&
                projection.hostParticipantId === identity.participantId)) &&
            projection.permissions.drawBoard,
          canClear:
            projection.viewer.scope.type === 'MAIN'
              ? projection.viewer.role === 'HOST' &&
                projection.hostParticipantId === identity.participantId
              : source?.ownerParticipantId === identity.participantId ||
                projection.viewer.role === 'HOST',
        }
      : undefined;
  const boardKey =
    board &&
    JSON.stringify([
      identity?.sessionId,
      identity?.epoch,
      identity?.callGeneration,
      projection?.viewer.audienceEpoch,
      board.canDraw,
      projection?.viewer.scope,
      ...(projection?.viewer.scope.type === 'GROUP'
        ? []
        : [source?.sourceId, source?.sourceGeneration, source?.sourceRevision]),
    ]);
  const [frozenBoard, setFrozenBoard] = useState<{ key: string; frozen: boolean }>();
  const onFrozenChange = useCallback(
    (frozen: boolean) => {
      if (boardKey) setFrozenBoard({ key: boardKey, frozen });
    },
    [boardKey],
  );
  const hasFrozenFrame = Boolean(boardKey && frozenBoard?.key === boardKey && frozenBoard.frozen);
  // Read access keeps the board mounted, but only visual content selects the share layout.
  const sharedStage =
    !error && roomCall?.status === 'active' && Boolean(stage || stream || hasFrozenFrame);
  const meetingTiles = meetingLayout && roomCall?.status === 'active' && (
    <MeetingTiles
      snapshot={cameras}
      participantMedia={participantMedia}
      projection={participantProjection}
      onPlayback={reportPlayback}
      participantNames={participantNames}
      localParticipantId={localParticipantId}
      shared={sharedStage}
    />
  );
  const showCameraStage = Boolean(meetingTiles && !sharedStage && !error);

  return (
    <article
      className={`live-room-shell ${useWorkspaceWidth ? 'live-room-in-workspace' : '@container/room-layout live-room-standalone'} ${meetingLayout ? 'meeting-v11 meeting-v3' : ''}`}
      aria-labelledby={titleId}
      ref={roomElement}
    >
      <div className="live-room-layout">
        <header className="live-room-header">
          <div className="live-room-navigation">{header?.navigation}</div>
          <div className="live-room-heading">
            {meetingLayout && (
              <img className="meeting-room-logo" src="/colearnia-icon.png" alt="" />
            )}
            <h2 className={useWorkspaceWidth ? 'sr-only' : undefined} id={titleId}>
              {channelName}
            </h2>
            <p
              className={header?.description ? 'sr-only' : 'live-room-call-status'}
              role="status"
              data-state={roomCall?.status ?? 'idle'}
            >
              {statusLabels[roomCall?.status ?? 'idle']}
            </p>
            {header?.description && (
              <div className="live-room-description">{header.description}</div>
            )}
          </div>
          <div className="live-room-position">{header?.position}</div>
        </header>
        {participantProjection?.viewer.scope.type === 'GROUP' && (
          <div className="meeting-group-scope" role="status">
            <WorkspaceIcon name="people" />
            <div>
              <strong>
                {participantProjection.groups?.find(
                  (group) =>
                    group.groupId ===
                    (participantProjection.viewer.scope.type === 'GROUP'
                      ? participantProjection.viewer.scope.groupId
                      : ''),
                )?.name ?? 'Nhóm của bạn'}
              </strong>
              <span>
                {participantProjection.viewer.scope.mode === 'DISCUSSION'
                  ? 'Trao đổi riêng trong nhóm · Vẫn theo dõi bài giảng phòng chung'
                  : 'Hoạt động nhóm · Mic, camera và chat trong nhóm này'}
              </span>
            </div>
          </div>
        )}
        {recordingControls}
        <div className={sidePanel ? 'live-room-body live-room-has-panel' : 'live-room-body'}>
          <div
            className={`live-call-media min-w-0 ${sidePanel ? 'hidden @min-[1280px]/room-layout:block' : ''}`}
            ref={stageElement}
            onBlur={restorePanelFocus}
          >
            <div
              className={sharedStage ? 'live-call-share-layout' : 'live-call-grid-layout'}
              role={showCameraStage ? 'region' : undefined}
              aria-label={showCameraStage ? 'Sân khấu cuộc gọi' : undefined}
            >
              {(!showCameraStage || board) && (
                <section
                  className="live-call-stage"
                  aria-label="Sân khấu cuộc gọi"
                  hidden={showCameraStage}
                  style={showCameraStage ? { display: 'none' } : undefined}
                >
                  {sharedStage && shareLabel && <span className="sr-only">{shareLabel}</span>}
                  {error ? (
                    <p role="alert">{error}</p>
                  ) : (
                    (stage ??
                    (stream || board ? (
                      <StageVideo
                        stream={stream}
                        onContentRect={onStageVideoContentRect}
                        boardKey={boardKey}
                        board={board}
                        onFrozenChange={onFrozenChange}
                      />
                    ) : roomCall?.status === 'active' ? (
                      <CameraTiles snapshot={cameras} participantNames={participantNames} />
                    ) : (
                      <p>Chưa có hình ảnh sân khấu.</p>
                    )))
                  )}
                </section>
              )}
              {(showCameraStage || sharedStage) && meetingTiles}
              {sharedStage && !meetingTiles && (
                <CameraTiles snapshot={cameras} layout="rail" participantNames={participantNames} />
              )}
            </div>
          </div>
          {sidePanel && (
            <section className="live-room-panel" aria-labelledby={panelId}>
              <header className="live-room-panel-header">
                {sidePanel.icon && (
                  <span className="meeting-panel-icon">
                    <WorkspaceIcon name={sidePanel.icon} />
                  </span>
                )}
                <div>
                  <h3
                    className="live-room-panel-heading"
                    id={panelId}
                    ref={panelHeading}
                    tabIndex={-1}
                  >
                    {sidePanel.label}
                  </h3>
                  {sidePanel.description && <p>{sidePanel.description}</p>}
                </div>
                {sidePanel.count !== undefined && (
                  <span className="meeting-panel-count">{sidePanel.count} người</span>
                )}
                <button
                  type="button"
                  className="live-room-panel-close"
                  aria-label="Đóng panel"
                  onClick={sidePanel.onBackToStage}
                >
                  <svg
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    aria-hidden="true"
                  >
                    <path d="m6 6 12 12M18 6 6 18" />
                  </svg>
                </button>
              </header>
              <button
                type="button"
                className="live-room-panel-back @min-[1280px]/room-layout:hidden"
                onClick={sidePanel.onBackToStage}
                ref={backButton}
                onBlur={restorePanelFocus}
              >
                Về sân khấu
              </button>
              <div
                className={`live-room-panel-content${sidePanel.fillContent ? ' live-room-panel-content-fill' : ''}`}
              >
                {sidePanel.content}
              </div>
            </section>
          )}
          <footer
            className="live-room-toolbar"
            aria-label="Điều khiển cuộc gọi"
            ref={toolbar}
            tabIndex={-1}
          >
            {duration}
            {volumeControls && <div className="live-room-volume">{volumeControls}</div>}
            <div className="live-room-controls-main">
              {roomCall?.status === 'active' && devices && (
                <DeviceMediaControls devices={devices} compact={meetingLayout} />
              )}
              {controls ?? (!devices && <p>Chưa có điều khiển cuộc gọi khả dụng.</p>)}
            </div>
            {secondaryControls && (
              <div className="live-room-controls-side">{secondaryControls}</div>
            )}
            {showAudioRecovery && (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm" role="status">
                  Âm thanh cuộc gọi đang tạm dừng.
                </p>
                <button
                  type="button"
                  className="live-toolbar-control min-h-10 rounded-lg px-3 py-2 text-sm font-medium"
                  onFocus={() => {
                    audioButtonFocused.current = true;
                  }}
                  onBlur={(event) => {
                    if (
                      event.relatedTarget &&
                      event.relatedTarget !== event.currentTarget.ownerDocument.body
                    ) {
                      audioButtonFocused.current = false;
                    }
                  }}
                  onClick={() => audio.enable(roomCall.identity)}
                >
                  Bật âm thanh
                </button>
              </div>
            )}
          </footer>
        </div>
      </div>
    </article>
  );
}
