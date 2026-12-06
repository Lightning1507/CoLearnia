import {
  apiErrorSchema,
  privateAccessPageResponseSchema,
  privateAccessOperationResponseSchema,
} from '@colearnia/contracts';
import type { PrivateAccessMutation } from '@colearnia/contracts';
import { WorkspaceApiError } from '../workspaces/workspace-api';
const base = import.meta.env.VITE_API_BASE_URL ?? '/api/v1';
async function request(
  path: string,
  signal: AbortSignal,
  method = 'GET',
  body?: object,
  csrf?: string,
) {
  const response = await fetch(`${base}/workspaces${path}`, {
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
export const privateAccessApi = {
  async list(workspaceId: string, channelId: string, after: string | null, signal: AbortSignal) {
    return privateAccessPageResponseSchema.parse(
      await request(
        `/${workspaceId}/channels/${channelId}/access-grants${after ? '?after=' + encodeURIComponent(after) : ''}`,
        signal,
      ),
    ).data;
  },
  async mutate(
    workspaceId: string,
    channelId: string,
    membershipId: string,
    action: 'ADD' | 'REMOVE',
    input: PrivateAccessMutation,
    csrf: string,
    signal: AbortSignal,
  ) {
    return privateAccessOperationResponseSchema.parse(
      await request(
        `/${workspaceId}/channels/${channelId}/access-grants/${membershipId}`,
        signal,
        action === 'ADD' ? 'PUT' : 'DELETE',
        input,
        csrf,
      ),
    ).data;
  },
  async operation(
    workspaceId: string,
    channelId: string,
    operationId: string,
    signal: AbortSignal,
  ) {
    return privateAccessOperationResponseSchema.parse(
      await request(
        `/${workspaceId}/channels/${channelId}/access-operations/${operationId}`,
        signal,
      ),
    ).data;
  },
};
