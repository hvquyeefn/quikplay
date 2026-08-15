/**
 * Generates a thumbnail for a video file by seeking to ~5% (or 2s,
 * whichever is smaller) and capturing the frame onto a canvas.
 */
export async function generateThumbnail(file: File): Promise<Blob | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.src = url;

    let settled = false;
    const cleanup = () => {
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load();
    };

    const finish = (blob: Blob | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(blob);
    };

    // Guard against files that never fire the expected events.
    const timeout = setTimeout(() => finish(null), 8000);

    video.addEventListener('loadedmetadata', () => {
      const seekTo = Math.min(video.duration * 0.05, 2);
      video.currentTime = Number.isFinite(seekTo) && seekTo > 0 ? seekTo : 0;
    });

    video.addEventListener('seeked', () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth || 320;
        canvas.height = video.videoHeight || 180;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (blob) => {
            clearTimeout(timeout);
            finish(blob);
          },
          'image/jpeg',
          0.75,
        );
      } catch {
        clearTimeout(timeout);
        finish(null);
      }
    });

    video.addEventListener('error', () => {
      clearTimeout(timeout);
      finish(null);
    });
  });
}
