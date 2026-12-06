import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { SessionProjectionCursor } from '@colearnia/contracts';
import { initializeMainMedia } from './mainMedia';
import { context, camera } from '../../../../test/browser/camera-tiles/fixtures';
import type { MediaSnapshot } from './mediaSnapshot';

class NativeTransport extends EventEmitter {
  closed = false;
  observer = new EventEmitter();
  constructor(
    readonly id: string,
    readonly direction: 'SEND' | 'RECV',
  ) {
    super();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.observer.emit('close');
  }
  async produce() {
    return this;
  }
}
function createAck(input: { requestId: string }) {
  return {
    requestId: input.requestId,
    data: {
      status: 'completed',
      result: {
        transportId: crypto.randomUUID(),
        iceGeneration: 0,
        iceParameters: { usernameFragment: 'fixture', password: 'fixture' },
        iceCandidates: [
          {
            foundation: 'fixture',
            priority: 1,
            ip: '127.0.0.1',
            address: '127.0.0.1',
            port: 40000,
            protocol: 'udp',
            type: 'host',
          },
        ],
        dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: 'AA:BB' }] },
      },
    },
  };
}
const ports = vi.hoisted(() => ({
  natives: [] as NativeTransport[],
  send: undefined as unknown as { produce(options: object): Promise<NativeTransport> },
  create: vi.fn(async (input: { requestId: string }, _signal: AbortSignal) => createAck(input)),
  connect: vi.fn(),
  receive: vi.fn(async ({ transport }: { transport: NativeTransport }) => {
    const consumer = {
      id: crypto.randomUUID(),
      closed: false,
      observer: new EventEmitter(),
      close() {
        this.closed = true;
        this.observer.emit('close');
      },
    };
    transport.observer.once('close', () => consumer.close());
    return consumer;
  }),
}));
vi.mock('mediasoup-client', () => ({
  Device: class {
    loaded = false;
    rtpCapabilities = {};
    createSendTransport(options: { id: string }) {
      const native = new NativeTransport(options.id, 'SEND');
      ports.natives.push(native);
      return native;
    }
    createRecvTransport(options: { id: string }) {
      const native = new NativeTransport(options.id, 'RECV');
      ports.natives.push(native);
      return native;
    }
  },
}));
vi.mock('./mediaBootstrap', () => ({
  bindMediaBootstrapSocket: () => ({
    loadDevice: async (device: { loaded: boolean }) => {
      device.loaded = true;
    },
    getIceServers: async () => [],
    maintainIceServers: () => () => {},
  }),
}));
vi.mock('./mediaSourceSocket', () => ({ bindMediaSourceSocket: () => () => {} }));
vi.mock('./deviceMediaSocket', () => ({
  createDeviceMediaSocket: (_socket: unknown, send: typeof ports.send) => {
    ports.send = send;
    return {
      devices: {
        setPermissions: vi.fn(),
        updateContext: vi.fn(),
        setDiscussionGroup: vi.fn(),
        dispose: vi.fn(),
      },
      produce: vi.fn(),
    };
  },
}));
vi.mock('./screenShareSocket', () => ({
  bindScreenShareSocket: () => ({
    getStream: () => undefined,
    updateContext: vi.fn(),
    subscribe: () => () => {},
    dispose: vi.fn(),
  }),
}));
vi.mock('./receiveMainAudio', () => ({ receiveMainSource: ports.receive }));
vi.mock('./mainConnection', async (original) => ({
  ...(await original<typeof import('./mainConnection')>()),
  mainCommand: async (
    _socket: unknown,
    event: string,
    input: { requestId: string },
    signal: AbortSignal,
  ) => {
    if (event === 'media.transport.create') return ports.create(input, signal);
    if (event === 'media.transport.connect') return ports.connect(input, signal);
    throw new Error(`Unexpected command: ${event}`);
  },
}));

