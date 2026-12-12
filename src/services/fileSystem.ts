import { SUPPORTED_EXTENSIONS, type DiscoveredFolder, type DiscoveredVideo } from '../types/video';
import { computeVideoId } from './videoIdentifier';

export const FOLDER_HANDLE_KEY = 'root-folder';

export function isFileSystemAccessSupported(): boolean {
  return typeof window !== 'undefined' && 'showDirectoryPicker' in window;
}

export async function pickDirectory(): Promise<FileSystemDirectoryHandle | null> {
  if (!isFileSystemAccessSupported()) return null;
  try {
    // showDirectoryPicker is not yet in the stable TS lib dom types used here.
    const handle = await (window as any).showDirectoryPicker({ mode: 'read' });
    return handle as FileSystemDirectoryHandle;
  } catch (err) {
    // User cancelled the picker - not an error worth surfacing.
    if ((err as DOMException)?.name === 'AbortError') return null;
    throw err;
  }
}

export type PermissionState = 'granted' | 'denied' | 'prompt';

export async function queryPermission(handle: FileSystemDirectoryHandle): Promise<PermissionState> {
  const anyHandle = handle as any;
  if (!anyHandle.queryPermission) return 'granted';
  return anyHandle.queryPermission({ mode: 'read' });
}

export async function requestPermission(handle: FileSystemDirectoryHandle): Promise<PermissionState> {
  const anyHandle = handle as any;
  if (!anyHandle.requestPermission) return 'granted';
  return anyHandle.requestPermission({ mode: 'read' });
}

export async function ensureWritePermission(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const anyHandle = handle as any;
  if (!anyHandle.queryPermission || !anyHandle.requestPermission) return true;
  const current: PermissionState = await anyHandle.queryPermission({ mode: 'readwrite' });
  if (current === 'granted') return true;
  const requested: PermissionState = await anyHandle.requestPermission({ mode: 'readwrite' });
  return requested === 'granted';
}

/**
 * Deletes the file at `relativePath` inside `root` using the File System Access API.
 */
export async function deleteFileAtPath(
  root: FileSystemDirectoryHandle,
  relativePath: string,
): Promise<void> {
  const parts = relativePath.split('/').filter(Boolean);
  if (parts.length === 0) {
    throw new Error('Invalid file path');
  }

  let dir = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    dir = await dir.getDirectoryHandle(parts[i]);
  }
  const fileName = parts[parts.length - 1];
  await dir.removeEntry(fileName);
}

function hasSupportedExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface ScanOptions {
  onProgress?: (count: number) => void;
}

export interface ScanResult {
  videos: DiscoveredVideo[];
  folders: DiscoveredFolder[];
}

/** Returns the parent directory relativePath for a given relativePath ("" for root items). */
export function getParentPath(relativePath: string): string {
  const idx = relativePath.lastIndexOf('/');
  return idx === -1 ? '' : relativePath.slice(0, idx);
}

/**
 * Recursively walks a directory handle collecting video files and subfolders.
 * Builds a stable id for each file so progress survives across sessions.
 */
export async function scanDirectory(
  root: FileSystemDirectoryHandle,
  options: ScanOptions = {},
): Promise<ScanResult> {
  const videos: DiscoveredVideo[] = [];
  const folders: DiscoveredFolder[] = [];
  let count = 0;

  async function walk(dir: FileSystemDirectoryHandle, path: string) {
    let entries: AsyncIterable<[string, FileSystemHandle]>;
    try {
      entries = (dir as any).entries();
    } catch {
      return;
    }

    for await (const [name, handle] of entries) {
      if (handle.kind === 'file') {
        if (!hasSupportedExtension(name)) continue;
        try {
          const fileHandle = handle as FileSystemFileHandle;
          const file = await fileHandle.getFile();
          const relativePath = path ? `${path}/${name}` : name;
          const id = await computeVideoId({
            name: file.name,
            size: file.size,
            lastModified: file.lastModified,
          });
          videos.push({
            id,
            name: file.name,
            relativePath,
            size: file.size,
            lastModified: file.lastModified,
            handle: fileHandle,
          });
          count += 1;
          options.onProgress?.(count);
        } catch {
          // Skip files that cannot be read.
        }
      } else if (handle.kind === 'directory') {
        const nextPath = path ? `${path}/${name}` : name;
        folders.push({
          name,
          relativePath: nextPath,
          parentPath: path,
        });
        try {
          await walk(handle as FileSystemDirectoryHandle, nextPath);
        } catch {
          // Skip subfolders that cannot be traversed.
        }
      }
    }
  }

  await walk(root, '');
  return { videos, folders };
}
