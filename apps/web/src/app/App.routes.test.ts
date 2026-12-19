// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from './App';
vi.mock('../features/live/runtime/CallControllerProvider', () => ({
  CallControllerProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../features/live/MainCallProvider', () => ({
  MainCallProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../features/auth/AuthBoundary', () => ({
  AuthBoundary: () => createElement('main', null, 'Authenticated route: ' + useLocation().pathname),
}));
vi.mock('../features/workspaces/WorkspaceFixturePage', () => ({
  WorkspaceFixturePage: () => createElement('main', null, 'Development fixture'),
}));
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  vi.unstubAllEnvs();
});
async function mount(path: string, development: boolean) {
  vi.stubEnv('DEV', development);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(MemoryRouter, { initialEntries: [path] }, createElement(App)),
      ),
    ),
  );
  dispose = async () => {
    await act(async () => root.unmount());
    client.clear();
    element.remove();
  };
  return element;
}
it('redirects the legacy preview URL to the authenticated workspace picker', async () => {
  const element = await mount('/workspace', false);
  expect(element.textContent).toBe('Authenticated route: /workspaces');
});
it('does not expose the fixture route in production', async () => {
  const element = await mount('/dev/workspace', false);
  expect(element.textContent).toContain('Không tìm thấy trang');
  expect(element.textContent).not.toContain('Development fixture');
});
it('keeps the fixture on an explicit development route', async () => {
  const element = await mount('/dev/workspace', true);
  expect(element.textContent).toBe('Development fixture');
});
it.each([
  '/workspaces/333333333333333333333333/channels/222222222222222222222222/recordings',
  '/workspaces/333333333333333333333333/channels/222222222222222222222222/recordings/aaaaaaaaaaaaaaaaaaaaaaaa',
])('mounts recording pages through the auth boundary: %s', async (path) => {
  const element = await mount(path, false);
  expect(element.textContent).toBe('Authenticated route: ' + path);
});
