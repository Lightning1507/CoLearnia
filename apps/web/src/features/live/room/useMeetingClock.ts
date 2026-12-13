import { useEffect, useState, useSyncExternalStore } from 'react';

// Monotonic local time since this tab entered the call; it is not the server session age.
export function createMeetingClock() {
  let entry: { sessionId: string; startedAt: number } | undefined;
  let value = '00:00';
  let timer: number | undefined;
  const listeners = new Set<() => void>();
  const tick = () => {
    const seconds = entry
      ? Math.max(0, Math.floor((performance.now() - entry.startedAt) / 1000))
      : 0;
    const next = `${Math.floor(seconds / 60)
      .toString()
      .padStart(2, '0')}:${(seconds % 60).toString().padStart(2, '0')}`;
    if (next !== value) {
      value = next;
      listeners.forEach((listener) => listener());
    }
  };
  const pause = () => {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
  };
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setContext: (sessionId: string | undefined, active: boolean) => {
      pause();
      if (!sessionId) entry = undefined;
      else if (active && entry?.sessionId !== sessionId)
        entry = { sessionId, startedAt: performance.now() };
      tick();
      if (entry) timer = window.setInterval(tick, 1000);
    },
    tick,
    pause,
  };
}
export function useMeetingClock(sessionId: string | undefined, active: boolean) {
  const [clock] = useState(createMeetingClock);
  const value = useSyncExternalStore(clock.subscribe, clock.getSnapshot, clock.getSnapshot);
  useEffect(() => {
    clock.setContext(sessionId, active);
    document.addEventListener('visibilitychange', clock.tick);
    return () => {
      clock.pause();
      document.removeEventListener('visibilitychange', clock.tick);
    };
  }, [clock, sessionId, active]);
  return value;
}
