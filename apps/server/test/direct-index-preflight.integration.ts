import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import { preflightIndexes } from '../src/lib/database-preflight.js';
import type { IndexRequirement } from '../src/lib/database-preflight.js';
import {
  directConversationIndex,
  directConversationListIndex,
} from '../src/messaging/conversation.js';
import { testReplicaUri } from './replica-uri.js';

const name = `colearnia_test_dm_preflight_${randomUUID().replaceAll('-', '')}`;
const database = createDatabase(testReplicaUri(name));
let ownsDatabase = false;
beforeAll(async () => {
  await database.connect();
  ownsDatabase = true;
});
afterAll(async () => {
  try {
    if (ownsDatabase && database.connection.name === name) await database.connection.dropDatabase();
  } finally {
    await database.close();
  }
});

async function prepare() {
  const collection = await database.connection.db!.createCollection(
    `conversations_${randomUUID().replaceAll('-', '')}`,
  );
  const pair = { ...directConversationIndex, collection: collection.collectionName };
  const list = { ...directConversationListIndex, collection: collection.collectionName };
  await collection.createIndex(pair.key, {
    name: pair.name,
    unique: true,
    partialFilterExpression: pair.partialFilterExpression,
  });
  await collection.createIndex(list.key, {
    name: list.name,
    partialFilterExpression: list.partialFilterExpression,
  });
  return { collection, pair, list };
}

it('accepts populated DIRECT indexes repeatedly without changing data or index definitions', async () => {
  const { collection, pair, list } = await prepare();
  await collection.insertMany([
    {
      kind: 'DIRECT',
      workspaceId: new Types.ObjectId(),
      scope: {
        pairKey: 'fixture-pair',
        participantUserIds: [new Types.ObjectId(), new Types.ObjectId()],
      },
    },
    { kind: 'CHANNEL', scope: { channelId: new Types.ObjectId() } },
  ]);
  const before = await collection.find().toArray();
  const indexes = await collection.listIndexes().toArray();
  for (let pass = 0; pass < 2; pass++) {
    expect(await preflightIndexes(database.connection, [pair, list])).toEqual({
      ready: true,
      issues: [],
    });
  }
  expect(await collection.find().toArray()).toEqual(before);
  expect(await collection.listIndexes().toArray()).toEqual(indexes);
});

it.each([
  ['scalar leaf', { participantUserIds: new Types.ObjectId() }],
  ['object leaf', { participantUserIds: { id: new Types.ObjectId() } }],
  ['string element', { participantUserIds: [new Types.ObjectId(), 'invalid'] }],
  ['nested array', { participantUserIds: [[new Types.ObjectId()]] }],
  ['object element', { participantUserIds: [{ id: new Types.ObjectId() }] }],
  ['array ancestor', [{ participantUserIds: [new Types.ObjectId()] }]],
])('rejects malformed DIRECT index input: %s', async (_label, scope) => {
  const { collection, list } = await prepare();
  await collection.insertOne({ kind: 'DIRECT', workspaceId: new Types.ObjectId(), scope });
  const result = await preflightIndexes(database.connection, [list]);
  expect(result.issues).toContainEqual({
    collection: list.collection,
    index: list.name,
    code: 'UNSUPPORTED_INDEX',
  });
  expect(await collection.countDocuments()).toBe(1);
});

it('still rejects missing/wrong indexes and undeclared or unique multikey manifests', async () => {
  const { collection, list } = await prepare();
  await collection.insertOne({
    kind: 'DIRECT',
    workspaceId: new Types.ObjectId(),
    scope: { participantUserIds: [new Types.ObjectId(), new Types.ObjectId()] },
  });
  for (const override of [
    { unique: true },
    { objectIdArrayField: undefined },
    { objectIdArrayField: 'scope.other' },
  ]) {
    expect(
      (
        await preflightIndexes(database.connection, [{ ...list, ...override } as IndexRequirement])
      ).issues.map((issue) => issue.code),
    ).toContain('UNSUPPORTED_INDEX');
  }
  expect(
    (
      await preflightIndexes(database.connection, [{ ...list, name: 'missing_fixture_index' }])
    ).issues.map((issue) => issue.code),
  ).toContain('MISSING_INDEX');
  expect(
    (
      await preflightIndexes(database.connection, [
        { ...list, partialFilterExpression: { kind: 'CHANNEL' } },
      ])
    ).issues.map((issue) => issue.code),
  ).toContain('INDEX_OPTIONS');
});
