// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import type { AuthenticatedData } from '@colearnia/contracts';
import { AuthBoundary } from './AuthBoundary';
import { authApi, sessionKey } from './session';
import { RecordingPage } from '../workspaces/RecordingPage';
const mainCall = vi.hoisted(() => ({ setAuth: vi.fn(), clear: vi.fn() }));
vi.mock('../live/runtime/mainCallContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../live/runtime/mainCallContext')>()),
  useMainCall: () => mainCall,
}));
vi.mock('./AuthScreen', () => ({
  AuthScreen: () => createElement('div', null, 'Đăng nhập fixture'),
}));
vi.mock('../workspaces/WorkspacePages', () => ({
  WorkspaceOpen: () =>
    createElement(
      'div',
      { 'data-workspace-frame': true },
      createElement(RecordingPage, { embedded: true }),
    ),
}));

it('preserves the recording destination through login and clears the protected player on session loss', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const me = vi.spyOn(authApi, 'me').mockResolvedValue(null);
  const fetch = vi.fn(async () => new Response(JSON.stringify({ recordings: [], cursor: null })));
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  const root = createRoot(container);
  const session: AuthenticatedData = {
    user: {
      id: '1'.repeat(24),
      displayName: 'Viewer',
      email: 'viewer@example.test',
      avatarUrl: null,
    },
    csrfToken: 'fixture-csrf',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  const path =
    '/workspaces/' +
    '3'.repeat(24) +
    '/channels/' +
    '2'.repeat(24) +
    '/recordings/' +
    'a'.repeat(24);
  const settle = async () => {
    await act(async () => {
      await new Promise((done) => setTimeout(done, 50));
    });
  };
  try {
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: [path] },
            createElement(
              Routes,
              null,
              createElement(Route, { path: '/login', element: createElement(AuthBoundary) }),
              createElement(Route, {
                path: '/workspaces/:workspaceId/channels/:channelId/recordings/:recordingId',
                element: createElement(AuthBoundary),
              }),
            ),
          ),
        ),
      ),
    );
    await settle();
    expect(container.textContent).toContain('Đăng nhập fixture');
    expect(fetch).not.toHaveBeenCalled();
    me.mockResolvedValue(session);
    await act(async () => {
      client.setQueryData(sessionKey, session);
    });
    await settle();
    await settle();
    const video = container.querySelector('video')!;
    expect(video, container.textContent ?? '').not.toBeNull();
    expect(container.querySelector('[data-workspace-frame]')).not.toBeNull();
    expect(video.src).toContain('/recordings/' + 'a'.repeat(24) + '/content');
    me.mockResolvedValue(null);
    await act(async () => {
      client.setQueryData(sessionKey, null);
    });
    await settle();
    expect(container.querySelector('video')).toBeNull();
    expect(video.getAttribute('src')).toBeNull();
    expect(pause).toHaveBeenCalled();
    expect(load).toHaveBeenCalled();
    expect(container.textContent).toContain('Đăng nhập fixture');
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
