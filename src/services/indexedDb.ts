import type { VideoMetadata, VideoProgress, ThumbnailRecord } from '../types/video';

const DB_NAME = 'local-video-player';
const DB_VERSION = 1;

export const STORES = {
  videos: 'videos',
  progress: 'progress',
  thumbnails: 'thumbnails',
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

// ---- Typed helpers -------------------------------------------------------

export const videoStore = {
  getAll: () => getAll<VideoMetadata>(STORES.videos),
  get: (id: string) => get<VideoMetadata>(STORES.videos, id),
  put: (video: VideoMetadata) => put(STORES.videos, video),
  delete: (id: string) => del(STORES.videos, id),
  clear: () => clearStore(STORES.videos),
};

export const progressStore = {
  getAll: () => getAll<VideoProgress>(STORES.progress),
  get: (videoId: string) => get<VideoProgress>(STORES.progress, videoId),
  put: (progress: VideoProgress) => put(STORES.progress, progress),
  delete: (videoId: string) => del(STORES.progress, videoId),
};

export const thumbnailStore = {
  get: (videoId: string) => get<ThumbnailRecord>(STORES.thumbnails, videoId),
  put: (thumb: ThumbnailRecord) => put(STORES.thumbnails, thumb),
  delete: (videoId: string) => del(STORES.thumbnails, videoId),
  clear: () => clearStore(STORES.thumbnails),
};

export const settingsStore = {
  get: async <T,>(key: string): Promise<T | undefined> => {
    const record = await get<{ key: string; value: T }>(STORES.settings, key);
    return record?.value;
  },
  set: <T,>(key: string, value: T) => put(STORES.settings, { key, value }),
};

export const handleStore = {
  get: async (key: string): Promise<FileSystemDirectoryHandle | undefined> => {
    const record = await get<{ key: string; handle: FileSystemDirectoryHandle }>(STORES.handles, key);
    return record?.handle;
  },
  set: (key: string, handle: FileSystemDirectoryHandle) => put(STORES.handles, { key, handle }),
  delete: (key: string) => del(STORES.handles, key),
};
