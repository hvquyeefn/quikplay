import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { closeSync, createReadStream, openSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

interface SharedDbState {
  version: number;
  mediaRoot?: string;
  videos: Record<string, { id: string; addedAt?: number; [key: string]: unknown }>;
  progress: Record<string, { videoId: string; updatedAt?: number; [key: string]: unknown }>;
  captions: Record<string, { videoId: string; updatedAt?: number; [key: string]: unknown }>;
  settings: Record<string, { key: string; value: unknown; updatedAt?: number }>;
  prefs: Record<string, { value: string; updatedAt: number }>;
  deletedVideos: Record<string, number>;
  deletedProgress: Record<string, number>;
  deletedCaptions: Record<string, number>;
}

const DB_FILE = path.resolve(process.cwd(), '.quikplay-db.json');
const THUMBNAILS_DIR = path.resolve(process.cwd(), '.quikplay-thumbnails');
const SAFE_VIDEO_ID_RE = /^[a-zA-Z0-9_-]+$/;

function createEmptyDb(): SharedDbState {
  return {
    version: 1,
    videos: {},
    progress: {},
    captions: {},
    settings: {},
    prefs: {},
    deletedVideos: {},
    deletedProgress: {},
    deletedCaptions: {},
  };
}

let ioChain: Promise<unknown> = Promise.resolve();

function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = ioChain.then(fn, fn);
  ioChain = next.catch(() => {});
  return next;
}

async function readSharedDb(): Promise<SharedDbState> {
  try {
    const raw = await fs.readFile(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<SharedDbState>;
    return {
      ...createEmptyDb(),
      ...parsed,
      videos: parsed.videos ?? {},
      progress: parsed.progress ?? {},
      captions: parsed.captions ?? {},
      settings: parsed.settings ?? {},
      prefs: parsed.prefs ?? {},
      deletedVideos: parsed.deletedVideos ?? {},
      deletedProgress: parsed.deletedProgress ?? {},
      deletedCaptions: parsed.deletedCaptions ?? {},
    };
  } catch {
    return createEmptyDb();
  }
}

async function writeSharedDb(db: SharedDbState): Promise<void> {
  const tmpFile = `${DB_FILE}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpFile, JSON.stringify(db), 'utf8');
  await fs.rename(tmpFile, DB_FILE);
}

function mergeSharedDb(current: SharedDbState, incoming: Partial<SharedDbState>): SharedDbState {
  const next: SharedDbState = {
    version: 1,
    ...(current.mediaRoot ? { mediaRoot: current.mediaRoot } : {}),
    videos: { ...current.videos },
    progress: { ...current.progress },
    captions: { ...current.captions },
    settings: { ...current.settings },
    prefs: { ...current.prefs },
    deletedVideos: { ...current.deletedVideos },
    deletedProgress: { ...current.deletedProgress },
    deletedCaptions: { ...current.deletedCaptions },
  };

  if (incoming.deletedVideos) {
    for (const [id, deletedAt] of Object.entries(incoming.deletedVideos)) {
      if (typeof deletedAt !== 'number') continue;
      next.deletedVideos[id] = Math.max(next.deletedVideos[id] ?? 0, deletedAt);
      const existingVideo = next.videos[id];
      if (existingVideo && (existingVideo.addedAt ?? 0) <= deletedAt) {
        delete next.videos[id];
      }
      const existingProg = next.progress[id];
      if (existingProg && (existingProg.updatedAt ?? 0) <= deletedAt) {
        delete next.progress[id];
      }
      const existingCap = next.captions[id];
      if (existingCap && (existingCap.updatedAt ?? 0) <= deletedAt) {
        delete next.captions[id];
      }
    }
  }

  if (incoming.deletedProgress) {
    for (const [id, deletedAt] of Object.entries(incoming.deletedProgress)) {
      if (typeof deletedAt !== 'number') continue;
      next.deletedProgress[id] = Math.max(next.deletedProgress[id] ?? 0, deletedAt);
      const existingProg = next.progress[id];
      if (existingProg && (existingProg.updatedAt ?? 0) <= deletedAt) {
        delete next.progress[id];
      }
    }
  }

  if (incoming.deletedCaptions) {
    for (const [id, deletedAt] of Object.entries(incoming.deletedCaptions)) {
      if (typeof deletedAt !== 'number') continue;
      next.deletedCaptions[id] = Math.max(next.deletedCaptions[id] ?? 0, deletedAt);
      const existingCap = next.captions[id];
      if (existingCap && (existingCap.updatedAt ?? 0) <= deletedAt) {
        delete next.captions[id];
      }
    }
  }

  if (incoming.videos) {
    for (const [id, item] of Object.entries(incoming.videos)) {
      if (!item || typeof item !== 'object') continue;
      const deletedAt = next.deletedVideos[id] ?? 0;
      const itemAddedAt = typeof item.addedAt === 'number' ? item.addedAt : 0;
      if (deletedAt > itemAddedAt) continue;
      const cur = next.videos[id];
      if (!cur || itemAddedAt >= (cur.addedAt ?? 0)) {
        next.videos[id] = item;
      }
    }
  }

  if (incoming.progress) {
    for (const [id, item] of Object.entries(incoming.progress)) {
      if (!item || typeof item !== 'object') continue;
      const deletedAt = Math.max(next.deletedVideos[id] ?? 0, next.deletedProgress[id] ?? 0);
      const itemUpdatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0;
      if (deletedAt > itemUpdatedAt) continue;
      const cur = next.progress[id];
      if (!cur || itemUpdatedAt >= (cur.updatedAt ?? 0)) {
        next.progress[id] = item;
      }
    }
  }

  if (incoming.captions) {
    for (const [id, item] of Object.entries(incoming.captions)) {
      if (!item || typeof item !== 'object') continue;
      const deletedAt = Math.max(next.deletedVideos[id] ?? 0, next.deletedCaptions[id] ?? 0);
      const itemUpdatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0;
      if (deletedAt > itemUpdatedAt) continue;
      const cur = next.captions[id];
      if (!cur || itemUpdatedAt >= (cur.updatedAt ?? 0)) {
        next.captions[id] = item;
      }
    }
  }

  if (incoming.settings) {
    for (const [key, item] of Object.entries(incoming.settings)) {
      if (!item || typeof item !== 'object') continue;
      const cur = next.settings[key];
      const itemUpdatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0;
      if (!cur || itemUpdatedAt >= (cur.updatedAt ?? 0)) {
        next.settings[key] = item;
      }
    }
  }

  if (incoming.prefs) {
    for (const [key, item] of Object.entries(incoming.prefs)) {
      if (!item || typeof item !== 'object') continue;
      const cur = next.prefs[key];
      if (!cur || item.updatedAt >= cur.updatedAt) {
        next.prefs[key] = item;
      }
    }
  }

  return next;
}

function readJsonPayload<T = Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 64 * 1024 * 1024; // 64 MB safety cap

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        reject(new Error('Sync payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve((text ? JSON.parse(text) : {}) as T);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const REMOTE_VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi']);

const VIDEO_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
};

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(data));
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function getLanUrls(port: number): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const addUrl = (url: string) => {
    if (!seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  };

  const interfaces = os.networkInterfaces();
  const preferredOrder = ['en0', 'en1'];
  const entries = Object.entries(interfaces).sort(([a], [b]) => {
    const ai = preferredOrder.indexOf(a);
    const bi = preferredOrder.indexOf(b);
    if (ai !== -1 || bi !== -1) {
      return (ai === -1 ? 999 : ai) - (bi === -1 ? 999 : bi);
    }
    return a.localeCompare(b);
  });

  for (const [, addrs] of entries) {
    if (!addrs) continue;
    for (const info of addrs) {
      if (info.family === 'IPv4' && !info.internal) {
        addUrl(`http://${info.address}:${port}`);
      }
    }
  }

  const host = os.hostname().trim();
  if (host) {
    const localHost = host.endsWith('.local') ? host : `${host}.local`;
    addUrl(`http://${localHost}:${port}`);
  }

  return urls;
}

