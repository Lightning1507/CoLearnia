// @vitest-environment jsdom
import { act, createElement as h, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceOpen, WorkspacePicker } from './WorkspacePages';
import { workspaceApi, WorkspaceApiError } from './workspace-api';
import { sessionKey } from '../auth/session';
import { createTextMemory, TextMemoryContext } from '../text/text-memory';
const lifecycle = vi.hoisted(() => ({ mount: vi.fn(), dispose: vi.fn() }));
vi.mock('../channels/ChannelWorkspace', () => ({
  ChannelWorkspace: function Content() {
    const [draft, setDraft] = useState('');
    useEffect(() => {
      lifecycle.mount();
      return () => {
        lifecycle.dispose();
      };
    }, []);
    return h(
      'div',
      null,
      'Workspace content',
      h('input', {
        'aria-label': 'Draft',
        value: draft,
        onChange: (event) => setDraft(event.currentTarget.value),
      }),
    );
  },
}));
const wid = 'b'.repeat(24),
  uid = 'a'.repeat(24),
  other = 'c'.repeat(24),
  expiresAt = '2099-01-01T00:00:00.000Z';
const session = {
  user: { id: uid, displayName: 'Owner', email: 'test@example.test', avatarUrl: null },
  csrfToken: 'test-csrf',
  expiresAt,
};
const summary = {
  id: wid,
  name: 'Workspace test',
  ownerId: uid,
  revision: 0,
  role: 'MEMBER' as const,
};
const openKey = ['workspaces', uid, 'open', wid];
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
});
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
async function mount(initialError?: Error) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey, session);
  const ownKeys = [
    ['channels', uid, wid, expiresAt, 'content'],
    ['workspaces', uid, 'members', wid, expiresAt],
    ['workspaces', uid, 'members', wid, expiresAt, 'operation'],
    ['workspaces', uid, 'private-access', wid, expiresAt, 'channel'],
    ['workspaces', uid, 'private-access', wid, expiresAt, 'channel', 'operation'],
    ['workspaces', uid, 'private-member-picker', wid, expiresAt],
  ];
  for (const key of ownKeys) client.setQueryData(key, 'old scope');
  const otherKey = ['channels', uid, other, expiresAt, 'content'];
  client.setQueryData(otherKey, 'other scope');
  const memory = createTextMemory();
  memory.update(wid + ':text', () => ({ draft: 'old draft', outbox: [] }));
  memory.update(other + ':text', () => ({ draft: 'other draft', outbox: [] }));
  const open = vi.spyOn(workspaceApi, 'open');
  if (initialError) open.mockRejectedValue(initialError);
  else open.mockResolvedValue(summary);
  vi.spyOn(workspaceApi, 'list').mockResolvedValue({
    items: [{ ...summary, id: other }],
    nextCursor: null,
  });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  function Location() {
    return h('span', { 'data-location': true }, useLocation().pathname);
  }
  await act(async () => {
    root.render(
      h(
        QueryClientProvider,
        { client },
        h(
          TextMemoryContext.Provider,
          { value: memory },
          h(
            MemoryRouter,
            { initialEntries: ['/workspaces/' + wid] },
            h(Location),
            h(
              Routes,
              null,
              h(Route, {
                path: '/workspaces/:workspaceId',
                element: h(WorkspaceOpen, { userId: uid, expiresAt, account: null }),
              }),
              h(Route, {
                path: '/workspaces',
                element: h(WorkspacePicker, { session, account: null }),
              }),
            ),
          ),
        ),
      ),
    );
  });
  await act(flush);
  dispose = async () => {
    await act(async () => root.unmount());
    client.clear();
    element.remove();
  };
  async function refresh(error: Error) {
    open.mockRejectedValue(error);
    await act(async () => {
      await client.refetchQueries({ queryKey: openKey });
      await flush();
    });
    await act(flush);
  }
  return { client, ownKeys, otherKey, memory, element, refresh, open };
}
it.each([
  new WorkspaceApiError(503, 'DEPENDENCY_UNAVAILABLE'),
  new TypeError('Synthetic network loss'),
])(
  'keeps the mounted Workspace and its local state when a background read is uncertain (%s)',
  async (error) => {
    const f = await mount();
    const input = f.element.querySelector('input');
    expect(input).not.toBeNull();
    await f.refresh(error);
    expect(f.element.textContent).toContain('Workspace content');
    expect(f.element.textContent).toContain('Chưa kiểm tra lại được quyền Workspace');
    expect(f.element.querySelector('input')).toBe(input);
    expect(lifecycle.mount).toHaveBeenCalledOnce();
    expect(lifecycle.dispose).not.toHaveBeenCalled();
    expect(f.memory.store.getState().has(wid + ':text')).toBe(true);
    f.open.mockResolvedValue(summary);
    await act(async () => {
      await f.client.refetchQueries({ queryKey: openKey });
      await flush();
    });
    expect(f.element.querySelector('input')).toBe(input);
    expect(f.element.textContent).not.toContain('Chưa kiểm tra lại được quyền Workspace');
  },
);
it.each([403, 404])(
  'confirmed scope loss (%s) returns to picker, clears only that scope and keeps auth',
  async (status) => {
    const f = await mount();
    await f.refresh(new WorkspaceApiError(status, status === 404 ? 'NOT_FOUND' : 'FORBIDDEN'));
    expect(f.element.querySelector('[data-location]')?.textContent).toBe('/workspaces');
    expect(f.element.textContent).toContain('Bạn không còn quyền truy cập Workspace vừa mở.');
    expect(f.element.textContent).not.toContain('Workspace content');
    expect(f.client.getQueryData(sessionKey)).toEqual(session);
    expect(f.client.getQueryData(f.otherKey)).toBe('other scope');
    for (const key of [...f.ownKeys, openKey]) expect(f.client.getQueryData(key)).toBeUndefined();
    expect(f.memory.store.getState().has(wid + ':text')).toBe(false);
    expect(f.memory.store.getState().get(other + ':text')?.draft).toBe('other draft');
    expect(lifecycle.dispose).toHaveBeenCalledOnce();
  },
);
it('initial unknown Workspace URL keeps its 404 page rather than claiming a previous membership was revoked', async () => {
  const f = await mount(new WorkspaceApiError(404, 'NOT_FOUND'));
  expect(f.element.querySelector('[data-location]')?.textContent).toBe('/workspaces/' + wid);
  expect(f.element.textContent).toContain('Không tìm thấy Workspace');
  expect(lifecycle.mount).not.toHaveBeenCalled();
  expect(f.client.getQueryData(sessionKey)).toEqual(session);
});
it('confirmed auth loss clears the current session instead of treating it as Workspace-only revocation', async () => {
  const f = await mount();
  await f.refresh(new WorkspaceApiError(401, 'AUTH_REQUIRED'));
  expect(f.client.getQueryData(sessionKey)).toBeNull();
  expect(f.element.textContent).not.toContain('Workspace content');
});

it('an old Workspace denial cannot navigate or clear the replacement login session', async () => {
  const f = await mount();
  const replacement = {
    ...session,
    user: { ...session.user, id: 'd'.repeat(24) },
    csrfToken: 'new-session-csrf',
  };
  f.client.setQueryData(sessionKey, replacement);
  await f.refresh(new WorkspaceApiError(404, 'NOT_FOUND'));
  expect(f.element.querySelector('[data-location]')?.textContent).toBe('/workspaces/' + wid);
  expect(f.client.getQueryData(sessionKey)).toEqual(replacement);
  expect(f.client.getQueryData(f.otherKey)).toBe('other scope');
  expect(f.memory.store.getState().get(other + ':text')?.draft).toBe('other draft');
});
