import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { mkdir, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  Membership,
} from '../../apps/server/test/main-auth-media-harness.js';
import { chromium } from './chromium.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);
it('opens the member picker, exchanges DIRECT messages across browsers and reopens the same conversation', async () => {
  const origin = 'http://127.0.0.1:5297';
  const scratchRoot = await mkdtemp(join(tmpdir(), 'colearnia-direct-upload-'));
  const cleanScratch = async () => {
    const inside =
      resolve(scratchRoot).startsWith(
        resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/'),
      ) && scratchRoot.includes('colearnia-direct-upload-');
    if (!inside) throw new Error('Unexpected upload scratch path');
    await rm(scratchRoot, { recursive: true, force: true });
  };
  const objects = new Map<string, Buffer>();
  const f = await setup({
    direct: true,
    text: true,
    members: true,
    origin,
    meetingImages: {
      scratchRoot,
      storage: {
        async put(key, stream) {
          const chunks: Buffer[] = [];
          for await (const chunk of stream) chunks.push(Buffer.from(chunk));
          objects.set(key, Buffer.concat(chunks));
        },
        async delete(key) {
          objects.delete(key);
        },
        async matchesAttachment() {
          return false;
        },
        async readTo(key, output) {
          output.end(objects.get(key));
        },
      },
    },
  });
  const peer = await f.signUp('Bạn nhận DM');
  await f.member(peer);
  const require = createRequire(resolve('apps/web/package.json'));
  const vite = spawn(
    process.execPath,
    [
      join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
      '--config',
      resolve('apps/web/vite.direct-test.config.ts'),
      '--host',
      '127.0.0.1',
      '--port',
      '5297',
      '--strictPort',
    ],
    {
      cwd: resolve('apps/web'),
      env: { ...process.env, PORT: new URL(f.baseUrl).port },
      windowsHide: true,
      stdio: 'ignore',
    },
  );
  const browsers: Awaited<ReturnType<typeof chromium>>[] = [];
  try {
    await vi.waitFor(async () => expect((await fetch(origin)).status).toBe(200), {
      timeout: 15_000,
    });
    browsers.push(await chromium());
    const a = await browsers[0]!.page(
      `${origin}/workspaces/${f.target.workspaceId}`,
      f.host.cookie,
    );
    const b = await browsers[0]!.page(`${origin}/workspaces/${f.target.workspaceId}`, peer.cookie);
    await a.viewport(1280, 900);
    await b.viewport(1280, 900);
    const wait = (p: typeof a, text: string) =>
      vi.waitFor(
        async () =>
          expect(
            await p.evaluate<string>(
              "document.body.innerText + (document.querySelector('vite-error-overlay')?.shadowRoot?.textContent ?? '') + ' URL:' + location.href",
            ),
          ).toContain(text),
        { timeout: 15_000 },
      );
    const click = async (p: typeof a, text: string) => {
      await vi.waitFor(
        async () =>
          expect(
            await p.evaluate<boolean>(
              `[...document.querySelectorAll('button')].some(b => (b.textContent.trim() === ${JSON.stringify(text)} || b.querySelector('.ws-truncate')?.textContent.trim() === ${JSON.stringify(text)} || b.getAttribute('aria-label') === ${JSON.stringify(text)}) && !b.disabled && b.getClientRects().length)`,
            ),
          ).toBe(true),
        { timeout: 12_000 },
      );
      await p.evaluate(
        `(() => { [...document.querySelectorAll('button')].find(b => (b.textContent.trim() === ${JSON.stringify(text)} || b.querySelector('.ws-truncate')?.textContent.trim() === ${JSON.stringify(text)} || b.getAttribute('aria-label') === ${JSON.stringify(text)}) && b.getClientRects().length).click(); })()`,
      );
    };
    const type = (p: typeof a, text: string) =>
      p.evaluate(
        `(() => { const input=document.querySelector('.direct-panel textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)}); input.dispatchEvent(new Event('input',{bubbles:true})); })()`,
      );
    await wait(a, 'Trò chuyện');
    await click(a, 'Bắt đầu trò chuyện riêng');
    await click(a, 'Nhắn tin cho Bạn nhận DM');
    expect((await fetch(origin + '/health/uploads')).status).toBe(404);
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<boolean>(
          "!document.querySelector('.direct-panel input[type=file]').disabled",
        ),
      ).toBe(true),
    );
    // Real DOM change -> XHR -> Vite proxy -> authenticated DIRECT upload service.
    await a.evaluate(
      `(() => { const el=document.querySelector('.direct-panel input[type=file]'); const dt=new DataTransfer(); dt.items.add(new File(['DIRECT upload through proxy'], 'direct-proxy.txt', {type:'text/plain'})); el.files=dt.files; el.dispatchEvent(new Event('change',{bubbles:true})); })()`,
    );
    await wait(a, 'direct-proxy.txt');
    await wait(a, 'Sẵn sàng gửi');
    expect(objects.size).toBe(1);
    const route = await a.evaluate<string>('location.pathname');
    expect(route).toContain('/direct/');
    await type(a, 'DM thử từ người gửi');
    await click(a, 'Gửi tin');
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<boolean>(
          "document.querySelector('.direct-panel')?.innerText.includes('Chưa nhận được xác nhận gửi.')",
        ),
      ).toBe(false),
    );
    await b.evaluate(`location.assign(${JSON.stringify(origin)}+${JSON.stringify(route)})`);
    await wait(b, 'DM thử từ người gửi');
    await wait(b, 'direct-proxy.txt');
    await type(b, 'DM trả lời');
    await click(b, 'Gửi tin');
    await wait(a, 'DM trả lời');
    const conversationId = route.split('/').at(-1)!;
    for (let n = 0; n < 31; n++) {
      await f.http
        .post(
          `/api/v1/workspaces/${f.target.workspaceId}/direct-conversations/${conversationId}/messages`,
        )
        .set('Cookie', f.host.cookie)
        .set('Origin', origin)
        .set('X-CSRF-Token', f.host.data.csrfToken)
        .send({ clientMessageId: randomUUID(), text: `Tin phân trang ${n}` })
        .expect(201);
    }
    await type(a, 'Nháp không chuyển sang đích khác');
    await a.evaluate(
      `location.assign(${JSON.stringify(origin + '/workspaces/' + f.target.workspaceId)})`,
    );
    await wait(a, 'Trò chuyện');
    await click(a, 'Bạn nhận DM');
    await wait(a, 'Tin phân trang 30');
    await click(a, 'Xem tin nhắn cũ');
    await wait(a, 'DM trả lời');
    expect(await a.evaluate<string>("document.querySelector('.direct-panel textarea').value")).toBe(
      '',
    );
    expect(await a.evaluate<string>('location.pathname')).toBe(route);
    for (const width of [1280, 390]) {
      await a.viewport(width, 844);
      for (const theme of ['light', 'dark']) {
        await a.evaluate(
          `localStorage.setItem('colearnia.workspace.theme',${JSON.stringify(theme)});window.dispatchEvent(new Event('colearnia-workspace-theme'));`,
        );
        expect(
          await a.evaluate<boolean>('document.documentElement.scrollWidth <= innerWidth + 1'),
        ).toBe(true);
        const colors = await a.evaluate<{ bg: string; fg: string }>(
          "(() => { const e=document.querySelector('.direct-panel'); const s=getComputedStyle(e); return {bg:getComputedStyle(document.querySelector('.ws-v8')).backgroundColor,fg:s.color}; })()",
        );
        expect(colors.fg).not.toBe(colors.bg);
        await mkdir(resolve('test-results'), { recursive: true });
        await writeFile(
          resolve(`test-results/direct-${width}-${theme}.png`),
          Buffer.from(await a.screenshot(), 'base64'),
        );
      }
    }
    expect(
      await a.evaluate<boolean>(
        "Object.entries(localStorage).some(([k,v])=>v.includes('DM thử từ người gửi')||v.includes('DM trả lời'))",
      ),
    ).toBe(false);
    const outsider = await f.signUp('Người thứ ba');
    await f.member(outsider);
    await Membership.updateOne(
      { workspaceId: f.target.workspaceId, userId: outsider.auth.userId },
      { $set: { role: 'ADMIN' } },
    );
    await f.http
      .get(
        `/api/v1/workspaces/${f.target.workspaceId}/direct-conversations/${conversationId}/messages`,
      )
      .set('Cookie', outsider.cookie)
      .expect(404);
    const membership = await Membership.findOne({
      workspaceId: f.target.workspaceId,
      userId: peer.auth.userId,
    }).orFail();
    await f.members!.mutate(f.host.auth, f.target.workspaceId, peer.auth.userId, {
      operationId: randomUUID(),
      expectedMembershipId: membership.id,
      expectedIncarnation: membership.incarnation,
      expectedRevision: membership.revision,
    });
    await vi.waitFor(
      async () =>
        expect(await a.evaluate<string>('document.body.innerText')).not.toContain('DM trả lời'),
      { timeout: 5000 },
    );
    expect(
      await a.evaluate<boolean>("document.querySelector('.direct-panel textarea') !== null"),
    ).toBe(false);
    // Restore only this isolated test membership to verify DIRECT history admission
    // after both memberships become valid; invitation acceptance is tested by M1.
    await Membership.updateOne(
      { _id: membership._id },
      {
        $set: {
          status: 'ACTIVE',
          incarnation: membership.incarnation + 1,
          revision: membership.revision + 2,
          removedAt: null,
        },
        $unset: { memberOperation: 1 },
      },
    );
    await a.evaluate('location.reload()');
    await wait(a, 'Tin phân trang 30');
    await click(a, 'Xem tin nhắn cũ');
    await wait(a, 'DM trả lời');
  } finally {
    for (const browser of browsers) await browser.close();
    vite.kill();
    await cleanScratch();
  }
});
