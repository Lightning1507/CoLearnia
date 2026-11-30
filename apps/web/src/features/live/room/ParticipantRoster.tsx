import type { SessionProjection } from '@colearnia/contracts';
import { useParticipantMedia } from '../runtime/callControllerContext';
import { participantMediaState } from '../runtime/participantMedia';

export function ParticipantRoster({
  projection,
}: {
  projection: SessionProjection | null | undefined;
}) {
  const snapshot = useParticipantMedia();
  return (
    <ul className="main-call-roster">
      {projection?.participants.map((person) => {
        const state = participantMediaState(snapshot, person.participantId, projection);
        return (
          <li
            key={person.participantId}
            data-speaking={state.speaking === 'speaking'}
            aria-label={
              state.speaking === 'speaking' ? person.displayName + ' · Đang nói' : undefined
            }
          >
            <strong>
              {person.displayName}
              {person.role === 'HOST' ? ' · Host' : ''}
            </strong>
          </li>
        );
      })}
    </ul>
  );
}
