import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createCapacityFixture, CapacityFixtureError } from '../scripts/capacity/fixture.js';
import {
  capacityConfigSchema,
  localMongoUri,
  ownedDatabaseName,
} from '../scripts/capacity/config.js';
import { createDatabase } from '../src/lib/database.js';

const config = () =>
  capacityConfigSchema.parse({
    users: 2,
    history: 1,
    mongoPort: Number(process.env.COLEARNIA_DB_TEST_PORT ?? 27017),
  });

it('refuses an existing database even with a matching test prefix, and preserves its contents', async () => {
  const runId = randomUUID(),
    name = ownedDatabaseName(runId);
  const db = createDatabase(localMongoUri(name, config().mongoPort));
  await db.connect();
  try {
    await db.connection.db!.collection('unrelatedOwner').insertOne({ synthetic: 'keep' });
    await expect(
      createCapacityFixture(config(), randomBytes(32).toString('hex'), runId),
    ).rejects.toBeInstanceOf(CapacityFixtureError);
    expect(await db.connection.db!.collection('unrelatedOwner').countDocuments()).toBe(1);
  } finally {
    if (db.connection.name === name) await db.connection.dropDatabase();
    await db.close();
  }
});
it('requires the exact ownership nonce before dropping the generated fixture', async () => {
  const fixture = await createCapacityFixture(
    config(),
    randomBytes(32).toString('hex'),
    randomUUID(),
  );
  const owner = await fixture.database.connection.db!.collection('capacityOwner').findOne({});
  try {
    await fixture.database.connection
      .db!.collection('capacityOwner')
      .updateOne({ _id: owner!._id }, { $set: { nonce: 'changed-synthetic-nonce' } });
    await expect(fixture.cleanup()).rejects.toThrow('ownership not confirmed');
    await fixture.database.connect();
    expect(await fixture.database.connection.db!.collection('users').countDocuments()).toBe(3);
  } finally {
    if (!fixture.database.isConnected()) await fixture.database.connect();
    await fixture.database.connection
      .db!.collection('capacityOwner')
      .updateOne({ _id: owner!._id }, { $set: { nonce: owner!.nonce } });
    expect(await fixture.cleanup()).toBe(true);
    expect(await fixture.cleanup()).toBe(true);
  }
});
it('honours cancellation before creating any database', async () => {
  const abort = new AbortController();
  abort.abort();
  await expect(
    createCapacityFixture(config(), randomBytes(32).toString('hex'), randomUUID(), abort.signal),
  ).rejects.toMatchObject({ stage: 'CONNECT', cleanupConfirmed: true });
});
