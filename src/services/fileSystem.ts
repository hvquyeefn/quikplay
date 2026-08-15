import { SUPPORTED_EXTENSIONS, type DiscoveredVideo } from '../types/video';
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

function hasSupportedExtension(name: string): boolean {
  const lower = name.toLowerCase();
  return SUPPORTED_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface ScanOptions {
  includeSubfolders: boolean;
  onProgress?: (count: number) => void;
}

/**
 * Recursively (if requested) walks a directory handle collecting video files.
 * Builds a stable id for each file so progress survives across sessions.
 */
export async function scanDirectory(
  root: FileSystemDirectoryHandle,
  options: ScanOptions,
): Promise<DiscoveredVideo[]> {
  const results: DiscoveredVideo[] = [];
  let count = 0;

  async function walk(dir: FileSystemDirectoryHandle, path: string) {
    for await (const [name, handle] of (dir as any).entries()) {
      if (handle.kind === 'file') {
        if (!hasSupportedExtension(name)) continue;
        const fileHandle = handle as FileSystemFileHandle;
        const file = await fileHandle.getFile();
        const relativePath = path ? `${path}/${name}` : name;
        const id = await computeVideoId({
          relativePath,
          name: file.name,
          size: file.size,
          lastModified: file.lastModified,
        });
        results.push({
          id,
          name: file.name,
          relativePath,
          size: file.size,
          lastModified: file.lastModified,
          handle: fileHandle,
        });
        count += 1;
        options.onProgress?.(count);
      } else if (handle.kind === 'directory' && options.includeSubfolders) {
        const nextPath = path ? `${path}/${name}` : name;
        await walk(handle as FileSystemDirectoryHandle, nextPath);
      }
    }
  }

  await walk(root, '');
  return results;
}
