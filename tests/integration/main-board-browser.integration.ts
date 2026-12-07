import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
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
  for (let i = 0; i < 120; i++) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(label);
}

async function startBrowser(cookie: string, closers: (() => Promise<void>)[]) {
  const temp = await realpath(tmpdir());
  const profile = await mkdtemp(join(temp, 'colearnia-board-'));
  const child = spawn(
    chrome!,
    [
      '--headless',
      '--disable-background-networking',
      '--no-first-run',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--window-size=1280,800',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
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
  const pending = new Map<
    number,
    (result: { result?: unknown; error?: { message: string } }) => void
  >();
  socket.addEventListener('message', ({ data }) => {
    const result = JSON.parse(String(data)) as {
      id?: number;
      method?: string;
      params?: { response?: { payloadData?: string } };
      result?: unknown;
      error?: { message: string };
    };
    if (result.method === 'Page.javascriptDialogOpening') dialogOpen = true;
    if (result.method === 'Network.webSocketFrameReceived') {
      const frame = result.params?.response?.payloadData;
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
    try {
      return await new Promise<T>((resolve, reject) => {
        pending.set(key, ({ result, error }) =>
          error ? reject(new Error(error.message)) : resolve(result as T),
        );
        socket.send(JSON.stringify({ id: key, method, params }));
      });
    } finally {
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
        !el.disabled && el.getClientRects().length &&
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

it.skipIf(!chrome)(
  'syncs MAIN overlay between two authenticated browsers over the mounted runtime',
  async () => {
    const fixture = await setup({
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
      const point = await host.evaluate<{ x: number; y: number; end: number }>(`(() => {
      const r = document.querySelector('${canvas}').getBoundingClientRect();
      return { x:r.x+r.width*.25, y:r.y+r.height*.5, end:r.x+r.width*.65 };
    })()`);
      await host.evaluate(`(() => {
        window.boardPointerEvents = [];
        const board = document.querySelector('${canvas}');
        for (const kind of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'lostpointercapture'])
          board.addEventListener(kind, () => window.boardPointerEvents.push(kind));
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
      return c && c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((v,i) => i%4===3 && v>0);
    })()`;
      await Promise.all([
        until(
          () => host.evaluate<boolean>(`${hasSequence(1)} && ${hasInk}`),
          'Host did not paint its committed stroke',
        ).catch(async (error: unknown) => {
          const events = await host.evaluate<string[]>('window.boardPointerEvents');
          throw new Error(`Host stroke pointer events: ${events.join(', ')}`, { cause: error });
        }),
        until(
          () => member.evaluate<boolean>(`${hasSequence(1)} && ${hasInk}`),
          'Member did not paint the same stroke',
        ),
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
