// Opt-in manual browser fixture; isolated UUID database, never application MONGO_URI.
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, it } from 'vitest';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  User,
} from './main-auth-media-harness.js';
import { hashPassword } from '../src/auth/password-hash.js';
const enabled = process.env.COLEARNIA_PRIVATE_BROWSER === '1';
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
  'serves PRIVATE management through real APIs for browser verification',
  async () => {
    const f = await setup({
      productionRuntime: true,
      text: true,
      members: true,
      privateAccess: true,
      origin: 'http://127.0.0.1:5182',
      port: 3107,
    });
    await User.updateOne(
      { _id: f.host.auth.userId },
      {
        $set: {
          emailNormalized: 'scrum103-owner@example.test',
          passwordHash: await hashPassword('Test103Browser!2026'),
        },
      },
    );
    for (const name of ['An — Thành viên thử', 'Bình — Tên dài để kiểm bố cục quyền PRIVATE'])
      await f.member(await f.signUp(name));
    const channel = await f.http
      .post(`/api/v1/workspaces/${f.target.workspaceId}/channels`)
      .set('Origin', 'http://127.0.0.1:5182')
      .set('Cookie', f.host.cookie)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send({
        requestId: randomUUID(),
        name: 'nhóm-học-riêng',
        type: 'TEXT',
        accessMode: 'PRIVATE',
      })
      .expect(201);
    process.stdout.write(
      `PRIVATE browser fixture: API 3107 /web 5182; Workspace ${f.target.workspaceId}; channel ${channel.body.data.id}; synthetic owner scrum103-owner@example.test. Stop: /tmp/colearnia-scrum103-browser-stop.\n`,
    );
    while (!existsSync('/tmp/colearnia-scrum103-browser-stop')) await delay(1000);
  },
  1_800_000,
);
