import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { parseCapacityArgs } from './config.js';
import { createCapacityFixture, CapacityFixtureError } from './fixture.js';
import {
  startOwnedServer,
  CapacityServerError,
  machineManifest,
  generatorSampler,
  localBudget,
} from './process.js';
import { runControl, runLoginBurst, CapacityWorkloadError } from './workload.js';
import { defaultSecurityLimits } from '../../src/security/admission.js';
import { defaultCoordinatorOptions } from '../../src/lib/operation-coordinator.js';
import { errorCode } from './client.js';
import { evaluateRun, hasSteadyTelemetry, markdownReport } from './report.js';

// No target URL, arbitrary URI, credential file, .env, proxy or remote mode.
const config = parseCapacityArgs(process.argv.slice(2));
const runId = randomUUID(),
  started = performance.now();
const base = resolve(import.meta.dirname, '../../../..', 'test-results/capacity');
await mkdir(base, { recursive: true });
const directory = await mkdtemp(join(base, 'run-'));
const source = machineManifest(),
  generator = generatorSampler();
const abort = new AbortController();
const onSignal = () => abort.abort();
process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);
const deadline = setTimeout(() => abort.abort(), 8 * 60_000).unref();
let fixture: Awaited<ReturnType<typeof createCapacityFixture>> | undefined;
let server: Awaited<ReturnType<typeof startOwnedServer>> | undefined;
let failure: string | undefined;
let serverFailure: { cleanupConfirmed: boolean; startupMessages: string[] } | undefined;
let fixtureFailure: { stage: string; source: string; cleanupConfirmed: boolean } | undefined;
let results: Omit<Partial<Awaited<ReturnType<typeof runControl>>>, 'invariants'> & {
  invariants?: Record<string, number | boolean>;
  workload: ReturnType<import('./measure.js').Measurements['summary']>;
  scope?: string;
  phase?: string;
} = {
  workload: {},
  scope: 'not run',
};
const cleanup = { database: false, server: false };
try {
  console.log('CAP local: creating new owned fixture; no .env or remote target.');
  const secret = randomBytes(32).toString('hex');
  fixture = await createCapacityFixture(
    config,
    secret,
    runId,
    AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]),
  );
  if (abort.signal.aborted) throw new Error('CAPACITY_ABORTED');
  server = await startOwnedServer(fixture, secret, runId, config);
  console.log('CAP local: owned server ready; running ' + config.profile + '.');
  results =
    config.profile === 'login-burst'
      ? await runLoginBurst(fixture, server.origin, config)
      : await runControl(fixture, server.origin, config, abort.signal);
  await delay(1500); // Observe hot socket cleanup before shutting down owned runtime.
} catch (error) {
  if (error instanceof CapacityServerError)
    serverFailure = {
      cleanupConfirmed: error.cleanupConfirmed,
      startupMessages: error.startupMessages,
    };
  if (error instanceof CapacityWorkloadError) results = error.snapshot;
  if (error instanceof CapacityFixtureError)
    fixtureFailure = {
      stage: error.stage,
      source: error.source,
      cleanupConfirmed: error.cleanupConfirmed,
    };
  const code = errorCode(error);
  failure =
    code === 'HARNESS_ERROR' && error instanceof Error && /^CAPACITY_[A-Z_]+$/.test(error.message)
      ? error.message
      : code;
} finally {
  clearTimeout(deadline);
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);
  try {
    cleanup.server = server ? await server.close() : (serverFailure?.cleanupConfirmed ?? true);
  } catch {
    failure ??= 'SERVER_CLEANUP_FAILED';
  }
  try {
    cleanup.database = fixture
      ? await fixture.cleanup()
      : (fixtureFailure?.cleanupConfirmed ?? true);
  } catch {
    failure ??= 'DB_CLEANUP_FAILED';
  }
  generator.close();
}
const invariants = 'invariants' in results ? results.invariants : undefined;
const evaluation = evaluateRun({
  workload: results.workload,
  ...(results.probes && { probes: results.probes }),
  ...(invariants && { invariants }),
  cleanup,
  aborted: abort.signal.aborted || Boolean(failure),
  profile: config.profile,
});
const samples = server?.samples ?? [];
if (!samples.length) {
  evaluation.status = 'FAIL';
  failure ??= 'NO_SERVER_TELEMETRY';
}
const beganWorkload = Object.keys(results.workload).length > 0;
const arrival = results.arrival;
const expectedSteadySamples = arrival ? Math.floor(arrival.elapsedMs / 1000) : 0;
const steadySamples = arrival
  ? samples.filter((sample) => {
      const epoch = sample.timeOriginMs + sample.monotonicMs;
      return (
        epoch >= arrival.startedAtEpochMs && epoch <= arrival.startedAtEpochMs + arrival.elapsedMs
      );
    }).length
  : 0;
