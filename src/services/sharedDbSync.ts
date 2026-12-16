import type { CaptionRecord } from '../types/captions';
import type { VideoMetadata, VideoProgress } from '../types/video';
import { captionWorkerClient } from './captionWorkerClient';
import {
  captionStore,
  progressStore,
  rawDbStore,
  subscribeDbMutations,
  videoStore,
  type DbMutationEvent,
} from './indexedDb';

const SYNC_ENDPOINT = '/__quikplay_db/sync';
const PREF_TIMESTAMPS_KEY = 'lvp:__pref-timestamps';

export const SYNCED_PREF_KEYS = [
  'lvp:player-size',
  'lvp:seek-seconds',
  'lvp:playback-rate',
  'lvp:keyboard-shortcuts',
  'lvp:caption-settings',
  'lvp:caption-queue',
  'lvp:ollama-config',
  'lvp:mlx-asr-config',
] as const;

interface SharedDbPayload {
  version: number;
  videos: Record<string, VideoMetadata>;
  progress: Record<string, VideoProgress>;
  captions: Record<string, CaptionRecord>;
  settings: Record<string, { key: string; value: unknown; updatedAt?: number }>;
  prefs: Record<string, { value: string; updatedAt: number }>;
  deletedVideos: Record<string, number>;
  deletedProgress: Record<string, number>;
  deletedCaptions: Record<string, number>;
}

export interface RemoteDbUpdateInfo {
  changedPrefKeys: Set<string>;
}

const remoteUpdateListeners = new Set<(info: RemoteDbUpdateInfo) => void>();
let initialized = false;
let syncInFlight: Promise<void> | null = null;
let pendingPatch: Partial<SharedDbPayload> = {};
let flushTimer: number | null = null;

function readPrefTimestamps(): Record<string, number> {
  try {
    const raw = localStorage.getItem(PREF_TIMESTAMPS_KEY);
    if (raw) return JSON.parse(raw) as Record<string, number>;
  } catch {
    // ignore
  }
  return {};
}

