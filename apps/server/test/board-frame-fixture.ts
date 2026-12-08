import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { createBoardFrameService } from '../src/files/board-frame-service.js';

// Explicit object-storage test double. Never imported by production composition.
export async function createFrameFixtureStorage() {
  const scratchRoot = await mkdtemp(join(tmpdir(), 'colearnia-frame-'));
  const objects = new Map<string, { bytes: Buffer; fileId?: string }>();
  const storage: Parameters<typeof createBoardFrameService>[0]['storage'] = {
    async put(key, body, _size, signal, fileId) {
      signal?.throwIfAborted();
      const chunks: Buffer[] = [];
      if (body instanceof Uint8Array) chunks.push(Buffer.from(body));
      else for await (const chunk of body) chunks.push(Buffer.from(chunk as Buffer));
      objects.set(key, { bytes: Buffer.concat(chunks), ...(fileId && { fileId }) });
    },
    async readTo(key, destination, signal) {
      signal?.throwIfAborted();
      const object = objects.get(key);
      if (!object) throw new Error('Missing object');
      await new Promise<void>((resolve, reject) => {
        destination.once('error', reject);
        destination.end(object.bytes, resolve);
      });
    },
    async matchesAttachment(key, fileId, bytes) {
      return objects.get(key)?.fileId === fileId && objects.get(key)?.bytes.length === bytes;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  const options: Omit<Parameters<typeof createBoardFrameService>[0], 'database' | 'ready'> = {
    storage,
    bucket: 'board-frame-fixture',
    config: {
      maxBytes: 1024 * 1024,
      maxWidth: 1920,
      maxHeight: 1080,
      maxPixels: 1920 * 1080,
      workspaceBytes: 20 * 1024 * 1024,
      processInFlight: 2,
    },
    budget: {
      scratchRoot,
      imagePixels: 1920 * 1080,
      processInFlight: 2,
      perWorkspaceInFlight: 2,
      processBytes: 12 * 1024 * 1024,
      executionMs: 30_000,
      queryMs: 1000,
    },
  };
  return {
    options,
    objects,
    storage,
    dispose: () => rm(scratchRoot, { recursive: true, force: true }),
  };
}
