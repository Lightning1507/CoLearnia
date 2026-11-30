import {
  apiErrorSchema,
  invitationOperationResponseSchema,
  invitationStateResponseSchema,
  invitationTokenSchema,
} from '@colearnia/contracts';
import type { InvitationAction, InvitationMutation } from '@colearnia/contracts';
import { WorkspaceApiError } from './workspace-api';
const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';
async function request(
  workspaceId: string,
  suffix: string,
  signal: AbortSignal,
  method = 'GET',
  body?: object,
  csrf?: string,
) {
  const response = await fetch(`${base}/workspaces/${workspaceId}/invitations${suffix}`, {
    method,
    credentials: 'include',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    ...(body && {
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf ?? '' },
      body: JSON.stringify(body),
    }),
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = apiErrorSchema.safeParse(payload);
    throw new WorkspaceApiError(response.status, error.success ? error.data.error.code : '');
  }
  return payload;
}
export function invitationUrl(token: string, origin: string) {
  const url = new URL('/invite', origin);
  url.hash = `token=${invitationTokenSchema.parse(token)}`;
  return url.href;
}
export const invitationApi = {
  async read(workspaceId: string, signal: AbortSignal) {
    return invitationStateResponseSchema.parse(await request(workspaceId, '', signal)).data;
  },
  async mutate(
    workspaceId: string,
    action: InvitationAction,
    input: Pick<InvitationMutation, 'operationId'> &
      Partial<Pick<InvitationMutation, 'expectedRevision'>>,
    csrf: string,
    signal: AbortSignal,
  ) {
    const suffix = action === 'ROTATE' ? '/regenerate' : action === 'DISABLE' ? '/current' : '';
    return invitationOperationResponseSchema.parse(
      await request(
        workspaceId,
        suffix,
        signal,
        action === 'DISABLE' ? 'DELETE' : 'POST',
        input,
        csrf,
      ),
    ).data;
  },
  async operation(workspaceId: string, operationId: string, signal: AbortSignal) {
    return invitationOperationResponseSchema.parse(
      await request(workspaceId, `/operations/${operationId}`, signal),
    ).data;
  },
};
