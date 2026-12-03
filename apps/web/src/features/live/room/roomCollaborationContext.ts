import { createContext } from 'react';
import type { ComponentType } from 'react';
import type { SessionProjection } from '@colearnia/contracts';

// Providers supply authorized content, never a Workspace roster or credentials.
export type HostPrivatePair = Readonly<{
  conversationId: string;
  requester: Readonly<{ participantId: string; displayName: string }>;
  host: Readonly<{ participantId: string; displayName: string }>;
}>;
export type RoomSlotContext = Readonly<{
  sessionId: string;
  epoch: string;
  policyRevision: number;
  viewer: SessionProjection['viewer'];
  hostParticipantId: string | null;
}>;
export type RoomSlotProps = { context: RoomSlotContext; signal: AbortSignal };
export type RoomChatTarget =
  | { kind: 'EVERYONE'; scope: SessionProjection['viewer']['scope'] }
  | { kind: 'HOST_PRIVATE'; pair: HostPrivatePair };
export type RoomCollaborationSlots = {
  Chat?: ComponentType<RoomSlotProps & { target: RoomChatTarget }>;
  HostInbox?: ComponentType<RoomSlotProps & { onSelectPair(pair: HostPrivatePair): void }>;
  Board?: ComponentType<RoomSlotProps>;
};
export const RoomCollaborationSlotsContext = createContext<RoomCollaborationSlots>({});
