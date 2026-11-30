// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { ParticipantRoster } from './ParticipantRoster';
import { MeetingTiles } from './CameraTiles';
import { CallControllerContext } from '../runtime/callControllerContext';
import type { ParticipantMediaSnapshot } from '../runtime/participantMedia';
import { context } from '../../../../test/browser/camera-tiles/fixtures';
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
