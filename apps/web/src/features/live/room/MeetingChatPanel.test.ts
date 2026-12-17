// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { roomProjection } from '../../../../test/browser/room-management/fixtures';
import type { MainCall } from '../runtime/mainCall';
import { MeetingChatPanel } from './MeetingChatPanel';

const id = (n: number) => n.toString(16).padStart(24, '0');

afterEach(() => vi.unstubAllGlobals());

type ChatInput = { before?: string; conversationId?: string; text?: string };

async function mount(
  command: (event: string, input: ChatInput) => unknown,
  authors: { viewerUserId?: string; senderNames?: Readonly<Record<string, string>> } = {},
) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  let notify: ((event?: unknown) => void) | undefined;
  const call = {
    async meetingChatCommand(_context: unknown, event: string, input: ChatInput) {
      return { requestId: crypto.randomUUID(), data: await command(event, input) };
    },
    subscribeMeetingChat(listener: () => void) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
  } as unknown as MainCall;
  await act(async () =>
    root.render(createElement(MeetingChatPanel, { call, projection: roomProjection, ...authors })),
  );
  return {
    container,
    refresh: (packet?: unknown) => act(async () => notify?.(packet)),
    click: (name: string) =>
      act(async () => {
        const button = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === name || item.getAttribute('aria-label') === name,
        );
        expect(button).toBeDefined();
        button!.click();
      }),
    async choose(pairId: string) {
      const select = container.querySelector('select')!;
      await act(async () => {
        select.value = pairId;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    },
    close: () => act(async () => root.unmount()),
  };
}

it('keeps the older window continuous across refresh and resumes at a fresh cursor', async () => {
  const rows = Array.from({ length: 270 }, (_, index) => ({
    id: id(index + 1),
    senderId: id(1000),
    text: String(index + 1),
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  })).reverse();
  const view = await mount((event, { before }) => {
    expect(event).toBe('meeting.chat.history');
    const offset = before ? rows.findIndex((row) => row.id === before) + 1 : 0;
    const page = rows.slice(offset, offset + 20);
    return {
      messages: page,
      nextBefore: offset + page.length < rows.length ? page.at(-1)!.id : null,
    };
  });
  const visible = () =>
    [...view.container.querySelectorAll('li p')].map((p) => Number(p.textContent));
  const range = (first: number, count: number) =>
    Array.from({ length: count }, (_, index) => first + index);
  try {
    for (let page = 0; page < 13; page++) await view.click('Xem tin cũ hơn');
    expect(visible()).toEqual(range(1, 240));
    await view.refresh();
    expect(visible()).toEqual(range(1, 240));
    await view.click('Về tin mới nhất');
    expect(visible()).toEqual(range(251, 20));
    await view.click('Xem tin cũ hơn');
    expect(visible()).toEqual(range(231, 40));
  } finally {
    await view.close();
  }
});

it('refreshes reply permission for the selected Host pair without closing the panel', async () => {
  let canReply = false;
  const pairId = id(4);
  const view = await mount((event) => {
    if (event === 'meeting.chat.inbox')
      return {
        conversations: [{ id: pairId, partnerId: id(5), partnerName: 'Bình', canReply }],
        nextBefore: null,
      };
    return { messages: [], nextBefore: null };
  });
  try {
    await view.click('Hộp thư Host');
    await view.choose(pairId);
    expect(view.container.querySelector('textarea')).toBeNull();
    canReply = true;
    await view.refresh();
    expect(view.container.querySelector('select')?.value).toBe(pairId);
    expect(view.container.querySelector('textarea')).toBeTruthy();
    expect(view.container.textContent).toContain('Trả lời riêng Bình');
    canReply = false;
    await view.refresh();
    expect(view.container.querySelector('textarea')).toBeNull();
  } finally {
    await view.close();
  }
});

it('refreshes an open Host pair from a later page without resetting the inbox cursor', async () => {
  const first = { id: id(40), partnerId: id(41), partnerName: 'An', canReply: true };
  const second = { id: id(20), partnerId: id(21), partnerName: 'Bình', canReply: false };
  let latest = first;
  const view = await mount((event, { before, conversationId }) => {
    if (event !== 'meeting.chat.inbox') return { messages: [], nextBefore: null };
    if (conversationId === second.id) return { conversations: [second], nextBefore: null };
    if (before === first.id) return { conversations: [second], nextBefore: second.id };
    if (before === second.id) return { conversations: [], nextBefore: null };
    return { conversations: [latest], nextBefore: latest.id };
  });
  try {
    await view.click('Hộp thư Host');
    await view.click('Tải thêm cặp');
    await view.choose(second.id);
    expect(view.container.querySelector('textarea')).toBeNull();
    second.canReply = true;
    latest = { ...first, id: id(50), partnerId: id(51), partnerName: 'Chi' };
    await view.refresh();
    expect(view.container.querySelector('select')?.value).toBe(second.id);
    expect(view.container.textContent).toContain('Trả lời riêng Bình');
    expect(view.container.textContent).toContain('Chi');
    await view.click('Tải thêm cặp');
    expect(view.container.textContent).not.toContain('Tải thêm cặp');
  } finally {
    await view.close();
  }
});

