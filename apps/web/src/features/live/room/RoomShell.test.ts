// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { camera, context } from '../../../../test/browser/camera-tiles/fixtures';
import { CallControllerContext } from '../runtime/callControllerContext';
import type { CameraSnapshot } from '../runtime/cameraProjection';
import { RoomShell } from './RoomShell';
import type { SessionProjection } from '@colearnia/contracts';

it('keeps camera bindings through grid, pin, share and panel changes and clears a departed pin', () => {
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
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  Object.defineProperties(HTMLVideoElement.prototype, {
    requestVideoFrameCallback: { configurable: true, value: vi.fn(() => 1) },
    cancelVideoFrameCallback: { configurable: true, value: vi.fn() },
  });
  const stop = vi.fn();
  const newTrack = (id: string) =>
    Object.assign(new EventTarget(), {
      id,
      kind: 'video',
      enabled: true,
      muted: false,
      readyState: 'live' as const,
      stop,
    }) as unknown as MediaStreamTrack;
  const people = {
    [camera.ownerParticipantId]: 'Nguyễn Minh Anh こんにちは TênRấtDàiKhôngCóKhoảngTrắng',
    b: 'B',
    c: 'C',
    d: 'D',
    e: 'E',
  };
  let participantNames: Record<string, string> = people;
  let participantProjection: SessionProjection | undefined;
  let snapshot: CameraSnapshot = {
    synchronized: true,
    cameras: [{ source: camera, local: false, track: newTrack('first') }],
  };
  const active = { status: 'active', identity: { ...context, callGeneration: 1 } } as const;
  const unsubscribe = vi.fn();
  const source = {
    subscribe: vi.fn(() => unsubscribe),
    getSnapshot: () => active,
    getAudioBlocked: () => false,
    enableAudio: vi.fn(),
    getCameraSnapshot: () => snapshot,
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = ({ shared = false, panel = false } = {}) =>
    act(() =>
      root.render(
        createElement(
          CallControllerContext.Provider,
          { value: source },
          createElement(RoomShell, {
            channelName: 'Phòng học',
            sessionId: context.sessionId,
            meetingLayout: true,
            participantNames,
            participantProjection,
            stage: shared ? createElement('p', null, 'Nội dung chia sẻ') : undefined,
            sidePanel: panel
              ? { label: 'Chat', content: 'Chat', onBackToStage: vi.fn() }
              : undefined,
          }),
        ),
      ),
    );
  const tiles = () => container.querySelectorAll('.meeting-tile');
  const pin = (label: string) =>
    act(() => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
  const pinned = () => container.querySelector('.meeting-tile[data-pinned="true"]');

  try {
    for (const count of [1, 2, 3, 5]) {
      participantNames = Object.fromEntries(Object.entries(people).slice(0, count));
      render();
      expect(tiles()).toHaveLength(count);
      expect(new Set(Array.from(tiles(), (tile) => tile.getAttribute('aria-label'))).size).toBe(
        count,
      );
    }
    const video = container.querySelector('video')!;
    const firstStream = video.srcObject;
    const subscriptionCount = source.subscribe.mock.calls.length;
    const longName = people[camera.ownerParticipantId]!;
    expect(container.querySelector('strong')?.title).toBe(longName);
    pin('Ghim ' + longName);
    expect(pinned()?.getAttribute('aria-label')).toBe(longName);
    expect(tiles()).toHaveLength(5);
    pin('Bỏ ghim ' + longName);
    expect(pinned()).toBeNull();
    pin('Ghim B');
    render({ shared: true, panel: true });
    expect(container.querySelector('.live-call-stage')?.textContent).toContain('Nội dung chia sẻ');
    expect(pinned()?.getAttribute('aria-label')).toBe('B');
    pin('Ghim C');
    render();
    expect(pinned()?.getAttribute('aria-label')).toBe('C');
    expect(container.querySelector('video')).toBe(video);
    expect(video.srcObject).toBe(firstStream);
    expect(source.subscribe).toHaveBeenCalledTimes(subscriptionCount);
    expect(unsubscribe).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();

    participantNames = { ...people };
    Reflect.deleteProperty(participantNames, 'c');
    render({ shared: true });
    expect(pinned()).toBeNull();
    expect(tiles()).toHaveLength(4);
    participantNames = people;
    render();
    expect(pinned()).toBeNull();
    expect(tiles()).toHaveLength(5);

    snapshot = { ...snapshot, cameras: [] };
    render();
    expect(video.srcObject).toBeNull();
    expect(container.querySelector('video')).toBeNull();
    expect(tiles()).toHaveLength(5);
    snapshot = {
      ...snapshot,
      cameras: [{ source: camera, local: false, track: newTrack('second') }],
    };
    render();
    expect(container.querySelector('video')?.srcObject).not.toBe(firstStream);
    expect(container.querySelectorAll('video')).toHaveLength(1);
    expect(stop).not.toHaveBeenCalled();

    participantNames = { [context.participantId]: 'Group member' };
    participantProjection = {
      hostParticipantId: camera.ownerParticipantId,
      viewer: { scope: { type: 'GROUP', groupId: 'group', mode: 'DISCUSSION' } },
    } as unknown as SessionProjection;
    render();
    pin('Ghim Host');
    render({ panel: true });
    expect(pinned()?.getAttribute('aria-label')).toBe('Host');
    expect(stop).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    play.mockRestore();
    Reflect.deleteProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback');
    Reflect.deleteProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback');
    vi.unstubAllGlobals();
  }
});
