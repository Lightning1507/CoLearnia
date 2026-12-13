import { useQuery } from '@tanstack/react-query';
import type { SessionProjection } from '@colearnia/contracts';
import type { MainCall } from '../runtime/mainCall';
import { sessionOptions } from '../../auth/session';
import { memberApi } from '../../workspaces/member-api';
import { MeetingChatPanel } from './MeetingChatPanel';

export function MeetingChatWithAuthors({
  call,
  projection,
  workspaceId,
}: {
  call: MainCall;
  projection: SessionProjection;
  workspaceId: string;
}) {
  const { data: session } = useQuery({ ...sessionOptions, enabled: false });
  const authors = useQuery({
    queryKey: [
      'workspaces',
      session?.user.id,
      'meeting-chat-authors',
      workspaceId,
      session?.expiresAt,
    ],
    enabled: !!session,
    queryFn: async ({ signal }) => (await memberApi.list(workspaceId, null, signal)).items,
    staleTime: 15_000,
    gcTime: 0,
    retry: false,
  });
  const names = Object.fromEntries([
    ...(authors.data?.map((person) => [person.userId, person.displayName]) ?? []),
    ...(session ? [[session.user.id, session.user.displayName]] : []),
  ]);
  return (
    <MeetingChatPanel
      call={call}
      projection={projection}
      viewerUserId={session?.user.id}
      senderNames={names}
    />
  );
}
