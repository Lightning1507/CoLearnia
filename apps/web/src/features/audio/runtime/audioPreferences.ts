export type AudioBus = 'discussion' | 'priority' | 'screen';
export type AudioLevel = Readonly<{ volume: number; muted: boolean }>;
export type AudioLevels = Readonly<Record<string, AudioLevel>>;
export type AudioPreferenceScope = { userId: string; workspaceId: string };
export const defaultLevel: AudioLevel = Object.freeze({ volume: 1, muted: false });
export const validLevelKey = (key: string) =>
  /^(master|discussion|priority|screen|speaker:[\w-]{1,80})$/.test(key);
export function boundLevels(levels: AudioLevels): AudioLevels {
  const entries = Object.entries(levels);
  return Object.fromEntries([
    ...entries.filter(([key]) => !key.startsWith('speaker:')),
    ...entries.filter(([key]) => key.startsWith('speaker:')).slice(-128),
  ]);
}

// Only local playback choices. Never persist tracks, grants or announcement factors.
export function audioPreferences(scope?: AudioPreferenceScope) {
  const key = scope
    ? `colearnia.audio.v1:${encodeURIComponent(scope.userId)}:${encodeURIComponent(scope.workspaceId)}`
    : undefined;
  return {
    read(): AudioLevels {
      try {
        const raw = key && typeof window !== 'undefined' ? window.localStorage.getItem(key) : null;
        if (!raw || raw.length > 32_768) return {};
        const data: unknown = JSON.parse(raw);
        if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
        return boundLevels(
          Object.fromEntries(
            Object.entries(data)
              .filter(
                ([name, level]) =>
                  validLevelKey(name) &&
                  level &&
                  typeof level === 'object' &&
                  typeof level.volume === 'number' &&
                  Number.isFinite(level.volume) &&
                  level.volume >= 0 &&
                  level.volume <= 1 &&
                  typeof level.muted === 'boolean',
              )
              .map(([name, level]) => [
                name,
                { volume: level.volume as number, muted: level.muted as boolean },
              ]),
          ),
        );
      } catch {
        return {};
      }
    },
    write(levels: AudioLevels) {
      try {
        if (key && typeof window !== 'undefined')
          window.localStorage.setItem(key, JSON.stringify(levels));
      } catch {
        /* Playback works without storage. */
      }
    },
  };
}
