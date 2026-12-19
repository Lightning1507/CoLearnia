// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { RecordingPlayback } from './RecordingPlayback';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const row = {
  recordingId: 'a'.repeat(24),
  sessionId: '1'.repeat(24),
  readyAt: '2026-12-11T02:00:00.000Z',
};
async function fixture(watch = false, strict = false) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  const load = vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const fetch = vi.fn(
    async () => new Response(JSON.stringify({ recordings: [row], cursor: null }), { status: 200 }),
  );
  vi.stubGlobal('fetch', fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const settle = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 35));
    });
  };
  const render = async (channelId = '2'.repeat(24)) => {
    const playback = createElement(RecordingPlayback, {
      workspaceId: '3'.repeat(24),
      channelId,
      sessionId: '1'.repeat(24),
      initiallyExpanded: true,
      ...(watch ? { recordingId: row.recordingId, standalone: true } : {}),
    });
    await act(async () =>
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          strict ? createElement(StrictMode, null, playback) : playback,
        ),
      ),
    );
    await settle();
  };
  await render();
  return {
    container,
    fetch,
    load,
    pause,
    render,
    settle,
    client,
    async close() {
      await act(async () => root.unmount());
      client.clear();
      container.remove();
    },
  };
}
it('opens READY recordings in the current app tab without mounting a small panel player', async () => {
  const f = await fixture();
  try {
    expect(f.fetch.mock.calls.length).toBe(1);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toContain('sessionId=' + '1'.repeat(24));
    const link = f.container.querySelector<HTMLAnchorElement>('li a')!;
    expect(link.textContent).toContain('Mở xem');
    expect(link.getAttribute('href')).toBe(
      '/workspaces/' +
        '3'.repeat(24) +
        '/channels/' +
        '2'.repeat(24) +
        '/recordings/' +
        row.recordingId,
    );
    expect(link.target).toBe('');
    expect(f.container.querySelector('video')).toBeNull();
  } finally {
    await f.close();
  }
});
it('uses authorized content/Range with credentials and clears playback on context change', async () => {
  const f = await fixture(true);
  try {
    const video = f.container.querySelector('video')!;
    expect(video.getAttribute('src')).toContain('/recordings/' + row.recordingId + '/content');
    expect(video.crossOrigin).toBe('use-credentials');
    expect(video.autoplay).toBe(false);
    await f.render('4'.repeat(24));
    expect(video.getAttribute('src')).toBeNull();
    expect(f.pause).toHaveBeenCalled();
    expect(f.load).toHaveBeenCalled();
  } finally {
    await f.close();
  }
});
it('restores the authorized video source after StrictMode cleanup and still clears it on unmount', async () => {
  const f = await fixture(true, true);
  const video = f.container.querySelector('video')!;
  try {
    expect(video.getAttribute('src')).toContain('/recordings/' + row.recordingId + '/content');
    expect(f.load).toHaveBeenCalled();
  } finally {
    await f.close();
  }
  expect(video.getAttribute('src')).toBeNull();
});
it('closes a failed/revoked stream when list access fails and supports a fresh retry', async () => {
  const f = await fixture(true);
  try {
    const video = f.container.querySelector('video')!;
    f.fetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    await act(async () => {
      video.dispatchEvent(new Event('error'));
    });
    await f.settle();
    expect(video.getAttribute('src')).toBeNull();
    expect(f.container.querySelector('video')).toBeNull();
    expect(f.container.textContent).toContain('Không thể tải bản ghi');
    expect(f.pause).toHaveBeenCalled();
    const retry = [...f.container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Thử lại',
    )!;
    await act(async () => retry.click());
    await f.settle();
    expect(f.container.querySelector('video')).not.toBeNull();
  } finally {
    await f.close();
  }
});
it('stops buffering when the watch view unmounts', async () => {
  const f = await fixture(true);
  const video = f.container.querySelector('video')!;
  await f.close();
  expect(video.getAttribute('src')).toBeNull();
  expect(f.load).toHaveBeenCalled();
});
it('automatically discovers a READY video after processing without a user refresh', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await fixture();
  try {
    f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ recordings: [], cursor: null })));
    await act(async () => {
      await f.client.invalidateQueries({ queryKey: ['recording-playback'] });
    });
    await f.settle();
    expect(f.container.textContent).toContain('Chưa có bản ghi sẵn sàng');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_050);
    });
    await f.settle();
    expect(f.container.querySelector('li a')).not.toBeNull();
  } finally {
    vi.useRealTimers();
    await f.close();
  }
});
it('does not poll a collapsed list', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const f = await fixture();
  try {
    await act(async () => {
      const details = f.container.querySelector('details')!;
      details.open = false;
      details.dispatchEvent(new Event('toggle'));
    });
    const calls = f.fetch.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(f.fetch.mock.calls.length).toBe(calls);
  } finally {
    vi.useRealTimers();
    await f.close();
  }
});
it('does not reuse the previous account cache or player after an identity change', async () => {
  const f = await fixture(true);
  try {
    const video = f.container.querySelector('video')!;
    f.fetch.mockImplementationOnce(() => new Promise<Response>(() => {}));
    f.client.setQueryData(['auth', 'session'], {
      user: { id: '9'.repeat(24) },
      expiresAt: '2027-01-01T00:00:00.000Z',
    });
    await f.render();
    expect(f.container.querySelector('video')).toBeNull();
    expect(video.getAttribute('src')).toBeNull();
    expect(f.container.textContent).toContain('Đang tải bản ghi');
  } finally {
    await f.close();
  }
});
it('keeps an open player through a transient list failure and closes it only on confirmed access denial', async () => {
  const f = await fixture(true);
  try {
    const video = f.container.querySelector('video')!;
    const pauses = f.pause.mock.calls.length;
    f.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'SERVER_BUSY' } }), { status: 503 }),
    );
    await act(async () => {
      await f.client.refetchQueries({ queryKey: ['recording-playback'] });
    });
    await f.settle();
    expect(f.container.querySelector('video')).toBe(video);
    expect(video.getAttribute('src')).toContain('/content');
    expect(f.pause.mock.calls.length).toBe(pauses);
    expect(f.container.textContent).toContain('Máy chủ đang bận');
    f.fetch.mockResolvedValueOnce(new Response('{}', { status: 403 }));
    await act(async () => {
      await f.client.refetchQueries({ queryKey: ['recording-playback'] });
    });
    await f.settle();
    expect(f.container.querySelector('video')).toBeNull();
    expect(video.getAttribute('src')).toBeNull();
    expect(f.container.textContent).toContain('quyền xem');
  } finally {
    await f.close();
  }
});
it('describes a media network failure without claiming the recording or its permissions are invalid', async () => {
  const f = await fixture(true);
  try {
    const video = f.container.querySelector('video')!;
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 2 } });
    await act(async () => video.dispatchEvent(new Event('error')));
    await f.settle();
    expect(f.container.textContent).toContain('Kết nối tải video bị gián đoạn');
    expect(f.container.textContent).not.toContain('quyền xem đã thay đổi');
    expect(f.container.querySelector('video')).toBeNull();
    await act(async () =>
      [...f.container.querySelectorAll('button')]
        .find((button) => button.textContent === 'Thử phát lại')!
        .click(),
    );
    await f.settle();
    expect(f.container.querySelector('video')?.getAttribute('src')).toContain('/content');
  } finally {
    await f.close();
  }
});
