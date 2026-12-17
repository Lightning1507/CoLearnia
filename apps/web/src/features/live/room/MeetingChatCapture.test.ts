// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { roomProjection } from '../../../../test/browser/room-management/fixtures';
import type { MainCall } from '../runtime/mainCall';
import { attachmentBytes } from '@colearnia/contracts';
import { BoardCaptureContext, createBoardCaptureBridge } from '../board/boardCaptureContext';
import type { BoardCapture } from '../board/boardCaptureContext';
import { MeetingChatPanel } from './MeetingChatPanel';

it.each([
  [false, undefined],
  [true, undefined],
  [false, 'mime'],
  [true, 'mime'],
  [false, 'empty'],
  [true, 'empty'],
  [false, 'oversize'],
  [true, 'oversize'],
] as const)(
  'retains capture identity across upload/retry: stale=%s invalidFile=%s',
  async (stale, invalidFile) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() }),
    );
    const rootElement = document.createElement('div');
    const root = createRoot(rootElement);
    const bridge = createBoardCaptureBridge();
    let current = true;
    const capture = {
      file: new File(['composite'], 'board.png', { type: 'image/png' }),
      board: { boardId: crypto.randomUUID() },
      frameId: null,
      isCurrent: () => current,
    } as BoardCapture;
    bridge.register(async () => capture);
    const sends: {
      clientMessageId: string;
      imageId: string;
      destination: object;
      boardCapture: object;
    }[] = [];
    let finish!: () => void;
    const uploaded = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const upload = vi.fn(async () => {
      await uploaded;
      return { state: 'STAGED', fileId: 'a'.repeat(24) };
    });
    let unknown = true;
    const call = {
      subscribeMeetingChat: () => () => {},
      meetingImageApi: vi.fn(async () => ({ upload })),
      async meetingChatCommand(_context: unknown, event: string, payload: (typeof sends)[number]) {
        if (event !== 'meeting.chat.send')
          return { requestId: crypto.randomUUID(), data: { messages: [], nextBefore: null } };
        sends.push(payload);
        if (unknown) {
          unknown = false;
          throw new Error('lost ACK');
        }
        return {
          requestId: crypto.randomUUID(),
          data: {
            message: {
              id: 'b'.repeat(24),
              senderId: 'c'.repeat(24),
              text: '',
              createdAt: new Date().toISOString(),
              image: { fileId: payload.imageId, byteSize: 9, mimeType: 'image/png' },
            },
          },
        };
      },
    } as unknown as MainCall;
    try {
      await act(async () =>
        root.render(
          createElement(
            BoardCaptureContext,
            { value: bridge },
            createElement(MeetingChatPanel, { call, projection: roomProjection }),
          ),
        ),
      );
      const captureButton = [...rootElement.querySelectorAll('button')].find((b) =>
        b.textContent?.startsWith('Chụp bảng'),
      )!;
      await act(async () => captureButton.click());
      expect(upload).toHaveBeenCalledOnce();
      current = invalidFile ? true : !stale;
      await act(async () => finish());
      if (stale && !invalidFile) {
        expect(sends).toHaveLength(0);
        expect(rootElement.textContent).toContain('Bảng hoặc đích gửi đã đổi');
      } else {
        expect(rootElement.textContent).toContain('Chưa xác định kết quả gửi');
        if (invalidFile) {
          current = !stale;
          const file = new File(
            invalidFile === 'empty' ? [] : ['invalid selection'],
            'wrong-file',
            {
              type: invalidFile === 'mime' ? 'application/pdf' : 'image/png',
            },
          );
          if (invalidFile === 'oversize')
            Object.defineProperty(file, 'size', { value: attachmentBytes + 1 });
          const picker = rootElement.querySelector<HTMLInputElement>('input[type=file]')!;
          await act(async () => {
            Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
            picker.dispatchEvent(new Event('change', { bubbles: true }));
          });
          expect(rootElement.textContent).toContain('Chọn ảnh JPEG, PNG hoặc WebP');
          expect(rootElement.querySelector('img[alt="Ảnh đã chọn board.png"]')).not.toBeNull();
        }
        await act(async () =>
          [...rootElement.querySelectorAll('button')]
            .find((button) => button.textContent === 'Thử gửi lại tin chờ')!
            .click(),
        );
        if (invalidFile && stale) {
          expect(sends).toHaveLength(1);
          expect(rootElement.textContent).toContain('Bảng hoặc đích gửi đã đổi');
          expect(upload).toHaveBeenCalledOnce();
          return;
        }
        expect(sends).toHaveLength(2);
        expect(sends[0]).toEqual(sends[1]);
        expect(sends[0]).toMatchObject({
          destination: { type: 'EVERYONE' },
          imageId: 'a'.repeat(24),
          boardCapture: { board: capture.board, frameId: null },
        });
        expect(upload).toHaveBeenCalledOnce();
      }
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);
