import { WorkspaceApiError } from './workspace-api';
import { sessionKey } from '../auth/session';
// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation, Link } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import type { AuthenticatedData } from '@colearnia/contracts';
import { InvitationProvider } from './InvitationContext';
import { useInvitation } from './invitation-context';
import {
  invitationFromFragment,
  loadInvitation,
  updateInvitation,
} from './invitation-context-storage';
import { InvitationPage } from './InvitationPage';
import { invitationJoinApi as api } from './invitation-join-api';
vi.mock('./invitation-join-api', () => ({
  invitationJoinApi: { preview: vi.fn(), accept: vi.fn(), status: vi.fn() },
}));
const token = 'A'.repeat(43),
  workspaceId = 'b'.repeat(24);
const preview = { workspaceId, workspaceName: 'Nhóm học', invitationRevision: 0, membership: null };
const session: AuthenticatedData = {
  user: {
    id: 'a'.repeat(24),
    displayName: 'Người thử',
    email: 'synthetic@example.test',
    avatarUrl: null,
  },
  expiresAt: new Date(Date.now() + 120000).toISOString(),
  csrfToken: 'synthetic',
};
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  updateInvitation(null);
  sessionStorage.clear();
  vi.restoreAllMocks();
});
async function mount(auth: AuthenticatedData | null, initial = '/invite#token=' + token) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  vi.mocked(api.preview).mockResolvedValue(preview);
  function Screen() {
    const location = useLocation();
    const invitation = useInvitation();
    return createElement(
      'div',
      null,
      createElement('output', { id: 'path' }, location.pathname + location.hash),
      location.pathname === '/invite'
        ? createElement(InvitationPage, { key: invitation.value?.token, session: auth })
        : createElement(Link, { to: '/invite' }, 'Quay lại lời mời'),
    );
  }
  await act(async () =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: [initial] },
            createElement(InvitationProvider, null, createElement(Screen)),
          ),
        ),
      ),
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
    client.clear();
  };
  async function click(text: string) {
    const button = [...element.querySelectorAll('button, a')].find(
      (node) => node.textContent === text,
    );
    expect(button, text).toBeDefined();
    await act(async () => {
      (button as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  return { element, client, click };
}
it('captures/removes fragment, preserves auth destination and never auto-accepts', async () => {
  const f = await mount(null);
  expect(f.element.querySelector('#path')?.textContent).toBe('/invite');
  expect(f.element.textContent).toContain('Nhóm học');
  expect(loadInvitation()?.token).toBe(token);
  expect(api.accept).not.toHaveBeenCalled();
  await f.click('Đăng ký');
  expect(f.element.querySelector('#path')?.textContent).toBe('/register');
  expect(loadInvitation()?.token).toBe(token);
  expect(
    JSON.stringify(
      f.client
        .getQueryCache()
        .getAll()
        .map((query) => query.queryKey),
    ),
  ).not.toContain(token);
  await f.click('Quay lại lời mời');
  await f.click('Hủy lời mời');
  expect(loadInvitation()).toBe(null);
});
it('requires explicit confirmation, opens the committed Workspace and clears the invitation', async () => {
  vi.mocked(api.accept).mockImplementation(async (input) => ({
    operationId: input.operationId,
    workspaceId,
    status: 'confirmed',
    active: true,
  }));
  const f = await mount(session);
  expect(api.accept).not.toHaveBeenCalled();
  await f.click('Xác nhận tham gia');
  expect(api.accept).toHaveBeenCalledTimes(1);
  expect(f.element.querySelector('#path')?.textContent).toBe('/workspaces/' + workspaceId);
  expect(loadInvitation()).toBe(null);
});
it('lost ACK is stored per actor and reconciled without replaying the mutation', async () => {
  vi.mocked(api.accept).mockRejectedValueOnce(new Error('synthetic timeout'));
  const f = await mount(session);
  await f.click('Xác nhận tham gia');
  expect(f.element.textContent).toContain('Chưa xác nhận được kết quả tham gia');
  expect(loadInvitation()?.pending?.actor).toBe(session.user.id + ':' + session.expiresAt);
  expect(
    Array.from(f.element.querySelectorAll('button')).find(
      (b) => b.textContent === 'Xác nhận tham gia',
    ),
  ).toBeUndefined();
  vi.mocked(api.status).mockResolvedValueOnce({
    operationId: loadInvitation()!.pending!.input.operationId,
    workspaceId,
    status: 'confirmed',
    active: true,
  });
  await f.click('Kiểm tra kết quả tham gia');
  expect(api.accept).toHaveBeenCalledTimes(1);
  expect(f.element.querySelector('#path')?.textContent).toBe('/workspaces/' + workspaceId);
});
it('malformed/duplicate fragment does not reuse an old invitation and storage denial is safe', () => {
  expect(invitationFromFragment('#token=' + token + '&token=' + token)).toBe(null);
  expect(invitationFromFragment('#token=invalid')).toBe(null);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('storage denied');
  });
  expect(() => updateInvitation({ token })).not.toThrow();
});
it('a late accept completion after unmount does not navigate or clear the next invitation', async () => {
  let complete!: (value: Awaited<ReturnType<typeof api.accept>>) => void;
  vi.mocked(api.accept).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  const f = await mount(session);
  await f.click('Xác nhận tham gia');
  await cleanup?.();
  cleanup = undefined;
  const next = 'B'.repeat(42) + 'A';
  updateInvitation({ token: next });
  await act(async () =>
    complete({ operationId: 'test', workspaceId, status: 'confirmed', active: true }),
  );
  expect(loadInvitation()?.token).toBe(next);
});
it('switching accounts never reconciles or replays the previous actor operation', async () => {
  updateInvitation({
    token,
    pending: {
      actor: 'old-actor:old-session',
      input: {
        token,
        operationId: crypto.randomUUID(),
        workspaceId,
        expectedInvitationRevision: 0,
        expectedActor: { userId: session.user.id, expiresAt: session.expiresAt },
        expectedMembership: null,
      },
    },
  });
  const f = await mount(session, '/invite');
  expect(f.element.textContent).not.toContain('Kiểm tra kết quả tham gia');
  expect(api.status).not.toHaveBeenCalled();
  expect(api.accept).not.toHaveBeenCalled();
  await f.click('Xác nhận tham gia');
  expect(api.accept).toHaveBeenCalledTimes(1);
});

for (const [status, code] of [
  [401, 'AUTH_REQUIRED'],
  [409, 'CONFLICT'],
  [503, 'DEPENDENCY_UNAVAILABLE'],
] as const) {
  it(`retains uncertain operation on HTTP ${status} and reconciles without resubmitting`, async () => {
    vi.mocked(api.accept).mockRejectedValueOnce(new WorkspaceApiError(status, code));
    const f = await mount(session);
    const invalidate = vi.spyOn(f.client, 'invalidateQueries');
    await f.click('Xác nhận tham gia');
    const pending = loadInvitation()!.pending!;
    expect(pending.actor).toBe(session.user.id + ':' + session.expiresAt);
    expect(f.element.textContent).toContain('Chưa xác nhận được kết quả tham gia');
    expect(
      [...f.element.querySelectorAll('button')].find(
        (button) => button.textContent === 'Xác nhận tham gia',
      ),
    ).toBeUndefined();
    if (status === 401)
      expect(invalidate).toHaveBeenCalledWith({ queryKey: sessionKey, exact: true });
    await f.click('Tải lại lời mời');
    expect(loadInvitation()!.pending!.input.operationId).toBe(pending.input.operationId);
    expect(api.accept).toHaveBeenCalledTimes(1);
    vi.mocked(api.status).mockResolvedValueOnce({
      operationId: pending.input.operationId,
      workspaceId,
      status: 'confirmed',
      active: true,
    });
    await f.click('Kiểm tra kết quả tham gia');
    expect(f.element.querySelector('#path')?.textContent).toBe('/workspaces/' + workspaceId);
    expect(api.accept).toHaveBeenCalledTimes(1);
  });
}
it('a failed auth read-back retains the operation and rechecks the session', async () => {
  vi.mocked(api.accept).mockRejectedValueOnce(new Error('lost ACK'));
  const f = await mount(session);
  await f.click('Xác nhận tham gia');
  const pending = loadInvitation()!.pending!;
  const invalidate = vi.spyOn(f.client, 'invalidateQueries');
  vi.mocked(api.status).mockRejectedValueOnce(new WorkspaceApiError(401, 'AUTH_REQUIRED'));
  await f.click('Kiểm tra kết quả tham gia');
  expect(loadInvitation()?.pending).toEqual(pending);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: sessionKey, exact: true });
  expect(api.accept).toHaveBeenCalledTimes(1);
});
