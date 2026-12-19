import type { DiscoveredFolder } from '../types/video';

export interface RemoteVideoEntry {
  id: string;
  name: string;
  relativePath: string;
  size: number;
  lastModified: number;
  streamUrl: string;
}

export interface RemoteServerInfo {
  configured: boolean;
  mediaRoot: string | null;
  folderName: string | null;
  urls: string[];
  cancelled?: boolean;
  error?: string;
}

export interface RemoteLibraryResponse {
  configured: boolean;
  mediaRoot: string | null;
  folderName: string | null;
  folders: DiscoveredFolder[];
  videos: RemoteVideoEntry[];
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  const contentType = res.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) {
    throw new Error(
      'Server needs a restart to enable Wi-Fi sharing (restart npm run dev / npm run preview).',
    );
  }
  return (await res.json()) as T;
}

export async function fetchRemoteInfo(): Promise<RemoteServerInfo> {
  const res = await fetch('/__quikplay_remote/info', { cache: 'no-store' });
  const data = await parseJsonResponse<RemoteServerInfo>(res);
  if (!res.ok) {
    throw new Error(data.error || `Server returned ${res.status}`);
  }
  return data;
}

export async function fetchRemoteLibrary(): Promise<RemoteLibraryResponse> {
  const res = await fetch('/__quikplay_remote/library', { cache: 'no-store' });
  const data = await parseJsonResponse<RemoteLibraryResponse & { error?: string }>(res);
  if (!res.ok) {
    throw new Error(data.error || `Server returned ${res.status}`);
  }
  return data;
}

export async function setRemoteMediaRoot(mediaRoot: string): Promise<RemoteServerInfo> {
  const res = await fetch('/__quikplay_remote/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mediaRoot }),
  });
  const data = await parseJsonResponse<RemoteServerInfo>(res);
  if (!res.ok) {
    throw new Error(data.error || 'Failed to update shared folder');
  }
  return data;
}

export async function pickRemoteFolderNative(): Promise<RemoteServerInfo> {
  const res = await fetch('/__quikplay_remote/pick-folder', {
    method: 'POST',
  });
  const data = await parseJsonResponse<RemoteServerInfo>(res);
  if (!res.ok) {
    throw new Error(data.error || 'Failed to pick folder on MacBook');
  }
  return data;
}

export async function matchRemoteFolder(
  folderName: string,
  samples: Array<{ relativePath: string; size: number }>,
): Promise<void> {
  if (samples.length === 0) return;
  try {
    await fetch('/__quikplay_remote/match-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderName, samples: samples.slice(0, 3) }),
    });
  } catch {
    // Non-fatal: remote sharing is best-effort when running locally.
  }
}

export function getSharedThumbnailUrl(videoId: string): string {
  return `/__quikplay_remote/thumbnails/${encodeURIComponent(videoId)}`;
}

export async function fetchSharedThumbnailIds(): Promise<Set<string>> {
  try {
    const res = await fetch('/__quikplay_remote/thumbnails', { cache: 'no-store' });
    if (!res.ok) return new Set();
    const data = await parseJsonResponse<{ ids?: string[] }>(res);
    return new Set(Array.isArray(data.ids) ? data.ids : []);
  } catch {
    return new Set();
  }
}

export async function uploadSharedThumbnail(videoId: string, blob: Blob): Promise<void> {
  try {
    await fetch(getSharedThumbnailUrl(videoId), {
      method: 'PUT',
      headers: { 'Content-Type': blob.type || 'image/jpeg' },
      body: blob,
    });
  } catch {
    // Non-fatal
  }
}

export async function deleteSharedThumbnail(videoId: string): Promise<void> {
  try {
    await fetch(getSharedThumbnailUrl(videoId), { method: 'DELETE' });
  } catch {
    // Non-fatal
  }
}
