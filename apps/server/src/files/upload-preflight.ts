import { mkdir, opendir, lstat, unlink, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { Database } from '../lib/database.js';
import { preflightIndexes } from '../lib/database-preflight.js';
import { channelConversationIndex } from '../messaging/conversation.js';
import { loadR2Config } from '../object-storage/r2-config.js';
import { createR2Storage } from '../object-storage/r2-storage.js';
import { workspaceAccessIndexRequirements } from '../workspaces/access-service.js';
import { preflightWorkspaceCreation } from '../workspaces/create-workspace.js';
import { readUploadBudget } from './upload-config.js';
import {
  attachmentUploadIndexes,
  attachmentUploadValidator,
  channelUploadValidator,
} from './upload-model.js';
import { verifyPrivateUploadBucket } from './upload-privacy.js';

export function loadUploadConfig(input: NodeJS.ProcessEnv, poolSize: number) {
  if (input.ATTACHMENT_UPLOAD_ENABLED !== 'true') return undefined;
  const budget = readUploadBudget(input.ATTACHMENT_UPLOAD_BUDGET_JSON, poolSize);
  const privacyToken = input.R2_PRIVACY_API_TOKEN?.trim();
  if (!budget || !privacyToken || !input.R2_ACCOUNT_ID)
    throw new Error(
      'Attachment upload requires upload budget and R2 privacy preflight credentials',
    );
  return { budget, privacyToken, account: input.R2_ACCOUNT_ID, r2: loadR2Config(input) };
}

export async function prepareUploadScratch(path: string, reconcileCold: boolean) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0))
    throw new Error('Upload scratch must be a private directory');
  await access(path, constants.W_OK | constants.X_OK);
  if (!reconcileCold) return;
  const entries = await opendir(path);
  for await (const entry of entries) {
    if (/^upload-[a-f0-9]{24}$/.test(entry.name)) await unlink(join(path, entry.name));
  }
}

export async function preflightUpload(
  database: Database,
  config: NonNullable<ReturnType<typeof loadUploadConfig>>,
  storage: Pick<ReturnType<typeof createR2Storage>, 'checkBucket' | 'put' | 'readTo' | 'delete'>,
  signal: AbortSignal,
) {
  const { ready } = await preflightIndexes(database.connection, [
    ...workspaceAccessIndexRequirements,
    channelConversationIndex,
    ...attachmentUploadIndexes,
  ]);
  if (!ready) throw new Error('Upload DB preflight failed');
  if (!(await preflightWorkspaceCreation(database))) throw new Error('Workspace preflight failed');
  const db = database.connection.db!;
  const options = (
    await db
      .listCollections({ name: 'files' }, { nameOnly: false })
      .maxTimeMS(config.budget.queryMs)
      .next()
  )?.options;
  const validator = options?.validator as { $and?: unknown[] } | undefined;
  const matchesValidator = (required: typeof attachmentUploadValidator) =>
    isDeepStrictEqual(validator, required) ||
    (validator?.$and?.some((clause) => isDeepStrictEqual(clause, required)) ?? false);
  const direct = matchesValidator(attachmentUploadValidator);
  if (
    (!direct && !matchesValidator(channelUploadValidator)) ||
    (options?.validationAction ?? 'error') !== 'error' ||
    (options?.validationLevel ?? 'strict') !== 'strict'
  )
    throw new Error('Upload collection validator is missing or incompatible');
  const foreignBucket = await db.collection('files').findOne(
    {
      purpose: 'ATTACHMENT',
      uploadId: { $exists: true },
      storageBucket: { $ne: config.r2.bucket },
    },
    { projection: { _id: 1 }, timeoutMS: config.budget.queryMs },
  );
  if (foreignBucket) throw new Error('Existing uploads use another R2 bucket');
  await Promise.all([
    storage.checkBucket(signal),
    verifyPrivateUploadBucket(config.account, config.r2.bucket, config.privacyToken, signal),
  ]);
  const key = `attachment-preflight/${randomUUID()}`;
  const probe = Buffer.from('colearnia-upload-preflight');
  let bytes = 0;
  try {
    await storage.put(key, probe, probe.length, signal);
    await storage.readTo(
      key,
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          const matches = probe.subarray(bytes, bytes + chunk.length).equals(chunk);
          bytes += chunk.length;
          callback(matches ? null : new Error('Object probe returned unexpected data'));
        },
      }),
      signal,
    );
    if (bytes !== probe.length) throw new Error('Object probe length mismatch');
  } finally {
    await storage.delete(key);
  }
  return direct;
}