async function isExistingDirectory(dirPath: string | undefined): Promise<string | null> {
  if (!dirPath || !dirPath.trim()) return null;
  const normalized = path.resolve(dirPath.trim());
  try {
    const st = await fs.stat(normalized);
    return st.isDirectory() ? normalized : null;
  } catch {
    return null;
  }
}

interface FolderMatchSample {
  relativePath: string;
  size: number;
}

async function matchesSamplesInDir(dirPath: string, samples: FolderMatchSample[]): Promise<boolean> {
  if (samples.length === 0) return false;
  for (const sample of samples) {
    const rel = sample.relativePath.split('/').filter(Boolean);
    if (rel.length === 0) return false;
    const candidate = path.join(dirPath, ...rel);
    try {
      const st = await fs.stat(candidate);
      if (!st.isFile() || st.size !== sample.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function findMatchingDirectory(
  samples: FolderMatchSample[],
  expectedName?: string,
): Promise<string | null> {
  if (samples.length === 0) return null;

  const home = os.homedir();
  const icloudDrive = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  const searchRoots: Array<{ dir: string; maxDepth: number }> = [
    { dir: path.join(home, 'Movies'), maxDepth: 3 },
    { dir: path.join(home, 'Downloads'), maxDepth: 3 },
    { dir: path.join(home, 'Desktop'), maxDepth: 3 },
    { dir: path.join(home, 'Documents'), maxDepth: 3 },
    { dir: icloudDrive, maxDepth: 3 },
    { dir: home, maxDepth: 2 },
    { dir: '/Volumes', maxDepth: 2 },
  ];

  const skippedNames = new Set([
    'Library',
    'Applications',
    'node_modules',
    '.git',
    '.Trash',
    'Pictures',
    'Music',
  ]);
  const visited = new Set<string>();

  async function walk(dir: string, depth: number, maxDepth: number): Promise<string | null> {
    const resolved = path.resolve(dir);
    if (visited.has(resolved)) return null;
    visited.add(resolved);

    if (
      (!expectedName || path.basename(resolved) === expectedName) &&
      (await matchesSamplesInDir(resolved, samples))
    ) {
      return resolved;
    }

    if (depth >= maxDepth) return null;

    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(resolved, { withFileTypes: true });
    } catch {
      return null;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || skippedNames.has(entry.name)) continue;
      const found = await walk(path.join(resolved, entry.name), depth + 1, maxDepth);
      if (found) return found;
    }
    return null;
  }

  for (const root of searchRoots) {
    const exists = await isExistingDirectory(root.dir);
    if (!exists) continue;
    const found = await walk(exists, 0, root.maxDepth);
    if (found) return found;
  }
  return null;
}

async function resolveActiveMediaRoot(db: SharedDbState): Promise<string | null> {
  const fromEnv = await isExistingDirectory(process.env.QUIKPLAY_MEDIA_ROOT);
  if (fromEnv) return fromEnv;

  const fromDb = await isExistingDirectory(db.mediaRoot);
  if (fromDb) return fromDb;

  const dbVideos = Object.values(db.videos ?? {})
    .filter(
      (v): v is { id: string; relativePath: string; size: number } =>
        typeof v.relativePath === 'string' &&
        v.relativePath.length > 0 &&
        typeof v.size === 'number',
    )
    .slice(0, 3);

  if (dbVideos.length === 0) return null;

  const discovered = await findMatchingDirectory(
    dbVideos.map((v) => ({ relativePath: v.relativePath, size: v.size })),
  );
  if (discovered) {
    await runSerialized(async () => {
      const latest = await readSharedDb();
      latest.mediaRoot = discovered;
      await writeSharedDb(latest);
    });
  }
  return discovered;
}

function computeCanonicalVideoId(name: string, size: number, lastModified: number): string {
  return crypto
    .createHash('sha256')
    .update(`${name}|${size}|${lastModified}`)
    .digest('hex');
}

async function scanRemoteMediaRoot(mediaRoot: string, db: SharedDbState) {
  interface RemoteFolderItem {
    name: string;
    relativePath: string;
    parentPath: string;
  }
  interface RemoteVideoItem {
    id: string;
    name: string;
    relativePath: string;
    size: number;
    lastModified: number;
    streamUrl: string;
  }

  const folders: RemoteFolderItem[] = [];
  const videos: RemoteVideoItem[] = [];

  const dbVideoList = Object.values(db.videos ?? {});
  const byFingerprint = new Map<string, Array<{ id: string; lastModified: number }>>();
  for (const item of dbVideoList) {
    if (
      typeof item.id === 'string' &&
      typeof item.name === 'string' &&
      typeof item.size === 'number' &&
      typeof item.lastModified === 'number'
    ) {
      const key = `${item.name}|${item.size}`;
      const list = byFingerprint.get(key) ?? [];
      list.push({ id: item.id, lastModified: item.lastModified });
      byFingerprint.set(key, list);
    }
  }

  async function walk(absDir: string, relDir: string): Promise<void> {
    let entries: import('node:fs').Dirent[];
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const absPath = path.join(absDir, entry.name);
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        folders.push({
          name: entry.name,
          relativePath: relPath,
          parentPath: relDir,
        });
        await walk(absPath, relPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!REMOTE_VIDEO_EXTENSIONS.has(ext)) continue;

        try {
          const st = await fs.stat(absPath);
          const mtimeMs = Math.trunc(st.mtimeMs);
          const matches = byFingerprint.get(`${entry.name}|${st.size}`);
          const matchedExisting = matches?.find((m) => Math.abs(m.lastModified - mtimeMs) <= 1000);
          const lastModified = matchedExisting ? matchedExisting.lastModified : mtimeMs;
          const id = matchedExisting
            ? matchedExisting.id
            : computeCanonicalVideoId(entry.name, st.size, lastModified);

          videos.push({
            id,
            name: entry.name,
            relativePath: relPath,
            size: st.size,
            lastModified,
            streamUrl: `/__quikplay_remote/media?path=${encodeURIComponent(relPath)}`,
          });
        } catch {
          // Skip unreadable files.
        }
      }
    }
  }

  await walk(mediaRoot, '');
  return { folders, videos };
}

