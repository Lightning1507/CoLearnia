import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { chromium } from './chromium.js';

const origin = 'http://127.0.0.1:5301';
let vite: ReturnType<typeof spawn>;
let browser: Awaited<ReturnType<typeof chromium>>;
type Page = Awaited<ReturnType<typeof browser.page>>;
const until = (p: Page, expression: string) =>
  vi.waitFor(async () => expect(await p.evaluate(expression), expression).toBe(true), {
    timeout: 10000,
  });
const click = async (p: Page, label: string) => {
  const selector = `button[aria-label=${JSON.stringify(label)}]`;
  await until(p, `Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  await p.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
};
const action = (p: Page, text: string) =>
  p.evaluate(
    `Array.from(document.querySelectorAll('.direct-picker button')).find(b=>b.textContent.trim()===${JSON.stringify(text)}).click()`,
  );
const search = (p: Page, value: string) =>
  p.evaluate(
    `(()=>{const field=document.querySelector('.direct-picker input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(value)});field.dispatchEvent(new Event('input',{bubbles:true}));})()`,
  );
const dialogText = (p: Page) =>
  p.evaluate<string>(`document.querySelector('.direct-picker').textContent`);
async function open(p: Page, width: number) {
  if (width < 800) await click(p, 'Mở danh sách kênh và trò chuyện');
  await click(p, 'Bắt đầu trò chuyện riêng');
  await until(p, `Boolean(document.querySelector('.direct-picker[open]'))`);
  await until(p, `document.activeElement===document.querySelector('.direct-picker input')`);
}
beforeAll(async () => {
  const require = createRequire(resolve('apps/web/package.json'));
  vite = spawn(
    process.execPath,
    [
      join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'),
      '--host',
      '127.0.0.1',
      '--port',
      '5301',
      '--strictPort',
    ],
    { cwd: resolve('apps/web'), windowsHide: true, stdio: 'ignore' },
  );
  await vi.waitFor(async () => expect((await fetch(origin)).ok).toBe(true), { timeout: 15000 });
  browser = await chromium();
});
afterAll(async () => {
  await browser?.close();
  vite?.kill();
});

it('centers the picker, keeps its header fixed, searches across loaded pages and opens once after confirmation in desktop/mobile light/dark', async () => {
  const backgrounds = new Set<string>();
  for (const width of [1360, 390]) {
    for (const theme of ['light', 'dark']) {
      const p = await browser.page(
        origin + '/test/browser/direct-picker/index.html',
        '',
        `localStorage.setItem('colearnia.workspace.theme',${JSON.stringify(theme)});`,
      );
      await p.viewport(width, 844);
      await open(p, width);
      await until(p, `document.querySelectorAll('.direct-picker-member').length===18`);
      const bounds = await p.evaluate<{
        dx: number;
        dy: number;
        left: number;
        right: number;
        top: number;
        bottom: number;
        pageWidth: number;
        bg: string;
        fg: string;
        inputHeight: number;
        rowHeight: number;
      }>(
        `(()=>{const d=document.querySelector('.direct-picker'),r=d.getBoundingClientRect(),s=getComputedStyle(d);return {dx:Math.abs(r.left+r.width/2-innerWidth/2),dy:Math.abs(r.top+r.height/2-innerHeight/2),left:r.left,right:r.right,top:r.top,bottom:r.bottom,pageWidth:document.documentElement.scrollWidth,bg:s.backgroundColor,fg:s.color,inputHeight:d.querySelector('input').getBoundingClientRect().height,rowHeight:d.querySelector('button.direct-picker-member').getBoundingClientRect().height}})()`,
      );
      expect(bounds.dx).toBeLessThanOrEqual(1);
      expect(bounds.dy).toBeLessThanOrEqual(1);
      expect(bounds.left).toBeGreaterThanOrEqual(15);
      expect(bounds.right).toBeLessThanOrEqual(width - 15);
      expect(bounds.top).toBeGreaterThanOrEqual(15);
      expect(bounds.bottom).toBeLessThanOrEqual(829);
      expect(bounds.pageWidth).toBeLessThanOrEqual(width);
      expect(bounds.fg).not.toBe(bounds.bg);
      backgrounds.add(bounds.bg);
      expect(bounds.inputHeight).toBeGreaterThanOrEqual(44);
      expect(bounds.rowHeight).toBeGreaterThanOrEqual(56);
      expect(await dialogText(p)).toContain('Tiếp tục trò chuyện');
      const headerTop = () =>
        p.evaluate<number>(
          `document.querySelector('.direct-picker-heading').getBoundingClientRect().top`,
        );
      const top = await headerTop();
      await p.evaluate(`document.querySelector('.direct-picker-results').scrollTop=10000`);
      expect(
        await p.evaluate<number>(`document.querySelector('.direct-picker-results').scrollTop`),
      ).toBeGreaterThan(0);
      expect(await headerTop()).toBe(top);
      await p.evaluate(`document.querySelector('.direct-picker-results').scrollTop=0`);
      await mkdir(resolve('test-results'), { recursive: true });
      await writeFile(
        resolve(`test-results/direct-picker-${width}-${theme}.png`),
        Buffer.from(await p.screenshot(), 'base64'),
      );
      await search(p, ' DANG anh ');
      await until(p, `document.querySelectorAll('.direct-picker-member').length===0`);
      expect(await dialogText(p)).toContain('Tải thêm để tìm tiếp');
      expect(await dialogText(p)).not.toContain('Không tìm thấy thành viên');
      // Native dialog tab containment, including reverse traversal.
      await p.evaluate(`document.querySelector('.direct-picker input').focus()`);
      for (const shift of [true, true, false, false]) {
        await p.pressTab(shift);
        expect(
          await p.evaluate(
            `document.activeElement===document.body || document.querySelector('.direct-picker').contains(document.activeElement)`,
          ),
        ).toBe(true);
      }
      await action(p, 'Xem thêm thành viên');
      await until(
        p,
        `document.querySelector('.direct-picker').textContent.includes('Chưa tải được thêm thành viên.')`,
      );
      expect(await dialogText(p)).not.toContain('Không tìm thấy thành viên');
      await action(p, 'Thử lại');
      await until(p, `document.querySelectorAll('.direct-picker-member').length===1`);
      expect(await dialogText(p)).toContain('Đặng Ánh');
      expect(await dialogText(p)).not.toContain('Xem thêm thành viên');
      await search(p, 'nobody-matches');
      await until(
        p,
        `document.querySelector('.direct-picker').textContent.includes('Không tìm thấy thành viên phù hợp')`,
      );
      await search(p, '');
      await until(p, `document.querySelectorAll('.direct-picker-member').length===19`);
      // Duplicate member at the page boundary is shown only once.
      await click(p, 'Nhắn tin cho Đặng Ánh');
      await until(p, `document.querySelector('.direct-picker').textContent.includes('Đang mở…')`);
      expect(await p.evaluate(`document.querySelector('.direct-picker').open`)).toBe(true);
      await click(p, 'Nhắn tin cho Đặng Ánh');
      expect(await p.evaluate<number>('window.directPickerFixture.openRequests.length')).toBe(1);
      expect(await p.evaluate('window.directPickerFixture.selected')).toBe('');
      await p.evaluate('window.directPickerFixture.completeOpen(true)');
      await until(
        p,
        `!document.querySelector('.direct-picker').open && Boolean(window.directPickerFixture.selected)`,
      );
    }
  }
  expect(backgrounds.size).toBe(2);
});

it('handles initial load/open errors, Escape focus return and ignores confirmation after closing', async () => {
  const p = await browser.page(
    origin + '/test/browser/direct-picker/index.html?initialError=1',
    '',
  );
  await p.viewport(1360, 844);
  await open(p, 1360);
  await until(
    p,
    `document.querySelector('.direct-picker').textContent.includes('Chưa tải được thành viên.')`,
  );
  await p.evaluate('window.directPickerFixture.failInitial=false');
  await action(p, 'Thử lại');
  await until(p, `document.querySelectorAll('.direct-picker-member').length===18`);
  await click(p, 'Nhắn tin cho Minh An');
  await p.evaluate('window.directPickerFixture.completeOpen(false)');
  await until(p, `Boolean(document.querySelector('.direct-picker [role=alert]'))`);
  expect(await p.evaluate('window.directPickerFixture.selected')).toBe('');
  await p.pressEscape();
  await until(p, `!document.querySelector('.direct-picker').open`);
  await until(p, `document.activeElement.getAttribute('aria-label')==='Bắt đầu trò chuyện riêng'`);
  await click(p, 'Bắt đầu trò chuyện riêng');
  await until(p, `document.querySelector('.direct-picker').open`);
  expect(await p.evaluate(`Boolean(document.querySelector('.direct-picker [role=alert]'))`)).toBe(
    false,
  );
  await click(p, 'Nhắn tin cho Minh An');
  await click(p, 'Đóng chọn người nhận');
  await until(p, `!document.querySelector('.direct-picker').open`);
  await p.evaluate('window.directPickerFixture.completeOpen(true)');
  expect(await p.evaluate('window.directPickerFixture.selected')).toBe('');
  const empty = await browser.page(origin + '/test/browser/direct-picker/index.html?empty=1', '');
  await empty.viewport(390, 844);
  await open(empty, 390);
  await until(
    empty,
    `document.querySelector('.direct-picker').textContent.includes('Chưa có thành viên khác')`,
  );
  await empty.pressEscape();
  await until(empty, `!document.querySelector('.direct-picker').open`);
  await until(
    empty,
    `document.activeElement.getAttribute('aria-label')==='Bắt đầu trò chuyện riêng'`,
  );
});

it('keeps open failures visible after scrolling to a recipient at the end of the list', async () => {
  for (const width of [1360, 390]) {
    for (const theme of ['light', 'dark']) {
      const p = await browser.page(
        origin + '/test/browser/direct-picker/index.html',
        '',
        `localStorage.setItem('colearnia.workspace.theme',${JSON.stringify(theme)});`,
      );
      await p.viewport(width, 844);
      await open(p, width);
      await until(p, `document.querySelectorAll('.direct-picker-member').length===18`);
      await p.evaluate(`document.querySelector('.direct-picker-results').scrollTop=10000`);
      expect(
        await p.evaluate<number>(`document.querySelector('.direct-picker-results').scrollTop`),
      ).toBeGreaterThan(0);
      await click(p, 'Nhắn tin cho Thành viên 17');
      await until(p, `window.directPickerFixture.openRequests.length===1`);
      await p.evaluate('window.directPickerFixture.completeOpen(false)');
      await until(p, `Boolean(document.querySelector('.direct-picker-notice'))`);
      const visibleError = () =>
        p.evaluate<boolean>(
          `(()=>{const dialog=document.querySelector('.direct-picker'),list=dialog.querySelector('.direct-picker-results'),alert=dialog.querySelector('.direct-picker-notice');if(!alert)return false;const r=alert.getBoundingClientRect(),d=dialog.getBoundingClientRect();return !list.contains(alert)&&r.top>=d.top&&r.bottom<=d.bottom&&r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth;})()`,
        );
      expect(
        await visibleError(),
        `${width}px ${theme}: error must be outside the scroll area and fully visible`,
      ).toBe(true);
      await p.evaluate(`document.querySelector('.direct-picker-results').scrollTop=10000`);
      expect(await visibleError()).toBe(true);
      if (width === 1360 && theme === 'light') {
        // A failed open remains unresolved until retry/close, beyond the old 3-second notice.
        await p.evaluate(`new Promise(resolve=>setTimeout(resolve,3200))`);
        expect(await visibleError()).toBe(true);
      }
      expect(await p.evaluate('window.directPickerFixture.selected')).toBe('');
      await click(p, 'Nhắn tin cho Thành viên 17');
      await until(p, `window.directPickerFixture.openRequests.length===2`);
      expect(await p.evaluate(`Boolean(document.querySelector('.direct-picker-notice'))`)).toBe(
        false,
      );
      await p.evaluate('window.directPickerFixture.completeOpen(true)');
      await until(
        p,
        `!document.querySelector('.direct-picker').open && Boolean(window.directPickerFixture.selected)`,
      );
    }
  }
});
