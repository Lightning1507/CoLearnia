import type { SessionProjection } from '@colearnia/contracts';
import { useCallCameras, useParticipantMedia } from '../runtime/callControllerContext';
import { MeetingTiles } from './CameraTiles';

// Bind only already accepted call tracks. This view never captures or requests a source.
export function MiniCallPreview({
  projection,
  localParticipantId,
}: {
  projection: SessionProjection;
  localParticipantId: string;
}) {
  const cameras = useCallCameras();
  const participantMedia = useParticipantMedia();
  const names = Object.fromEntries(
    projection.participants
      .filter(
        (person) =>
          person.participantId === localParticipantId ||
          person.participantId === projection.hostParticipantId,
      )
      .map((person) => [person.participantId, person.displayName]),
  );
  return (
    <div className="mini-call-preview">
      <MeetingTiles
        snapshot={cameras}
        participantMedia={participantMedia}
        projection={projection}
        participantNames={names}
        localParticipantId={localParticipantId}
        shared={false}
        compact
      />
    </div>
  );
}