const telemetryComplete = hasSteadyTelemetry(expectedSteadySamples, steadySamples);
if (!telemetryComplete) {
  evaluation.status = 'FAIL';
  failure ??= 'INSUFFICIENT_TELEMETRY';
}
const coverage = {
  auth: {
    realLoginSamples:
      config.profile === 'login-burst'
        ? (results.workload.login?.attempts ?? 0)
        : (results.probes?.login?.attempts ?? 0),
    sessionSetup:
      'synthetic users/sessions provisioned outside timing; does not prove cold login capacity',
    registrationAndInvitation: results.accountProbes ?? 'NOT_CONFIRMED',
  },
  text:
    config.profile === 'login-burst' || !beganWorkload
      ? 'NOT_RUN'
      : 'ATTEMPTED real HTTP/Socket.IO + Mongo TEXT/DM/thread; see results',
  meetingChat:
    config.profile === 'login-burst' || !beganWorkload
      ? 'NOT_RUN'
      : {
          controlOnly: true,
          hostPollSamples: results.probes?.meetingHostDelivery?.attempts ?? 0,
          cleanup: results.meetingCleanup ?? 'NOT_CONFIRMED',
          browserAndRtp: 'NOT_RUN',
        },
  uploadDownload: 'BLOCKED: no dedicated private R2 test bucket; no fake READY files',
  nginxTls: 'NOT_RUN: direct loopback app',
  media: 'NOT_RUN: native worker starts but no browser/RTP',
  recoverySoak: 'CAP-05_NOT_RUN',
};
const report = {
  schemaVersion: 1,
  runId,
  config,
  source,
  startedAtEpochMs: performance.timeOrigin + started,
  elapsedMs: performance.now() - started,
  effectiveProfile: {
    runtimeVersions: fixture?.runtimeVersions ?? null,
    messagingBudget: localBudget,
    security: defaultSecurityLimits,
    coordinator: defaultCoordinatorOptions,
    textRecovery: { maxPending: 8, retryDelaysMs: [50, 100, 200] },
    textConsumerRecovery: {
      scopes: ['timeline', 'thread'],
      pageSize: 30,
      roundMs: 12000,
      rounds: 4,
      pagesPerRound: 64,
      bufferedEvents: 128,
      bufferedBytes: 256000,
      serverBusyRetryDelaysMs: [100, 250, 500],
      checkpoint: 'opaque; promote only after the complete fixed-H HTTP turn',
      socketReconnect: false,
      periodicPolling: false,
      conflictSnapshotFallback: false,
    },
    samplingIntervalMs: 1000,
    authLimits: 'unchanged: login 10/IP/min, pair 5/min',
    fixture: {
      historyMessages: config.history,
      users: config.users,
      outsider: 1,
      storageBytes: 'NOT_PROVISIONED',
    },
  },
  evaluation,
  completed: !failure && !abort.signal.aborted,
  results,
  cleanup,
  coverage,
  ...(failure && { failure }),
  ...(fixtureFailure && { fixtureFailure }),
  ...(serverFailure && { serverFailure }),
  telemetry: {
    serverSamples: samples.length,
    expectedSteadySamples,
    steadySamples,
    telemetryComplete,
    generatorSamples: generator.samples.length,
    lastHotResourceSample: samples.length
      ? {
          sockets: samples.at(-1)!.sockets,
          coordination: samples.at(-1)!.coordination,
          media: samples.at(-1)!.media,
        }
      : null,
    unavailable: [
      ...(samples.some((sample) => sample.media !== null) ? [] : ['workerCpu', 'workerMemory']),
      'rtp',
      'hostDisk',
      'hostNetwork',
      'sharedMongoProcessCpu',
    ],
  },
};
await writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n', {
  mode: 0o600,
  flag: 'wx',
});
await writeFile(
  join(directory, 'server-metrics.jsonl'),
  samples.map((sample) => JSON.stringify(sample)).join('\n') + '\n',
  { mode: 0o600, flag: 'wx' },
);
await writeFile(
  join(directory, 'generator-metrics.jsonl'),
  generator.samples.map((sample) => JSON.stringify(sample)).join('\n') + '\n',
  { mode: 0o600, flag: 'wx' },
);
await writeFile(join(directory, 'report.md'), markdownReport(report), { mode: 0o600, flag: 'wx' });
console.log('CAP local result: ' + evaluation.status + '; ' + join(directory, 'report.md'));
process.exitCode = evaluation.status === 'FAIL' ? 1 : 0;
