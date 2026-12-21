import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { ownedDatabaseName, localMongoUri, parseCapacityArgs } from './config.js';
import { Measurements, percentiles, runArrivals } from './measure.js';
import { evaluateRun, hasSteadyTelemetry } from './report.js';
import { Deliveries, httpRequest } from './client.js';

it('requires at least ninety percent of expected telemetry without rounding down', () => {
  expect(hasSteadyTelemetry(3, 2)).toBe(false);
  expect(hasSteadyTelemetry(3, 3)).toBe(true);
  expect(hasSteadyTelemetry(11, 9)).toBe(false);
  expect(hasSteadyTelemetry(11, 10)).toBe(true);
  expect(hasSteadyTelemetry(10, 9)).toBe(true);
});

it('only accepts bounded local options and never an arbitrary URL, URI, credential or unknown override', () => {
  expect(parseCapacityArgs([]).profile).toBe('smoke');
  expect(parseCapacityArgs(['--', '--users', '25', '--seconds', '180']).users).toBe(25);
  for (const args of [
    ['--target', 'https://example.test'],
    ['--mongoUri', 'mongodb://example.test/staging'],
    ['--users', '26'],
    ['--rate', '21'],
    ['--seconds', '0'],
    ['--seconds', '181'],
    ['--history', '100001'],
    ['--concurrency', '0'],
    ['--rate', '2', '--rate', '3'],
    ['--rate', '2.5'],
    ['--profile', 'staging'],
    ['--env-file', '.env'],
    ['--users'],
  ])
    expect(() => parseCapacityArgs(args)).toThrow();
});
it('builds only a new owned database namespace on numeric loopback', () => {
  const name = ownedDatabaseName(randomUUID());
  expect(localMongoUri(name, 27017)).toMatch(
    /^mongodb:\/\/127\.0\.0\.1:27017\/colearnia_capacity_[a-f0-9]{32}\?/,
  );
  for (const name of ['colearnia', 'colearnia_staging', '../staging', 'colearnia_capacity_bad'])
    expect(() => localMongoUri(name, 27017)).toThrow();
  expect(() => localMongoUri(ownedDatabaseName(), 22)).toThrow();
  expect(() => ownedDatabaseName('unsafe')).toThrow();
});
it('uses nearest rank percentiles, reports sample count and keeps failed latency in the denominator', () => {
  expect(percentiles([1, 2, 3, 100])).toMatchObject({ count: 4, p50: 2, p95: 100, p99: 100 });
  const metrics = new Measurements();
  for (let i = 0; i < 19; i++) metrics.record('textHttp', 10, 'ok');
  metrics.record('textHttp', 5000, 'error', 'ACK_TIMEOUT');
  expect(metrics.summary().textHttp).toMatchObject({
    attempts: 20,
    errorRate: 0.05,
    slo: 'FAIL',
    latencyAllMs: { count: 20 },
    latencySuccessfulMs: { count: 19 },
  });
});
it('keeps small smoke samples insufficient and normal RATE_LIMITED as an error', () => {
  const metrics = new Measurements();
  metrics.record('history', 20, 'error', 'RATE_LIMITED');
  expect(metrics.summary().history).toMatchObject({ errorRate: 1, slo: 'INSUFFICIENT_SAMPLES' });
  const evaluation = evaluateRun({
    workload: metrics.summary(),
    cleanup: { database: true, server: true },
    aborted: false,
    profile: 'smoke',
  });
  expect(evaluation.status).toBe('FAIL');
});
it('never qualifies capacity even when all control-only thresholds pass', () => {
  const metrics = new Measurements();
  for (let i = 0; i < 20; i++) metrics.record('history', 100, 'ok');
  const base = {
    workload: metrics.summary(),
    cleanup: { database: true, server: true },
    aborted: false,
    profile: 'control',
  };
  expect(evaluateRun(base)).toMatchObject({
    status: 'PASS_CONTROL_ONLY',
    capacityQualified: false,
  });
  expect(evaluateRun({ ...base, cleanup: { database: false, server: true } }).status).toBe('FAIL');
  expect(evaluateRun({ ...base, invariants: { confirmedMissing: 1 } }).status).toBe('FAIL');
  expect(evaluateRun({ ...base, aborted: true }).status).toBe('FAIL');
});
it('counts concurrency exhaustion instead of silently reducing arrival rate', async () => {
  let time = 0;
  let release!: () => void;
  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });
  const drop = vi.fn();
  const result = runArrivals({
    count: 4,
    rate: 10,
    concurrency: 1,
    signal: new AbortController().signal,
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    work: async () => holding,
    drop,
  });
  await vi.waitFor(() => expect(drop).toHaveBeenCalledTimes(3));
  release();
  expect(await result).toMatchObject({ requested: 4, scheduled: 4, dropped: 3, aborted: 0 });
});
it('accounts for aborted arrivals and fails if a worker bypasses error recording', async () => {
  const abort = new AbortController();
  abort.abort();
  const result = await runArrivals({
    count: 10,
    rate: 1,
    concurrency: 1,
    signal: abort.signal,
    work: vi.fn(),
    drop: vi.fn(),
  });
  expect(result.aborted).toBe(10);
  await expect(
    runArrivals({
      count: 1,
      rate: 1,
      concurrency: 1,
      signal: new AbortController().signal,
      work: async () => {
        throw new Error('synthetic');
      },
      drop: vi.fn(),
    }),
  ).rejects.toThrow('outside measurement');
});
it('measures delivery independently from ACK and detects duplicate/forbidden events', async () => {
  const metrics = new Measurements(),
    events = new Deliveries(metrics);
  const done = events.expect('synthetic', 'textDelivery', [1], performance.now());
  events.receive('synthetic', 0, true);
  events.receive('synthetic', 1, true);
  await done;
  events.receive('synthetic', 1, true);
  events.receive('private', 2, false);
  expect(events.duplicateEvents).toBe(1);
  expect(events.forbiddenEvents).toBe(1);
  expect(metrics.summary().textDelivery?.outcomes.ok).toBe(1);
  events.close();
});
it('counts missing deliveries as errors during cleanup', async () => {
  const metrics = new Measurements(),
    events = new Deliveries(metrics);
  const done = events.expect('synthetic', 'textDelivery', [1, 2], performance.now());
  events.receive('synthetic', 1, true);
  events.close();
  await done;
  expect(metrics.summary().textDelivery?.outcomes).toMatchObject({ ok: 1, error: 1 });
});
it('counts catch-up delivery once without confusing reconciliation with duplicate events', async () => {
  const metrics = new Measurements(),
    events = new Deliveries(metrics);
  const done = events.expect('synthetic', 'directDelivery', [1], performance.now());
  expect(events.reconcile('synthetic', 1, true)).toBe(true);
  await done;
  expect(events.reconcile('synthetic', 1, true)).toBe(false);
  expect(events.duplicateEvents).toBe(0);
  events.receive('synthetic', 1, true); // First live event after the same catch-up row.
  expect(events.duplicateEvents).toBe(0);
  events.receive('synthetic', 1, true);
  expect(events.duplicateEvents).toBe(1);
  expect(metrics.summary().directDelivery?.outcomes.ok).toBe(1);
  expect(events.reconcile('forbidden', 2, false)).toBe(false);
  expect(events.forbiddenEvents).toBe(1);
  events.close();
});
it('refuses nonlocal HTTP targets before touching fetch', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  for (const target of [
    'https://example.test',
    'http://localhost:3001',
    'http://127.0.0.1.evil.test',
  ])
    await expect(httpRequest(target, '/api/v1/auth/me')).rejects.toThrow('NONLOCAL_TARGET');
  await expect(httpRequest('http://127.0.0.1:3001', '//example.test')).rejects.toThrow(
    'NONLOCAL_TARGET',
  );
  expect(fetch).not.toHaveBeenCalled();
});

