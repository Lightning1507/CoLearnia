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
