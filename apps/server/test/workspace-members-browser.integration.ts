// Manual browser fixture. Disposable test database only; never uses application MONGO_URI.
import { existsSync } from 'node:fs';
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
const enabled = process.env.COLEARNIA_MEMBER_BROWSER === '1';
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
  'serves the real app APIs for manual member UI verification',
  async () => {
    const fixture = await setup({
      productionRuntime: true,
      text: true,
      members: true,
      origin: 'http://127.0.0.1:5178',
      port: 3102,
    });
    // Synthetic throwaway account/password, never real user credentials.
    await User.updateOne(
      { _id: fixture.host.auth.userId },
      {
        $set: {
          emailNormalized: 'scrum102-owner@example.test',
          passwordHash: await hashPassword('Test102Browser!2026'),
        },
      },
    );
    for (const name of [
      'An — Thành viên thử',
      'Bình — Tên thành viên dài để kiểm bố cục',
      'Chi — Thành viên thử',
    ])
      await fixture.member(await fixture.signUp(name));
    process.stdout.write(
      'Browser test API ready at 127.0.0.1:3102; synthetic owner scrum102-owner@example.test. Stop with /tmp/colearnia-scrum102-browser-stop.\n',
    );
    while (!existsSync('/tmp/colearnia-scrum102-browser-stop')) await delay(1000);
  },
  1_800_000,
);