function writePrefTimestamps(map: Record<string, number>): void {
  try {
    localStorage.setItem(PREF_TIMESTAMPS_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

function collectLocalPrefs(): Record<string, { value: string; updatedAt: number }> {
  const timestamps = readPrefTimestamps();
  const prefs: Record<string, { value: string; updatedAt: number }> = {};

  for (const key of SYNCED_PREF_KEYS) {
    try {
      const value = localStorage.getItem(key);
      if (value !== null) {
        prefs[key] = {
          value,
          updatedAt: timestamps[key] ?? 1,
        };
      }
    } catch {
      // ignore
    }
  }
  return prefs;
}

async function applyRemoteToLocal(remote: SharedDbPayload): Promise<boolean> {
  let changed = false;

  const [localVideos, localProgress, localCaptions] = await Promise.all([
    videoStore.getAll(),
    progressStore.getAll(),
    captionStore.getAll(),
  ]);

  const localVideoMap = new Map(localVideos.map((v) => [v.id, v]));
  const localProgressMap = new Map(localProgress.map((p) => [p.videoId, p]));
  const localCaptionMap = new Map(localCaptions.map((c) => [c.videoId, c]));

  const ops: Promise<unknown>[] = [];
  const updatedCaptionIds: string[] = [];

  for (const [id, deletedAt] of Object.entries(remote.deletedVideos ?? {})) {
    const lv = localVideoMap.get(id);
    if (lv && lv.addedAt <= deletedAt) {
      ops.push(rawDbStore.deleteVideoQuiet(id));
      changed = true;
    }
    const lp = localProgressMap.get(id);
    if (lp && lp.updatedAt <= deletedAt) {
      ops.push(rawDbStore.deleteProgressQuiet(id));
      changed = true;
    }
    const lc = localCaptionMap.get(id);
    if (lc && lc.updatedAt <= deletedAt) {
      ops.push(rawDbStore.deleteCaptionQuiet(id));
      updatedCaptionIds.push(id);
      changed = true;
    }
  }

  for (const [id, deletedAt] of Object.entries(remote.deletedProgress ?? {})) {
    const lp = localProgressMap.get(id);
    if (lp && lp.updatedAt <= deletedAt) {
      ops.push(rawDbStore.deleteProgressQuiet(id));
      changed = true;
    }
  }

  for (const [id, deletedAt] of Object.entries(remote.deletedCaptions ?? {})) {
    const lc = localCaptionMap.get(id);
    if (lc && lc.updatedAt <= deletedAt) {
      ops.push(rawDbStore.deleteCaptionQuiet(id));
      updatedCaptionIds.push(id);
      changed = true;
    }
  }

  for (const remoteVideo of Object.values(remote.videos ?? {})) {
    const localVideo = localVideoMap.get(remoteVideo.id);
    if (!localVideo || remoteVideo.addedAt > localVideo.addedAt) {
      ops.push(rawDbStore.putVideoQuiet(remoteVideo));
      changed = true;
    }
  }

  for (const remoteProg of Object.values(remote.progress ?? {})) {
    const localProg = localProgressMap.get(remoteProg.videoId);
    if (!localProg || remoteProg.updatedAt > localProg.updatedAt) {
      ops.push(rawDbStore.putProgressQuiet(remoteProg));
      changed = true;
    }
  }

  for (const remoteCap of Object.values(remote.captions ?? {})) {
    const localCap = localCaptionMap.get(remoteCap.videoId);
    if (!localCap || remoteCap.updatedAt > localCap.updatedAt) {
      ops.push(rawDbStore.putCaptionQuiet(remoteCap));
      updatedCaptionIds.push(remoteCap.videoId);
      changed = true;
    }
  }

  for (const setting of Object.values(remote.settings ?? {})) {
    if (setting && typeof setting.key === 'string') {
      ops.push(rawDbStore.putSettingQuiet(setting.key, setting.value));
    }
  }

  if (ops.length > 0) {
    await Promise.all(ops);
  }

  for (const id of updatedCaptionIds) {
    captionWorkerClient.emitCacheUpdated(id);
  }

  const timestamps = readPrefTimestamps();
  const changedPrefKeys = new Set<string>();
  let prefsChanged = false;
  for (const [key, remotePref] of Object.entries(remote.prefs ?? {})) {
    try {
      const localVal = localStorage.getItem(key);
      const localTs = timestamps[key] ?? (localVal !== null ? 1 : 0);
      if (remotePref.updatedAt > localTs && remotePref.value !== localVal) {
        localStorage.setItem(key, remotePref.value);
        timestamps[key] = remotePref.updatedAt;
        changedPrefKeys.add(key);
        prefsChanged = true;
        changed = true;
      }
    } catch {
      // ignore
    }
  }
  if (prefsChanged) {
    writePrefTimestamps(timestamps);
  }

  if (changed) {
    const info: RemoteDbUpdateInfo = { changedPrefKeys };
    for (const listener of remoteUpdateListeners) {
      listener(info);
    }
  }

  return changed;
}

async function postSync(payload: Partial<SharedDbPayload>): Promise<SharedDbPayload | null> {
  try {
    const res = await fetch(SYNC_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return null;
    return (await res.json()) as SharedDbPayload;
  } catch {
    return null;
  }
}

function queuePatch(mutator: (draft: Partial<SharedDbPayload>) => void): void {
  mutator(pendingPatch);
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
  }
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    const toSend = pendingPatch;
    pendingPatch = {};
    void postSync(toSend);
  }, 150);
}

function handleLocalDbMutation(event: DbMutationEvent): void {
  queuePatch((draft) => {
    if (event.store === 'videos') {
      if (event.op === 'put') {
        draft.videos = { ...(draft.videos ?? {}), [event.value.id]: event.value };
      } else {
        draft.deletedVideos = { ...(draft.deletedVideos ?? {}), [event.key]: Date.now() };
      }
    } else if (event.store === 'progress') {
      if (event.op === 'put') {
        draft.progress = { ...(draft.progress ?? {}), [event.value.videoId]: event.value };
      } else {
        draft.deletedProgress = { ...(draft.deletedProgress ?? {}), [event.key]: Date.now() };
      }
    } else if (event.store === 'captions') {
      if (event.op === 'put') {
        draft.captions = { ...(draft.captions ?? {}), [event.value.videoId]: event.value };
      } else {
        draft.deletedCaptions = { ...(draft.deletedCaptions ?? {}), [event.key]: Date.now() };
      }
    } else if (event.store === 'settings') {
      draft.settings = {
        ...(draft.settings ?? {}),
        [event.key]: { key: event.key, value: event.value, updatedAt: Date.now() },
      };
    }
  });
}

export function saveSyncedPref(key: string, value: string): void {
  const now = Date.now();
  try {
    localStorage.setItem(key, value);
    const timestamps = readPrefTimestamps();
    timestamps[key] = now;
    writePrefTimestamps(timestamps);
  } catch {
    // ignore
  }
  queuePatch((draft) => {
    draft.prefs = {
      ...(draft.prefs ?? {}),
      [key]: { value, updatedAt: now },
    };
  });
}

export async function syncSharedDatabase(): Promise<void> {
  if (syncInFlight) return syncInFlight;

  syncInFlight = (async () => {
    try {
      const [videos, progress, captions, settings] = await Promise.all([
        videoStore.getAll(),
        progressStore.getAll(),
        captionStore.getAll(),
        rawDbStore.getAllSettings(),
      ]);

      const payload: Partial<SharedDbPayload> = {
        videos: Object.fromEntries(videos.map((v) => [v.id, v])),
        progress: Object.fromEntries(progress.map((p) => [p.videoId, p])),
        captions: Object.fromEntries(captions.map((c) => [c.videoId, c])),
        settings: Object.fromEntries(
          settings.map((s) => [s.key, { key: s.key, value: s.value, updatedAt: 1 }]),
        ),
        prefs: collectLocalPrefs(),
      };

      const merged = await postSync(payload);
      if (merged) {
        await applyRemoteToLocal(merged);
      }
    } finally {
      syncInFlight = null;
    }
  })();

  return syncInFlight;
}

export function initSharedDatabaseSync(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  subscribeDbMutations(handleLocalDbMutation);
  void syncSharedDatabase();

  const onFocusOrVisible = () => {
    if (document.visibilityState === 'visible') {
      void syncSharedDatabase();
    }
  };
  window.addEventListener('focus', onFocusOrVisible);
  document.addEventListener('visibilitychange', onFocusOrVisible);
}

export function subscribeRemoteDbUpdate(
  listener: (info: RemoteDbUpdateInfo) => void,
): () => void {
  remoteUpdateListeners.add(listener);
  return () => {
    remoteUpdateListeners.delete(listener);
  };
}

