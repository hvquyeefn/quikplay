import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  deleteFileAtPath,
  ensureWritePermission,
  getParentPath,
  scanDirectory,
} from '../services/fileSystem';
import { computeLegacyVideoIds } from '../services/videoIdentifier';
import {
  deleteSharedThumbnail,
  fetchSharedThumbnailIds,
  getSharedThumbnailUrl,
  matchRemoteFolder,
  uploadSharedThumbnail,
  type RemoteLibraryResponse,
} from '../services/remoteLibrary';
import { generateThumbnail, readVideoDuration, THUMBNAIL_VERSION } from '../services/thumbnail';
import { captionStore, progressStore, thumbnailStore, videoStore } from '../services/indexedDb';
import { subscribeRemoteDbUpdate, syncSharedDatabase } from '../services/sharedDbSync';
import type {
  DiscoveredFolder,
  DiscoveredVideo,
  LibraryFolder,
  LibraryVideo,
  VideoProgress,
} from '../types/video';

export interface FolderBreadcrumb {
  name: string;
  path: string;
}

interface UseVideoLibraryOptions {
  directoryHandle: FileSystemDirectoryHandle | null;
  remoteLibrary?: RemoteLibraryResponse | null;
}

function isWithinFolder(videoFolderPath: string, targetFolderPath: string): boolean {
  if (!targetFolderPath) return true;
  return (
    videoFolderPath === targetFolderPath || videoFolderPath.startsWith(`${targetFolderPath}/`)
  );
}

function buildLibraryFolders(
  targetFolders: DiscoveredFolder[],
  decoratedVideos: LibraryVideo[],
  allFolders: DiscoveredFolder[],
): LibraryFolder[] {
  const enriched = targetFolders.map((folder) => {
    let directVideoCount = 0;
    let totalVideoCount = 0;
    let previewThumbnailUrl: string | null = null;

    for (const video of decoratedVideos) {
      const videoDir = getParentPath(video.relativePath);
      if (videoDir === folder.relativePath) {
        directVideoCount += 1;
        totalVideoCount += 1;
        if (!previewThumbnailUrl && video.thumbnailUrl) {
          previewThumbnailUrl = video.thumbnailUrl;
        }
      } else if (videoDir.startsWith(`${folder.relativePath}/`)) {
        totalVideoCount += 1;
        if (!previewThumbnailUrl && video.thumbnailUrl) {
          previewThumbnailUrl = video.thumbnailUrl;
        }
      }
    }

    const subfolderCount = allFolders.filter((f) => f.parentPath === folder.relativePath).length;

    return {
      name: folder.name,
      relativePath: folder.relativePath,
      parentPath: folder.parentPath,
      directVideoCount,
      totalVideoCount,
      subfolderCount,
      previewThumbnailUrl,
    };
  });

  enriched.sort((a, b) => a.name.localeCompare(b.name));
  return enriched;
}

