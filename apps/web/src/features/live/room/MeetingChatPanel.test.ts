// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { roomProjection } from '../../../../test/browser/room-management/fixtures';
import type { MainCall } from '../runtime/mainCall';
import { MeetingChatPanel } from './MeetingChatPanel';

const id = (n: number) => n.toString(16).padStart(24, '0');

afterEach(() => vi.unstubAllGlobals());

type ChatInput = { before?: string; conversationId?: string };

async function mount(command: (event: string, input: ChatInput) => unknown) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  let notify: (() => void) | undefined;
  const call = {
    async meetingChatCommand(_context: unknown, event: string, input: ChatInput) {
      return { requestId: crypto.randomUUID(), data: command(event, input) };
    },
    subscribeMeetingChat(listener: () => void) {
      notify = listener;
      return () => {
        notify = undefined;
      };
    },
  } as unknown as MainCall;
  await act(async () =>
    root.render(createElement(MeetingChatPanel, { call, projection: roomProjection })),
  );
  return {
    container,
    refresh: () => act(async () => notify?.()),
    click: (name: string) =>
      act(async () => {
        const button = [...container.querySelectorAll('button')].find(
          (item) => item.textContent === name,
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
