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
  // observedAt is the monotonic RECEIPT time, never the request's send time.
  // Compare both estimates at this same instant before re-anchoring. Queue wait
  // before the server stamp is not part of the age of that sample.
  return {
    serverTime: Math.max(Date.parse(serverTime), previous ? boardTime(previous, observedAt) : 0),
    observedAt,
  };
}
