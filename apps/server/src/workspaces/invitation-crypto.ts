import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { invitationTokenSchema } from '@colearnia/contracts';

export type InvitationEnvelope = {
  algorithm: 'AES-256-GCM';
  keyId: string;
  iv: string;
  ciphertext: string;
  authTag: string;
};
export type InvitationKeys = { activeKeyId: string; keys: ReadonlyMap<string, Buffer> };
export function invitationKeys(
  input: Record<string, string | undefined>,
): InvitationKeys | undefined {
  const activeKeyId = input['INVITATION_ACTIVE_KEY_ID'];
  const raw = input['INVITATION_KEYS_JSON'];
  if (!activeKeyId && !raw) return undefined;
  try {
    if (
      !activeKeyId ||
      !/^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(activeKeyId) ||
      !raw ||
      raw.length > 16384
    )
      throw new Error();
    const entries: unknown = JSON.parse(raw);
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error();
    const keys = new Map<string, Buffer>();
    for (const [id, value] of Object.entries(entries)) {
      if (!/^[A-Za-z0-9_-]{1,64}(?![\s\S])/.test(id) || typeof value !== 'string')
        throw new Error();
      const key = Buffer.from(value, 'base64url');
      if (key.length !== 32 || key.toString('base64url') !== value) throw new Error();
      keys.set(id, key);
    }
    if (keys.size > 32 || !keys.has(activeKeyId)) throw new Error();
    return { activeKeyId, keys };
  } catch {
    // Never surface the Zod/JSON input: it contains encryption keys.
    throw new Error('Invalid invitation key configuration');
  }
}
const aad = (workspaceId: string) => {
  if (!/^[a-f0-9]{24}(?![\s\S])/.test(workspaceId)) throw new Error('Invalid invitation scope');
  return Buffer.from(`colearnia:invitation:v1:${workspaceId}`);
};
export function hashInvitationToken(token: string) {
  invitationTokenSchema.parse(token);
  return createHash('sha256').update(Buffer.from(token, 'base64url')).digest('hex');
}
export function encryptInvitation(workspaceId: string, keys: InvitationKeys) {
  const token = randomBytes(32).toString('base64url');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.keys.get(keys.activeKeyId)!, iv);
  cipher.setAAD(aad(workspaceId));
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(token, 'base64url')),
    cipher.final(),
  ]);
  return {
    tokenHash: hashInvitationToken(token),
    encryptedToken: {
      algorithm: 'AES-256-GCM' as const,
      keyId: keys.activeKeyId,
      iv: iv.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
      authTag: cipher.getAuthTag().toString('base64url'),
    },
  };
}
export function decryptInvitation(
  workspaceId: string,
  tokenHash: string,
  envelope: InvitationEnvelope,
  keys: InvitationKeys,
) {
  try {
    const key = keys.keys.get(envelope.keyId);
    if (!key || envelope.algorithm !== 'AES-256-GCM') throw new Error();
    const decode = (value: string, length: number) => {
      const bytes = Buffer.from(value, 'base64url');
      if (bytes.length !== length || bytes.toString('base64url') !== value) throw new Error();
      return bytes;
    };
    const decipher = createDecipheriv('aes-256-gcm', key, decode(envelope.iv, 12));
    decipher.setAAD(aad(workspaceId));
    decipher.setAuthTag(decode(envelope.authTag, 16));
    const plaintext = Buffer.concat([
      decipher.update(decode(envelope.ciphertext, 32)),
      decipher.final(),
    ]);
    const token = invitationTokenSchema.parse(plaintext.toString('base64url'));
    if (
      !/^[a-f0-9]{64}$/.test(tokenHash) ||
      !timingSafeEqual(
        Buffer.from(hashInvitationToken(token), 'hex'),
        Buffer.from(tokenHash, 'hex'),
      )
    )
      throw new Error();
    return token;
  } catch {
    throw new Error('Invitation token is unavailable');
  }
}
