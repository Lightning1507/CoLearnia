import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { mongo } from 'mongoose';
import { expect, it, vi } from 'vitest';
import { capacityDatabaseMetrics, capacityTelemetryEnabled } from './capacity-telemetry.js';

it('cannot enable diagnostics on production, nonlocal binding or without private IPC', () => {
  const env = { NODE_ENV: 'test', HOST: '127.0.0.1', COLEARNIA_CAPACITY_RUN_ID: randomUUID() };
  expect(capacityTelemetryEnabled(env, true)).toBe(true);
  expect(capacityTelemetryEnabled(env, false)).toBe(false);
  expect(capacityTelemetryEnabled({ ...env, NODE_ENV: 'production' }, true)).toBe(false);
  expect(capacityTelemetryEnabled({ ...env, HOST: '0.0.0.0' }, true)).toBe(false);
  expect(capacityTelemetryEnabled({ ...env, COLEARNIA_CAPACITY_RUN_ID: 'bad' }, true)).toBe(false);
});
it('collects numeric pool/command metrics without retaining commands, responses or credential values', () => {
  const client = new EventEmitter(),
    other = vi.fn();
  client.on('commandSucceeded', other);
  const stats = capacityDatabaseMetrics(client as unknown as mongo.MongoClient);
  client.emit('connectionCheckOutStarted');
  client.emit('connectionCheckedOut', { durationMS: 12, password: 'synthetic-secret' });
  client.emit('commandSucceeded', {
    duration: 4,
    command: { secret: 'synthetic-secret' },
    reply: { privateText: 'synthetic-secret' },
  });
  client.emit('commandFailed', { duration: 6, failure: new Error('synthetic-secret') });
  expect(stats.snapshot()).toMatchObject({
    checkedOut: 1,
    pending: 0,
    commandFailures: 1,
    commandMs: { count: 2, maxMs: 6 },
    checkoutMs: { count: 1, maxMs: 12 },
  });
  expect(JSON.stringify(stats.snapshot())).not.toContain('synthetic-secret');
  client.emit('connectionCheckedIn');
  client.emit('connectionCheckOutStarted');
  client.emit('connectionCheckOutFailed', { durationMS: 2000 });
  expect(stats.snapshot()).toMatchObject({ checkedOut: 0, pending: 0, checkoutFailures: 1 });
  stats.close();
  expect(client.listenerCount('commandSucceeded')).toBe(1);
  expect(client.listenerCount('connectionCheckOutStarted')).toBe(0);
});
