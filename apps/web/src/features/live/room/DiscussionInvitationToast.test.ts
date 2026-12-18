// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { DiscussionRuntime } from '../runtime/discussionRuntime';
import { ActivityRoundStatus } from './ActivityRoundStatus';
import {
  roomProjection,
  roomCursor,
  memberId,
  groupId,
} from '../../../../test/browser/room-management/fixtures';

afterEach(() => vi.unstubAllGlobals());
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let current: SessionProjection = {
    ...roomProjection,
    viewer: { ...roomProjection.viewer, participantId: memberId, role: 'MEMBER' },
    groups: roomProjection.groups.map((g) => ({ ...g, canJoin: true })),
  };
  const listeners = new Set<() => void>();
  const source = {
    getSnapshot: () => ({
      status: 'ready' as const,
      projection: current,
      cursor: roomCursor(current),
    }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resync: vi.fn(),
  };
  const command = vi.fn<ConstructorParameters<typeof DiscussionRuntime>[1]>(async (_, input) => ({
    requestId: input.requestId,
    data: { status: 'completed', result: { groupId, policyRevision: 2, cleanupPending: false } },
  }));
  const abort = new AbortController();
  const runtime = new DiscussionRuntime(source, command, abort.signal);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = async (mounted = true) =>
    act(async () =>
      root.render(
        mounted
          ? createElement(
              StrictMode,
              null,
              createElement(ActivityRoundStatus, { runtime, projection: current }),
            )
          : createElement('div'),
      ),
    );
  await render();
  return {
    container,
    command,
    runtime,
    source,
    render,
    async update(next: SessionProjection) {
      current = next;
      await act(async () => {
        for (const listener of listeners) listener();
      });
      await render();
    },
    get view() {
      return current;
    },
    async click(text: string) {
      const button = [...container.querySelectorAll('button')].find((b) => b.textContent === text)!;
      expect(button).toBeDefined();
      await act(async () => button.click());
    },
    dispose() {
      act(() => {
        root.unmount();
        abort.abort();
      });
      container.remove();
    },
  };
}

it('shows an actionable invitation with the group panel closed, and never auto-joins', async () => {
  const f = await fixture();
  try {
    expect(f.container.querySelector('[aria-label="Lời mời vào nhóm"]')).not.toBeNull();
    expect(f.container.querySelector('.room-management')).toBeNull();
    expect(f.command).not.toHaveBeenCalled();
    await f.click('Vào nhóm');
    expect(f.command.mock.calls[0]).toEqual([
      'discussion.join',
      expect.objectContaining({ payload: { groupId }, expectedPolicyRevision: 1 }),
    ]);
    expect(f.view.viewer.scope.type).toBe('MAIN');
    expect(f.container.querySelector('[aria-label="Lời mời vào nhóm"]')).toBeNull();
  } finally {
    f.dispose();
  }
});

it('deduplicates dismissal through header remount and removes revoked invitations immediately', async () => {
  const f = await fixture();
  try {
    const close = f.container.querySelector<HTMLButtonElement>('[aria-label="Bỏ qua lời mời"]')!;
    await act(async () => close.click());
    await f.render(false);
    await f.render(true);
    expect(f.container.querySelector('[aria-label="Lời mời vào nhóm"]')).toBeNull();
    const next = {
      ...f.view,
      groups: [{ ...f.view.groups[0]!, groupId: crypto.randomUUID(), name: 'Nhóm mới' }],
    };
    await f.update(next);
    expect(f.container.textContent).toContain('Nhóm mới');
    await f.update({ ...next, groups: next.groups.map((g) => ({ ...g, canJoin: false })) });
    expect(f.container.querySelector('[aria-label="Lời mời vào nhóm"]')).toBeNull();
    expect(f.command).not.toHaveBeenCalled();
  } finally {
    f.dispose();
  }
});

it('keeps uncertain join recoverable with the same request, without granting membership', async () => {
  const f = await fixture();
  try {
    f.command.mockRejectedValueOnce(new Error('Lost ACK'));
    await f.click('Vào nhóm');
    expect(f.container.textContent).toContain('Chưa xác nhận đã vào nhóm');
    await f.click('Kiểm tra kết quả');
    expect(f.command.mock.calls).toHaveLength(2);
    expect(f.command.mock.calls[1]).toEqual(f.command.mock.calls[0]);
    expect(f.view.viewer.scope.type).toBe('MAIN');
  } finally {
    f.dispose();
  }
});

it('recovers an uncertain join after the call header is unmounted and reopened', async () => {
  const f = await fixture();
  try {
    f.command.mockRejectedValueOnce(new Error('Lost ACK'));
    await f.click('Vào nhóm');
    await f.render(false);
    await f.render(true);
    expect(f.container.textContent).toContain('Chưa xác nhận đã vào nhóm');
    await f.click('Kiểm tra kết quả');
    expect(f.command.mock.calls).toHaveLength(2);
    expect(f.command.mock.calls[1]).toEqual(f.command.mock.calls[0]);
    expect(f.container.querySelector('[aria-label="Lời mời vào nhóm"]')).toBeNull();
  } finally {
    f.dispose();
  }
});
