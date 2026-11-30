// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceInvitations } from './WorkspaceInvitations';
import { invitationApi, invitationUrl } from './invitation-api';
import { sessionKey } from '../auth/session';
import { WorkspaceApiError } from './workspace-api';
vi.mock('./invitation-api', async (original) => ({
  ...(await original<typeof import('./invitation-api')>()),
  invitationApi: { read: vi.fn(), mutate: vi.fn(), operation: vi.fn() },
}));
const userId = 'a'.repeat(24),
  workspaceId = 'b'.repeat(24),
  expiresAt = new Date(Date.now() + 120000).toISOString();
const enabled = { workspaceId, status: 'enabled' as const, revision: 2, token: 'A'.repeat(43) };
let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
});
async function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value() {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value() {
      this.open = false;
    },
  });
  const clipboard = { writeText: vi.fn(async () => undefined) };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  const client = new QueryClient();
  client.setQueryData(sessionKey, {
    user: { id: userId, displayName: 'Owner' },
    csrfToken: 'csrf-test',
    expiresAt,
  });
  vi.mocked(invitationApi.read).mockResolvedValue(enabled);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => {
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(
          QueryClientProvider,
          { client },
          createElement(WorkspaceInvitations, { workspaceId, userId, expiresAt }),
        ),
      ),
    );
  });
  cleanup = async () => {
    await act(async () => root.unmount());
    element.remove();
    client.clear();
  };
  async function click(text: string) {
    const button = Array.from(element.querySelectorAll('button')).find(
      (row) => row.textContent === text,
    );
    expect(button, text).toBeDefined();
    await act(async () => button!.click());
  }
  return { client, element, click, clipboard };
}
it('StrictMode loads correctly; copy reads current permission, keeps token out of URL query/cache and reports actual Clipboard completion', async () => {
  const f = await mount();
  expect(f.element.querySelector('input')?.value).toContain('/invite#token=');
  const link = new URL(invitationUrl(enabled.token, 'https://app.example.test'));
  expect(link.search).toBe('');
  expect(link.pathname).toBe('/invite');
  await f.click('Sao chép');
  expect(f.clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('#token='));
  expect(f.element.textContent).toContain('Đã sao chép');
  expect(
    JSON.stringify(
      f.client
        .getQueryCache()
        .getAll()
        .map((row) => row.state.data),
    ),
  ).not.toContain(enabled.token);
  f.clipboard.writeText.mockRejectedValueOnce(new Error('Clipboard denied'));
  await f.click('Sao chép');
  expect(f.element.textContent).toContain('Chưa sao chép được');
  expect(f.element.textContent).toContain('quyền Clipboard');
  expect(f.element.textContent).not.toContain('Đã sao chép');
  expect(f.element.textContent).not.toContain('không còn quyền');
  expect(f.element.querySelector('button')?.disabled).toBe(false);
});
it('unknown mutation hides old token, never auto-replays and confirms only with a matching receipt', async () => {
  const f = await mount();
  vi.mocked(invitationApi.mutate).mockRejectedValueOnce(new Error('Lost response'));
  await f.click('Tạo lại link');
  await f.click('Xác nhận');
  expect(f.element.querySelector('input')).toBeNull();
  expect(f.element.textContent).toContain('Chưa xác nhận được kết quả');
  expect(invitationApi.mutate).toHaveBeenCalledOnce();
  const op = vi.mocked(invitationApi.mutate).mock.calls[0]![2].operationId;
  vi.mocked(invitationApi.operation).mockResolvedValueOnce({
    operationId: op,
    status: 'unknown',
    current: enabled,
  });
  await f.click('Kiểm tra thao tác');
  expect(f.element.querySelector('input')).toBeNull();
  expect(invitationApi.mutate).toHaveBeenCalledOnce();
  vi.mocked(invitationApi.operation).mockResolvedValueOnce({
    operationId: op,
    status: 'confirmed',
    current: { workspaceId, status: 'disabled', revision: 3, token: null },
  });
  await f.click('Kiểm tra thao tác');
  expect(f.element.textContent).toContain('Đã xác nhận thao tác');
  expect(f.element.textContent).toContain('Link đã tắt');
});
it('stale revision forces reload, and permission loss during copy removes the link', async () => {
  const f = await mount();
  vi.mocked(invitationApi.mutate).mockRejectedValueOnce(new WorkspaceApiError(409, 'CONFLICT'));
  await f.click('Tắt link');
  await f.click('Xác nhận');
  expect(f.element.textContent).toContain('Link mời đã thay đổi');
  expect(f.element.querySelector('input')).toBeNull();
  await f.click('Tải trạng thái hiện hành');
  vi.mocked(invitationApi.read).mockRejectedValueOnce(new WorkspaceApiError(403, 'FORBIDDEN'));
  await f.click('Sao chép');
  expect(f.element.querySelector('input')).toBeNull();
  expect(f.clipboard.writeText).not.toHaveBeenCalled();
});
it.each(['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'])(
  'preserves the access-loss notice when copy revalidation returns %s',
  async (code) => {
    const f = await mount();
    vi.mocked(invitationApi.read).mockRejectedValueOnce(
      new WorkspaceApiError(
        code === 'AUTH_REQUIRED' ? 401 : code === 'NOT_FOUND' ? 404 : 403,
        code,
      ),
    );
    await f.click('Sao chép');
    expect(f.element.textContent).toContain('Bạn không còn quyền quản lý link mời.');
    expect(f.element.textContent).not.toContain('thử lại');
    expect(f.element.textContent).not.toContain('Clipboard');
    expect(f.element.querySelector('input')).toBeNull();
    expect(f.clipboard.writeText).not.toHaveBeenCalled();
    expect(
      Array.from(f.element.querySelectorAll('button')).filter(
        (button) => !button.closest('dialog'),
      ),
    ).toHaveLength(0);
  },
);
it('keeps read failures during copy distinct from Clipboard failures and allows reloading', async () => {
  const f = await mount();
  vi.mocked(invitationApi.read).mockRejectedValueOnce(
    new WorkspaceApiError(503, 'DEPENDENCY_UNAVAILABLE'),
  );
  await f.click('Sao chép');
  expect(f.element.textContent).toContain('Chưa tải được link mời');
  expect(f.element.textContent).not.toContain('Clipboard');
  expect(f.clipboard.writeText).not.toHaveBeenCalled();
  expect(f.element.querySelector('input')).toBeNull();
  await f.click('Tải trạng thái hiện hành');
  expect(f.element.querySelector('input')).not.toBeNull();
});
it('late responses after unmount cannot place a secret in another panel/cache', async () => {
  const f = await mount();
  let resolve!: (value: typeof enabled) => void;
  vi.mocked(invitationApi.read).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await f.click('Tải trạng thái hiện hành');
  await cleanup?.();
  cleanup = undefined;
  await act(async () => resolve(enabled));
  expect(f.element.querySelector('input')).toBeNull();
  expect(f.client.getQueryCache().getAll()).toEqual([]);
});

it('a structured CSRF rejection is not presented as an uncertain committed mutation', async () => {
  const f = await mount();
  vi.mocked(invitationApi.mutate).mockRejectedValueOnce(new WorkspaceApiError(403, 'CSRF_INVALID'));
  await f.click('Tạo lại link');
  await f.click('Xác nhận');
  expect(f.element.textContent).toContain('Mã bảo vệ không hợp lệ');
  expect(f.element.textContent).not.toContain('Kiểm tra thao tác');
  expect(f.element.querySelector('input')).toBeNull();
});

it('clears plaintext promptly when the current authentication cache is cleared', async () => {
  const f = await mount();
  expect(f.element.querySelector('input')).not.toBeNull();
  await act(async () => {
    f.client.setQueryData(sessionKey, null);
  });
  expect(f.element.querySelector('input')).toBeNull();
  expect(f.element.textContent).toContain('Phiên đăng nhập đã thay đổi');
});
