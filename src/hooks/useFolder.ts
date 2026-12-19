import { useCallback, useEffect, useState } from 'react';
import {
  FOLDER_HANDLE_KEY,
  isFileSystemAccessSupported,
  pickDirectory,
  queryPermission,
  requestPermission,
} from '../services/fileSystem';
import { handleStore } from '../services/indexedDb';
import {
  fetchRemoteLibrary,
  setRemoteMediaRoot,
  type RemoteLibraryResponse,
} from '../services/remoteLibrary';
import { syncSharedDatabase } from '../services/sharedDbSync';

export type FolderStatus =
  | 'idle' // no folder chosen yet, haven't checked storage
  | 'checking' // looking for a previously saved handle or remote library
  | 'needs-permission' // saved handle found, but permission must be re-granted
  | 'none' // no local folder selected
  | 'remote-unconfigured' // connected via LAN/mobile, but host folder not set yet
  | 'ready'; // folder selected/configured and readable

export function useFolder() {
  const [status, setStatus] = useState<FolderStatus>('idle');
  const [directoryHandle, setDirectoryHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [remoteLibrary, setRemoteLibrary] = useState<RemoteLibraryResponse | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [supported] = useState(isFileSystemAccessSupported());
  const mode: 'local' | 'remote' = supported ? 'local' : 'remote';

  const loadRemoteLibrary = useCallback(async () => {
    setStatus('checking');
    setRemoteError(null);
    try {
      await syncSharedDatabase();
      const data = await fetchRemoteLibrary();
      if (data.configured) {
        setRemoteLibrary(data);
        setStatus('ready');
      } else {
        setRemoteLibrary(null);
        setStatus('remote-unconfigured');
      }
    } catch (err) {
      setRemoteLibrary(null);
      setRemoteError(
        err instanceof Error ? err.message : 'Unable to reach QuikPlay server on your MacBook.',
      );
      setStatus('remote-unconfigured');
    }
  }, []);

  // On mount, restore saved local folder handle on desktop or load remote library over LAN.
  useEffect(() => {
    if (!supported) {
      void loadRemoteLibrary();
      return;
    }
    let cancelled = false;
    setStatus('checking');
    handleStore
      .get(FOLDER_HANDLE_KEY)
      .then(async (savedHandle) => {
        if (cancelled) return;
        if (!savedHandle) {
          setStatus('none');
          return;
        }
        const permission = await queryPermission(savedHandle);
        if (cancelled) return;
        if (permission === 'granted') {
          setDirectoryHandle(savedHandle);
          setStatus('ready');
        } else {
          setDirectoryHandle(savedHandle);
          setStatus('needs-permission');
        }
      })
      .catch(() => {
        if (!cancelled) setStatus('none');
      });
    return () => {
      cancelled = true;
    };
  }, [supported, loadRemoteLibrary]);

  const chooseFolder = useCallback(async () => {
    if (!supported) {
      await loadRemoteLibrary();
      return;
    }
    const handle = await pickDirectory();
    if (!handle) return;
    await handleStore.set(FOLDER_HANDLE_KEY, handle);
    setDirectoryHandle(handle);
    setStatus('ready');
  }, [supported, loadRemoteLibrary]);

  const configureRemoteFolder = useCallback(
    async (mediaRoot: string) => {
      setRemoteError(null);
      await setRemoteMediaRoot(mediaRoot);
      await loadRemoteLibrary();
    },
    [loadRemoteLibrary],
  );

  const reAuthorize = useCallback(async () => {
    if (!directoryHandle) return;
    const permission = await requestPermission(directoryHandle);
    if (permission === 'granted') {
      setStatus('ready');
    } else {
      setStatus('none');
    }
  }, [directoryHandle]);

  const forgetFolder = useCallback(async () => {
    await handleStore.delete(FOLDER_HANDLE_KEY);
    setDirectoryHandle(null);
    setStatus('none');
  }, []);

  return {
    mode,
    supported,
    status,
    directoryHandle,
    remoteLibrary,
    remoteError,
    folderName: directoryHandle?.name ?? remoteLibrary?.folderName ?? null,
    chooseFolder,
    configureRemoteFolder,
    refreshRemoteLibrary: loadRemoteLibrary,
    reAuthorize,
    forgetFolder,
  };
}
