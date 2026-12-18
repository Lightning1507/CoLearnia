import { useCallback, useContext, useState } from 'react';
import type { SessionProjection } from '@colearnia/contracts';
import type { ComponentType, ReactNode } from 'react';
import { LiveBoardPanel } from '../board/boardPanel';
import { RoomCollaborationSlotsContext } from './roomCollaborationContext';
import type {
  RoomSlotContext,
  RoomSlotProps,
  RoomChatTarget,
  RoomCollaborationSlots,
} from './roomCollaborationContext';

export function RoomCollaborationPanel({
  projection,
  kind,
  chatFallback,
}: {
  chatFallback?: ReactNode;
  projection: SessionProjection | null;
  kind: 'chat' | 'board';
}) {
  const slots = useContext(RoomCollaborationSlotsContext);
  if (!projection) return <p role="status">Đang đồng bộ quyền truy cập…</p>;
  if (kind === 'chat' && chatFallback && !slots.Chat && !slots.HostInbox) return chatFallback;
  const context: RoomSlotContext = {
    sessionId: projection.sessionId,
    epoch: projection.epoch,
    policyRevision: projection.policyRevision,
    viewer: projection.viewer,
    hostParticipantId: projection.hostParticipantId,
  };
  // A new context remounts only the borrowed panel. Its abort fires in ref
  // cleanup, before a new target can render or send. No private state persists.
  const key = JSON.stringify([context, kind]);
  return (
    <ScopedCollaboration
      key={key}
      context={context}
      kind={kind}
      slots={slots}
      readBoard={projection.permissions.readBoard}
    />
  );
}

function ScopedCollaboration({
  context,
  slots,
  kind,
  readBoard,
}: {
  context: RoomSlotContext;
  slots: RoomCollaborationSlots;
  kind: 'chat' | 'board';
  readBoard: boolean;
}) {
  const [signal, setSignal] = useState<AbortSignal>();
  // React 19 ref cleanup is synchronous on replacement/unmount. StrictMode
  // replay gets a fresh lifetime rather than reusing an already-aborted signal.
  const attach = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const lifetime = new AbortController();
    setSignal(lifetime.signal);
    return () => lifetime.abort();
  }, []);
  return (
    <div ref={attach}>
      {signal && (
        <CollaborationContent
          context={context}
          slots={slots}
          kind={kind}
          readBoard={readBoard}
          signal={signal}
        />
      )}
    </div>
  );
}

function CollaborationContent({
  context,
  slots,
  kind,
  readBoard,
  signal,
}: {
  context: RoomSlotContext;
  slots: RoomCollaborationSlots;
  kind: 'chat' | 'board';
  readBoard: boolean;
  signal: AbortSignal;
}) {
  const [target, setTarget] = useState<RoomChatTarget>();
  const props: RoomSlotProps = { context, signal };
  const { Chat, HostInbox, Board } = slots;
  if (kind === 'board') {
    if (!readBoard) return <p>Bạn không có quyền xem bảng trong phạm vi này.</p>;
    return Board ? <Board {...props} /> : <LiveBoardPanel />;
  }
  return (
    <div className="room-chat-slot">
      <p>
        Đích gửi:{' '}
        {target?.kind === 'HOST_PRIVATE'
          ? `${target.pair.requester.displayName} ↔ ${target.pair.host.displayName}`
          : target?.kind === 'EVERYONE'
            ? context.viewer.scope.type === 'GROUP'
              ? 'Mọi người trong nhóm hiện tại'
              : 'Mọi người ở phòng chung'
            : 'Chưa chọn'}
      </p>
      <button
        type="button"
        onClick={() => setTarget({ kind: 'EVERYONE', scope: context.viewer.scope })}
      >
        Chọn Everyone trong phạm vi hiện tại
      </button>
      {HostInbox ? (
        <HostInbox
          {...props}
          onSelectPair={(pair) => {
            if (
              signal.aborted ||
              ![pair.requester.participantId, pair.host.participantId].includes(
                context.viewer.participantId,
              )
            )
              return;
            // Keep the user's selected pair, not the provider's mutable cache
            // object. A later cache refresh must never retarget the composer.
            setTarget({
              kind: 'HOST_PRIVATE',
              pair: Object.freeze({
                conversationId: pair.conversationId,
                requester: Object.freeze({
                  participantId: pair.requester.participantId,
                  displayName: pair.requester.displayName,
                }),
                host: Object.freeze({
                  participantId: pair.host.participantId,
                  displayName: pair.host.displayName,
                }),
              }),
            });
          }}
        />
      ) : (
        <p>Tin riêng với Host chưa khả dụng. Không có quyền vào nội dung nhóm qua panel này.</p>
      )}
      {target?.kind === 'HOST_PRIVATE' && (
        <p>
          Người hỏi: {target.pair.requester.displayName} · Người nhận:{' '}
          {target.pair.host.displayName}
        </p>
      )}
      {target && Chat ? (
        <ChatConversation key={JSON.stringify(target)} Chat={Chat} {...props} target={target} />
      ) : (
        <p>Chat cuộc họp chưa khả dụng hoặc chưa chọn đích gửi.</p>
      )}
    </div>
  );
}

function ChatConversation({
  Chat,
  context,
  target,
  signal: parentSignal,
}: RoomSlotProps & {
  target: RoomChatTarget;
  Chat: ComponentType<RoomSlotProps & { target: RoomChatTarget }>;
}) {
  const [signal, setSignal] = useState<AbortSignal>();
  const attach = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return;
      const lifetime = new AbortController();
      setSignal(AbortSignal.any([parentSignal, lifetime.signal]));
      return () => lifetime.abort();
    },
    [parentSignal],
  );
  return (
    <div ref={attach}>{signal && <Chat context={context} target={target} signal={signal} />}</div>
  );
}
