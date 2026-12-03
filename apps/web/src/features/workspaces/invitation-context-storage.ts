import { invitationTokenSchema, invitationAcceptSchema } from '@colearnia/contracts';
import type { InvitationAccept } from '@colearnia/contracts';
const key = 'colearnia.invitation.v1';
export type InvitationContextValue = {
  token: string;
  pending?: { actor: string; input: InvitationAccept };
};
export function loadInvitation(): InvitationContextValue | null {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw || raw.length > 8192) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || !('token' in value)) return null;
    const token = invitationTokenSchema.safeParse(value.token);
    if (!token.success) return null;
    if (!('pending' in value)) return { token: token.data };
    const pending = value.pending;
    if (
      !pending ||
      typeof pending !== 'object' ||
      !('actor' in pending) ||
      typeof pending.actor !== 'string' ||
      pending.actor.length > 128 ||
      !('input' in pending)
    )
      return null;
    const input = invitationAcceptSchema.safeParse(pending.input);
    if (!input.success || input.data.token !== token.data) return null;
    return { token: token.data, pending: { actor: pending.actor, input: input.data } };
  } catch {
    return null;
  }
}
export function saveInvitation(value: InvitationContextValue | null) {
  try {
    if (value) sessionStorage.setItem(key, JSON.stringify(value));
    else sessionStorage.removeItem(key);
  } catch {
    /* Memory still permits this navigation; reload requires the original link. */
  }
}
export function invitationFromFragment(hash: string): InvitationContextValue | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const token = invitationTokenSchema.safeParse(params.get('token'));
  return token.success && params.getAll('token').length === 1 ? { token: token.data } : null;
}

let memory: InvitationContextValue | null | undefined;
const listeners = new Set<() => void>();
export function invitationSnapshot() {
  if (memory === undefined) memory = loadInvitation();
  return memory;
}
export function updateInvitation(value: InvitationContextValue | null) {
  memory = value;
  saveInvitation(value);
  for (const listener of listeners) listener();
}
export function subscribeInvitation(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
