/**
 * Blob URLs and File objects are not stable across sessions, so we derive a
 * stable canonical id from file attributes that don't depend on which parent
 * folder was selected: name, size and lastModified. This keeps saved progress
 * synced whether the user opens a subfolder directly or a parent folder.
 */
export async function computeVideoId(params: {
  name: string;
  size: number;
  lastModified: number;
}): Promise<string> {
  return hashString(`${params.name}|${params.size}|${params.lastModified}`);
}

/**
 * Legacy IDs previously included `relativePath` in the hash. When a user opens
 * a parent folder after previously opening a subfolder (or vice versa), we
 * generate all candidate legacy path-suffix IDs so existing watch progress can
 * be migrated seamlessly into the canonical ID.
 */
export async function computeLegacyVideoIds(params: {
  relativePath: string;
  name: string;
  size: number;
  lastModified: number;
}): Promise<string[]> {
  const parts = params.relativePath.split('/').filter(Boolean);
  const ids: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const suffix = parts.slice(i).join('/');
    const raw = `${suffix}|${params.name}|${params.size}|${params.lastModified}`;
    ids.push(await hashString(raw));
  }
  return ids;
}

async function hashString(raw: string): Promise<string> {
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