function attachRemoteMediaMiddleware(
  middlewares: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void },
) {
  middlewares.use((req, res, next) => {
    const rawUrl = req.url ?? '';
    const [urlPath, queryString = ''] = rawUrl.split('?');
    if (!urlPath.startsWith('/__quikplay_remote/')) {
      next();
      return;
    }

    const endpoint = urlPath.slice('/__quikplay_remote'.length);

    if (req.method === 'GET' && endpoint === '/info') {
      void runSerialized(() => readSharedDb())
        .then(async (db) => {
          const mediaRoot = await resolveActiveMediaRoot(db);
          const portHeader = req.headers.host?.split(':')[1];
          const port = Number(portHeader) || 6969;
          sendJson(res, 200, {
            configured: Boolean(mediaRoot),
            mediaRoot,
            folderName: mediaRoot ? path.basename(mediaRoot) : null,
            urls: getLanUrls(port),
          });
        })
        .catch((err) => {
          sendJson(res, 500, { error: err instanceof Error ? err.message : 'Failed to load remote info' });
        });
      return;
    }

    if (req.method === 'POST' && endpoint === '/config') {
      void readJsonPayload<{ mediaRoot?: string }>(req)
        .then(async (body) => {
          const validDir = await isExistingDirectory(body.mediaRoot);
          if (!validDir) {
            sendJson(res, 400, { error: 'Folder path does not exist or is not a directory on this MacBook.' });
            return;
          }
          await runSerialized(async () => {
            const db = await readSharedDb();
            db.mediaRoot = validDir;
            await writeSharedDb(db);
          });
          const portHeader = req.headers.host?.split(':')[1];
          const port = Number(portHeader) || 6969;
          sendJson(res, 200, {
            configured: true,
            mediaRoot: validDir,
            folderName: path.basename(validDir),
            urls: getLanUrls(port),
          });
        })
        .catch((err) => {
          sendJson(res, 400, { error: err instanceof Error ? err.message : 'Invalid request' });
        });
      return;
    }

    if (req.method === 'POST' && endpoint === '/pick-folder') {
      if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
        sendJson(res, 403, { error: 'Folder picker dialog can only be opened from the host MacBook.' });
        return;
      }
      execFile(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "Select video folder to share on Wi-Fi")'],
        (err, stdout, stderr) => {
          if (err) {
            const combined = `${err.message} ${stderr ?? ''}`;
            if (combined.includes('User canceled') || combined.includes('-128')) {
              sendJson(res, 200, { cancelled: true });
              return;
            }
            sendJson(res, 500, { error: err.message });
            return;
          }
          const selected = stdout.trim().replace(/\/+$/, '') || '/';
          void runSerialized(async () => {
            const db = await readSharedDb();
            db.mediaRoot = selected;
            await writeSharedDb(db);
          }).then(() => {
            const portHeader = req.headers.host?.split(':')[1];
            const port = Number(portHeader) || 6969;
            sendJson(res, 200, {
              cancelled: false,
              configured: true,
              mediaRoot: selected,
              folderName: path.basename(selected),
              urls: getLanUrls(port),
            });
          });
        },
      );
      return;
    }

    if (req.method === 'POST' && endpoint === '/match-folder') {
      void readJsonPayload<{ folderName?: string; samples?: FolderMatchSample[] }>(req)
        .then(async (body) => {
          const samples = Array.isArray(body.samples) ? body.samples.slice(0, 3) : [];
          if (samples.length === 0) {
            sendJson(res, 200, { matched: false });
            return;
          }
          const db = await readSharedDb();
          const currentValid = await isExistingDirectory(db.mediaRoot);
          if (
            currentValid &&
            (!body.folderName || path.basename(currentValid) === body.folderName) &&
            (await matchesSamplesInDir(currentValid, samples))
          ) {
            sendJson(res, 200, {
              matched: true,
              mediaRoot: currentValid,
              folderName: path.basename(currentValid),
            });
            return;
          }

          const matchedDir = await findMatchingDirectory(samples, body.folderName);
          if (!matchedDir) {
            sendJson(res, 200, { matched: false });
            return;
          }
          await runSerialized(async () => {
            const latest = await readSharedDb();
            latest.mediaRoot = matchedDir;
            await writeSharedDb(latest);
          });
          sendJson(res, 200, {
            matched: true,
            mediaRoot: matchedDir,
            folderName: path.basename(matchedDir),
          });
        })
        .catch(() => {
          sendJson(res, 200, { matched: false });
        });
      return;
    }

    if (req.method === 'GET' && endpoint === '/library') {
      void runSerialized(() => readSharedDb())
        .then(async (db) => {
          const mediaRoot = await resolveActiveMediaRoot(db);
          if (!mediaRoot) {
            sendJson(res, 200, {
              configured: false,
              mediaRoot: null,
              folderName: null,
              folders: [],
              videos: [],
            });
            return;
          }
          const scanned = await scanRemoteMediaRoot(mediaRoot, db);
          sendJson(res, 200, {
            configured: true,
            mediaRoot,
            folderName: path.basename(mediaRoot),
            folders: scanned.folders,
            videos: scanned.videos,
          });
        })
        .catch((err) => {
          sendJson(res, 500, { error: err instanceof Error ? err.message : 'Failed to scan library' });
        });
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && endpoint === '/media') {
      const params = new URLSearchParams(queryString);
      const relPath = params.get('path') ?? '';
      if (!relPath) {
        res.statusCode = 400;
        res.end('Missing path parameter');
        return;
      }

      void runSerialized(() => readSharedDb())
        .then(async (db) => {
          const mediaRoot = await resolveActiveMediaRoot(db);
          if (!mediaRoot) {
            res.statusCode = 404;
            res.end('No shared folder configured');
            return;
          }

          const rootReal = await fs.realpath(mediaRoot);
          const candidatePath = path.resolve(rootReal, ...relPath.split('/').filter(Boolean));
          if (candidatePath !== rootReal && !candidatePath.startsWith(`${rootReal}${path.sep}`)) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
          }

          const targetReal = await fs.realpath(candidatePath);
          if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${path.sep}`)) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
          }

          const st = await fs.stat(targetReal);
          if (!st.isFile()) {
            res.statusCode = 404;
            res.end('Not found');
            return;
          }

          const ext = path.extname(targetReal).toLowerCase();
          const contentType = VIDEO_MIME_TYPES[ext] ?? 'application/octet-stream';
          const totalSize = st.size;
          const rangeHeader = req.headers.range;

          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Type', contentType);
          res.setHeader('Cache-Control', 'no-store');

          if (rangeHeader) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
            if (!match) {
              res.statusCode = 416;
              res.setHeader('Content-Range', `bytes */${totalSize}`);
              res.end();
              return;
            }

            let start: number;
            let end: number;
            if (match[1] === '' && match[2] === '') {
              res.statusCode = 416;
              res.setHeader('Content-Range', `bytes */${totalSize}`);
              res.end();
              return;
            } else if (match[1] === '') {
              const suffixLen = Number(match[2]);
              start = Math.max(0, totalSize - suffixLen);
              end = totalSize - 1;
            } else {
              start = Number(match[1]);
              end = match[2] ? Math.min(totalSize - 1, Number(match[2])) : totalSize - 1;
            }

            if (start >= totalSize || start > end || !Number.isFinite(start) || !Number.isFinite(end)) {
              res.statusCode = 416;
              res.setHeader('Content-Range', `bytes */${totalSize}`);
              res.end();
              return;
            }

            res.statusCode = 206;
            res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
            res.setHeader('Content-Length', String(end - start + 1));

            if (req.method === 'HEAD') {
              res.end();
              return;
            }

            const stream = createReadStream(targetReal, { start, end });
            req.on('close', () => stream.destroy());
            stream.on('error', () => {
              if (!res.headersSent) res.statusCode = 500;
              res.end();
            });
            stream.pipe(res);
            return;
          }

          res.statusCode = 200;
          res.setHeader('Content-Length', String(totalSize));
          if (req.method === 'HEAD') {
            res.end();
            return;
          }

          const stream = createReadStream(targetReal);
          req.on('close', () => stream.destroy());
          stream.on('error', () => {
            if (!res.headersSent) res.statusCode = 500;
            res.end();
          });
          stream.pipe(res);
        })
        .catch(() => {
          if (!res.headersSent) {
            res.statusCode = 404;
            res.end('File not found');
          }
        });
      return;
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && endpoint === '/subtitles.vtt') {
      const params = new URLSearchParams(queryString);
      const videoId = params.get('videoId') ?? '';
      const trackId = params.get('trackId') ?? '';
      const modeParam = params.get('mode') ?? 'vi';
      const mode = modeParam === 'en' || modeParam === 'bilingual' ? modeParam : 'vi';

      const formatVttTime = (seconds: number): string => {
        const totalMs = Math.max(0, Math.round(seconds * 1000));
        const hrs = Math.floor(totalMs / 3_600_000);
        const mins = Math.floor((totalMs % 3_600_000) / 60_000);
        const secs = Math.floor((totalMs % 60_000) / 1000);
        const ms = totalMs % 1000;
        const pad = (n: number, len = 2) => String(n).padStart(len, '0');
        return `${pad(hrs)}:${pad(mins)}:${pad(secs)}.${pad(ms, 3)}`;
      };

      const sanitizeCueLine = (text: string): string =>
        text
          .replace(/\r\n?/g, '\n')
          .replace(/\n{2,}/g, '\n')
          .replace(/-->/g, '→')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .trim();

      void runSerialized(() => readSharedDb())
        .then((db) => {
          const record = videoId ? db.captions?.[videoId] : undefined;
          let cues: Array<{ start?: number; end?: number; en?: string; vi?: string }> = [];

          if (record && typeof record === 'object') {
            const tracks = record.tracks as
              | Record<string, { cues?: Array<{ start?: number; end?: number; en?: string; vi?: string }> }>
              | undefined;
            const activeId = typeof record.activeTrackId === 'string' ? record.activeTrackId : '';

            if (tracks && typeof tracks === 'object') {
              const picked =
                (trackId && tracks[trackId]?.cues?.length ? tracks[trackId] : undefined) ??
                (activeId && tracks[activeId]?.cues?.length ? tracks[activeId] : undefined) ??
                Object.values(tracks).find((t) => Array.isArray(t?.cues) && t.cues.length > 0);
              if (picked?.cues) cues = picked.cues;
            }
            if (cues.length === 0 && Array.isArray(record.cues)) {
              cues = record.cues as Array<{ start?: number; end?: number; en?: string; vi?: string }>;
            }
          }

          const bodyLines = ['WEBVTT', ''];
          for (const cue of cues) {
            if (typeof cue.start !== 'number' || typeof cue.end !== 'number') continue;
            const start = Math.max(0, cue.start);
            const end = Math.max(start + 0.05, cue.end);
            const en = typeof cue.en === 'string' ? sanitizeCueLine(cue.en) : '';
            const vi = typeof cue.vi === 'string' ? sanitizeCueLine(cue.vi) : '';
            const primary = vi || en;
            const text =
              mode === 'bilingual'
                ? en && primary && en !== primary
                  ? `${en}\n${primary}`
                  : primary || en
                : mode === 'en'
                  ? en || primary
                  : primary;
            if (!text) continue;
            bodyLines.push(`${formatVttTime(start)} --> ${formatVttTime(end)}`, text, '');
          }

          const vtt = `${bodyLines.join('\n')}\n`;
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          if (req.method === 'HEAD') {
            res.end();
          } else {
            res.end(vtt);
          }
        })
        .catch(() => {
          res.statusCode = 500;
          res.end('WEBVTT\n\n');
        });
      return;
    }

    if (req.method === 'GET' && endpoint === '/thumbnails') {
      void fs
        .readdir(THUMBNAILS_DIR)
        .then((files) => {
          const ids = files
            .filter((f) => f.endsWith('.jpg'))
            .map((f) => f.slice(0, -4))
            .filter((id) => SAFE_VIDEO_ID_RE.test(id));
          sendJson(res, 200, { ids });
        })
        .catch(() => {
          sendJson(res, 200, { ids: [] });
        });
      return;
    }

    if (endpoint.startsWith('/thumbnails/')) {
      const videoId = decodeURIComponent(endpoint.slice('/thumbnails/'.length));
      if (!SAFE_VIDEO_ID_RE.test(videoId)) {
        sendJson(res, 400, { error: 'Invalid video ID' });
        return;
      }
      const thumbPath = path.join(THUMBNAILS_DIR, `${videoId}.jpg`);

      if (req.method === 'GET' || req.method === 'HEAD') {
        void fs
          .readFile(thumbPath)
          .then((buf) => {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'image/jpeg');
            res.setHeader('Content-Length', String(buf.length));
            res.setHeader('Cache-Control', 'no-cache');
            if (req.method === 'HEAD') res.end();
            else res.end(buf);
          })
          .catch(() => {
            res.statusCode = 404;
            res.end();
          });
        return;
      }

      if (req.method === 'PUT' || req.method === 'POST') {
        const chunks: Buffer[] = [];
        let total = 0;
        const maxBytes = 2 * 1024 * 1024;
        let aborted = false;

        req.on('data', (chunk: Buffer) => {
          if (aborted) return;
          total += chunk.length;
          if (total > maxBytes) {
            aborted = true;
            sendJson(res, 413, { error: 'Thumbnail too large' });
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', () => {
          if (aborted) return;
          const body = Buffer.concat(chunks);
          if (body.length === 0) {
            sendJson(res, 400, { error: 'Empty thumbnail payload' });
            return;
          }
          void (async () => {
            await fs.mkdir(THUMBNAILS_DIR, { recursive: true });
            const tmpPath = `${thumbPath}.${process.pid}.${Date.now()}.tmp`;
            await fs.writeFile(tmpPath, body);
            await fs.rename(tmpPath, thumbPath);
            sendJson(res, 200, { ok: true });
          })().catch((err) => {
            sendJson(res, 500, { error: err instanceof Error ? err.message : 'Save failed' });
          });
        });
        return;
      }

      if (req.method === 'DELETE') {
        void fs
          .unlink(thumbPath)
          .catch(() => {})
          .then(() => sendJson(res, 200, { ok: true }));
        return;
      }
    }

    sendJson(res, 404, { error: 'Unknown remote endpoint' });
  });
}

function attachSharedDbMiddleware(
  middlewares: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void },
) {
  middlewares.use((req, res, next) => {
    const urlPath = req.url?.split('?')[0];
    if (urlPath !== '/__quikplay_db' && urlPath !== '/__quikplay_db/sync') {
      next();
      return;
    }

    if (req.method === 'GET' && urlPath === '/__quikplay_db') {
      void runSerialized(() => readSharedDb())
        .then((db) => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(db));
        })
        .catch((err) => {
          res.statusCode = 500;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Read failed' }));
        });
      return;
    }

    if (req.method === 'POST' && urlPath === '/__quikplay_db/sync') {
      void readJsonPayload<Partial<SharedDbState>>(req)
        .then((payload) =>
          runSerialized(async () => {
            const current = await readSharedDb();
            const merged = mergeSharedDb(current, payload);
            await writeSharedDb(merged);
            return merged;
          }),
        )
        .then((merged) => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(merged));
        })
        .catch((err) => {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Sync failed' }));
        });
      return;
    }

    res.statusCode = 405;
    res.end();
  });
}

function resolveLoopbackBase(
  rawHeader: string | string[] | undefined,
  defaultOrigin: string,
): URL {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (candidate && candidate.trim()) {
    try {
      const parsed = new URL(candidate.trim());
      if (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')
      ) {
        return parsed;
      }
    } catch {
      // fall through to default loopback endpoint
    }
  }
  return new URL(defaultOrigin);
}

function attachLoopbackProxy(
  middlewares: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void },
  opts: {
    prefix: string;
    urlHeader: string;
    defaultOrigin: string;
    timeoutMs: number;
    serviceName: string;
  },
) {
  middlewares.use((req, res, next) => {
    const rawUrl = req.url ?? '';
    if (rawUrl !== opts.prefix && !rawUrl.startsWith(`${opts.prefix}/`)) {
      next();
      return;
    }

    const suffix = rawUrl.slice(opts.prefix.length) || '/';
    const base = resolveLoopbackBase(req.headers[opts.urlHeader], opts.defaultOrigin);
    const targetUrl = new URL(suffix, base);

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const forwardHeaders: Record<string, string> = {
        'Content-Type': String(req.headers['content-type'] ?? 'application/json'),
      };
      if (body.length > 0) {
        forwardHeaders['Content-Length'] = String(body.length);
      }
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.startsWith('x-') && k !== opts.urlHeader && typeof v === 'string') {
          forwardHeaders[k] = v;
        }
      }

      const proxyReq = http.request(
        targetUrl,
        {
          method: req.method ?? 'GET',
          headers: forwardHeaders,
          timeout: opts.timeoutMs,
        },
        (proxyRes) => {
          res.statusCode = proxyRes.statusCode ?? 502;
          const ct = proxyRes.headers['content-type'];
          if (ct) res.setHeader('Content-Type', ct);
          res.setHeader('Cache-Control', 'no-store');
          proxyRes.pipe(res);
        },
      );

      proxyReq.on('timeout', () => {
        proxyReq.destroy(new Error(`${opts.serviceName} request timed out`));
      });
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              error: `Cannot reach local ${opts.serviceName} (${targetUrl.origin}): ${err.message}`,
            }),
          );
        }
      });

      if (body.length > 0) proxyReq.write(body);
      proxyReq.end();
    });
  });
}

let managedOllamaProcess: ChildProcess | null = null;
let managedMlxProcess: ChildProcess | null = null;

async function findFirstExistingPath(candidates: string[], fallback: string): Promise<string> {
  for (const bin of candidates) {
    try {
      await fs.access(bin);
      return bin;
    } catch {
      // try next path
    }
  }
  return fallback;
}

function probeLoopbackHealth(baseUrl: URL, healthPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probeReq = http.get(
      new URL(healthPath, baseUrl),
      { timeout: 1200 },
      (probeRes) => {
        probeRes.resume();
        resolve((probeRes.statusCode ?? 500) < 500);
      },
    );
    probeReq.on('timeout', () => {
      probeReq.destroy();
      resolve(false);
    });
    probeReq.on('error', () => resolve(false));
  });
}

function findPidsByPgrep(pgrepArgs: string[]): Promise<number[]> {
  return new Promise((resolve) => {
    execFile('pgrep', pgrepArgs, (err, stdout) => {
      if (err || !stdout) {
        resolve([]);
        return;
      }
      const pids = stdout
        .split('\n')
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      resolve(pids);
    });
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function spawnDetachedLocalServer(opts: {
  baseUrl: URL;
  healthPath: string;
  logFilename: string;
  bin: string;
  args: string[];
  extraEnv?: Record<string, string>;
  getManaged: () => ChildProcess | null;
  setManaged: (child: ChildProcess | null) => void;
  startupTimeoutMs?: number;
}): Promise<{ ok: boolean; running: boolean; pid?: number; error?: string }> {
  if (await probeLoopbackHealth(opts.baseUrl, opts.healthPath)) {
    return { ok: true, running: true, pid: opts.getManaged()?.pid };
  }

  const logPath = path.join(os.tmpdir(), opts.logFilename);
  let exitedError: string | null = null;
  let logFd: number | null = null;
  try {
    logFd = openSync(logPath, 'a');
  } catch {
    logFd = null;
  }

  const child = spawn(opts.bin, opts.args, {
    env: {
      ...process.env,
      ...opts.extraEnv,
    },
    detached: true,
    stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
  });
  if (logFd !== null) {
    try {
      closeSync(logFd);
    } catch {
      // ignore
    }
  }
  opts.setManaged(child);

  child.on('error', (err) => {
    exitedError = err.message;
    if (opts.getManaged() === child) opts.setManaged(null);
  });
  child.on('exit', (code) => {
    if (code !== null && code !== 0) {
      exitedError = `Process exited with code ${code}`;
    }
    if (opts.getManaged() === child) opts.setManaged(null);
  });

  const deadline = Date.now() + (opts.startupTimeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    if (exitedError) {
      try {
        const logText = await fs.readFile(logPath, 'utf8');
        const tail = logText.trim().split('\n').slice(-3).join(' | ');
        return { ok: false, running: false, error: tail || exitedError };
      } catch {
        return { ok: false, running: false, error: exitedError };
      }
    }
    if (await probeLoopbackHealth(opts.baseUrl, opts.healthPath)) {
      child.unref();
      return { ok: true, running: true, pid: child.pid };
    }
    await sleepMs(150);
  }

  child.unref();
  return {
    ok: false,
    running: false,
    error: `Timed out waiting for local service on ${opts.baseUrl.origin}.`,
  };
}

async function stopLocalManagedServer(opts: {
  baseUrl: URL;
  healthPath: string;
  pgrepArgs: string[];
  getManaged: () => ChildProcess | null;
  setManaged: (child: ChildProcess | null) => void;
}): Promise<{ ok: boolean; running: boolean; error?: string }> {
  const pids = new Set<number>();
  const managed = opts.getManaged();
  if (managed?.pid) {
    pids.add(managed.pid);
  }
  for (const pid of await findPidsByPgrep(opts.pgrepArgs)) {
    pids.add(pid);
  }

  for (const pid of Array.from(pids)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore already exited PID
    }
  }
  opts.setManaged(null);

  const softDeadline = Date.now() + 2000;
  while (Date.now() < softDeadline) {
    if (!(await probeLoopbackHealth(opts.baseUrl, opts.healthPath))) {
      return { ok: true, running: false };
    }
    await sleepMs(120);
  }

  for (const pid of await findPidsByPgrep(opts.pgrepArgs)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }

  const hardDeadline = Date.now() + 1500;
  while (Date.now() < hardDeadline) {
    if (!(await probeLoopbackHealth(opts.baseUrl, opts.healthPath))) {
      return { ok: true, running: false };
    }
    await sleepMs(100);
  }

  return {
    ok: false,
    running: true,
    error: 'Local service is still responding after stop request.',
  };
}

function attachProcessControl(
  middlewares: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void },
  opts: {
    prefix: string;
    urlHeader: string;
    defaultOrigin: string;
    healthPath: string;
    pgrepArgs: string[];
    onStart: (base: URL) => Promise<{ ok: boolean; running: boolean; pid?: number; error?: string }>;
    getManaged: () => ChildProcess | null;
    setManaged: (child: ChildProcess | null) => void;
  },
) {
  middlewares.use((req, res, next) => {
    const rawUrl = req.url?.split('?')[0] ?? '';
    if (!rawUrl.startsWith(opts.prefix)) {
      next();
      return;
    }

    const action = rawUrl.slice(opts.prefix.length);
    const base = resolveLoopbackBase(req.headers[opts.urlHeader], opts.defaultOrigin);

    if (req.method === 'POST' && action === 'start') {
      void opts.onStart(base).then((result) => {
        res.statusCode = result.ok ? 200 : 500;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(result));
      });
      return;
    }

    if (req.method === 'POST' && action === 'stop') {
      void stopLocalManagedServer({
        baseUrl: base,
        healthPath: opts.healthPath,
        pgrepArgs: opts.pgrepArgs,
        getManaged: opts.getManaged,
        setManaged: opts.setManaged,
      }).then((result) => {
        res.statusCode = result.ok ? 200 : 500;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(result));
      });
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Unknown control action' }));
  });
}

function quikplaySharedDbPlugin(): Plugin {
  const registerLocalAiMiddlewares = (
    middlewares: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void },
  ) => {
    attachSharedDbMiddleware(middlewares);
    attachRemoteMediaMiddleware(middlewares);

    attachProcessControl(middlewares, {
      prefix: '/__quikplay_ollama_control/',
      urlHeader: 'x-ollama-url',
      defaultOrigin: 'http://127.0.0.1:11434',
      healthPath: '/api/tags',
      pgrepArgs: ['-x', 'ollama'],
      getManaged: () => managedOllamaProcess,
      setManaged: (child) => {
        managedOllamaProcess = child;
      },
      onStart: async (base) => {
        const bin = await findFirstExistingPath(
          ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama', '/usr/bin/ollama'],
          'ollama',
        );
        return spawnDetachedLocalServer({
          baseUrl: base,
          healthPath: '/api/tags',
          logFilename: 'quikplay-ollama.log',
          bin,
          args: ['serve'],
          extraEnv: {
            OLLAMA_HOST: base.host,
            OLLAMA_FLASH_ATTENTION: '1',
            OLLAMA_KV_CACHE_TYPE: 'q8_0',
          },
          getManaged: () => managedOllamaProcess,
          setManaged: (c) => {
            managedOllamaProcess = c;
          },
        });
      },
    });
    attachLoopbackProxy(middlewares, {
      prefix: '/__quikplay_ollama',
      urlHeader: 'x-ollama-url',
      defaultOrigin: 'http://127.0.0.1:11434',
      timeoutMs: 120_000,
      serviceName: 'Ollama',
    });

    attachProcessControl(middlewares, {
      prefix: '/__quikplay_mlx_control/',
      urlHeader: 'x-mlx-url',
      defaultOrigin: 'http://127.0.0.1:11435',
      healthPath: '/health',
      pgrepArgs: ['-f', 'mlx_asr_server.py'],
      getManaged: () => managedMlxProcess,
      setManaged: (child) => {
        managedMlxProcess = child;
      },
      onStart: async (base) => {
        const venvPython = path.join(os.homedir(), '.quikplay', 'mlx-venv', 'bin', 'python');
        const bin = await findFirstExistingPath(
          [venvPython, '/opt/homebrew/bin/python3', 'python3'],
          'python3',
        );
        const serverScript = path.resolve(process.cwd(), 'scripts', 'mlx_asr_server.py');
        return spawnDetachedLocalServer({
          baseUrl: base,
          healthPath: '/health',
          logFilename: 'quikplay-mlx-asr.log',
          bin,
          args: [
            serverScript,
            '--host',
            base.hostname || '127.0.0.1',
            '--port',
            base.port || '11435',
          ],
          getManaged: () => managedMlxProcess,
          setManaged: (c) => {
            managedMlxProcess = c;
          },
          startupTimeoutMs: 15_000,
        });
      },
    });
    attachLoopbackProxy(middlewares, {
      prefix: '/__quikplay_mlx',
      urlHeader: 'x-mlx-url',
      defaultOrigin: 'http://127.0.0.1:11435',
      timeoutMs: 300_000,
      serviceName: 'MLX ASR',
    });
  };

  return {
    name: 'quikplay-shared-db',
    configureServer(server) {
      registerLocalAiMiddlewares(server.middlewares);
    },
    configurePreviewServer(server) {
      registerLocalAiMiddlewares(server.middlewares);
    },
  };
}

export default defineConfig({
  plugins: [react(), quikplaySharedDbPlugin()],
  build: {
    target: 'esnext',
  },
  server: {
    host: true,
    port: 6969,
  },
  preview: {
    host: true,
    port: 6969,
    strictPort: true,
  },
});
