// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { MainCallProvider } from './MainCallProvider';
import { MainCall } from './runtime/mainCall';
import type { MainCallState } from './runtime/mainCall';
import { CallControllerOwner } from './runtime/callController';
import { CallControllerProvider } from './runtime/CallControllerProvider';
import { DeviceMedia } from './runtime/deviceMedia';
import { DiscussionRuntime } from './runtime/discussionRuntime';
import { RecordingRuntime } from './runtime/recordingRuntime';
import {
  roomProjection,
  roomCursor,
  eligibilityParticipants,
} from '../../../test/browser/room-management/fixtures';

vi.mock('./runtime/mainCall', () => ({ MainCall: vi.fn() }));
beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
        this.dispatchEvent(new Event('close'));
      },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('mounts DISCUSSION/host and collaboration panels in the call entry without replacing stage stream or owner', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  const owner = new CallControllerOwner();
  const initialize = vi.fn(() => vi.fn());
  const handle = await owner.acquire(roomCursor(), initialize);
  const abort = new AbortController();
  const discussion = new DiscussionRuntime(
    {
      getSnapshot: () => ({ status: 'ready', cursor: roomCursor(), projection: roomProjection }),
      resync: vi.fn(),
      subscribe: () => () => {},
    },
    async (_, input) => ({
      requestId: input.requestId,
      data: {
        status: 'completed',
        result: { policyRevision: 1, participants: eligibilityParticipants },
      },
    }),
    abort.signal,
  );
  const devices = new DeviceMedia(vi.fn(), vi.fn());
  const recordingCommand = vi.fn(async (input: { requestId: string }) => ({
    requestId: input.requestId,
    data: { status: 'completed', result: null, serverTime: new Date().toISOString() },
  }));
  const recording = new RecordingRuntime(
    {
      getSnapshot: () => ({ status: 'ready', projection: roomProjection, cursor: roomCursor() }),
      subscribe: () => () => {},
    },
    recordingCommand,
    abort.signal,
  );
  await recording.refresh();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const fetchList = vi.fn(
    async () => new Response(JSON.stringify({ recordings: [], cursor: null })),
  );
  vi.stubGlobal('fetch', fetchList);
  const pickerSnapshot = { status: 'hidden' };
  const resources = {
    devices,
    discussion,
    recording,
    picker: { subscribe: () => () => {}, getSnapshot: () => pickerSnapshot },
  } as unknown as NonNullable<MainCallState['resources']>;
  const stream = { getVideoTracks: () => [] } as unknown as MediaStream;
  const workspaceId = 'a'.repeat(24),
    channelId = 'b'.repeat(24);
  const state: MainCallState = {
    phase: 'active',
    expanded: true,
    handle,
    resources,
    projection: {
      ...roomProjection,
      participants: [
        ...roomProjection.participants,
        { participantId: '3'.repeat(24), displayName: 'Bình', role: 'MEMBER' },
      ],
    },
    stream,
    target: { workspaceId, channelId, channelName: 'Phòng thử entry' },
  };
  const fake = {
    getSnapshot: () => state,
    subscribe: () => () => {},
    canResume: () => true,
    clear: vi.fn(),
    expand: vi.fn(),
    subscribeBoard: () => () => {},
    requestBoard: vi.fn(async (input: { requestId: string }) => ({
      requestId: input.requestId,
      error: { code: 'SOURCE_CHANGED', message: 'No source' },
    })),
    subscribeMeetingChat: () => () => {},
    meetingChatCommand: vi.fn(async () => ({
      requestId: crypto.randomUUID(),
      data: { messages: [], nextBefore: null },
    })),
  } as unknown as MainCall;
  vi.mocked(MainCall).mockImplementation(function () {
    return fake;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) =>
    act(async () =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
    );
  try {
    await act(async () =>
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: [`/workspaces/${workspaceId}/channels/${channelId}/live`] },
          createElement(QueryClientProvider, {
            client,
            children: createElement(CallControllerProvider, {
              owner,
              children: createElement(MainCallProvider, {
                owner,
                children: createElement('p', null, 'Workspace'),
              }),
            }),
          }),
        ),
      ),
    );
    const video = container.querySelector('video')!;
    expect(video.srcObject).toBe(stream);
    expect(container.textContent).toContain('Bắt đầu ghi');
    expect(
      container.querySelector('.meeting-header-actions [aria-label="Âm lượng cuộc họp"]'),
    ).toBeNull();
    expect(
      container.querySelector('.meeting-more-panel [aria-label="Âm lượng cuộc họp"]'),
    ).not.toBeNull();
    await click('Âm lượng cuộc họp');
    const audioDialog = container.querySelector<HTMLDialogElement>(
      'dialog[aria-label="Âm lượng cuộc họp"]',
    )!;
    expect(audioDialog.open).toBe(true);
    expect(audioDialog.querySelector('details')!.open).toBe(true);
    const master = audioDialog.querySelector<HTMLInputElement>(
      'input[aria-label="Âm lượng Tổng"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        master,
        '0.35',
      );
      master.dispatchEvent(new Event('input', { bubbles: true }));
      master.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(owner.getAudioSettings().levels.master?.volume).toBe(0.35);
    const person = state.projection!.participants.find(
      (p) => p.participantId !== handle.identity.participantId,
    )!;
    const individual = audioDialog.querySelector<HTMLInputElement>(
      `input[aria-label="Âm lượng ${person.displayName}"]`,
    )!;
    expect(individual).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        individual,
        '0.6',
      );
      individual.dispatchEvent(new Event('input', { bubbles: true }));
      individual.dispatchEvent(new Event('change', { bubbles: true }));
      audioDialog
        .querySelector<HTMLButtonElement>(`button[aria-label="Tắt tiếng ${person.displayName}"]`)!
        .click();
    });
    expect(owner.getAudioSettings().levels[`speaker:${person.participantId}`]).toEqual({
      volume: 0.6,
      muted: true,
    });
    expect(owner.getAudioSettings().levels.master?.volume).toBe(0.35);

    await click('Đóng âm lượng');
    expect(audioDialog.open).toBe(false);

    await click('Người tham gia');
    expect(container.querySelector('input[type=search]')).not.toBeNull();
    expect(container.textContent).not.toContain('Nhóm thảo luận');
    await click('Quản lý cuộc họp');
    expect(container.querySelector('select')!.textContent).toContain('Bình trong nhóm');
    await click('Nhóm học tập');
    expect(container.textContent).toContain('Nhóm thảo luận');
    await click('Chat cuộc họp');
    expect(container.querySelector('[aria-label="Lịch sử chat"]')?.textContent).toContain(
      'Chưa có tin nhắn.',
    );
    expect(fake.meetingChatCommand).toHaveBeenCalledWith(
      expect.anything(),
      'meeting.chat.history',
      {},
      expect.any(AbortSignal),
    );
    await click('Bảng cộng tác');
    expect(container.textContent).toContain('Chưa có nguồn chia sẻ.');
    await act(async () => {
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Xem bản ghi')!
        .click();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(fetchList).toHaveBeenCalled();
    expect(container.textContent).toContain('Mở kênh bản ghi');
    expect(container.querySelector('a[href$="/recordings"]')?.getAttribute('href')).toContain(
      '/recordings',
    );
    await click('Đóng panel');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Tùy chọn cuộc họp');
    expect(container.querySelector('video')).toBe(video);
    expect(video.srcObject).toBe(stream);
    expect(owner.getSnapshot()).toEqual({ status: 'active', identity: handle.identity });
    expect(initialize).toHaveBeenCalledOnce();
  } finally {
    act(() => {
      root.unmount();
      abort.abort();
      devices.dispose();
      owner.shutdown();
    });
    client.clear();
    container.remove();
  }
});

