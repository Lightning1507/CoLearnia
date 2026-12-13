// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { TextTimeline } from './TextTimeline';
import { createTextMemory } from './text-memory';

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
});

async function mount(mode: 'channel' | 'direct' | 'thread', draft: string, connected = true) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(0), 0),
  );
  const memory = createTextMemory();
  memory.update('keyboard', (current) => ({ ...current, draft }));
  const send = vi.fn().mockRejectedValue(new Error('Synthetic unconfirmed result'));
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  await act(async () =>
    root.render(
      createElement(TextTimeline, {
        port: { history: async () => [], send },
        projection: [],
        memory,
        scope: 'keyboard',
        senderId: 'a'.repeat(24),
        displayName: 'Người thử',
        connected,
        direct: mode === 'direct',
        ...(mode === 'thread' && { rootMessageId: 'b'.repeat(24) }),
      }),
    ),
  );
  const input = element.querySelector('textarea')!;
  cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
  };
  async function key(options: KeyboardEventInit = {}) {
    const event = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
      ...options,
    });
    await act(async () => {
      input.dispatchEvent(event);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    return event;
  }
  return { input, element, send, key, memory };
}

it.each(['channel', 'direct', 'thread'] as const)(
  'Enter sends %s text once and ignores auto-repeat',
  async (mode) => {
    const f = await mount(mode, 'Nội dung kiểm tra');
    const event = await f.key();
    expect(event.defaultPrevented).toBe(true);
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0]![0]).toMatchObject({ text: 'Nội dung kiểm tra' });
    if (mode === 'thread')
      expect(f.send.mock.calls[0]![0]).toHaveProperty('rootMessageId', 'b'.repeat(24));
    await f.key({ repeat: true });
    expect(f.send).toHaveBeenCalledTimes(1);
  },
);

it.each([{ ctrlKey: true }, { metaKey: true }])(
  'Ctrl/Command Enter replaces the selection with a newline without sending: %j',
  async (modifier) => {
    const f = await mount('channel', 'Một phần cần thay thế');
    f.input.setSelectionRange(4, 9);
    const event = await f.key(modifier);
    expect(event.defaultPrevented).toBe(true);
    expect(f.memory.store.getState().get('keyboard')?.draft).toBe(
      'Một ' + String.fromCharCode(10) + 'cần thay thế',
    );
    expect(f.send).not.toHaveBeenCalled();
  },
);

it('does not send Enter while composing Vietnamese text', async () => {
  const f = await mount('channel', 'Nội dung');
  await f.key({ isComposing: true });
  await f.key({ keyCode: 229 });
  expect(f.send).not.toHaveBeenCalled();
});

it('does not submit a disconnected composer', async () => {
  const f = await mount('direct', 'Nội dung', false);
  await f.key();
  expect(f.send).not.toHaveBeenCalled();
});

it('preserves the entire draft when a newline would exceed the Unicode character limit', async () => {
  const draft = '😀'.repeat(4000);
  const f = await mount('channel', draft);
  f.input.setSelectionRange(draft.length, draft.length);
  await f.key({ ctrlKey: true });
  expect(f.memory.store.getState().get('keyboard')?.draft).toBe(draft);
  expect(f.element.textContent).toContain('không được vượt quá 4.000');
  expect(f.send).not.toHaveBeenCalled();
});
