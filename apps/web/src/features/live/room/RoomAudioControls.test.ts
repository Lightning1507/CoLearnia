// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RoomAudioControls } from './RoomAudioControls';
import { CallControllerOwner } from '../runtime/callController';
import { DiscussionRuntime } from '../runtime/discussionRuntime';
import {
  roomProjection,
  roomCursor,
  groupId,
} from '../../../../test/browser/room-management/fixtures';

it('mounts local controls, exposes announcement rejection and hides announcement in ACTIVITY', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const owner = new CallControllerOwner();
  const identity = roomCursor();
  await owner.acquire(identity, () => () => {});
  const abort = new AbortController();
  const projection = {
    getSnapshot: () => ({ status: 'ready' as const, cursor: identity, projection: roomProjection }),
    subscribe: () => () => {},
    resync: vi.fn(),
  };
  const command = vi.fn(async (_event, input) => ({
    requestId: input.requestId,
    error: { code: 'FORBIDDEN', message: 'Denied' },
  }));
  const commands = new DiscussionRuntime(projection, command, abort.signal);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(RoomAudioControls, { owner, identity, commands, projection: roomProjection }),
      ),
    );
    const buttons = () => [...container.querySelectorAll('button')];
    expect(container.querySelector('input[aria-label="Âm lượng Tổng"]')).not.toBeNull();
    await act(async () =>
      buttons()
        .find((b) => b.getAttribute('aria-label') === 'Tắt tiếng Tổng')!
        .click(),
    );
    expect(owner.getAudioSettings().levels.master?.muted).toBe(true);
    await act(async () =>
      buttons()
        .find((b) => b.textContent === 'Nói với tất cả nhóm')!
        .click(),
    );
    expect(command).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="status"]')?.textContent).toContain('quyền đã thay đổi');
    await act(async () =>
      root.render(
        createElement(RoomAudioControls, {
          owner,
          identity,
          commands,
          projection: {
            ...roomProjection,
            phase: 'ACTIVITY',
            viewer: {
              ...roomProjection.viewer,
              scope: {
                type: 'GROUP',
                groupId,
                mode: 'ACTIVITY',
                roundId: crypto.randomUUID(),
                deadline: '2099-01-01T00:00:00Z',
              },
            },
          },
        }),
      ),
    );
    expect(buttons().some((b) => b.textContent === 'Nói với tất cả nhóm')).toBe(false);
    expect(container.querySelector('input[aria-label="Âm lượng Tiếng giảng"]')).toBeNull();
    expect(owner.getAudioSettings().levels.master?.muted).toBe(true);
  } finally {
    await act(async () => root.unmount());
    abort.abort();
    owner.shutdown();
    vi.unstubAllGlobals();
  }
});
