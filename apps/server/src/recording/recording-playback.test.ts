import express from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Types } from 'mongoose';
import { expect, it, vi } from 'vitest';
import type { Database } from '../lib/database.js';
import { createOperationCoordinator } from '../lib/operation-coordinator.js';
import { createDownloadRegistry } from '../files/download-registry.js';
import { WorkspaceAccessError } from '../workspaces/access-service.js';
import { createRecordingPlayback } from './recording-playback.js';

const collections = vi.hoisted(() => ({ findOne: vi.fn(), list: vi.fn(), file: vi.fn() }));
vi.mock('./recording-model.js', () => ({
  recordingCollections: () => ({
    recordings: {
      findOne: collections.findOne,
      find: () => ({ sort: () => ({ limit: () => ({ toArray: collections.list }) }) }),
    },
    files: { findOne: collections.file },
  }),
}));

async function fixture() {
  const workspaceId = '1'.repeat(24);
  const channelId = '2'.repeat(24);
  const recordingId = '3'.repeat(24);
  const fileId = new Types.ObjectId('4'.repeat(24));
  collections.findOne.mockResolvedValue({ fileId, storedReceipt: { fileId } });
  collections.file.mockResolvedValue({ byteSize: 2, storageKey: 'fixture.mp4' });
  collections.list.mockResolvedValue([]);
  const access = vi.fn(async () => ({ channelType: 'LIVE' as const, canReadContent: true }));
  const registry = createDownloadRegistry(1, 1);
  const readTo = vi.fn<Parameters<typeof createRecordingPlayback>[0]['storage']['readTo']>(
    async (_key, output, signal) => {
      output.write(Buffer.from([1]));
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      output.end();
    },
  );
  const app = express();
  const requests = vi.fn();
  app.use((_req, _res, next) => {
    requests();
    next();
  });
  app.use(
    createRecordingPlayback({
      httpAuth: {
        async requireAuth(_req, res, next) {
          res.locals.auth = {
            context: {
              userId: '5'.repeat(24),
              authSessionId: '6'.repeat(24),
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
            user: {
              id: '5'.repeat(24),
              email: 'fixture@example.test',
              displayName: 'Fixture',
              avatarUrl: null,
            },
          };
          next();
        },
      },
      database: {} as Database,
      coordinator: createOperationCoordinator(),
      access: { resolveChannelAccessHeld: access },
      register: registry.register,
      storage: { readTo },
      bucket: 'fixture',
      queryMs: 1000,
      processLimit: 1,
      ready: () => true,
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${workspaceId}/channels/${channelId}/recordings`;
  return {
    url,
    access,
    readTo,
    requests,
    content: url + '/' + recordingId + '/content',
    async close() {
      const closing = registry.stop();
      server.closeAllConnections();
      await closing;
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

it('keeps metadata available during a long stream without raising the download limit', async () => {
  const f = await fixture();
  const cancel = new AbortController();
  try {
    const stream = await fetch(f.content, { signal: cancel.signal });
    expect(stream.status).toBe(200);
    const list = await fetch(f.url);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ recordings: [], cursor: null });
    const overflow = await fetch(f.content);
    expect(overflow.status).toBe(503);
    expect(await overflow.json()).toMatchObject({ error: { code: 'SERVER_BUSY' } });
    expect(f.readTo).toHaveBeenCalledTimes(1);
    f.access.mockRejectedValueOnce(new WorkspaceAccessError('FORBIDDEN'));
    expect((await fetch(f.url)).status).toBe(404);
  } finally {
    cancel.abort();
    await f.close();
  }
});

it('serves a short burst without rejecting reads while another metadata request finishes', async () => {
  const f = await fixture();
  let complete!: () => void;
  const blocked = new Promise<void>((resolve) => {
    complete = resolve;
  });
  f.access.mockImplementationOnce(async () => {
    await blocked;
    return { channelType: 'LIVE' as const, canReadContent: true };
  });
  try {
    const pending = Array.from({ length: 3 }, () => fetch(f.url));
    await vi.waitFor(() => expect(f.requests).toHaveBeenCalledTimes(3));
    complete();
    const responses = await Promise.all(pending);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
  } finally {
    complete();
    await f.close();
  }
});

it('still bounds concurrent metadata work and releases admission after an error', async () => {
  const f = await fixture();
  let complete!: () => void;
  const blocked = new Promise<void>((resolve) => {
    complete = resolve;
  });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  f.access.mockImplementationOnce(async () => {
    started();
    await blocked;
    throw new WorkspaceAccessError('FORBIDDEN');
  });
  try {
    const waiting = fetch(f.url);
    await entered;
    expect((await fetch(f.url)).status).toBe(503);
    complete();
    expect((await waiting).status).toBe(404);
    expect((await fetch(f.url)).status).toBe(200);
  } finally {
    complete();
    await f.close();
  }
});

it('bounds the waiting queue and removes a disconnected read without leaking capacity', async () => {
  const f = await fixture();
  let complete!: () => void;
  const blocked = new Promise<void>((resolve) => {
    complete = resolve;
  });
  f.access.mockImplementationOnce(async () => {
    await blocked;
    return { channelType: 'LIVE' as const, canReadContent: true };
  });
  const cancel = new AbortController();
  try {
    const active = fetch(f.url);
    await vi.waitFor(() => expect(f.access).toHaveBeenCalledTimes(1));
    const abandoned = fetch(f.url, { signal: cancel.signal }).catch(() => null);
    const queued = fetch(f.url);
    await vi.waitFor(() => expect(f.requests).toHaveBeenCalledTimes(3));
    const overflow = await fetch(f.url);
    expect(overflow.status).toBe(503);
    expect(f.access).toHaveBeenCalledTimes(1);
    cancel.abort();
    await abandoned;
    const replacement = fetch(f.url);
    await vi.waitFor(() => expect(f.requests).toHaveBeenCalledTimes(5));
    complete();
    const responses = await Promise.all([active, queued, replacement]);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect((await fetch(f.url)).status).toBe(200);
  } finally {
    complete();
    cancel.abort();
    await f.close();
  }
});
