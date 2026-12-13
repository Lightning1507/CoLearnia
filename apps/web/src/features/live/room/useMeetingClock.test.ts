// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createMeetingClock } from './useMeetingClock';
afterEach(() => vi.useRealTimers());
it('keeps elapsed time through minimized/reconnecting views and resets on a new call', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  const clock = createMeetingClock();
  clock.setContext('A', true);
  vi.advanceTimersByTime(5000);
  expect(clock.getSnapshot()).toBe('00:05');
  clock.setContext('pending:A', false);
  vi.advanceTimersByTime(3000);
  expect(clock.getSnapshot()).toBe('00:08');
  clock.setContext('B', true);
  expect(clock.getSnapshot()).toBe('00:00');
  clock.setContext(undefined, false);
  vi.advanceTimersByTime(1000);
  expect(clock.getSnapshot()).toBe('00:00');
  clock.pause();
});
it('releases its interval when its owner unmounts', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  const clock = createMeetingClock();
  clock.setContext('A', true);
  clock.pause();
  vi.advanceTimersByTime(3000);
  expect(clock.getSnapshot()).toBe('00:00');
  expect(vi.getTimerCount()).toBe(0);
});