async function fixture() {
  ports.natives.length = 0;
  let cursor: SessionProjectionCursor | null = context;
  let snapshot: MediaSnapshot | undefined;
  const projectionListeners = new Set<() => void>();
  const mediaListeners = new Set<() => void>();
  const projectionBody = () => ({
    participants: [],
    permissions: {},
    viewer: {
      scope:
        cursor?.scope.type === 'GROUP' ? { ...cursor.scope, mode: 'DISCUSSION' } : { type: 'MAIN' },
    },
  });
  const projection = {
    getMediaBinding: () => (cursor ? { cursor, projection: projectionBody() } : null),
    getMediaTransition: () => null,
    getSnapshot: () => ({
      status: cursor ? 'ready' : 'syncing',
      cursor,
      projection: cursor ? projectionBody() : null,
    }),
    subscribe: (listener: () => void) => {
      projectionListeners.add(listener);
      return () => {
        projectionListeners.delete(listener);
      };
    },
  };
  const media = {
    getSnapshot: () => snapshot,
    getScreenTrack: () => undefined,
    getCameraSnapshot: () => ({ synchronized: !!snapshot }),
    subscribeCameras: (listener: () => void) => {
      mediaListeners.add(listener);
      return () => {
        mediaListeners.delete(listener);
      };
    },
    resync: vi.fn(),
    trackOwnTransport: vi.fn(),
  };
  const abort = new AbortController();
  const onError = vi.fn();
  const resources = await initializeMainMedia({
    identity: context,
    socket: {} as never,
    signal: abort.signal,
    projection: projection as never,
    preferences: {} as never,
    media: media as never,
    onView: vi.fn(),
    onError,
  });
  const change = (next: SessionProjectionCursor | null) => {
    cursor = next;
    snapshot = undefined;
    for (const listener of projectionListeners) listener();
  };
  let source = 0;
  const acquire = async (direction: 'SEND' | 'RECV', sourceId?: string) => {
    if (direction === 'SEND') return ports.send.produce({});
    const count = ports.receive.mock.calls.length;
    const id = sourceId ?? `mic-${++source}`;
    snapshot = {
      ...cursor,
      payload: {
        sources: [{ ...camera, sourceId: id, producerId: id, sourceKind: 'MIC', kind: 'audio' }],
        ownTransports: [],
        ownProducers: [],
        ownConsumers: [],
      },
    } as unknown as MediaSnapshot;
    for (const listener of mediaListeners) listener();
    await vi.waitFor(() => expect(ports.receive).toHaveBeenCalledTimes(count + 1));
    return ports.receive.mock.calls.at(-1)![0].transport;
  };
  const dispose = () => {
    resources.dispose();
    abort.abort();
  };
  return { change, acquire, dispose, media, onError };
}
const group = (): SessionProjectionCursor => ({
  ...context,
  audienceEpoch: context.audienceEpoch + 1,
  scope: { type: 'GROUP', groupId: crypto.randomUUID() },
});

it.each(['SEND', 'RECV'] as const)(
  'retires untracked %s after create ACK and before ownTransports snapshot, then creates the new audience transport',
  async (direction) => {
    const f = await fixture();
    try {
      const old = await f.acquire(direction);
      expect(await f.acquire(direction)).toBe(old);
      expect(f.media.trackOwnTransport).not.toHaveBeenCalled();
      expect(ports.create).toHaveBeenCalledOnce();
      f.change(group());
      expect(old.closed).toBe(true); // No snapshot/registry or subsequent request needed.
      const next = await f.acquire(direction);
      expect(next).not.toBe(old);
      expect(next.closed).toBe(false);
      expect(ports.create).toHaveBeenCalledTimes(2);
      expect(f.onError).not.toHaveBeenCalled();
    } finally {
      f.dispose();
    }
  },
);

it('preserves cached handles through metadata/policy-only resync but closes them on a null authority fence', async () => {
  const f = await fixture();
  try {
    const old = await f.acquire('SEND');
    f.change({ ...context, policyRevision: context.policyRevision + 1 });
    expect(await f.acquire('SEND')).toBe(old);
    expect(old.closed).toBe(false);
    f.change(null);
    expect(old.closed).toBe(true);
    await expect(f.acquire('SEND')).rejects.toMatchObject({ name: 'AbortError' });
    expect(ports.create).toHaveBeenCalledOnce();
  } finally {
    f.dispose();
  }
});

