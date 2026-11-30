import {
  apiErrorSchema,
  memberOperationResponseSchema,
  memberPageResponseSchema,
} from '@colearnia/contracts';
import type { MemberMutation, MemberRoleMutation } from '@colearnia/contracts';
import { WorkspaceApiError } from './workspace-api';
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
export const memberApi = {
  async list(workspaceId: string, after: string | null, signal: AbortSignal) {
    return memberPageResponseSchema.parse(
      await request(
        `/${workspaceId}/members${after ? '?after=' + encodeURIComponent(after) : ''}`,
        signal,
      ),
    ).data;
  },
  async mutate(
    workspaceId: string,
    userId: string,
    input: MemberMutation | MemberRoleMutation,
    csrf: string,
    signal: AbortSignal,
  ) {
    return memberOperationResponseSchema.parse(
      await request(
        `/${workspaceId}/members/${userId}`,
        signal,
        'role' in input ? 'PATCH' : 'DELETE',
        input,
        csrf,
      ),
    ).data;
  },
  async operation(workspaceId: string, operationId: string, signal: AbortSignal) {
    return memberOperationResponseSchema.parse(
      await request(`/${workspaceId}/member-operations/${operationId}`, signal),
    ).data;
  },
};
