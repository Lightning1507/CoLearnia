import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir, cpus, totalmem, platform, arch } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { z } from 'zod';
import type { CapacityConfig } from './config.js';
import type { CapacityFixture } from './fixture.js';
import { localMongoUri } from './config.js';
import { loadConfig } from '../../src/config/env.js';
import { capacityMetricKind } from '../../src/lib/capacity-telemetry.js';

export class CapacityServerError extends Error {
  constructor(
    code: string,
    readonly cleanupConfirmed: boolean,
    readonly startupMessages: string[],
  ) {
    super(code);
  }
}
async function freePort() {
  const socket = createServer();
  await new Promise<void>((yes, no) => {
    socket.once('error', no);
    socket.listen(0, '127.0.0.1', yes);
  });
  const port = (socket.address() as { port: number }).port;
  await new Promise<void>((yes) => socket.close(() => yes()));
  return port;
}
const numericMap = z.record(z.string(), z.number().finite().nonnegative());
const histogram = z.strictObject({
  count: z.number().nonnegative(),
  sumMs: z.number().nonnegative(),
  maxMs: z.number().nonnegative(),
  upperBoundsMs: z.array(z.number()).max(16),
  buckets: z.array(z.number()).max(17),
});
const sampleSchema = z.strictObject({
  kind: z.literal(capacityMetricKind),
  monotonicMs: z.number().finite().nonnegative(),
  timeOriginMs: z.number().finite().nonnegative(),
  process: numericMap,
  eventLoop: numericMap,
  coordination: numericMap,
  sockets: numericMap,
  database: z.strictObject({
    checkedOut: z.number(),
    pending: z.number(),
    checkoutFailures: z.number(),
    commandFailures: z.number(),
    checkoutMs: histogram,
    commandMs: histogram,
  }),
  media: numericMap.nullable(),
  skippedSamples: z.number(),
  unavailable: z.array(z.string()).max(8),
});
export type ServerSample = z.infer<typeof sampleSchema>;
export const localBudget = {
  process: { inFlight: 24, queued: 48, bytes: 16 * 1024 * 1024 },
  database: { maxPoolSize: 10, waitQueueTimeoutMs: 5000, queryTimeoutMs: 2000 },
  revocation: { reservedInFlight: 2, cleanupBatchSize: 8, executionMs: 1000 },
  handlers: Object.fromEntries(
    ['text', 'history', 'subscription'].map((name) => [
      name,
      {
        processInFlight: 8,
        processQueued: 16,
        processBytes: 4 * 1024 * 1024,
        perUserInFlight: 4,
        perScopeInFlight: 8,
        payloadBytes: 32768,
        queueWaitMs: 1000,
        executionMs: 5000,
      },
    ]),
  ),
};
export function machineManifest() {
  let sha = 'unavailable',
    dirty = true;
  try {
    sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    dirty = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0;
  } catch {
    /* Explicitly report unknown source identity. */
  }
  const fingerprint = createHash('sha256');
  const root = resolve(import.meta.dirname, '../../../..');
  const files = execFileSync('git', ['ls-files', '-c', '-o', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  }).split(String.fromCharCode(0));
  for (const file of [...new Set(files)].sort()) {
    if (
      !/^(apps\/server\/(?:src|scripts)\/|packages\/contracts\/src\/|(?:pnpm-lock.yaml|pnpm-workspace.yaml|package.json)$)/.test(
        file,
      )
    )
      continue;
    const path = resolve(root, file);
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) continue;
    fingerprint.update(file).update(readFileSync(path));
  }
  return {
    sha,
    dirty,
    sourceFingerprintSha256: fingerprint.digest('hex'),
    node: process.version,
    timeOriginMs: performance.timeOrigin,
    platform: platform(),
    architecture: arch(),
    logicalCpus: cpus().length,
    totalMemoryBytes: totalmem(),
    cpuModel: cpus()[0]?.model ?? 'unknown',
    topology: 'one local app process + one mediasoup worker + shared local rs0 Mongo',
    knownLimitations: ['generator and server share host', 'no Nginx/TLS', 'no RTP', 'no R2'],
  };
}
export function generatorSampler() {
  const samples: {
    monotonicMs: number;
    rss: number;
    cpuPercentOneCore: number;
    eventLoopP95Ms: number;
  }[] = [];
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  let time = performance.now(),
    cpu = process.cpuUsage();
  const timer = setInterval(() => {
    const next = performance.now(),
      usage = process.cpuUsage();
    samples.push({
      monotonicMs: next,
      rss: process.memoryUsage().rss,
      cpuPercentOneCore:
        ((usage.user - cpu.user + usage.system - cpu.system) / 1000 / (next - time)) * 100,
      eventLoopP95Ms: lag.percentile(95) / 1e6,
    });
    time = next;
    cpu = usage;
    lag.reset();
  }, 1000).unref();
  return {
    samples,
    close() {
      clearInterval(timer);
      lag.disable();
    },
  };
}
export async function startOwnedServer(
  fixture: CapacityFixture,
  secret: string,
  runId: string,
  config: CapacityConfig,
) {
  const directory = await mkdtemp(join(tmpdir(), 'colearnia-capacity-'));
  const port = await freePort(),
    mediaPort = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const entry = resolve(import.meta.dirname, '../../dist/main.js');
  let child: ChildProcess | undefined;
  const samples: ServerSample[] = [];
  const startupMessages: string[] = [];
  let forcedStop = false;
  let cleanClose: boolean | undefined;
  const close = async () => {
    if (cleanClose !== undefined) return cleanClose;
    const exitedBeforeClose = Boolean(
      child && (child.exitCode !== null || child.signalCode !== null),
    );
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const end = performance.now() + 8000;
      while (child.exitCode === null && child.signalCode === null && performance.now() < end)
        await delay(50);
      if (child.exitCode === null && child.signalCode === null) {
        forcedStop = true;
        child.kill('SIGKILL');
        await new Promise<void>((done) => child!.once('exit', () => done()));
      }
    }
    await rm(directory, { recursive: true, force: true });
    cleanClose = !forcedStop && !exitedBeforeClose && (!child || child.exitCode === 0);
    return cleanClose;
  };
  try {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: directory,
      TMPDIR: directory,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      APP_ORIGIN: origin,
      MONGO_URI: localMongoUri(fixture.name, config.mongoPort),
      MONGO_MAX_POOL_SIZE: '10',
      SESSION_SECRET: secret,
      INVITATION_ACTIVE_KEY_ID: 'capacity',
      INVITATION_KEYS_JSON: JSON.stringify({ capacity: randomBytes(32).toString('base64url') }),
      AUTH_TRUST_PROXY: 'false',
      AUTH_TTL_SECONDS: '1800',
      MEDIA_ENABLED: 'true',
      MEDIA_LOCAL_DIRECT: 'true',
      MEDIA_PORT: String(mediaPort),
      MEDIA_LISTEN_IP: '127.0.0.1',
      MEDIA_ANNOUNCED_ADDRESS: '127.0.0.1',
      MAIN_BOARD_ENABLED: 'false',
      ATTACHMENT_UPLOAD_ENABLED: 'false',
      RECORDING_PLAYBACK_ENABLED: 'false',
      FILE_ROOT: join(directory, 'files'),
      TEMP_ROOT: join(directory, 'frames'),
      COLEARNIA_CAPACITY_RUN_ID: runId,
      MESSAGING_BUDGET_JSON: JSON.stringify(localBudget),
      TEXT_SYNC_LIMITS_JSON: JSON.stringify({
        subscriptions: 256,
        perUser: 8,
        leaseMs: 300000,
        revocationRecords: 512,
      }),
      TEXT_SEND_RECOVERY_JSON: JSON.stringify({ maxPending: 8, retryDelaysMs: [50, 100, 200] }),
    };
    loadConfig(env); // Validate the isolated profile before spawning, never echo input.
    child = spawn(process.execPath, [entry], {
      cwd: directory,
      env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    });
    const bound = new Promise<void>((yes, no) => {
      const timer = setTimeout(() => no(new Error('CAPACITY_BIND_TIMEOUT')), 15000);
      child!.once('error', () => {
        clearTimeout(timer);
        no(new Error('CAPACITY_CHILD_ERROR'));
      });
      child!.once('exit', () => {
        clearTimeout(timer);
        no(new Error('CAPACITY_CHILD_EXIT'));
      });
      child!.on('message', (message: unknown) => {
        const bound = z
          .object({
            kind: z.literal('colearnia.capacity.bound.v1'),
            runId: z.literal(runId),
            port: z.literal(port),
          })
          .safeParse(message);
        if (bound.success) {
          clearTimeout(timer);
          yes();
          return;
        }
        const parsed = sampleSchema.safeParse(message);
        if (parsed.success && samples.length < 600) samples.push(parsed.data);
      });
    });
    child.stdout?.on('data', (data: Buffer) => {
      // Only fixed app messages; raw output, errors, queries and credentials are never saved.
      for (const line of String(data).split('\n')) {
        try {
          const parsed = JSON.parse(line);
          if (
            typeof parsed.msg === 'string' &&
            /^[A-Za-z .;/-]{1,180}$/.test(parsed.msg) &&
            startupMessages.length < 24
          )
            startupMessages.push(parsed.msg);
        } catch {
          /* No raw stdout forwarding. */
        }
      }
    });
    child.stderr?.on('data', () => {}); // Drain, never retain raw diagnostics.
    await bound;
    let ready = false;
    const deadline = performance.now() + 45000;
    while (performance.now() < deadline && child.exitCode === null) {
      try {
        const response = await fetch(origin + '/health/ready', {
          redirect: 'error',
          signal: AbortSignal.timeout(2000),
        });
        await response.body?.cancel();
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {
        /* Local readiness only after owned-child IPC bind. */
      }
      await delay(200);
    }
    if (!ready) throw new Error('CAPACITY_READINESS_FAILED');
    return { origin, samples, startupMessages, close };
  } catch (error) {
    let closed = false;
    try {
      closed = await close();
    } catch {
      /* Report uncertain cleanup. */
    }
    const code =
      error instanceof Error && /^CAPACITY_[A-Z_]+$/.test(error.message)
        ? error.message
        : 'CAPACITY_STARTUP_FAILED';
    throw new CapacityServerError(code, closed, startupMessages);
  }
}
