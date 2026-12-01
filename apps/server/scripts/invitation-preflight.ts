// Operator invoked only. Startup calls the read-only service preflight, never this script.
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { isDeepStrictEqual } from 'node:util';
import { createDatabase } from '../src/lib/database.js';
import { preflightIndexes } from '../src/lib/database-preflight.js';
import {
  workspaceCollectionValidators,
  workspaceIndexRequirements,
} from '../src/workspaces/workspace-models.js';
import { invitationKeys } from '../src/workspaces/invitation-crypto.js';
const mode = process.argv[2] ?? 'check';
if (!['check', 'apply'].includes(mode)) throw new Error('Use check or apply');
const uri = process.env['MONGO_URI'];
if (!uri) throw new Error('MONGO_URI must be supplied by the operator environment.');
const database = createDatabase(uri);
try {
  const keys = invitationKeys(process.env);
  await database.connect();
  const db = database.connection.db!;
  const info = await db
    .listCollections({ name: 'invitations' }, { nameOnly: false })
    .maxTimeMS(5000)
    .next();
  if (!info || info.type !== 'collection')
    throw new Error('Existing invitations collection required');
  const wanted = workspaceCollectionValidators.invitations;
  const previous = structuredClone(wanted);
  delete (previous.$jsonSchema.properties as Record<string, unknown>)['receipt'];
  if (
    !isDeepStrictEqual(info.options?.validator, wanted) &&
    !isDeepStrictEqual(info.options?.validator, previous)
  )
    throw new Error('Unreviewed baseline');
  if (
    await db
      .collection('invitations')
      .findOne({ $nor: [wanted] }, { projection: { _id: 1 }, maxTimeMS: 5000 })
  )
    throw new Error('Invalid existing documents');
  if (
    keys &&
    (await db
      .collection('invitations')
      .findOne(
        { 'encryptedToken.keyId': { $nin: [...keys.keys.keys()] } },
        { projection: { _id: 1 }, maxTimeMS: 5000 },
      ))
  )
    throw new Error('Retain keys referenced by existing invitations');
  const indexes = workspaceIndexRequirements.filter((item) => item.collection === 'invitations');
  const before = await preflightIndexes(database.connection, indexes);
  const validatorReady =
    isDeepStrictEqual(info.options?.validator, wanted) &&
    info.options?.validationLevel === 'strict' &&
    info.options?.validationAction !== 'warn';
  stdout.write(
    `Invitation indexes: ${before.ready ? 'ready' : 'not ready'}; validator: ${validatorReady ? 'ready' : 'not ready'}; keys: ${keys ? 'configured' : 'not configured'}.\n`,
  );
  if (mode === 'apply') {
    const prompt = createInterface({ input: stdin, output: stdout });
    let answer: string;
    try {
      answer = await prompt.question(
        'Apply reviewed Invitation receipt validator and two existing index definitions only? Type APPLY: ',
      );
    } finally {
      prompt.close();
    }
    if (answer !== 'APPLY') throw new Error('Cancelled');
    for (const { key, name, unique } of indexes)
      await db
        .collection('invitations')
        .createIndex(key, { name, ...(unique !== undefined && { unique }), maxTimeMS: 30000 });
    await db.command({
      collMod: 'invitations',
      validator: wanted,
      validationAction: 'error',
      validationLevel: 'strict',
      maxTimeMS: 5000,
    });
    const updated = await db
      .listCollections({ name: 'invitations' }, { nameOnly: false })
      .maxTimeMS(5000)
      .next();
    if (
      !isDeepStrictEqual(updated?.options?.validator, wanted) ||
      !(await preflightIndexes(database.connection, indexes)).ready
    )
      throw new Error('Read-back unconfirmed');
    stdout.write(
      'Invitation schema/indexes verified. No token/data changed. Restart reviewed build with stable keys.\n',
    );
  } else if (!before.ready || !validatorReady || !keys) process.exitCode = 1;
} catch {
  process.stderr.write(
    'Invitation preflight/provisioning failed. Check environment, existing schema/data and retained keys. Raw errors/URI/secrets are not printed.\n',
  );
  process.exitCode = 1;
} finally {
  await database.close();
}
