// SCRUM-122 synthetic MAIN source driver. No auth bypass or product recorder entry.
// A single worker/router exports real RTP/RTCP. Production admission is a separate gate.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createWorker, version } from 'mediasoup';

const ip = '127.0.0.1';
const codec = (audio) =>
  audio
    ? { mimeType: 'audio/opus', clockRate: 48000, channels: 2 }
    : { mimeType: 'video/VP8', clockRate: 90000 };
const catalog = {
  screenA: { kind: 'video', scope: 'MAIN', input: 'color=c=red:size=320x240:rate=15' },
  screenB: { kind: 'video', scope: 'MAIN', input: 'color=c=blue:size=320x240:rate=15' },
  cameraA: { kind: 'video', scope: 'MAIN', input: 'smptebars=size=160x120:rate=15' },
  cameraB: { kind: 'video', scope: 'MAIN', input: 'testsrc2=size=160x120:rate=15' },
  marker: {
    kind: 'video',
    scope: 'MAIN',
    input:
      'color=c=black:size=320x240:rate=15,drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable=lt(mod(t\\,1)\\,0.12)',
  },
  mic: { kind: 'audio', scope: 'MAIN', input: 'sine=frequency=440:sample_rate=48000' },
  privateCamera: { kind: 'video', scope: 'ACTIVITY', input: 'color=c=green:size=160x120' },
};
const worker = await createWorker({ logLevel: 'error' });
const router = await worker.createRouter({ mediaCodecs: [codec(false), codec(true)] });
const held = new Map();
const generations = new Map();
const children = new Set();
let stopping = false;

async function closeSource(source) {
  // Close media authority before waiting for synthetic publishers to exit.
  source.consumer.close();
  source.output.close();
  source.producer.close();
  source.input.close();
  if (source.child && source.child.exitCode === null && source.child.signalCode === null) {
    const exited = once(source.child, 'close');
    source.child.kill('SIGTERM');
    const timer = setTimeout(() => source.child.kill('SIGKILL'), 1500);
    await exited;
    clearTimeout(timer);
  }
}

async function add(command) {
  const config = catalog[command.name];
  // These are fixture-owned scope facts; do not treat this catalog as product ACL evidence.
  if (!config || config.scope !== 'MAIN') return { error: 'SOURCE_NOT_MAIN' };
  if (stopping) return { error: 'INPUT_STOPPED' };
  if (held.has(command.name)) return { error: 'SOURCE_ALREADY_HELD' };
  assert.ok(
    Number.isInteger(command.port) && command.port >= 20000 && command.port < 60000,
    'Use loopback ports in the fixture range',
  );
  const generation = (generations.get(command.name) ?? 0) + 1;
  generations.set(command.name, generation);
  const audio = config.kind === 'audio';
  const create = (comedia) =>
    router.createPlainTransport({
      listenInfo: { protocol: 'udp', ip },
      rtcpListenInfo: { protocol: 'udp', ip },
      comedia,
      rtcpMux: false,
      enableSctp: false,
    });
  const input = await create(true);
  const output = await create(false);
  const encodingCodec = { ...codec(audio), payloadType: audio ? 111 : 96 };
  const ssrc = 100000 + generations.size * 1000 + generation;
  const producer = await input.produce({
    kind: config.kind,
    rtpParameters: { codecs: [encodingCodec], encodings: [{ ssrc }] },
  });
  const consumer = await output.consume({
    producerId: producer.id,
    paused: true,
    rtpCapabilities: {
      codecs: router.rtpCapabilities.codecs.filter(
        ({ mimeType }) => mimeType === codec(audio).mimeType,
      ),
    },
  });
  await output.connect({ ip, port: command.port, rtcpPort: command.port + 1 });
  const source = { config, generation, input, output, producer, consumer };
  held.set(command.name, source);
  return {
    descriptor: {
      name: command.name,
      generation,
      kind: config.kind,
      scope: 'MAIN',
      ip,
      rtpPort: command.port,
      rtcpPort: command.port + 1,
      rtpParameters: consumer.rtpParameters,
    },
  };
}

function publisherArgs(source, pairedMic) {
  const { config } = source;
  const target = (entry) =>
    `rtp://${ip}:${entry.input.tuple.localPort}?rtcpport=${entry.input.rtcpTuple.localPort}`;
  const args = [
    '-nostdin',
    '-v',
    'error',
    '-filter_threads',
    '1',
    '-filter_complex_threads',
    '1',
    '-re',
    '-f',
    'lavfi',
    '-i',
    config.input,
  ];
  if (pairedMic)
    args.push(
      '-re',
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=if(lt(mod(t\\,1)\\,0.12)\\,0.6*sin(2*PI*1000*t)\\,0):s=48000',
    );
  args.push('-map', '0:0');
  if (config.kind === 'audio') args.push('-c:a', 'libopus', '-ac', '2');
  else args.push('-c:v', 'libvpx', '-threads', '1', '-deadline', 'realtime', '-g', '15');
  args.push(
    '-f',
    'rtp',
    '-payload_type',
    config.kind === 'audio' ? '111' : '96',
    '-ssrc',
    String(source.producer.rtpParameters.encodings[0].ssrc),
    target(source),
  );
  if (pairedMic)
    args.push(
      '-map',
      '1:0',
      '-c:a',
      'libopus',
      '-ac',
      '2',
      '-f',
      'rtp',
      '-payload_type',
      '111',
      '-ssrc',
      String(pairedMic.producer.rtpParameters.encodings[0].ssrc),
      target(pairedMic),
    );
  return args;
}

async function command(input) {
  if (input.op === 'add') return add(input);
  if (input.op === 'stop') {
    stopping = true;
    const all = [...held.values()];
    held.clear();
    await Promise.all(all.map(closeSource));
    return { inputStopped: true, heldSources: held.size };
  }
  if (input.op === 'finish') return { finished: true };
  const source = held.get(input.name);
  if (!source || source.generation !== input.generation) return { error: 'STALE_SOURCE' };
  if (input.op === 'remove') {
    held.delete(input.name);
    await closeSource(source);
    return { removed: true };
  }
  if (input.op !== 'start') return { error: 'UNKNOWN_OPERATION' };
  if (source.child) return { error: 'ALREADY_STARTED' };
  const pairedMic = input.pairedMic ? held.get('mic') : undefined;
  if (input.pairedMic && (!pairedMic || pairedMic.child)) return { error: 'INVALID_PAIR' };
  await source.consumer.resume();
  if (pairedMic) await pairedMic.consumer.resume();
  const child = spawn('ffmpeg', publisherArgs(source, pairedMic), {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  children.add(child);
  child.once('close', () => children.delete(child));
  source.child = child;
  if (pairedMic) pairedMic.child = child;
  return { started: true, pairedMarker: Boolean(pairedMic), pid: child.pid };
}

console.log(JSON.stringify({ event: 'ready', node: process.versions.node, mediasoup: version }));
try {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const input = JSON.parse(line);
    const result = await command(input);
    console.log(JSON.stringify({ id: input.id, ...result }));
    if (input.op === 'finish') {
      lines.close();
      process.stdin.destroy();
      break;
    }
  }
} finally {
  for (const source of held.values()) await closeSource(source);
  for (const child of children) child.kill('SIGKILL');
  worker.close();
}
