export const THUMBNAIL_VERSION = 2;

const LONG_VIDEO_THUMBNAIL_SECONDS = 30;
const SHORT_VIDEO_THUMBNAIL_RATIO = 0.05;

export interface ThumbnailResult {
  blob: Blob | null;
  duration: number | null;
}

function normalizeDuration(duration: number): number | null {
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

function resolveMediaSource(source: File | string): { url: string; revoke: boolean } {
  if (typeof source === 'string') {
    return { url: source, revoke: false };
  }
  return { url: URL.createObjectURL(source), revoke: true };
}

/**
 * Reads only the metadata duration (in seconds) of a video file or URL without
 * seeking or decoding frames.
 */
export async function readVideoDuration(source: File | string): Promise<number | null> {
  return new Promise((resolve) => {
    const { url, revoke } = resolveMediaSource(source);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.src = url;

    let settled = false;
    const finish = (duration: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (revoke) URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load();
      resolve(duration);
    };

    const timeout = setTimeout(() => finish(null), 5000);

    video.addEventListener('loadedmetadata', () => {
      finish(normalizeDuration(video.duration));
    });

    video.addEventListener('error', () => {
      finish(null);
    });
  });
}

/**
 * Generates a thumbnail for a video file by seeking to 30s for videos longer
 * than 30s (or 5% of duration for videos <= 30s) and capturing the frame onto a canvas.
 * Also returns the video's duration in seconds when available.
 */
export async function generateThumbnail(source: File | string): Promise<ThumbnailResult> {
  return new Promise((resolve) => {
    const { url, revoke } = resolveMediaSource(source);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.src = url;

    let settled = false;
    let capturedDuration: number | null = null;

    const cleanup = () => {
      if (revoke) URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load();
    };

    const finish = (blob: Blob | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ blob, duration: capturedDuration });
    };

    // Guard against files that never fire the expected events (longer grace for Wi-Fi streams).
    const timeout = setTimeout(() => finish(null), revoke ? 8000 : 12000);

    video.addEventListener('loadedmetadata', () => {
      capturedDuration = normalizeDuration(video.duration);
      const seekTo =
        capturedDuration !== null
          ? capturedDuration > LONG_VIDEO_THUMBNAIL_SECONDS
            ? LONG_VIDEO_THUMBNAIL_SECONDS
            : capturedDuration * SHORT_VIDEO_THUMBNAIL_RATIO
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

    video.load();
  });
}
