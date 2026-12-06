// Explicit operator-run provisioning only. Never imported by application startup.
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { createDatabase } from '../src/lib/database.js';
import { preflightIndexes } from '../src/lib/database-preflight.js';
import {
  channelCollectionValidators,
  privateAccessIndexRequirements,
} from '../src/workspaces/channel-models.js';
const mode = process.argv[2] ?? 'check';
if (!['check', 'apply'].includes(mode)) throw new Error('Use check or apply');
const uri = process.env['MONGO_URI'];
if (!uri) throw new Error('MONGO_URI must be supplied by the operator environment.');
const database = createDatabase(uri);
try {
  await database.connect();
  const db = database.connection.db!;
  const info = await db
    .listCollections({ name: 'channelAccessGrants' }, { nameOnly: false })
    .maxTimeMS(5000)
    .next();
  if (!info || info.type !== 'collection')
    throw new Error(
      'Existing channelAccessGrants collection required; no database is created by this command.',
    );
  const wanted = channelCollectionValidators.channelAccessGrants;
  const previous = structuredClone(wanted);
  delete (previous.$jsonSchema.properties as Record<string, unknown>)['grantOperation'];
  if (
    info.options?.validator &&
    Object.keys(info.options.validator).length &&
    !isDeepStrictEqual(info.options.validator, wanted) &&
    !isDeepStrictEqual(info.options.validator, previous)
  )
    throw new Error(
      'Existing validator differs from reviewed baseline; review it manually, do not overwrite.',
    );
  const invalid = await db
    .collection('channelAccessGrants')
    .findOne(
      { $nor: [wanted as Record<string, unknown>] },
      { projection: { _id: 1 }, maxTimeMS: 5000 },
    );
  if (invalid)
    throw new Error(
      'Existing grant data does not satisfy the reviewed validator; no data is changed.',
    );
  const indexes = privateAccessIndexRequirements;
  const check = await preflightIndexes(database.connection, indexes);
  const validatorReady =
    isDeepStrictEqual(info.options?.validator, wanted) &&
    info.options?.validationAction !== 'warn' &&
    info.options?.validationLevel !== 'off';
  stdout.write(
    `Database: ${database.connection.name}; grant indexes: ${check.ready ? 'ready' : 'not ready'}; validator: ${validatorReady ? 'ready' : 'not ready'}.\n`,
  );
  if (mode === 'check' && (!check.ready || !validatorReady)) process.exitCode = 1;
  if (mode === 'apply') {
    const prompt = createInterface({ input: stdin, output: stdout });
    let answer: string;
    try {
      answer = await prompt.question(
        'Apply only reviewed grant validator +two indexes, without reset/seed? Type APPLY: ',
      );
    } finally {
      prompt.close();
    }
    if (answer !== 'APPLY') throw new Error('Cancelled; no writes.');
    for (const { key, name, unique, partialFilterExpression } of indexes)
      await db.collection('channelAccessGrants').createIndex(key, {
        name,
        ...(unique !== undefined && { unique }),
        ...(partialFilterExpression && { partialFilterExpression }),
        maxTimeMS: 30000,
      });
    await db.command({
      collMod: 'channelAccessGrants',
      validator: wanted,
      validationAction: 'error',
      validationLevel: 'strict',
      maxTimeMS: 5000,
    });
    if (!(await preflightIndexes(database.connection, indexes)).ready)
      throw new Error('Index read-back not confirmed.');
    const updated = await db
      .listCollections({ name: 'channelAccessGrants' }, { nameOnly: false })
      .maxTimeMS(5000)
      .next();
    if (!isDeepStrictEqual(updated?.options?.validator, wanted))
      throw new Error('Validator read-back not confirmed.');
    stdout.write(
      'PRIVATE grant validator/indexes verified. Restart the reviewed build; no user data was reset or seeded.\n',
    );
  }
} catch {
  process.stderr.write(
    'PRIVATE grant preflight/provisioning did not complete. Verify mode, environment, rights, existing schema and data; raw DB errors/URI are intentionally not printed.\n',
  );
  process.exitCode = 1;
} finally {
  await database.close();
}
