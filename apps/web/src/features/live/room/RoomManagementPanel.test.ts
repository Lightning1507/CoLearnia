// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RoomManagementPanel, CurrentHost } from './RoomManagementPanel';
import { DiscussionRuntime } from '../runtime/discussionRuntime';
import { CallControllerContext } from '../runtime/callControllerContext';
import {
  eligibilityParticipants,
  roomProjection,
  roomCursor,
  memberId,
  groupId,
} from '../../../../test/browser/room-management/fixtures';
import type { SessionProjection } from '@colearnia/contracts';
import type { SessionProjectionState } from '../runtime/sessionProjectionRuntime';

afterEach(() => {
  vi.unstubAllGlobals();
});
async function fixture(initial = roomProjection, view: 'all' | 'groups' | 'participants' = 'all') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let current = initial;
  let syncing = false;
  const listeners = new Set<() => void>();
  const projection = {
    getSnapshot: () =>
      (syncing
        ? { status: 'syncing', projection: null, cursor: null }
        : {
            status: 'ready',
            projection: current,
            cursor: roomCursor(current),
          }) as SessionProjectionState,
    resync: vi.fn(),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const command = vi.fn<ConstructorParameters<typeof DiscussionRuntime>[1]>(
    async (event, input) => ({
      requestId: input.requestId,
      data: {
        status: 'completed',
        result:
          event === 'activity.draft.get'
            ? { policyRevision: current.policyRevision, draft: null }
            : { policyRevision: current.policyRevision, participants: eligibilityParticipants },
      },
    }),
  );
  const abort = new AbortController();
  const runtime = new DiscussionRuntime(projection, command, abort.signal);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const source = { subscribe: () => () => {} } as unknown as NonNullable<
    React.ContextType<typeof CallControllerContext>
  >;
  const render = async (p: SessionProjection | null = current) => {
    if (p) current = p;
    await act(async () =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(
            CallControllerContext.Provider,
            { value: source },
            createElement(RoomManagementPanel, { runtime, projection: p, view }),
          ),
        ),
      ),
    );
  };
  await render();
  return {
    container,
    command,
    runtime,
    projection,
    render,
    async resyncAutomatically() {
      await act(async () => {
        // Both notifications may be coalesced before React commits. The final
        // projection prop keeps the same identity/revision in this case.
        syncing = true;
        for (const listener of listeners) listener();
        syncing = false;
        for (const listener of listeners) listener();
      });
    },
    async click(text: string) {
      const button = [...container.querySelectorAll('button')].find((b) => b.textContent === text);
      expect(button, text).toBeDefined();
      await act(async () => button!.click());
    },
    dispose() {
      act(() => {
        abort.abort();
        root.unmount();
      });
      container.remove();
    },
  };
}

it('restores the picker after an automatic resync coalesced into the same ready projection', async () => {
  const f = await fixture();
  try {
    expect(f.container.querySelector('select')!.disabled).toBe(false);
    await f.resyncAutomatically();
    expect(f.container.querySelector('select')!.disabled).toBe(false);
    expect(f.container.querySelector('select')!.textContent).toContain('Bình trong nhóm');
    expect(f.command.mock.calls.filter(([event]) => event === 'session.eligibility')).toHaveLength(
      2,
    );
    expect(f.command.mock.calls.filter(([event]) => event === 'activity.draft.get')).toHaveLength(
      2,
    );
  } finally {
    f.dispose();
  }
});

