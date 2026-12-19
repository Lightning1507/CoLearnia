// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WorkspaceShell } from './WorkspaceShell';
import { sidebarFixture, workspaceFixture } from './workspace-fixture';
import type { SidebarChannel } from './shell-contract';

it('shows one archive per readable LIVE room, selects it separately, and withdraws it with source access', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const source = sidebarFixture.find(({ channel }) => channel.type === 'LIVE')!.channel;
  const privateRoom: SidebarChannel = {
    channel: {
      ...source,
      id: 'f'.repeat(24),
      name: 'Private recording secret',
      accessMode: 'PRIVATE',
    },
    canReadContent: false,
    canManageChannel: true,
  };
  const archive = vi.fn();
  const select = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = async (readable: boolean) => {
    await act(async () =>
      root.render(
        createElement(WorkspaceShell, {
          workspace: workspaceFixture,
          channels: [
            ...sidebarFixture.map((entry) =>
              entry.channel.id === source.id ? { ...entry, canReadContent: readable } : entry,
            ),
            privateRoom,
          ],
          panel: { kind: 'recordings', channelId: source.id },
          onSelectChannel: select,
          onSelectRecordings: archive,
          onOpenWorkspaceList: () => {},
          chatPanel: null,
          callPanel: null,
          persistentCallControls: null,
        }),
      ),
    );
  };
  try {
    await render(true);
    const buttons = container.querySelectorAll<HTMLButtonElement>(
      'nav button[aria-label*="Kênh bản ghi"]',
    );
    expect(buttons.length).toBe(1);
    expect(buttons[0]!.textContent).toBe('Bản ghi · ' + source.name);
    expect(buttons[0]!.getAttribute('aria-current')).toBe('page');
    expect(
      container.querySelector('nav button[aria-current=page]')?.getAttribute('aria-label'),
    ).toContain('Kênh bản ghi');
    expect(container.textContent).not.toContain(privateRoom.channel.name);
    await act(async () => buttons[0]!.click());
    expect(archive).toHaveBeenCalledWith(source);
    expect(select).not.toHaveBeenCalled();
    await render(false);
    expect(container.querySelector('nav button[aria-label*="Kênh bản ghi"]')).toBeNull();
    expect(container.textContent).toContain('Kênh không còn khả dụng');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
