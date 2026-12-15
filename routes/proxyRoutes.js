// ===== routes/proxyRoutes.js =====
const express = require('express');
const router = express.Router();
const { videoQueue } = require('../queue/queues');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const rateLimit = require('express-rate-limit');
const { authenticateUser, optionalAuth } = require('../middleware/auth');
const mediaAccess = require('../services/mediaAccess');

// Upload + transcode trigger endpoints only — 10 req/min per IP.
// Scoped here (rather than mounted router-wide in index.js) so it never touches
// GET /gcs-media/*, which is hit continuously during normal video playback
// (range requests, seeking, HLS segments, waveform JSON). Applying an upload-
// oriented limit to that read path was rate-limiting playback itself (429s
// on proxy.mp4 within seconds of pressing play).
const uploadLimiter = rateLimit({
    windowMs: 60_000, max: 10,
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Upload rate limit reached. Please wait a moment.' }
});

// Direct-to-GCS uploads make two small calls per file (upload-url, then
// process-direct); the bytes go straight to GCS and the encode is bounded by
// the worker queue (one at a time, R24). At 10/min a multi-file import failed
// outright after the 5th file in a minute. These two get their own budget,
// sized for a large batch; /upload and /generate (which do the heavy work in
// this process) keep the strict one.
const directUploadLimiter = rateLimit({
    windowMs: 60_000, max: 120,
    standardHeaders: true, legacyHeaders: false,
    message: { error: 'Upload rate limit reached. Please wait a moment.' }
});

const uploadsDir = path.resolve(__dirname, '../uploads');
const uploadDir  = path.join(uploadsDir, 'temp');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

// Multer: keep the original filename (used by exportRoutes to locate clips by name)
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename:    (req, file, cb) => cb(null, file.originalname),
});
const upload = multer({ storage, limits: { fileSize: 2 * 1024 * 1024 * 1024 } }); // 2 GB

// ─────────────────────────────────────────────────────────────────────────────
// Helper: validate that a resolved path stays inside /uploads
// ─────────────────────────────────────────────────────────────────────────────
function safeResolve(rawPath) {
    const resolved = path.resolve(uploadsDir, rawPath);
    if (!resolved.startsWith(uploadsDir)) return null;
    return resolved;
}

/**
 * Resolve a user ID from the request.
 * In production this comes from req.user (Supabase JWT).
 * In development (no session), fall back to a stable dev ID so the
 * pipeline keeps working without requiring a full auth flow.
 */
function resolveUserId(req) {
    if (req.user?.id) return req.user.id;
    // Dev fallback — clearly labelled so it's easy to spot in logs
    if (process.env.NODE_ENV !== 'production') return 'dev-user';
    return null;
}

/**
 * POST /api/proxy/generate
 * Trigger proxy generation for an already-uploaded video.
 * Body: { videoPath: string } (path relative to /uploads)
 *
 * Uses optionalAuth — authenticated users get their user ID attached;
 * unauthenticated dev requests continue with a dev-user ID.
 * In production, swap optionalAuth → authenticateUser to enforce auth.
 */
const authMiddleware = process.env.NODE_ENV === 'production' ? authenticateUser : optionalAuth;