it('honours the approved one-percent error budget without hiding failed samples', () => {
  const metrics = new Measurements();
  for (let i = 0; i < 99; i++) metrics.record('history', 20, 'ok');
  metrics.record('history', 5000, 'error', 'RATE_LIMITED', 429);
  expect(metrics.summary().history).toMatchObject({
    attempts: 100,
    errorRate: 0.01,
    slo: 'PASS',
    errorHttpStatuses: { 429: 1 },
  });
  expect(
    evaluateRun({
      workload: metrics.summary(),
      cleanup: { database: true, server: true },
      aborted: false,
      profile: 'control',
    }).status,
  ).toBe('PASS_CONTROL_ONLY');
  metrics.record('history', 5000, 'error', 'SERVER_BUSY', 503);
  expect(metrics.summary().history?.slo).toBe('FAIL');
});
it('an empty or unfinished run can never become a successful capacity result', () => {
  expect(
    evaluateRun({
      workload: {},
      cleanup: { database: true, server: true },
      aborted: false,
      profile: 'control',
    }),
  ).toMatchObject({ status: 'INSUFFICIENT_SAMPLES', capacityQualified: false });
});
it('cannot pass a workload while a functional probe failed; expected ACL denies remain explicit', () => {
  const metrics = new Measurements(),
    probes = new Measurements();
  for (let i = 0; i < 20; i++) metrics.record('history', 20, 'ok');
  probes.record('privateDeny', 10, 'expected_rejection', 'FORBIDDEN', 403);
  const input = {
    workload: metrics.summary(),
    cleanup: { database: true, server: true },
    aborted: false,
    profile: 'control',
  };
  expect(evaluateRun({ ...input, probes: probes.summary() }).status).toBe('PASS_CONTROL_ONLY');
  probes.record('meetingHostDelivery', 5000, 'error', 'ACK_TIMEOUT');
  expect(evaluateRun({ ...input, probes: probes.summary() })).toMatchObject({
    status: 'FAIL',
    failedProbes: ['meetingHostDelivery'],
  });
});
it('records scheduler lateness as dropped work instead of bursting to catch up', async () => {
  let time = 0;
  const drop = vi.fn(),
    work = vi.fn(async () => {});
  const result = await runArrivals({
    count: 3,
    rate: 10,
    concurrency: 2,
    signal: new AbortController().signal,
    now: () => time,
    sleep: async (ms) => {
      time += ms + 1000;
    },
    drop,
    work,
  });
  expect(result.dropped).toBe(2);
  expect(work).toHaveBeenCalledTimes(1);
});

