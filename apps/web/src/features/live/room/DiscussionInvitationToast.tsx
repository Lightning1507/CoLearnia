import { useState, useSyncExternalStore } from 'react';
import { UsersRoundIcon, XIcon } from 'lucide-react';
import type { DiscussionRuntime } from '../runtime/discussionRuntime';

export function DiscussionInvitationToast({ runtime }: { runtime: DiscussionRuntime }) {
  const invitations = useSyncExternalStore(runtime.subscribeInvitations, runtime.getInvitations);
  const operation = useSyncExternalStore(runtime.subscribe, runtime.getSnapshot);
  const [joinTarget, setJoinTarget] = useState<string | null>(null);
  const invitation = invitations[0];
  if (!invitation) return null;
  const busy = ['sending', 'pending', 'unknown'].includes(operation.phase);
  const joining =
    operation.event === 'discussion.join' &&
    (runtime.getPendingDiscussionJoin() === invitation.groupId ||
      joinTarget === invitation.groupId);
  const uncertain = joining && (operation.phase === 'unknown' || operation.phase === 'pending');
  const complete = () => {
    const current = runtime.getSnapshot();
    if (current.phase === 'idle' && current.event === 'discussion.join')
      runtime.dismissInvitation(invitation.groupId);
  };
  return (
    <aside
      className="discussion-invitation-toast fixed! z-[80]! top-[88px]! right-5! w-[min(320px,calc(100vw-32px))]! flex! items-start! gap-2.5! p-3! border! border-[var(--meeting-line,#d9e0e8)]! rounded-xl! bg-[var(--meeting-surface,white)]! text-[var(--meeting-ink,#202939)]! shadow-[0_8px_28px_#10182826]! text-[13px]! leading-normal! text-left! max-[440px]:top-[76px]! max-[440px]:right-4! [&_button:focus-visible]:outline-2! [&_button:focus-visible]:outline-offset-[3px]! [&_button:focus-visible]:outline-[var(--meeting-accent,#3466d6)]! [&_button:disabled]:opacity-60! [&_button:disabled]:cursor-wait!"
      aria-label="Lời mời vào nhóm"
    >
      <UsersRoundIcon
        className="discussion-invitation-icon shrink-0! basis-5! text-[var(--meeting-accent,#3466d6)]! mt-0.5!"
        size={20}
        aria-hidden="true"
      />
      <div className="discussion-invitation-copy flex-1! min-w-0! [&_p]:mt-0! [&_p]:mx-0! [&_p]:mb-2! [&_p]:wrap-anywhere! [&_button]:py-[5px]! [&_button]:px-2.5! [&_button]:border-0! [&_button]:rounded-lg! [&_button]:bg-[var(--meeting-accent,#3466d6)]! [&_button]:text-[var(--meeting-accent-ink,white)]! [&_button]:font-[inherit]! [&_button]:font-semibold! [&_button]:cursor-pointer!">
        <p role="status">
          Bạn được mời vào nhóm <strong>{invitation.name}</strong>
        </p>
        {joining && operation.phase === 'error' && (
          <p role="alert">Chưa vào được nhóm. Vui lòng thử lại.</p>
        )}
        {uncertain && <p role="status">Chưa xác nhận đã vào nhóm.</p>}
        <button
          type="button"
          disabled={busy && !uncertain}
          onClick={() => {
            if (uncertain) void runtime.retry().then(complete);
            else {
              setJoinTarget(invitation.groupId);
              void runtime.run('discussion.join', { groupId: invitation.groupId }).then(complete);
            }
          }}
        >
          {uncertain ? 'Kiểm tra kết quả' : busy && joining ? 'Đang vào nhóm…' : 'Vào nhóm'}
        </button>
      </div>
      <button
        className="discussion-invitation-dismiss grid! place-items-center! shrink-0! basis-6! size-6! p-1! border-0! rounded-md! bg-transparent! text-[var(--meeting-muted,#556377)]! cursor-pointer!"
        type="button"
        aria-label="Bỏ qua lời mời"
        onClick={() => runtime.dismissInvitation(invitation.groupId)}
      >
        <XIcon size={16} aria-hidden="true" />
      </button>
    </aside>
  );
}
