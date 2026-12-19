import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { cpus, platform, release, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [chrome, url = 'http://127.0.0.1:5193/test/browser/stage-board/'] = process.argv.slice(2);
assert(chrome, 'Pass the local Chromium executable as the first argument.');
const temp = await realpath(tmpdir());
const profile = await mkdtemp(join(temp, 'colearnia-board-'));
const browser = spawn(
  chrome,
  [
    '--headless',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: 'ignore', windowsHide: true },
);

async function until(test, message) {
  for (let i = 0; i < 120; i++) {
    const result = await test();
    if (result) return result;
    await delay(50);
  }
  throw new Error(message);
}

let socket;
try {
  const port = await until(
    async () =>
      (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => ''))
        .split('\n')[0]
        ?.trim(),
    'Chromium did not start',
  );
  const base = `http://127.0.0.1:${port}`;
  const version = await (await fetch(`${base}/json/version`)).json();
  const [page] = await (await fetch(`${base}/json/list`)).json();
  socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  let sequence = 0;
  const requests = new Map();
  socket.addEventListener('message', ({ data }) => {
    const response = JSON.parse(data);
    const request = requests.get(response.id);
    if (!request) return;
    requests.delete(response.id);
    if (response.error) request.reject(new Error(response.error.message));
    else request.resolve(response.result);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++sequence;
      requests.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const response = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    assert(!response.exceptionDetails, response.result.description);
    return response.result.value;
  };
  const viewport = (width, height, deviceScaleFactor) =>
    send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false });
  const board = "document.querySelector('.live-stage-video-frame canvas')";
  const waitForBoard = () =>
    until(() => evaluate(`${board}?.width > 0`), 'RoomShell did not mount a ready overlay');
  const rect = (selector) =>
    evaluate(`document.querySelector('${selector}').getBoundingClientRect().toJSON()`);
  const click = (selector) => evaluate(`document.querySelector('${selector}').click()`);
  const toggleDrawing = () => evaluate(`document.querySelector('button[aria-pressed]').click()`);
  const alpha = (x, y) =>
    evaluate(`(() => {
    const canvas = ${board};
    return canvas.getContext('2d').getImageData(
      Math.floor(canvas.width * ${x}), Math.floor(canvas.height * ${y}), 1, 1,
    ).data[3];
  })()`);
  const mouse = (type, x, y) =>
    send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button: type === 'mouseMoved' ? 'none' : 'left',
      buttons: type === 'mouseReleased' ? 0 : 1,
      clickCount: 1,
    });
  const canvasRect = () => rect('.live-stage-video-frame canvas');
  const draw = async (points) => {
    for (let i = 0; i < points.length; i++) {
      const [x, y] = points[i];
      await mouse(
        i === 0 ? 'mousePressed' : i === points.length - 1 ? 'mouseReleased' : 'mouseMoved',
        x,
        y,
      );
    }
  };
  const compareGeometry = async (aspect) => {
    const video = await rect('.live-stage-video-frame video');
    const canvas = await canvasRect();
    const width = Math.min(video.width, video.height * aspect);
    const height = width / aspect;
    for (const [actual, expected] of [
      [canvas.width, width],
      [canvas.height, height],
      [canvas.left, video.left + (video.width - width) / 2],
      [canvas.top, video.top + (video.height - height) / 2],
    ])
      assert(Math.abs(actual - expected) <= 1.5, `${actual} differs from ${expected}`);
    return { canvas, video };
  };

  await viewport(1550, 950, 1);
  await send('Page.navigate', { url });
  await waitForBoard();
  await toggleDrawing();
  const ratios = [];
  for (const [ratio, selector] of [
    [16 / 9, '#wide'],
    [4 / 3, '#narrow'],
  ]) {
    if (selector === '#narrow') {
      await click(selector);
      await waitForBoard();
      await toggleDrawing();
    }
    const { canvas, video } = await compareGeometry(ratio);
    const point = (x, y) => [canvas.left + canvas.width * x, canvas.top + canvas.height * y];
    const bands = [
      [canvas.left - video.left, (video.left + canvas.left) / 2, canvas.top + canvas.height / 2],
      [
        video.right - canvas.right,
        (video.right + canvas.right) / 2,
        canvas.top + canvas.height / 2,
      ],
      [canvas.top - video.top, canvas.left + canvas.width / 2, (video.top + canvas.top) / 2],
      [
        video.bottom - canvas.bottom,
        canvas.left + canvas.width / 2,
        (video.bottom + canvas.bottom) / 2,
      ],
    ];
    for (const [gap, x, y] of bands) {
      if (gap <= 2) continue;
      await draw([[x, y], point(0.5, 0.5), point(0.55, 0.5)]);
      assert.equal(await alpha(0.5, 0.5), 0, 'Drag starting in the letterbox drew a stroke');
    }
    await draw([point(0.25, 0.5), point(0.5, 0.5), point(0.75, 0.5)]);
    await until(() => alpha(0.5, 0.5), 'Real pointer input did not draw');
    if (selector === '#wide') {
      await click('#panel');
      await until(
        async () => Math.abs((await canvasRect()).width - canvas.width) > 10,
        'Panel did not resize stage',
      );
      await compareGeometry(ratio);
      await until(() => alpha(0.5, 0.5), 'Stroke drifted after panel opened');
      await click('#panel');
      await until(
        async () => Math.abs((await canvasRect()).width - canvas.width) < 1,
        'Panel did not close',
      );
    }
    for (const [width, height, dpr] of [
      [1550, 950, 1.5],
      [1080, 790, 2],
      [1550, 950, 1],
    ]) {
      await viewport(width, height, dpr);
      const measure = () =>
        evaluate(`({
        dpr: devicePixelRatio, bitmap: ${board}.width, css: ${board}.getBoundingClientRect().width,
      })`);
      try {
        await until(async () => {
          const size = await measure();
          return Math.abs(size.bitmap - size.css * size.dpr) < 2;
        }, 'Bitmap did not resize');
      } catch (error) {
        throw new Error(JSON.stringify({ width, height, dpr, actual: await measure() }), {
          cause: error,
        });
      }
      await compareGeometry(ratio);
      await until(() => alpha(0.5, 0.5), 'Stroke drifted after viewport/DPR changed');
    }
    ratios.push({ ratio, cssWidth: canvas.width, cssHeight: canvas.height });
    if (selector === '#wide') {
      await click('#wide');
      await waitForBoard();
      assert.equal(await alpha(0.5, 0.5), 0, 'Old source revision left ink on stage');
    }
  }
  const retainedVideo = await evaluate(
    "(window.boardTestVideo = document.querySelector('video')).srcObject.id",
  );
  await click('#role');
  await until(() => evaluate(`!${board}`), 'Former host can still draw');
  assert.equal(await evaluate("document.querySelector('video') === boardTestVideo"), true);
  assert.equal(await evaluate('boardTestVideo.srcObject.id'), retainedVideo);
  await click('#role');
  await waitForBoard();
  assert.equal(await alpha(0.5, 0.5), 0, 'Old host ink survived revocation');
  await toggleDrawing();
  const touchBox = await canvasRect();
  const touch = (type, y) =>
    send('Input.dispatchTouchEvent', {
      type,
      touchPoints: y === undefined ? [] : [{ x: touchBox.left + touchBox.width / 2, y }],
    });
  const centerY = touchBox.top + touchBox.height / 2;
  await touch('touchStart', centerY);
  await touch('touchMove', centerY + 20);
  await touch('touchCancel');
  await until(async () => (await alpha(0.5, 0.5)) === 0, 'Cancelled touch retained its stroke');
  await touch('touchStart', centerY);
  await touch('touchMove', centerY + 30);
  await touch('touchEnd');
  await until(() => alpha(0.5, 0.52), 'Touch did not draw after cancellation');
  const openClear = () =>
    evaluate(`[...document.querySelectorAll('.live-stage-video-frame button')].find(
    (button) => button.textContent.trim() === 'Xóa nét vẽ',
  ).click()`);
  await openClear();
  const clearDialog = '.live-stage-video-frame dialog[open]';
  assert.equal(
    await evaluate(`document.querySelector('${clearDialog} h2').textContent`),
    'Xóa toàn bộ nét vẽ?',
  );
  await click(`${clearDialog} button:first-child`);
  assert(await alpha(0.5, 0.52), 'Cancel removed the touch stroke');
  await openClear();
  await click(`${clearDialog} button:last-child`);
  await until(async () => (await alpha(0.5, 0.52)) === 0, 'Clear retained the touch stroke');
  await evaluate(`(() => {
    const canvas = ${board};
    const counts = { frames: [], points: 0, paths: 0, lastPoints: 0, lastPaths: 0 };
    window.boardProfile = counts;
    const context = canvas.getContext('2d');
    const clear = context.clearRect.bind(context);
    const lineTo = context.lineTo.bind(context);
    const stroke = context.stroke.bind(context);
    context.clearRect = (...args) => {
      const start = performance.now();
      counts.points = counts.paths = 0;
      clear(...args);
      queueMicrotask(() => {
        counts.frames.push({ start, work: performance.now() - start });
        counts.lastPoints = counts.points;
        counts.lastPaths = counts.paths;
      });
    };
    context.lineTo = (...args) => { counts.points++; lineTo(...args); };
    context.stroke = (...args) => { counts.paths++; stroke(...args); };
  })()`);
  const workload = { strokes: 20, samplesPerStroke: 64 };
  const canvas = await canvasRect();
  const start = performance.now();
  for (let i = 0; i < workload.strokes; i++) {
    const points = Array.from({ length: workload.samplesPerStroke }, (_, j) => [
      canvas.left + canvas.width * (0.12 + (0.76 * j) / (workload.samplesPerStroke - 1)),
      canvas.top + canvas.height * (0.2 + i * 0.027 + (j % 2) * 0.01),
    ]);
    await draw(points);
  }
  await until(() => evaluate('boardProfile.lastPaths === 20'), 'Stress strokes were not rendered');
  const duration = performance.now() - start;
  const profileResult = await evaluate(`({
    ...boardProfile, bitmap: [${board}.width, ${board}.height], dpr: devicePixelRatio,
  })`);
  const samples = profileResult.frames.map(({ work }) => work).sort((a, b) => a - b);
  await click('#off');
  await until(
    () => evaluate(`!${board} && !document.querySelector('.live-stage-video-frame video')`),
    'Stopped source still has an overlay',
  );
  assert.equal(
    await evaluate('boardTestVideo.srcObject'),
    null,
    'Stage retained an old video binding',
  );
  await click('#narrow');
  await waitForBoard();
  assert.equal(await alpha(0.5, 0.5), 0, 'Reopening a source restored stale ink');
  console.log(
    JSON.stringify(
      {
        browser: version.Browser,
        os: `${platform()} ${release()}`,
        cpu: cpus()[0]?.model,
        ratios,
        workload: {
          ...workload,
          durationMs: Math.round(duration),
          inputHz: Math.round((1000 * workload.strokes * workload.samplesPerStroke) / duration),
        },
        drawFrames: samples.length,
        measuredDrawsPerSecond: +((1000 * samples.length) / duration).toFixed(1),
        p95DrawWorkMs: samples[Math.floor(samples.length * 0.95)],
        maxDrawWorkMs: samples.at(-1),
        retainedPoints: profileResult.lastPoints + profileResult.lastPaths,
        bitmap: profileResult.bitmap,
        dpr: profileResult.dpr,
      },
      null,
      2,
    ),
  );
} finally {
  socket?.close();
  if (browser.pid && browser.exitCode === null) {
    const ended = new Promise((resolve) => browser.once('exit', resolve));
    browser.kill();
    await ended;
  }
  const resolvedProfile = await realpath(profile);
  assert.equal(dirname(resolvedProfile), temp);
  assert(basename(resolvedProfile).startsWith('colearnia-board-'));
  await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
