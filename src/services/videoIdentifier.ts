/**
 * Blob URLs and File objects are not stable across sessions, so we derive a
 * stable id from file attributes that don't change between app loads:
 * relative path, name, size and lastModified. This keeps saved progress
 * correctly linked to the same file even after re-selecting the folder.
 */
export async function computeVideoId(params: {
  relativePath: string;
  name: string;
  size: number;
  lastModified: number;
}): Promise<string> {
  const raw = `${params.relativePath}|${params.name}|${params.size}|${params.lastModified}`;

  if (crypto?.subtle?.digest) {
    const encoded = new TextEncoder().encode(raw);
    const digest = await crypto.subtle.digest('SHA-256', encoded);
    return bufferToHex(digest);
  }

  // Fallback for environments without SubtleCrypto (very unlikely in modern
  // browsers, but keeps the app from crashing).
  return simpleHash(raw);
}

function bufferToHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function simpleHash(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash << 5) - hash + input.charCodeAt(i);
    hash |= 0;
  }
  return `fallback-${Math.abs(hash)}`;
}
