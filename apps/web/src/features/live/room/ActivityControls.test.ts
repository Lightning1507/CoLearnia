// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { DiscussionRuntime } from '../runtime/discussionRuntime';
import { ActivityControls } from './ActivityControls';
import { ActivityRoundStatus } from './ActivityRoundStatus';
import {
  roomProjection,
  roomCursor,
  memberId,
  eligibilityParticipants,
  groupId,
} from '../../../../test/browser/room-management/fixtures';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
async function fixture(
  initial: SessionProjection = roomProjection,
  stale = false,
  people = eligibilityParticipants,
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let view = initial;
  let deadline: number | null = initial.round ? performance.now() + 60_000 : null;
  const listeners = new Set<() => void>();
  const projection = {
    getSnapshot: () => ({ status: 'ready' as const, projection: view, cursor: roomCursor(view) }),
    getActivityDeadline: () => deadline,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    resync: vi.fn(),
  };
  const draft = {
    draftId: crypto.randomUUID(),
    draftRevision: 1,
    preparedPolicyRevision: 1,
    durationMinutes: 5,
    groups: [{ name: 'Nhóm bài tập', participantIds: [memberId] }],
    stale,
  };
  const command = vi.fn<ConstructorParameters<typeof DiscussionRuntime>[1]>(
    async (event, input) => ({
      requestId: input.requestId,
      data: {
        status: 'completed',
        result: event.startsWith('activity.draft.')
          ? { policyRevision: view.policyRevision, draft }
          : event.startsWith('host.help.')
            ? {
                policyRevision: view.policyRevision,
                callGeneration: view.viewer.callGeneration,
                audienceEpoch: view.viewer.audienceEpoch,
                scope: { type: 'MAIN' },
                cleanupPending: false,
                microphone: 'preserve',
                announcement: null,
              }
            : {
                policyRevision: view.policyRevision,
                round: view.round ?? {
                  roundId: crypto.randomUUID(),
                  deadline: '2099-01-01T00:00:00Z',
                },
                serverTime: '2026-12-07T00:00:00Z',
                outcome: 'JOINED',
                cleanupPending: false,
              },
      },
    }),
  );
  const lifetime = new AbortController();
  const runtime = new DiscussionRuntime(projection, command, lifetime.signal);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const eligibility = {
    phase: 'ready' as const,
    result: { policyRevision: 1, participants: people },
  };
  const render = async (next = view) => {
    view = next;
    await act(async () => {
      for (const listener of listeners) listener();
      root.render(
        createElement(
          'div',
          null,
          createElement(ActivityRoundStatus, { runtime, projection: view }),
          createElement(ActivityControls, { runtime, projection: view, eligibility }),
        ),
      );
    });
  };
  await render();
  const click = async (text: string) => {
    const button = [...container.querySelectorAll('button')].find((b) => b.textContent === text);
    expect(button, text).toBeDefined();
    expect(button!.disabled, text).toBe(false);
    await act(async () => button!.click());
  };
  return {
    runtime,
    command,
    draft,
    projection,
    container,
    render,
    click,
    deadline(value: number) {
      deadline = value;
    },
    dispose() {
      act(() => {
        root.unmount();
        lifetime.abort();
      });
      container.remove();
    },
  };
}

