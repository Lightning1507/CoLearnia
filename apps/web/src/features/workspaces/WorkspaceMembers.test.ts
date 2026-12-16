// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceMembers } from './WorkspaceMembers';
import { memberApi } from './member-api';
import { authApi, sessionKey } from '../auth/session';
import { WorkspaceApiError } from './workspace-api';
vi.mock('./member-api', () => ({
  memberApi: { list: vi.fn(), mutate: vi.fn(), operation: vi.fn() },
}));
const userId = 'a'.repeat(24),
  workspaceId = 'b'.repeat(24),
  target = 'c'.repeat(24),
  expiresAt = '2099-01-01T00:00:00.000Z';
const member = {
  userId: target,
  membershipId: 'd'.repeat(24),
  incarnation: 3,
  revision: 8,
  displayName: 'Người thử',
  role: 'MEMBER' as const,
  canRemove: true,
  canChangeRole: true,
};
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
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
      this.dispatchEvent(new Event('close'));
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(sessionKey, {
    user: { id: userId, displayName: 'Owner', email: 'test@example.test', avatarUrl: null },
    csrfToken: 'test-csrf',
    expiresAt,
  });
  vi.mocked(memberApi.list).mockResolvedValue({ items: [member], nextCursor: null });
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(WorkspaceMembers, {
          workspaceId,
          workspaceName: 'Workspace thử',
          userId,
          expiresAt,
          onAccessLost() {},
        }),
      ),
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  dispose = async () => {
    await act(async () => root.unmount());
    client.clear();
    element.remove();
  };
  function button(text: string) {
    const found = [...element.querySelectorAll('button')].find(
      (button) => button.textContent === text,
    );
    if (!found) throw new Error('Missing button ' + text);
    return found;
  }
  async function click(text: string) {
    await act(async () => button(text).click());
  }
  return { element, client, click };
}
it('cancel does not mutate; confirm sends original incarnation/revision and waits for authority before success', async () => {
  const f = await mount();
  await f.click('Xóa khỏi Workspace');
  await f.click('Hủy');
  expect(memberApi.mutate).not.toHaveBeenCalled();
  let complete!: (value: Awaited<ReturnType<typeof memberApi.mutate>>) => void;
  vi.mocked(memberApi.mutate).mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await f.click('Xóa khỏi Workspace');
  await f.click('Xác nhận');
  expect(memberApi.mutate).toHaveBeenCalledWith(
    workspaceId,
    target,
    expect.objectContaining({
      expectedMembershipId: member.membershipId,
      expectedIncarnation: 3,
      expectedRevision: 8,
    }),
    'test-csrf',
    expect.any(AbortSignal),
  );
  expect(f.element.textContent).not.toContain('Đã cập nhật thành viên.');
  await act(async () =>
    complete({
      operationId: '00000000-0000-4000-8000-000000000001',
      workspaceId,
      userId: target,
      membershipId: member.membershipId,
      incarnation: 3,
      action: 'REMOVE',
      status: 'completed',
      permissionRevoked: true,
      pendingInvalidated: true,
      cleanupPending: true,
    }),
  );
  expect(f.element.textContent).toContain(
    'Thay đổi đã xác nhận; máy chủ đang dọn tài nguyên còn lại.',
  );
  expect(f.element.textContent).not.toContain('chưa được xác nhận');
});
it('unknown response retains the exact operation for read-back, while 409 requires fresh confirmation', async () => {
  const f = await mount();
  vi.mocked(memberApi.mutate).mockRejectedValue(new Error('Synthetic connection loss'));
  await f.click('Đặt làm quản trị viên');
  await f.click('Xác nhận');
  const sent = vi.mocked(memberApi.mutate).mock.calls.at(-1)![2];
  expect(f.element.textContent).toContain('Chưa xác nhận được kết quả.');
  vi.mocked(memberApi.operation).mockResolvedValue({
    operationId: sent.operationId,
    workspaceId,
    userId: target,
    membershipId: member.membershipId,
    incarnation: 3,
    action: 'ROLE',
    status: 'completed',
    permissionRevoked: false,
    pendingInvalidated: false,
    cleanupPending: false,
  });
  await f.click('Kiểm tra kết quả');
  expect(memberApi.operation).toHaveBeenCalledWith(
    workspaceId,
    sent.operationId,
    expect.any(AbortSignal),
  );
  expect(f.element.textContent).toContain('Đã cập nhật thành viên.');
  vi.mocked(memberApi.mutate).mockRejectedValue(new WorkspaceApiError(409, 'CONFLICT'));
  await f.click('Đặt làm quản trị viên');
  await f.click('Xác nhận');
  expect(f.element.textContent).toContain('Dữ liệu đã thay đổi.');
});

