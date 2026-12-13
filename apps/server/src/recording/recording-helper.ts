import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import type { types as Media } from 'mediasoup';

// Public MAIN roster only. Never pass auth, membership or native media objects.
export type RecordingParticipant = {
  participantId: string;
  displayName: string;
  callGeneration: number;
};

export type RecordingInput = {
  name: string;
  generation: number;
  kind: 'audio' | 'video';
  scope: 'MAIN';
  ip: '127.0.0.1';
  rtpPort: number;
  rtcpPort: number;
  rtpParameters: Media.RtpParameters;
  participantId: string;
  sourceKind: string;
  callGeneration?: number;
};

export async function preflightRecordingHelper(python: string, script: string) {
  const child = spawn(python, [script, '--preflight'], { stdio: 'ignore', windowsHide: true });
  const timer = setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
  try {
    if ((await once(child, 'exit'))[0] !== 0) throw new Error('Recorder preflight failed');
  } finally {
    clearTimeout(timer);
  }
}

export function openRecordingHelper(options: {
  python: string;
  script: string;
  write(chunk: Uint8Array): Promise<void>;
  fault(): void;
  deadline?(): void;
}) {
  const child = spawn(options.python, [options.script, '--parent-pid', String(process.pid)], {
    stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const stdout = child.stdout!;
  const stdin = child.stdin!;
  let sequence = 0;
  let dead = false;
  let closing = false;
  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }
  >();
  const spawnedAt = Date.now();
  let readyResolve: (value: Date) => void;
  let readyReject: (error: Error) => void;
  const ready = new Promise<Date>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  let drainedResolve: () => void;
  let drainedReject: (error: Error) => void;
  const drained = new Promise<void>((resolve, reject) => {
    drainedResolve = resolve;
    drainedReject = reject;
  });
  // Rejections are also observed before their lifecycle waiter is installed.
  void ready.catch(() => {});
  void drained.catch(() => {});
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  function fail() {
    if (dead) return;
    dead = true;
    const error = new Error('Recorder helper unavailable');
    readyReject(error);
    drainedReject(error);
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    pending.clear();
    child.kill('SIGKILL');
    if (!closing) options.fault();
  }
  child.once('error', fail);
  stdin.on('error', fail);
  stdout.on('error', fail);
  child.once('exit', () => {
    if (!closing) fail();
  });
  const lines = createInterface({ input: stdout });
  let stdoutBytes = 0;
  stdout.on('data', (data: Buffer) => {
    stdoutBytes += data.length;
    if (stdoutBytes > 65_536) fail();
  });
  lines.on('line', (line) => {
    stdoutBytes = 0;
    if (line.length > 65_536) {
      fail();
      return;
    }
    try {
      const message = JSON.parse(line) as {
        id?: number;
        event?: string;
        inputStopped?: boolean;
        ok?: boolean;
        captureStartedAt?: number;
      };
      if (message.event === 'fault') {
        fail();
        return;
      }
      if (message.event === 'capture-ready') {
        const at = message.captureStartedAt;
        if (!Number.isSafeInteger(at) || at! < spawnedAt || at! > Date.now()) {
          fail();
          return;
        }
        readyResolve(new Date(at!));
      }
      if (message.event === 'deadline') options.deadline?.();
      if (message.event === 'drained') drainedResolve();
      if (message.id !== undefined) {
        const waiter = pending.get(message.id);
        if (waiter) {
          clearTimeout(waiter.timer);
          pending.delete(message.id);
          waiter.resolve(message);
        }
      }
    } catch {
      fail();
    }
  });
  const output = child.stdio[3];
  output?.on('error', fail);
  const writing = (async () => {
    if (!(output instanceof Readable)) throw new Error('Recorder output missing');
    for await (const chunk of output) await options.write(chunk as Buffer);
  })();
  void writing.catch(fail);
  const startupTimer = setTimeout(fail, 10_000).unref();
  void ready.finally(() => clearTimeout(startupTimer)).catch(() => {});
  async function command(action: string, fields: object = {}) {
    if (dead || closing || pending.size >= 64) throw new Error('Recorder IPC capacity');
    const id = ++sequence;
    const line = JSON.stringify({ id, action, ...fields }) + '\n';
    if (Buffer.byteLength(line) > 65_536 || stdin.writableLength > 65_536)
      throw new Error('Recorder IPC capacity');
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(fail, 5_000).unref();
      pending.set(id, { resolve, reject, timer });
      stdin.write(line, (error) => {
        if (error) fail();
      });
    });
  }
  return {
    ready,
    add: async (source: RecordingInput) => {
      const ack = (await command('add', { source })) as { rtpPort?: number; rtcpPort?: number };
      if (
        !Number.isInteger(ack.rtpPort) ||
        !Number.isInteger(ack.rtcpPort) ||
        ack.rtpPort! <= 0 ||
        ack.rtcpPort! <= 0
      )
        throw new Error('Recorder ports unavailable');
      return { rtpPort: ack.rtpPort!, rtcpPort: ack.rtcpPort! };
    },
    remove: (name: string, generation: number) => command('remove', { name, generation }),
    participants: (participants: readonly RecordingParticipant[]) =>
      command('participants', { participants }),
    async cut() {
      const ack = (await command('cut')) as { inputStopped?: boolean };
      if (!ack.inputStopped) throw new Error('Recorder input cut unconfirmed');
    },
    async drain() {
      await command('drain');
      const timer = setTimeout(fail, 35_000).unref();
      try {
        await drained;
        closing = true;
        stdin.end();
        await exited;
        await writing;
      } finally {
        clearTimeout(timer);
      }
    },
    async kill() {
      closing = true;
      fail();
      await exited;
      lines.close();
    },
  };
}
