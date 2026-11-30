import { z } from 'zod';

const managedAccess = z.object({
  success: z.literal(true),
  result: z.object({ enabled: z.literal(false) }),
});
const customAccess = z.object({
  success: z.literal(true),
  // Fail closed if any custom domain is configured. Review mappings outside this process.
  result: z.object({ domains: z.array(z.unknown()).length(0) }),
});

export async function verifyPrivateUploadBucket(
  account: string,
  bucket: string,
  token: string,
  signal: AbortSignal,
) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/domains`;
  async function read(path: 'managed' | 'custom') {
    const response = await fetch(`${url}/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal,
    });
    if (!response.ok) throw new Error('Bucket privacy preflight failed');
    return (await response.json()) as unknown;
  }
  const [managed, custom] = await Promise.all([read('managed'), read('custom')]);
  if (!managedAccess.safeParse(managed).success || !customAccess.safeParse(custom).success)
    throw new Error('Upload requires a private R2 bucket');
}
