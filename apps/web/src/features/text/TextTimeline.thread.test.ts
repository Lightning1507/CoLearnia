// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TextTimeline } from './TextTimeline';
import { createTextMemory } from './text-memory';
import { matchesTextIntent, newTextIntent } from './text-intent';

it('pins retry to the selected root and cannot match a receipt from another root', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const rootId = '100000000000000000000001',
    senderId = '100000000000000000000002';
  const intent = newTextIntent('Nội dung trả lời', [], false, rootId);
  const memory = createTextMemory();
  memory.update('thread', () => ({ draft: '', outbox: [intent] }));
  const send = vi
    .fn(async (payload) => ({
      id: '100000000000000000000003',
      channelId: '100000000000000000000004',
      conversationId: '100000000000000000000005',
      rootMessageId: rootId,
      senderId,
      clientMessageId: payload.clientMessageId,
      text: payload.text,
      createdAt: '2026-12-10T00:00:00Z',
      commitSeq: 1,
    }))
    .mockRejectedValueOnce(new Error('Lost ACK'));
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  try {
    await act(async () =>
      root.render(
        createElement(TextTimeline, {
          senderId,
          displayName: 'Người gửi',
          rootMessageId: rootId,
          memory,
          scope: 'thread',
          projection: [],
          port: { history: async () => [], send },
        }),
      ),
    );
    const button = () =>
      [...el.querySelectorAll('button')].find((b) => b.textContent === 'Thử gửi lại')!;
    // Seeded intent behaves as an interrupted send; retry carries exactly the original key/root.
    memory.update('thread', (c) => ({
      ...c,
      outbox: c.outbox.map((o) => ({ ...o, status: 'failed' as const })),
    }));
    await act(async () => {});
    await act(async () => button().click());
    await act(async () => button().click());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toEqual(intent.payload);
    expect(
      matchesTextIntent(
        { ...(await send.mock.results[1]!.value), rootMessageId: '100000000000000000000099' },
        intent.payload,
      ),
    ).toBe(false);
    expect(el.querySelector('.text-thread-open')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps thread creation in message actions and shows only existing reply counts below messages', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const base = {
    channelId: '100000000000000000000004',
    conversationId: '100000000000000000000005',
    rootMessageId: null,
    senderId: '100000000000000000000002',
    senderDisplayName: 'Minh Anh',
    createdAt: '2026-12-16T00:00:00Z',
  };
  const rows = [
    {
      ...base,
      id: '1'.repeat(24),
      text: 'Chưa có thread',
      replyCount: 0,
      commitSeq: 1,
      clientMessageId: crypto.randomUUID(),
    },
    {
      ...base,
      id: '2'.repeat(24),
      text: 'Đã có thread',
      replyCount: 3,
      commitSeq: 2,
      clientMessageId: crypto.randomUUID(),
    },
  ];
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  const open = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(TextTimeline, {
          senderId: base.senderId,
          displayName: 'Minh Anh',
          projection: rows,
          port: { history: async () => rows, send: vi.fn() },
          onOpenThread: open,
        }),
      ),
    );
    expect(el.querySelectorAll('.text-thread-summary')).toHaveLength(1);
    expect(el.querySelector('.text-thread-summary')!.textContent).toContain('3 trả lời');
    const action = el.querySelector<HTMLButtonElement>('.text-message-actions button')!;
    await act(async () => action.focus());
    expect(action.getAttribute('aria-describedby')).toBeTruthy();
    await act(async () =>
      action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(action.getAttribute('aria-describedby')).toBeNull();
    await act(async () => action.click());
    expect(open).toHaveBeenCalledExactlyOnceWith(rows[0], action);
  } finally {
    await act(async () => root.unmount());
    el.remove();
    vi.unstubAllGlobals();
  }
});
