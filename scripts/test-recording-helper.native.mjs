// Linux native proof for the streaming-helper/M2-writer boundary, not app ACL or R2 evidence.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  openRecordingHelper,
  preflightRecordingHelper,
} from '/server/recording/recording-helper.js';
import { openRecordingWriter } from '/server/recording/recording-writer.js';

await preflightRecordingHelper('/usr/bin/python3', '/spikes/recording-helper.py');
const root = await mkdtemp(join(tmpdir(), 'scrum123-native-'));
try {
  for (const withRtp of [false, true]) {
    const path = join(root, withRtp ? 'dynamic.mp4' : 'zero.mp4');
    let complete;
    const writer = await openRecordingWriter({
      path,
      reservedBytes: 32 * 1024 * 1024,
      maxChunkBytes: 1024 * 1024,
      leaseExpiresAt: Date.now() + 90_000,
      now: Date.now,
      async onClosed(bytes, valid) {
        complete = { bytes, valid };
      },
    });
    let failure = false;
    const helper = openRecordingHelper({
      python: '/usr/bin/python3',
      script: '/spikes/recording-helper.py',
      async write(chunk) {
        await wait(4);
        await writer.write(chunk);
      },
      fault() {
        failure = true;
      },
    });
    let fixture;
    let call;
    try {
      await helper.ready;
      if (withRtp) {
        fixture = spawn(process.execPath, ['/opt/fixture/dynamic.mjs'], {
          stdio: ['pipe', 'pipe', 'inherit'],
        });
        const messages = createInterface({ input: fixture.stdout })[Symbol.asyncIterator]();
        assert.equal(JSON.parse((await messages.next()).value).event, 'ready');
        let id = 0;
        call = async (command) => {
          fixture.stdin.write(JSON.stringify({ ...command, id: ++id }) + '\n');
          return JSON.parse((await messages.next()).value);
        };
        for (const [name, port] of [
          ['screenA', 30200],
          ['mic', 30210],
        ]) {
          const result = await call({ op: 'add', name, port });
          assert.ok(result.descriptor);
          await helper.add({
            ...result.descriptor,
            participantId: 'actorA',
            sourceKind: name.startsWith('screen') ? 'SCREEN' : 'MIC',
          });
          await call({ op: 'start', name, generation: result.descriptor.generation });
        }
        await wait(2000);
        await helper.remove('screenA', 1);
        await call({ op: 'remove', name: 'screenA', generation: 1 });
        const next = await call({ op: 'add', name: 'screenB', port: 30220 });
        await helper.add({ ...next.descriptor, participantId: 'actorB', sourceKind: 'SCREEN' });
        await call({ op: 'start', name: 'screenB', generation: next.descriptor.generation });
      }
      await wait(2000);
      const before = performance.now();
      await helper.cut();
      const cutMs = performance.now() - before;
      if (call) await call({ op: 'stop' });
      await helper.drain();
      await writer.close();
      assert.equal(failure, false);
      assert.equal(complete.valid, true);
      assert.ok(complete.bytes > 0);
      const probe = JSON.parse(
        execFileSync(
          'ffprobe',
          ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(probe.streams.find((item) => item.codec_type === 'video').codec_name, 'h264');
      assert.equal(probe.streams.find((item) => item.codec_type === 'audio').codec_name, 'aac');
      assert.equal(probe.streams[0].width, 1280);
      assert.equal(probe.streams[0].height, 720);
      assert.ok(Number(probe.format.duration) >= 1);
      execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'null', '-'], { stdio: 'pipe' });
      if (withRtp) {
        const pixelAt = (seconds) =>
          execFileSync('ffmpeg', [
            '-v',
            'error',
            '-ss',
            String(seconds),
            '-i',
            path,
            '-vf',
            'crop=2:2:640:360',
            '-frames:v',
            '1',
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            'pipe:1',
          ]);
        const red = pixelAt(1),
          blue = pixelAt(Number(probe.format.duration) - 0.5);
        assert.ok(red[0] > 100 && red[0] > red[2] * 2, 'first share is red');
        assert.ok(blue[2] > 100 && blue[2] > blue[0] * 2, 'seek after replacement sees blue share');
        const pcm = execFileSync('ffmpeg', [
          '-v',
          'error',
          '-ss',
          '1',
          '-i',
          path,
          '-t',
          '1',
          '-vn',
          '-ac',
          '1',
          '-ar',
          '8000',
          '-f',
          'f32le',
          'pipe:1',
        ]);
        let energy = 0;
        for (let offset = 0; offset + 4 <= pcm.length; offset += 4)
          energy += pcm.readFloatLE(offset) ** 2;
        assert.ok(
          Math.sqrt(energy / (pcm.length / 4)) > 0.001,
          'RTP mic is audible in encoded output',
        );
      }
      console.log(
        JSON.stringify({
          case: withRtp ? 'dynamic-rtp' : 'zero-source',
          ...complete,
          duration: probe.format.duration,
          cutMs,
        }),
      );
    } finally {
      await helper.kill();
      await writer.cancel();
      if (fixture) {
        const exited = once(fixture, 'close');
        fixture.stdin.end();
        const timer = setTimeout(() => fixture.kill('SIGKILL'), 2000);
        await exited;
        clearTimeout(timer);
      }
    }
  }
  let failedResolve;
  const failed = new Promise((resolve) => {
    failedResolve = resolve;
  });
  let rejectedOutput;
  const boundedWriter = await openRecordingWriter({
    path: join(root, 'capacity.mp4'),
    reservedBytes: 512,
    maxChunkBytes: 1024 * 1024,
    leaseExpiresAt: Date.now() + 10_000,
    now: Date.now,
    async onClosed(bytes, valid) {
      rejectedOutput = { bytes, valid };
    },
  });
  const failingHelper = openRecordingHelper({
    python: '/usr/bin/python3',
    script: '/spikes/recording-helper.py',
    write: boundedWriter.write,
    fault() {
      failedResolve();
    },
  });
  const failureTimer = setTimeout(() => failedResolve(new Error('Missing capacity fault')), 10_000);
  try {
    await failingHelper.ready.catch(() => {});
    const failure = await failed;
    if (failure instanceof Error) throw failure;
    await failingHelper.kill();
    await boundedWriter.cancel();
    assert.equal(rejectedOutput.valid, false);
    assert.ok(rejectedOutput.bytes <= 512);
    console.log(JSON.stringify({ case: 'writer-capacity', ...rejectedOutput }));
  } finally {
    clearTimeout(failureTimer);
    await failingHelper.kill();
    await boundedWriter.cancel();
  }
} finally {
  await rm(root, { recursive: true });
}