it('uses Enter to send once, Ctrl/Command Enter for a selected newline and skips IME', async () => {
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => {
    fn(0);
    return 1;
  });
  const sent: string[] = [];
  const view = await mount((event, input) => {
    if (event === 'meeting.chat.send') {
      sent.push(input.text!);
      return {
        message: {
          id: id(999),
          senderId: roomProjection.viewer.participantId,
          text: input.text!,
          createdAt: '2026-12-13T00:00:00.000Z',
        },
      };
    }
    return { messages: [], nextBefore: null };
  });
  const field = view.container.querySelector('textarea')!;
  const change = async (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        field,
        text,
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const key = async (init: KeyboardEventInit = {}) =>
    act(async () => {
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init }),
      );
    });
  try {
    for (const modifier of ['ctrlKey', 'metaKey']) {
      await change('abcXYZdef');
      field.setSelectionRange(3, 6);
      await key({ [modifier]: true });
      expect(field.value).toBe('abc' + String.fromCharCode(10) + 'def');
      expect(sent).toEqual([]);
    }
    await key({ isComposing: true });
    await key({ keyCode: 229 });
    await key({ repeat: true });
    expect(sent).toEqual([]);
    await key();
    expect(sent).toEqual(['abc' + String.fromCharCode(10) + 'def']);
  } finally {
    await view.close();
  }
});

it('uses authenticated user IDs for own bubbles rather than session participant IDs', async () => {
  const userId = id(2001),
    otherUserId = id(2002);
  const view = await mount(
    () => ({
      messages: [
        { id: id(1), senderId: userId, text: 'Của tôi', createdAt: '2026-12-13T00:00:00.000Z' },
        {
          id: id(2),
          senderId: otherUserId,
          text: 'Của Bình',
          createdAt: '2026-12-13T00:01:00.000Z',
        },
      ],
      nextBefore: null,
    }),
    { viewerUserId: userId, senderNames: { [userId]: 'An', [otherUserId]: 'Bình' } },
  );
  try {
    expect(view.container.querySelectorAll('.meeting-chat-message.is-mine')).toHaveLength(1);
    expect(view.container.querySelector('.meeting-chat-message.is-mine')?.textContent).toContain(
      'Của tôi',
    );
    expect(view.container.querySelectorAll('.meeting-message-meta strong')[1]?.textContent).toBe(
      'Bình',
    );
  } finally {
    await view.close();
  }
});

