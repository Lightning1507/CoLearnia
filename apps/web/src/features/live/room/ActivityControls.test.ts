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
  participants = eligibilityParticipants,
  hasDraft = true,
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
          ? { policyRevision: view.policyRevision, draft: hasDraft ? draft : null }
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
    result: { policyRevision: 1, participants },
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
    await f.click('Chỉnh sửa');
    const editor = f.container.querySelector('.activity-draft')!;
    const group = editor.querySelector<HTMLButtonElement>('[aria-label^="Phân nhóm cho"]')!;
    await act(async () => {
      group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[role="menuitemradio"]')!.click();
    });
    const start = [...f.container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Bắt đầu',
    )!;
    expect(start).toBeUndefined();
    await f.click('Xem trước');
    const error = f.container.querySelector('[role="alert"]')!;
    expect(error.textContent).toContain('Chọn thành viên cho Nhóm bài tập');
    expect(f.container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(group.closest('fieldset')!.getAttribute('aria-describedby')).toBe(error.id);
    expect(f.container.querySelector('input[id*="-name-"]')!.getAttribute('aria-invalid')).toBe(
      'false',
    );
    expect(f.command.mock.calls.filter(([event]) => event === 'activity.draft.save')).toHaveLength(
      0,
    );
    await act(async () => {
      group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await act(async () => {
      document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')[1]!.click();
    });
    await f.click('Xem trước');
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
      [...f.container.querySelectorAll('button')].find((b) => b.textContent === 'Bắt đầu')!
        .disabled,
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
    await f.click('Bắt đầu');
    expect(f.command.mock.calls.some(([event]) => event === 'activity.start')).toBe(false);
    expect(
      f.container.querySelector('[aria-label="Xác nhận bắt đầu hoạt động"] .group-form-actions')
        ?.children,
    ).toHaveLength(2);
    await f.click('Bắt đầu');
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

it('requires valid duration before preview and discards edits only on explicit cancel', async () => {
  const f = await fixture();
  try {
    await f.click('Chỉnh sửa');
    const duration = f.container.querySelector<HTMLInputElement>('input[type="number"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        duration,
        '0',
      );
      duration.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await f.click('Xem trước');
    expect(duration.getAttribute('aria-invalid')).toBe('true');
    expect(f.command.mock.calls.some(([event]) => event === 'activity.draft.save')).toBe(false);
    await f.click('Hủy');
    expect(f.container.querySelector('[aria-label="Bản xem trước đã lưu"]')?.textContent).toContain(
      '5 phút',
    );
    await f.click('Bắt đầu');
    await f.render({
      ...roomProjection,
      policyRevision: 2,
      hostParticipantId: memberId,
      viewer: { ...roomProjection.viewer, role: 'MEMBER' },
    });
    expect(f.container.querySelector('[aria-label="Xác nhận bắt đầu hoạt động"]')).toBeNull();
    expect(f.command.mock.calls.some(([event]) => event === 'activity.start')).toBe(false);
  } finally {
    f.dispose();
  }
});

it('requests a server random preview with the selected roster, without starting the round', async () => {
  const f = await fixture();
  try {
    await f.click('Chỉnh sửa');
    const mode = f.container.querySelector<HTMLInputElement>(
      'input[type="radio"][value="RANDOM"]',
    )!;
    await act(async () => {
      mode.click();
    });
    expect(mode.checked).toBe(true);
    await f.click('Xem trước');
    expect(
      f.command.mock.calls.find(([event]) => event === 'activity.draft.save')?.[1],
    ).toMatchObject({
      payload: { assignment: { mode: 'RANDOM', participantIds: [memberId], groupCount: 1 } },
    });
    expect(f.command.mock.calls.some(([event]) => event === 'activity.start')).toBe(false);
    expect(f.container.querySelector('[aria-label="Bản xem trước đã lưu"]')).not.toBeNull();
  } finally {
    f.dispose();
  }
});

it('keeps empty participant state neutral and disables preview instead of blaming a valid group name', async () => {
  const f = await fixture(
    roomProjection,
    false,
    eligibilityParticipants.filter((p) => p.role === 'HOST'),
    false,
  );
  try {
    const preview = [...f.container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Xem trước',
    )!;
    expect(preview.disabled).toBe(true);
    expect(f.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(f.container.textContent).toContain('Chưa có thành viên.');
    expect(f.command.mock.calls.some(([event]) => event === 'activity.draft.save')).toBe(false);
  } finally {
    f.dispose();
  }
});

it('links a name error only to the name field, focuses it, and clears the error when corrected', async () => {
  const f = await fixture();
  try {
    await f.click('Chỉnh sửa');
    const name = f.container.querySelector<HTMLInputElement>('input[id*="-name-"]')!;
    const fillName = async (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          name,
          value,
        );
        name.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await fillName('');
    await f.click('Xem trước');
    const error = f.container.querySelector('[role="alert"]')!;
    expect(error.textContent).toBe('Tên nhóm cần từ 1 đến 80 ký tự.');
    expect(name.getAttribute('aria-describedby')).toBe(error.id);
    expect(document.activeElement).toBe(name);
    expect(f.container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(f.command.mock.calls.some(([event]) => event === 'activity.draft.save')).toBe(false);
    await fillName('Nhóm mới');
    expect(f.container.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(name.hasAttribute('aria-describedby')).toBe(false);
  } finally {
    f.dispose();
  }
});

it('cancels a new activity form without a command and opens a fresh form on request', async () => {
  const f = await fixture(roomProjection, false, eligibilityParticipants, false);
  try {
    const duration = f.container.querySelector<HTMLInputElement>('input[type="number"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        duration,
        '30',
      );
      duration.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await f.click('Hủy');
    expect(f.container.querySelector('form')).toBeNull();
    expect(
      f.command.mock.calls.some(
        ([event]) => event === 'activity.draft.save' || event === 'activity.start',
      ),
    ).toBe(false);
    await f.click('Chuẩn bị hoạt động');
    expect(f.container.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe('15');
  } finally {
    f.dispose();
  }
});

it('blocks a saved preview with ineligible participants even before the server marks the draft stale', async () => {
  const f = await fixture(
    roomProjection,
    false,
    eligibilityParticipants.filter((p) => p.role === 'HOST'),
  );
  try {
    expect(f.container.querySelector('[aria-label="Bản xem trước đã lưu"]')).not.toBeNull();
    const start = [...f.container.querySelectorAll('button')].find(
      (b) => b.textContent === 'Bắt đầu',
    )!;
    expect(start.disabled).toBe(true);
    expect(f.container.querySelector('[role="alert"]')?.textContent).toContain(
      'Có thành viên không còn hợp lệ',
    );
    expect(f.command.mock.calls.some(([event]) => event === 'activity.start')).toBe(false);
  } finally {
    f.dispose();
  }
});

it('shows a concise group-count limit beside the count field and never saves an invalid count', async () => {
  const f = await fixture();
  try {
    await f.click('Chỉnh sửa');
    const count = f.container.querySelectorAll<HTMLInputElement>('input[type="number"]')[1]!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count, '2');
      count.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await f.click('Xem trước');
    const message = document.getElementById(count.getAttribute('aria-describedby')!)!;
    expect(message.textContent).toBe('Tối đa 1 nhóm.');
    expect(count.closest('.group-field')!.contains(message)).toBe(true);
    expect(document.activeElement).toBe(count);
    expect(f.command.mock.calls.some(([event]) => event === 'activity.draft.save')).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count, '1');
      count.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(count.getAttribute('aria-invalid')).toBe('false');
    expect(count.hasAttribute('aria-describedby')).toBe(false);
  } finally {
    f.dispose();
  }
});

it('validates count on blur without submitting or showing errors for untouched fields', async () => {
  const f = await fixture();
  try {
    await f.click('Chỉnh sửa');
    const count = f.container.querySelectorAll<HTMLInputElement>('input[type="number"]')[1]!;
    const name = f.container.querySelector<HTMLInputElement>('input[id*="-name-"]')!;
    const enter = async (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          count,
          value,
        );
        count.dispatchEvent(new Event('input', { bubbles: true }));
      });
    await enter('5');
    expect(count.getAttribute('aria-invalid')).toBe('false');
    expect(f.container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {
      count.focus();
      name.focus();
    });
    const error = document.getElementById(count.getAttribute('aria-describedby')!)!;
    expect(error.textContent).toBe('Tối đa 1 nhóm.');
    expect(document.activeElement).toBe(name);
    expect(f.container.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(f.command.mock.calls.some(([event]) => event === 'activity.draft.save')).toBe(false);
    await enter('1');
    expect(count.getAttribute('aria-invalid')).toBe('false');
    expect(count.hasAttribute('aria-describedby')).toBe(false);
    expect(f.container.querySelector('[role="alert"]')).toBeNull();
    await enter('2');
    expect(count.getAttribute('aria-invalid')).toBe('true');
    await f.click('Hủy');
    await f.click('Chỉnh sửa');
    expect(f.container.querySelector('[role="alert"]')).toBeNull();
  } finally {
    f.dispose();
  }
});
