import { once } from 'node:events';
import express from 'express';
import { Types } from 'mongoose';
import { expect, it, vi } from 'vitest';
import type { AuthResponse } from '../auth/http-auth.js';
import { createOperationCoordinator } from '../lib/operation-coordinator.js';
import { createAttachmentDownload } from './download-router.js';

vi.mock('../messaging/conversation.js', () => ({
  conversationModel: () => ({ exists: () => ({ setOptions: () => Promise.resolve(true) }) }),
}));

const ids = {
  actor: new Types.ObjectId(),
  workspace: new Types.ObjectId(),
  session: new Types.ObjectId(),
  channel: new Types.ObjectId(),
  file: new Types.ObjectId(),
};

it('serves authorized TEXT ranges and cancels an active HTTP body without holding the coordinator', async () => {
  const row = {
    workspaceId: ids.workspace,
    byteSize: 10,
    mimeType: 'text/plain',
    originalName: 'private.txt',
    storageKey: 'private',
    binding: { messageId: new Types.ObjectId() },
    scope: { conversationId: new Types.ObjectId() },
  };
  let allowed = true;
  let staged = false;
  let slow = false;
  const aborted = vi.fn();
  const readTo = vi.fn<Parameters<typeof createAttachmentDownload>[0]['storage']['readTo']>(
    async (_key, body, signal, range) => {
      if (!slow) {
        body.end('0123456789'.slice(range!.start, range!.end + 1));
        return;
      }
      body.write('0');
      try {
        await once(signal!, 'abort');
      } finally {
        aborted();
        body.destroy();
      }
    },
  );
  const coordinator = createOperationCoordinator();
  const runtime = createAttachmentDownload({
    database: {
      connection: {
        db: {
          collection: (name: string) => ({
            findOne: async (filter: { state?: string }) =>
              name === 'files'
                ? staged || filter.state !== 'READY'
                  ? null
                  : row
                : { _id: row.binding.messageId },
          }),
        },
      },
    } as unknown as Parameters<typeof createAttachmentDownload>[0]['database'],
    access: {
      resolveChannelAccessHeld: async () => ({
        canReadContent: allowed,
        canManageChannel: false,
        channelType: 'TEXT',
        workspaceId: ids.workspace.toHexString(),
        channelId: ids.channel.toHexString(),
        membershipId: ids.actor.toHexString(),
        membershipIncarnation: 1,
        membershipRevision: 1,
        channelRevision: 1,
      }),
    },
    coordinator,
    storage: { readTo },
    bucket: 'fixture',
    ready: () => true,
    processLimit: 1,
    workspaceLimit: 1,
    queryMs: 500,
  });
  const app = express();
  app.get(
    '/channels/:channelId/files/:fileId/content',
    (_req, res: AuthResponse, next) => {
      res.locals.auth = {
        context: {
          userId: ids.actor.toHexString(),
          authSessionId: ids.session.toHexString(),
          expiresAt: new Date(Date.now() + 60000).toISOString(),
        },
      } as NonNullable<AuthResponse['locals']['auth']>;
      next();
    },
    runtime.handle,
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  const url =
    'http://127.0.0.1:' +
    address.port +
    '/channels/' +
    ids.channel +
    '/files/' +
    ids.file +
    '/content';
  try {
    allowed = false;
    expect((await fetch(url, { headers: { Range: 'bytes=2-4' } })).status).toBe(404);
    expect((await fetch(url, { method: 'HEAD' })).status).toBe(404);
    allowed = true;
    staged = true;
    expect((await fetch(url)).status).toBe(404);
    staged = false;
    expect((await fetch(url, { headers: { Range: 'bytes=22-' } })).status).toBe(416);
    for (const range of [undefined, 'bytes=2-4', 'bytes=22-']) {
      const head = await fetch(url, { method: 'HEAD', headers: range ? { Range: range } : {} });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe('10');
      expect(head.headers.get('content-range')).toBeNull();
      expect(await head.text()).toBe('');
    }
    expect(readTo).not.toHaveBeenCalled();
    const partial = await fetch(url, { headers: { Range: 'bytes=2-4' } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get('content-range')).toBe('bytes 2-4/10');
    expect(await partial.text()).toBe('234');

    slow = true;
    const active = await fetch(url);
    const reader = active.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    expect((await fetch(url)).status).toBe(503);
    const deny = await coordinator.run(
      { workspaceId: ids.workspace.toHexString() },
      () => {
        allowed = false;
        return {
          done: runtime.fence({
            kind: 'CHANNEL',
            workspaceId: ids.workspace.toHexString(),
            channelId: ids.channel.toHexString(),
            userId: ids.actor.toHexString(),
          }),
        };
      },
      { noWait: true },
    );
    await deny.done;
    expect(aborted).toHaveBeenCalledOnce();
    await expect(reader.read()).rejects.toThrow();
    expect((await fetch(url)).status).toBe(404);
  } finally {
    await runtime.stop();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
