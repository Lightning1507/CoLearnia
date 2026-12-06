import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  closeDatabase,
  disposeFixtures,
  initializeDatabase,
  setup,
} from '../../apps/server/test/main-auth-media-harness.js';
import { chromium } from './chromium.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

it('runs random preview/edit/start, member return/rejoin, host help and expiry through the actual app RoomShell', async () => {
  let offset = 0;
  const origin = 'http://127.0.0.1:5298';
  const f = await setup({
    productionRuntime: true,
    text: true,
    localDirectMedia: true,
    origin,
    now: () => Date.now() + offset,
  });
  const accounts = [f.host, await f.signUp('Bình Activity'), await f.signUp('Chi Activity')];
  await f.member(accounts[1]!);
  await f.member(accounts[2]!);
  const require = createRequire(resolve('apps/web/package.json'));
  const vite = spawn(
    process.execPath,
    [
      join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      '5298',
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
  const pages: Awaited<ReturnType<Awaited<ReturnType<typeof chromium>>['page']>>[] = [];
  const evaluate = <T>(index: number, expression: string) => pages[index]!.evaluate<T>(expression);
  let lastAction = 'join';
  const click = async (index: number, text: string) => {
    lastAction = `${index}: ${text}`;
    await vi.waitFor(
      async () =>
        expect(
          await evaluate(
            index,
            `Boolean([...document.querySelectorAll('button')].find(b => (b.textContent.trim() === ${JSON.stringify(text)} || b.getAttribute('aria-label') === ${JSON.stringify(text)}) && !b.disabled && b.getClientRects().length > 0))`,
          ),
          `Button not ready: ${index}: ${text}; protocol=${JSON.stringify(pages[index]!.protocolDiagnostics())}; page=${await evaluate<string>(index, 'document.body.innerText')}`,
        ).toBe(true),
      { timeout: 10_000 },
    );
    return evaluate(
      index,
      `(() => {
    const button = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)} || b.getAttribute('aria-label') === ${JSON.stringify(text)});
    if (!button || button.disabled) throw new Error('Button unavailable: ' + ${JSON.stringify(text)});
    button.click();
  })()`,
    );
  };
  const waitText = (index: number, text: string) =>
    vi.waitFor(
      async () =>
        expect(
          await evaluate<string>(index, 'document.body.innerText'),
          `after=${lastAction}; backend=${JSON.stringify(f.errors)}; protocol=${JSON.stringify(pages[index]!.protocolDiagnostics())}`,
        ).toContain(text),
      { timeout: 15_000 },
    );
  const change = (index: number, label: string, value: string) =>
    evaluate(
      index,
      `(() => {
    const element = [...document.querySelectorAll('label')].find(l => l.textContent.startsWith(${JSON.stringify(label)}))?.querySelector('input,select,textarea');
    if (!element || element.disabled) throw new Error('Field unavailable: ' + ${JSON.stringify(label)});
    const prototype = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  })()`,
    );
  try {
    await vi.waitFor(async () => expect((await fetch(origin)).status).toBe(200), {
      timeout: 15_000,
    });
    browsers.push(await chromium());
    browsers.push(await chromium());
    for (let i = 0; i < accounts.length; i++) {
      const page = await browsers[i === 0 ? 0 : 1]!.page(
        `${origin}/workspaces/${f.target.workspaceId}/channels/${f.target.channelId}/live`,
        accounts[i]!.cookie,
      );
      pages.push(page);
      await page.viewport(1280, 900);
      await waitText(i, 'Sẵn sàng tham gia?');
      await click(i, 'Tham gia cuộc họp');
      await vi.waitFor(
        async () =>
          expect(
            await evaluate(
              i,
              "document.querySelector('.activity-round-status')?.innerText.includes('Phòng chung') ?? false",
            ),
          ).toBe(true),
        { timeout: 15_000 },
      );
    }
    // Exercise the cross-scope LIVE picker through a real DISCUSSION first.
    await click(1, 'Người tham gia');
    await vi.waitFor(
      async () =>
        expect(
          await evaluate(
            1,
            "document.querySelectorAll('.discussion-controls input[type=checkbox]:not(:disabled)').length",
          ),
        ).toBe(2),
      { timeout: 10_000 },
    );
    await evaluate(1, "document.querySelector('.discussion-controls summary').click()");
    await change(1, 'Tên nhóm', 'Trao đổi trước hoạt động');
    await change(1, 'Mục đích', 'Chuẩn bị bài');
    await evaluate(
      1,
      "[...document.querySelectorAll('.discussion-controls input[type=checkbox]')].forEach(input => { if (!input.checked) input.click(); })",
    );
    await click(1, 'Tạo nhóm thảo luận');
    await vi.waitFor(
      async () =>
        expect(
          await evaluate(
            1,
            "[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Vào nhóm Trao đổi trước hoạt động')",
          ),
        ).toBe(true),
      { timeout: 10_000 },
    );
    await evaluate(
      1,
      "if (!document.querySelector('.discussion-controls').open) document.querySelector('.discussion-controls summary').click()",
    );
    await click(1, 'Vào nhóm Trao đổi trước hoạt động');
    await waitText(1, 'Thảo luận: Trao đổi trước hoạt động');
    // Respect the production proof-issue budget (4/user/minute). This UI
    // journey exercises five audience bindings; it is not a burst-admission
    // test. Do not increase the server limits to make the scenario pass.
    await new Promise((done) => setTimeout(done, 61_000));
    await click(0, 'Người tham gia');
    await waitText(0, 'Hoạt động nhóm');
    await vi.waitFor(
      async () =>
        expect(await evaluate(0, "Boolean(document.querySelector('.activity-draft'))")).toBe(true),
      { timeout: 10_000 },
    );
    await change(0, 'Cách phân nhóm', 'RANDOM');
    await change(0, 'Số nhóm', '2');
    await change(0, 'Thời lượng chung', '1');
    await click(0, 'Tạo bản xem trước ngẫu nhiên');
    await waitText(0, 'Bản xem trước đã lưu · 1 phút');
    expect(
      await evaluate(
        0,
        'document.querySelectorAll(\'[aria-label="Bản xem trước đã lưu"] li\').length',
      ),
    ).toBe(2);
    // Canonical random preview becomes a manual editor after read-back.
    await change(0, 'Tên nhóm 1', 'Nhóm bài A');
    await click(0, 'Lưu bản chuẩn bị');
    await waitText(0, 'Nhóm bài A');
    await vi.waitFor(
      async () =>
        expect(
          await evaluate(
            0,
            "[...document.querySelectorAll('button')].find(b=>b.textContent==='Bắt đầu hoạt động')?.disabled",
          ),
        ).toBe(false),
      { timeout: 10_000 },
    );
    await click(0, 'Bắt đầu hoạt động');
    await evaluate(
      0,
      "document.querySelector('[aria-label=\"Xác nhận bắt đầu hoạt động\"]').scrollIntoView({ block: 'center' })",
    );
    if (process.env.COLEARNIA_UI_SCREENSHOT)
      await writeFile(
        process.env.COLEARNIA_UI_SCREENSHOT,
        Buffer.from(await pages[0]!.screenshot(), 'base64'),
      );
    await click(0, 'Xác nhận bắt đầu hoạt động');
    for (let i = 0; i < 3; i++) await waitText(i, 'Hạn máy chủ:');
    const deadlines = await Promise.all(
      pages.map((_, i) =>
        evaluate<string>(i, "document.querySelector('.activity-round-status time').dateTime"),
      ),
    );
    expect(new Set(deadlines).size).toBe(1);
    await waitText(1, 'Về MAIN sẽ pause mic');
    await click(1, 'Về phòng chung');
    await vi.waitFor(
      async () =>
        expect(
          await evaluate<string>(1, "document.querySelector('.activity-round-status').innerText"),
        ).toContain('Vào lại'),
      { timeout: 10_000 },
    );
    const rejoin = await evaluate<string>(
      1,
      "[...document.querySelectorAll('.activity-round-status button')].find(b=>b.textContent.startsWith('Vào lại')).textContent",
    );
    expect(
      await evaluate(1, "document.querySelectorAll('.activity-round-status button').length"),
    ).toBe(1);
    await click(1, rejoin);
    await waitText(1, 'Về MAIN sẽ pause mic');
    const help = await evaluate<string[]>(
      0,
      "[...document.querySelectorAll('.activity-controls button')].filter(b=>b.textContent.startsWith('Hỗ trợ ')).map(b=>b.textContent)",
    );
    expect(help).toHaveLength(2);
    await click(0, help[0]!);
    await waitText(0, 'Rời hỗ trợ về phòng chung');
    await click(0, help[1]!);
    await vi.waitFor(
      async () =>
        expect(
          await evaluate<string>(0, "document.querySelector('.activity-round-status').innerText"),
        ).toContain(help[1]!.replace('Hỗ trợ ', '')),
      { timeout: 10_000 },
    );
    await click(0, 'Rời hỗ trợ về phòng chung');
    await vi.waitFor(
      async () =>
        expect(
          await evaluate<string>(0, "document.querySelector('.activity-round-status').innerText"),
        ).not.toContain('Rời hỗ trợ'),
      { timeout: 10_000 },
    );
    expect(await evaluate<string>(0, 'document.body.innerText')).not.toContain(
      'Kết thúc hoạt động',
    );
    await evaluate(0, "document.querySelector('.room-audio-controls summary').click()");
    await click(0, 'Bắt đầu thông báo');
    await waitText(0, 'Host đang thông báo');
    await click(0, 'Dừng thông báo');
    offset += 60_001;
    await f.registry.sweepExpired();
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(
        async () =>
          expect(
            await evaluate(
              i,
              `(() => {
              const header = document.querySelector('.activity-round-status');
              return { main: header?.innerText.includes('Phòng chung'), deadline: Boolean(header?.querySelector('time')) };
            })()`,
            ),
          ).toEqual({ main: true, deadline: false }),
        { timeout: 15_000 },
      );
    }
  } finally {
    await Promise.allSettled(browsers.map((browser) => browser.close()));
    vite.kill();
  }
});
