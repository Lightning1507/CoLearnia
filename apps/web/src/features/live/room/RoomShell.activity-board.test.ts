// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  BoardFrozenFrame,
  MainBoardAck,
  MainBoardContext,
  SessionProjection,
} from '@colearnia/contracts';
import { camera, context } from '../../../../test/browser/camera-tiles/fixtures';
import { CallControllerContext } from '../runtime/callControllerContext';
import type { CameraSnapshot } from '../runtime/cameraProjection';
import type { MainBoardTransport } from '../board/useMainBoard';
import { RoomShell } from './RoomShell';

// Keep the real board hook/subscription and FRAME state. Canvas painting is
// covered by the board tests and does not select the room layout.
vi.mock('../board/localBoard', () => ({
  attachLocalBoard: () => ({ project() {}, enable() {}, dispose() {} }),
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback');
  Reflect.deleteProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback');
});

async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'MediaStream',
    class {
      constructor(readonly tracks: MediaStreamTrack[]) {}
    },
  );
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL() {
        return 'blob:activity-frame';
      }
      static revokeObjectURL() {}
    },
  );
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  Object.defineProperties(HTMLVideoElement.prototype, {
    requestVideoFrameCallback: { configurable: true, value: vi.fn(() => 1) },
    cancelVideoFrameCallback: { configurable: true, value: vi.fn() },
  });
  const groupId = crypto.randomUUID();
  const board: MainBoardContext = {
    sessionId: context.sessionId,
    epoch: context.epoch,
    boardId: crypto.randomUUID(),
    contextVersion: 1,
    scope: { type: 'GROUP', groupId, mode: 'ACTIVITY' },
    source: {
      scope: { type: 'GROUP', groupId },
      sourceId: crypto.randomUUID(),
      sourceGeneration: 1,
      sourceRevision: 1,
    },
  };
  const projection: SessionProjection = {
    sessionId: context.sessionId,
    epoch: context.epoch,
    phase: 'ACTIVITY',
    policyRevision: 1,
    hostParticipantId: null,
    participants: [],
    groups: [],
    viewer: {
      participantId: context.participantId,
      role: 'MEMBER',
      callGeneration: 1,
      audienceEpoch: 1,
      scope: {
        type: 'GROUP',
        groupId,
        mode: 'ACTIVITY',
        roundId: crypto.randomUUID(),
        deadline: '2099-01-01T00:00:00Z',
      },
    },
    permissions: {
      publishMic: true,
      publishCamera: true,
      publishScreen: true,
      readBoard: true,
      drawBoard: true,
      freezeBoard: true,
    },
  };
  const active = { status: 'active', identity: { ...context, callGeneration: 1 } } as const;
  const stop = vi.fn();
  const track = Object.assign(new EventTarget(), {
    id: 'camera-track',
    kind: 'video',
    enabled: true,
    muted: false,
    readyState: 'live',
    stop,
  }) as unknown as MediaStreamTrack;
  const cameras: CameraSnapshot = {
    synchronized: true,
    cameras: [{ source: { ...camera, scope: { type: 'GROUP', groupId } }, local: false, track }],
  };
  const controller = {
    subscribe: vi.fn(() => () => {}),
    getSnapshot: () => active,
    getAudioBlocked: () => false,
    enableAudio: vi.fn(),
    getCameraSnapshot: () => cameras,
  };
  let frame: BoardFrozenFrame | undefined;
  let sequence = 0;
  let receive: ((packet: unknown) => void) | undefined;
  const unsubscribe = vi.fn();
  const deliver = (value: BoardFrozenFrame | undefined) => {
    frame = value;
    sequence++;
    receive?.({
      callGeneration: 1,
      audienceEpoch: 1,
      policyRevision: 1,
      board: { kind: 'FRAME', context: board, frame: frame ?? null, sequence, version: sequence },
    });
  };
  const transport: MainBoardTransport = {
    subscribeBoard: vi.fn((listener) => {
      receive = listener;
      return unsubscribe;
    }),
    requestBoard: vi.fn(async (input): Promise<MainBoardAck> => {
      if (!frame)
        return {
          requestId: input.requestId,
          error: { code: 'SOURCE_CHANGED', message: 'No source' },
        };
      return {
        requestId: input.requestId,
        data: {
          kind: 'SNAPSHOT',
          context: board,
          frame,
          intent: null,
          sequence,
          version: sequence,
          strokes: [],
        },
      };
    }),
    frames: {
      prepare: vi.fn(),
      upload: vi.fn(),
      commit: vi.fn(),
      download: vi.fn(async () => new Blob(['png'], { type: 'image/png' })),
      resume: vi.fn(async () => {
        deliver(undefined);
        return { resumed: true };
      }),
    },
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  let currentProjection = projection;
  const render = async () =>
    act(async () =>
      root.render(
        createElement(
          CallControllerContext.Provider,
          { value: controller },
          createElement(RoomShell, {
            channelName: 'ACTIVITY',
            sessionId: context.sessionId,
            meetingLayout: true,
            participantProjection: currentProjection,
            boardTransport: transport,
            participantNames: { [camera.ownerParticipantId]: 'Camera peer' },
          }),
        ),
      ),
    );
  await render();
  return {
    container,
    stop,
    transport,
    unsubscribe,
    render,
    async freeze() {
      await act(async () =>
        deliver({
          fileId: 'a'.repeat(24),
          frameId: crypto.randomUUID(),
          intentId: crypto.randomUUID(),
          ownerParticipantId: context.participantId,
          width: 640,
          height: 360,
          mimeType: 'image/png',
        }),
      );
    },
    async leaveGroup() {
      currentProjection = {
        ...projection,
        viewer: { ...projection.viewer, audienceEpoch: 2, scope: { type: 'MAIN' } },
      };
      await render();
    },
    async dispose() {
      await act(async () => root.unmount());
    },
  };
}

