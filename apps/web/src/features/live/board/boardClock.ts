export type BoardClock = { serverTime: number; observedAt: number };

export function boardTime(clock: BoardClock, now = performance.now()): number {
  return clock.serverTime + Math.max(0, now - clock.observedAt);
}

export function observeBoardTime(
  previous: BoardClock | undefined,
  serverTime: string | undefined,
  observedAt: number,
): BoardClock | undefined {
  if (!serverTime) return previous;
  // A delayed packet cannot move an established server clock backwards.
  return {
    serverTime: Math.max(Date.parse(serverTime), previous ? boardTime(previous, observedAt) : 0),
    observedAt,
  };
}
