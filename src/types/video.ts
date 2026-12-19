/**
 * A video discovered on disk, still attached to its live file handle.
 * The handle is NOT persisted directly in a serializable form; it lives
 * only in memory for the current session (see services/fileSystem.ts).
 */
export interface DiscoveredVideo {
  id: string; // stable hash, see services/videoIdentifier.ts
  name: string; // file name, e.g. "movie.mp4"
  relativePath: string; // path within the chosen root folder
  size: number;
  lastModified: number;
  handle?: FileSystemFileHandle;
  streamUrl?: string;
}

/** A subfolder discovered inside the chosen root directory. */
export interface DiscoveredFolder {
  name: string;
  relativePath: string; // e.g. "Season 1" or "Season 1/Extras"
  parentPath: string; // "" for direct children of the root folder
}

/** Enriched subfolder metadata ready for the folder browser UI. */
export interface LibraryFolder {
  name: string;
  relativePath: string;
  parentPath: string;
  directVideoCount: number;
  totalVideoCount: number;
  subfolderCount: number;
  previewThumbnailUrl: string | null;
}

/** Metadata persisted in IndexedDB so the library can render before rescanning. */
export interface VideoMetadata {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  lastModified: number;
  duration: number | null;
  addedAt: number;
}

/** Playback progress persisted in IndexedDB. */
export interface VideoProgress {
  videoId: string;
  currentTime: number;
  duration: number;
  progress: number; // 0-100
  completed: boolean;
  watchedFull?: boolean; // sticky once completed; not reset on rewatch
  updatedAt: number;
  lastPlayedAt: number;
}

/** Cached thumbnail frame persisted in IndexedDB. */
export interface ThumbnailRecord {
  videoId: string;
  blob: Blob;
  createdAt: number;
  version?: number;
}

/** Simple key/value settings store. */
export interface SettingRecord {
  key: string;
  value: unknown;
}

export type PlayerSizePreset = 'small' | 'medium' | 'large' | 'full' | 'custom';

export interface PlayerSizeSetting {
  preset: PlayerSizePreset;
  customWidth?: number;
}

/** A video combined with its live handle + persisted metadata + progress, ready for the UI. */
export interface LibraryVideo {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  lastModified: number;
  duration: number | null;
  addedAt: number;
  handle?: FileSystemFileHandle;
  streamUrl?: string;
  progress: VideoProgress | null;
  thumbnailUrl: string | null;
}

export const SUPPORTED_EXTENSIONS = ['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi'] as const;
