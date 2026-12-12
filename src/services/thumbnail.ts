export const THUMBNAIL_VERSION = 2;

const LONG_VIDEO_THUMBNAIL_SECONDS = 30;
const SHORT_VIDEO_THUMBNAIL_RATIO = 0.05;

/**
 * Generates a thumbnail for a video file by seeking to 30s for videos longer
 * than 30s (or 5% of duration for videos <= 30s) and capturing the frame onto a canvas.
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
      const { duration } = video;
      const seekTo =
        Number.isFinite(duration) && duration > 0
          ? duration > LONG_VIDEO_THUMBNAIL_SECONDS
            ? LONG_VIDEO_THUMBNAIL_SECONDS
            : duration * SHORT_VIDEO_THUMBNAIL_RATIO
          : 0;
      video.currentTime = seekTo;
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
