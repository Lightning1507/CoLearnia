// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { MiniCallPreview, MiniCallSpeakingStatus } from './MiniCallPreview';
import { CallControllerContext } from '../runtime/callControllerContext';
import type { ParticipantMediaSnapshot } from '../runtime/participantMedia';
import { roomProjection, roomCursor } from '../../../../test/browser/room-management/fixtures';

it('borrows and detaches presentation streams without stopping tracks, and clears the old image on loss', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const stop = vi.fn();
  const first = { id: 'first', getTracks: () => [{ stop }] } as unknown as MediaStream;
  const second = { id: 'second', getTracks: () => [{ stop }] } as unknown as MediaStream;
  const cameras = { synchronized: true, cameras: [] };
  const media = { synchronized: true, context: roomCursor(), participants: {} };
  const source = {
    subscribe: () => () => {},
    getSnapshot: () => ({ status: 'idle' as const }),
    getAudioBlocked: () => false,
    enableAudio: () => {},
    getCameraSnapshot: () => cameras,
    getParticipantMediaSnapshot: () => media,
  };
  const el = document.createElement('div'),
    root = createRoot(el);
  const render = async (stream: MediaStream | undefined, sharing = true) =>
    act(async () =>
      root.render(
        createElement(
          CallControllerContext,
          { value: source },
          createElement(MiniCallPreview, {
            projection: roomProjection,
            localParticipantId: roomProjection.viewer.participantId,
            stream,
            sharing,
          }),
        ),
      ),
    );
  try {
    await render(first);
    const old = el.querySelector('video')!;
    expect(old.srcObject).toBe(first);
    expect(old.muted).toBe(true);
    await render(second);
    expect(old.srcObject).toBeNull();
    const current = el.querySelector('video')!;
    expect(current.srcObject).toBe(second);
    await render(undefined);
    expect(current.srcObject).toBeNull();
    expect(el.querySelector('video')).toBeNull();
    expect(el.querySelector('[aria-label="Đang tải trình chiếu"]')).not.toBeNull();
    await render(undefined, false);
    expect(el.querySelector('.meeting-tiles')).not.toBeNull();
    expect(stop).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    expect(stop).not.toHaveBeenCalled();
    play.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('shows a speaking member outside the default host/self pair and rejects stale audience feedback', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const person = '3'.repeat(24);
  const projection = {
    ...roomProjection,
    participants: [
      ...roomProjection.participants,
      { participantId: person, displayName: 'Bình', role: 'MEMBER' as const },
    ],
  };
  let media: ParticipantMediaSnapshot = {
    synchronized: true,
    context: roomCursor(projection),
    participants: { [person]: { microphone: 'on', camera: 'Camera tắt', speaking: 'speaking' } },
  };
  const cameras = { synchronized: true, cameras: [] };
  const listeners = new Set<() => void>();
  const source = {
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getSnapshot: () => ({ status: 'idle' as const }),
    getAudioBlocked: () => false,
    enableAudio: () => {},
    getCameraSnapshot: () => cameras,
    getParticipantMediaSnapshot: () => media,
  };
  const el = document.createElement('div'),
    root = createRoot(el);
  try {
    await act(async () =>
      root.render(
        createElement(
          CallControllerContext,
          { value: source },
          createElement(
            Fragment,
            null,
            createElement(MiniCallPreview, {
              projection,
              localParticipantId: projection.viewer.participantId,
            }),
            createElement(MiniCallSpeakingStatus, { projection }),
          ),
        ),
      ),
    );
    expect(el.querySelector('[data-speaking="true"]')?.getAttribute('aria-label')).toBe(
      'Bình · Đang nói',
    );
    expect(el.querySelector('[aria-label="Đang nói: Bình"]')).not.toBeNull();
    await act(async () => {
      media = { ...media, context: { ...roomCursor(projection), audienceEpoch: 1 } };
      listeners.forEach((fn) => fn());
    });
    expect(el.querySelector('[data-speaking="true"]')).toBeNull();
    expect(el.textContent).not.toContain('Bình');
  } finally {
    await act(async () => root.unmount());
    expect(listeners.size).toBe(0);
    vi.unstubAllGlobals();
  }
});