it('does not let a stale pending ACK/finally delete or satisfy a newer pending SEND', async () => {
  const f = await fixture();
  let oldAck!: (ack: ReturnType<typeof createAck>) => void;
  let newAck!: (ack: ReturnType<typeof createAck>) => void;
  ports.create
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          oldAck = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          newAck = resolve;
        }),
    );
  try {
    const old = f.acquire('SEND');
    const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(ports.create).toHaveBeenCalledOnce());
    f.change(group());
    expect(ports.create.mock.calls[0]![1].aborted).toBe(true);
    const next = f.acquire('SEND');
    await vi.waitFor(() => expect(ports.create).toHaveBeenCalledTimes(2));
    oldAck(createAck(ports.create.mock.calls[0]![0]));
    await rejected;
    const samePending = f.acquire('SEND');
    await Promise.resolve();
    expect(ports.create).toHaveBeenCalledTimes(2);
    newAck(createAck(ports.create.mock.calls[1]![0]));
    const [native, reused] = await Promise.all([next, samePending]);
    expect(native).toBe(reused);
    expect(ports.natives).toHaveLength(1);
    expect(native.closed).toBe(false);
  } finally {
    f.dispose();
  }
});

it('ignores connect/failure callbacks from a retired handle after a replacement has been created', async () => {
  const f = await fixture();
  try {
    const old = await f.acquire('SEND');
    f.change(group());
    const next = await f.acquire('SEND');
    const count = f.media.resync.mock.calls.length;
    const connected = vi.fn(),
      rejected = vi.fn();
    old.emit('connect', { dtlsParameters: {} }, connected, rejected);
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledOnce());
    old.emit('connectionstatechange', 'failed');
    expect(ports.connect).not.toHaveBeenCalled();
    expect(connected).not.toHaveBeenCalled();
    expect(f.media.resync).toHaveBeenCalledTimes(count);
    expect(f.onError).not.toHaveBeenCalled();
    expect(next.closed).toBe(false);
    expect(await f.acquire('SEND')).toBe(next);
  } finally {
    f.dispose();
  }
});

it('still reports a current transport failure when close callbacks synchronously evict its handle', async () => {
  const f = await fixture();
  try {
    const current = await f.acquire('SEND');
    const count = f.media.resync.mock.calls.length;
    current.observer.once('close', () => f.change({ ...context }));
    current.emit('connectionstatechange', 'failed');
    expect(current.closed).toBe(true);
    expect(f.media.resync).toHaveBeenCalledTimes(count + 1);
    expect(f.onError).toHaveBeenCalledOnce();
  } finally {
    f.dispose();
  }
});

it('closes a SEND producer delivered after its scope was revoked without disturbing its replacement', async () => {
  const f = await fixture();
  try {
    const old = await f.acquire('SEND');
    let release!: () => void;
    vi.spyOn(old, 'produce').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(old);
        }),
    );
    const pending = f.acquire('SEND');
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    f.change(group());
    const next = await f.acquire('SEND');
    release();
    await rejected;
    expect(old.closed).toBe(true);
    expect(next.closed).toBe(false);
    expect(f.onError).not.toHaveBeenCalled();
  } finally {
    f.dispose();
  }
});

it('does not surface an old receive/cleanup failure as a fault in the new audience', async () => {
  const f = await fixture();
  let reject!: () => void;
  ports.receive.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = () => fail(new AggregateError([new Error('Old cleanup')], 'Old consumer failed'));
      }),
  );
  try {
    await f.acquire('RECV', 'old-mic');
    f.change(group());
    const next = f.acquire('RECV', 'new-mic');
    reject();
    await next;
    expect(f.onError).not.toHaveBeenCalled();
  } finally {
    f.dispose();
  }
});

it('does not retain a late old Consumer and block the same inherited MAIN source in the new audience', async () => {
  const f = await fixture();
  const receive = ports.receive.getMockImplementation()!;
  let release!: () => void;
  ports.receive.mockImplementationOnce(async (input) => {
    const consumer = await receive(input);
    return new Promise((resolve) => {
      release = () => resolve(consumer);
    });
  });
  try {
    const old = await f.acquire('RECV', 'lecture-mic');
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    f.change(group());
    const next = f.acquire('RECV', 'lecture-mic');
    release();
    const current = await next;
    expect(current).not.toBe(old);
    expect(old.closed).toBe(true);
    expect(current.closed).toBe(false);
    expect(ports.receive).toHaveBeenCalledTimes(2);
    expect(f.onError).not.toHaveBeenCalled();
  } finally {
    f.dispose();
  }
});
