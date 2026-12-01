import { memo, useCallback, useRef } from 'react';
import type { ObservationSession } from '../lib/session';

/** Native playback has no dependency on AI responses, boxes or sampling rate. */
export default memo(function CameraPreview({ session, on, pi, version, playback, streamPaused }: {
  session: ObservationSession; on: boolean; pi: boolean; version?: number; playback?: boolean; streamPaused?: boolean;
}) {
  const piImg = useRef<HTMLImageElement | null>(null);
  const attachPi = useCallback((node: HTMLImageElement | null) => {
    // Explicitly abort Chromium's open MJPEG HTTP stream on unmount so
    // /api/pi/stream stops immediately once PixelPreview takes over.
    if (!node && piImg.current) piImg.current.src = '';
    piImg.current = node;
    session.attachPiImage(node);
  }, [session]);
  return <>
    <video ref={session.attachVideo} muted playsInline autoPlay
      aria-label={playback ? 'Video lớp học' : 'Video trực tiếp từ webcam'} className={on && !pi ? '' : 'media-hidden'}
      onTimeUpdate={playback ? session.playbackTimeUpdate : undefined}
      onEnded={playback ? session.playbackFinished : undefined} onError={playback ? session.playbackError : undefined} />
    {on && pi && !streamPaused && <img ref={attachPi} key={version} className="pi-video" src={'/api/pi/stream?v=' + (version ?? 0)}
      onError={() => session.piStreamError()} alt="Video trực tiếp từ Raspberry Pi 4" />}
  </>;
});