export function useVideoLibrary({ directoryHandle, remoteLibrary = null }: UseVideoLibraryOptions) {
  const [videos, setVideos] = useState<LibraryVideo[]>([]);
  const [folders, setFolders] = useState<DiscoveredFolder[]>([]);
  const [currentFolderPath, setCurrentFolderPathState] = useState('');
  const [isScanning, setIsScanning] = useState(false);
  const [scanCount, setScanCount] = useState(0);
  const [search, setSearch] = useState('');
  const [scanGeneration, setScanGeneration] = useState(0);
  const [thumbnailUrls, setThumbnailUrls] = useState<Record<string, string>>({});
  const thumbnailUrlsRef = useRef<Record<string, string>>({});
  thumbnailUrlsRef.current = thumbnailUrls;
  const videosRef = useRef<LibraryVideo[]>([]);
  videosRef.current = videos;
  const attemptedDurationRef = useRef<Set<string>>(new Set());

  // Reset folder navigation when switching the root folder.
  useEffect(() => {
    setCurrentFolderPathState('');
    setSearch('');
    attemptedDurationRef.current.clear();
  }, [directoryHandle, remoteLibrary?.mediaRoot]);

  // Refresh in-memory progress & metadata when shared-db sync pulls updates from another port.
  useEffect(() => {
    return subscribeRemoteDbUpdate(() => {
      void Promise.all([progressStore.getAll(), videoStore.getAll()]).then(([allProg, allMeta]) => {
        const progMap = new Map(allProg.map((p) => [p.videoId, p]));
        const metaMap = new Map(allMeta.map((m) => [m.id, m]));
        setVideos((prev) =>
          prev.map((v) => ({
            ...v,
            duration: metaMap.get(v.id)?.duration ?? v.duration,
            progress: progMap.get(v.id) ?? null,
          })),
        );
      });
    });
  }, []);

  const setCurrentFolderPath = useCallback((path: string) => {
    setCurrentFolderPathState(path);
    setSearch('');
  }, []);

  const rescan = useCallback(async () => {
    if (!directoryHandle && !remoteLibrary?.configured) {
      setVideos([]);
      setFolders([]);
      setCurrentFolderPathState('');
      return;
    }

    setIsScanning(true);
    setScanCount(0);

    try {
      let discoveredVideos: DiscoveredVideo[];
      let discoveredFolders: DiscoveredFolder[];

      if (directoryHandle) {
        const scanned = await scanDirectory(directoryHandle, { onProgress: setScanCount });
        discoveredVideos = scanned.videos;
        discoveredFolders = scanned.folders;
        if (discoveredVideos.length > 0) {
          void matchRemoteFolder(
            directoryHandle.name,
            discoveredVideos.slice(0, 3).map((v) => ({
              relativePath: v.relativePath,
              size: v.size,
            })),
          );
        }
      } else {
        await syncSharedDatabase();
        discoveredVideos = (remoteLibrary?.videos ?? []).map((v) => ({
          id: v.id,
          name: v.name,
          relativePath: v.relativePath,
          size: v.size,
          lastModified: v.lastModified,
          streamUrl: v.streamUrl,
        }));
        discoveredFolders = remoteLibrary?.folders ?? [];
        setScanCount(discoveredVideos.length);
      }

      const [existingMeta, existingProgress] = await Promise.all([
        videoStore.getAll(),
        progressStore.getAll(),
      ]);

      const metaById = new Map(existingMeta.map((m) => [m.id, m]));
      const metaByFingerprint = new Map<string, typeof existingMeta>();
      for (const m of existingMeta) {
        const key = `${m.name}|${m.size}|${m.lastModified}`;
        const list = metaByFingerprint.get(key);
        if (list) list.push(m);
        else metaByFingerprint.set(key, [m]);
      }
      const progressById = new Map(existingProgress.map((p) => [p.videoId, p]));

      const now = Date.now();
      const nextVideos: LibraryVideo[] = [];

      for (const file of discoveredVideos) {
        const fingerprint = `${file.name}|${file.size}|${file.lastModified}`;
        const matchingMeta = metaByFingerprint.get(fingerprint) ?? [];
        const legacyIds = await computeLegacyVideoIds({
          relativePath: file.relativePath,
          name: file.name,
          size: file.size,
          lastModified: file.lastModified,
        });

        const candidateIds = new Set<string>([
          file.id,
          ...legacyIds,
          ...matchingMeta.map((m) => m.id),
        ]);

        // Pick the most recently updated watch progress across canonical + legacy IDs
        // so progress saved when opening a subfolder or parent folder stays in sync.
        let latestProgress: VideoProgress | null = null;
        for (const candidateId of candidateIds) {
          const candidate = progressById.get(candidateId);
          if (candidate && (!latestProgress || candidate.updatedAt > latestProgress.updatedAt)) {
            latestProgress = candidate;
          }
        }

        const existingCanonicalProgress = progressById.get(file.id) ?? null;
        let progress = existingCanonicalProgress;
        if (
          latestProgress &&
          (!existingCanonicalProgress ||
            latestProgress.updatedAt > existingCanonicalProgress.updatedAt)
        ) {
          progress = { ...latestProgress, videoId: file.id };
          await progressStore.put(progress);
          progressById.set(file.id, progress);
        }

        const progressDuration =
          progress && Number.isFinite(progress.duration) && progress.duration > 0
            ? progress.duration
            : null;
        const inheritedDuration =
          matchingMeta.find((m) => m.duration != null && m.duration > 0)?.duration ?? null;
        const bestDuration = inheritedDuration ?? progressDuration;

        let meta = metaById.get(file.id);
        if (!meta) {
          const earliestAddedAt = matchingMeta.reduce(
            (min, m) => Math.min(min, m.addedAt),
            now,
          );
          meta = {
            id: file.id,
            name: file.name,
            relativePath: file.relativePath,
            size: file.size,
            lastModified: file.lastModified,
            duration: bestDuration,
            addedAt: earliestAddedAt,
          };
          await videoStore.put(meta);
          metaById.set(file.id, meta);
        } else if (meta.duration == null && bestDuration != null) {
          meta = { ...meta, duration: bestDuration };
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
          streamUrl: file.streamUrl,
          progress,
          thumbnailUrl: null,
        });
      }

      setFolders(discoveredFolders);
      setVideos(nextVideos);
      setScanGeneration((g) => g + 1);
      setCurrentFolderPathState((prev) => {
        if (!prev) return '';
        return discoveredFolders.some((f) => f.relativePath === prev) ? prev : '';
      });
    } finally {
      setIsScanning(false);
    }
  }, [directoryHandle, remoteLibrary]);

  useEffect(() => {
    rescan();
  }, [rescan]);

  const updateVideoDuration = useCallback(async (videoId: string, duration: number) => {
    const meta = await videoStore.get(videoId);
    if (meta) {
      await videoStore.put({ ...meta, duration });
    }
    setVideos((prev) => prev.map((v) => (v.id === videoId ? { ...v, duration } : v)));
  }, []);

  // Lazily build thumbnails and probe missing video durations, prioritizing the
  // active folder and its immediate subfolders so visible cards populate first.
  useEffect(() => {
    if (scanGeneration === 0) return;
    let cancelled = false;

    const prioritized = [...videosRef.current].sort((a, b) => {
      const aDir = getParentPath(a.relativePath);
      const bDir = getParentPath(b.relativePath);
      const aDirect = aDir === currentFolderPath ? 0 : isWithinFolder(aDir, currentFolderPath) ? 1 : 2;
      const bDirect = bDir === currentFolderPath ? 0 : isWithinFolder(bDir, currentFolderPath) ? 1 : 2;
      return aDirect - bDirect;
    });

    async function ensureThumbnailsAndDurations() {
      const sharedIds = await fetchSharedThumbnailIds();
      if (cancelled) return;

      for (const video of prioritized) {
        if (cancelled) return;

        const needsThumbnail = !thumbnailUrlsRef.current[video.id];
        const needsDuration =
          video.duration == null && !attemptedDurationRef.current.has(video.id);

        if (!needsThumbnail && !needsDuration) continue;

        try {
          const getMediaSource = async (): Promise<File | string | null> => {
            if (video.handle) return video.handle.getFile();
            return video.streamUrl ?? null;
          };

          const isCurrentDirVideo = getParentPath(video.relativePath) === currentFolderPath;
          const allowRemoteFetch = Boolean(video.handle) || isCurrentDirVideo;

          if (needsThumbnail) {
            // On mobile/remote mode, always prefer the exact thumbnail synced from the host MacBook.
            if (!video.handle && sharedIds.has(video.id)) {
              const sharedUrl = getSharedThumbnailUrl(video.id);
              setThumbnailUrls((prev) => ({ ...prev, [video.id]: sharedUrl }));

              if (needsDuration && allowRemoteFetch) {
                const mediaSource = await getMediaSource();
                if (cancelled || !mediaSource) return;
                const duration = await readVideoDuration(mediaSource);
                if (cancelled) return;
                attemptedDurationRef.current.add(video.id);
                if (duration != null) {
                  await updateVideoDuration(video.id, duration);
                }
              }
              continue;
            }

            const cached = await thumbnailStore.get(video.id);
            if (cancelled) return;

            if (cached && cached.version === THUMBNAIL_VERSION) {
              const url = URL.createObjectURL(cached.blob);
              setThumbnailUrls((prev) => ({ ...prev, [video.id]: url }));

              if (video.handle && !sharedIds.has(video.id)) {
                sharedIds.add(video.id);
                void uploadSharedThumbnail(video.id, cached.blob);
              }

              if (needsDuration && allowRemoteFetch) {
                const mediaSource = await getMediaSource();
                if (cancelled || !mediaSource) return;
                const duration = await readVideoDuration(mediaSource);
                if (cancelled) return;
                attemptedDurationRef.current.add(video.id);
                if (duration != null) {
                  await updateVideoDuration(video.id, duration);
                }
              }
              continue;
            }

            if (!allowRemoteFetch) continue;

            const mediaSource = await getMediaSource();
            if (cancelled || !mediaSource) return;
            const { blob, duration } = await generateThumbnail(mediaSource);
            if (cancelled) return;
            attemptedDurationRef.current.add(video.id);

            if (blob) {
              await thumbnailStore.put({
                videoId: video.id,
                blob,
                createdAt: Date.now(),
                version: THUMBNAIL_VERSION,
              });
              const url = URL.createObjectURL(blob);
              setThumbnailUrls((prev) => ({ ...prev, [video.id]: url }));
              if (!sharedIds.has(video.id)) {
                sharedIds.add(video.id);
                void uploadSharedThumbnail(video.id, blob);
              }
            } else if (cached) {
              const url = URL.createObjectURL(cached.blob);
              setThumbnailUrls((prev) => ({ ...prev, [video.id]: url }));
            }

            if (video.duration == null && duration != null) {
              await updateVideoDuration(video.id, duration);
            }
          } else if (needsDuration && allowRemoteFetch) {
            const mediaSource = await getMediaSource();
            if (cancelled || !mediaSource) return;
            const duration = await readVideoDuration(mediaSource);
            if (cancelled) return;
            attemptedDurationRef.current.add(video.id);
            if (duration != null) {
              await updateVideoDuration(video.id, duration);
            }
          }
        } catch {
          // Skip files that can't be read (permission revoked mid-session, etc).
        }
      }
    }

    ensureThumbnailsAndDurations();

    return () => {
      cancelled = true;
    };
  }, [scanGeneration, currentFolderPath, updateVideoDuration]);

  const upsertProgress = useCallback((progress: VideoProgress) => {
    setVideos((prev) => prev.map((v) => (v.id === progress.videoId ? { ...v, progress } : v)));
  }, []);

  const resetVideoProgress = useCallback(async (videoId: string): Promise<VideoProgress | null> => {
    const existing = await progressStore.get(videoId);
    const keepWatchedFull = Boolean(existing?.watchedFull || existing?.completed);

    if (existing && keepWatchedFull) {
      const resetRecord: VideoProgress = {
        ...existing,
        currentTime: 0,
        progress: 0,
        completed: false,
        watchedFull: true,
        updatedAt: Date.now(),
      };
      await progressStore.put(resetRecord);
      setVideos((prev) => prev.map((v) => (v.id === videoId ? { ...v, progress: resetRecord } : v)));
      return resetRecord;
    }

    await progressStore.delete(videoId);
    setVideos((prev) => prev.map((v) => (v.id === videoId ? { ...v, progress: null } : v)));
    return null;
  }, []);

  const toggleWatchedFull = useCallback(async (video: LibraryVideo): Promise<VideoProgress> => {
    const existing = (await progressStore.get(video.id)) ?? video.progress;
    const currentlyWatched = Boolean(existing?.watchedFull || existing?.completed);
    const nextWatchedFull = !currentlyWatched;
    const now = Date.now();

    const updated: VideoProgress = existing
      ? {
          ...existing,
          completed: nextWatchedFull ? existing.completed : false,
          watchedFull: nextWatchedFull,
          updatedAt: now,
        }
      : {
          videoId: video.id,
          currentTime: 0,
          duration: video.duration ?? 0,
          progress: 0,
          completed: false,
          watchedFull: nextWatchedFull,
          updatedAt: now,
          lastPlayedAt: now,
        };

    await progressStore.put(updated);
    setVideos((prev) => prev.map((v) => (v.id === video.id ? { ...v, progress: updated } : v)));
    return updated;
  }, []);

  const deleteVideo = useCallback(
    async (video: LibraryVideo) => {
      if (!directoryHandle) {
        throw new Error('Deleting files is only available on the host MacBook.');
      }

      const granted = await ensureWritePermission(directoryHandle);
      if (!granted) {
        throw new Error('Permission to modify files in this folder was denied.');
      }

      await deleteFileAtPath(directoryHandle, video.relativePath);

      const remainingWithSameId = videosRef.current.some(
        (v) => v.relativePath !== video.relativePath && v.id === video.id,
      );

      setVideos((prev) => prev.filter((v) => v.relativePath !== video.relativePath));

      if (!remainingWithSameId) {
        setThumbnailUrls((prev) => {
          const next = { ...prev };
          if (next[video.id]) {
            URL.revokeObjectURL(next[video.id]);
            delete next[video.id];
          }
          return next;
        });
        await Promise.all([
          videoStore.delete(video.id),
          progressStore.delete(video.id),
          thumbnailStore.delete(video.id),
          captionStore.delete(video.id),
          deleteSharedThumbnail(video.id),
        ]);
      }
    },
    [directoryHandle],
  );

  const decoratedVideos: LibraryVideo[] = useMemo(
    () => videos.map((v) => ({ ...v, thumbnailUrl: thumbnailUrls[v.id] ?? null })),
    [videos, thumbnailUrls],
  );

  const subfolders: LibraryFolder[] = useMemo(() => {
    const term = search.trim().toLowerCase();
    const directChildren = folders.filter(
      (f) => f.parentPath === currentFolderPath && (!term || f.name.toLowerCase().includes(term)),
    );
    return buildLibraryFolders(directChildren, decoratedVideos, folders);
  }, [folders, currentFolderPath, decoratedVideos, search]);

  const siblingFolders: LibraryFolder[] = useMemo(() => {
    if (!currentFolderPath) return [];
    const parentPath = getParentPath(currentFolderPath);
    const siblings = folders.filter((f) => f.parentPath === parentPath);
    return buildLibraryFolders(siblings, decoratedVideos, folders);
  }, [folders, currentFolderPath, decoratedVideos]);

  const filteredAndSorted = useMemo(() => {
    const term = search.trim().toLowerCase();
    let list = decoratedVideos.filter((v) => getParentPath(v.relativePath) === currentFolderPath);

    if (term) {
      list = list.filter((v) => v.name.toLowerCase().includes(term));
    }

    return [...list].sort((a, b) => a.name.localeCompare(b.name));
  }, [decoratedVideos, currentFolderPath, search]);

  const breadcrumbs: FolderBreadcrumb[] = useMemo(() => {
    const rootName = directoryHandle?.name ?? remoteLibrary?.folderName ?? 'Root';
    const items: FolderBreadcrumb[] = [{ name: rootName, path: '' }];
    if (!currentFolderPath) return items;

    const parts = currentFolderPath.split('/');
    let acc = '';
    for (const part of parts) {
      acc = acc ? `${acc}/${part}` : part;
      items.push({ name: part, path: acc });
    }
    return items;
  }, [directoryHandle, remoteLibrary?.folderName, currentFolderPath]);

  const continueWatching = useMemo(() => {
    return decoratedVideos
      .filter((v) => v.progress && !v.progress.completed && v.progress.progress > 1)
      .sort((a, b) => (b.progress?.lastPlayedAt ?? 0) - (a.progress?.lastPlayedAt ?? 0))[0];
  }, [decoratedVideos]);

  return {
    videos: filteredAndSorted,
    allVideos: decoratedVideos,
    totalLibraryVideos: decoratedVideos.length,
    subfolders,
    siblingFolders,
    hasSubfolders: folders.length > 0,
    currentFolderPath,
    setCurrentFolderPath,
    breadcrumbs,
    isScanning,
    scanCount,
    search,
    setSearch,
    rescan,
    updateVideoDuration,
    upsertProgress,
    resetVideoProgress,
    toggleWatchedFull,
    deleteVideo,
    continueWatching,
  };
}