it('keeps the ACTIVITY camera grid before the first share while listening for a frozen snapshot', async () => {
  const f = await fixture();
  try {
    expect(f.container.querySelector('.live-call-grid-layout')).not.toBeNull();
    expect(f.container.querySelector('.live-call-share-layout')).toBeNull();
    expect(f.container.querySelector('.meeting-tile')).not.toBeNull();
    expect(f.transport.subscribeBoard).toHaveBeenCalledTimes(1);
    const cameraVideo = f.container.querySelector('.meeting-tile video');
    expect(cameraVideo).not.toBeNull();
    const cameraStream = (cameraVideo as HTMLVideoElement).srcObject;
    await f.freeze();
    expect(f.container.querySelector('.live-call-share-layout')).not.toBeNull();
    expect(
      f.container.querySelector('[data-board-frame-id]')?.getAttribute('data-board-frame-id'),
    ).toBeTruthy();
    expect(f.container.querySelector('.meeting-tile video')).toBe(cameraVideo);
    expect((cameraVideo as HTMLVideoElement).srcObject).toBe(cameraStream);
    await f.leaveGroup();
    expect(f.container.querySelector('.live-call-grid-layout')).not.toBeNull();
    expect(f.container.querySelector('.live-call-share-layout')).toBeNull();
    expect(f.unsubscribe).toHaveBeenCalledTimes(1);
    expect(f.stop).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it('retains the loaded frozen image when the stage has no visible rectangle for chat capture', async () => {
  const f = await fixture();
  try {
    // No ResizeObserver measurement simulates the stage hidden by the chat panel.
    await f.freeze();
    const image = f.container.querySelector<HTMLImageElement>(
      'img[alt="Hình đã tạm dừng của nhóm"]',
    );
    expect(image?.getAttribute('src')).toBe('blob:activity-frame');
    expect(image?.style.width).toBe('0px');
    await f.render();
    expect(f.container.querySelector('img[alt="Hình đã tạm dừng của nhóm"]')).toBe(image);
    expect(f.unsubscribe).not.toHaveBeenCalled();
    expect(f.stop).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});

it('returns to the camera grid on Resume without a source and keeps the board subscription mounted', async () => {
  const f = await fixture();
  try {
    await f.freeze();
    const cameraVideo = f.container.querySelector('.meeting-tile video');
    expect(cameraVideo).not.toBeNull();
    const cameraStream = (cameraVideo as HTMLVideoElement).srcObject;
    const boardCanvas = f.container.querySelector('[data-board-frame-id]');
    expect(f.container.querySelector('.live-call-share-layout')).not.toBeNull();
    await act(async () =>
      Array.from(f.container.querySelectorAll('button'))
        .find((button) => button.textContent === 'Cho nhóm trở lại trực tiếp')!
        .click(),
    );
    expect(f.transport.frames!.resume).toHaveBeenCalledTimes(1);
    expect(f.container.querySelector('.live-call-grid-layout')).not.toBeNull();
    expect(f.container.querySelector('.live-call-share-layout')).toBeNull();
    expect(f.container.querySelector('.meeting-tile video')).toBe(cameraVideo);
    expect((cameraVideo as HTMLVideoElement).srcObject).toBe(cameraStream);
    expect(f.container.querySelector('.live-stage-video-frame canvas')).toBe(boardCanvas);
    expect(boardCanvas?.getAttribute('data-board-frame-id')).toBeNull();
    expect(f.unsubscribe).not.toHaveBeenCalled();
    expect(f.transport.subscribeBoard).toHaveBeenCalledTimes(1);
    await f.freeze();
    expect(f.container.querySelector('.live-call-share-layout')).not.toBeNull();
    expect(f.stop).not.toHaveBeenCalled();
  } finally {
    await f.dispose();
  }
});
