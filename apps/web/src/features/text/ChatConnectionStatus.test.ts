import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ChatConnectionStatus } from './ChatConnectionStatus';
it('uses a loading skeleton for initial sync, stays quiet when ready and preserves recovery for real failures', () => {
  const view = (initial: boolean, offline: boolean, error?: string) =>
    renderToStaticMarkup(
      createElement(ChatConnectionStatus, {
        initial,
        offline,
        ...(error ? { error } : {}),
        onRetry: vi.fn(),
      }),
    );
  expect(view(true, false)).toContain('text-loading-skeleton');
  expect(view(true, false)).not.toContain('Đang kết nối và đồng bộ');
  expect(view(false, false)).toBe('');
  expect(
    renderToStaticMarkup(
      createElement(ChatConnectionStatus, {
        initial: false,
        offline: false,
        needsRetry: true,
        onRetry: vi.fn(),
      }),
    ),
  ).toContain('Vui lòng thử lại');
  expect(view(false, true)).toContain('Kết nối lại');
  expect(view(true, false, 'Không thể kết nối')).toContain('Không thể kết nối');
});
