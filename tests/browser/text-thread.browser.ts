import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve, relative } from 'node:path';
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
it('uses TEXT root/reply UI across isolated browsers, uploads files and drops PRIVATE thread on revoke', async () => {
  const origin = 'http://127.0.0.1:5298';
  const scratch = await mkdtemp(join(tmpdir(), 'colearnia-thread-upload-'));
  const cleanup = async () => {
    const inside = relative(resolve(tmpdir()), resolve(scratch));
    if (inside.startsWith('..') || !inside.startsWith('colearnia-thread-upload-'))
      throw new Error('Unexpected scratch path');
    await rm(scratch, { recursive: true, force: true });
  };
  const objects = new Map<string, Buffer>();
  let downloads = 0;
  const f = await setup({
    direct: true,
    text: true,
    members: true,
    privateAccess: true,
    origin,
    meetingImages: {
      scratchRoot: scratch,
      storage: {
        async put(key, stream) {
          const parts: Buffer[] = [];
          for await (const part of stream) parts.push(Buffer.from(part));
          objects.set(key, Buffer.concat(parts));
        },
        async delete(key) {
          objects.delete(key);
        },
        async matchesAttachment() {
          return false;
        },
        async readTo(key, out) {
          downloads++;
          out.end(objects.get(key));
        },
      },
    },
  });
  const peer = await f.signUp('Bạn đọc thread');
  const membership = await f.member(peer);
  const post = (url: string, account = f.host) =>
    f.http
      .post(url)
      .set('Cookie', account.cookie)
      .set('Origin', origin)
      .set('X-CSRF-Token', account.data.csrfToken);
  const ws = '/api/v1/workspaces/' + f.target.workspaceId;
  const channel = (
    await post(ws + '/channels')
      .send({ name: 'Thread test', type: 'TEXT', accessMode: 'PRIVATE', requestId: randomUUID() })
      .expect(201)
  ).body.data;
  const ownerMembership = (await Membership.findOne({
    workspaceId: f.target.workspaceId,
    userId: f.host.auth.userId,
  }))!;
  const mutateAccess = (method: 'put' | 'delete', revision: number, target = membership) =>
    f.http[method](ws + '/channels/' + channel.id + '/access-grants/' + membership.id)
      .set('Cookie', f.host.cookie)
      .set('Origin', origin)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send({
        operationId: randomUUID(),
        expectedIncarnation: target.incarnation,
        expectedMembershipRevision: target.revision,
        expectedChannelRevision: revision,
      });
  function accessUrlFor(id: string) {
    return ws + '/channels/' + channel.id + '/access-grants/' + id;
  }
  await f.http
    .put(accessUrlFor(ownerMembership.id))
    .set('Cookie', f.host.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', f.host.data.csrfToken)
    .send({
      operationId: randomUUID(),
      expectedIncarnation: ownerMembership.incarnation,
      expectedMembershipRevision: ownerMembership.revision,
      expectedChannelRevision: 0,
    })
    .expect(200);
  await mutateAccess('put', 1).expect(200);
  const messages = '/api/v1/channels/' + channel.id + '/messages';
  const first = (
    await post(messages)
      .send({ clientMessageId: randomUUID(), text: 'Câu hỏi thứ nhất' })
      .expect(201)
  ).body.data.message;
  const second = (
    await post(messages)
      .send({ clientMessageId: randomUUID(), text: 'Câu hỏi thứ hai' })
      .expect(201)
  ).body.data.message;
  await f.http.get(messages).set('Cookie', f.host.cookie).expect(200);
  await f.http.get(messages).set('Cookie', peer.cookie).expect(200);
  await post('/api/v1/channels/' + channel.id + '/thread-reply-counts')
    .send({ rootMessageIds: [first.id, second.id] })
    .expect(200);
  const other = (
    await post(ws + '/channels')
      .send({ name: 'Kênh khác', type: 'TEXT', requestId: randomUUID() })
      .expect(201)
  ).body.data;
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
  let browser: Awaited<ReturnType<typeof chromium>> | undefined;
  const debugPages: Awaited<ReturnType<Awaited<ReturnType<typeof chromium>>['page']>>[] = [];
  try {
    await vi.waitFor(async () => expect((await fetch(origin)).status).toBe(200), {
      timeout: 15000,
    });
    browser = await chromium();
    const path = origin + '/workspaces/' + f.target.workspaceId + '/channels/' + channel.id;
    const probe = `window.__threadRequests=[];const originalFetch=window.fetch;window.fetch=async(...args)=>{const r=await originalFetch(...args);if(String(args[0]).includes('/channels/')){const v=await r.clone().json().catch(()=>null);window.__threadRequests.push({path:new URL(args[0],location.href).pathname,status:r.status,code:v?.error?.code,keys:Object.keys(v?.data??{}),mode:v?.data?.mode,scope:v?.data?.scope,counts:v?.data?.counts});if(window.__loseReplyAck&&r.status===201&&args[1]?.body&&JSON.parse(args[1].body).rootMessageId){window.__loseReplyAck=false;throw new TypeError('Test: reply ACK dropped after commit');}}return r;};`;
    const a = await browser.page(path, f.host.cookie, probe),
      b = await browser.page(path, peer.cookie, probe);
    debugPages.push(a, b);
    const wait = (p: typeof a, text: string, selector = 'body') =>
      vi.waitFor(
        async () =>
          expect(
            await p.evaluate<string>(
              `document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`,
            ),
          ).toContain(text),
        { timeout: 15000 },
      );
    const click = async (p: typeof a, label: string, selector = 'body') => {
      const expression = `[...document.querySelector(${JSON.stringify(selector)}).querySelectorAll('button')].find(b=>(b.textContent.trim()===${JSON.stringify(label)}||b.getAttribute('aria-label')===${JSON.stringify(label)})&&!b.disabled&&b.getClientRects().length)`;
      await vi.waitFor(
        async () => expect(await p.evaluate<boolean>(`Boolean(${expression})`)).toBe(true),
        { timeout: 12000 },
      );
      await p.evaluate(`(${expression}).click()`);
    };
    const type = (p: typeof a, text: string) =>
      p.evaluate(
        `(()=>{const e=document.querySelector('.text-thread-panel textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(text)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`,
      );
    await a.viewport(1360, 900);
    await b.viewport(1360, 900);
    try {
      await wait(a, 'Câu hỏi thứ nhất');
    } catch (error) {
      throw new Error(
        JSON.stringify({
          requests: await a.evaluate('window.__threadRequests'),
          socket: a.protocolDiagnostics(),
        }),
        { cause: error },
      );
    }
    try {
      await wait(b, 'Câu hỏi thứ nhất');
    } catch (error) {
      throw new Error(
        JSON.stringify({
          requests: await b.evaluate('window.__threadRequests'),
          socket: b.protocolDiagnostics(),
        }),
        { cause: error },
      );
    }
    await click(a, 'Trả lời trong thread: Câu hỏi thứ nhất');
    await click(b, 'Trả lời trong thread: Câu hỏi thứ nhất');
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<boolean>(
          "!document.querySelector('.text-thread-panel textarea').disabled",
        ),
      ).toBe(true),
    );
    await a.evaluate('window.__loseReplyAck=true');
    await type(a, 'Trả lời từ chủ phòng');
    const feedback = await a.evaluate<{ ms: number; count: number }>(`(async()=>{
      const start=performance.now();
      [...document.querySelectorAll('.text-thread-panel button')].find(b=>b.getAttribute('aria-label')==='Gửi tin'||b.textContent.trim()==='Gửi tin').click();
      await new Promise(requestAnimationFrame);
      window.__chatBubble=[...document.querySelectorAll('.text-thread-panel .text-message')].find(e=>e.textContent.includes('Trả lời từ chủ phòng'));
      return {ms:performance.now()-start,count:window.__chatBubble?1:0};
    })()`);
    expect(feedback.count).toBe(1);
    await mkdir(resolve('test-results'), { recursive: true });
    await writeFile(resolve('test-results/chat-feedback.json'), JSON.stringify(feedback));
    await wait(b, 'Trả lời từ chủ phòng', '.text-thread-panel');
    await wait(a, 'Trả lời từ chủ phòng', '.text-thread-panel');
    expect(await a.evaluate<boolean>('window.__loseReplyAck')).toBe(false);
    expect(
      await a.evaluate<boolean>(
        "window.__chatBubble === [...document.querySelectorAll('.text-thread-panel .text-message')].find(e=>e.textContent.includes('Trả lời từ chủ phòng'))",
      ),
    ).toBe(true);
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<number>(
          "[...document.querySelectorAll('.text-thread-panel .text-message p')].filter(e=>e.textContent==='Trả lời từ chủ phòng').length",
        ),
      ).toBe(1),
    );
    await type(b, 'Trả lời từ thành viên');
    await click(b, 'Gửi tin', '.text-thread-panel');
    await wait(a, 'Trả lời từ thành viên', '.text-thread-panel');
    await wait(a, '2 trả lời', '.text-channel-main');
    expect(
      await a.evaluate<string>(
        "document.querySelector('.text-channel-main > .text-chat').innerText",
      ),
    ).not.toContain('Trả lời từ thành viên');
    expect(
      await a.evaluate<number>(
        "document.querySelectorAll('.text-thread-panel .text-thread-open').length",
      ),
    ).toBe(0);
    expect((await fetch(origin + '/health/uploads')).status).toBe(404);
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<boolean>(
          "!document.querySelector('.text-thread-panel input[type=file]').disabled",
        ),
      ).toBe(true),
    );
    await a.evaluate(
      `(()=>{const e=document.querySelector('.text-thread-panel input[type=file]');const d=new DataTransfer();d.items.add(new File(['Nội dung tệp trả lời'],'thread.txt',{type:'text/plain'}));e.files=d.files;e.dispatchEvent(new Event('change',{bubbles:true}));})()`,
    );
    await vi.waitFor(() => expect(objects.size).toBe(1));
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<boolean>(
          "!document.querySelector('.text-thread-panel input[type=file]').disabled",
        ),
      ).toBe(true),
    );
    await a.evaluate(
      `(async()=>{const c=document.createElement('canvas');c.width=2;c.height=2;c.getContext('2d').fillRect(0,0,2,2);const blob=await new Promise(r=>c.toBlob(r,'image/png'));const d=new DataTransfer();d.items.add(new File([blob],'thread-image.png',{type:'image/png'}));const e=document.querySelector('.text-thread-panel input[type=file]');e.files=d.files;e.dispatchEvent(new Event('change',{bubbles:true}));})()`,
    );
    await vi.waitFor(() => expect(objects.size).toBe(2));
    await type(a, 'Trả lời kèm tệp');
    await click(a, 'Gửi tin', '.text-thread-panel');
    await wait(b, 'thread.txt', '.text-thread-panel');
    await wait(b, 'thread-image.png', '.text-thread-panel');
    await vi.waitFor(async () =>
      expect(
        await b.evaluate<boolean>(
          "[...document.querySelectorAll('.text-thread-panel .chat-image img')].some(img=>img.naturalWidth>0)",
        ),
      ).toBe(true),
    );
    const beforeDownload = downloads;
    await b.evaluate(
      "[...document.querySelectorAll('.text-thread-panel .text-attachment-list li')].find(e=>e.textContent.includes('thread.txt')).querySelector('button').click()",
    );
    await vi.waitFor(() => expect(downloads).toBeGreaterThan(beforeDownload));
    await vi.waitFor(async () =>
      expect(
        await b.evaluate<boolean>(
          "window.__threadRequests.some(r=>r.path.endsWith('/content')&&r.status===200)",
        ),
      ).toBe(true),
    );
    for (let n = 0; n < 31; n++) {
      // Respect the production 5/s sender budget; this is pagination, not a burst/load test.
      await new Promise((resolve) => setTimeout(resolve, 220));
      await post(messages)
        .send({
          clientMessageId: randomUUID(),
          text: 'Reply phân trang ' + n,
          rootMessageId: first.id,
        })
        .expect(201);
    }
    await click(a, 'Đóng thread');
    await click(a, 'Trả lời trong thread: Câu hỏi thứ nhất');
    await wait(a, 'Reply phân trang 30', '.text-thread-panel');
    await click(a, 'Xem tin nhắn cũ', '.text-thread-panel');
    await wait(a, 'Trả lời từ chủ phòng', '.text-thread-panel');
    await type(a, 'Nháp không chuyển root');
    await click(a, 'Trả lời trong thread: Câu hỏi thứ hai');
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<string>("document.querySelector('.text-thread-panel textarea')?.value"),
      ).toBe(''),
    );
    await click(a, 'Đóng thread');
    await click(a, 'Trả lời trong thread: Câu hỏi thứ nhất');
    await wait(a, 'Reply phân trang 30', '.text-thread-panel');
    await a.viewport(1360, 844);
    expect(
      await a.evaluate<boolean>(
        "document.querySelector('.text-with-thread > .text-channel-main').inert",
      ),
    ).toBe(false);
    await a.evaluate(
      "document.querySelector('.text-with-thread > .text-channel-main textarea').focus()",
    );
    expect(
      await a.evaluate<boolean>(
        "document.activeElement===document.querySelector('.text-with-thread > .text-channel-main textarea')",
      ),
    ).toBe(true);
    await a.viewport(390, 844);
    await vi.waitFor(async () =>
      expect(
        await a.evaluate<boolean>(
          "document.querySelector('.text-with-thread > .text-channel-main').inert",
        ),
      ).toBe(true),
    );
    await a.evaluate('document.querySelector(\'[aria-label="Đóng thread"]\').focus()');
    await a.pressTab(true);
    expect(
      await a.evaluate<boolean>(
        "Boolean(document.activeElement?.closest('.text-with-thread > .text-channel-main'))",
      ),
    ).toBe(false);
    await a.pressTab();
    expect(
      await a.evaluate<boolean>(
        "Boolean(document.activeElement?.closest('.text-with-thread > .text-channel-main'))",
      ),
    ).toBe(false);
    await a.evaluate(
      "document.querySelector('.text-with-thread > .text-channel-main textarea').focus()",
    );
    expect(
      await a.evaluate<boolean>(
        "document.activeElement===document.querySelector('.text-with-thread > .text-channel-main textarea')",
      ),
    ).toBe(false);
    for (const width of [1360, 390])
      for (const theme of ['light', 'dark']) {
        await a.viewport(width, 844);
        await a.evaluate(
          `localStorage.setItem('colearnia.workspace.theme',${JSON.stringify(theme)});window.dispatchEvent(new Event('colearnia-workspace-theme'))`,
        );
        expect(
          await a.evaluate<boolean>('document.documentElement.scrollWidth<=innerWidth+1'),
        ).toBe(true);
        await mkdir(resolve('test-results'), { recursive: true });
        await writeFile(
          resolve(`test-results/thread-${width}-${theme}.png`),
          Buffer.from(await a.screenshot(), 'base64'),
        );
      }
    await a.viewport(1360, 844);
    await type(a, 'Nháp khi đổi kênh');
    await click(a, 'Kênh khác');
    await vi.waitFor(async () =>
      expect(await a.evaluate<string>('location.pathname')).toContain(other.id),
    );
    expect(await a.evaluate<boolean>("Boolean(document.querySelector('.text-thread-panel'))")).toBe(
      false,
    );
    await click(a, 'Thread test');
    await wait(a, '34 trả lời');
    expect(await a.evaluate<boolean>("Boolean(document.querySelector('.text-thread-panel'))")).toBe(
      false,
    );
    await a.evaluate(
      `document.querySelector('[aria-label="Trả lời trong thread: Câu hỏi thứ nhất"]').focus()`,
    );
    await click(a, 'Trả lời trong thread: Câu hỏi thứ nhất');
    await wait(a, 'Reply phân trang 30', '.text-thread-panel');
    expect(
      await a.evaluate<string>("document.querySelector('.text-thread-panel textarea').value"),
    ).toBe('');
    await a.evaluate(
      "document.querySelector('.text-thread-panel').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))",
    );
    expect(await a.evaluate<string>("document.activeElement?.getAttribute('aria-label')")).toBe(
      'Trả lời trong thread: Câu hỏi thứ nhất',
    );
    for (const width of [390, 1360])
      for (const close of ['escape', 'button'])
        for (const focused of [true, false]) {
          await a.viewport(width, 844);
          await a.evaluate(
            focused
              ? `document.querySelector('[aria-label="Trả lời trong thread: Câu hỏi thứ nhất"]').focus()`
              : `document.querySelector('.text-with-thread > .text-channel-main textarea').focus()`,
          );
          if (!focused)
            expect(await a.evaluate<string>('document.activeElement?.tagName')).toBe('TEXTAREA');
          await click(a, 'Trả lời trong thread: Câu hỏi thứ nhất');
          await wait(a, 'Reply phân trang 30', '.text-thread-panel');
          if (close === 'escape')
            await a.evaluate(
              "document.querySelector('.text-thread-panel').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))",
            );
          else await click(a, 'Đóng thread');
          expect(
            await a.evaluate<boolean>("Boolean(document.querySelector('.text-thread-panel'))"),
          ).toBe(false);
          expect(
            await a.evaluate<string>("document.activeElement?.getAttribute('aria-label')"),
          ).toBe('Trả lời trong thread: Câu hỏi thứ nhất');
        }
    await b.evaluate('location.reload()');
    await wait(b, '34 trả lời');
    await click(b, 'Trả lời trong thread: Câu hỏi thứ nhất');
    await wait(b, 'Reply phân trang 30', '.text-thread-panel');
    const granted = await f.http
      .get(ws + '/channels/' + channel.id + '/access-grants')
      .set('Cookie', f.host.cookie)
      .expect(200);
    expect(granted.body.data).toBeDefined();
    await mutateAccess('delete', 2).expect(200);
    await vi.waitFor(
      async () =>
        expect(
          await b.evaluate<boolean>("Boolean(document.querySelector('.text-thread-panel'))"),
        ).toBe(false),
      { timeout: 5000 },
    );
    expect(await b.evaluate<string>('document.body.innerText')).not.toContain(
      'Trả lời từ thành viên',
    );
    await f.http
      .get(messages + '/' + first.id + '/replies')
      .set('Cookie', peer.cookie)
      .expect(404);
    await post(messages, peer)
      .send({ clientMessageId: randomUUID(), text: 'Không còn quyền', rootMessageId: first.id })
      .expect(404);
    await post('/api/v1/channels/' + other.id + '/messages')
      .send({ clientMessageId: randomUUID(), text: 'Sai root', rootMessageId: second.id })
      .expect(404);
    expect(
      await a.evaluate<boolean>(
        "Object.values(localStorage).some(v=>v.includes('Nháp không chuyển root'))",
      ),
    ).toBe(false);
  } catch (error) {
    throw new Error(
      JSON.stringify(
        await Promise.all(
          debugPages.map(async (p) => ({
            requests: await p.evaluate('window.__threadRequests'),
            socket: p.protocolDiagnostics(),
          })),
        ),
      ),
      { cause: error },
    );
  } finally {
    await browser?.close();
    vite.kill();
    await cleanup();
  }
});
