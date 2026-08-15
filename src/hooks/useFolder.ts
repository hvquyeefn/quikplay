import { useCallback, useEffect, useState } from 'react';
import {
  FOLDER_HANDLE_KEY,
  isFileSystemAccessSupported,
  pickDirectory,
  queryPermission,
  requestPermission,
} from '../services/fileSystem';
import { handleStore } from '../services/indexedDb';

export type FolderStatus =
  | 'idle' // no folder chosen yet, haven't checked storage
  | 'checking' // looking for a previously saved handle
  | 'needs-permission' // saved handle found, but permission must be re-granted
  | 'none' // no folder selected
  | 'ready'; // folder selected and readable

export function useFolder() {
  const [status, setStatus] = useState<FolderStatus>('idle');
  const [directoryHandle, setDirectoryHandle] = useState<FileSystemDirectoryHandle | null>(null);
  const [supported] = useState(isFileSystemAccessSupported());

  // On mount, look for a previously saved folder handle.
  useEffect(() => {
    if (!supported) {
      setStatus('none');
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
  }, [supported]);

  const chooseFolder = useCallback(async () => {
    const handle = await pickDirectory();
    if (!handle) return;
    await handleStore.set(FOLDER_HANDLE_KEY, handle);
    setDirectoryHandle(handle);
    setStatus('ready');
  }, []);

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
    supported,
    status,
    directoryHandle,
    folderName: directoryHandle?.name ?? null,
    chooseFolder,
    reAuthorize,
    forgetFolder,
  };
}
