import { afterEach, expect, it, vi } from 'vitest';
import { audioPreferences, boundLevels } from './audioPreferences';
afterEach(() => vi.unstubAllGlobals());
it('isolates local choices by user/workspace and validates persisted data without grants', () => {
  const data = new Map<string, string>();
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    },
  });
  const a = audioPreferences({ userId: 'a', workspaceId: 'one' });
  a.write({ 'speaker:person': { volume: 0.4, muted: true } });
  expect(a.read()).toEqual({ 'speaker:person': { volume: 0.4, muted: true } });
  expect(audioPreferences({ userId: 'b', workspaceId: 'one' }).read()).toEqual({});
  expect(audioPreferences({ userId: 'a', workspaceId: 'two' }).read()).toEqual({});
  const key = [...data.keys()][0]!;
  data.set(
    key,
    JSON.stringify({
      master: { volume: 4, muted: false },
      announcement: { volume: 1, muted: false },
      priority: { volume: 0.6, muted: false, token: 'not-persisted' },
    }),
  );
  expect(a.read()).toEqual({ priority: { volume: 0.6, muted: false } });
  data.set(key, '{bad');
  expect(a.read()).toEqual({});
});
it('keeps master mute and bus choices when bounding speaker preferences', () => {
  const levels = boundLevels({
    master: { volume: 0.3, muted: true },
    priority: { volume: 0.4, muted: false },
    ...Object.fromEntries(
      Array.from({ length: 150 }, (_, i) => [`speaker:${i}`, { volume: 0.5, muted: true }]),
    ),
  });
  expect(Object.keys(levels)).toHaveLength(130);
  expect(levels.master?.muted).toBe(true);
  expect(levels.priority?.volume).toBe(0.4);
});
it('keeps playback available when storage is blocked', () => {
  vi.stubGlobal('window', {
    get localStorage() {
      throw new DOMException('blocked', 'SecurityError');
    },
  });
  const preferences = audioPreferences({ userId: 'a', workspaceId: 'one' });
  expect(preferences.read()).toEqual({});
  expect(() => preferences.write({ master: { volume: 0, muted: true } })).not.toThrow();
});
