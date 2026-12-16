// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ThreadPanel } from './ThreadPanel';
it('resizes by keyboard within bounds, resets without closing, and closes from panel content', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let parentWidth = 1200;
  let resized: () => void = () => {};
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const container = document.createElement('div');
  document.body.append(container);
  vi.spyOn(container, 'getBoundingClientRect').mockImplementation(
    () => ({ width: parentWidth }) as DOMRect,
  );
  const root = createRoot(container),
    close = vi.fn();
  try {
    await act(async () =>
      root.render(
        createElement(ThreadPanel, {
          onClose: close,
          children: createElement('button', null, 'Nội dung'),
        }),
      ),
    );
    const separator = container.querySelector<HTMLButtonElement>('[role=separator]')!;
    const key = async (value: string) =>
      act(async () =>
        separator.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true })),
      );
    expect(separator.getAttribute('aria-valuenow')).toBe('380');
    await key('ArrowLeft');
    expect(separator.getAttribute('aria-valuenow')).toBe('404');
    await key('End');
    expect(separator.getAttribute('aria-valuenow')).toBe('680');
    await key('ArrowLeft');
    expect(separator.getAttribute('aria-valuenow')).toBe('680');
    await key('Home');
    expect(separator.getAttribute('aria-valuenow')).toBe('280');
    await key('Escape');
    expect(separator.getAttribute('aria-valuenow')).toBe('380');
    expect(close).not.toHaveBeenCalled();
    await key('End');
    parentWidth = 720;
    await act(async () => resized());
    expect(separator.getAttribute('aria-valuenow')).toBe('400');
    await act(async () =>
      container
        .querySelector('section')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
    );
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    expect(disconnect).toHaveBeenCalledOnce();
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
