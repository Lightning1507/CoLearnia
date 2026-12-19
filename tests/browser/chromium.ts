import { spawn } from 'node:child_process';
import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { once } from 'node:events';

// Local CDP only; isolated profiles/cookies, no remote accounts or package downloads.
export async function chromium() {
  const candidates = [
    process.env.COLEARNIA_BROWSER_EXECUTABLE,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ];
  let executable: string | undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      await access(candidate);
      executable = candidate;
      break;
    } catch {
      /* try next local browser */
    }
  }
  if (!executable)
    throw new Error('Set COLEARNIA_BROWSER_EXECUTABLE to an installed Chromium browser');
  const directory = await mkdtemp(join(tmpdir(), 'colearnia-scrum119-browser-'));
  const cleanDirectory = async () => {
    const path = resolve(directory),
      inside = relative(resolve(tmpdir()), path);
    if (inside.startsWith('..') || !inside.startsWith('colearnia-scrum119-browser-'))
      throw new Error('Unexpected browser cleanup path');
    await rm(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  const child = spawn(
    executable,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${directory}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  const stopChild = async () => {
    if (child.pid && child.exitCode === null) {
      child.kill();
      await Promise.race([once(child, 'exit'), new Promise((done) => setTimeout(done, 2000))]);
    }
  };
  const endpoint = await new Promise<string>((yes, no) => {
    const timer = setTimeout(() => {
      child.kill();
      no(new Error('Chromium startup timeout'));
    }, 20_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      no(error);
    });
    child.stderr.on('data', (chunk) => {
      const url = /DevTools listening on (ws:\/\/[^\s]+)/.exec(String(chunk))?.[1];
      if (url) {
        clearTimeout(timer);
        yes(url);
      }
    });
  }).catch(async (error: unknown) => {
    await stopChild();
    await cleanDirectory();
    throw error;
  });
  const socket = new WebSocket(endpoint);
  await new Promise<void>((yes, no) => {
    const timer = setTimeout(() => no(new Error('CDP connection timeout')), 5000);
    socket.onopen = () => {
      clearTimeout(timer);
      yes();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      no(new Error('CDP connection failed'));
    };
  }).catch(async (error: unknown) => {
    socket.close();
    await stopChild();
    await cleanDirectory();
    throw error;
  });
  let sequence = 0;
  const wire = new Map<string, { event: string; error?: string }[]>();
  const pending = new Map<
    number,
    {
      yes(value: Record<string, unknown>): void;
      no(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  socket.onmessage = (event) => {
    const reply = JSON.parse(String(event.data)) as {
      sessionId?: string;
      method?: string;
      params?: { response?: { payloadData?: string } };
      id?: number;
      error?: { message: string };
      result?: Record<string, unknown>;
    };
    if (reply.sessionId && reply.method?.startsWith('Network.webSocketFrame')) {
      const payload = reply.params?.response?.payloadData;
      if (payload && (payload.startsWith('42') || payload.startsWith('43'))) {
        const start = payload.indexOf('[');
        if (start >= 0) {
          try {
            const data = JSON.parse(payload.slice(start)) as unknown[];
            const first = data[0];
            const code =
              first && typeof first === 'object' && 'error' in first
                ? (first.error as { code?: unknown })?.code
                : undefined;
            const entry =
              typeof first === 'string'
                ? { event: first }
                : typeof code === 'string'
                  ? { event: 'ACK', error: code }
                  : undefined;
            if (entry) {
              const entries = wire.get(reply.sessionId) ?? [];
              entries.push(entry);
              wire.set(reply.sessionId, entries.slice(-40));
            }
          } catch {
            /* Keep only event names/error codes, never packet bodies or credentials. */
          }
        }
      }
    }
    const request = reply.id ? pending.get(reply.id) : undefined;
    if (!request || !reply.id) return;
    pending.delete(reply.id);
    clearTimeout(request.timer);
    if (reply.error) request.no(new Error(reply.error.message));
    else request.yes(reply.result ?? {});
  };
  socket.onclose = () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.no(new Error('Browser closed'));
    }
    pending.clear();
  };
  const rpc = (method: string, params: object = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((yes, no) => {
      if (socket.readyState !== WebSocket.OPEN) {
        no(new Error('Browser closed'));
        return;
      }
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        no(new Error(`CDP timeout: ${method}`));
      }, 30_000);
      pending.set(id, { yes, no, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  return {
    async page(url: string, cookie: string, beforeLoadScript?: string) {
      const context = await rpc('Target.createBrowserContext');
      const target = await rpc('Target.createTarget', {
        url: 'about:blank',
        browserContextId: context.browserContextId,
      });
      const { sessionId } = await rpc('Target.attachToTarget', {
        targetId: target.targetId,
        flatten: true,
      });
      const session = String(sessionId);
      await rpc('Page.enable', {}, session);
      await rpc('Network.enable', {}, session);
      for (const entry of cookie.split('; ')) {
        const separator = entry.indexOf('=');
        if (separator < 1) continue;
        await rpc(
          'Network.setCookie',
          {
            url: new URL(url).origin,
            name: entry.slice(0, separator),
            value: entry.slice(separator + 1),
            httpOnly: true,
            secure: true,
            path: '/',
          },
          session,
        );
      }
      if (beforeLoadScript)
        await rpc('Page.addScriptToEvaluateOnNewDocument', { source: beforeLoadScript }, session);
      await rpc('Page.navigate', { url }, session);
      return {
        protocolDiagnostics: () => wire.get(session) ?? [],
        async pressEscape() {
          for (const type of ['keyDown', 'keyUp'])
            await rpc(
              'Input.dispatchKeyEvent',
              { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
              session,
            );
        },
        async pressTab(shift = false) {
          await rpc(
            'Input.dispatchKeyEvent',
            {
              type: 'keyDown',
              key: 'Tab',
              code: 'Tab',
              windowsVirtualKeyCode: 9,
              modifiers: shift ? 8 : 0,
            },
            session,
          );
          await rpc(
            'Input.dispatchKeyEvent',
            {
              type: 'keyUp',
              key: 'Tab',
              code: 'Tab',
              windowsVirtualKeyCode: 9,
              modifiers: shift ? 8 : 0,
            },
            session,
          );
        },
        async viewport(width: number, height: number) {
          await rpc(
            'Emulation.setDeviceMetricsOverride',
            { width, height, deviceScaleFactor: 1, mobile: false },
            session,
          );
        },
        async screenshot(): Promise<string> {
          const result = await rpc('Page.captureScreenshot', { format: 'png' }, session);
          return String(result.data);
        },
        async evaluate<T>(expression: string): Promise<T> {
          const reply = await rpc(
            'Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true, userGesture: true },
            session,
          );
          if (reply.exceptionDetails)
            throw new Error(
              `Browser probe failed: ${String((reply.exceptionDetails as { exception?: { description?: string } }).exception?.description ?? 'exception')}`,
            );
          return (reply.result as { value: T }).value;
        },
      };
    },
    async close() {
      try {
        await rpc('Browser.close');
      } catch {
        /* process may close first */
      }
      socket.close();
      await stopChild();
      for (const request of pending.values()) {
        clearTimeout(request.timer);
        request.no(new Error('Browser closed'));
      }
      await cleanDirectory();
    },
  };
}
