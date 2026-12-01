// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { PrivateChannelAccess } from './PrivateChannelAccess';
import { privateAccessApi } from './private-access-api';
import { memberApi } from '../workspaces/member-api';
import { sessionKey } from '../auth/session';
import { WorkspaceApiError } from '../workspaces/workspace-api';
vi.mock('./private-access-api', () => ({
  privateAccessApi: { list: vi.fn(), mutate: vi.fn(), operation: vi.fn() },
}));
vi.mock('../workspaces/member-api', () => ({ memberApi: { list: vi.fn() } }));
const userId = 'a'.repeat(24),
  workspaceId = 'b'.repeat(24),
  channelId = 'c'.repeat(24),
  membershipId = 'd'.repeat(24),
  expiresAt = '2099-01-01T00:00:00.000Z';
const member = {
  userId,
  membershipId,
  incarnation: 2,
  revision: 3,
  displayName: 'Quân thử',
  role: 'ADMIN' as const,
  canChangeRole: false,
  canRemove: false,
};
const result = {
  operationId: '00000000-0000-4000-8000-000000000001',
  workspaceId,
  channelId,
  membershipId,
  incarnation: 2,
  action: 'ADD' as const,
  status: 'completed' as const,
  permissionRevoked: false,
  pendingInvalidated: false,
  cleanupPending: false,
};
let clean: (() => Promise<void>) | undefined;
afterEach(async () => {
  await clean?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function tick() {
  for (let i = 0; i < 4; i++)
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
}
async function mount(granted = false) {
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
      this.dispatchEvent(new Event('close'));
    },
  });
  vi.mocked(privateAccessApi.list).mockResolvedValue({
    channelRevision: 7,
    items: granted
      ? [
          {
            membershipId,
            userId,
            incarnation: 2,
            membershipRevision: 3,
            displayName: member.displayName,
            state: 'GRANTED',
          },
        ]
      : [],
    nextCursor: null,
  });
  vi.mocked(memberApi.list).mockResolvedValue({ items: [member], nextCursor: null });
  vi.mocked(privateAccessApi.mutate).mockResolvedValue(result);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(sessionKey, { user: { id: userId }, expiresAt, csrfToken: 'test-only-csrf' });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  await act(async () =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(PrivateChannelAccess, {
          workspaceId,
          channelId,
          channelName: 'Riêng tư',
          userId,
          expiresAt,
          onClose: () => {},
        }),
      ),
    ),
  );
  clean = async () => {
    await act(async () => root.unmount());
    client.clear();
    element.remove();
  };
  await tick();
  const button = (label: string) =>
    [...element.querySelectorAll('button')].find((b) => b.textContent === label)!;
  const click = async (label: string) => {
    await act(async () => button(label).click());
    await tick();
  };
  const choose = async () => {
    const select = element.querySelector('select')!;
    await act(async () => {
      select.value = membershipId;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  return { element, client, button, click, choose };
}
it('admin without content grant may select and add themselves with exact server stamps', async () => {
  const f = await mount();
  await f.choose();
  await f.click('Thêm / cấp lại quyền');
  expect(privateAccessApi.mutate).toHaveBeenCalledWith(
    workspaceId,
    channelId,
    membershipId,
    'ADD',
    expect.objectContaining({
      expectedIncarnation: 2,
      expectedMembershipRevision: 3,
      expectedChannelRevision: 7,
    }),
    'test-only-csrf',
    expect.any(AbortSignal),
  );
  expect(f.element.textContent).toContain('Đã cập nhật quyền truy cập.');
});
it('remove requires confirmation and treats completed with cleanupPending as confirmed revocation', async () => {
  const f = await mount(true);
  vi.mocked(privateAccessApi.mutate).mockResolvedValue({
    ...result,
    action: 'REMOVE',
    permissionRevoked: true,
    pendingInvalidated: true,
    cleanupPending: true,
  });
  const before = vi.mocked(privateAccessApi.mutate).mock.calls.length;
  await f.click('Gỡ quyền Quân thử');
  expect(privateAccessApi.mutate).toHaveBeenCalledTimes(before);
  expect(f.element.querySelector('dialog')!.open).toBe(true);
  await f.click('Xác nhận gỡ quyền');
  expect(f.element.textContent).toContain('máy chủ còn dọn tài nguyên cũ');
  expect(f.element.textContent).not.toContain('Gửi lại đúng yêu cầu');
});
it('lost mutation response keeps operation for read-back and never automatically replays', async () => {
  const f = await mount();
  const before = vi.mocked(privateAccessApi.mutate).mock.calls.length;
  vi.mocked(privateAccessApi.mutate).mockRejectedValue(new TypeError('synthetic network loss'));
  await f.choose();
  await f.click('Thêm / cấp lại quyền');
  expect(f.element.textContent).toContain('Chưa xác nhận được kết quả');
  vi.mocked(privateAccessApi.operation).mockResolvedValue(result);
  await f.click('Kiểm tra kết quả');
  expect(privateAccessApi.mutate).toHaveBeenCalledTimes(before + 1);
  expect(f.element.textContent).toContain('Đã cập nhật quyền truy cập');
});
it('confirmed permission loss hides cached private list and mutation controls', async () => {
  const f = await mount(true);
  vi.mocked(privateAccessApi.list).mockRejectedValue(new WorkspaceApiError(403, 'FORBIDDEN'));
  await f.click('Tải lại danh sách');
  expect(f.element.textContent).toContain('Không còn quyền quản lý kênh này');
  expect(f.element.querySelector('select')).toBeNull();
  expect(f.element.textContent).not.toContain('Gỡ quyền Quân thử');
});

it('does not submit a new ADD for a member whose current grant is already active', async () => {
  const f = await mount(true);
  const before = vi.mocked(privateAccessApi.mutate).mock.calls.length;
  await f.choose();
  await f.click('Thêm / cấp lại quyền');
  expect(privateAccessApi.mutate).toHaveBeenCalledTimes(before);
  expect(f.element.textContent).toContain('Thành viên đã có quyền truy cập kênh này.');
});