it('requires the host warning again from the pending departure strip and allows cancelling it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
  const projection = {
    sessionId: '1'.repeat(24),
    epoch: 'epoch',
    viewer: { role: 'HOST', callGeneration: 1 },
  } as SessionProjection;
  const state: MainCallState = {
    phase: 'error',
    expanded: false,
    cleanupPending: true,
    departureConfirmationRequired: true,
    target: { workspaceId: 'a'.repeat(24), channelId: 'b'.repeat(24), channelName: 'Đang học' },
    projection,
    message: 'Bạn hiện là host. Cần xác nhận kết thúc phiên cho mọi người trước khi rời.',
  };
  const confirmDeparture = vi.fn();
  const retryDeparture = vi.fn();
  const leave = vi.fn();
  const fake = {
    getSnapshot: () => state,
    subscribe: () => () => {},
    canResume: () => true,
    confirmDeparture,
    retryDeparture,
    leave,
    clear: vi.fn(),
    expand: vi.fn(),
  } as unknown as MainCall;
  vi.mocked(MainCall).mockImplementation(function () {
    return fake;
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const owner = {} as CallControllerOwner;
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;
  try {
    await act(async () =>
      root.render(
        createElement(
          MemoryRouter,
          { initialEntries: ['/workspaces/' + 'c'.repeat(24)] },
          createElement(MainCallProvider, {
            owner,
            children: createElement('p', null, 'Workspace mới'),
          }),
        ),
      ),
    );
    await act(async () => button('Xác nhận kết thúc phiên').click());
    expect(retryDeparture).not.toHaveBeenCalled();
    expect(confirmDeparture).not.toHaveBeenCalled();
    expect(container.querySelector('dialog')!.open).toBe(true);
    expect(container.querySelector('dialog')!.textContent).toContain('Mọi người sẽ rời cuộc gọi');
    await act(async () => button('Chưa kết thúc').click());
    expect(container.querySelector('dialog')!.open).toBe(false);
    expect(confirmDeparture).not.toHaveBeenCalled();
    await act(async () => button('Xác nhận kết thúc phiên').click());
    await act(async () => button('Kết thúc phiên').click());
    expect(confirmDeparture).toHaveBeenCalledExactlyOnceWith(projection);
    expect(leave).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
