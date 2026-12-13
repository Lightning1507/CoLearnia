// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspacePicker } from './WorkspacePages';
import { WorkspaceApiError, workspaceApi } from './workspace-api';
import { sessionKey } from '../auth/session';

vi.mock('../channels/ChannelWorkspace', () => ({ ChannelWorkspace: () => null }));
const uid = 'a'.repeat(24),
  wid = 'b'.repeat(24);
const session = {
  user: { id: uid, displayName: 'Người thử', email: 'test@example.test', avatarUrl: null },
  csrfToken: 'test-csrf',
  expiresAt: '2099-01-01T00:00:00.000Z',
};
const items = [
  { id: wid, name: 'Mạng máy tính', role: 'OWNER' as const, ownerId: uid, revision: 0 },
  {
    id: 'c'.repeat(24),
    name: 'Lập trình mạng',
    role: 'MEMBER' as const,
    ownerId: uid,
    revision: 0,
  },
];
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
async function mount(nextCursor: string | null = null) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom has no native modal methods; browser review verifies focus and Escape.
  Object.defineProperties(HTMLDialogElement.prototype, {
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
  const list = vi.spyOn(workspaceApi, 'list').mockResolvedValue({ items, nextCursor });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey, session);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  function Screen() {
    const location = useLocation();
    return h(
      'div',
      null,
      h('output', { 'data-location': true }, location.pathname + location.hash),
      location.pathname === '/workspaces' ? h(WorkspacePicker, { session, account: null }) : null,
    );
  }
  await act(async () => {
    root.render(
      h(
        QueryClientProvider,
        { client },
        h(MemoryRouter, { initialEntries: ['/workspaces'] }, h(Screen)),
      ),
    );
  });
  await act(flush);
  dispose = async () => {
    await act(async () => root.unmount());
    client.clear();
    element.remove();
  };
  async function click(text: string) {
    const button = [...element.querySelectorAll('button')].find(
      (node) => node.textContent?.trim() === text,
    );
    if (!button) throw new Error('Missing button: ' + text);
    await act(async () => {
      button.click();
      await flush();
    });
  }
  async function input(selector: string, value: string) {
    const field = element.querySelector<HTMLInputElement>(selector)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
      await flush();
    });
  }
  async function submit() {
    await act(async () => {
      element
        .querySelector('dialog[open] form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flush();
    });
  }
  return { element, client, list, click, input, submit };
}

it('filters and searches loaded entries without hiding pagination for a no-match result', async () => {
  const f = await mount('cursor');
  await f.click('Quản lý1');
  expect(f.element.querySelectorAll('.workspace-card')).toHaveLength(1);
  await f.input('input[type=search]', 'mang');
  expect(f.element.querySelector('.workspace-card')?.textContent).toContain('Mạng máy tính');
  await f.input('input[type=search]', 'không có kết quả');
  expect(f.element.querySelectorAll('.workspace-card')).toHaveLength(0);
  expect(f.element.textContent).toContain('hiện chỉ áp dụng cho các workspace đã tải');
  f.list.mockResolvedValueOnce({
    items: [{ ...items[1]!, id: 'd'.repeat(24), name: 'Nhóm mới' }],
    nextCursor: null,
  });
  await f.click('Xem thêm Workspace');
  expect(f.list).toHaveBeenLastCalledWith('cursor', expect.any(AbortSignal));
  await f.click('Xóa tìm kiếm và bộ lọc');
  expect(f.element.querySelectorAll('.workspace-card')).toHaveLength(3);
});

it('keeps the original creation request identity and requires list review before replay', async () => {
  const f = await mount();
  const create = vi
    .spyOn(workspaceApi, 'create')
    .mockRejectedValueOnce(new TypeError('Lost response'))
    .mockResolvedValueOnce(items[0]!);
  await f.click('Tạo Workspace');
  await f.input('#workspace-name', 'Nhóm thử');
  await f.submit();
  const original = create.mock.calls[0]![0];
  expect(f.element.querySelector<HTMLInputElement>('#workspace-name')?.readOnly).toBe(true);
  expect(f.element.textContent).not.toContain('Gửi lại yêu cầu cũ');
  await f.click('Tải lại danh sách');
  expect(f.element.querySelector('dialog[open] .picker-review a')?.textContent).toContain(
    'Mạng máy tính',
  );
  await f.click('Gửi lại yêu cầu cũ');
  expect(create.mock.calls[1]![0]).toMatchObject({
    name: 'Nhóm thử',
    requestId: original.requestId,
    replayOnly: true,
  });
  expect(f.element.querySelector('[data-location]')?.textContent).toBe('/workspaces/' + wid);
});

it('blocks invalid/external invite links and only navigates a valid local link to confirmation', async () => {
  const f = await mount();
  const token = 'A'.repeat(43);
  await f.click('Tham gia bằng link');
  await f.input('#picker-invite-link', 'https://external.example/invite#token=' + token);
  await f.submit();
  expect(f.element.querySelector('[role=alert]')?.textContent).toContain('cùng trang này');
  expect(f.element.querySelector('[data-location]')?.textContent).toBe('/workspaces');
  await f.input('#picker-invite-link', location.origin + '/invite#token=invalid');
  await f.submit();
  expect(f.element.querySelector('[data-location]')?.textContent).toBe('/workspaces');
  await f.input('#picker-invite-link', location.origin + '/invite#token=' + token);
  await f.submit();
  expect(f.element.querySelector('[data-location]')?.textContent).toBe('/invite#token=' + token);
});

it('removes cached cards on confirmed access denial', async () => {
  const f = await mount();
  f.list.mockRejectedValue(new WorkspaceApiError(403, 'FORBIDDEN'));
  await act(async () => {
    await f.client.refetchQueries({ queryKey: ['workspaces', uid, 'list'] });
    await flush();
  });
  expect(f.element.querySelectorAll('.workspace-card')).toHaveLength(0);
  expect(f.element.textContent).toContain('Chưa tải được danh sách Workspace');
});