it('bounds payload and total synthetic text dataset before creating resources', () => {
  expect(parseCapacityArgs(['--messageChars', '4000', '--history', '10000']).messageChars).toBe(
    4000,
  );
  expect(() => parseCapacityArgs(['--messageChars', '4001'])).toThrow();
  expect(() => parseCapacityArgs(['--messageChars', '4000', '--history', '100000'])).toThrow(
    '64 MiB',
  );
});

it('separates expected rejection latency from SLO eligibility and sample qualification', () => {
  const metrics = new Measurements();
  for (let i = 0; i < 19; i++)
    metrics.record('login', 1, 'expected_rejection', 'RATE_LIMITED', 429);
  metrics.record('login', 6000, 'ok');
  expect(metrics.summary().login).toMatchObject({
    attempts: 20,
    slo: 'INSUFFICIENT_SAMPLES',
    latencyAllMs: { count: 20, p95: 1 },
    latencySloMs: { count: 1, p95: 6000 },
    latencyExpectedRejectionMs: { count: 19, p95: 1 },
  });
  for (let i = 0; i < 19; i++) metrics.record('login', 6000, 'ok');
  expect(metrics.summary().login).toMatchObject({
    slo: 'FAIL',
    latencySloMs: { count: 20, p95: 6000 },
  });
  expect(
    evaluateRun({
      workload: metrics.summary(),
      cleanup: { database: true, server: true },
      aborted: false,
      profile: 'login-burst',
    }).status,
  ).toBe('FAIL');
});
it('keeps unexpected errors, timeouts and drops eligible for SLO even with fast expected rejects', () => {
  const metrics = new Measurements();
  for (let i = 0; i < 100; i++)
    metrics.record('login', 1, 'expected_rejection', 'SERVER_BUSY', 503);
  for (let i = 0; i < 17; i++) metrics.record('login', 100, 'ok');
  metrics.record('login', 5000, 'error', 'ACK_TIMEOUT');
  metrics.record('login', 5000, 'error', 'DEPENDENCY_UNAVAILABLE', 503);
  metrics.record('login', 5000, 'generator_drop', 'GENERATOR_SATURATED');
  expect(metrics.summary().login).toMatchObject({
    slo: 'FAIL',
    errorRate: 0.15,
    latencySloMs: { count: 20, p95: 5000 },
    latencySuccessfulMs: { count: 17 },
    latencyExpectedRejectionMs: { count: 100, p95: 1 },
  });
});
