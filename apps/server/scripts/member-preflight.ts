// Explicit operator-run provisioning only. Never imported by application startup.
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { createDatabase } from '../src/lib/database.js';
import { preflightIndexes } from '../src/lib/database-preflight.js';
import {
  workspaceCollectionValidators,
  workspaceIndexRequirements,
} from '../src/workspaces/workspace-models.js';
const mode = process.argv[2] ?? 'check';
if (!['check', 'apply'].includes(mode)) throw new Error('Use check or apply');
const uri = process.env['MONGO_URI'];
if (!uri) throw new Error('MONGO_URI must be supplied by the operator environment.');
const database = createDatabase(uri);
try {
  await database.connect();
  const db = database.connection.db!;
  const info = await db
    .listCollections({ name: 'memberships' }, { nameOnly: false })
    .maxTimeMS(5000)
    .next();
  if (!info || info.type !== 'collection')
    throw new Error(
      'Existing memberships collection required; no database is created by this command.',
    );
  const wanted = workspaceCollectionValidators.memberships;
  // Explicitly recognize the exact historical baselines; never overwrite a custom validator.
  const beforeJoin = structuredClone(wanted);
  delete (beforeJoin.$and[0]!.$jsonSchema!.properties as Record<string, unknown>)['joinReceipt'];
  const beforeMember = structuredClone(beforeJoin);
  delete (beforeMember.$and[0]!.$jsonSchema!.properties as Record<string, unknown>)[
    'memberOperation'
  ];
  if (
    info.options?.validator &&
    Object.keys(info.options.validator).length &&
    ![wanted, beforeJoin, beforeMember].some((value) =>
      isDeepStrictEqual(info.options!.validator, value),
    )
  )
    throw new Error(
      'Existing validator differs from reviewed baseline; review it manually, do not overwrite.',
    );
  const invalid = await db
    .collection('memberships')
    .findOne(
      { $nor: [wanted as Record<string, unknown>] },
      { projection: { _id: 1 }, maxTimeMS: 5000 },
    );
  if (invalid)
    throw new Error(
      'Existing membership data does not satisfy the reviewed validator; no data is changed.',
    );
  const indexes = workspaceIndexRequirements.filter((row) =>
    ['uq_member_operation', 'ix_member_pending'].includes(row.name),
  );
  const check = await preflightIndexes(database.connection, indexes);
  const validatorReady =
    isDeepStrictEqual(info.options?.validator, wanted) &&
    info.options?.validationAction === 'error' &&
    info.options?.validationLevel === 'strict';
  stdout.write(
    `Database: ${database.connection.name}; member indexes: ${check.ready ? 'ready' : 'not ready'}; validator: ${validatorReady ? 'ready' : 'not ready'}.\n`,
  );
  if (mode === 'check' && (!check.ready || !validatorReady)) process.exitCode = 1;
  if (mode === 'apply') {
    const prompt = createInterface({ input: stdin, output: stdout });
    let answer: string;
    try {
      answer = await prompt.question(
        'Apply only reviewed membership validator +two indexes, without reset/seed? Type APPLY: ',
      );
    } finally {
      prompt.close();
    }
    if (answer !== 'APPLY') throw new Error('Cancelled; no writes.');
    for (const { key, name, unique, partialFilterExpression } of indexes)
      await db.collection('memberships').createIndex(key, {
        name,
        ...(unique !== undefined && { unique }),
        ...(partialFilterExpression && { partialFilterExpression }),
        maxTimeMS: 30000,
      });
    await db.command({
      collMod: 'memberships',
      validator: wanted,
      validationAction: 'error',
      validationLevel: 'strict',
      maxTimeMS: 5000,
    });
    if (!(await preflightIndexes(database.connection, indexes)).ready)
      throw new Error('Index read-back not confirmed.');
    const updated = await db
      .listCollections({ name: 'memberships' }, { nameOnly: false })
      .maxTimeMS(5000)
      .next();
    if (!isDeepStrictEqual(updated?.options?.validator, wanted))
      throw new Error('Validator read-back not confirmed.');
    stdout.write(
      'Member validator/indexes verified. Restart the reviewed build; no user data was reset or seeded.\n',
    );
  }
} catch {
  process.stderr.write(
    'Member preflight/provisioning did not complete. Verify mode, environment, rights, existing schema and data; raw DB errors/URI are intentionally not printed.\n',
  );
  process.exitCode = 1;
} finally {
  await database.close();
}
