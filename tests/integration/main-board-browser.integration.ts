import assert from 'node:assert/strict';
import { createFrameFixtureStorage } from '../../apps/server/test/board-frame-fixture.js';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, it, vi } from 'vitest';
import {
  closeDatabase,
  disposeFixtures,
  initializeDatabase,
  sessionJoinAckSchema,
  setup,
} from '../../apps/server/test/main-auth-media-harness.js';

const chrome = process.env.COLEARNIA_BOARD_BROWSER;
const manual = process.env.COLEARNIA_BOARD_MANUAL === '1';
const activityMode = process.env.COLEARNIA_BOARD_ACTIVITY === '1';
const captureMode = process.env.COLEARNIA_BOARD_CHAT === '1';
const frameMode = captureMode || activityMode || process.env.COLEARNIA_BOARD_FRAMES === '1';
const manualActivity = manual && process.env.COLEARNIA_BOARD_MANUAL_ACTIVITY === '1';
const origin = 'http://127.0.0.1:5188';
const backendPort = 3108;
if (chrome) {
  beforeAll(initializeDatabase);
  afterAll(async () => {
    await disposeFixtures();
    await closeDatabase();
  });
}

async function until<T>(probe: () => Promise<T>, label: string): Promise<NonNullable<T>> {
  // Manual fixture preparation can wait for the app's normal reconnect flow.
  // Automated assertions retain their original twelve-second readiness limit.
  for (let i = 0; i < (manual ? 720 : 120); i++) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(label);
}

async function startBrowser(cookie: string, closers: (() => Promise<void>)[], slot = 0) {
  const temp = await realpath(tmpdir());
  const profile = await mkdtemp(join(temp, 'colearnia-board-'));
  const child = spawn(
    chrome!,
    [
      ...(manual ? [] : ['--headless']),
      '--disable-gpu',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--no-first-run',
      ...(manual ? ['--disable-features=Translate'] : []),
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--window-size=1280,800',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: !manual },
  );
  closers.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill();
      await Promise.race([exited, delay(2000)]);
    }
    const resolved = await realpath(profile);
    if (dirname(resolved) === temp)
      await rm(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  });
  const port = await until(
    async () =>
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0],
    'Chromium did not become ready',
  );
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as {
    type: string;
    webSocketDebuggerUrl: string;
  }[];
  const target = targets.find(({ type }) => type === 'page');
  assert(target);
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  closers.push(async () => socket.close());
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let id = 0;
  let dialogOpen = false;
  let policyRevision = -1;
  let boardSnapshots = 0;
  const boardTiming: unknown[] = [];
  const errors: string[] = [];
  const pending = new Map<
    number,
    (result: { result?: unknown; error?: { message: string } }) => void
  >();
  socket.addEventListener('message', ({ data }) => {
    const result = JSON.parse(String(data)) as {
      id?: number;
      method?: string;
      params?: { response?: { payloadData?: string; url?: string; status?: number } };
      result?: unknown;
      error?: { message: string };
    };
    if (result.method === 'Page.javascriptDialogOpening') dialogOpen = true;
    if (
      result.method === 'Network.responseReceived' &&
      result.params?.response?.url?.includes('/board/frames')
    ) {
      const response = result.params.response;
      boardTiming.push({
        kind: 'FRAME_HTTP',
        status: response.status,
        operation: response.url
          ?.split('/')
          .at(-1)
          ?.replace(/^[a-f0-9]{24}$/, 'upload'),
      });
      if (boardTiming.length > 10) boardTiming.shift();
    }
    if (result.method === 'Network.webSocketFrameSent') {
      const frame = result.params?.response?.payloadData;
      if (frame?.startsWith('42')) {
        const start = frame.indexOf('[');
        if (start >= 0) {
          const [event, command] = JSON.parse(frame.slice(start)) as [string, { kind?: string }];
          if (event === 'board.main.command' && command?.kind === 'SNAPSHOT') boardSnapshots++;
        }
      }
    }
    if (result.method === 'Network.webSocketFrameReceived') {
      const frame = result.params?.response?.payloadData;
      if (frame?.startsWith('43')) {
        const start = frame.indexOf('[');
        if (start >= 0) {
          const [ack] = JSON.parse(frame.slice(start)) as [
            {
              error?: { code?: string };
              data?: {
                kind?: string;
                serverTime?: string;
                sequence?: number;
                event?: { serverTime?: string; stroke?: { expiresAt?: string } };
              };
            },
          ];
          if (ack.data?.kind === 'SNAPSHOT' || ack.data?.kind === 'MUTATION') {
            boardTiming.push({
              kind: ack.data.kind,
              sequence: ack.data.sequence,
              serverTime: ack.data.serverTime,
              eventTime: ack.data.event?.serverTime,
              expiresAt: ack.data.event?.stroke?.expiresAt,
            });
            if (boardTiming.length > 10) boardTiming.shift();
          }
          if (ack?.error?.code) {
            errors.push(ack.error.code);
            if (errors.length > 20) errors.shift();
          }
        }
      }
      if (frame?.startsWith('42[')) {
        const [event, packet] = JSON.parse(frame.slice(2)) as [string, { policyRevision?: number }];
        if (
          (event === 'session.changed' || event === 'session.snapshot') &&
          typeof packet?.policyRevision === 'number'
        )
          policyRevision = Math.max(policyRevision, packet.policyRevision);
      }
    }
    if (result.id !== undefined) pending.get(result.id)?.(result);
  });
  async function cdp<T = unknown>(method: string, params: Record<string, unknown> = {}) {
    const key = ++id;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<T>((resolve, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Browser command timed out: ${method}`)),
          10000,
        );
        pending.set(key, ({ result, error }) =>
          error ? reject(new Error(error.message)) : resolve(result as T),
        );
        socket.send(JSON.stringify({ id: key, method, params }));
      });
    } finally {
      clearTimeout(timeout);
      pending.delete(key);
    }
  }
  async function evaluate<T>(expression: string): Promise<T> {
    const result = await cdp<{ exceptionDetails?: unknown; result: { value: T } }>(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true, userGesture: true },
    );
    assert(!result.exceptionDetails, `Browser expression failed: ${expression}`);
    return result.result.value;
  }
  if (manual) {
    const available = await evaluate<{ width: number; height: number }>(
      '({width:screen.availWidth,height:screen.availHeight})',
    );
    const { windowId } = await cdp<{ windowId: number }>('Browser.getWindowForTarget');
    const width = Math.floor(available.width / 2),
      height = Math.floor(available.height / 2);
    await cdp('Browser.setWindowBounds', {
      windowId,
      bounds: {
        windowState: 'normal',
        width,
        height,
        left: (slot % 2) * width,
        top: Math.floor(slot / 2) * height,
      },
    });
  }
  await cdp('Page.enable');
  await cdp('Network.enable');
  for (const pair of cookie.split('; ')) {
    const equals = pair.indexOf('=');
    const result = await cdp<{ success: boolean }>('Network.setCookie', {
      name: pair.slice(0, equals),
      value: pair.slice(equals + 1),
      url: origin,
      secure: true,
      path: '/',
    });
    assert(result.success, 'Could not install the fixture browser session');
  }
  // Supply deterministic pixels to the real WebRTC screen share without opening a desktop picker.
  await cdp('Page.addScriptToEvaluateOnNewDocument', {
    source: `
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 640; canvas.height = 360;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        const paint = () => {
          ctx.fillStyle = frame++ % 2 ? '#286148' : '#29533e';
          ctx.fillRect(0, 0, 640, 360);
        };
        paint(); setInterval(paint, 45);
        return canvas.captureStream(24);
      }
    });`,
  });
  const click = (label: string) =>
    until(
      () =>
        evaluate<boolean>(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(el =>
        !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.getClientRects().length &&
        (el.textContent.trim() === ${JSON.stringify(label)} ||
         el.getAttribute('aria-label') === ${JSON.stringify(label)}));
      if (!b) return false;
      b.click(); return true;
    })()`),
      `Button unavailable: ${label}`,
    );
  return {
    evaluate,
    cdp,
    click,
    policyRevision: () => policyRevision,
    errors: () => errors,
    boardSnapshots: () => boardSnapshots,
    boardTiming: () => boardTiming,
    async confirmClear(accept: boolean) {
      dialogOpen = false;
      await evaluate(
        "setTimeout(() => [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Xóa nét vẽ').click(), 0); true",
      );
      await until(() => Promise.resolve(dialogOpen), 'Clear confirmation did not open');
      await cdp('Page.handleJavaScriptDialog', { accept });
    },
  };
}

