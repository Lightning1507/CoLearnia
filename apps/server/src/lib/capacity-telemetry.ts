import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import type { mongo } from 'mongoose';
type MongoClient = mongo.MongoClient;
import { z } from 'zod';

export const capacityMetricKind = 'colearnia.capacity.metrics.v1';
const edges = [1, 5, 10, 25, 50, 100, 250, 500, 1000, 2000, 5000, 15000];
function histogram() {
  let count = 0,
    sumMs = 0,
    maxMs = 0;
  const buckets = Array<number>(edges.length + 1).fill(0);
  return {
    add(value: number) {
      if (!Number.isFinite(value) || value < 0) return;
      count++;
      sumMs += value;
      maxMs = Math.max(maxMs, value);
      const index = edges.findIndex((edge) => value <= edge);
      buckets[index < 0 ? edges.length : index]!++;
    },
    snapshot: () => ({ count, sumMs, maxMs, upperBoundsMs: edges, buckets: [...buckets] }),
  };
}
export function capacityTelemetryEnabled(env: NodeJS.ProcessEnv, hasIpc: boolean) {
  return (
    env.NODE_ENV === 'test' &&
    env.HOST === '127.0.0.1' &&
    hasIpc &&
    z.uuid().safeParse(env.COLEARNIA_CAPACITY_RUN_ID).success
  );
}
export function capacityDatabaseMetrics(client: MongoClient) {
  let checkedOut = 0,
    pending = 0,
    checkoutFailures = 0,
    commandFailures = 0;
  const checkout = histogram(),
    commands = histogram();
  const started = () => {
    pending++;
  };
  const checked = (event: { durationMS?: number }) => {
    pending = Math.max(0, pending - 1);
    checkedOut++;
    checkout.add(event.durationMS ?? 0);
  };
  const failed = (event: { durationMS?: number }) => {
    pending = Math.max(0, pending - 1);
    checkoutFailures++;
    checkout.add(event.durationMS ?? 0);
  };
  const checkedIn = () => {
    checkedOut = Math.max(0, checkedOut - 1);
  };
  const command = (event: { duration: number }) => commands.add(event.duration);
  const commandFailed = (event: { duration: number }) => {
    commandFailures++;
    command(event);
  };
  client.on('connectionCheckOutStarted', started);
  client.on('connectionCheckedOut', checked);
  client.on('connectionCheckOutFailed', failed);
  client.on('connectionCheckedIn', checkedIn);
  client.on('commandSucceeded', command);
  client.on('commandFailed', commandFailed);
  return {
    snapshot: () => ({
      checkedOut,
      pending,
      checkoutFailures,
      commandFailures,
      checkoutMs: checkout.snapshot(),
      commandMs: commands.snapshot(),
    }),
    close() {
      client.off('connectionCheckOutStarted', started);
      client.off('connectionCheckedOut', checked);
      client.off('connectionCheckOutFailed', failed);
      client.off('connectionCheckedIn', checkedIn);
      client.off('commandSucceeded', command);
      client.off('commandFailed', commandFailed);
    },
  };
}
export function startCapacityTelemetry(input: {
  client: MongoClient;
  coordination(): Record<string, number>;
  sockets(): { engines: number; authenticated: number };
  media?(): Promise<Record<string, number> | null>;
}) {
  const db = capacityDatabaseMetrics(input.client);
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let previousCpu = process.cpuUsage(),
    previousTime = performance.now();
  let previousElu = performance.eventLoopUtilization();
  let stopped = false;
  let pendingSend = false,
    skipped = 0;
  let mediaPending: Promise<Record<string, number> | null> | undefined;
  async function readMedia() {
    if (!input.media || mediaPending) return null;
    const task = input.media().catch(() => null);
    mediaPending = task;
    void task.finally(() => {
      if (mediaPending === task) mediaPending = undefined;
    });
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        task,
        new Promise<null>((done) => {
          timer = setTimeout(() => done(null), 200).unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function sample() {
    if (stopped || !process.connected || !process.send || pendingSend) {
      skipped++;
      return;
    }
    pendingSend = true;
    const media = await readMedia();
    if (stopped || !process.connected || !process.send) {
      pendingSend = false;
      return;
    }
    const time = performance.now(),
      cpu = process.cpuUsage();
    const elapsed = time - previousTime;
    const cpuPercentOneCore =
      elapsed > 0
        ? ((cpu.user - previousCpu.user + cpu.system - previousCpu.system) / 1000 / elapsed) * 100
        : 0;
    previousTime = time;
    previousCpu = cpu;
    const currentElu = performance.eventLoopUtilization();
    const elu = performance.eventLoopUtilization(currentElu, previousElu);
    previousElu = currentElu;
    const memory = process.memoryUsage();
    const message = {
      kind: capacityMetricKind,
      monotonicMs: time,
      timeOriginMs: performance.timeOrigin,
      process: {
        cpuPercentOneCore,
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        external: memory.external,
      },
      eventLoop: {
        p95Ms: Number.isFinite(lag.percentile(95)) ? lag.percentile(95) / 1e6 : 0,
        maxMs: lag.max / 1e6,
        utilization: elu.utilization,
      },
      database: db.snapshot(),
      coordination: input.coordination(),
      sockets: input.sockets(),
      skippedSamples: skipped,
      media,
      unavailable: [
        ...(media ? [] : ['workerCpu', 'workerMemory']),
        'rtp',
        'hostDisk',
        'hostNetwork',
      ],
    };
    lag.reset();
    try {
      process.send(message, () => {
        pendingSend = false;
      });
    } catch {
      pendingSend = false;
    }
  }
  const timer = setInterval(() => {
    void sample();
  }, 1000).unref();
  void sample();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
      lag.disable();
      db.close();
    },
  };
}
