// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { TextMessageSendBody } from '@colearnia/contracts';
import { TextTimeline } from './TextTimeline';
import type { createTextAttachmentApi } from './text-attachment-api';
import { createTextMemory } from './text-memory';

it('checks the same pending upload and retries an unconfirmed send with the same attachment and message IDs', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fileId = '200000000000000000000001';
  const senderId = '200000000000000000000002';
  const attachment = {
    fileId,
    originalName: 'lesson.txt',
    mimeType: 'text/plain' as const,
    byteSize: 5,
  };
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  const upload = vi
    .fn<ReturnType<typeof createTextAttachmentApi>['upload']>()
    .mockImplementation(async (uploadId, _file, _signal, progress) => {
      progress(50);
      return { state: 'UPLOADING', uploadId, expiresAt };
    });
  const check = vi
    .fn<ReturnType<typeof createTextAttachmentApi>['check']>()
    .mockImplementation(async (uploadId) => ({
      ...attachment,
      uploadId,
      expiresAt,
      state: 'STAGED',
      dimensions: null,
    }));
  const send = vi
    .fn(async (payload: TextMessageSendBody) => ({
      id: '200000000000000000000003',
      channelId: '200000000000000000000004',
      conversationId: '200000000000000000000005',
      rootMessageId: null,
      senderId,
      clientMessageId: payload.clientMessageId,
      text: payload.text,
      attachments: [attachment],
      createdAt: new Date().toISOString(),
      replyCount: 0,
      commitSeq: 1,
    }))
    .mockRejectedValueOnce(new Error('ACK unavailable'));
  const port = { history: async () => [], send };
  const memory = createTextMemory();
  const available = vi.fn(async () => true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const click = async (label: string) => {
    const button = [...container.querySelectorAll('button')].find(
      (node) => node.textContent === label,
    );
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  const render = (scope: string) =>
    act(async () =>
      root.render(
        createElement(TextTimeline, {
          key: scope,
          scope,
          memory,
          senderId,
          displayName: 'Tester',
          port,
          attachmentApi: { available, upload, check, download: vi.fn() },
        }),
      ),
    );
  try {
    await render('workspace:original');
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['hello'], attachment.originalName, { type: attachment.mimeType });
    Object.defineProperty(input, 'files', { value: [file] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    expect(container.textContent).toContain('Máy chủ đang xử lý tệp');
    expect(send).not.toHaveBeenCalled();
    await click('Kiểm tra lại');
    expect(check.mock.calls[0]?.[0]).toBe(upload.mock.calls[0]?.[0]);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Sẵn sàng gửi');

    const textarea = container.querySelector('textarea')!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(textarea, 'Bài học');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await render('workspace:other');
    expect(container.textContent).not.toContain('lesson.txt');
    await render('workspace:original');
    expect(container.querySelector('textarea')?.value).toBe('Bài học');
    expect(container.textContent).toContain('Sẵn sàng gửi');
    await click('Gửi tin');
    expect(send.mock.calls[0]?.[0]).toMatchObject({ text: 'Bài học', attachmentIds: [fileId] });
    expect(container.textContent).toContain('Chưa nhận được xác nhận gửi.');
    await click('Thử gửi lại');
    expect(send.mock.calls[1]?.[0]).toEqual(send.mock.calls[0]?.[0]);
    expect(container.querySelector('[aria-label="Tệp đính kèm"]')?.textContent).toContain(
      'lesson.txt',
    );
    expect(container.textContent).not.toContain('Chưa nhận được xác nhận gửi.');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('keeps text sending available while uploads are unavailable', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const memory = createTextMemory();
  memory.update('workspace:channel', (current) => ({ ...current, draft: 'Tin văn bản' }));
  const upload = vi.fn<ReturnType<typeof createTextAttachmentApi>['upload']>();
  const check = vi.fn<ReturnType<typeof createTextAttachmentApi>['check']>();
  const available = vi.fn(async () => false);
  const send = vi.fn(async () => {
    throw new Error('ACK not needed for this test');
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(TextTimeline, {
          senderId: '200000000000000000000002',
          displayName: 'Tester',
          scope: 'workspace:channel',
          memory,
          port: { history: async () => [], send },
          attachmentApi: { available, upload, check, download: vi.fn() },
        }),
      ),
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.disabled).toBe(true);
    expect(container.textContent).toContain('Tải tệp hiện chưa khả dụng');
    Object.defineProperty(input, 'files', { value: [new File(['hello'], 'lesson.txt')] });
    await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
    expect(upload).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Kiểm tra lại');
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
    );
    expect(send).toHaveBeenCalledWith(
      { clientMessageId: expect.any(String), text: 'Tin văn bản' },
      expect.any(AbortSignal),
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
