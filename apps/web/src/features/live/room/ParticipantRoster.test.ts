// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { ParticipantRoster } from './ParticipantRoster';
import { MeetingTiles } from './CameraTiles';
import { CallControllerContext } from '../runtime/callControllerContext';
import type { ParticipantMediaSnapshot } from '../runtime/participantMedia';
import {
  applySnapshot,
  binding,
  camera,
  context,
  event,
} from '../../../../test/browser/camera-tiles/fixtures';
import { MediaSnapshotRuntime } from '../runtime/mediaSnapshotRuntime';
it('keeps five camera-off tiles and roster borders on the same state across pin/panel changes', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const people = Array.from({ length: 5 }, (_, i) => ({
    participantId: String(i + 3).repeat(24),
    displayName: 'Người ' + i,
    role: i === 0 ? 'HOST' : 'MEMBER',
  }));
  const projection = {
    sessionId: context.sessionId,
    epoch: context.epoch,
    policyRevision: context.policyRevision,
    viewer: context,
    participants: people,
  } as unknown as SessionProjection;
  let media: ParticipantMediaSnapshot = {
    context,
    synchronized: true,
    participants: Object.fromEntries(
      people.map((p, i) => [
        p.participantId,
        {
          microphone: i < 2 ? 'on' : i === 2 ? 'paused' : 'off',
          camera: 'Camera tắt',
          speaking: i < 2 ? 'speaking' : 'unavailable',
        },
      ]),
    ),
  };
  const source = {
    subscribe: () => () => {},
    getParticipantMediaSnapshot: () => media,
    getSnapshot: () => ({ status: 'idle' as const }),
    getAudioBlocked: () => false,
    enableAudio: () => {},
    getCameraSnapshot: () => ({ synchronized: true, cameras: [] }),
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (panel: boolean) =>
    act(() =>
      root.render(
        createElement(
          CallControllerContext.Provider,
          { value: source },
          createElement(MeetingTiles, {
            snapshot: { synchronized: true, cameras: [] },
            participantNames: Object.fromEntries(
              people.map((p) => [p.participantId, p.displayName]),
            ),
            localParticipantId: undefined,
            shared: false,
            participantMedia: media,
            projection,
          }),
          panel && createElement(ParticipantRoster, { projection }),
        ),
      ),
    );
  try {
    render(true);
    expect(container.querySelectorAll('.meeting-tile[data-speaking="true"]')).toHaveLength(2);
    expect(container.querySelectorAll('.main-call-roster li[data-speaking="true"]')).toHaveLength(
      2,
    );
    expect(container.querySelector('video')).toBeNull();
    expect(container.textContent).not.toContain('Mic tạm dừng');
    expect(container.querySelector('.participant-media-badges')).toBeNull();
    expect(container.textContent).toContain('Camera tắt');
    expect(container.querySelectorAll('.meeting-tile[aria-label$="Đang nói"]')).toHaveLength(2);
    expect(container.querySelector('.participant-speaking')).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Ghim Người 0"]')!.click());
    expect(container.querySelector('.meeting-tile[data-pinned="true"]')).not.toBeNull();
    render(false);
    render(true);
    expect(container.querySelectorAll('.meeting-tile[data-speaking="true"]')).toHaveLength(2);
    media = { ...media, synchronized: false };
    render(true);
    expect(container.querySelectorAll('[data-speaking="true"]')).toHaveLength(0);
    expect(container.querySelector('[aria-label$="Đang nói"]')).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('keeps A video stream attached across B microphone source deltas', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'MediaStream',
    class {
      constructor(readonly tracks: MediaStreamTrack[]) {}
    },
  );
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const frame = vi.fn(() => 1);
  Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', {
    configurable: true,
    value: frame,
  });
  Object.defineProperty(HTMLVideoElement.prototype, 'cancelVideoFrameCallback', {
    configurable: true,
    value: vi.fn(),
  });
  const abort = new AbortController();
  const media = new MediaSnapshotRuntime(context, abort.signal);
  media.updateContext(context);
  const track = Object.assign(new EventTarget(), {
    id: 'A-video',
    kind: 'video',
    readyState: 'live',
    enabled: true,
    muted: false,
  });
  const handle = { attach: vi.fn(), close: vi.fn(), videoTrack: track as MediaStreamTrack };
  const container = document.createElement('div');
  const root = createRoot(container);
  const ready = { ...binding, ready: true, paused: false };
  const reportPlayback = vi.fn(media.setCameraPlayback);
  const render = () =>
    root.render(
      createElement(MeetingTiles, {
        snapshot: media.getCameraSnapshot(),
        participantNames: { [camera.ownerParticipantId]: 'A', ['4'.repeat(24)]: 'B' },
        localParticipantId: undefined,
        shared: false,
        onPlayback: reportPlayback,
      }),
    );
  try {
    const snapshot = await applySnapshot(media);
    media.attachConsumer(snapshot, ready, handle);
    await applySnapshot(media, [camera], false, 0, [ready]);
    await act(async () => {
      render();
    });
    const video = container.querySelector('video')!;
    Object.defineProperty(video, 'paused', { value: false });
    Object.defineProperty(video, 'videoWidth', { value: 640 });
    act(() => video.dispatchEvent(new Event('playing')));
    const stream = video.srcObject;
    const initialView = media.getCameraSnapshot().cameras[0];
    expect(container.querySelector('.meeting-tile[data-video="true"]')).not.toBeNull();
    for (const [index, publicationState] of ['PUBLISHING', 'PAUSED', 'PUBLISHING'].entries()) {
      const mic = {
        ...camera,
        sourceId: 'B-mic',
        producerId: 'B-producer',
        sourceKind: 'MIC' as const,
        kind: 'audio' as const,
        ownerParticipantId: '4'.repeat(24),
        sourceRevision: index + 1,
        publicationState: publicationState as 'PUBLISHING' | 'PAUSED',
      };
      act(() => {
        media.acceptEvent('media.source.changed', event({ source: mic }, index + 1));
        render();
      });
      expect(media.getCameraSnapshot().cameras[0]).not.toBe(initialView);
      expect(container.querySelector('video')).toBe(video);
      expect(video.srcObject).toBe(stream);
      expect(container.querySelector('.meeting-tile[data-video="true"]')).not.toBeNull();
    }
    act(() => video.dispatchEvent(new Event('playing')));
    expect(reportPlayback).toHaveBeenLastCalledWith(media.getCameraSnapshot().cameras[0], true);
    expect(play).toHaveBeenCalledTimes(1);
    expect(frame).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    abort.abort();
    play.mockRestore();
    vi.unstubAllGlobals();
    delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).requestVideoFrameCallback;
    delete (HTMLVideoElement.prototype as Partial<HTMLVideoElement>).cancelVideoFrameCallback;
  }
});
