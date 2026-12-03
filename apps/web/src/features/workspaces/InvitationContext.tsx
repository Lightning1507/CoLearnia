import { useEffect, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { InvitationContext } from './invitation-context';
import {
  invitationSnapshot,
  updateInvitation,
  subscribeInvitation,
  invitationFromFragment,
} from './invitation-context-storage';
export function InvitationProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const value = useSyncExternalStore(subscribeInvitation, invitationSnapshot, () => null);
  useEffect(() => {
    if (location.pathname === '/invite' && location.hash) {
      const next = invitationFromFragment(location.hash);
      updateInvitation(next);
      navigate('/invite', { replace: true });
    }
  }, [location.pathname, location.hash, navigate]);
  return (
    <InvitationContext.Provider value={{ value, update: updateInvitation }}>
      {location.pathname === '/invite' && location.hash ? (
        <main role="status">Đang mở lời mời…</main>
      ) : (
        children
      )}
    </InvitationContext.Provider>
  );
}