it('a target removed by another admin stops the rejected attempt and refreshes other available actions', async () => {
  const f = await mount();
  await f.click('Xóa khỏi Workspace');
  vi.mocked(memberApi.mutate).mockRejectedValue(new WorkspaceApiError(404, 'NOT_FOUND'));
  const other = {
    ...member,
    userId: 'e'.repeat(24),
    membershipId: 'f'.repeat(24),
    displayName: 'Thành viên khác',
  };
  vi.mocked(memberApi.list).mockResolvedValue({ items: [other], nextCursor: null });
  await f.click('Xác nhận');
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  expect(f.element.textContent).toContain('không xác nhận yêu cầu cũ đã hoàn tất');
  expect(f.element.textContent).not.toContain('Yêu cầu cho Người thử chưa được xác nhận');
  expect(f.element.textContent).toContain('Thành viên khác');
  const promote = [...f.element.querySelectorAll('button')].find(
    (button) => button.textContent === 'Đặt làm quản trị viên',
  );
  expect(promote?.disabled).toBe(false);
  expect(memberApi.mutate).toHaveBeenCalledOnce();
});
it('a missing read-back receipt alone never clears an ambiguous attempt; explicit rejected replay can stop it', async () => {
  const f = await mount();
  vi.mocked(memberApi.mutate).mockRejectedValue(new Error('Synthetic lost ACK'));
  await f.click('Xóa khỏi Workspace');
  await f.click('Xác nhận');
  const sent = vi.mocked(memberApi.mutate).mock.calls.at(-1)![2];
  vi.mocked(memberApi.operation).mockRejectedValue(new WorkspaceApiError(404, 'NOT_FOUND'));
  await f.click('Kiểm tra kết quả');
  expect(f.element.textContent).toContain('Yêu cầu cho Người thử chưa được xác nhận');
  vi.mocked(memberApi.mutate).mockRejectedValue(new WorkspaceApiError(404, 'NOT_FOUND'));
  await f.click('Gửi lại đúng yêu cầu');
  expect(vi.mocked(memberApi.mutate).mock.calls.at(-1)![2]).toEqual(sent);
  expect(f.element.textContent).not.toContain('Yêu cầu cho Người thử chưa được xác nhận');
  expect(f.element.textContent).not.toContain('Đã cập nhật thành viên.');
});

it('failed CSRF session refresh stays handled, does not replay a mutation or discard an uncertain session', async () => {
  const f = await mount();
  const before = f.client.getQueryData(sessionKey);
  vi.mocked(memberApi.mutate).mockRejectedValue(new WorkspaceApiError(403, 'CSRF_INVALID'));
  vi.spyOn(authApi, 'me').mockRejectedValue(new Error('Synthetic read-back outage'));
  await f.click('Xóa khỏi Workspace');
  await f.click('Xác nhận');
  expect(memberApi.mutate).toHaveBeenCalledOnce();
  expect(f.client.getQueryData(sessionKey)).toEqual(before);
  expect(f.element.textContent).not.toContain('Yêu cầu cho Người thử chưa được xác nhận');
});

it('an unstructured proxy 404 stays uncertain instead of discarding an ambiguous operation', async () => {
  const f = await mount();
  vi.mocked(memberApi.mutate).mockRejectedValue(new WorkspaceApiError(404, ''));
  await f.click('Xóa khỏi Workspace');
  await f.click('Xác nhận');
  expect(f.element.textContent).toContain('Yêu cầu cho Người thử chưa được xác nhận');
  expect(f.element.textContent).toContain('Chưa xác nhận được kết quả.');
});
it('opens member actions on demand and Escape returns focus to the trigger', async () => {
  const f = await mount();
  const menu = f.element.querySelector('details')!;
  const summary = menu.querySelector('summary')!;
  expect(menu.open).toBe(false);
  await act(async () => summary.click());
  expect(menu.open).toBe(true);
  expect(menu.textContent).toContain('Đặt làm quản trị viên');
  await act(async () =>
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(menu.open).toBe(false);
  expect(document.activeElement).toBe(summary);
  expect(memberApi.mutate).not.toHaveBeenCalled();
});
