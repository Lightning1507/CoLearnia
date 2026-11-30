import { afterEach, expect, it, vi } from 'vitest';
import { verifyPrivateUploadBucket } from './upload-privacy.js';

afterEach(() => vi.unstubAllGlobals());

function check(managed: unknown, custom: unknown) {
  const fetch = vi.fn(async (url: string) =>
    Response.json(url.endsWith('/managed') ? managed : custom),
  );
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  return {
    fetch,
    run: verifyPrivateUploadBucket('a'.repeat(32), 'private-fixture', 'fixture-token', signal),
  };
}

it('explicitly verifies both Cloudflare public access routes', async () => {
  const { run, fetch } = check(
    { success: true, result: { enabled: false } },
    { success: true, result: { domains: [] } },
  );
  await expect(run).resolves.toBeUndefined();
  expect(fetch.mock.calls.map(([url]) => url.split('/').at(-1))).toEqual(['managed', 'custom']);
});

it.each([
  [
    { success: true, result: { enabled: true } },
    { success: true, result: { domains: [] } },
  ],
  [
    { success: true, result: {} },
    { success: true, result: { domains: [] } },
  ],
  [
    { success: true, result: { enabled: false } },
    { success: true, result: { domains: [{ enabled: true }] } },
  ],
])('rejects public or indeterminate bucket settings', async (managed, custom) => {
  await expect(check(managed, custom).run).rejects.toThrow('Upload requires a private R2 bucket');
});