it('selects a connected LIVE participant in DISCUSSION for direct host transfer and never applies the ACK as a role', async () => {
  const f = await fixture();
  try {
    expect(f.container.querySelector('select')!.textContent).toContain('Bình trong nhóm');
    expect(f.container.querySelector('select')!.textContent).not.toContain('Host An');
    expect(f.command.mock.calls.filter(([event]) => event === 'session.eligibility')).toHaveLength(
      1,
    );
    expect(f.command.mock.calls.filter(([event]) => event === 'activity.draft.get')).toHaveLength(
      1,
    ); // StrictMode dedupes each read.
    const select = f.container.querySelector('select')!;
    await act(async () => {
      select.value = memberId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await f.click('Chuyển quyền host');
    expect(f.container.textContent).toContain('người này sẽ về phòng chung');
    f.command.mockImplementation(async (_, input) => ({
      requestId: input.requestId,
      data: {
        status: 'completed',
        result: { hostParticipantId: memberId, policyRevision: 2, cleanupPending: true },
      },
    }));
    await f.click('Xác nhận chuyển host');
    expect(f.command.mock.lastCall).toEqual([
      'host.transfer',
      expect.objectContaining({
        expectedPolicyRevision: 1,
        payload: { targetParticipantId: memberId },
      }),
    ]);
    expect(f.projection.resync).toHaveBeenCalledOnce();
    expect(f.container.querySelector('[aria-label="Chuyển host"]')).not.toBeNull();
    expect(f.container.textContent).toContain('dọn dẹp');
    await f.render({
      ...roomProjection,
      policyRevision: 2,
      hostParticipantId: memberId,
      viewer: { ...roomProjection.viewer, role: 'MEMBER' },
    });
    expect(f.container.querySelector('[aria-label="Chuyển host"]')).toBeNull();
  } finally {
    f.dispose();
  }
});

it('clears a selected target after policy/host change before confirmation can send', async () => {
  const f = await fixture();
  try {
    const select = f.container.querySelector('select')!;
    await act(async () => {
      select.value = memberId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await f.click('Chuyển quyền host');
    await f.render({ ...roomProjection, policyRevision: 2 });
    expect(f.container.querySelector('[aria-label="Xác nhận chuyển host"]')).toBeNull();
    expect(f.container.querySelector('select')!.value).toBe('');
    expect(
      f.command.mock.calls.every(
        ([event]) => event === 'session.eligibility' || event === 'activity.draft.get',
      ),
    ).toBe(true);
  } finally {
    f.dispose();
  }
});

it('uses server canJoin and separates current membership from roster and call departure', async () => {
  const member = {
    ...roomProjection,
    viewer: { ...roomProjection.viewer, role: 'MEMBER' as const, participantId: memberId },
    groups: [{ ...roomProjection.groups[0]!, canJoin: true }],
  };
  const f = await fixture(member);
  try {
    expect(f.container.querySelector('[aria-label="1 người trong nhóm"]')).not.toBeNull();
    expect(f.container.textContent).toContain('Được chọn tham gia');
    expect(f.container.textContent).not.toContain('Vào hỗ trợ');
    expect(f.container.textContent).not.toContain('Kết thúc phiên');
    expect(
      [...f.container.querySelectorAll('button')].some(
        (b) => b.textContent === 'Vào nhóm Nhóm ôn tập',
      ),
    ).toBe(true);
    await f.render({ ...member, groups: [] });
    expect(f.container.textContent).not.toContain('Vào nhóm');
    const group: SessionProjection = {
      ...member,
      viewer: {
        ...member.viewer,
        audienceEpoch: 1,
        scope: { type: 'GROUP', mode: 'DISCUSSION', groupId },
      },
    };
    await f.render(group);
    expect(f.container.textContent).toContain('Mic sẽ tắt');
    expect(f.container.textContent).toContain('Về phòng chung');
    expect(f.container.querySelector('form')).toBeNull();
    f.command.mockImplementation(async (_, input) => ({
      requestId: input.requestId,
      data: { status: 'completed', result: { groupId, policyRevision: 3, cleanupPending: false } },
    }));
    await f.click('Về phòng chung');
    expect(f.command.mock.lastCall?.[0]).toBe('discussion.leave');
    await f.render(null);
    expect(f.container.querySelector('select')).toBeNull();
    expect(f.container.querySelector('form')).toBeNull();
  } finally {
    f.dispose();
  }
});

it('shows only confirmed current host, including null during transfer and restored role from projection', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() =>
      root.render(
        createElement(CurrentHost, { projection: { ...roomProjection, hostParticipantId: null } }),
      ),
    );
    expect(container.textContent).toContain('Đang xác nhận');
    act(() => root.render(createElement(CurrentHost, { projection: roomProjection })));
    expect(container.textContent).toBe('Host: Bạn');
  } finally {
    act(() => root.unmount());
  }
});

it('creates a roster from eligibility and exposes separate close-one/close-all commands to host', async () => {
  const f = await fixture();
  try {
    await f.click('Tạo nhóm');
    const name = f.container.querySelector(
      '.discussion-controls input:not([type="checkbox"]):not([type="search"])',
    )!;
    const purpose = f.container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        name,
        'Ôn tập',
      );
      name.dispatchEvent(new Event('input', { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        purpose,
        'Giải bài tập',
      );
      purpose.dispatchEvent(new Event('input', { bubbles: true }));
      f.container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    });
    f.command.mockImplementation(async (_, input) => ({
      requestId: input.requestId,
      data: { status: 'completed', result: { groupId, policyRevision: 2, cleanupPending: false } },
    }));
    await f.click('Tạo nhóm');
    expect(f.command.mock.lastCall).toEqual([
      'discussion.create',
      expect.objectContaining({
        payload: { name: 'Ôn tập', purpose: 'Giải bài tập', rosterParticipantIds: [memberId] },
      }),
    ]);
    await f.click('Đóng nhóm');
    await f.click('Xác nhận đóng nhóm');
    expect(f.command.mock.lastCall?.[0]).toBe('discussion.close');
    await f.click('Đóng tất cả');
    await f.click('Xác nhận đóng nhóm');
    expect(f.command.mock.lastCall?.[0]).toBe('discussion.closeAll');
  } finally {
    f.dispose();
  }
});

