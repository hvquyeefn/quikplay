import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';

interface SharedDbState {
  version: number;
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

function readJsonBody(req: IncomingMessage): Promise<Partial<SharedDbState>> {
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
        resolve(text ? (JSON.parse(text) as Partial<SharedDbState>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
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
      void readJsonBody(req)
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

function resolveLocalOllamaBase(rawHeader: string | string[] | undefined): URL {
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
  return new URL('http://127.0.0.1:11434');
}

function attachLocalOllamaProxy(
  middlewares: { use: (handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void },
) {
  const prefix = '/__quikplay_ollama';
  middlewares.use((req, res, next) => {
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith(prefix)) {
      next();
      return;
    }

    const suffix = rawUrl.slice(prefix.length) || '/';
    const base = resolveLocalOllamaBase(req.headers['x-ollama-url']);
    const targetUrl = new URL(suffix, base);

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const proxyReq = http.request(
        targetUrl,
        {
          method: req.method ?? 'GET',
          headers: {
            'Content-Type': req.headers['content-type'] ?? 'application/json',
            ...(body.length > 0 ? { 'Content-Length': String(body.length) } : {}),
          },
          timeout: 120_000,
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
        proxyReq.destroy(new Error('Ollama request timed out'));
      });
      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              error: `Cannot reach local Ollama (${targetUrl.origin}): ${err.message}`,
            }),
          );
        }
      });

      if (body.length > 0) proxyReq.write(body);
      proxyReq.end();
    });
  });
}

function quikplaySharedDbPlugin(): Plugin {
  return {
    name: 'quikplay-shared-db',
    configureServer(server) {
      attachSharedDbMiddleware(server.middlewares);
      attachLocalOllamaProxy(server.middlewares);
    },
    configurePreviewServer(server) {
      attachSharedDbMiddleware(server.middlewares);
      attachLocalOllamaProxy(server.middlewares);
    },
  };
}

export default defineConfig({
  plugins: [react(), quikplaySharedDbPlugin()],
  optimizeDeps: {
    exclude: ['@huggingface/transformers'],
  },
  worker: {
    format: 'es',
  },
  build: {
    target: 'esnext',
  },
  server: {
    port: 6969,
  },
  preview: {
    port: 6969,
    strictPort: true,
  },
});
