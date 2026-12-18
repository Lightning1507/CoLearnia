import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { chromium } from './chromium.js';

it('anchors the meeting composer through pending ACK, confirmation and an unknown send result', async () => {
  const origin = 'http://127.0.0.1:5299';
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
    await vi.waitFor(async () => expect((await fetch(origin)).ok).toBe(true), { timeout: 15000 });
    browser = await chromium();
    for (const width of [1360, 390]) {
      const page = await browser.page(
        origin + '/test/browser/meeting-v3/index.html?role=host&holdChatAck=1',
        '',
        `window.fixtureErrors=[];addEventListener('error',event=>window.fixtureErrors.push(event.message));addEventListener('unhandledrejection',event=>window.fixtureErrors.push(String(event.reason?.stack??event.reason)));`,
      );
      await page.viewport(width, 844);
      await vi.waitFor(
        async () =>
          expect(
            await page.evaluate(`Boolean(document.querySelector('[aria-label="Chat cuộc họp"]'))`),
            await page.evaluate<string>(
              'JSON.stringify({body:document.body.innerText,errors:window.fixtureErrors})',
            ),
          ).toBe(true),
        { timeout: 10000 },
      );
      await page.evaluate(`document.querySelector('[aria-label="Chat cuộc họp"]').click()`);
      await vi.waitFor(async () =>
        expect(
          await page.evaluate(`Boolean(document.querySelector('.meeting-chat textarea'))`),
        ).toBe(true),
      );
      const geometry = () =>
        page.evaluate<{ top: number; height: number; fieldTop: number; fieldHeight: number }>(
          `(()=>{const form=document.querySelector('.meeting-chat-composer').getBoundingClientRect();const field=document.querySelector('.meeting-chat textarea').getBoundingClientRect();return {top:form.top,height:form.height,fieldTop:field.top,fieldHeight:field.height}})()`,
        );
      const initial = await geometry();
      const send = async () => {
        await page.evaluate(
          `(()=>{const field=document.querySelector('.meeting-chat textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'Kiểm vị trí ô soạn');field.dispatchEvent(new Event('input',{bubbles:true}));})()`,
        );
        await vi.waitFor(async () =>
          expect(await page.evaluate(`document.querySelector('.meeting-chat-send').disabled`)).toBe(
            false,
          ),
        );
        await page.evaluate(`document.querySelector('.meeting-chat-send').click()`);
        await vi.waitFor(async () =>
          expect(
            await page.evaluate(
              `Boolean(document.querySelector('.chat-pending-state.is-sending'))`,
            ),
          ).toBe(true),
        );
        expect(await geometry(), `pending ACK at ${width}px`).toEqual(initial);
      };
      await send();
      await page.evaluate(`window.settleMeetingChat(true)`);
      await vi.waitFor(async () =>
        expect(
          await page.evaluate(`Boolean(document.querySelector('.chat-pending-state.is-sending'))`),
        ).toBe(false),
      );
      expect(await geometry(), `confirmed ACK at ${width}px`).toEqual(initial);
      await send();
      await page.evaluate(`window.settleMeetingChat(false)`);
      await vi.waitFor(async () =>
        expect(
          await page.evaluate(
            `document.querySelector('.meeting-chat').textContent.includes('Chưa xác định kết quả gửi.')`,
          ),
        ).toBe(true),
      );
      expect(await geometry(), `unknown result at ${width}px`).toEqual(initial);
      expect(
        await page.evaluate(
          `document.querySelector('.meeting-chat-history').contains(document.querySelector('.meeting-chat-notice'))`,
        ),
      ).toBe(true);
    }
  } finally {
    await browser?.close();
    vite.kill();
  }
});
