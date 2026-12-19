// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { BoardClearButton } from './BoardClearButton';

it('clears only after explicit modal confirmation on the same board', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const prototype = HTMLDialogElement.prototype;
  const properties = Object.getOwnPropertyDescriptors(prototype);
  Object.defineProperties(prototype, {
    showModal: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value(this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const clear = vi.fn();
  const render = (context: string) =>
    act(async () =>
      root.render(<BoardClearButton context={context} disabled={false} onClear={clear} />),
    );
  const click = (selector: string) =>
    act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
  try {
    await render('source-1');
    await click('button');
    expect(container.querySelector('dialog[open] h2')?.textContent).toBe('Xóa toàn bộ nét vẽ?');
    expect(clear).not.toHaveBeenCalled();
    await click('dialog button:first-child');
    expect(container.querySelector('dialog[open]')).toBeNull();
    await click('button');
    await act(async () => {
      container.querySelector('dialog')!.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(container.querySelector('dialog[open]')).toBeNull();
    await click('button');
    await render('source-2');
    expect(container.querySelector('dialog[open]')).toBeNull();
    await click('dialog button:last-child');
    expect(clear).not.toHaveBeenCalled();
    await click('button');
    await click('dialog button:last-child');
    expect(clear).toHaveBeenCalledTimes(1);
    expect(container.querySelector('dialog[open]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    for (const key of ['showModal', 'close']) {
      if (properties[key]) Object.defineProperty(prototype, key, properties[key]);
      else Reflect.deleteProperty(prototype, key);
    }
    vi.unstubAllGlobals();
  }
});
