import type { VideoMetadata, VideoProgress, ThumbnailRecord } from '../types/video';
import type { CaptionRecord } from '../types/captions';

const DB_NAME = 'local-video-player';
const DB_VERSION = 2;

export const STORES = {
  videos: 'videos',
  progress: 'progress',
  thumbnails: 'thumbnails',
  captions: 'captions',
  settings: 'settings',
  handles: 'handles',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(STORES.videos)) {
        db.createObjectStore(STORES.videos, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORES.progress)) {
        db.createObjectStore(STORES.progress, { keyPath: 'videoId' });
      }
      if (!db.objectStoreNames.contains(STORES.thumbnails)) {
        db.createObjectStore(STORES.thumbnails, { keyPath: 'videoId' });
      }
      if (!db.objectStoreNames.contains(STORES.captions)) {
        db.createObjectStore(STORES.captions, { keyPath: 'videoId' });
      }
      if (!db.objectStoreNames.contains(STORES.settings)) {
        db.createObjectStore(STORES.settings, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORES.handles)) {
        db.createObjectStore(STORES.handles, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  return dbPromise;
}

function tx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const store = transaction.objectStore(storeName);
        const request = fn(store);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  );
}

function getAll<T>(storeName: string): Promise<T[]> {
  return tx<T[]>(storeName, 'readonly', (store) => store.getAll() as IDBRequest<T[]>);
}

function get<T>(storeName: string, key: IDBValidKey): Promise<T | undefined> {
  return tx<T | undefined>(storeName, 'readonly', (store) => store.get(key) as IDBRequest<T | undefined>);
}

function put<T>(storeName: string, value: T): Promise<IDBValidKey> {
  return tx<IDBValidKey>(storeName, 'readwrite', (store) => store.put(value));
}

function del(storeName: string, key: IDBValidKey): Promise<undefined> {
  return tx<undefined>(storeName, 'readwrite', (store) => store.delete(key) as unknown as IDBRequest<undefined>);
}

function clearStore(storeName: string): Promise<undefined> {
  return tx<undefined>(storeName, 'readwrite', (store) => store.clear() as unknown as IDBRequest<undefined>);
}

// ---- Mutation listeners for cross-port disk sync -------------------------

export type DbMutationEvent =
  | { store: 'videos'; op: 'put'; value: VideoMetadata }
  | { store: 'videos'; op: 'delete'; key: string }
  | { store: 'progress'; op: 'put'; value: VideoProgress }
  | { store: 'progress'; op: 'delete'; key: string }
  | { store: 'captions'; op: 'put'; value: CaptionRecord }
  | { store: 'captions'; op: 'delete'; key: string }
  | { store: 'settings'; op: 'put'; key: string; value: unknown };

const mutationListeners = new Set<(event: DbMutationEvent) => void>();

export function subscribeDbMutations(listener: (event: DbMutationEvent) => void): () => void {
  mutationListeners.add(listener);
  return () => {
    mutationListeners.delete(listener);
  };
}

function emitDbMutation(event: DbMutationEvent): void {
  for (const listener of mutationListeners) {
    listener(event);
  }
}

// ---- Typed helpers -------------------------------------------------------

export const videoStore = {
  getAll: () => getAll<VideoMetadata>(STORES.videos),
  get: (id: string) => get<VideoMetadata>(STORES.videos, id),
  put: async (video: VideoMetadata) => {
    const res = await put(STORES.videos, video);
    emitDbMutation({ store: 'videos', op: 'put', value: video });
    return res;
  },
  delete: async (id: string) => {
    const res = await del(STORES.videos, id);
    emitDbMutation({ store: 'videos', op: 'delete', key: id });
    return res;
  },
  clear: () => clearStore(STORES.videos),
};

export const progressStore = {
  getAll: () => getAll<VideoProgress>(STORES.progress),
  get: (videoId: string) => get<VideoProgress>(STORES.progress, videoId),
  put: async (progress: VideoProgress) => {
    const res = await put(STORES.progress, progress);
    emitDbMutation({ store: 'progress', op: 'put', value: progress });
    return res;
  },
  delete: async (videoId: string) => {
    const res = await del(STORES.progress, videoId);
    emitDbMutation({ store: 'progress', op: 'delete', key: videoId });
    return res;
  },
};

export const thumbnailStore = {
  get: (videoId: string) => get<ThumbnailRecord>(STORES.thumbnails, videoId),
  put: (thumb: ThumbnailRecord) => put(STORES.thumbnails, thumb),
  delete: (videoId: string) => del(STORES.thumbnails, videoId),
  clear: () => clearStore(STORES.thumbnails),
};

export const captionStore = {
  getAll: () => getAll<CaptionRecord>(STORES.captions),
  get: (videoId: string) => get<CaptionRecord>(STORES.captions, videoId),
  put: async (record: CaptionRecord) => {
    const res = await put(STORES.captions, record);
    emitDbMutation({ store: 'captions', op: 'put', value: record });
    return res;
  },
  delete: async (videoId: string) => {
    const res = await del(STORES.captions, videoId);
    emitDbMutation({ store: 'captions', op: 'delete', key: videoId });
    return res;
  },
  clear: () => clearStore(STORES.captions),
};

export const settingsStore = {
  get: async <T,>(key: string): Promise<T | undefined> => {
    const record = await get<{ key: string; value: T }>(STORES.settings, key);
    return record?.value;
  },
  set: async <T,>(key: string, value: T) => {
    const res = await put(STORES.settings, { key, value });
    emitDbMutation({ store: 'settings', op: 'put', key, value });
    return res;
  },
};

export const rawDbStore = {
  getAllSettings: () => getAll<{ key: string; value: unknown }>(STORES.settings),
  putVideoQuiet: (video: VideoMetadata) => put(STORES.videos, video),
  deleteVideoQuiet: (id: string) => del(STORES.videos, id),
  putProgressQuiet: (progress: VideoProgress) => put(STORES.progress, progress),
  deleteProgressQuiet: (videoId: string) => del(STORES.progress, videoId),
  putCaptionQuiet: (record: CaptionRecord) => put(STORES.captions, record),
  deleteCaptionQuiet: (videoId: string) => del(STORES.captions, videoId),
  putSettingQuiet: (key: string, value: unknown) => put(STORES.settings, { key, value }),
};

export const handleStore = {
  get: async (key: string): Promise<FileSystemDirectoryHandle | undefined> => {
    const record = await get<{ key: string; handle: FileSystemDirectoryHandle }>(STORES.handles, key);
    return record?.handle;
  },
  set: (key: string, handle: FileSystemDirectoryHandle) => put(STORES.handles, { key, handle }),
  delete: (key: string) => del(STORES.handles, key),
};
