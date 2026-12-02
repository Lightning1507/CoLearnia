// Opt-in real browser fixture, disposable replica-set DB only. No application MONGO_URI.
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, it } from 'vitest';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  User,
} from './main-auth-media-harness.js';
import { hashPassword } from '../src/auth/password-hash.js';
const enabled = process.env.COLEARNIA_INVITATION_JOIN_BROWSER === '1';
beforeAll(async () => {
  if (enabled) await initializeDatabase();
});
afterAll(async () => {
  if (enabled) {
    await disposeFixtures();
    await closeDatabase();
  }
});
it.skipIf(!enabled)(
  'serves real auth/Workspace/Invitation APIs for manual browser validation',
  async () => {
    const f = await setup({
      productionRuntime: true,
      text: true,
      members: true,
      origin: 'http://127.0.0.1:5178',
      port: 3102,
      invitations: { activeKeyId: 'test', keys: new Map([['test', randomBytes(32)]]) },
    });
    await User.updateOne(
      { _id: f.host.auth.userId },
      {
        $set: {
          emailNormalized: 'scrum101-owner@example.test',
          passwordHash: await hashPassword('Test101Browser!2026'),
        },
      },
    );
    process.stdout.write(
      'SCRUM-101 browser fixture ready on 3102; synthetic account scrum101-owner@example.test; stop using /tmp/colearnia-scrum101-browser-stop.\n',
    );
    while (!existsSync('/tmp/colearnia-scrum101-browser-stop')) await delay(1000);
  },
  1_800_000,
);
