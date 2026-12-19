// Opt-in Linux proof: real helper/encoder/RTP and decoded output, synthetic people only.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { openRecordingHelper } from '../apps/server/dist/recording/recording-helper.js';
import { openRecordingWriter } from '../apps/server/dist/recording/recording-writer.js';

const retained = process.env.COLEARNIA_RECORDING_GRID_OUTPUT;
const root = retained || (await mkdtemp(join(tmpdir(), 'colearnia-grid-')));
await mkdir(root, { recursive: true });
const path = join(root, 'recording-camera-grid.mp4');
const people = ['An', 'Bình <b>', 'Chi & Dũng', 'Đinh Việt', 'Em\u0000'].map(
  (displayName, index) => ({
    participantId: (index + 1).toString(16).padStart(24, '0'),
    displayName,
    callGeneration: 1,
  }),
);
let failure = false;
const writer = await openRecordingWriter({
  path,
  reservedBytes: 32 * 1024 * 1024,
  maxChunkBytes: 1024 * 1024,
  leaseExpiresAt: Date.now() + 90_000,
  now: Date.now,
  async onClosed() {},
});
const helper = openRecordingHelper({
  python: '/usr/bin/python3',
  script: new URL('./recording-helper.py', import.meta.url).pathname,
  write: (chunk) => writer.write(chunk),
  fault: () => {
    failure = true;
  },
});
let fixture;
const phases = {};
try {
  await helper.ready;
  const began = performance.now();
  const sampleTime = () => Math.max(0, (performance.now() - began) / 1000 - 0.35);
  await helper.participants(people);
  await wait(1500);
  phases.off = sampleTime();

  fixture = spawn(
    process.execPath,
    [new URL('../apps/server/scripts/spike-recording-dynamic-rtp.mjs', import.meta.url).pathname],
    {
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const messages = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
  assert.equal(JSON.parse((await messages.next()).value).event, 'ready');
  let sequence = 0;
  const call = async (input) => {
    fixture.stdin.write(JSON.stringify({ ...input, id: ++sequence }) + '\n');
    const next = await messages.next();
    assert.equal(next.done, false);
    return JSON.parse(next.value);
  };
  const camera = await call({ op: 'add', name: 'cameraA', port: 30300 });
  assert.ok(camera.descriptor);
  await helper.add({
    ...camera.descriptor,
    participantId: people[0].participantId,
    callGeneration: 1,
    sourceKind: 'CAMERA',
  });
  await call({ op: 'start', name: 'cameraA', generation: camera.descriptor.generation });
  await wait(2200);
  phases.on = sampleTime();

  people[0] = { ...people[0], callGeneration: 2 };
  await helper.participants(people);
  await wait(1000);
  phases.newGeneration = sampleTime();
  await helper.remove('cameraA', camera.descriptor.generation);
  await call({ op: 'remove', name: 'cameraA', generation: camera.descriptor.generation });
  await wait(800);
  phases.offAgain = sampleTime();

  const share = await call({ op: 'add', name: 'screenA', port: 30310 });
  await helper.add({
    ...share.descriptor,
    participantId: people[0].participantId,
    callGeneration: 2,
    sourceKind: 'SCREEN',
  });
  await call({ op: 'start', name: 'screenA', generation: share.descriptor.generation });
  await wait(1500);
  phases.share = sampleTime();
  await helper.remove('screenA', share.descriptor.generation);
  await call({ op: 'remove', name: 'screenA', generation: share.descriptor.generation });
  await wait(900);
  phases.backToGrid = sampleTime();

  await helper.participants([people[0]]);
  await wait(900);
  phases.single = sampleTime();
  await helper.participants([]);
  await wait(900);
  phases.empty = sampleTime();
  await helper.cut();
  await helper.participants(people); // A delayed command cannot reopen a cut capture.
  await call({ op: 'stop' });
  await helper.drain();
  await writer.close();
  assert.equal(failure, false);

  const frame = (seconds, name) => {
    const args = ['-v', 'error', '-ss', String(seconds), '-i', path, '-frames:v', '1'];
    if (retained) execFileSync('ffmpeg', [...args, '-y', join(root, name + '.png')]);
    return execFileSync('ffmpeg', [...args, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], {
      maxBuffer: 4 * 1024 * 1024,
    });
  };
  const pixel = (image, x, y) => [...image.subarray((y * 1280 + x) * 3, (y * 1280 + x) * 3 + 3)];
  const near = (rgb, expected) =>
    rgb.every((value, index) => Math.abs(value - expected[index]) < 14);
  const tile = (rgb) => near(rgb, [228, 236, 249]);
  const off = frame(phases.off, 'all-camera-off');
  assert.equal(off.length, 1280 * 720 * 3);
  assert.ok(tile(pixel(off, 100, 100)), 'camera-off person A has a colored tile');
  assert.ok(near(pixel(off, 700, 50), [229, 241, 238]), 'second tile uses app mint background');
  assert.ok(
    near(pixel(off, 1100, 550), [242, 229, 238]),
    'five people use the same 2+3 arrangement as the app',
  );
  assert.ok(near(pixel(off, 15, 25), [246, 248, 252]), 'rounded tile corner reveals stage canvas');
  assert.ok(
    near(pixel(off, 300, 177), [195, 214, 245]),
    'camera-off avatar has the app blue circle',
  );
  const on = frame(phases.on, 'camera-on');
  assert.ok(!tile(pixel(on, 100, 100)), 'real decoded camera replaces only its tile');
  assert.ok(
    pixel(on, 30, 100).some((value) => value > 80),
    'camera covers the tile edge without an added letterbox',
  );
  assert.ok(near(pixel(on, 700, 50), [229, 241, 238]), 'other camera-off person stays visible');
  const generation = frame(phases.newGeneration, 'old-generation-hidden');
  assert.ok(
    tile(pixel(generation, 100, 100)),
    'old generation camera cannot cover new connection tile',
  );
  assert.ok(
    tile(pixel(frame(phases.offAgain, 'camera-off-again'), 100, 100)),
    'camera off restores its tile',
  );
  const shareFrame = frame(phases.share, 'share-with-camera-tiles');
  const sharePixel = pixel(shareFrame, 400, 300);
  assert.ok(
    sharePixel[0] > 100 && sharePixel[0] > sharePixel[2] * 2,
    'share occupies the large area',
  );
  assert.ok(tile(pixel(shareFrame, 1080, 40)), 'camera-off participant remains beside share');
  assert.ok(
    tile(pixel(frame(phases.backToGrid, 'share-stopped-grid'), 100, 100)),
    'stopping share restores grid layout',
  );
  assert.ok(
    tile(pixel(frame(phases.single, 'single-person'), 1100, 550)),
    'remaining participant uses the full grid',
  );
  assert.ok(
    near(pixel(frame(phases.empty, 'empty-main'), 100, 100), [246, 248, 252]),
    'leaving MAIN removes participant tiles',
  );
  execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { stdio: 'pipe' });
  if (retained)
    await writeFile(
      join(root, 'grid-native-result.json'),
      JSON.stringify({ result: 'PASS', people: 5, phases, synthetic: true }, null, 2),
    );
  console.log(
    'PASS: native camera grid/off/on/generation/revoke, MP4 decode and cut/drain; synthetic RTP, not browser/R2 evidence.',
  );
} finally {
  if (fixture && fixture.exitCode === null) {
    const exited = once(fixture, 'exit');
    fixture.kill('SIGTERM');
    const timer = setTimeout(() => fixture.kill('SIGKILL'), 2000).unref();
    await exited;
    clearTimeout(timer);
  }
  await helper.kill();
  await writer.cancel();
  if (!retained) await rm(root, { recursive: true });
}
