import { createContext, useContext } from 'react';
import type { InvitationContextValue } from './invitation-context-storage';
export const InvitationContext = createContext<{
  value: InvitationContextValue | null;
  update: (value: InvitationContextValue | null) => void;
}>({ value: null, update: () => {} });
export const useInvitation = () => useContext(InvitationContext);
