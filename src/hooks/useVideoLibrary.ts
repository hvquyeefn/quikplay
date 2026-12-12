import { useCallback, useEffect, useMemo, useState } from 'react';
import { scanDirectory } from '../services/fileSystem';
import { generateThumbnail, THUMBNAIL_VERSION } from '../services/thumbnail';
import { progressStore, thumbnailStore, videoStore } from '../services/indexedDb';
import type { LibraryVideo, SortOption, VideoMetadata, VideoProgress } from '../types/video';

interface UseVideoLibraryOptions {
  directoryHandle: FileSystemDirectoryHandle | null;
  includeSubfolders: boolean;
}

export function useVideoLibrary({ directoryHandle, includeSubfolders }: UseVideoLibraryOptions) {
  const [videos, setVideos] = useState<LibraryVideo[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [scanCount, setScanCount] = useState(0);
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<SortOption>('name-asc');
  const [thumbnailUrls, setThumbnailUrls] = useState<Record<string, string>>({});

  const rescan = useCallback(async () => {
    if (!directoryHandle) {
      setVideos([]);
      return;
    }

    setIsScanning(true);
    setScanCount(0);

    try {
      const discovered = await scanDirectory(directoryHandle, {
        includeSubfolders,
        onProgress: setScanCount,
      });

      const [existingMeta, existingProgress] = await Promise.all([
        videoStore.getAll(),
        progressStore.getAll(),
      ]);

      const metaById = new Map(existingMeta.map((m) => [m.id, m]));
      const progressById = new Map(existingProgress.map((p) => [p.videoId, p]));

      const now = Date.now();
      const nextVideos: LibraryVideo[] = [];

      for (const file of discovered) {
        let meta = metaById.get(file.id);
        if (!meta) {
          meta = {
            id: file.id,
            name: file.name,
            relativePath: file.relativePath,
            size: file.size,
            lastModified: file.lastModified,
            duration: null,
            addedAt: now,
          };
          await videoStore.put(meta);
        }

        nextVideos.push({
          id: file.id,
          name: file.name,
          relativePath: file.relativePath,
          size: file.size,
          lastModified: file.lastModified,
          duration: meta.duration,
          addedAt: meta.addedAt,
          handle: file.handle,
          progress: progressById.get(file.id) ?? null,
          thumbnailUrl: null,
        });
      }

      setVideos(nextVideos);
    } finally {
      setIsScanning(false);
    }
  }, [directoryHandle, includeSubfolders]);

  useEffect(() => {
    rescan();
  }, [rescan]);

  // Lazily build thumbnails (and duration, if unknown) for visible videos
  // that don't have a cached one yet, without blocking the initial render.
  useEffect(() => {
    let cancelled = false;

    async function ensureThumbnails() {
      for (const video of videos) {
        if (cancelled) return;
        if (thumbnailUrls[video.id]) continue;

        const cached = await thumbnailStore.get(video.id);
        if (cancelled) return;

        if (cached && cached.version === THUMBNAIL_VERSION) {
          const url = URL.createObjectURL(cached.blob);
          setThumbnailUrls((prev) => ({ ...prev, [video.id]: url }));
          continue;
        }

        try {
          const file = await video.handle.getFile();
          const blob = await generateThumbnail(file);
          if (cancelled) return;
          if (blob) {
            await thumbnailStore.put({
              videoId: video.id,
              blob,
              createdAt: Date.now(),
              version: THUMBNAIL_VERSION,
            });
            const url = URL.createObjectURL(blob);
            setThumbnailUrls((prev) => ({ ...prev, [video.id]: url }));
          } else if (cached) {
            const url = URL.createObjectURL(cached.blob);
            setThumbnailUrls((prev) => ({ ...prev, [video.id]: url }));
          }
        } catch {
          // Skip files that can't be read (permission revoked mid-session, etc).
        }
      }
    }

    ensureThumbnails();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videos]);

  const updateVideoDuration = useCallback(async (videoId: string, duration: number) => {
    const meta = await videoStore.get(videoId);
    if (meta) {
      await videoStore.put({ ...meta, duration });
    }
    setVideos((prev) => prev.map((v) => (v.id === videoId ? { ...v, duration } : v)));
  }, []);

  const upsertProgress = useCallback((progress: VideoProgress) => {
    setVideos((prev) => prev.map((v) => (v.id === progress.videoId ? { ...v, progress } : v)));
  }, []);

  const decoratedVideos: LibraryVideo[] = useMemo(
    () => videos.map((v) => ({ ...v, thumbnailUrl: thumbnailUrls[v.id] ?? null })),
    [videos, thumbnailUrls],
  );

  const filteredAndSorted = useMemo(() => {
    const term = search.trim().toLowerCase();
    let list = decoratedVideos;
    if (term) {
      list = list.filter((v) => v.name.toLowerCase().includes(term));
    }

    const sorted = [...list];
    switch (sort) {
      case 'name-asc':
        sorted.sort((a, b) => a.name.localeCompare(b.name));
        break;
      case 'name-desc':
        sorted.sort((a, b) => b.name.localeCompare(a.name));
        break;
      case 'recently-added':
        sorted.sort((a, b) => b.addedAt - a.addedAt);
        break;
      case 'recently-played':
        sorted.sort((a, b) => (b.progress?.lastPlayedAt ?? 0) - (a.progress?.lastPlayedAt ?? 0));
        break;
      case 'duration':
        sorted.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0));
        break;
      case 'progress':
        sorted.sort((a, b) => (b.progress?.progress ?? 0) - (a.progress?.progress ?? 0));
        break;
    }
    return sorted;
  }, [decoratedVideos, search, sort]);

  const continueWatching = useMemo(() => {
    return decoratedVideos
      .filter((v) => v.progress && !v.progress.completed && v.progress.progress > 1)
      .sort((a, b) => (b.progress?.lastPlayedAt ?? 0) - (a.progress?.lastPlayedAt ?? 0))[0];
  }, [decoratedVideos]);

  return {
    videos: filteredAndSorted,
    allVideos: decoratedVideos,
    isScanning,
    scanCount,
    search,
    setSearch,
    sort,
    setSort,
    rescan,
    updateVideoDuration,
    upsertProgress,
    continueWatching,
  };
}
