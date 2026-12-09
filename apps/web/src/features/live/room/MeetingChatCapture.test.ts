// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { roomProjection } from '../../../../test/browser/room-management/fixtures';
import type { MainCall } from '../runtime/mainCall';
import { BoardCaptureContext, createBoardCaptureBridge } from '../board/boardCaptureContext';
import type { BoardCapture } from '../board/boardCaptureContext';
import { MeetingChatPanel } from './MeetingChatPanel';

it.each([false, true])(
  'uses the chosen destination and rejects stale upload completion: %s',
  async (stale) => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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
      current = !stale;
      await act(async () => finish());
      if (stale) {
        expect(sends).toHaveLength(0);
        expect(rootElement.textContent).toContain('Bảng hoặc đích gửi đã đổi');
      } else {
        expect(rootElement.textContent).toContain('Chưa xác định kết quả gửi');
        await act(async () =>
          rootElement
            .querySelector('form')!
            .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
        );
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