router.post('/generate', uploadLimiter, authMiddleware, async (req, res) => {
    try {
        const { videoPath } = req.body;

        if (!videoPath) {
            return res.status(400).json({ error: 'Missing videoPath' });
        }

        // SECURITY: Enforce uploads/ boundary — no absolute paths from clients
        const safePath = safeResolve(videoPath);
        if (!safePath) {
            return res.status(403).json({ error: 'Access denied: invalid file path' });
        }
        if (!fs.existsSync(safePath)) {
            return res.status(404).json({ error: 'File not found' });
        }

        const userId = resolveUserId(req);
        console.log(`[ProxyRoute] Generating proxy for: ${safePath} (user: ${userId})`);

        // Pass the uploads-relative path to job
        const relativeVideoPath = path.relative(uploadsDir, safePath);
        
        const uniqueJobId = `proxy-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await videoQueue.add('generate-proxy', {
            filename: path.basename(safePath),
            userId,
            inputPath: relativeVideoPath,
            outputDir: `proxies/${userId}`
        }, {
            jobId: uniqueJobId,
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 }
        });

        res.json({
            jobId: job.id,
            status: 'queued',
            originalPath: relativeVideoPath
        });

    } catch (error) {
        console.error('[ProxyRoute] Error:', error);
        res.status(500).json({ error: 'Failed to enqueue proxy generation' });
    }
});

const storageConfig = require('../config/storage');

// ─────────────────────────────────────────────────────────────────────────────
// GCS retry helper
// Wraps a single GCS API call with up to `attempts` retries on transient
// network errors (socket hang up / ECONNRESET from Railway → GCS).
// Auth errors (401/403) and not-found (404) are rethrown immediately — retrying
// them wastes time and would mask real problems.
// ─────────────────────────────────────────────────────────────────────────────
async function gcsRetry(fn, label, attempts = 5) {
    let lastErr;
    for (let i = 1; i <= attempts; i++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            const code = err.code ?? err.response?.statusCode;
            if (code === 404 || code === 403 || code === 401) throw err; // deterministic — no point retrying
            if (i < attempts) {
                const delay = Math.min(250 * (2 ** (i - 1)), 4000);
                console.warn(`[proxy/gcs-media] ${label} attempt ${i}/${attempts} failed: ${err.message} — retrying in ${delay}ms`);
                await new Promise(r => setTimeout(r, delay));
            }
        }
    }
    throw lastErr;
}

// Buffer a bounded media range before sending headers. This lets us retry a
// transient GCS reset without handing the browser a truncated 206 response.
// The response is capped to 8 MiB; clients can request the following range.
const MAX_MEDIA_RANGE_BYTES = 8 * 1024 * 1024;
// Transient GCS range reads can fail after metadata has succeeded. A fifth
// bounded attempt gives short storage/network hiccups more time to recover
// before the browser receives a failed media response.
const MAX_RANGE_READ_ATTEMPTS = 5;

function parseMediaRange(header, size) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
    if (!match || !size) return null;
    let start;
    let end;
    if (match[1] === '') {
        const suffixLength = Number(match[2]);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
        start = Math.max(0, size - suffixLength);
        end = size - 1;
    } else {
        start = Number(match[1]);
        end = match[2] === '' ? size - 1 : Number(match[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || end < start) return null;
        end = Math.min(end, size - 1);
    }
    end = Math.min(end, start + MAX_MEDIA_RANGE_BYTES - 1, size - 1);
    return { start, end };
}

function readGcsRange(file, start, end, gcsPath, attempt = 1) {
    return new Promise((resolve, reject) => {
        const stream = file.createReadStream({ start, end });
        const chunks = [];
        let bytes = 0;
        stream.on('data', chunk => { chunks.push(chunk); bytes += chunk.length; });
        stream.on('end', () => {
            const expected = end - start + 1;
            if (bytes !== expected) {
                const err = new Error(`Incomplete GCS range for ${gcsPath}: expected ${expected} bytes, received ${bytes}`);
                err.code = 'ERR_GCS_INCOMPLETE_RANGE';
                if (attempt < MAX_RANGE_READ_ATTEMPTS) {
                    const delay = 250 * (2 ** (attempt - 1));
                    console.warn(`[proxy/gcs-media] Range read attempt ${attempt}/${MAX_RANGE_READ_ATTEMPTS} incomplete for ${gcsPath}: ${bytes}/${expected} bytes — retrying in ${delay}ms`);
                    return setTimeout(() => readGcsRange(file, start, end, gcsPath, attempt + 1).then(resolve, reject), delay);
                }
                return reject(err);
            }
            resolve(Buffer.concat(chunks, bytes));
        });
        stream.on('error', err => {
            stream.destroy();
            if (attempt >= MAX_RANGE_READ_ATTEMPTS) return reject(err);
            const delay = 250 * (2 ** (attempt - 1));
            console.warn(`[proxy/gcs-media] Range read attempt ${attempt}/${MAX_RANGE_READ_ATTEMPTS} failed for ${gcsPath}: ${err.message} — retrying in ${delay}ms`);
            setTimeout(() => readGcsRange(file, start, end, gcsPath, attempt + 1).then(resolve, reject), delay);
        });
    });
}

// ── In-memory segment cache ───────────────────────────────────────────────────
// Caches small GCS objects (HLS .ts segments, .m3u8 playlists) so seek-backs
// after playback.reload() are instant instead of re-fetching from GCS each time.
const _segCache   = new Map(); // gcsPath → { buf: Buffer, ts: number }
const SEG_TTL_MS  = 10 * 60 * 1000; // .ts segments expire after 10 min
const M3U8_TTL_MS = 30 * 1000;       // .m3u8 playlists expire after 30 s
const MAX_CACHE_BYTES = 5 * 1024 * 1024; // never cache objects > 5 MB
const MAX_CACHE_ENTRIES = 120;

function _cacheGet(key, ext) {
    const entry = _segCache.get(key);
    if (!entry) return null;
    const ttl = ext === '.m3u8' ? M3U8_TTL_MS : SEG_TTL_MS;
    if (Date.now() - entry.ts > ttl) { _segCache.delete(key); return null; }
    return entry.buf;
}

function _cachePut(key, buf) {
    if (buf.length > MAX_CACHE_BYTES) return;
    if (_segCache.size >= MAX_CACHE_ENTRIES) {
        _segCache.delete(_segCache.keys().next().value); // evict oldest (insertion order)
    }
    _segCache.set(key, { buf, ts: Date.now() });
}

/**
 * POST /api/proxy/upload
 * Accept multipart/form-data video upload and trigger proxy generation.
 *
 * Uses optionalAuth for the same reason as /generate above.
 * Swap to authenticateUser before going to production.
 */
router.post('/upload', uploadLimiter, authMiddleware, (req, res, next) => {
    upload.single('video')(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(413).json({ error: 'File too large. Maximum upload size is 2 GB.' });
            }
            return res.status(400).json({ error: `Upload error: ${err.message}` });
        }
        next();
    });
}, async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No video uploaded' });

        const userId = resolveUserId(req);
        const videoRelativePath = path.join('temp', req.file.filename);

        console.log(`[ProxyRoute] Upload received: ${videoRelativePath} (user: ${userId})`);

        // If using GCS, upload the raw file BEFORE enqueuing the proxy job so
        // the worker (which may be a separate Railway container) can always find
        // the source file in GCS when it picks up the job.
        let rawGcsPath = null;
        if (storageConfig.bucket && !storageConfig.useLocalStorage) {
            const safeFilename = req.file.filename
                .replace(/\s+/g, '_')
                .replace(/[^a-zA-Z0-9._-]/g, '');
            rawGcsPath = `raw/${userId}/${safeFilename}`;
            console.log(`[ProxyRoute] Uploading raw file to GCS: ${rawGcsPath}...`);
            try {
                await storageConfig.bucket.upload(req.file.path, { destination: rawGcsPath });
                console.log(`[ProxyRoute] Raw file uploaded to GCS: ${rawGcsPath}`);
            } catch (err) {
                console.error(`[ProxyRoute] GCS raw upload failed (will retry in worker):`, err.message);
                rawGcsPath = null; // don't lie to the worker if upload failed
            }
        }

        console.log(`[ProxyRoute] Enqueuing proxy generation...`);

        const job = await videoQueue.add('generate-proxy', {
            filename: req.file.filename,
            userId,
            inputPath: videoRelativePath,
            outputDir: `proxies/${userId}`
        }, {
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 }
        });

        res.json({
            jobId: job.id,
            status: 'queued',
            originalPath: videoRelativePath,
            gcsPath: rawGcsPath,
        });
    } catch (error) {
        console.error('[ProxyRoute Upload] Error:', error);
        res.status(500).json({ error: 'Failed to enqueue upload proxy generation' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// Direct to GCS Upload Routes
// ─────────────────────────────────────────────────────────────────────────────

/**
 * POST /api/proxy/upload-url
 * Generate a Resumable Session URL for direct-to-GCS browser uploads.
 */
router.post('/upload-url', directUploadLimiter, authMiddleware, async (req, res) => {
    try {
        const { filename, contentType } = req.body;
        if (!storageConfig.bucket || storageConfig.useLocalStorage) {
            return res.status(400).json({ error: 'GCS not configured' });
        }
        const userId = resolveUserId(req);
        
        // Use a timestamp to prevent filename collisions in GCS
        const safeFilename = path.basename(filename || 'video.mp4').replace(/[^a-zA-Z0-9.\-_]/g, '');
        const destPath = `raw/${userId}/${Date.now()}-${safeFilename}`;
        const file = storageConfig.bucket.file(destPath);
        
        const [sessionUrl] = await file.createResumableUpload({
            origin: req.headers.origin || '*',
            metadata: {
                contentType: contentType || 'application/octet-stream',
            }
        });
        
        res.json({ sessionUrl, destPath });
    } catch (err) {
        console.error('[ProxyRoute] upload-url error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/proxy/process-direct
 * Triggers the proxy generation job for a file that was just directly uploaded to GCS.
 */
router.post('/process-direct', directUploadLimiter, authMiddleware, async (req, res) => {
    try {
        const { destPath, originalFilename } = req.body;
        const userId = resolveUserId(req);
        
        if (!destPath || !destPath.startsWith(`raw/${userId}/`)) {
            return res.status(403).json({ error: 'Invalid destination path' });
        }

        console.log(`[ProxyRoute] Enqueuing proxy generation for direct upload: ${destPath}`);

        // The worker expects inputPath to be relative to 'uploads/'.
        // By passing 'temp/filename', it fails local fs checks and falls back to GCS download
        // using the job's filename (which we set exactly to the GCS basename).
        const filenameInGcs = path.basename(destPath);
        const pseudoInputPath = path.join('temp', filenameInGcs);

        const uniqueJobId = `proxy2-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await videoQueue.add('generate-proxy', {
            filename: filenameInGcs,
            userId,
            inputPath: pseudoInputPath,
            outputDir: `proxies/${userId}`
        }, {
            jobId: uniqueJobId,
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 }
        });

        res.json({
            jobId: job.id,
            status: 'queued',
            originalPath: pseudoInputPath
        });
    } catch (error) {
        console.error('[ProxyRoute Process Direct] Error:', error);
        res.status(500).json({ error: 'Failed to enqueue proxy generation' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/proxy/gcs-media/*
// Streams any GCS object (or local file) through the server.
// Avoids CORS and public-access issues — the server has credentials, clients don't.
// Works for both .m3u8 playlist files and .ts HLS segment files; relative segment
// URLs in a playlist resolve back to this route automatically.
// ─────────────────────────────────────────────────────────────────────────────
// ─────────────────────────────────────────────────────────────────────────────
// POST /api/proxy/media-session — sets the signed, HttpOnly media cookie that
// lets this browser stream the signed-in user's own files (a <video> element
// cannot send an Authorization header). DELETE clears it (sign-out).
// See services/mediaAccess.js.
// ─────────────────────────────────────────────────────────────────────────────
router.post('/media-session', authMiddleware, (req, res) => {
    const userId = resolveUserId(req);
    if (!userId) return res.status(401).json({ error: 'Sign in required' });
    try {
        const token = mediaAccess.issueToken(userId);
        res.setHeader('Set-Cookie', mediaAccess.cookieHeader(token, { secure: process.env.NODE_ENV === 'production' }));
        return res.json({ ok: true, expiresInS: mediaAccess.COOKIE_TTL_S });
    } catch (err) {
        console.error('[proxy/media-session] could not issue cookie:', err.message);
        return res.status(500).json({ error: 'Could not start a media session' });
    }
});

router.delete('/media-session', (req, res) => {
    res.setHeader('Set-Cookie', mediaAccess.clearCookieHeader({ secure: process.env.NODE_ENV === 'production' }));
    return res.json({ ok: true });
});

// Only the owner (media cookie) or a trusted server call (X-Worker-Secret)
// may read a user's file; shared library prefixes stay public.
router.get('/gcs-media/*', mediaAccess.requireMediaAccess(req => req.params[0]), async (req, res) => {
    const gcsPath = req.params[0];
    if (!gcsPath) return res.status(400).end();

    const storageConfig = require('../config/storage');
    const { bucket, useLocalStorage } = storageConfig;

    const CONTENT_TYPES = {
        '.m3u8': 'application/x-mpegURL',
        '.ts':   'video/MP2T',
        '.mp4':  'video/mp4',
        '.webm': 'video/webm',
        '.mov':  'video/quicktime',
        '.json': 'application/json',
        '.jpg':  'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png':  'image/png',
        '.webp': 'image/webp',
        '.gif':  'image/gif',
        '.zip':  'application/zip',
    };
    const ext = path.extname(gcsPath).toLowerCase();
    const contentType = CONTENT_TYPES[ext] || 'application/octet-stream';

    // ── Local storage fallback ────────────────────────────────────────────
    if (useLocalStorage || !bucket) {
        const localPath = safeResolve(gcsPath);
        if (!localPath || !fs.existsSync(localPath)) return res.status(404).end();
        return res.sendFile(localPath);
    }

    // ── GCS with in-memory cache for HLS segments ─────────────────────────
    // .ts segments and .m3u8 playlists are buffered on first fetch so that
    // repeat seeks (after playback.reload()) are served instantly from memory.
    const CACHEABLE_EXTS = new Set(['.ts', '.m3u8', '.json']);
    const cachedBuf = _cacheGet(gcsPath, ext);

    try {
        res.setHeader('Content-Type', contentType);
        // Private: a user's video must never sit in a shared cache. It used
        // to be "public, max-age=31536000" with ACAO *, readable by anyone.
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('Vary', 'Cookie');
        // Always advertise range support — required for video seeking in browsers
        // and to prevent HTTP/2 ERR_HTTP2_PROTOCOL_ERROR when the browser retries.
        res.setHeader('Accept-Ranges', 'bytes');

        // ── Cache hit ──────────────────────────────────────────────────────
        if (cachedBuf) {
            if (req.headers.range) {
                const fileSize = cachedBuf.length;
                const [startStr, endStr] = req.headers.range.replace(/bytes=/, '').split('-');
                const start = parseInt(startStr);
                const end = endStr ? parseInt(endStr) : fileSize - 1;
                res.status(206);
                res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
                res.setHeader('Content-Length', end - start + 1);
                return res.end(cachedBuf.slice(start, end + 1));
            }
            res.setHeader('Content-Length', cachedBuf.length);
            return res.end(cachedBuf);
        }

        // ── Cache miss: fetch from GCS ─────────────────────────────────────
        const file = bucket.file(gcsPath);

        // Single retried getMetadata() replaces the old exists() + getMetadata() two-call
        // pattern.  getMetadata() throws ApiError{code:404} when the object doesn't exist,
        // so we get not-found detection for free without an extra round-trip.
        // Retrying covers the "socket hang up" / ECONNRESET that Railway → GCS occasionally
        // produces on stale connection-pool sockets.
        let metadata;
        try {
            [metadata] = await gcsRetry(() => file.getMetadata(), 'getMetadata');
        } catch (metaErr) {
            const code = metaErr.code ?? metaErr.response?.statusCode;
            if (code === 404) return res.status(404).end();
            throw metaErr; // re-throw to outer catch for logging + 500
        }
        const fileSize = parseInt(metadata.size);

        if (req.headers.range) {
            try {
                const range = parseMediaRange(req.headers.range, fileSize);
                if (!range) {
                    res.setHeader('Content-Range', `bytes */${fileSize}`);
                    return res.status(416).end();
                }
                const { start, end } = range;
                const body = await readGcsRange(file, start, end, gcsPath);
                if (res.destroyed) return;
                res.status(206);
                res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
                res.setHeader('Content-Length', body.length);
                res.end(body);
            } catch (err) {
                if (res.destroyed || res.writableEnded) return;
                console.error('[proxy/gcs-media] Range stream error', gcsPath, ':', err.message);
                if (!res.headersSent) res.status(502).end();
            }
            return;
        }

        if (ext === '.json') {
            // Waveform peak files are small and already buffered for caching.
            // A transient GCS read-stream reset used to produce an immediate
            // 500 even after metadata had succeeded; retry the buffered read
            // before returning an error so peak URLs survive brief GCS blips.
            const readJson = (attempt = 1) => new Promise((resolve, reject) => {
                const chunks = [];
                const stream = file.createReadStream();
                let clientClosed = false;
                const onClose = () => {
                    clientClosed = true;
                    stream.destroy();
                };
                res.once('close', onClose);
                stream.on('data', chunk => chunks.push(chunk));
                stream.on('end', () => {
                    res.removeListener('close', onClose);
                    const buf = Buffer.concat(chunks);
                    _cachePut(gcsPath, buf);
                    if (!res.destroyed) {
                        res.setHeader('Content-Length', buf.length);
                        res.end(buf);
                    }
                    resolve();
                });
                stream.on('error', err => {
                    res.removeListener('close', onClose);
                    if (clientClosed || res.destroyed) return resolve();
                    if (attempt < 3) {
                        console.warn(`[proxy/gcs-media] JSON read attempt ${attempt}/3 failed for ${gcsPath}: ${err.message} — retrying in ${250 * attempt}ms`);
                        return setTimeout(() => readJson(attempt + 1).then(resolve, reject), 250 * attempt);
                    }
                    reject(err);
                });
            });
            try {
                await readJson();
            } catch (err) {
                console.error('[proxy/gcs-media] JSON stream error', gcsPath, ':', err.message);
                if (!res.destroyed && !res.writableEnded) res.status(502).end();
            }
        } else if (CACHEABLE_EXTS.has(ext)) {
            // Buffer the whole object so it can be cached for future seeks
            const chunks = [];
            const stream = file.createReadStream();
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('end', () => {
                const buf = Buffer.concat(chunks);
                _cachePut(gcsPath, buf);
                res.setHeader('Content-Length', buf.length);
                res.end(buf);
            });
            stream.on('error', (err) => {
                console.error('[proxy/gcs-media] Stream error', gcsPath, ':', err.message);
                if (!res.headersSent) res.status(500).end();
            });
        } else {
            // Large video files (mp4/mov/webm) — stream directly with Content-Length.
            // Without Content-Length Railway's HTTP/2 proxy returns ERR_HTTP2_PROTOCOL_ERROR
            // because it can't frame the response correctly over a multiplexed connection.
            res.setHeader('Content-Length', fileSize);
            const stream = file.createReadStream();
            let clientClosed = false;
            const onClose = () => {
                clientClosed = true;
                stream.destroy();
            };
            res.once('close', onClose);
            stream.on('error', (err) => {
                res.removeListener('close', onClose);
                if (clientClosed || res.destroyed) return;
                console.error('[proxy/gcs-media] Video stream error', gcsPath, ':', err.message);
                // Same fix as the range-request branch above: Content-Length is
                // already set and piping may have started, so headersSent is
                // true by the time a mid-stream GCS hiccup fires. The old
                // `if (!res.headersSent)` guard then does nothing and leaves
                // the socket dangling until Railway's edge times it out and
                // synthesises a 502/ERR_HTTP2_PROTOCOL_ERROR — always end it.
                if (!res.headersSent) res.status(500).end();
                else res.destroy();
            });
            stream.on('end', () => {
                res.removeListener('close', onClose);
            });
            stream.pipe(res);
        }
    } catch (err) {
        console.error('[proxy/gcs-media] Error streaming', gcsPath, ':', err.message);
        if (!res.headersSent) res.status(500).end();
    }
});

module.exports = router;
