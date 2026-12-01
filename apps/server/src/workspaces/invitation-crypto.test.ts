import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  decryptInvitation,
  encryptInvitation,
  hashInvitationToken,
  invitationKeys,
} from './invitation-crypto.js';
const workspace = 'a'.repeat(24);
const keys = () =>
  invitationKeys({
    INVITATION_ACTIVE_KEY_ID: 'v1',
    INVITATION_KEYS_JSON: JSON.stringify({ v1: randomBytes(32).toString('base64url') }),
  })!;
it('round trips 32 byte tokens, uses fresh randomness and binds the workspace/hash', () => {
  const keyring = keys();
  const first = encryptInvitation(workspace, keyring),
    second = encryptInvitation(workspace, keyring);
  const token = decryptInvitation(workspace, first.tokenHash, first.encryptedToken, keyring);
  expect(Buffer.from(token, 'base64url')).toHaveLength(32);
  expect(hashInvitationToken(token)).toBe(first.tokenHash);
  expect(first).not.toEqual(second);
  expect(() =>
    decryptInvitation('b'.repeat(24), first.tokenHash, first.encryptedToken, keyring),
  ).toThrow('unavailable');
  expect(() =>
    decryptInvitation(workspace, second.tokenHash, first.encryptedToken, keyring),
  ).toThrow('unavailable');
  expect(() =>
    decryptInvitation(
      workspace,
      first.tokenHash,
      { ...first.encryptedToken, authTag: 'A'.repeat(22) },
      keyring,
    ),
  ).toThrow('unavailable');
});
it('reads older keys after restart but never silently replaces an unavailable key', () => {
  const original = keys();
  const encrypted = encryptInvitation(workspace, original);
  const next = { activeKeyId: 'v2', keys: new Map([...original.keys, ['v2', randomBytes(32)]]) };
  expect(
    decryptInvitation(workspace, encrypted.tokenHash, encrypted.encryptedToken, next),
  ).toHaveLength(43);
  expect(() =>
    decryptInvitation(workspace, encrypted.tokenHash, encrypted.encryptedToken, keys()),
  ).toThrow('unavailable');
});
it('rejects malformed/noncanonical token/key configuration without exposing input', () => {
  expect(invitationKeys({})).toBeUndefined();
  for (const input of [
    { INVITATION_ACTIVE_KEY_ID: 'v1' },
    {
      INVITATION_ACTIVE_KEY_ID: 'v1\n',
      INVITATION_KEYS_JSON: JSON.stringify({ 'v1\n': randomBytes(32).toString('base64url') }),
    },
    { INVITATION_ACTIVE_KEY_ID: 'v1', INVITATION_KEYS_JSON: '{secret-content' },
    { INVITATION_ACTIVE_KEY_ID: 'v1', INVITATION_KEYS_JSON: '{"v1":"secret-content"}' },
  ])
    expect(() => invitationKeys(input)).toThrow('Invalid invitation key configuration');
  expect(() => hashInvitationToken('A'.repeat(42) + 'B')).toThrow();
  expect(() => hashInvitationToken('A'.repeat(43) + '\n')).toThrow();
});
