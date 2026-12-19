import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { chromium } from './chromium.js';

it('checks recording header, dialog and library on desktop/mobile using explicit UI fixtures', async () => {
  const require = createRequire(resolve('apps/web/package.json'));
  const vite = spawn(
    process.execPath,
    [
      join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      '5299',
      '--strictPort',
    ],
    { cwd: resolve('apps/web'), windowsHide: true, stdio: 'ignore' },
  );
  let browser: Awaited<ReturnType<typeof chromium>> | undefined;
  try {
    await vi.waitFor(
      async () =>
        expect((await fetch('http://127.0.0.1:5299/test/browser/recording-library/')).status).toBe(
          200,
        ),
      { timeout: 15_000 },
    );
    browser = await chromium();
    const page = await browser.page('http://127.0.0.1:5299/test/browser/recording-library/', '');
    const text = () => page.evaluate<string>('document.body.innerText');
    const click = (label: string) =>
      page.evaluate(
        `(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)});if(!b||b.disabled)throw Error('Unavailable fixture control');b.click()})()`,
      );
    const overflow = () =>
      page.evaluate<boolean>('document.documentElement.scrollWidth>innerWidth');
    await page.viewport(1440, 960);
    await vi.waitFor(async () => expect(await text()).toContain('Mở xem'), { timeout: 15_000 });
    expect(
      await page.evaluate<boolean>('!!document.querySelector(\'[data-testid="workspace-shell"]\')'),
    ).toBe(true);
    await click('Test ghi hình');
    await vi.waitFor(async () => expect(await text()).toContain('Phòng họp fixture'));
    await click('Bản ghi · Test ghi hình');
    await vi.waitFor(async () => expect(await text()).toContain('Mở xem'));
    expect(
      await page.evaluate<string>(
        "document.querySelector('nav button[aria-current=page]').getAttribute('aria-label')",
      ),
    ).toContain('Kênh bản ghi');
    expect(await overflow()).toBe(false);
    const gallery = () =>
      page.evaluate<{ width: number; firstTop: number; secondTop: number }>(
        '(()=>{const cards=[...document.querySelectorAll(\'ul[aria-label="Video đã lưu"] > li\')].map(e=>e.getBoundingClientRect());return {width:cards[0].width,firstTop:cards[0].top,secondTop:cards[1].top}})()',
      );
    expect((await gallery()).width).toBeLessThan(500);
    expect((await gallery()).secondTop).toBe((await gallery()).firstTop);
    expect(await page.evaluate<string>("document.querySelector('li a').target")).toBe('');
    await writeFile(
      'docs/test-evidence/2026-12-19-recording-library-desktop.png',
      Buffer.from(await page.screenshot(), 'base64'),
    );
    await page.evaluate("document.querySelector('li a').click()");
    await vi.waitFor(async () =>
      expect(
        await page.evaluate<boolean>(
          '!!document.querySelector(\'a[aria-label="Tất cả bản ghi"]\')',
        ),
      ).toBe(true),
    );
    expect(
      await page.evaluate<boolean>('!!document.querySelector(\'[data-testid="workspace-shell"]\')'),
    ).toBe(true);
    await page.evaluate('document.querySelector(\'a[aria-label="Tất cả bản ghi"]\').click()');
    await vi.waitFor(async () => expect(await text()).toContain('Video đã lưu'));
    await click('Mở điều khiển');
    await page.pressTab();
    expect(
      await page.evaluate<boolean>(
        "document.querySelector('dialog').contains(document.activeElement)",
      ),
    ).toBe(true);
    await writeFile(
      'docs/test-evidence/2026-12-19-recording-dialog-desktop.png',
      Buffer.from(await page.screenshot(), 'base64'),
    );
    await page.pressEscape();
    await page.viewport(390, 844);
    await vi.waitFor(async () =>
      expect(
        await page.evaluate<boolean>(
          '!!document.querySelector(\'button[aria-label="Mở danh sách kênh và trò chuyện"]\')',
        ),
      ).toBe(true),
    );
    await page.evaluate(
      'document.querySelector(\'button[aria-label="Mở danh sách kênh và trò chuyện"]\').click()',
    );
    await click('Bản ghi · Test ghi hình');
    expect((await gallery()).secondTop).toBeGreaterThan((await gallery()).firstTop);
    expect(await overflow()).toBe(false);
    await writeFile(
      'docs/test-evidence/2026-12-19-recording-library-mobile.png',
      Buffer.from(await page.screenshot(), 'base64'),
    );
    await click('Đổi host (fixture)');
    await vi.waitFor(async () => expect(await text()).not.toContain('Dừng ghi'));
    await click('Đổi host (fixture)');
    await click('Dừng ghi');
    await vi.waitFor(async () => expect(await text()).toContain('Đang xử lý'));
    expect(await text()).not.toContain('Dừng ghi');
    expect(await overflow()).toBe(false);
    await click('Hoàn tất (fixture)');
    await vi.waitFor(async () => expect(await text()).toContain('Đã lưu bản ghi'));
    await vi.waitFor(async () => expect(await text()).not.toContain('Đã lưu bản ghi'), {
      timeout: 5000,
    });
  } finally {
    await browser?.close();
    vite.kill();
  }
});
