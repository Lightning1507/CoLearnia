import { loadConfig } from '../src/config/env.js';
import {
  loadUploadConfig,
  preflightUpload,
  prepareUploadScratch,
} from '../src/files/upload-preflight.js';
import { createDatabase } from '../src/lib/database.js';
import { createR2Storage } from '../src/object-storage/r2-storage.js';
import { attachmentUploadIndexes, attachmentUploadValidator } from '../src/files/upload-model.js';

async function run() {
  if (process.argv.includes('--manifest')) {
    console.log(
      JSON.stringify(
        {
          collection: 'files',
          validator: attachmentUploadValidator,
          validationLevel: 'strict',
          validationAction: 'error',
          indexes: attachmentUploadIndexes,
        },
        null,
        2,
      ),
    );
    return;
  }
  const app = loadConfig();
  const config = loadUploadConfig(process.env, app.MONGO_MAX_POOL_SIZE);
  if (!app.SESSION_SECRET || !config) throw new Error('Upload configuration is incomplete');
  const database = createDatabase(app.MONGO_URI);
  const storage = createR2Storage(config.r2);
  try {
    await prepareUploadScratch(config.budget.scratchRoot, false);
    await database.connect();
    await preflightUpload(database, config, storage, AbortSignal.timeout(15_000));
    console.log('PASS: auth/Workspace/upload indexes, scratch and private R2 upload preflight.');
  } finally {
    storage.close();
    await database.close();
  }
}

run().catch(() => {
  console.error(
    'FAIL: upload preflight. Check server env names, auth and upload index manifests, private scratch and private R2 configuration.',
  );
  process.exitCode = 1;
});