it('shows queued messages immediately, preserves a new draft and serializes sends behind history', async () => {
  const userId = id(2001);
  let finishHistory: (() => void) | undefined;
  let finishSend: (() => void) | undefined;
  let delayed = false;
  const sent: { clientMessageId: string; text: string }[] = [];
  const view = await mount(
    async (event, input) => {
      if (event === 'meeting.chat.history') {
        if (delayed)
          await new Promise<void>((resolve) => {
            finishHistory = resolve;
          });
        return { messages: [], nextBefore: null };
      }
      const payload = input as { clientMessageId: string; text: string };
      sent.push(payload);
      if (sent.length === 1)
        await new Promise<void>((resolve) => {
          finishSend = resolve;
        });
      return {
        message: {
          id: id(sent.length),
          senderId: userId,
          clientMessageId: payload.clientMessageId,
          text: payload.text,
          createdAt: new Date().toISOString(),
        },
      };
    },
    { viewerUserId: userId },
  );
  const field = view.container.querySelector('textarea')!;
  const submit = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        field,
        text,
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      view.container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
  };
  try {
    delayed = true;
    await view.refresh();
    await submit('Một');
    await submit('Hai');
    expect(sent).toHaveLength(0);
    expect(view.container.querySelectorAll('.meeting-chat-message')).toHaveLength(2);
    const firstBubble = view.container.querySelector('.meeting-chat-message');
    await act(async () => {
      finishHistory!();
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(sent).toHaveLength(1);
    expect(field.disabled).toBe(false);
    await act(async () => {
      finishSend!();
    });
    expect(sent.map((row) => row.text)).toEqual(['Một', 'Hai']);
    expect(view.container.querySelectorAll('.meeting-chat-message')).toHaveLength(2);
    expect(view.container.querySelector('.meeting-chat-message')).toBe(firstBubble);
    expect(view.container.textContent).not.toContain('Đang gửi');
  } finally {
    finishHistory?.();
    finishSend?.();
    await view.close();
  }
});

it('renders a matching live event without another history request and drops stale events', async () => {
  const history = vi.fn(() => ({ messages: [], nextBefore: null }));
  const view = await mount(history);
  try {
    const packet = {
      sessionId: roomProjection.sessionId,
      epoch: roomProjection.epoch,
      callGeneration: roomProjection.viewer.callGeneration,
      audienceEpoch: roomProjection.viewer.audienceEpoch,
      scope: roomProjection.viewer.scope,
      destination: 'EVERYONE',
      message: {
        id: id(1),
        senderId: id(500),
        text: 'Tin trực tiếp',
        createdAt: new Date().toISOString(),
      },
    };
    await view.refresh(packet);
    expect(view.container.textContent).toContain('Tin trực tiếp');
    expect(history).toHaveBeenCalledTimes(1);
    await view.refresh({
      ...packet,
      audienceEpoch: packet.audienceEpoch + 1,
      message: { ...packet.message, id: id(2), text: 'Sai phạm vi' },
    });
    expect(view.container.textContent).not.toContain('Sai phạm vi');
  } finally {
    await view.close();
  }
});

it('retries a lost ACK with the original payload after another draft has been sent', async () => {
  const sent: { text: string; clientMessageId: string }[] = [];
  const userId = id(2001);
  const view = await mount(
    (event, input) => {
      if (event !== 'meeting.chat.send') return { messages: [], nextBefore: null };
      const payload = input as { text: string; clientMessageId: string };
      sent.push(payload);
      if (sent.length === 1) throw new Error('ACK lost after commit');
      return {
        message: {
          id: id(sent.length),
          senderId: userId,
          text: payload.text,
          clientMessageId: payload.clientMessageId,
          createdAt: new Date().toISOString(),
        },
      };
    },
    { viewerUserId: userId },
  );
  const submit = async (value: string) => {
    await act(async () => {
      const field = view.container.querySelector('textarea')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        field,
        value,
      );
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () =>
      view.container
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
  };
  try {
    await submit('Tin đầu');
    await submit('Bản nháp khác');
    expect(view.container.textContent).toContain('Chưa xác định kết quả gửi.');
    await view.click('Thử gửi lại tin chờ');
    expect(sent[2]).toEqual(sent[0]);
    expect(sent[1]?.clientMessageId).not.toBe(sent[0]?.clientMessageId);
    expect(view.container.querySelectorAll('.meeting-chat-message')).toHaveLength(2);
    expect(view.container.textContent).not.toContain('Chưa xác định kết quả gửi.');
  } finally {
    await view.close();
  }
});

it('retains an event arriving while the initial history snapshot is still pending', async () => {
  let finish!: (value: unknown) => void;
  const view = await mount(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  try {
    await view.refresh({
      sessionId: roomProjection.sessionId,
      epoch: roomProjection.epoch,
      callGeneration: roomProjection.viewer.callGeneration,
      audienceEpoch: roomProjection.viewer.audienceEpoch,
      scope: roomProjection.viewer.scope,
      destination: 'EVERYONE',
      message: {
        id: id(1),
        senderId: id(500),
        text: 'Trong lúc mở chat',
        createdAt: new Date().toISOString(),
      },
    });
    await act(async () => finish({ messages: [], nextBefore: null }));
    expect(view.container.textContent).toContain('Trong lúc mở chat');
    expect(view.container.querySelectorAll('.meeting-chat-message')).toHaveLength(1);
  } finally {
    await view.close();
  }
});

it('distinguishes failed initial history from an empty conversation and allows explicit retry', async () => {
  let unavailable = true;
  const view = await mount(() => {
    if (unavailable) throw new Error('Temporary network failure');
    return { messages: [], nextBefore: null };
  });
  try {
    expect(view.container.textContent).toContain('Chưa tải được lịch sử chat.');
    expect(view.container.textContent).not.toContain('Chưa có tin nhắn.');
    unavailable = false;
    await view.click('Thử tải chat');
    expect(view.container.textContent).toContain('Chưa có tin nhắn.');
    expect(view.container.textContent).not.toContain('Chưa tải được lịch sử chat.');
  } finally {
    await view.close();
  }
});
