import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { capacitySloMs } from './config.js';

export type Outcome = 'ok' | 'error' | 'expected_rejection' | 'generator_drop';
export function percentiles(values: number[]) {
  if (!values.length) return { count: 0, p50: null, p95: null, p99: null, max: null };
  const ordered = [...values].sort((a, b) => a - b);
  const at = (p: number) => ordered[Math.max(0, Math.ceil(ordered.length * p) - 1)]!;
  return { count: values.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: ordered.at(-1)! };
}
export class Measurements {
  private readonly groups = new Map<
    string,
    {
      durations: number[];
      successful: number[];
      eligible: number[];
      rejected: number[];
      outcomes: Record<Outcome, number>;
      codes: Record<string, number>;
      errorHttpStatuses: Record<string, number>;
    }
  >();
  record(operation: string, durationMs: number, outcome: Outcome, code = 'OK', httpStatus = 0) {
    if (
      !/^[a-zA-Z]{1,32}$/.test(operation) ||
      !/^[A-Z0-9_]{1,48}$/.test(code) ||
      !Number.isFinite(durationMs) ||
      durationMs < 0
    )
      throw new Error('Invalid measurement');
    let group = this.groups.get(operation);
    if (!group) {
      if (this.groups.size >= 32) throw new Error('Measurement operation bound exceeded');
      group = {
        durations: [],
        successful: [],
        eligible: [],
        rejected: [],
        outcomes: { ok: 0, error: 0, expected_rejection: 0, generator_drop: 0 },
        codes: {},
        errorHttpStatuses: {},
      };
      this.groups.set(operation, group);
    }
    if (group.durations.length >= 100_000) throw new Error('Measurement sample bound exceeded');
    group.durations.push(durationMs);
    if (outcome === 'ok') group.successful.push(durationMs);
    if (outcome === 'expected_rejection') group.rejected.push(durationMs);
    else group.eligible.push(durationMs);
    group.outcomes[outcome]++;
    group.codes[code] = (group.codes[code] ?? 0) + 1;
    if (Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599)
      group.errorHttpStatuses[String(httpStatus)] =
        (group.errorHttpStatuses[String(httpStatus)] ?? 0) + 1;
  }
  summary(minSamples = 20) {
    return Object.fromEntries(
      [...this.groups].map(([operation, g]) => {
        const all = percentiles(g.durations),
          successful = percentiles(g.successful),
          eligible = percentiles(g.eligible);
        const failures = g.outcomes.error + g.outcomes.generator_drop;
        const normalAttempts = g.durations.length - g.outcomes.expected_rejection;
        const errorRate = normalAttempts ? failures / normalAttempts : null;
        const targetMs = capacitySloMs[operation] ?? null;
        return [
          operation,
          {
            attempts: g.durations.length,
            outcomes: g.outcomes,
            codes: g.codes,
            errorHttpStatuses: g.errorHttpStatuses,
            latencyAllMs: all,
            latencySuccessfulMs: successful,
            latencySloMs: eligible,
            latencyExpectedRejectionMs: percentiles(g.rejected),
            p99InformationalOnly: eligible.count < 1000,
            errorRate,
            targetMs,
            slo:
              targetMs === null
                ? 'NOT_APPLICABLE'
                : eligible.count < minSamples
                  ? 'INSUFFICIENT_SAMPLES'
                  : eligible.p95! <= targetMs && errorRate !== null && errorRate <= 0.01
                    ? 'PASS'
                    : 'FAIL',
          },
        ];
      }),
    );
  }
}
// Open arrival schedule: never slow the requested rate down to hide server delay.
// Missed dispatches/concurrency exhaustion are explicit failed attempts.
export async function runArrivals(options: {
  count: number;
  rate: number;
  concurrency: number;
  signal: AbortSignal;
  work(index: number, scheduledAt: number): Promise<void>;
  drop(index: number, lagMs: number): void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}) {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => delay(ms, undefined, { signal: options.signal }));
  const active = new Set<Promise<void>>();
  const start = now();
  let scheduled = 0,
    dropped = 0,
    maxLagMs = 0;
  const errors: unknown[] = [];
  for (let i = 0; i < options.count; i++) {
    if (options.signal.aborted) break;
    const due = start + (i * 1000) / options.rate;
    if (due > now()) {
      try {
        await sleep(due - now());
      } catch {
        break;
      }
    }
    if (options.signal.aborted) break;
    scheduled++;
    const lag = Math.max(0, now() - due);
    maxLagMs = Math.max(maxLagMs, lag);
    if (active.size >= options.concurrency || lag > Math.max(250, 1000 / options.rate)) {
      dropped++;
      options.drop(i, lag);
      continue;
    }
    const task = Promise.resolve().then(() => options.work(i, due));
    active.add(task);
    void task.catch((error) => errors.push(error)).finally(() => active.delete(task));
  }
  await Promise.allSettled([...active]);
  if (errors.length) throw new Error('A scheduled capacity task failed outside measurement');
  const windowEnd = start + (options.count * 1000) / options.rate;
  if (!options.signal.aborted && now() < windowEnd) {
    try {
      await sleep(windowEnd - now());
    } catch {
      /* Aborted measurement stays marked. */
    }
  }
  return {
    startedAtEpochMs: performance.timeOrigin + start,
    requested: options.count,
    scheduled,
    dropped,
    aborted: options.count - scheduled,
    maxLagMs,
    elapsedMs: now() - start,
  };
}
