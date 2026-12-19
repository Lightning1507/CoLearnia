import { useParams } from 'react-router-dom';
import { workspaceDocumentIdSchema } from '@colearnia/contracts';
import { RecordingPlayback } from './RecordingPlayback';

export function RecordingPage({ embedded = false }: { embedded?: boolean }) {
  const { workspaceId = '', channelId = '', recordingId } = useParams();
  const valid = [workspaceId, channelId, ...(recordingId ? [recordingId] : [])].every(
    (id) => workspaceDocumentIdSchema.safeParse(id).success,
  );
  return (
    <section
      className={`${embedded ? 'min-h-0! flex-1! overflow-y-auto!' : 'min-h-screen!'} bg-slate-50! px-4! py-6! text-slate-900! sm:px-8! dark:bg-slate-950! dark:text-slate-100!`}
      aria-label="Kênh bản ghi"
    >
      <div className="mx-auto! flex! w-full! max-w-[1600px]! flex-col! gap-5!">
        {!embedded && !recordingId && (
          <h1 className="m-0! text-base! font-semibold! tracking-normal!">Bản ghi</h1>
        )}
        {valid ? (
          <RecordingPlayback
            workspaceId={workspaceId}
            channelId={channelId}
            standalone
            {...(recordingId ? { recordingId } : {})}
          />
        ) : (
          <p role="alert">Đường dẫn bản ghi không hợp lệ.</p>
        )}
      </div>
    </section>
  );
}
