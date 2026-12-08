import { lstat } from 'node:fs/promises';
import { createDatabase } from '../src/lib/database.js';
import { preflightIndexes } from '../src/lib/database-preflight.js';
import { recordingIndexes } from '../src/recording/recording-model.js';
import { recordingFinalizationIndex } from '../src/recording/recording-finalization-worker.js';
import { recordingRuntimeConfigSchema } from '../src/recording/recording-admission.js';
import { preflightRecordingHelper } from '../src/recording/recording-helper.js';
import { hasRecordingDiskBudget } from '../src/recording/recording-writer.js';

const indexes = [...recordingIndexes, recordingFinalizationIndex];
if (process.argv.includes('--print-indexes')) {
  console.log(JSON.stringify(indexes, null, 2));
} else {
  const database = process.env.MONGO_URI ? createDatabase(process.env.MONGO_URI) : undefined;
  try {
    if (!database || process.platform !== 'linux') throw new Error();
    const config = recordingRuntimeConfigSchema.parse(
      JSON.parse(process.env.RECORDING_RUNTIME_CONFIG_JSON ?? 'null'),
    );
    const root = process.env.RECORDING_SCRATCH_ROOT;
    if (!root) throw new Error();
    const info = await lstat(root);
    if (!info.isDirectory() || (info.mode & 0o077) !== 0) throw new Error();
    await database.connect();
    const ready =
      (await preflightIndexes(database.connection, indexes)).ready &&
      (await hasRecordingDiskBudget(root, config.reservedBytes));
    await preflightRecordingHelper(config.pythonPath, config.helperPath);
    console.log(JSON.stringify({ indexesAndDisk: ready, helper: true, r2VerifiedHere: false }));
    if (!ready) process.exitCode = 1;
  } catch {
    console.error(
      'Recording preflight failed. Check reviewed config, Linux helper, private scratch and indexes.',
    );
    process.exitCode = 1;
  } finally {
    await database?.close();
  }
}
