import { createContext } from 'react';

export type BoardPanelState = {
  hasSource: boolean;
  connected: boolean;
  frozen: boolean;
  loadingFrame: boolean;
  frameError: string | undefined;
  pending: boolean;
  busy: boolean;
  status: string | undefined;
  begin?: () => void;
  cancel?: () => void;
  resume?: () => void;
  reloadFrame?: () => void;
};

export function createBoardPanelBridge() {
  let value: BoardPanelState | undefined;
  const listeners = new Set<() => void>();
  function notify() {
    for (const listener of listeners) listener();
  }
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    expose(next: BoardPanelState) {
      value = next;
      notify();
      return () => {
        if (value !== next) return;
        value = undefined;
        notify();
      };
    },
  };
}

export const BoardPanelContext = createContext<ReturnType<typeof createBoardPanelBridge> | null>(
  null,
);
