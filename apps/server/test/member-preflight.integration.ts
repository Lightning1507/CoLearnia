import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Types } from 'mongoose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import {
  workspaceCollectionValidators,
  workspaceIndexRequirements,
} from '../src/workspaces/workspace-models.js';
import { testReplicaUri } from './replica-uri.js';

const name = `colearnia_test_member_${randomUUID().replaceAll('-', '')}`;
const database = createDatabase(testReplicaUri(name));
const indexes = workspaceIndexRequirements.filter((row) =>
  ['uq_member_operation', 'ix_member_pending'].includes(row.name),
);
let owns = false;
beforeAll(async () => {
  await database.connect();
  expect(database.connection.name).toBe(name);
  owns = true;
  await database.connection.db!.createCollection('memberships');
  const now = new Date();
  await database.connection.db!.collection('memberships').insertOne({
    workspaceId: new Types.ObjectId(),
    userId: new Types.ObjectId(),
    incarnation: 1,
    revision: 0,
    role: 'MEMBER',
    status: 'ACTIVE',
    joinedAt: now,
    removedAt: null,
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
      ['--import', 'tsx', 'scripts/member-preflight.ts', mode],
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
    collection: await db.listCollections({ name: 'memberships' }).next(),
    indexes: await db.collection('memberships').listIndexes().toArray(),
    members: await db.collection('memberships').find().toArray(),
  };
}

async function check(code: number, indexes: string, validator: string) {
  const before = await snapshot();
  const result = await run('check');
  expect(result.code).toBe(code);
  expect(result.output).toContain(`member indexes: ${indexes}; validator: ${validator}`);
  expect(await snapshot()).toEqual(before);
}

it('CLI check fails read-only for missing indexes or validator, then exits zero after real provision', async () => {
  const db = database.connection.db!;
  const members = await db.collection('memberships').find().toArray();
  await check(1, 'not ready', 'not ready');
  for (const { key, name, unique, partialFilterExpression } of indexes) {
    await db.collection('memberships').createIndex(key, {
      name,
      ...(unique !== undefined && { unique }),
      ...(partialFilterExpression && { partialFilterExpression }),
    });
  }
  await check(1, 'ready', 'not ready');
  // The pre-join baseline is valid for migration, but cannot admit Invitation Join.
  const beforeJoin = structuredClone(workspaceCollectionValidators.memberships);
  delete (beforeJoin.$and[0]!.$jsonSchema!.properties as Record<string, unknown>)['joinReceipt'];
  await db.command({
    collMod: 'memberships',
    validator: beforeJoin,
    validationLevel: 'strict',
    validationAction: 'error',
  });
  await check(1, 'ready', 'not ready');
  // Matching schema alone is insufficient: production requires strict/error enforcement.
  await db.command({
    collMod: 'memberships',
    validator: workspaceCollectionValidators.memberships,
    validationLevel: 'strict',
    validationAction: 'warn',
  });
  await check(1, 'ready', 'not ready');
  await db.command({
    collMod: 'memberships',
    validationLevel: 'moderate',
    validationAction: 'error',
  });
  await check(1, 'ready', 'not ready');
  await db.command({
    collMod: 'memberships',
    validator: workspaceCollectionValidators.memberships,
    validationLevel: 'strict',
    validationAction: 'error',
  });
  for (const { name } of indexes) await db.collection('memberships').dropIndex(name);
  await check(1, 'not ready', 'ready');
  // Exercise the operator CLI itself; only this disposable UUID database is provisioned.
  const applied = await run('apply');
  expect(applied.code).toBe(0);
  expect(applied.output).toContain('Member validator/indexes verified');
  expect(await db.collection('memberships').find().toArray()).toEqual(members);
  await check(0, 'ready', 'ready');
});
