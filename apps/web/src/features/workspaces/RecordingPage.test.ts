// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { RecordingPage } from './RecordingPage';

it('does not request a malformed recording path', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient();
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    const route = createElement(Route, {
      path: '/workspaces/:workspaceId/channels/:channelId/recordings/:recordingId',
      element: createElement(RecordingPage),
    });
    const router = createElement(
      MemoryRouter,
      { initialEntries: ['/workspaces/no/channels/invalid/recordings/bad'] },
      createElement(Routes, null, route),
    );
    await act(async () => root.render(createElement(QueryClientProvider, { client }, router)));
    expect(container.textContent).toContain('Đường dẫn bản ghi không hợp lệ');
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    client.clear();
    vi.unstubAllGlobals();
  }
});