it('opens the same group tabs from participants and supports keyboard tab switching during a round', async () => {
  const f = await fixture(roomProjection, 'participants');
  try {
    expect(f.container.querySelector('[role="tablist"]')).toBeNull();
    await f.click('Mở nhóm học tập');
    expect(f.container.querySelectorAll('.discussion-controls')).toHaveLength(1);
    const tabs = [...f.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    await act(async () => {
      tabs[0]!.focus();
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    await f.render({ ...roomProjection, phase: 'ACTIVITY', policyRevision: 2 });
    await f.click('Nhóm thảo luận');
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(f.container.querySelector<HTMLDivElement>('[role="tabpanel"]')!.hidden).toBe(false);
    await f.click('← Về danh sách thành viên');
    expect(f.container.querySelector('[role="tablist"]')).toBeNull();
  } finally {
    f.dispose();
  }
});

it('shows field validation without sending a command or asking for host approval', async () => {
  const f = await fixture(roomProjection, 'groups');
  try {
    await f.click('Tạo nhóm');
    await f.click('Tạo nhóm');
    const form = f.container.querySelector('.discussion-controls form')!;
    expect(form.querySelectorAll('[role="alert"]')).toHaveLength(3);
    expect(form.querySelector('input')!.getAttribute('aria-invalid')).toBe('true');
    expect(f.command.mock.calls.some(([event]) => event === 'discussion.create')).toBe(false);
    expect(f.container.textContent).not.toContain('Duyệt nhóm');
    await f.click('Hủy');
    expect(f.container.querySelector('.discussion-controls form')).toBeNull();
  } finally {
    f.dispose();
  }
});

it('locks an uncertain create and checks the same request rather than creating another group', async () => {
  const f = await fixture(roomProjection, 'groups');
  try {
    await f.click('Tạo nhóm');
    const form = f.container.querySelector('.discussion-controls form')!;
    await act(async () => {
      const name = form.querySelector('input')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        name,
        'Ôn tập',
      );
      name.dispatchEvent(new Event('input', { bubbles: true }));
      const purpose = form.querySelector('textarea')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        purpose,
        'Bài tập',
      );
      purpose.dispatchEvent(new Event('input', { bubbles: true }));
      form.querySelector<HTMLInputElement>('[type="checkbox"]')!.click();
    });
    f.command.mockImplementation(async () => {
      throw new Error('Network unavailable');
    });
    await f.click('Tạo nhóm');
    expect(f.runtime.getSnapshot().phase).toBe('unknown');
    expect(form.querySelector('fieldset')!.disabled).toBe(true);
    const first = f.command.mock.calls.find(([event]) => event === 'discussion.create');
    await f.click('Kiểm tra kết quả');
    const creates = f.command.mock.calls.filter(([event]) => event === 'discussion.create');
    expect(creates).toHaveLength(2);
    expect(creates[1]).toEqual(first);
    await f.render({
      ...roomProjection,
      hostParticipantId: memberId,
      policyRevision: 2,
      viewer: { ...roomProjection.viewer, role: 'MEMBER' },
    });
    expect(f.container.querySelector('.discussion-controls form')).toBeNull();
  } finally {
    f.dispose();
  }
});