it('edits the server preview with participants from DISCUSSION, saves through the gate and blocks start while dirty', async () => {
  const f = await fixture();
  try {
    expect(f.container.textContent).toContain('Bình trong nhóm');
    expect(f.container.querySelector('[aria-label="Bản xem trước đã lưu"]')).not.toBeNull();
    const editor = f.container.querySelector('.activity-draft')!;
    const group = [...editor.querySelectorAll('select')].find((s) =>
      s.closest('label')?.textContent?.includes('Phân nhóm cho'),
    )!;
    await act(async () => {
      group.value = '';
      group.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const start = [...f.container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Bắt đầu hoạt động',
    )!;
    expect(start.disabled).toBe(true);
    await f.click('Lưu bản chuẩn bị');
    expect(f.container.textContent).toContain('ít nhất một người hợp lệ mỗi nhóm');
    expect(f.command.mock.calls.filter(([event]) => event === 'activity.draft.save')).toHaveLength(
      0,
    );
    await act(async () => {
      group.value = '0';
      group.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await f.click('Lưu bản chuẩn bị');
    expect(f.command.mock.calls.find(([event]) => event === 'activity.draft.save')).toEqual([
      'activity.draft.save',
      expect.objectContaining({
        payload: {
          draftId: f.draft.draftId,
          expectedDraftRevision: 1,
          durationMinutes: 5,
          assignment: { mode: 'MANUAL', groups: f.draft.groups },
        },
      }),
    ]);
    expect(f.command.mock.calls.some(([event]) => event === 'activity.start')).toBe(false);
  } finally {
    f.dispose();
  }
});

it('keeps stale drafts unstartable and removes editor when host rights change', async () => {
  const f = await fixture(roomProjection, true);
  try {
    expect(f.container.textContent).toContain('Bản chuẩn bị đã cũ');
    expect(
      [...f.container.querySelectorAll('button')].find(
        (b) => b.textContent === 'Bắt đầu hoạt động',
      )!.disabled,
    ).toBe(true);
    await f.render({
      ...roomProjection,
      policyRevision: 2,
      hostParticipantId: memberId,
      viewer: { ...roomProjection.viewer, role: 'MEMBER' },
    });
    expect(f.container.querySelector('.activity-draft')).toBeNull();
    expect(f.runtime.getActivityDraft().draft).toBeUndefined();
  } finally {
    f.dispose();
  }
});

it('confirms start explicitly and never exposes manual end or host move controls', async () => {
  const f = await fixture();
  try {
    await f.click('Bắt đầu hoạt động');
    expect(f.command.mock.calls.some(([event]) => event === 'activity.start')).toBe(false);
    await f.click('Xác nhận bắt đầu hoạt động');
    expect(f.command.mock.calls.find(([event]) => event === 'activity.start')?.[1]).toMatchObject({
      payload: { draftId: f.draft.draftId, draftRevision: 1 },
      expectedPolicyRevision: 1,
    });
    expect(f.container.textContent).not.toContain('Kết thúc hoạt động');
    expect(f.container.textContent).not.toContain('Di chuyển thành viên');
  } finally {
    f.dispose();
  }
});

it('shows the same monotonic round deadline in MAIN, survives a wall clock jump, and does not grant MAIN at zero', async () => {
  vi.useFakeTimers();
  const round = { roundId: crypto.randomUUID(), deadline: '2026-12-07T02:00:00Z' };
  const f = await fixture({
    ...roomProjection,
    phase: 'ACTIVITY',
    round,
    serverTime: '2026-12-07T01:59:00Z',
  });
  try {
    expect(f.container.querySelector('[role="timer"]')?.textContent).toContain('Còn 1:00');
    vi.setSystemTime(Date.now() + 86_400_000);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(f.container.querySelector('[role="timer"]')?.textContent).toContain('Còn 0:40');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(40_000);
    });
    expect(f.container.querySelector('[role="timer"]')?.textContent).toContain('Hết giờ');
    expect(f.container.querySelector('[role="timer"]')?.textContent).not.toContain(round.deadline);
    expect(f.command).not.toHaveBeenCalled();
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(f.projection.resync).toHaveBeenCalledOnce();
  } finally {
    f.dispose();
  }
});

it('allows only assigned rejoin for a member and uses help for a host, preserving round identity', async () => {
  const round = { roundId: crypto.randomUUID(), deadline: '2099-01-01T00:00:00Z' };
  const activity = {
    ...roomProjection,
    phase: 'ACTIVITY' as const,
    round,
    groups: [
      { groupId, mode: 'ACTIVITY' as const, name: 'Được phân', memberCount: 1, canJoin: true },
      {
        groupId: crypto.randomUUID(),
        mode: 'ACTIVITY' as const,
        name: 'Nhóm khác',
        memberCount: 1,
        canJoin: false,
      },
    ],
    viewer: { ...roomProjection.viewer, role: 'MEMBER' as const, participantId: memberId },
  };
  const f = await fixture(activity);
  try {
    expect(f.container.textContent).not.toContain('Vào lại Nhóm khác');
    await f.click('Vào lại Được phân');
    expect(f.command.mock.calls[0]?.[1]).toMatchObject({
      payload: { roundId: round.roundId, groupId },
    });
    await f.render({
      ...activity,
      viewer: roomProjection.viewer,
      hostControl: { announcement: null, helpingGroupId: null },
    });
    expect(f.container.textContent).not.toContain('Vào lại Được phân');
    await f.click('Hỗ trợ Được phân');
    expect(f.command.mock.lastCall?.[0]).toBe('host.help.enter');
  } finally {
    f.dispose();
  }
});

it('samples the current clock immediately when a round starts after an idle room and removes its timer on unmount', async () => {
  vi.useFakeTimers();
  const f = await fixture();
  try {
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    f.deadline(performance.now() + 60_000);
    await f.render({
      ...roomProjection,
      phase: 'ACTIVITY',
      round: { roundId: crypto.randomUUID(), deadline: '2099-01-01T00:00:00Z' },
    });
    expect(f.container.querySelector('[role="timer"]')?.textContent).toContain('Còn 1:00');
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    f.dispose();
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('removes only the deleted group assignments and shifts later group indexes without issuing a command', async () => {
  const otherId = '7'.repeat(24);
  const f = await fixture(roomProjection, false, [
    ...eligibilityParticipants,
    { ...eligibilityParticipants[1]!, participantId: otherId, displayName: 'Chi' },
  ]);
  try {
    await f.click('+ Thêm nhóm');
    expect(f.container.querySelectorAll('.activity-group-card')).toHaveLength(3); // two editable cards and one saved preview
    const choices = [
      ...f.container.querySelectorAll<HTMLSelectElement>('.activity-draft select'),
    ].filter((s) => s.closest('label')?.textContent?.includes('Phân nhóm cho'));
    await act(async () => {
      choices[1]!.value = '1';
      choices[1]!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const remove = f.container.querySelector<HTMLButtonElement>('[aria-label="Xóa nhóm 1"]')!;
    await act(async () => remove.click());
    const remaining = [
      ...f.container.querySelectorAll<HTMLSelectElement>('.activity-draft select'),
    ].filter((s) => s.closest('label')?.textContent?.includes('Phân nhóm cho'));
    expect(remaining[0]!.value).toBe('');
    expect(remaining[1]!.value).toBe('0');
    expect(
      f.command.mock.calls.some(
        ([event]) => event === 'activity.draft.save' || event === 'activity.start',
      ),
    ).toBe(false);
  } finally {
    f.dispose();
  }
});
