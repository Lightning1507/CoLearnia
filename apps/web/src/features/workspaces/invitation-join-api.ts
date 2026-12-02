import {
  apiErrorSchema,
  invitationPreviewResponseSchema,
  invitationAcceptResponseSchema,
} from '@colearnia/contracts';
import type { InvitationAccept } from '@colearnia/contracts';
import { authApi } from '../auth/session';
import { WorkspaceApiError } from './workspace-api';
const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';
async function post(path: string, body: object, signal: AbortSignal) {
  const csrf = await authApi.csrf(signal);
  const response = await fetch(`${base}/invitations/${path}`, {
    method: 'POST',
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    body: JSON.stringify(body),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const parsed = apiErrorSchema.safeParse(payload);
    throw new WorkspaceApiError(response.status, parsed.success ? parsed.data.error.code : '');
  }
  return payload;
}
export const invitationJoinApi = {
  async preview(token: string, signal: AbortSignal) {
    return invitationPreviewResponseSchema.parse(await post('preview', { token }, signal)).data;
  },
  async accept(input: InvitationAccept, signal: AbortSignal) {
    return invitationAcceptResponseSchema.parse(await post('accept', input, signal)).data;
  },
  async status(workspaceId: string, operationId: string, signal: AbortSignal) {
    return invitationAcceptResponseSchema.parse(
      await post('accept-status', { workspaceId, operationId }, signal),
    ).data;
  },
};
