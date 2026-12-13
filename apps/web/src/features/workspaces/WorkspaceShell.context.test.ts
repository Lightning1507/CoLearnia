// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceShell } from './WorkspaceShell';
import { sidebarFixture, workspaceFixture } from './workspace-fixture';
let dispose: (() => Promise<void>) | undefined;
afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});
async function mount(selected: boolean) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  const channel = sidebarFixture.find(({ channel }) => channel.type === 'TEXT')!.channel;
  await act(async () =>
    root.render(
      createElement(WorkspaceShell, {
        workspace: workspaceFixture,
        channels: sidebarFixture,
        panel: selected ? { kind: 'text', channelId: channel.id } : { kind: 'empty' },
        onSelectChannel: vi.fn(),
        onOpenWorkspaceList: vi.fn(),
        chatPanel: null,
        callPanel: null,
        persistentCallControls: null,
        membersPanel: createElement('section', null, 'Member list from API'),
        workspaceInvitationsPanel: createElement('section', null, 'Workspace invitation actions'),
      }),
    ),
  );
  dispose = async () => {
    await act(async () => root.unmount());
    element.remove();
  };
  async function click(label: string) {
    const button = [...element.querySelectorAll('button')].find(
      (button) => (button.getAttribute('aria-label') ?? button.textContent) === label,
    );
    if (!button) throw Error('Missing button: ' + label);
    await act(async () => button.click());
  }
  return { element, click };
}
it('keeps invitation controls out of the members view and inside channel information', async () => {
  const { element, click } = await mount(true);
  await click('Thành viên Workspace');
  expect(element.textContent).toContain('Member list from API');
  expect(element.textContent).not.toContain('Workspace invitation actions');
  expect(element.querySelector('.ws-admin-tabs')).toBeNull();
  await click('Thông tin kênh');
  expect(element.textContent).toContain('Workspace invitation actions');
  expect(element.textContent).not.toContain('Member list from API');
});
it('keeps workspace information reachable when no channel is selected', async () => {
  const { element, click } = await mount(false);
  await click('Thành viên Workspace');
  await click('Thông tin Workspace');
  expect(element.textContent).toContain('Workspace invitation actions');
});
