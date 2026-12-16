var __assign = (this && this.__assign) || function () {
    __assign = Object.assign || function(t) {
        for (var s, i = 1, n = arguments.length; i < n; i++) {
            s = arguments[i];
            for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p))
                t[p] = s[p];
        }
        return t;
    };
    return __assign.apply(this, arguments);
};
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __generator = (this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
};
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
var DB_FILE = path.resolve(process.cwd(), '.quikplay-db.json');
function createEmptyDb() {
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
var ioChain = Promise.resolve();
function runSerialized(fn) {
    var next = ioChain.then(fn, fn);
    ioChain = next.catch(function () { });
    return next;
}
function readSharedDb() {
    return __awaiter(this, void 0, void 0, function () {
        var raw, parsed, _a;
        var _b, _c, _d, _e, _f, _g, _h, _j;
        return __generator(this, function (_k) {
            switch (_k.label) {
                case 0:
                    _k.trys.push([0, 2, , 3]);
                    return [4 /*yield*/, fs.readFile(DB_FILE, 'utf8')];
                case 1:
                    raw = _k.sent();
                    parsed = JSON.parse(raw);
                    return [2 /*return*/, __assign(__assign(__assign({}, createEmptyDb()), parsed), { videos: (_b = parsed.videos) !== null && _b !== void 0 ? _b : {}, progress: (_c = parsed.progress) !== null && _c !== void 0 ? _c : {}, captions: (_d = parsed.captions) !== null && _d !== void 0 ? _d : {}, settings: (_e = parsed.settings) !== null && _e !== void 0 ? _e : {}, prefs: (_f = parsed.prefs) !== null && _f !== void 0 ? _f : {}, deletedVideos: (_g = parsed.deletedVideos) !== null && _g !== void 0 ? _g : {}, deletedProgress: (_h = parsed.deletedProgress) !== null && _h !== void 0 ? _h : {}, deletedCaptions: (_j = parsed.deletedCaptions) !== null && _j !== void 0 ? _j : {} })];
                case 2:
                    _a = _k.sent();
                    return [2 /*return*/, createEmptyDb()];
                case 3: return [2 /*return*/];
            }
        });
    });
}
function writeSharedDb(db) {
    return __awaiter(this, void 0, void 0, function () {
        var tmpFile;
        return __generator(this, function (_a) {
            switch (_a.label) {
                case 0:
                    tmpFile = "".concat(DB_FILE, ".").concat(process.pid, ".").concat(Date.now(), ".tmp");
                    return [4 /*yield*/, fs.writeFile(tmpFile, JSON.stringify(db), 'utf8')];
                case 1:
                    _a.sent();
                    return [4 /*yield*/, fs.rename(tmpFile, DB_FILE)];
                case 2:
                    _a.sent();
                    return [2 /*return*/];
            }
        });
    });
}
function mergeSharedDb(current, incoming) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r, _s;
    var next = {
        version: 1,
        videos: __assign({}, current.videos),
        progress: __assign({}, current.progress),
        captions: __assign({}, current.captions),
        settings: __assign({}, current.settings),
        prefs: __assign({}, current.prefs),
        deletedVideos: __assign({}, current.deletedVideos),
        deletedProgress: __assign({}, current.deletedProgress),
        deletedCaptions: __assign({}, current.deletedCaptions),
    };
    if (incoming.deletedVideos) {
        for (var _i = 0, _t = Object.entries(incoming.deletedVideos); _i < _t.length; _i++) {
            var _u = _t[_i], id = _u[0], deletedAt = _u[1];
            if (typeof deletedAt !== 'number')
                continue;
            next.deletedVideos[id] = Math.max((_a = next.deletedVideos[id]) !== null && _a !== void 0 ? _a : 0, deletedAt);
            var existingVideo = next.videos[id];
            if (existingVideo && ((_b = existingVideo.addedAt) !== null && _b !== void 0 ? _b : 0) <= deletedAt) {
                delete next.videos[id];
            }
            var existingProg = next.progress[id];
            if (existingProg && ((_c = existingProg.updatedAt) !== null && _c !== void 0 ? _c : 0) <= deletedAt) {
                delete next.progress[id];
            }
            var existingCap = next.captions[id];
            if (existingCap && ((_d = existingCap.updatedAt) !== null && _d !== void 0 ? _d : 0) <= deletedAt) {
                delete next.captions[id];
            }
        }
    }
    if (incoming.deletedProgress) {
        for (var _v = 0, _w = Object.entries(incoming.deletedProgress); _v < _w.length; _v++) {
            var _x = _w[_v], id = _x[0], deletedAt = _x[1];
            if (typeof deletedAt !== 'number')
                continue;
            next.deletedProgress[id] = Math.max((_e = next.deletedProgress[id]) !== null && _e !== void 0 ? _e : 0, deletedAt);
            var existingProg = next.progress[id];
            if (existingProg && ((_f = existingProg.updatedAt) !== null && _f !== void 0 ? _f : 0) <= deletedAt) {
                delete next.progress[id];
            }
        }
    }
    if (incoming.deletedCaptions) {
        for (var _y = 0, _z = Object.entries(incoming.deletedCaptions); _y < _z.length; _y++) {
            var _0 = _z[_y], id = _0[0], deletedAt = _0[1];
            if (typeof deletedAt !== 'number')
                continue;
            next.deletedCaptions[id] = Math.max((_g = next.deletedCaptions[id]) !== null && _g !== void 0 ? _g : 0, deletedAt);
            var existingCap = next.captions[id];
            if (existingCap && ((_h = existingCap.updatedAt) !== null && _h !== void 0 ? _h : 0) <= deletedAt) {
                delete next.captions[id];
            }
        }
    }
    if (incoming.videos) {
        for (var _1 = 0, _2 = Object.entries(incoming.videos); _1 < _2.length; _1++) {
            var _3 = _2[_1], id = _3[0], item = _3[1];
            if (!item || typeof item !== 'object')
                continue;
            var deletedAt = (_j = next.deletedVideos[id]) !== null && _j !== void 0 ? _j : 0;
            var itemAddedAt = typeof item.addedAt === 'number' ? item.addedAt : 0;
            if (deletedAt > itemAddedAt)
                continue;
            var cur = next.videos[id];
            if (!cur || itemAddedAt >= ((_k = cur.addedAt) !== null && _k !== void 0 ? _k : 0)) {
                next.videos[id] = item;
            }
        }
    }
    if (incoming.progress) {
        for (var _4 = 0, _5 = Object.entries(incoming.progress); _4 < _5.length; _4++) {
            var _6 = _5[_4], id = _6[0], item = _6[1];
            if (!item || typeof item !== 'object')
                continue;
            var deletedAt = Math.max((_l = next.deletedVideos[id]) !== null && _l !== void 0 ? _l : 0, (_m = next.deletedProgress[id]) !== null && _m !== void 0 ? _m : 0);
            var itemUpdatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0;
            if (deletedAt > itemUpdatedAt)
                continue;
            var cur = next.progress[id];
            if (!cur || itemUpdatedAt >= ((_o = cur.updatedAt) !== null && _o !== void 0 ? _o : 0)) {
                next.progress[id] = item;
            }
        }
    }
    if (incoming.captions) {
        for (var _7 = 0, _8 = Object.entries(incoming.captions); _7 < _8.length; _7++) {
            var _9 = _8[_7], id = _9[0], item = _9[1];
            if (!item || typeof item !== 'object')
                continue;
            var deletedAt = Math.max((_p = next.deletedVideos[id]) !== null && _p !== void 0 ? _p : 0, (_q = next.deletedCaptions[id]) !== null && _q !== void 0 ? _q : 0);
            var itemUpdatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0;
            if (deletedAt > itemUpdatedAt)
                continue;
            var cur = next.captions[id];
            if (!cur || itemUpdatedAt >= ((_r = cur.updatedAt) !== null && _r !== void 0 ? _r : 0)) {
                next.captions[id] = item;
            }
        }
    }
    if (incoming.settings) {
        for (var _10 = 0, _11 = Object.entries(incoming.settings); _10 < _11.length; _10++) {
            var _12 = _11[_10], key = _12[0], item = _12[1];
            if (!item || typeof item !== 'object')
                continue;
            var cur = next.settings[key];
            var itemUpdatedAt = typeof item.updatedAt === 'number' ? item.updatedAt : 0;
            if (!cur || itemUpdatedAt >= ((_s = cur.updatedAt) !== null && _s !== void 0 ? _s : 0)) {
                next.settings[key] = item;
            }
        }
    }
    if (incoming.prefs) {
        for (var _13 = 0, _14 = Object.entries(incoming.prefs); _13 < _14.length; _13++) {
            var _15 = _14[_13], key = _15[0], item = _15[1];
            if (!item || typeof item !== 'object')
                continue;
            var cur = next.prefs[key];
            if (!cur || item.updatedAt >= cur.updatedAt) {
                next.prefs[key] = item;
            }
        }
    }
    return next;
}
function readJsonBody(req) {
    return new Promise(function (resolve, reject) {
        var chunks = [];
        var totalBytes = 0;
        var maxBytes = 64 * 1024 * 1024; // 64 MB safety cap
        req.on('data', function (chunk) {
            totalBytes += chunk.length;
            if (totalBytes > maxBytes) {
                reject(new Error('Sync payload too large'));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', function () {
            try {
                var text = Buffer.concat(chunks).toString('utf8');
                resolve(text ? JSON.parse(text) : {});
            }
            catch (err) {
                reject(err);
            }
        });
        req.on('error', reject);
    });
}
function attachSharedDbMiddleware(middlewares) {
    var _this = this;
    middlewares.use(function (req, res, next) {
        var _a;
        var urlPath = (_a = req.url) === null || _a === void 0 ? void 0 : _a.split('?')[0];
        if (urlPath !== '/__quikplay_db' && urlPath !== '/__quikplay_db/sync') {
            next();
            return;
        }
        if (req.method === 'GET' && urlPath === '/__quikplay_db') {
            void runSerialized(function () { return readSharedDb(); })
                .then(function (db) {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.setHeader('Cache-Control', 'no-store');
                res.end(JSON.stringify(db));
            })
                .catch(function (err) {
                res.statusCode = 500;
                res.setHeader('Content-Type', 'application/json');
                res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Read failed' }));
            });
            return;
        }
        if (req.method === 'POST' && urlPath === '/__quikplay_db/sync') {
            void readJsonBody(req)
                .then(function (payload) {
                return runSerialized(function () { return __awaiter(_this, void 0, void 0, function () {
                    var current, merged;
                    return __generator(this, function (_a) {
                        switch (_a.label) {
                            case 0: return [4 /*yield*/, readSharedDb()];
                            case 1:
                                current = _a.sent();
                                merged = mergeSharedDb(current, payload);
                                return [4 /*yield*/, writeSharedDb(merged)];
                            case 2:
                                _a.sent();
                                return [2 /*return*/, merged];
                        }
                    });
                }); });
            })
                .then(function (merged) {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/json');
                res.setHeader('Cache-Control', 'no-store');
                res.end(JSON.stringify(merged));
            })
                .catch(function (err) {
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
function resolveLoopbackBase(rawHeader, defaultOrigin) {
    var candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (candidate && candidate.trim()) {
        try {
            var parsed = new URL(candidate.trim());
            if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
                (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1')) {
                return parsed;
            }
        }
        catch (_a) {
            // fall through to default loopback endpoint
        }
    }
    return new URL(defaultOrigin);
}
function attachLoopbackProxy(middlewares, opts) {
    middlewares.use(function (req, res, next) {
        var _a;
        var rawUrl = (_a = req.url) !== null && _a !== void 0 ? _a : '';
        if (rawUrl !== opts.prefix && !rawUrl.startsWith("".concat(opts.prefix, "/"))) {
            next();
            return;
        }
        var suffix = rawUrl.slice(opts.prefix.length) || '/';
        var base = resolveLoopbackBase(req.headers[opts.urlHeader], opts.defaultOrigin);
        var targetUrl = new URL(suffix, base);
        var chunks = [];
        req.on('data', function (chunk) { return chunks.push(chunk); });
        req.on('end', function () {
            var _a, _b;
            var body = Buffer.concat(chunks);
            var forwardHeaders = {
                'Content-Type': String((_a = req.headers['content-type']) !== null && _a !== void 0 ? _a : 'application/json'),
            };
            if (body.length > 0) {
                forwardHeaders['Content-Length'] = String(body.length);
            }
            for (var _i = 0, _c = Object.entries(req.headers); _i < _c.length; _i++) {
                var _d = _c[_i], k = _d[0], v = _d[1];
                if (k.startsWith('x-') && k !== opts.urlHeader && typeof v === 'string') {
                    forwardHeaders[k] = v;
                }
            }
            var proxyReq = http.request(targetUrl, {
                method: (_b = req.method) !== null && _b !== void 0 ? _b : 'GET',
                headers: forwardHeaders,
                timeout: opts.timeoutMs,
            }, function (proxyRes) {
                var _a;
                res.statusCode = (_a = proxyRes.statusCode) !== null && _a !== void 0 ? _a : 502;
                var ct = proxyRes.headers['content-type'];
                if (ct)
                    res.setHeader('Content-Type', ct);
                res.setHeader('Cache-Control', 'no-store');
                proxyRes.pipe(res);
            });
            proxyReq.on('timeout', function () {
                proxyReq.destroy(new Error("".concat(opts.serviceName, " request timed out")));
            });
            proxyReq.on('error', function (err) {
                if (!res.headersSent) {
                    res.statusCode = 502;
                    res.setHeader('Content-Type', 'application/json');
                    res.end(JSON.stringify({
                        error: "Cannot reach local ".concat(opts.serviceName, " (").concat(targetUrl.origin, "): ").concat(err.message),
                    }));
                }
            });
            if (body.length > 0)
                proxyReq.write(body);
            proxyReq.end();
        });
    });
}
var managedOllamaProcess = null;
var managedMlxProcess = null;
function findFirstExistingPath(candidates, fallback) {
    return __awaiter(this, void 0, void 0, function () {
        var _i, candidates_1, bin, _a;
        return __generator(this, function (_b) {
            switch (_b.label) {
                case 0:
                    _i = 0, candidates_1 = candidates;
                    _b.label = 1;
                case 1:
                    if (!(_i < candidates_1.length)) return [3 /*break*/, 6];
                    bin = candidates_1[_i];
                    _b.label = 2;
                case 2:
                    _b.trys.push([2, 4, , 5]);
                    return [4 /*yield*/, fs.access(bin)];
                case 3:
                    _b.sent();
                    return [2 /*return*/, bin];
                case 4:
                    _a = _b.sent();
                    return [3 /*break*/, 5];
                case 5:
                    _i++;
                    return [3 /*break*/, 1];
                case 6: return [2 /*return*/, fallback];
            }
        });
    });
}
function probeLoopbackHealth(baseUrl, healthPath) {
    return new Promise(function (resolve) {
        var probeReq = http.get(new URL(healthPath, baseUrl), { timeout: 1200 }, function (probeRes) {
            var _a;
            probeRes.resume();
            resolve(((_a = probeRes.statusCode) !== null && _a !== void 0 ? _a : 500) < 500);
        });
        probeReq.on('timeout', function () {
            probeReq.destroy();
            resolve(false);
        });
        probeReq.on('error', function () { return resolve(false); });
    });
}
function findPidsByPgrep(pgrepArgs) {
    return new Promise(function (resolve) {
        execFile('pgrep', pgrepArgs, function (err, stdout) {
            if (err || !stdout) {
                resolve([]);
                return;
            }
            var pids = stdout
                .split('\n')
                .map(function (line) { return Number(line.trim()); })
                .filter(function (pid) { return Number.isInteger(pid) && pid > 0; });
            resolve(pids);
        });
    });
}
function sleepMs(ms) {
    return new Promise(function (resolve) { return setTimeout(resolve, ms); });
}
function spawnDetachedLocalServer(opts) {
    return __awaiter(this, void 0, void 0, function () {
        var logPath, exitedError, logFd, child, deadline, logText, tail, _a;
        var _b, _c;
        return __generator(this, function (_d) {
            switch (_d.label) {
                case 0: return [4 /*yield*/, probeLoopbackHealth(opts.baseUrl, opts.healthPath)];
                case 1:
                    if (_d.sent()) {
                        return [2 /*return*/, { ok: true, running: true, pid: (_b = opts.getManaged()) === null || _b === void 0 ? void 0 : _b.pid }];
                    }
                    logPath = path.join(os.tmpdir(), opts.logFilename);
                    exitedError = null;
                    logFd = null;
                    try {
                        logFd = openSync(logPath, 'a');
                    }
                    catch (_e) {
                        logFd = null;
                    }
                    child = spawn(opts.bin, opts.args, {
                        env: __assign(__assign({}, process.env), opts.extraEnv),
                        detached: true,
                        stdio: logFd !== null ? ['ignore', logFd, logFd] : 'ignore',
                    });
                    if (logFd !== null) {
                        try {
                            closeSync(logFd);
                        }
                        catch (_f) {
                            // ignore
                        }
                    }
                    opts.setManaged(child);
                    child.on('error', function (err) {
                        exitedError = err.message;
                        if (opts.getManaged() === child)
                            opts.setManaged(null);
                    });
                    child.on('exit', function (code) {
                        if (code !== null && code !== 0) {
                            exitedError = "Process exited with code ".concat(code);
                        }
                        if (opts.getManaged() === child)
                            opts.setManaged(null);
                    });
                    deadline = Date.now() + ((_c = opts.startupTimeoutMs) !== null && _c !== void 0 ? _c : 10000);
                    _d.label = 2;
                case 2:
                    if (!(Date.now() < deadline)) return [3 /*break*/, 9];
                    if (!exitedError) return [3 /*break*/, 6];
                    _d.label = 3;
                case 3:
                    _d.trys.push([3, 5, , 6]);
                    return [4 /*yield*/, fs.readFile(logPath, 'utf8')];
                case 4:
                    logText = _d.sent();
                    tail = logText.trim().split('\n').slice(-3).join(' | ');
                    return [2 /*return*/, { ok: false, running: false, error: tail || exitedError }];
                case 5:
                    _a = _d.sent();
                    return [2 /*return*/, { ok: false, running: false, error: exitedError }];
                case 6: return [4 /*yield*/, probeLoopbackHealth(opts.baseUrl, opts.healthPath)];
                case 7:
                    if (_d.sent()) {
                        child.unref();
                        return [2 /*return*/, { ok: true, running: true, pid: child.pid }];
                    }
                    return [4 /*yield*/, sleepMs(150)];
                case 8:
                    _d.sent();
                    return [3 /*break*/, 2];
                case 9:
                    child.unref();
                    return [2 /*return*/, {
                            ok: false,
                            running: false,
                            error: "Timed out waiting for local service on ".concat(opts.baseUrl.origin, "."),
                        }];
            }
        });
    });
}
function stopLocalManagedServer(opts) {
    return __awaiter(this, void 0, void 0, function () {
        var pids, managed, _i, _a, pid, _b, _c, pid, softDeadline, _d, _e, pid, hardDeadline;
        return __generator(this, function (_f) {
            switch (_f.label) {
                case 0:
                    pids = new Set();
                    managed = opts.getManaged();
                    if (managed === null || managed === void 0 ? void 0 : managed.pid) {
                        pids.add(managed.pid);
                    }
                    _i = 0;
                    return [4 /*yield*/, findPidsByPgrep(opts.pgrepArgs)];
                case 1:
                    _a = _f.sent();
                    _f.label = 2;
                case 2:
                    if (!(_i < _a.length)) return [3 /*break*/, 4];
                    pid = _a[_i];
                    pids.add(pid);
                    _f.label = 3;
                case 3:
                    _i++;
                    return [3 /*break*/, 2];
                case 4:
                    for (_b = 0, _c = Array.from(pids); _b < _c.length; _b++) {
                        pid = _c[_b];
                        try {
                            process.kill(pid, 'SIGTERM');
                        }
                        catch (_g) {
                            // ignore already exited PID
                        }
                    }
                    opts.setManaged(null);
                    softDeadline = Date.now() + 2000;
                    _f.label = 5;
                case 5:
                    if (!(Date.now() < softDeadline)) return [3 /*break*/, 8];
                    return [4 /*yield*/, probeLoopbackHealth(opts.baseUrl, opts.healthPath)];
                case 6:
                    if (!(_f.sent())) {
                        return [2 /*return*/, { ok: true, running: false }];
                    }
                    return [4 /*yield*/, sleepMs(120)];
                case 7:
                    _f.sent();
                    return [3 /*break*/, 5];
                case 8:
                    _d = 0;
                    return [4 /*yield*/, findPidsByPgrep(opts.pgrepArgs)];
                case 9:
                    _e = _f.sent();
                    _f.label = 10;
                case 10:
                    if (!(_d < _e.length)) return [3 /*break*/, 12];
                    pid = _e[_d];
                    try {
                        process.kill(pid, 'SIGKILL');
                    }
                    catch (_h) {
                        // ignore
                    }
                    _f.label = 11;
                case 11:
                    _d++;
                    return [3 /*break*/, 10];
                case 12:
                    hardDeadline = Date.now() + 1500;
                    _f.label = 13;
                case 13:
                    if (!(Date.now() < hardDeadline)) return [3 /*break*/, 16];
                    return [4 /*yield*/, probeLoopbackHealth(opts.baseUrl, opts.healthPath)];
                case 14:
                    if (!(_f.sent())) {
                        return [2 /*return*/, { ok: true, running: false }];
                    }
                    return [4 /*yield*/, sleepMs(100)];
                case 15:
                    _f.sent();
                    return [3 /*break*/, 13];
                case 16: return [2 /*return*/, {
                        ok: false,
                        running: true,
                        error: 'Local service is still responding after stop request.',
                    }];
            }
        });
    });
}
function attachProcessControl(middlewares, opts) {
    middlewares.use(function (req, res, next) {
        var _a, _b;
        var rawUrl = (_b = (_a = req.url) === null || _a === void 0 ? void 0 : _a.split('?')[0]) !== null && _b !== void 0 ? _b : '';
        if (!rawUrl.startsWith(opts.prefix)) {
            next();
            return;
        }
        var action = rawUrl.slice(opts.prefix.length);
        var base = resolveLoopbackBase(req.headers[opts.urlHeader], opts.defaultOrigin);
        if (req.method === 'POST' && action === 'start') {
            void opts.onStart(base).then(function (result) {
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
            }).then(function (result) {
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
function quikplaySharedDbPlugin() {
    var _this = this;
    var registerLocalAiMiddlewares = function (middlewares) {
        attachSharedDbMiddleware(middlewares);
        attachProcessControl(middlewares, {
            prefix: '/__quikplay_ollama_control/',
            urlHeader: 'x-ollama-url',
            defaultOrigin: 'http://127.0.0.1:11434',
            healthPath: '/api/tags',
            pgrepArgs: ['-x', 'ollama'],
            getManaged: function () { return managedOllamaProcess; },
            setManaged: function (child) {
                managedOllamaProcess = child;
            },
            onStart: function (base) { return __awaiter(_this, void 0, void 0, function () {
                var bin;
                return __generator(this, function (_a) {
                    switch (_a.label) {
                        case 0: return [4 /*yield*/, findFirstExistingPath(['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama', '/usr/bin/ollama'], 'ollama')];
                        case 1:
                            bin = _a.sent();
                            return [2 /*return*/, spawnDetachedLocalServer({
                                    baseUrl: base,
                                    healthPath: '/api/tags',
                                    logFilename: 'quikplay-ollama.log',
                                    bin: bin,
                                    args: ['serve'],
                                    extraEnv: {
                                        OLLAMA_HOST: base.host,
                                        OLLAMA_FLASH_ATTENTION: '1',
                                        OLLAMA_KV_CACHE_TYPE: 'q8_0',
                                    },
                                    getManaged: function () { return managedOllamaProcess; },
                                    setManaged: function (c) {
                                        managedOllamaProcess = c;
                                    },
                                })];
                    }
                });
            }); },
        });
        attachLoopbackProxy(middlewares, {
            prefix: '/__quikplay_ollama',
            urlHeader: 'x-ollama-url',
            defaultOrigin: 'http://127.0.0.1:11434',
            timeoutMs: 120000,
            serviceName: 'Ollama',
        });
        attachProcessControl(middlewares, {
            prefix: '/__quikplay_mlx_control/',
            urlHeader: 'x-mlx-url',
            defaultOrigin: 'http://127.0.0.1:11435',
            healthPath: '/health',
            pgrepArgs: ['-f', 'mlx_asr_server.py'],
            getManaged: function () { return managedMlxProcess; },
            setManaged: function (child) {
                managedMlxProcess = child;
            },
            onStart: function (base) { return __awaiter(_this, void 0, void 0, function () {
                var venvPython, bin, serverScript;
                return __generator(this, function (_a) {
                    switch (_a.label) {
                        case 0:
                            venvPython = path.join(os.homedir(), '.quikplay', 'mlx-venv', 'bin', 'python');
                            return [4 /*yield*/, findFirstExistingPath([venvPython, '/opt/homebrew/bin/python3', 'python3'], 'python3')];
                        case 1:
                            bin = _a.sent();
                            serverScript = path.resolve(process.cwd(), 'scripts', 'mlx_asr_server.py');
                            return [2 /*return*/, spawnDetachedLocalServer({
                                    baseUrl: base,
                                    healthPath: '/health',
                                    logFilename: 'quikplay-mlx-asr.log',
                                    bin: bin,
                                    args: [
                                        serverScript,
                                        '--host',
                                        base.hostname || '127.0.0.1',
                                        '--port',
                                        base.port || '11435',
                                    ],
                                    getManaged: function () { return managedMlxProcess; },
                                    setManaged: function (c) {
                                        managedMlxProcess = c;
                                    },
                                    startupTimeoutMs: 15000,
                                })];
                    }
                });
            }); },
        });
        attachLoopbackProxy(middlewares, {
            prefix: '/__quikplay_mlx',
            urlHeader: 'x-mlx-url',
            defaultOrigin: 'http://127.0.0.1:11435',
            timeoutMs: 300000,
            serviceName: 'MLX ASR',
        });
    };
    return {
        name: 'quikplay-shared-db',
        configureServer: function (server) {
            registerLocalAiMiddlewares(server.middlewares);
        },
        configurePreviewServer: function (server) {
            registerLocalAiMiddlewares(server.middlewares);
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
