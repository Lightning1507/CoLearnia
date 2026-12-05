import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Types } from 'mongoose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import {
  channelCollectionValidators,
  privateAccessIndexRequirements,
} from '../src/workspaces/channel-models.js';
import { testReplicaUri } from './replica-uri.js';

const name = `colearnia_test_grant_${randomUUID().replaceAll('-', '')}`;
const database = createDatabase(testReplicaUri(name));
let owns = false;
beforeAll(async () => {
  await database.connect();
  expect(database.connection.name).toBe(name);
  owns = true;
  await database.connection.db!.createCollection('channelAccessGrants');
  const now = new Date();
  await database.connection.db!.collection('channelAccessGrants').insertOne({
    workspaceId: new Types.ObjectId(),
    channelId: new Types.ObjectId(),
    membershipId: new Types.ObjectId(),
    membershipIncarnation: 1,
    grantedByUserId: new Types.ObjectId(),
    grantedAt: now,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
  });
});
afterAll(async () => {
  try {
    if (owns && database.connection.name === name) await database.connection.dropDatabase();
  } finally {
    await database.close();
  }
});

async function run(mode: 'check' | 'apply') {
  return new Promise<{ code: number | null; output: string }>((resolveRun, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'scripts/private-access-preflight.ts', mode],
      {
        cwd: resolve('apps/server'),
        env: { ...process.env, MONGO_URI: testReplicaUri(name) },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 15_000,
      },
    );
    let output = '';
    child.stdout.on('data', (data) => {
      output += String(data);
    });
    child.stderr.on('data', (data) => {
      output += String(data);
    });
    child.once('error', reject);
    child.once('close', (code) => resolveRun({ code, output }));
    child.stdin.end(mode === 'apply' ? 'APPLY\n' : '');
  });
}

async function snapshot() {
  const db = database.connection.db!;
  return {
    collection: await db.listCollections({ name: 'channelAccessGrants' }).next(),
    indexes: await db.collection('channelAccessGrants').listIndexes().toArray(),
    grants: await db.collection('channelAccessGrants').find().toArray(),
  };
}

async function check(code: number, indexes: string, validator: string) {
  const before = await snapshot();
  const result = await run('check');
  expect(result.code).toBe(code);
  expect(result.output).toContain(`grant indexes: ${indexes}; validator: ${validator}`);
  expect(await snapshot()).toEqual(before);
}

it('CLI check fails read-only for missing indexes or validator, then exits zero after real provision', async () => {
  const db = database.connection.db!;
  const grants = await db.collection('channelAccessGrants').find().toArray();
  await check(1, 'not ready', 'not ready');
  for (const { key, name, unique, partialFilterExpression } of privateAccessIndexRequirements) {
    await db.collection('channelAccessGrants').createIndex(key, {
      name,
      ...(unique !== undefined && { unique }),
      ...(partialFilterExpression && { partialFilterExpression }),
    });
  }
  await check(1, 'ready', 'not ready');
  await db.command({
    collMod: 'channelAccessGrants',
    validator: channelCollectionValidators.channelAccessGrants,
    validationLevel: 'strict',
    validationAction: 'error',
  });
  for (const { name } of privateAccessIndexRequirements)
    await db.collection('channelAccessGrants').dropIndex(name);
  await check(1, 'not ready', 'ready');
  // Exercise the operator CLI itself; only this disposable UUID database is provisioned.
  const applied = await run('apply');
  expect(applied.code).toBe(0);
  expect(applied.output).toContain('PRIVATE grant validator/indexes verified');
  expect(await db.collection('channelAccessGrants').find().toArray()).toEqual(grants);
  await check(0, 'ready', 'ready');
});
