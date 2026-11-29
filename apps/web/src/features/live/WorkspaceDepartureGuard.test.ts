// @vitest-environment jsdom
import { act, createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryRouter, Link, RouterProvider } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceDepartureGuard } from './WorkspaceDepartureGuard';
import type { MainCall, MainCallState } from './runtime/mainCall';
import type { SessionProjection } from '@colearnia/contracts';

const a = 'a'.repeat(24);
const b = 'b'.repeat(24);
afterEach(() => vi.unstubAllGlobals());

it.each(['HOST', 'MEMBER'] as const)(
  'guards links and history for a %s using the held target',
  async (role) => {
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
    let state: MainCallState = {
      phase: 'active',
      expanded: false,
      target: { workspaceId: a, channelId: 'c'.repeat(24), channelName: 'Đang học' },
      projection: { viewer: { role, callGeneration: 1 }, epoch: 'epoch' } as SessionProjection,
    };
    let notify = () => {};
    const departForNavigation = vi.fn();
    const call = {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        notify = listener;
        return () => {};
      },
      canResume: () => true,
      departForNavigation,
    } as unknown as MainCall;
    const router = createMemoryRouter(
      [
        {
          path: '*',
          element: createElement(
            Fragment,
            null,
            createElement(WorkspaceDepartureGuard, { call }),
            createElement(Link, { to: '/workspaces/' + b }, 'Workspace B'),
          ),
        },
      ],
      { initialEntries: ['/workspaces/' + b, '/workspaces/' + a], initialIndex: 1 },
    );
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const client = new QueryClient();
    // Detail queries store workspaceApi.open()'s data directly, without a wrapper.
    client.setQueryData(['workspaces', 'user', 'open', a], {
      id: a,
      name: 'Lớp Giải thuật',
      role: 'MEMBER',
    });
    client.setQueryData(['workspaces', 'user', 'open', b], {
      id: b,
      name: 'Nhóm Công nghệ Web',
      role: 'OWNER',
    });
    try {
      await act(async () =>
        root.render(
          createElement(QueryClientProvider, { client }, createElement(RouterProvider, { router })),
        ),
      );
      await act(async () => container.querySelector<HTMLAnchorElement>('a')!.click());
      expect(router.state.location.pathname).toBe('/workspaces/' + a);
      expect(container.querySelector('dialog')!.textContent).toContain('Lớp Giải thuật');
      expect(container.querySelector('dialog')!.textContent).toContain('Nhóm Công nghệ Web');
      expect(container.querySelector('dialog')!.textContent).not.toContain(a);
      expect(container.querySelector('dialog')!.textContent).not.toContain(b);
      expect(container.textContent).toContain(
        role === 'HOST' ? 'kết thúc phiên cho mọi người' : 'Những người khác tiếp tục học',
      );
      await act(async () => {
        const cancel = new Event('cancel', { cancelable: true, bubbles: false });
        container.querySelector('dialog')!.dispatchEvent(cancel);
      });
      expect(departForNavigation).not.toHaveBeenCalled();
      await act(async () => {
        await router.navigate('/workspaces/' + a + '/channels/' + 'd'.repeat(24));
      });
      expect(container.querySelector('dialog')).toBeNull();
      await act(async () => container.querySelector<HTMLAnchorElement>('a')!.click());
      await act(async () => {
        state = {
          ...state,
          projection: {
            ...state.projection!,
            viewer: { ...state.projection!.viewer, role: role === 'HOST' ? 'MEMBER' : 'HOST' },
          },
        };
        notify();
      });
      expect(container.textContent).toContain('Trạng thái cuộc gọi đã thay đổi');
      const acknowledge = container.querySelectorAll('button');
      await act(async () => acknowledge[acknowledge.length - 1]!.click());
      expect(departForNavigation).not.toHaveBeenCalled();
      await act(async () => container.querySelector<HTMLButtonElement>('button')!.click());
      await act(async () => {
        await router.navigate('/workspaces/' + a, { replace: true });
      });
      await act(async () => {
        await router.navigate(-2);
      });
      expect(router.state.location.pathname).toBe('/workspaces/' + a);
      const buttons = container.querySelectorAll('button');
      await act(async () => buttons[buttons.length - 1]!.click());
      expect(departForNavigation).toHaveBeenCalledOnce();
      expect(router.state.location.pathname).toBe('/workspaces/' + b);
      await act(async () => {
        await router.navigate(1);
      });
      expect(router.state.location.pathname).toBe('/workspaces/' + a);
      expect(container.querySelector('dialog')).toBeNull();
    } finally {
      act(() => root.unmount());
      router.dispose();
      client.clear();
      container.remove();
      vi.restoreAllMocks();
    }
  },
);
