// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { RecordingPlayback } from './RecordingPlayback';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function fixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          recordings: [
            {
              recordingId: 'a'.repeat(24),
              sessionId: '1'.repeat(24),
              readyAt: '2026-12-11T02:00:00.000Z',
            },
          ],
          cursor: null,
        }),
        { status: 200 },
      ),
  );
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const render = async (channelId = '2'.repeat(24)) => {
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(RecordingPlayback, {
            workspaceId: '3'.repeat(24),
            channelId,
            sessionId: '1'.repeat(24),
            initiallyExpanded: true,
          }),
        ),
      ),
    );
  };
  await render();
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  const select = async () => {
    const row = Array.from(container.querySelectorAll<HTMLButtonElement>('li button'))[0]!;
    await act(async () => row.click());
  };
  return {
    container,
    fetch,
    load,
    pause,
    render,
    select,
    async close() {
      await act(async () => root.unmount());
      client.clear();
      container.remove();
    },
  };
}
it('uses READY list and authorized content/Range URL, and stops media on channel change', async () => {
  const f = await fixture();
  try {
    expect(f.fetch.mock.calls.length).toBe(1);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toContain('sessionId=' + '1'.repeat(24));
    await f.select();
    const old = f.container.querySelector('video')!;
    expect(old.getAttribute('src')).toContain('/recordings/' + 'a'.repeat(24) + '/content');
    expect(old.crossOrigin).toBe('use-credentials');
    expect(old.autoplay).toBe(false);
    await f.render('4'.repeat(24));
    expect(old.getAttribute('src')).toBeNull();
    expect(f.pause).toHaveBeenCalled();
    expect(f.load).toHaveBeenCalled();
    expect(f.container.querySelector('video')).toBeNull();
  } finally {
    await f.close();
  }
});
it('closes a failed/revoked stream and does not leave stale video mounted when list access fails', async () => {
  const f = await fixture();
  try {
    await f.select();
    const video = f.container.querySelector('video')!;
    f.fetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    await act(async () => {
      video.dispatchEvent(new Event('error'));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(video.getAttribute('src')).toBeNull();
    expect(f.container.querySelector('video')).toBeNull();
    expect(f.container.textContent).toContain('Không thể tải bản ghi');
    expect(f.pause).toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
it('stops buffering when the recordings panel is collapsed', async () => {
  const f = await fixture();
  try {
    await f.select();
    const video = f.container.querySelector('video')!;
    await act(async () => {
      const details = f.container.querySelector('details')!;
      details.open = false;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(video.getAttribute('src')).toBeNull();
    expect(f.load).toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
