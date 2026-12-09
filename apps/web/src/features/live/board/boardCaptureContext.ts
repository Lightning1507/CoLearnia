import { createContext } from 'react';
import type { MainBoardContext } from '@colearnia/contracts';

export type BoardCapture = {
  file: File;
  board: MainBoardContext;
  frameId: string | null;
  isCurrent(): boolean;
};
export type BoardCaptureAdapter = (signal: AbortSignal) => Promise<BoardCapture>;
export type BoardCaptureBridge = {
  register(adapter: BoardCaptureAdapter): () => void;
  capture(signal: AbortSignal): Promise<BoardCapture>;
};
export const BoardCaptureContext = createContext<BoardCaptureBridge | undefined>(undefined);

// One borrowed stage adapter per room. Cleanup compares identity so an old
// renderer cannot unregister a replacement. No media or Blob is retained here.
export function createBoardCaptureBridge(): BoardCaptureBridge {
  let current: BoardCaptureAdapter | undefined;
  return {
    register(adapter) {
      current = adapter;
      return () => {
        if (current === adapter) current = undefined;
      };
    },
    async capture(signal) {
      const adapter = current;
      if (!adapter) throw new Error('VIDEO_NOT_READY');
      const result = await adapter(signal);
      signal.throwIfAborted();
      if (current !== adapter || !result.isCurrent()) throw new Error('SOURCE_CHANGED');
      return { ...result, isCurrent: () => current === adapter && result.isCurrent() };
    },
  };
}
