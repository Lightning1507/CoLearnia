/** CSS pixels relative to the top-left of the share video frame. */
export type StageVideoContentRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export function containVideoRect(
  frameWidth: number,
  frameHeight: number,
  videoWidth: number,
  videoHeight: number,
): StageVideoContentRect | null {
  if (frameWidth <= 0 || frameHeight <= 0 || videoWidth <= 0 || videoHeight <= 0) return null;

  const scale = Math.min(frameWidth / videoWidth, frameHeight / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  return { x: (frameWidth - width) / 2, y: (frameHeight - height) / 2, width, height };
}

export function observeStageVideoContentRect(
  video: HTMLVideoElement,
  report: (rect: StageVideoContentRect | null) => void,
): () => void {
  let frameWidth = 0;
  let frameHeight = 0;
  let previous: StageVideoContentRect | null = null;
  const update = () => {
    const next =
      video.readyState >= HTMLMediaElement.HAVE_METADATA
        ? containVideoRect(frameWidth, frameHeight, video.videoWidth, video.videoHeight)
        : null;
    if (
      previous === next ||
      (previous &&
        next &&
        previous.x === next.x &&
        previous.y === next.y &&
        previous.width === next.width &&
        previous.height === next.height)
    ) {
      return;
    }
    previous = next;
    report(next);
  };
  const clear = () => {
    if (!previous) return;
    previous = null;
    report(null);
  };
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return;
    ({ width: frameWidth, height: frameHeight } = entry.contentRect);
    update();
  });
  observer.observe(video);
  video.addEventListener('loadedmetadata', update);
  video.addEventListener('resize', update);
  video.addEventListener('emptied', clear);
  return () => {
    observer.disconnect();
    video.removeEventListener('loadedmetadata', update);
    video.removeEventListener('resize', update);
    video.removeEventListener('emptied', clear);
    clear();
  };
}
