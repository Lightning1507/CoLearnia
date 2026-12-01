import { useState } from 'react';
import { WorkspaceMembers } from './WorkspaceMembers';
import { WorkspaceInvitations } from './WorkspaceInvitations';
export function WorkspaceAdministration(props: {
  workspaceId: string;
  workspaceName: string;
  userId: string;
  expiresAt: string;
  canManage: boolean;
  onAccessLost: () => void;
}) {
  const [view, setView] = useState<'members' | 'invite'>('members');
  return (
    <>
      {props.canManage && (
        <nav className="ws-admin-tabs" aria-label="Quản trị Workspace">
          <button
            type="button"
            aria-pressed={view === 'members'}
            onClick={() => setView('members')}
          >
            Thành viên
          </button>
          <button type="button" aria-pressed={view === 'invite'} onClick={() => setView('invite')}>
            Link mời
          </button>
        </nav>
      )}
      {props.canManage && view === 'invite' ? (
        <WorkspaceInvitations
          workspaceId={props.workspaceId}
          userId={props.userId}
          expiresAt={props.expiresAt}
        />
      ) : (
        <WorkspaceMembers {...props} />
      )}
    </>
  );
}
