import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { MediaSourceDescriptor, SessionProjection } from '@colearnia/contracts';
import { RoomShell } from '../../../src/features/live/room/RoomShell';
import { CallControllerOwner } from '../../../src/features/live/runtime/callController';
import { CallControllerProvider } from '../../../src/features/live/runtime/CallControllerProvider';
import { context } from '../camera-tiles/fixtures';
import '../../../src/styles/global.css';

const projection: SessionProjection = {
  sessionId: context.sessionId,
  epoch: context.epoch,
  policyRevision: 0,
  phase: 'GUIDANCE',
  viewer: { ...context, scope: { type: 'MAIN' }, role: 'HOST' },
  hostParticipantId: context.participantId,
  participants: [],
  groups: [],
  permissions: {
    readBoard: true,
    drawBoard: true,
    freezeBoard: false,
    publishMic: false,
    publishScreen: false,
    publishCamera: false,
  },
};
const source: MediaSourceDescriptor = {
  sourceId: 'screen',
  producerId: 'screen-producer',
  sourceGeneration: 1,
  sourceRevision: 0,
  ownerParticipantId: '3'.repeat(24),
  sourceKind: 'SCREEN',
  kind: 'video',
  scope: { type: 'MAIN' },
  publicationState: 'PUBLISHING',
};

function videoSource(width: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = 720;
  const ctx = canvas.getContext('2d')!;
  const stream = canvas.captureStream(30);
  const timer = setInterval(() => {
    ctx.fillStyle = '#294858';
    ctx.fillRect(0, 0, width, 720);
    ctx.fillStyle = '#f6f0de';
    for (const x of [0.25, 0.5, 0.75]) {
      ctx.fillRect(width * x - 3, 0, 6, 720);
    }
  }, 33);
  return { stream, timer };
}

async function start() {
  const owner = new CallControllerOwner();
  const call = await owner.acquire(context, () => () => {});
  const wide = videoSource(1280);
  const narrow = videoSource(960);
  window.addEventListener(
    'pagehide',
    () => {
      for (const { stream, timer } of [wide, narrow]) {
        clearInterval(timer);
        stream.getTracks().forEach((track) => track.stop());
      }
      owner.shutdown();
    },
    { once: true },
  );
  function Fixture() {
    const [ratio, setRatio] = useState<'wide' | 'narrow' | 'off'>('wide');
    const [revision, setRevision] = useState(0);
    const [host, setHost] = useState(true);
    const [panel, setPanel] = useState(false);
    const media = ratio === 'wide' ? wide : ratio === 'narrow' ? narrow : undefined;
    const select = (next: typeof ratio) => {
      setRatio(next);
      setRevision((current) => current + 1);
    };
    return (
      <RoomShell
        meetingLayout
        channelName="Stage board"
        sessionId={context.sessionId}
        stageMedia={
          media && {
            call,
            stream: media.stream,
            boardSource: { ...source, sourceRevision: revision },
          }
        }
        participantProjection={
          host
            ? projection
            : {
                ...projection,
                hostParticipantId: source.ownerParticipantId,
                viewer: { ...projection.viewer, role: 'MEMBER' },
                permissions: { ...projection.permissions, drawBoard: false, publishScreen: true },
              }
        }
        sidePanel={
          panel
            ? {
                label: 'Panel kiểm thử',
                content: <p>Panel kiểm thử</p>,
                onBackToStage: () => setPanel(false),
              }
            : undefined
        }
        controls={
          <>
            <button type="button" id="wide" onClick={() => select('wide')}>
              16:9
            </button>
            <button type="button" id="narrow" onClick={() => select('narrow')}>
              4:3
            </button>
            <button type="button" id="off" onClick={() => select('off')}>
              Dừng nguồn
            </button>
            <button type="button" id="role" onClick={() => setHost(!host)}>
              Đổi host
            </button>
            <button type="button" id="panel" onClick={() => setPanel(!panel)}>
              Đổi panel
            </button>
          </>
        }
      />
    );
  }
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <CallControllerProvider owner={owner}>
        <Fixture />
      </CallControllerProvider>
    </StrictMode>,
  );
}
void start();
