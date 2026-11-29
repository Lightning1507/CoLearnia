// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { MainCallProvider } from './MainCallProvider';
import { MainCall } from './runtime/mainCall';
import type { MainCallState } from './runtime/mainCall';
import type { CallControllerOwner } from './runtime/callController';

vi.mock('./runtime/mainCall', () => ({ MainCall: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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