async function verifyBoardChat(
  sender: Awaited<ReturnType<typeof startBrowser>>,
  receiver: Awaited<ReturnType<typeof startBrowser>>,
  outsider: Awaited<ReturnType<typeof startBrowser>>,
  host: Awaited<ReturnType<typeof startBrowser>>,
  label: string,
) {
  const stageTime = () =>
    sender.evaluate<number>(
      `document.querySelector('video[aria-label="Hình ảnh sân khấu"]')?.currentTime ?? 0`,
    );
  const beforeCapture = await stageTime();
  const openChat = (browser: typeof sender) => browser.click('Chat cuộc họp');
  await Promise.all([sender, receiver, outsider, host].map(openChat));
  await until(
    () =>
      receiver.evaluate<boolean>(
        `!document.querySelector('.live-room-panel')?.innerText.includes('Đang tải chat…')`,
      ),
    'Receiver chat not loaded',
  );
  const previousMessages = await receiver.evaluate<number>(
    `document.querySelectorAll('[aria-label="Lịch sử chat"] li').length`,
  );
  const send = async (target: 'Everyone' | 'Host') => {
    await until(
      () =>
        sender.evaluate<boolean>(`(() => {
      const b = [...document.querySelectorAll('button')].find(el => el.textContent.startsWith('Chụp bảng và gửi tới ${target}') && !el.disabled);
      if (!b) return false; b.click(); return true;
    })()`),
      'Capture action unavailable',
    );
    await until(
      () =>
        sender.evaluate<boolean>(
          `document.body.innerText.includes('${target === 'Host' ? 'Đã gửi riêng cho Host' : 'Đã gửi ảnh hoặc tin nhắn.'}')`,
        ),
      'Capture/send did not commit',
    ).catch(async () => {
      throw new Error(
        `Capture/send did not commit: ${JSON.stringify(await sender.evaluate(`[...document.querySelectorAll('[role=status]')].map(el => el.textContent)`))}; codes: ${sender.errors().join(',')}`,
      );
    });
  };
  await send('Everyone');
  await until(
    () =>
      receiver.evaluate<boolean>(
        `document.querySelectorAll('[aria-label="Lịch sử chat"] li').length > ${previousMessages}`,
      ),
    'Group did not receive board image',
  );
  await receiver.evaluate(
    `(() => { const b = [...document.querySelectorAll('button')].filter(b => b.textContent === 'Mở ảnh').at(-1); b.click(); return true; })()`,
  );
  const imageReady = `Boolean(document.querySelector('img[alt="Ảnh gửi trong cuộc họp"]')?.naturalWidth)`;
  const download = (browser: typeof sender) =>
    until(
      () =>
        browser.evaluate<boolean>(
          `(() => { if (${imageReady}) return true; const b=[...document.querySelectorAll('[aria-label="Lịch sử chat"] li button')].filter(el => el.textContent === 'Mở ảnh').at(-1); if(b)b.click(); return false; })()`,
        ),
      'Recipient could not GET/decode attachment',
    );
  await download(receiver);
  const inspect = () =>
    `(() => { const i = document.querySelector('img[alt="Ảnh gửi trong cuộc họp"]'); const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight; const x = c.getContext('2d'); x.drawImage(i,0,0); const p=x.getImageData(0,0,c.width,c.height).data; let red=0,green=0; for(let n=0;n<p.length;n+=4){ if(p[n]>180 && p[n+1]<140)red++; if(p[n+1]>p[n] && p[n+1]>p[n+2])green++; } return {width:c.width,height:c.height,red,green}; })()`;
  const pixels = await receiver.evaluate<{
    width: number;
    height: number;
    red: number;
    green: number;
  }>(inspect());
  assert.equal(pixels.width, 640);
  assert.equal(pixels.height, 360);
  // The fixture commits a single round dot (radius 1.44 source pixels), not a line.
  assert(
    pixels.red > 0 && pixels.green > 1000,
    `Image lacks source or committed ink: ${JSON.stringify(pixels)}`,
  );
  for (const browser of [outsider, host])
    assert.equal(
      await browser.evaluate<number>(
        `document.querySelectorAll('[aria-label="Lịch sử chat"] li button, img[alt="Ảnh gửi trong cuộc họp"]').length`,
      ),
      0,
      'Everyone image leaked outside group',
    );
  await sender.click('Hộp thư Host');
  await send('Host');
  await host.click('Hộp thư Host');
  await until(
    () =>
      host.evaluate<boolean>(
        `(() => { const s=document.querySelector('.live-room-panel select'); if(!s?.options[1])return false; s.value=s.options[1].value; s.dispatchEvent(new Event('change',{bubbles:true})); return true; })()`,
      ),
    'Host pair missing',
  );
  await until(
    () =>
      host.evaluate<boolean>(
        `[...document.querySelectorAll('button')].some(b => b.textContent === 'Mở ảnh')`,
      ),
    'Host did not receive image',
  ).catch(async () => {
    throw new Error(
      `Host did not receive image: ${JSON.stringify(await host.evaluate("document.querySelector('.live-room-panel')?.innerText"))}`,
    );
  });
  await host.evaluate(
    `(() => { [...document.querySelectorAll('button')].filter(b => b.textContent === 'Mở ảnh').at(-1).click(); return true; })()`,
  );
  await download(host);
  assert.equal(
    await host.evaluate<boolean>(
      `Boolean(document.querySelector('[data-board-frame-id]')?.dataset.boardFrameId)`,
    ),
    false,
    'Host received private frame access',
  );
  const directory = 'test-results/scrum138-board-chat';
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${label}.json`), JSON.stringify(pixels));
  for (const [name, browser] of [
    ['group', receiver],
    ['host', host],
  ] as const) {
    const shot = await browser.cdp<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    await writeFile(join(directory, `${label}-${name}.png`), Buffer.from(shot.data, 'base64'));
  }
  await Promise.all(
    [sender, receiver, outsider, host].map((browser) => browser.click('Đóng panel')),
  );
  await Promise.all(
    [sender, receiver, outsider, host].map((browser) =>
      until(
        () =>
          browser.evaluate<boolean>(
            `(() => { const c=document.querySelector('canvas[data-main-board-sequence]'); return Boolean(c?.width && c?.height); })()`,
          ),
        'Board did not regain its bitmap after closing chat',
      ),
    ),
  );
  await until(async () => (await stageTime()) > beforeCapture, 'Capture stopped the source video');
}

// Manual mode prepares synthetic accounts/groups only. All review actions are
// performed in the visible app; capture.txt requests observation, never actions.
// Returning from this fixture is not an automated acceptance result.
async function reviewManually(browsers: Awaited<ReturnType<typeof startBrowser>>[]) {
  const output = join(process.cwd(), 'test-results', 'scrum135-manual');
  await mkdir(output, { recursive: true });
  const names = ['Host', 'Alice', 'Bob', 'Carol'];
  for (const [index, browser] of browsers.entries())
    await browser.evaluate(`document.title = 'SCRUM-135 ${names[index]}'; true`);
  await writeFile(
    join(output, 'ready.json'),
    JSON.stringify(
      {
        time: new Date().toISOString(),
        build: process.env.COLEARNIA_BOARD_REVIEW_BUILD,
        browser: await browsers[0]!.cdp('Browser.getVersion'),
      },
      null,
      2,
    ),
  );
  console.info('Manual fixture ready: Host MAIN, Alice/Bob Alpha, Carol Beta');
  let captures = 0;
  for (let iteration = 0; iteration < 1200; iteration++) {
    const label = (await readFile(join(output, 'capture.txt'), 'utf8').catch(() => '')).trim();
    if (label === 'stop') return;
    if (/^[a-z0-9-]{1,60}$/.test(label)) {
      assert(captures++ < 32, 'Manual capture budget exhausted');
      await writeFile(join(output, 'capture.txt'), '');
      for (const [index, browser] of browsers.entries()) {
        const result = await browser.cdp<{ data: string }>('Page.captureScreenshot', {
          format: 'png',
        });
        await writeFile(
          join(output, `${label}-${names[index]}.png`),
          Buffer.from(result.data, 'base64'),
        );
        const state = await browser.evaluate(`(async () => ({
          time: new Date().toISOString(),
          statuses: [...document.querySelectorAll('[role=status], [role=alert]')].map(el=>el.textContent),
          scope: document.querySelector('.activity-round-status')?.textContent,
          boards: [...document.querySelectorAll('canvas[data-main-board-sequence]')].map(el=>({sequence:el.dataset.mainBoardSequence, ink:el.getContext('2d').getImageData(0,0,el.width,el.height).data.some((v,i)=>i%4===3 && v>0)})),
          videos: [...document.querySelectorAll('video')].map(el=>({time:el.currentTime,ready:el.readyState,width:el.videoWidth})),
          audio: window.liveAudioDiagnostics ? await window.liveAudioDiagnostics() : null
        }))()`);
        await writeFile(
          join(output, `${label}-${names[index]}.json`),
          JSON.stringify(state, null, 2),
        );
      }
    }
    await delay(1000);
  }
  throw new Error('Manual fixture review timed out');
}

it.skipIf(!chrome || !captureMode)(
  'captures the current MAIN source and committed ink into meeting chat',
  async () => {
    const storage = await createFrameFixtureStorage();
    const f = await setup({
      productionRuntime: true,
      text: true,
      localDirectMedia: true,
      port: backendPort,
      origin,
      meetingImages: {
        scratchRoot: storage.options.budget.scratchRoot,
        storage: storage.storage,
        imagePixels: 4_194_304,
      },
    });
    const account = await f.signUp('MAIN capture sender');
    await f.member(account);
    const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));
    const vite = spawn(
      process.execPath,
      [
        join(web, 'node_modules', 'vite', 'bin', 'vite.js'),
        '--host',
        '127.0.0.1',
        '--port',
        '5188',
        '--strictPort',
      ],
      {
        cwd: web,
        env: { ...process.env, PORT: String(backendPort) },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    const closers: (() => Promise<void>)[] = [
      storage.dispose,
      async () => {
        vite.kill();
      },
    ];
    try {
      await until(async () => (await fetch(origin).catch(() => undefined))?.ok, 'Vite not ready');
      const host = await startBrowser(f.host.cookie, closers),
        member = await startBrowser(account.cookie, closers);
      const url = `${origin}/workspaces/${f.target.workspaceId}/channels/${f.target.channelId}/live`;
      await host.cdp('Page.navigate', { url });
      await host.click('Tham gia cuộc họp');
      await until(
        () => host.evaluate<boolean>(`document.body.innerText.includes('Bạn là host')`),
        'Host not joined',
      );
      await member.cdp('Page.navigate', { url });
      await member.click('Tham gia cuộc họp');
      await member.click('Chia sẻ màn hình');
      await until(
        () =>
          host.evaluate<boolean>(
            `document.querySelector('canvas[data-main-board-sequence]')?.dataset.mainBoardSequence === '0'`,
          ),
        'MAIN board missing',
      );
      await host.click('Vẽ trên màn hình');
      await until(
        () =>
          host.evaluate<boolean>(
            `document.querySelector('canvas[data-main-board-sequence]')?.classList.contains('pointer-events-auto')`,
          ),
        'Drawing not enabled',
      );
      const point = await host.evaluate<{ x: number; y: number }>(
        `(() => { const r=document.querySelector('canvas[data-main-board-sequence]').getBoundingClientRect(); return {x:r.x+r.width*.4,y:r.y+r.height*.5}; })()`,
      );
      await host.cdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'left',
        clickCount: 1,
        ...point,
      });
      await host.cdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
        clickCount: 1,
        ...point,
      });
      await until(
        () =>
          member.evaluate<boolean>(
            `document.querySelector('canvas[data-main-board-sequence]')?.dataset.mainBoardSequence === '1'`,
          ),
        'MAIN ink not delivered',
      );
      const before = await member.evaluate<number>(
        `document.querySelector('video[aria-label="Hình ảnh sân khấu"]').currentTime`,
      );
      await Promise.all([host.click('Chat cuộc họp'), member.click('Chat cuộc họp')]);
      await until(
        () =>
          member.evaluate<boolean>(
            `(() => { const b=[...document.querySelectorAll('button')].find(el=>el.textContent.startsWith('Chụp bảng và gửi tới Everyone')&&!el.disabled); if(!b)return false; b.click(); return true; })()`,
          ),
        'MAIN capture action missing',
      );
      await until(
        () =>
          member.evaluate<boolean>(`document.body.innerText.includes('Đã gửi ảnh hoặc tin nhắn.')`),
        'MAIN send did not commit',
      );
      await until(
        () =>
          host.evaluate<boolean>(
            `(() => { const i=document.querySelector('img[alt="Ảnh gửi trong cuộc họp"]'); if(i?.naturalWidth===640)return true; const b=[...document.querySelectorAll('[aria-label="Lịch sử chat"] li button')].find(el=>el.textContent==='Mở ảnh'); if(b)b.click(); return false; })()`,
          ),
        'MAIN image not decoded',
      );
      const pixels = await host.evaluate<{ red: number; green: number }>(
        `(() => { const i=document.querySelector('img[alt="Ảnh gửi trong cuộc họp"]'); const c=document.createElement('canvas'); c.width=i.naturalWidth;c.height=i.naturalHeight;const x=c.getContext('2d');x.drawImage(i,0,0);const p=x.getImageData(0,0,c.width,c.height).data;let red=0,green=0;for(let n=0;n<p.length;n+=4){if(p[n]>180&&p[n+1]<140)red++;if(p[n+1]>p[n]&&p[n+1]>p[n+2])green++;}return {red,green}; })()`,
      );
      assert(pixels.red > 0 && pixels.green > 1000, 'MAIN composite lacks source/ink');
      assert(
        (await member.evaluate<number>(
          `document.querySelector('video[aria-label="Hình ảnh sân khấu"]').currentTime`,
        )) > before,
        'MAIN capture stopped media',
      );
      await mkdir('test-results/scrum138-board-chat', { recursive: true });
      await writeFile('test-results/scrum138-board-chat/main.json', JSON.stringify(pixels));
      const shot = await host.cdp<{ data: string }>('Page.captureScreenshot', { format: 'png' });
      await writeFile(
        'test-results/scrum138-board-chat/main.png',
        Buffer.from(shot.data, 'base64'),
      );
    } finally {
      for (const close of closers.reverse()) await close();
    }
  },
  60_000,
);

it.skipIf(!chrome)(
  'syncs MAIN overlay between two authenticated browsers over the mounted runtime',
  async () => {
    const imageStorage = captureMode ? await createFrameFixtureStorage() : undefined;
    const fixture = await setup({
      ...(imageStorage && {
        meetingImages: {
          scratchRoot: imageStorage.options.budget.scratchRoot,
          storage: imageStorage.storage,
          imagePixels: 4_194_304,
        },
      }),
      productionRuntime: true,
      text: true,
      localDirectMedia: true,
      port: backendPort,
      origin,
    });
    const peer = await fixture.signUp('Thành viên chia sẻ');
    await fixture.member(peer);
    const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));
    const vite = spawn(
      process.execPath,
      [
        join(web, 'node_modules', 'vite', 'bin', 'vite.js'),
        '--host',
        '127.0.0.1',
        '--port',
        '5188',
        '--strictPort',
      ],
      {
        cwd: web,
        env: { ...process.env, PORT: String(backendPort) },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    const closers: (() => Promise<void>)[] = [
      ...(imageStorage ? [imageStorage.dispose] : []),
      async () => {
        vite.kill();
      },
    ];
    try {
      await until(
        async () => (await fetch(origin).catch(() => undefined))?.ok,
        'Vite did not become ready',
      );
      const host = await startBrowser(fixture.host.cookie, closers);
      const member = await startBrowser(peer.cookie, closers);
      const url = `${origin}/workspaces/${fixture.target.workspaceId}/channels/${fixture.target.channelId}/live`;
      await host.cdp('Page.navigate', { url });
      await host.click('Tham gia cuộc họp');
      await until(
        () => host.evaluate<boolean>("document.body.innerText.includes('Bạn là host')"),
        'Host did not join',
      );
      await member.cdp('Page.navigate', { url });
      await member.click('Tham gia cuộc họp');
      await until(
        () => member.evaluate<boolean>("document.body.innerText.includes('Bạn là thành viên')"),
        'Member did not join',
      );
      await member.click('Chia sẻ màn hình');
      const canvas = 'canvas[data-main-board-sequence]';
      const hasSequence = (sequence: number) =>
        `document.querySelector('${canvas}')?.dataset.mainBoardSequence === '${sequence}'`;
      await Promise.all([
        until(
          () => host.evaluate<boolean>(hasSequence(0)),
          'Host never saw the member share and initial board',
        ),
        until(() => member.evaluate<boolean>(hasSequence(0)), 'Member never saw the initial board'),
      ]);
      assert.equal(
        await member.evaluate<boolean>("document.body.innerText.includes('Vẽ trên màn hình')"),
        false,
      );
      const stageTime = (browser: typeof host) =>
        browser.evaluate<number>(
          'document.querySelector(\'video[aria-label="Hình ảnh sân khấu"]\')?.currentTime ?? 0',
        );
      const observerAccount = await fixture.signUp('Thành viên kết nối lại');
      await fixture.member(observerAccount);
      const observer = await fixture.connect(observerAccount);
      const joined = await fixture.join(observerAccount, observer);
      const call = {
        sessionId: joined.ticket.sessionId,
        epoch: joined.ticket.epoch,
        callGeneration: joined.result.callGeneration,
      };
      const revisionOf = (socketId: string, callGeneration: number) =>
        fixture.registry.withContext(socketId, { ...call, callGeneration }, (resolved) => {
          assert(resolved.ok);
          return resolved.context.policyRevision;
        });
      const joinedRevision = await revisionOf(observer.id!, call.callGeneration);
      await until(
        async () => host.policyRevision() >= joinedRevision,
        'Host missed observer join projection',
      );
      const before = await stageTime(host);
      await host.click('Vẽ trên màn hình');
      await until(
        () =>
          host.evaluate<boolean>(
            `document.querySelector('${canvas}')?.classList.contains('pointer-events-auto')`,
          ),
        'MAIN drawing not enabled',
      );
      const point = await host.evaluate<{ x: number; y: number; end: number }>(`(() => {
      const r = document.querySelector('${canvas}').getBoundingClientRect();
      return { x:r.x+r.width*.25, y:r.y+r.height*.5, end:r.x+r.width*.65 };
    })()`);
      await host.evaluate(`(() => {
        window.boardPointerEvents = [];
        const board = document.querySelector('${canvas}');
        for (const kind of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'])
          board.addEventListener(kind, (event) => window.boardPointerEvents.push(JSON.stringify({kind,primary:event.isPrimary,button:event.button,captured:board.hasPointerCapture(event.pointerId),enabled:board.classList.contains('pointer-events-auto')})));
        return true;
      })()`);
      await host.cdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'left',
        x: point.x,
        y: point.y,
        clickCount: 1,
      });
      await host.cdp('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        buttons: 1,
        x: point.end,
        y: point.y,
      });
      await host.evaluate(`window.boardUnderPointer = document.querySelector('${canvas}'); true`);
      const observerId = observer.id!;
      const disconnect = vi.spyOn(fixture.registry, 'disconnect');
      try {
        observer.disconnect();
        const completion = await until(async () => {
          const index = disconnect.mock.calls.findIndex(([socketId]) => socketId === observerId);
          return index < 0 ? undefined : { task: disconnect.mock.results[index]!.value };
        }, 'Observer did not disconnect');
        await completion.task;
      } finally {
        disconnect.mockRestore();
      }
      const resumed = await fixture.connect(observerAccount);
      const ack = sessionJoinAckSchema.parse(
        await resumed.timeout(5000).emitWithAck('session.resume', {
          ...call,
          requestId: randomUUID(),
          resumeTicket: joined.result.resumeTicket,
        }),
      );
      assert('data' in ack, 'Observer did not resume');
      const resumedRevision = await revisionOf(resumed.id!, ack.data.result.callGeneration);
      assert(
        resumedRevision > joinedRevision,
        'Observer reconnect did not advance policy revision',
      );
      await until(
        async () =>
          host.policyRevision() >= resumedRevision && member.policyRevision() >= resumedRevision,
        'A browser missed the observer resume projection',
      );
      await host.evaluate(
        'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))',
      );
      assert(
        await host.evaluate<boolean>(
          `window.boardUnderPointer === document.querySelector('${canvas}')`,
        ),
        'Host canvas was replaced during a draft stroke',
      );
      await until(
        () =>
          host.evaluate<boolean>(
            `document.querySelector('${canvas}').classList.contains('pointer-events-auto')`,
          ),
        'Host drawing surface did not return after media resync',
      );
      await host.cdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
        x: point.end,
        y: point.y,
        clickCount: 1,
      });
      const hasInk = `(() => {
      const c = document.querySelector('${canvas}');
      return Boolean(c?.width && c?.height) && c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i) => i%4===3 && v>0);
    })()`;
      await Promise.all([
        until(
          () => host.evaluate<boolean>(`${hasSequence(1)} && ${hasInk}`),
          'Host did not paint its committed stroke',
        ).catch(async (error: unknown) => {
          const events = await host.evaluate<string[]>('window.boardPointerEvents');
          throw new Error(
            `Host stroke pointer events: ${events.join(', ')}; codes: ${host.errors().join(',')}; view: ${JSON.stringify(await host.evaluate(`({sequence:document.querySelector('${canvas}')?.dataset.mainBoardSequence, size:[document.querySelector('${canvas}')?.width,document.querySelector('${canvas}')?.height],statuses:[...document.querySelectorAll('[role=status]')].map(el=>el.textContent)})`))}`,
            { cause: error },
          );
        }),
        until(
          () => member.evaluate<boolean>(`${hasSequence(1)} && ${hasInk}`),
          'Member did not paint the same stroke',
        ).catch(async () => {
          throw new Error(
            `Member did not paint the same stroke: ${JSON.stringify(await member.evaluate(`({view:document.querySelector('${canvas}')?.outerHTML,status:[...document.querySelectorAll('[role=status]')].map(el=>el.textContent)})`))}; codes: ${member.errors().join(',')}; host: ${JSON.stringify(await host.evaluate(`({events:window.boardPointerEvents,sequence:document.querySelector('${canvas}')?.dataset.mainBoardSequence,status:[...document.querySelectorAll('[role=status]')].map(el=>el.textContent)})`))}; host codes: ${host.errors().join(',')}`,
          );
        }),
      ]);
      await until(
        async () => (await stageTime(host)) > before,
        'Remote share stopped advancing while drawing',
      );
      await host.confirmClear(false);
      assert(await member.evaluate<boolean>(hasSequence(1)), 'Cancel changed the board');
      await host.click('Hoàn tác nét của tôi');
      await until(
        () => member.evaluate<boolean>(`${hasSequence(2)} && !${hasInk}`),
        'Member did not remove the stroke',
      );
      await host.cdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        button: 'left',
        x: point.x,
        y: point.y,
        clickCount: 1,
      });
      await host.cdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        button: 'left',
        x: point.x,
        y: point.y,
        clickCount: 1,
      });
      await until(
        () => host.evaluate<boolean>(hasSequence(3)),
        'Host did not commit the next stroke',
      );
      if (captureMode) {
        await Promise.all([host.click('Chat cuộc họp'), member.click('Chat cuộc họp')]);
        await until(
          () =>
            member.evaluate<boolean>(
              `(() => { const b=[...document.querySelectorAll('button')].find(el=>el.textContent.startsWith('Chụp bảng và gửi tới Everyone')&&!el.disabled); if(!b)return false; b.click(); return true; })()`,
            ),
          'MAIN capture action missing',
        );
        await until(
          () =>
            member.evaluate<boolean>(
              `document.body.innerText.includes('Đã gửi ảnh hoặc tin nhắn.')`,
            ),
          'MAIN image send did not commit',
        );
        await host.click('Mở ảnh');
        await until(
          () =>
            host.evaluate<boolean>(
              `document.querySelector('img[alt="Ảnh gửi trong cuộc họp"]')?.naturalWidth === 640`,
            ),
          'MAIN recipient image did not decode',
        );
        await Promise.all([host.click('Đóng panel'), member.click('Đóng panel')]);
        await until(async () => (await stageTime(host)) > before, 'MAIN capture stopped media');
      }
      await host.confirmClear(true);
      await until(
        () => member.evaluate<boolean>(`${hasSequence(4)} && !${hasInk}`),
        'Member did not see the confirmed clear',
      );
      await member.click('Dừng chia sẻ màn hình');
      await until(
        () => host.evaluate<boolean>(`!document.querySelector('${canvas}')`),
        'Host retained ended source overlay',
      );
      await member.click('Chia sẻ màn hình');
      await until(
        () => host.evaluate<boolean>(`${hasSequence(0)} && !${hasInk}`),
        'New source did not start with an empty board',
      );
      assert.equal(fixture.registry.stats().ownerships, 3);
    } finally {
      for (const close of closers.reverse()) await close();
    }
  },
  85_000,
);

it.skipIf(!chrome)(
  `syncs ${activityMode ? 'ACTIVITY' : 'DISCUSSION'} ink and intent state across real browsers without leaking into another group or MAIN`,
  async () => {
    console.info('SCRUM-135 browser: preparing isolated fixture');
    await disposeFixtures();
    const frameStorage = frameMode ? await createFrameFixtureStorage() : undefined;
    const fixture = await setup({
      ...(frameStorage && { boardFrames: frameStorage.options }),
      ...(captureMode &&
        frameStorage && {
          meetingImages: {
            scratchRoot: frameStorage.options.budget.scratchRoot,
            storage: frameStorage.storage,
            imagePixels: 4_194_304,
          },
        }),
      productionRuntime: true,
      text: true,
      localDirectMedia: true,
      port: backendPort,
      origin,
      boardConfig: {
        liveStrokeTtlMs: manual ? 120_000 : 30_000,
        intentTtlMs: manual ? 120_000 : 10_000,
      },
    });
    const accounts = [];
    for (const name of ['Board Alice', 'Board Bob', 'Board Carol']) {
      const account = await fixture.signUp(name);
      await fixture.member(account);
      accounts.push(account);
    }
    const web = fileURLToPath(new URL('../../apps/web/', import.meta.url));
    const vite = spawn(
      process.execPath,
      [
        join(web, 'node_modules', 'vite', 'bin', 'vite.js'),
        '--host',
        '127.0.0.1',
        '--port',
        '5188',
        '--strictPort',
      ],
      {
        cwd: web,
        env: { ...process.env, PORT: String(backendPort) },
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    const closers: (() => Promise<void>)[] = [
      ...(frameStorage ? [frameStorage.dispose] : []),
      async () => {
        vite.kill();
      },
    ];
    try {
      await until(
        async () =>
          (await fetch(origin, { signal: AbortSignal.timeout(2000) }).catch(() => undefined))?.ok,
        'Vite unavailable',
      );
      console.info('SCRUM-135 browser: Vite ready');
      const host = await startBrowser(fixture.host.cookie, closers);
      const members = [];
      const url = `${origin}/workspaces/${fixture.target.workspaceId}/channels/${fixture.target.channelId}/live`;
      await host.cdp('Page.navigate', { url });
      await host.click('Tham gia cuộc họp');
      await until(
        () => host.evaluate<boolean>("document.body.innerText.includes('Bạn là host')"),
        'Host did not join',
      );
      console.info('SCRUM-135 browser: host joined');
      for (const account of accounts) {
        const browser = await startBrowser(account.cookie, closers, members.length + 1);
        // Establish each device's fixed wall-clock skew before Socket.IO creates
        // heartbeat deadlines. Jumping it after join tests connection recovery too.
        if (!manual && members.length < 2)
          await browser.cdp('Page.addScriptToEvaluateOnNewDocument', {
            source: `const realNow = Date.now.bind(Date); Date.now = () => realNow() + ${members.length === 0 ? 60_000 : -60_000};`,
          });
        await browser.cdp('Page.navigate', { url });
        await browser.click('Tham gia cuộc họp');
        let retries = 0;
        await until(async () => {
          if (
            await browser.evaluate<boolean>("document.body.innerText.includes('Bạn là thành viên')")
          )
            return true;
          if (
            manual &&
            retries < 2 &&
            (await browser.evaluate<boolean>(
              "[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Thử vào lại cùng yêu cầu' && !b.disabled)",
            ))
          ) {
            retries++;
            await browser.click('Thử vào lại cùng yêu cầu');
          }
          return false;
        }, 'Member did not join').catch(async (error) => {
          console.info('Join error codes', browser.errors());
          throw error;
        });
        members.push(browser);
        await Promise.all(
          [host, ...members].map((peer) =>
            until(
              () =>
                peer.evaluate<boolean>(
                  "window.liveAudioDiagnostics?.().then(state => state.phase === 'active' && state.media?.synchronized) ?? false",
                ),
              'Joined audience did not synchronize media',
            ),
          ),
        );
        console.info(`SCRUM-135 browser: member ${members.length} joined`);
      }
      const [a, b, c] = members;
      assert(a && b && c);
      await host.click('Chia sẻ màn hình');
      const canvas = 'canvas[data-main-board-sequence]';
      const hasSequence = (n: number) =>
        `document.querySelector('${canvas}')?.dataset.mainBoardSequence === '${n}'`;
      const hasInk = `(() => { const c = document.querySelector('${canvas}'); return Boolean(c?.width && c?.height) &&
        c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i) => i%4===3 && v>0); })()`;
      try {
        await until(() => a.evaluate<boolean>(hasSequence(0)), 'Initial MAIN source absent');
      } catch (error) {
        // Report readiness only; do not log cookies, packets, roster or board content.
        for (const [label, browser] of [
          ['host', host],
          ['member', a],
        ] as const)
          console.info(
            'SCRUM-135 source readiness',
            label,
            await browser.evaluate(`({
            statuses: [...document.querySelectorAll('[role=status], [role=alert]')].map(el => el.textContent),
            videos: [...document.querySelectorAll('video')].map(el => ({ readyState: el.readyState, width: el.videoWidth, height: el.videoHeight })),
            sharing: Boolean(document.querySelector('button[aria-label="Dừng chia sẻ màn hình"]'))
          })`),
          );
        throw error;
      }
      async function createGroup(browser: typeof host, name: string, roster: string[]) {
        await browser.click('Người tham gia');
        await until(
          () =>
            browser.evaluate<boolean>(`(() => {
          const details = document.querySelector('.discussion-controls');
          if (!details) return false;
          details.open = true;
          return [...details.querySelectorAll('input[type=checkbox]')].length >= 3;
        })()`),
          'Roster not ready',
        );
        await browser.evaluate(`(() => {
          const details = document.querySelector('.discussion-controls');
          const input = details.querySelector('input[maxlength="80"]');
          const area = details.querySelector('textarea');
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(name)});
          input.dispatchEvent(new Event('input', { bubbles: true }));
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, 'Board isolation');
          area.dispatchEvent(new Event('input', { bubbles: true }));
          for (const label of details.querySelectorAll('label')) {
            const checkbox = label.querySelector('input[type=checkbox]');
            if (checkbox && ${JSON.stringify(roster)}.some(name => label.textContent.includes(name))) checkbox.click();
          }
          return true;
        })()`);
        await browser.click('Tạo nhóm thảo luận');
        await browser.click(`Vào nhóm ${name}`);
        try {
          await until(
            () =>
              browser.evaluate<boolean>(
                "document.querySelector('.discussion-controls')?.textContent.includes('Về phòng chung')",
              ),
            'Group not entered',
          );
        } catch (error) {
          console.info('SCRUM-135 join error codes', browser.errors());
          console.info(
            'SCRUM-135 join status',
            await browser.evaluate(
              "[...document.querySelectorAll('[role=status], [role=alert]')].map(el => el.textContent)",
            ),
          );
          throw error;
        }
        await browser.click('Người tham gia');
      }
      if (manualActivity || activityMode) {
        await host.click('Người tham gia');
        await until(
          () => host.evaluate<boolean>("Boolean(document.querySelector('.activity-draft'))"),
          'Activity draft missing',
        );
        const change = async (label: string, value: string) =>
          host.evaluate(`(() => {
          const label = [...document.querySelectorAll('.activity-draft label')].find(el => el.textContent.trim().startsWith(${JSON.stringify(label)}));
          const input = label.querySelector('input,select');
          Object.getOwnPropertyDescriptor(input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
          input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input', {bubbles:true}));
          return true;
        })()`);
        await change('Thời lượng chung', '30');
        await change('Số nhóm', '2');
        await change('Tên nhóm 1', 'Activity Alpha');
        await change('Tên nhóm 2', 'Activity Beta');
        await change('Phân nhóm cho Board Alice', '0');
        await change('Phân nhóm cho Board Bob', '0');
        await change('Phân nhóm cho Board Carol', '1');
        await host.click('Lưu bản chuẩn bị');
        await host.click('Bắt đầu hoạt động');
        await host.click('Xác nhận bắt đầu hoạt động');
        await host.click('Người tham gia');
        await until(
          () =>
            a.evaluate<boolean>(
              "document.querySelector('.activity-round-status')?.textContent.includes('Activity Alpha')",
            ),
          'Activity Alpha not entered',
        );
        if (activityMode) {
          assert(
            await a.evaluate<boolean>(
              `Boolean(document.querySelector('.live-call-grid-layout')) && !document.querySelector('.live-call-share-layout')`,
            ),
            'ACTIVITY without share displaced the camera grid',
          );
          assert(
            await a.evaluate<boolean>(
              `!document.querySelector('${canvas}')?.dataset.mainBoardSequence`,
            ),
            'ACTIVITY borrowed MAIN before its own share',
          );
        }
        await a.click('Chia sẻ màn hình');
        await Promise.all(
          [a, b].map((browser) =>
            until(() => browser.evaluate<boolean>(hasSequence(0)), 'Activity board missing'),
          ),
        );
        if (manual) {
          await reviewManually([host, a, b, c]);
          return;
        }
        await c.click('Chia sẻ màn hình');
        await until(() => c.evaluate<boolean>(hasSequence(0)), 'Activity Beta board missing');
        await Promise.all(
          [a, c].map((peer) =>
            until(
              () =>
                peer.evaluate<boolean>(
                  `(() => { const v = document.querySelector('video[aria-label="Hình ảnh sân khấu"]'); return v?.readyState >= 2 && v.videoWidth > 0; })()`,
                ),
              'ACTIVITY source not decoded',
            ),
          ),
        );
        const videoTime = () =>
          a.evaluate<number>(
            `document.querySelector('video[aria-label="Hình ảnh sân khấu"]').currentTime`,
          );
        const beforeFreeze = await videoTime();
        await Promise.all([a.click('Tạm dừng hình của nhóm'), c.click('Tạm dừng hình của nhóm')]);
        const frozen = `Boolean(document.querySelector('[data-board-frame-id]')?.dataset.boardFrameId && document.querySelector('img[alt="Hình đã tạm dừng của nhóm"]')?.naturalWidth)`;
        await Promise.all(
          [a, b, c].map((peer) =>
            until(() => peer.evaluate<boolean>(frozen), 'ACTIVITY frame missing'),
          ),
        ).catch(async (error) => {
          for (const [index, peer] of [a, b, c].entries())
            console.info(
              'ACTIVITY freeze diagnostic',
              index,
              peer.errors(),
              peer.boardTiming(),
              await peer.evaluate(
                `[...document.querySelectorAll('[role=status]')].map(el => el.textContent)`,
              ),
            );
          throw error;
        });
        const frameId = `document.querySelector('[data-board-frame-id]').dataset.boardFrameId`;
        assert.equal(await a.evaluate<string>(frameId), await b.evaluate<string>(frameId));
        assert.notEqual(await a.evaluate<string>(frameId), await c.evaluate<string>(frameId));
        await draw(a, 3);
        await until(
          () => b.evaluate<boolean>(`${hasSequence(3)} && ${hasInk}`),
          'ACTIVITY ink missing at peer',
        );
        if (captureMode) await verifyBoardChat(a, b, c, host, 'activity-frozen');
        assert(
          await c.evaluate<boolean>(`${hasSequence(2)} && !${hasInk}`),
          'ACTIVITY ink leaked to Beta',
        );
        assert(
          await host.evaluate<boolean>(`${hasSequence(0)} && !${hasInk}`),
          'ACTIVITY ink leaked to MAIN',
        );
        await until(
          async () => (await videoTime()) > beforeFreeze,
          'ACTIVITY video stopped behind frame',
        );
        await a.click('Dừng chia sẻ màn hình');
        await until(
          () =>
            a.evaluate<boolean>(
              `[...document.querySelectorAll('button')].some(b => b.getAttribute('aria-label') === 'Chia sẻ màn hình' && !b.disabled)`,
            ),
          'ACTIVITY source did not stop',
        );
        await Promise.all(
          [a, b].map((peer) =>
            until(
              () => peer.evaluate<boolean>(frozen),
              'Stopping ACTIVITY source lost frozen frame',
            ),
          ),
        );
        await mkdir('test-results/scrum137-frame-browser', { recursive: true });
        for (const [label, peer] of [
          ['alpha', a],
          ['beta', c],
        ] as const) {
          const screenshot = await peer.cdp<{ data: string }>('Page.captureScreenshot', {
            format: 'png',
          });
          await writeFile(
            `test-results/scrum137-frame-browser/${label}.png`,
            Buffer.from(screenshot.data, 'base64'),
          );
        }
        await b.click('Cho nhóm trở lại trực tiếp');
        await until(() => b.evaluate<boolean>(`!${frozen}`), 'ACTIVITY resume kept old frame');
        await until(
          () =>
            b.evaluate<boolean>(
              `Boolean(document.querySelector('.live-call-grid-layout')) && !document.querySelector('.live-call-share-layout')`,
            ),
          'ACTIVITY resume without source did not restore the camera grid',
        );
        assert(await c.evaluate<boolean>(frozen), 'ACTIVITY resume disturbed Beta');
        return;
      }
      await createGroup(a, 'Board Alpha', ['Board Alice', 'Board Bob']);
      await until(() => a.evaluate<boolean>(hasSequence(0)), 'Alpha source/board missing');
      console.info('SCRUM-135 browser: Alpha created');
      await b.click('Người tham gia');
      await b.evaluate("document.querySelector('.discussion-controls').open = true; true");
      await b.click('Vào nhóm Board Alpha');
      await until(
        () =>
          b.evaluate<boolean>(
            "document.querySelector('.discussion-controls')?.textContent.includes('Về phòng chung')",
          ),
        'Bob not in group',
      );
      await b.click('Người tham gia');
      await until(() => b.evaluate<boolean>(hasSequence(0)), 'Bob source/board missing').catch(
        async (error) => {
          console.info('Bob board error codes', b.errors());
          throw error;
        },
      );
      await createGroup(c, 'Board Beta', ['Board Carol']);
      console.info('SCRUM-135 browser: both groups entered');
      try {
        await Promise.all(
          [a, b, c].map((browser) =>
            until(() => browser.evaluate<boolean>(hasSequence(0)), 'Group source/board missing'),
          ),
        );
      } catch (error) {
        for (const [index, browser] of [a, b, c].entries())
          console.info(
            'SCRUM-135 group readiness',
            index,
            browser.errors(),
            await browser.evaluate(`({
            statuses: [...document.querySelectorAll('[role=status], [role=alert]')].map(el => el.textContent),
            videos: [...document.querySelectorAll('video')].map(el => ({ readyState: el.readyState, width: el.videoWidth, height: el.videoHeight })),
            sequences: [...document.querySelectorAll('canvas[data-main-board-sequence]')].map(el => el.dataset.mainBoardSequence)
          })`),
          );
        throw error;
      }
      const time = () =>
        a.evaluate<number>(
          `document.querySelector('video[aria-label="Hình ảnh sân khấu"]').currentTime`,
        );
      const before = await time();
      if (manual) {
        await reviewManually([host, a, b, c]);
        return;
      }
      async function draw(browser: typeof host, sequence: number) {
        if (
          !(await browser.evaluate<boolean>(
            `document.querySelector('${canvas}').classList.contains('pointer-events-auto')`,
          ))
        )
          await browser.click('Vẽ trên màn hình');
        const point = await browser.evaluate<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('${canvas}').getBoundingClientRect();
          return { x: r.x + r.width * .4, y: r.y + r.height * .5 }; })()`);
        await browser.cdp('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          button: 'left',
          clickCount: 1,
          ...point,
        });
        await browser.cdp('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          button: 'left',
          clickCount: 1,
          ...point,
        });
        await until(
          () => browser.evaluate<boolean>(`${hasSequence(sequence)} && ${hasInk}`),
          'Own stroke missing',
        ).catch(async (error) => {
          console.info('SCRUM-135 draw diagnostic', {
            errors: browser.errors(),
            timing: browser.boardTiming(),
            view: await browser.evaluate(
              `({ statuses: [...document.querySelectorAll('[role=status]')].map(el => el.textContent), sequences: [...document.querySelectorAll('${canvas}')].map(el => el.dataset.mainBoardSequence) })`,
            ),
          });
          throw error;
        });
      }
      await draw(a, 1);
      await until(
        () => b.evaluate<boolean>(`${hasSequence(1)} && ${hasInk}`),
        'Bob did not receive Alice stroke',
      );
      await draw(b, 2);
      await until(
        () => a.evaluate<boolean>(`${hasSequence(2)} && ${hasInk}`),
        'Alice did not receive Bob stroke',
      );
      await until(
        () => host.evaluate<boolean>(hasSequence(0)),
        'MAIN snapshot not ready for isolation assertion',
      );
      assert(
        await c.evaluate<boolean>(`${hasSequence(0)} && !${hasInk}`),
        'Another group received private ink',
      );
      assert(
        await host.evaluate<boolean>(`${hasSequence(0)} && !${hasInk}`),
        'MAIN received group ink',
      );
      await a.click('Hoàn tác nét của tôi');
      await until(() => b.evaluate<boolean>(hasSequence(3)), 'Bob did not receive Alice undo');
      await b.click('Hoàn tác nét của tôi');
      await until(
        () => a.evaluate<boolean>(`${hasSequence(4)} && !${hasInk}`),
        'Alice did not receive Bob undo',
      );
      await draw(a, 5);
      if (captureMode) await verifyBoardChat(a, b, c, host, 'discussion-live');
      if (frameMode) {
        await a.click('Tạm dừng hình của nhóm');
        const frozen =
          "(() => { const c = document.querySelector('[data-board-frame-id]'); const i = document.querySelector('img[alt=\"Hình đã tạm dừng của nhóm\"]'); return Boolean(c?.dataset.boardFrameId && i?.naturalWidth > 0); })()";
        await Promise.all([
          until(() => a.evaluate<boolean>(frozen), 'Alice FRAME not loaded'),
          until(() => b.evaluate<boolean>(frozen), 'Bob FRAME not loaded'),
        ]);
        const frameId = "document.querySelector('[data-board-frame-id]').dataset.boardFrameId";
        assert.equal(await a.evaluate<string>(frameId), await b.evaluate<string>(frameId));
        await draw(a, 8);
        await draw(b, 9);
        await until(() => a.evaluate<boolean>(hasSequence(9)), 'Frozen ink not shared');
        if (captureMode) await verifyBoardChat(a, b, c, host, 'discussion-frozen');
        assert(await c.evaluate<boolean>(hasSequence(0)), 'FRAME leaked to another group');
        assert(await host.evaluate<boolean>(hasSequence(0)), 'FRAME leaked to MAIN');
        await until(async () => (await time()) > before, 'Video stopped while FROZEN');
        await mkdir('test-results/scrum136-frame-browser', { recursive: true });
        const screenshot = await a.cdp<{ data: string }>('Page.captureScreenshot', {
          format: 'png',
        });
        await writeFile(
          'test-results/scrum136-frame-browser/frozen.png',
          Buffer.from(screenshot.data, 'base64'),
        );
      } else {
        await a.click('Tạm dừng hình của nhóm');
        await until(
          () =>
            b.evaluate<boolean>(
              "document.body.innerText.includes('Đang giữ chỗ; hình vẫn trực tiếp.')",
            ),
          'Reservation not delivered',
        );
        assert.equal(
          await a.evaluate<boolean>("document.body.innerText.includes('Đã đóng băng')"),
          false,
        );
        await a.click('Hủy giữ chỗ');
        await until(
          () =>
            b.evaluate<boolean>(
              "!document.body.innerText.includes('Đang giữ chỗ; hình vẫn trực tiếp.')",
            ),
          'Cancel not delivered',
        );
        await until(
          async () => (await time()) > before,
          'Media stopped while drawing or reserving intent',
        );
        const expiryReads = [a.boardSnapshots(), b.boardSnapshots()];
        assert(
          expiryReads.every((count) => count > 0),
          'Board snapshot instrumentation missing',
        );
        await a.click('Tạm dừng hình của nhóm');
        await until(
          () =>
            b.evaluate<boolean>(
              "document.body.innerText.includes('Đang giữ chỗ; hình vẫn trực tiếp.')",
            ),
          'Second reservation not delivered',
        );
        await delay(2000);
        for (const browser of [a, b]) {
          assert(await browser.evaluate<boolean>(hasInk), 'Clock skew hid LIVE ink before its TTL');
          assert(
            await browser.evaluate<boolean>(
              "document.body.innerText.includes('Đang giữ chỗ; hình vẫn trực tiếp.')",
            ),
            'Clock skew expired intent early',
          );
        }
        await delay(29_000);
        for (const [index, browser] of [a, b].entries()) {
          await until(
            () => browser.evaluate<boolean>(`!${hasInk}`),
            'LIVE ink survived server TTL',
          );
          await until(
            () =>
              browser.evaluate<boolean>(
                "!document.body.innerText.includes('Đang giữ chỗ; hình vẫn trực tiếp.')",
              ),
            'Intent survived server TTL',
          );
          assert(
            browser.boardSnapshots() - expiryReads[index]! <= 5,
            'Intent expiry caused a snapshot loop',
          );
        }
        console.info(
          'SCRUM-135 clock skew: +60000/-60000 ms, LIVE/intent expiry PASS; snapshot deltas',
          [a.boardSnapshots() - expiryReads[0]!, b.boardSnapshots() - expiryReads[1]!],
        );
      }
      await b.click('Người tham gia');
      await b.evaluate("document.querySelector('.discussion-controls').open = true; true");
      await b.click('Về phòng chung');
      await until(
        () => b.evaluate<boolean>("document.body.innerText.includes('Phòng chung')"),
        'Bob not back in MAIN',
      );
      await b.click('Người tham gia');
      await until(
        () => b.evaluate<boolean>(`${hasSequence(0)} && !${hasInk}`),
        'Old private cache survived return',
      );
      assert.equal(
        await b.evaluate<boolean>("document.body.innerText.includes('Vẽ trên màn hình')"),
        false,
      );
      await host.click('Dừng chia sẻ màn hình');
      if (frameMode) {
        assert(
          await a.evaluate<boolean>(
            'Boolean(document.querySelector(\'img[alt="Hình đã tạm dừng của nhóm"]\')?.naturalWidth)',
          ),
          'Source end discarded FRAME',
        );
        await a.click('Cho nhóm trở lại trực tiếp');
      }
      await until(
        () =>
          a.evaluate<boolean>(
            `!document.querySelector('img[alt="Hình đã tạm dừng của nhóm"]') && (!document.querySelector('${canvas}') || document.querySelector('${canvas}').classList.contains('opacity-0'))`,
          ),
        'Ended source or resumed FRAME remained visible',
      );
    } finally {
      for (const close of closers.reverse()) await close();
    }
  },
  manual ? 1_300_000 : 180_000,
);
