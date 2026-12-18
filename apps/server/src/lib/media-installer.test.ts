import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);
it('installed mediasoup packs and downloads a real worker with the patched tar API, offline', async () => {
  const require = createRequire(import.meta.url);
  const packageRoot = resolve(dirname(require.resolve('mediasoup')), '../..');
  const fixture = await mkdtemp(join(tmpdir(), 'colearnia-media-install-'));
  const binary = process.platform === 'win32' ? 'mediasoup-worker.exe' : 'mediasoup-worker';
  const target = join(fixture, 'worker/out/Release', binary);
  const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const server = createServer();
  try {
    // Exercise the installed patch, not a copy of the desired tar calls or a fake worker.
    await copyFile(join(packageRoot, 'npm-scripts.mjs'), join(fixture, 'npm-scripts.mjs'));
    await copyFile(join(packageRoot, 'package.json'), join(fixture, 'package.json'));
    // A junction to pnpm's whole node_modules directory leaves its relative
    // dependency symlinks resolving from the temporary directory on Windows.
    // Link each declared dependency to its real, installed package instead.
    const installedPackage = JSON.parse(
      await readFile(join(packageRoot, 'package.json'), 'utf8'),
    ) as {
      dependencies: Record<string, string>;
    };
    const installedRequire = createRequire(join(packageRoot, 'package.json'));
    await mkdir(join(fixture, 'node_modules'));
    for (const name of Object.keys(installedPackage.dependencies)) {
      let dependencyRoot: string | undefined;
      for (const searchPath of installedRequire.resolve.paths(name) ?? []) {
        try {
          dependencyRoot = await realpath(join(searchPath, name));
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      if (!dependencyRoot) throw new Error(`Installed mediasoup dependency not found: ${name}`);
      const dependencyLink = join(fixture, 'node_modules', name);
      await mkdir(dirname(dependencyLink), { recursive: true });
      await symlink(dependencyRoot, dependencyLink, 'junction');
    }
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(packageRoot, 'worker/out/Release', binary), target);
    const originalHash = hash(await readFile(target));
    const env = { PATH: process.env.PATH };
    await run(process.execPath, ['npm-scripts.mjs', 'worker:prebuild'], {
      cwd: fixture,
      env,
      timeout: 15_000,
    });
    const [archiveName] = await readdir(join(fixture, 'worker/prebuild'));
    expect(archiveName).toMatch(/^mediasoup-worker-3\.32\.2-.*\.tgz$/);
    const archive = await readFile(join(fixture, 'worker/prebuild', archiveName!));
    const requests: string[] = [];
    server.on('request', (req, res) => {
      requests.push(req.url!);
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(archive);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing test server address');
    await rm(target);
    const installed = await run(process.execPath, ['npm-scripts.mjs', 'postinstall'], {
      cwd: fixture,
      env: {
        ...env,
        MEDIASOUP_WORKER_PREBUILT_DOWNLOAD_BASE_URL: `http://127.0.0.1:${address.port}`,
      },
      timeout: 15_000,
    });
    expect(requests).toEqual([`/3.32.2/${archiveName}`]);
    expect(installed.stdout).toContain('fetched mediasoup-worker prebuilt binary is valid');
    expect(installed.stdout).not.toContain('building it locally');
    expect(hash(await readFile(target))).toBe(originalHash);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(fixture, { recursive: true, force: true });
  }
}, 20_000);
