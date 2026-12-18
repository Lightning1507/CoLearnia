// @vitest-environment jsdom
import { act, createElement, StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { RoomCollaborationPanel } from './RoomCollaborationSlots';
import { RoomCollaborationSlotsContext } from './roomCollaborationContext';
import type { HostPrivatePair, RoomSlotProps, RoomChatTarget } from './roomCollaborationContext';
import type { SessionProjection } from '@colearnia/contracts';
import {
  roomProjection,
  hostId,
  memberId,
} from '../../../../test/browser/room-management/fixtures';

afterEach(() => vi.unstubAllGlobals());

it('isolates two Host pairs, drops selection on scope/host change and aborts stale callbacks in StrictMode', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const signals: AbortSignal[] = [];
  const chatSignals: AbortSignal[] = [];
  const clean = vi.fn();
  let selectOld!: (pair: HostPrivatePair) => void;
  const pair = (id: string): HostPrivatePair => ({
    conversationId: id,
    requester: { participantId: id, displayName: 'Người hỏi ' + id.slice(0, 1) },
    host: { participantId: hostId, displayName: 'Host An' },
  });
  const first = pair(memberId),
    second = pair('4'.repeat(24));
  function HostInbox({
    signal,
    onSelectPair,
  }: RoomSlotProps & { onSelectPair(pair: HostPrivatePair): void }) {
    signals.push(signal);
    selectOld = onSelectPair;
    return createElement(
      'div',
      null,
      createElement('button', { onClick: () => onSelectPair(first) }, 'Cặp 1'),
      createElement('button', { onClick: () => onSelectPair(second) }, 'Cặp 2'),
    );
  }
  function Chat({ target, signal }: RoomSlotProps & { target: RoomChatTarget }) {
    chatSignals.push(signal);
    useEffect(() => {
      expect(signal.aborted).toBe(false);
      return clean;
    }, [signal]);
    return createElement(
      'p',
      {
        'data-conversation':
          target.kind === 'HOST_PRIVATE' ? target.pair.conversationId : 'everyone',
      },
      'Nội dung đúng đích',
    );
  }
  const slots = { Chat, HostInbox };
  async function render(projection: SessionProjection | null = roomProjection) {
    await act(async () =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(
            RoomCollaborationSlotsContext.Provider,
            { value: slots },
            createElement(RoomCollaborationPanel, { projection, kind: 'chat' }),
          ),
        ),
      ),
    );
  }
  const click = async (label: string) =>
    act(async () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === label)!.click(),
    );
  try {
    await render();
    expect(signals.at(-1)?.aborted).toBe(false);
    await click('Cặp 1');
    expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(
      first.conversationId,
    );
    expect(container.textContent).toContain('Người hỏi 3');
    const firstChat = chatSignals.at(-1)!;
    await click('Cặp 2');
    expect(firstChat.aborted).toBe(true);
    expect(chatSignals.at(-1)?.aborted).toBe(false);
    expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(
      second.conversationId,
    );
    expect(container.textContent).not.toContain('Người hỏi 3');
    const previous = signals.at(-1)!;
    const oldCallback = selectOld;
    await render({ ...roomProjection, policyRevision: 2, hostParticipantId: memberId });
    expect(previous.aborted).toBe(true);
    expect(container.textContent).toContain('Đích gửi: Chưa chọn');
    expect(container.querySelector('[data-conversation]')).toBeNull();
    await act(async () => oldCallback(first));
    expect(container.querySelector('[data-conversation]')).toBeNull();
    await act(async () =>
      selectOld({ ...first, host: { participantId: '5'.repeat(24), displayName: 'Ngoài quyền' } }),
    );
    expect(container.querySelector('[data-conversation]')).toBeNull();
    await render(null);
    expect(signals.at(-1)?.aborted).toBe(true);
    expect(container.textContent).not.toContain('Người hỏi');
    expect(clean).toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it('never mounts a board provider without readBoard and does not pretend absent chat/board providers exist', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const Board = vi.fn(() => createElement('p', null, 'Bảng được phép'));
  try {
    await act(async () =>
      root.render(
        createElement(
          RoomCollaborationSlotsContext.Provider,
          { value: { Board } },
          createElement(RoomCollaborationPanel, {
            kind: 'board',
            projection: {
              ...roomProjection,
              permissions: { ...roomProjection.permissions, readBoard: false },
            },
          }),
        ),
      ),
    );
    expect(Board).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Bạn không có quyền xem bảng trong phạm vi này.');
    await act(async () =>
      root.render(
        createElement(RoomCollaborationPanel, { kind: 'chat', projection: roomProjection }),
      ),
    );
    expect(container.textContent).toContain('Tin riêng với Host chưa khả dụng');
    expect(container.textContent).toContain('Đích gửi: Chưa chọn');
  } finally {
    act(() => root.unmount());
  }
});

it('keeps the selected Host pair immutable if the provider later updates its cached object', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const cachedPair = {
    conversationId: 'original-conversation',
    requester: { participantId: memberId, displayName: 'Bình' },
    host: { participantId: hostId, displayName: 'Host An' },
  };
  function HostInbox({
    onSelectPair,
  }: RoomSlotProps & { onSelectPair(pair: HostPrivatePair): void }) {
    return createElement('button', { onClick: () => onSelectPair(cachedPair) }, 'Chọn cặp');
  }
  function Chat({ target }: RoomSlotProps & { target: RoomChatTarget }) {
    return createElement('p', {
      'data-conversation': target.kind === 'HOST_PRIVATE' ? target.pair.conversationId : 'everyone',
    });
  }
  const slots = { HostInbox, Chat };
  const render = () =>
    act(async () =>
      root.render(
        createElement(
          RoomCollaborationSlotsContext.Provider,
          { value: slots },
          createElement(RoomCollaborationPanel, {
            projection: { ...roomProjection },
            kind: 'chat',
          }),
        ),
      ),
    );
  try {
    await render();
    await act(async () =>
      [...container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Chọn cặp')!
        .click(),
    );
    expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(
      'original-conversation',
    );
    cachedPair.conversationId = 'different-conversation';
    cachedPair.host.participantId = '5'.repeat(24);
    cachedPair.host.displayName = 'Host mới';
    cachedPair.requester.displayName = 'Người hỏi khác';
    await render();
    expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(
      'original-conversation',
    );
    expect(container.textContent).toContain('Người hỏi: Bình · Người nhận: Host An');
    expect(container.textContent).not.toContain('Host mới');
  } finally {
    act(() => root.unmount());
  }
});
