import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { chromium } from './chromium.js';

it('checks recording UI layout in real Chromium using explicit fixture ports, not recording/R2 evidence', async () => {
  const require = createRequire(resolve('apps/web/package.json'));
  const vite = spawn(
    process.execPath,
    [
      join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      '5297',
      '--strictPort',
    ],
    { cwd: resolve('apps/web'), windowsHide: true, stdio: 'ignore' },
  );
  let browser: Awaited<ReturnType<typeof chromium>> | undefined;
  try {
    await vi.waitFor(
      async () =>
        expect((await fetch('http://127.0.0.1:5297/test/browser/recording-controls/')).status).toBe(
          200,
        ),
      { timeout: 15_000 },
    );
    browser = await chromium();
    const page = await browser.page('http://127.0.0.1:5297/test/browser/recording-controls/', '');
    await page.viewport(1280, 900);
    const text = () => page.evaluate<string>('document.body.innerText');
    const wait = (value: string) =>
      vi.waitFor(async () => expect(await text()).toContain(value), { timeout: 10_000 });
    const click = (label: string) =>
      page.evaluate(
        `(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)});if(!b||b.disabled)throw Error('Unavailable UI control');b.click();})()`,
      );
    await wait('Bắt đầu ghi');
    await click('Bắt đầu ghi');
    await wait('Đang chuẩn bị ghi');
    expect(await text()).not.toContain('Đang ghi phòng chung');
    await click('Capture sẵn sàng (fixture)');
    await wait('Đang ghi phòng chung');
    await wait('sắp đủ 3 giờ');
    const check = () =>
      page.evaluate<{ overflow: boolean; stageHeight: number }>(
        `({overflow:document.documentElement.scrollWidth>innerWidth,stageHeight:document.querySelector('.live-room-body').getBoundingClientRect().height})`,
      );
    expect(await check()).toMatchObject({ overflow: false });
    expect((await check()).stageHeight).toBeGreaterThan(200);
    await writeFile(
      'docs/test-evidence/2026-12-11-scrum-124-ui-host.png',
      Buffer.from(await page.screenshot(), 'base64'),
    );
    await click('Xem bản ghi');
    await wait('Fixture chỉ kiểm bố cục panel');
    await click('Đổi theme');
    await page.viewport(390, 844);
    await click('Đổi vai trò (fixture)');
    await vi.waitFor(async () => expect(await text()).not.toContain('Dừng và lưu bản ghi'));
    expect(await text()).toContain('Đang ghi phòng chung');
    expect(await check()).toMatchObject({ overflow: false });
    await writeFile(
      'docs/test-evidence/2026-12-11-scrum-124-ui-member-mobile.png',
      Buffer.from(await page.screenshot(), 'base64'),
    );
  } finally {
    await browser?.close();
    vite.kill();
  }
});
