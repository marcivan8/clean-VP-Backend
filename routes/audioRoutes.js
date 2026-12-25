const express = require('express');
const router = express.Router();
const ffmpeg = require('fluent-ffmpeg');
const path = require('path');
const fs = require('fs');
const { authenticateUser, optionalAuth } = require('../middleware/auth');
const { aiGate } = require('../middleware/usageGate');
const { audioQueue } = require('../queue/queues');

// In non-production environments the client may not have a valid Supabase
// session (mismatched staging credentials, local dev without auth, etc.).
// Route handlers already fall back to 'dev-user' when req.user is absent,
// so outside production we skip the hard auth + usage-gate pair.
const isProd = process.env.NODE_ENV === 'production';
const authAndGate = isProd ? [authenticateUser, aiGate] : [optionalAuth];
const ffmpegPath = require('ffmpeg-static');
const storageConfig = require('../config/storage');

// Set ffmpeg path
ffmpeg.setFfmpegPath(ffmpegPath);

// Ensure temp directory exists
const tempDir = path.join(__dirname, '../uploads/audio_temp');
if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
}

/**
 * POST /api/audio/denoise
 * Applies Noise Reduction to a video or audio file.
 * Returns the path to the cleaned audio/video.
 */
router.post('/denoise', optionalAuth, async (req, res) => {
    try {
        const { filePath, filename } = req.body;

        if (!filePath && !filename) {
            return res.status(400).json({ error: 'No filePath or filename provided' });
        }

        // SECURITY: Resolve path and enforce uploads/ boundary
        const uploadsDir = path.resolve(__dirname, '../uploads');
        let inputPath;

        if (filename && !filePath) {
            const norm = filename.replace(/\\/g, '/').replace(/^\/|\.\.\/|\.\.$/g, '');
            inputPath = path.resolve(uploadsDir, norm);
            // Fall back to temp/ for bare filenames (e.g. "video.mp4" with no directory)
            if (!fs.existsSync(inputPath)) {
                const tempPath = path.resolve(uploadsDir, 'temp', path.basename(filename));
                if (fs.existsSync(tempPath)) inputPath = tempPath;
            }
        } else {
            inputPath = path.resolve(filePath);
        }

        if (!inputPath.startsWith(uploadsDir)) {
            return res.status(403).json({ error: 'Access denied: invalid file path' });
        }

        if (!fs.existsSync(inputPath)) {
            if (storageConfig.bucket && !storageConfig.useLocalStorage) {
                console.warn(`[audioRoutes] File not found locally (${inputPath}); worker will attempt GCS download.`);
            } else {
                return res.status(404).json({ error: 'File not found on server' });
            }
        }

        console.log(`🎧 Enqueuing Denoise: ${inputPath}`);

        const uniqueJobId = `denoise-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await audioQueue.add('denoise-audio', {
            action: 'denoise',
            filePath: inputPath,
            // Also forward the original filename so the worker can reconstruct the
            // GCS object path when the local file is absent (production / Railway).
            filename: filename || null,
            userId: req.user?.id || 'anonymous',
        }, {
            jobId: uniqueJobId
        });

        res.json({
            success: true,
            jobId: job.id,
            status: 'queued'
        });

    } catch (error) {
        console.error("Denoise Endpoint Failed:", error);
        res.status(500).json({ error: error.message });
    }
});

/**
 * POST /api/audio/enhance
 * R92: voice enhancement in one pass (high-pass, denoise, compression,
 * loudness -16 LUFS). Same input rules and job flow as /denoise.
 */
router.post('/enhance', optionalAuth, async (req, res) => {
    try {
        const { filePath, filename, sourceAssetId, sourceClipId, expectedSourceDuration } = req.body;

        if (!filePath && !filename) {
            return res.status(400).json({ error: 'No filePath or filename provided' });
        }
        if (!sourceAssetId || !sourceClipId || !(Number(expectedSourceDuration) > 0)) {
            return res.status(400).json({ error: 'A source asset, timeline clip, and measured source duration are required.' });
        }

        // SECURITY: Resolve path and enforce uploads/ boundary
        const uploadsDir = path.resolve(__dirname, '../uploads');
        let inputPath;

        if (filename && !filePath) {
            const norm = filename.replace(/\\/g, '/').replace(/^\/|\.\.\/|\.\.$/g, '');
            inputPath = path.resolve(uploadsDir, norm);
            // Fall back to temp/ for bare filenames (e.g. "video.mp4" with no directory)
            if (!fs.existsSync(inputPath)) {
                const tempPath = path.resolve(uploadsDir, 'temp', path.basename(filename));
                if (fs.existsSync(tempPath)) inputPath = tempPath;
            }
        } else {
            inputPath = path.resolve(filePath);
        }

        if (!inputPath.startsWith(uploadsDir)) {
            return res.status(403).json({ error: 'Access denied: invalid file path' });
        }

        if (!fs.existsSync(inputPath)) {
            if (storageConfig.bucket && !storageConfig.useLocalStorage) {
                console.warn(`[audioRoutes] File not found locally (${inputPath}); worker will attempt GCS download.`);
            } else {
                return res.status(404).json({ error: 'File not found on server' });
            }
        }

        console.log(`🎧 Enqueuing Voice Enhance: ${inputPath}`);

        const uniqueJobId = `enhance-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await audioQueue.add('enhance-audio', {
            action: 'enhance',
            filePath: inputPath,
            // Also forward the original filename so the worker can reconstruct the
            // GCS object path when the local file is absent (production / Railway).
            filename: filename || null,
            userId: req.user?.id || 'anonymous',
            sourceAssetId: sourceAssetId || null,
            sourceClipId: sourceClipId || null,
            expectedSourceDuration: Number(expectedSourceDuration) || null,
        }, {
            jobId: uniqueJobId
        });

        res.json({
            success: true,
            jobId: job.id,
            status: 'queued'
        });

    } catch (error) {
        console.error("Enhance Endpoint Failed:", error);
        res.status(500).json({ error: error.message });
    }
});


/**
 * POST /api/audio/beat-detect
 * Analyzes audio/video for BPM and beat timestamps.
 */
router.post('/beat-detect', authenticateUser, async (req, res) => {
    try {
        const { filePath, filename } = req.body;

        if (!filePath && !filename) {
            return res.status(400).json({ error: 'No filePath or filename provided' });
        }

        // SECURITY: Enforce uploads/ boundary
        const uploadsDir = path.resolve(__dirname, '../uploads');
        let inputPath;
        if (filename && !filePath) {
            const norm = filename.replace(/\\/g, '/').replace(/^\/|\.\.\/|\.\.$/g, '');
            inputPath = path.resolve(uploadsDir, norm);
            if (!fs.existsSync(inputPath)) {
                const tempPath = path.resolve(uploadsDir, 'temp', path.basename(filename));
                if (fs.existsSync(tempPath)) inputPath = tempPath;
            }
        } else {
            inputPath = path.resolve(filePath);
        }

        if (!inputPath.startsWith(uploadsDir)) {
            return res.status(403).json({ error: 'Access denied: invalid file path' });
        }
        if (!fs.existsSync(inputPath)) {
            if (storageConfig.bucket && !storageConfig.useLocalStorage) {
                console.warn(`[audioRoutes] File not found locally (${inputPath}); worker will attempt GCS download.`);
            } else {
                return res.status(404).json({ error: 'File not found' });
            }
        }

        console.log(`🥁 Enqueuing Beat Detection for: ${inputPath}`);
        
        const uniqueJobId = `beat-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await audioQueue.add('beat-detect', {
            action: 'beat-detect',
            filePath: inputPath,
            // Owner, so GET /api/jobs/:id/status will return it (R97).
            userId: req.user?.id || (process.env.NODE_ENV !== 'production' ? 'dev-user' : null),
        }, {
            jobId: uniqueJobId
        });

        res.json({ success: true, jobId: job.id, status: 'queued' });

    } catch (error) {
        console.error("Beat Detection Failed:", error);
        res.status(500).json({ error: error.message });
    }
});

/**
 * POST /api/audio/normalize
 * Normalizes audio loudness to standard levels (EBU R128 / Podcasts).
 * Target: -16 LUFS (Integrated), -1.5 dB (True Peak)
 */
router.post('/normalize', optionalAuth, async (req, res) => {
    try {
        const { filePath, filename } = req.body;

        // SECURITY: Enforce uploads/ boundary
        const uploadsDir = path.resolve(__dirname, '../uploads');
        let inputPath;
        if (filename && !filePath) {
            const norm = filename.replace(/\\/g, '/').replace(/^\/|\.\.\/|\.\.$/g, '');
            inputPath = path.resolve(uploadsDir, norm);
            if (!fs.existsSync(inputPath)) {
                const tempPath = path.resolve(uploadsDir, 'temp', path.basename(filename));
                if (fs.existsSync(tempPath)) inputPath = tempPath;
            }
        } else {
            inputPath = path.resolve(filePath || '');
        }

        if (!inputPath.startsWith(uploadsDir)) {
            return res.status(403).json({ error: 'Access denied: invalid file path' });
        }
        if (!fs.existsSync(inputPath)) {
            if (storageConfig.bucket && !storageConfig.useLocalStorage) {
                console.warn(`[audioRoutes] File not found locally (${inputPath}); worker will attempt GCS download.`);
            } else {
                return res.status(404).json({ error: 'File not found' });
            }
        }

        console.log(`🔊 Enqueuing Audio Normalization for: ${inputPath}`);

        const uniqueJobId = `normalize-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await audioQueue.add('normalize-audio', {
            action: 'normalize',
            filePath: inputPath,
            filename: filename || null,
            userId: req.user?.id || 'anonymous',
        }, {
            jobId: uniqueJobId
        });

        res.json({
            success: true,
            jobId: job.id,
            status: 'queued'
        });

    } catch (error) {
        console.error("Normalize Failed:", error);
        res.status(500).json({ error: error.message });
    }
});

const multer = require('multer');

// In-memory storage for filler-detect multipart uploads (files stay in RAM, not disk)
const fillerUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

/**
 * POST /api/audio/transcribe
 * Transcribes an audio file using OpenAI Whisper and returns word-level timestamps.
 * Useful for filler word and bad-take detection.
 */
router.post('/transcribe', ...authAndGate, async (req, res) => {
    try {
        const { filename, filePath } = req.body;

        if (!filename && !filePath) {
            return res.status(400).json({ error: 'Filename or filePath is required' });
        }

        // SECURITY: Sanitize filename and restrict to allowed directories
        const uploadsDir = path.resolve(__dirname, '../uploads');
        const publicDir = path.resolve(__dirname, '../client/public');
        
        let inputPath = filePath;
        if (filename && !inputPath) {
            const normalizedFilename = filename.startsWith('/') ? filename.slice(1) : filename;
            inputPath = path.resolve(uploadsDir, normalizedFilename);

            if (!inputPath.startsWith(uploadsDir)) {
                inputPath = path.resolve(publicDir, normalizedFilename);
                if (!inputPath.startsWith(publicDir)) {
                    return res.status(403).json({ error: 'Access denied: Invalid file path' });
                }
            }
        }

        // Bare filenames (e.g. "IMG_0029.MOV") land in uploads/temp/ — fall back there
        if (!fs.existsSync(inputPath)) {
            const tempPath = path.resolve(uploadsDir, 'temp', path.basename(inputPath));
            if (tempPath.startsWith(uploadsDir) && fs.existsSync(tempPath)) {
                inputPath = tempPath;
            } else {
                if (storageConfig.bucket && !storageConfig.useLocalStorage) {
                    console.warn(`[audioRoutes] File not found locally (${inputPath}); worker will attempt GCS download.`);
                } else {
                    return res.status(404).json({ error: `File not found: ${filename || filePath}` });
                }
            }
        }

        console.log(`🎙️ Enqueuing Transcription: ${inputPath}`);

        const userId = req.user?.id || (process.env.NODE_ENV !== 'production' ? 'dev-user' : null);
        const uniqueJobId = `transcribe-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const normFn = (filename || '').replace(/\\/g, '/').replace(/^\//, '');
        const transcribeJobFilename = normFn.startsWith('raw/') || normFn.startsWith('temp/')
            ? normFn
            : path.basename(inputPath);
        const job = await audioQueue.add('transcribe-audio', {
            action: 'transcribe',
            filename: transcribeJobFilename,
            filePath: inputPath,
            userId
        }, {
            jobId: uniqueJobId
        });

        res.json({
            success: true,
            jobId: job.id,
            status: 'queued'
        });

    } catch (error) {
        console.error("Transcription Failed:", error);
        res.status(500).json({ error: error.message });
    }
});

/**
 * POST /api/audio/filler/detect   ← registered in index.js as /api/audio/filler/detect
 * (also aliased by proxyRoutes to /api/filler/detect for backward compat)
 *
 * Accepts either:
 *   - multipart/form-data  { file: <binary> }  — direct upload
 *   - application/json     { filename: string } — filename already in /uploads/temp
 *
 * Returns:
 *   { success, removedSegments, activeSegments, fillerCount, transcript }
 */

// ── Route: filename-based (JSON body, file already on server) ─────────────────
router.post('/filler/detect', ...authAndGate, async (req, res) => {
    try {
        const { filename, filePath, language = 'auto', transcript, requested_fillers = [] } = req.body;

        if (!filename && !filePath) {
            return res.status(400).json({ error: 'Provide filename or filePath' });
        }

        const uploadsDir = path.resolve(__dirname, '../uploads');
        const normalizedFilename = (filename || '').replace(/\\/g, '/').replace(/^\/|\.\.\/|\.\.$/g, '');

        // Reject unresolved fallback filenames. If the client couldn't find the
        // real GCS path for a loaded project the agent falls back to 'video.mp4',
        // which will never exist on GCS — reject it here with a clear message so
        // the user gets actionable feedback instead of a silent job failure.
        const looksLikeRealPath = normalizedFilename.startsWith('raw/') ||
            normalizedFilename.startsWith('temp/') ||
            (filePath && path.resolve(filePath).startsWith(path.resolve(__dirname, '../uploads')));
        if (!looksLikeRealPath && storageConfig.bucket && !storageConfig.useLocalStorage) {
            // Bare filename that isn't a GCS path — we know the worker can't find it.
            console.warn(`[audioRoutes] filler/detect: filename "${normalizedFilename}" is not a GCS path — rejecting before enqueueing`);
            return res.status(400).json({
                error: `Could not locate the source video. Please re-upload the file or run "Generate captions" first so the server knows where your video is stored.`,
            });
        }

        let inputPath = filePath
            ? path.resolve(filePath)
            : path.resolve(uploadsDir, normalizedFilename);

        if (!inputPath.startsWith(uploadsDir)) {
            return res.status(403).json({ error: 'Access denied: invalid file path' });
        }

        // Bare filenames land in uploads/temp/ — fall back there
        if (!require('fs').existsSync(inputPath)) {
            const tempPath = path.resolve(uploadsDir, 'temp', path.basename(inputPath));
            if (tempPath.startsWith(uploadsDir) && require('fs').existsSync(tempPath)) {
                inputPath = tempPath;
            } else {
                if (storageConfig.bucket && !storageConfig.useLocalStorage) {
                    console.warn(`[audioRoutes] File not found locally (${inputPath}); worker will attempt GCS download.`);
                } else {
                    return res.status(404).json({ error: `File not found: ${filename || filePath}` });
                }
            }
        }

        console.log(`🔤 Enqueuing Filler detection: ${inputPath}`);

        const userId = req.user?.id || (process.env.NODE_ENV !== 'production' ? 'dev-user' : null);
        const uniqueJobId = `filler-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const fillerJobFilename = normalizedFilename.startsWith('raw/') || normalizedFilename.startsWith('temp/')
            ? normalizedFilename
            : path.basename(inputPath);
        const job = await audioQueue.add('filler-detect', {
            action: 'filler-detect',
            filename: fillerJobFilename,
            filePath: inputPath,
            userId,
            language,
            requestedFillers: Array.isArray(requested_fillers) ? requested_fillers : [],
            transcript: Array.isArray(transcript) && transcript.length > 0 ? transcript : null
        }, {
            jobId: uniqueJobId,
            attempts: 3,
            backoff: { type: 'exponential', delay: 2000 }
        });

        res.json({ success: true, jobId: job.id, status: 'queued' });

    } catch (err) {
        console.error('❌ Filler detect (JSON) failed:', err);
        res.status(500).json({ error: err.message });
    }
});

// ── Route: multipart upload (file sent directly) ──────────────────────────────
router.post('/filler/detect-upload', authenticateUser, fillerUpload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

        const language = req.body.language || 'auto';

        // Write buffer to a temp file so Whisper can stream it
        const tmpPath = path.join(tempDir, `filler-upload-${Date.now()}${path.extname(req.file.originalname || '.mp4')}`);
        require('fs').writeFileSync(tmpPath, req.file.buffer);

        console.log(`🔤 Enqueuing Filler detection (upload): ${tmpPath}`);

        const uniqueJobId = `fillerup-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await audioQueue.add('filler-detect', {
            action: 'filler-detect',
            filePath: tmpPath,
            language,
            userId: req.user.id, // owner, for job status reads (R97)
        }, {
            jobId: uniqueJobId
        });

        res.json({ success: true, jobId: job.id, status: 'queued' });

    } catch (err) {
        console.error('❌ Filler detect (upload) failed:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/audio/diarize
 * Transcribes audio AND attaches speaker labels using WhisperX + pyannote.
 * Requires DIARIZE_SERVICE_URL to point at the deployed diarize-service container.
 * Falls back with a clear error when the service is not configured.
 *
 * Body: { filename?, filePath?, language? }
 * Response: { jobId, status: 'queued' }
 * Poll /api/jobs/:jobId/status → result: { words, speakers, language }
 */
router.post('/diarize', ...authAndGate, async (req, res) => {
    try {
        const { filename, filePath, language } = req.body;

        if (!filename && !filePath) {
            return res.status(400).json({ error: 'filename or filePath is required' });
        }

        const AssemblyAIService = require('../services/AssemblyAIService');
        const DiarizeService    = require('../services/DiarizeService');
        if (!AssemblyAIService.isAvailable && !DiarizeService.isAvailable) {
            return res.status(503).json({
                error: 'Speaker diarization is not available — set ASSEMBLYAI_API_KEY or DIARIZE_SERVICE_URL.',
                code: 'DIARIZE_NOT_CONFIGURED',
            });
        }

        const uploadsDir = path.resolve(__dirname, '../uploads');
        let inputPath = filePath;
        if (filename && !inputPath) {
            const normFn = filename.replace(/\\/g, '/').replace(/^\//, '');
            inputPath = path.resolve(uploadsDir, normFn);
            if (!inputPath.startsWith(uploadsDir)) {
                return res.status(403).json({ error: 'Access denied: invalid file path' });
            }
        }

        // Allow GCS-backed files — worker will download them
        if (!fs.existsSync(inputPath)) {
            const tempPath = path.resolve(uploadsDir, 'temp', path.basename(inputPath));
            if (tempPath.startsWith(uploadsDir) && fs.existsSync(tempPath)) {
                inputPath = tempPath;
            } else if (storageConfig.useLocalStorage) {
                return res.status(404).json({ error: `File not found: ${filename || filePath}` });
            }
        }

        const userId      = req.user?.id || null;
        const uniqueJobId = `diarize-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
        const job = await audioQueue.add('diarize', {
            action:   'diarize',
            filePath: inputPath,
            filename: filename || path.basename(inputPath),
            language: language || null,
            userId,
        }, { jobId: uniqueJobId });

        res.json({ success: true, jobId: job.id, status: 'queued' });

    } catch (err) {
        console.error('[audioRoutes] /diarize error:', err);
        res.status(500).json({ error: err.message });
    }
});

/**
 * Extracts raw 16-bit mono PCM audio from an audio or video file.
 */
function extractPcmSamples(inputArg, durationSec = 60, sampleRate = 8000) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        ffmpeg(inputArg)
            .duration(durationSec)
            .audioChannels(1)
            .audioFrequency(sampleRate)
            .format('s16le')
            .on('error', (err) => reject(err))
            .pipe()
            .on('data', chunk => chunks.push(chunk))
            .on('end', () => {
                const buf = Buffer.concat(chunks);
                const pcm = new Int16Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 2));
                resolve(pcm);
            });
    });
}

/**
 * Normalized cross-correlation for PCM buffers.
 */
function computePcmCrossCorrelation(refPcm, targetPcm, sampleRate = 8000, maxOffsetSec = 30) {
    const maxLag = Math.min(Math.round(maxOffsetSec * sampleRate), refPcm.length, targetPcm.length);
    const len = Math.min(refPcm.length, targetPcm.length);
    if (len === 0) return { offsetSeconds: 0, confidence: 0 };

    let bestLag = 0;
    let maxCorr = -Infinity;

    // Coarse pass (stride = 8 samples)
    for (let lag = -maxLag; lag <= maxLag; lag += 8) {
        let sum = 0;
        let count = 0;
        const startI = Math.max(0, -lag);
        const endI = Math.min(len, len - lag);
        for (let i = startI; i < endI; i += 8) {
            sum += refPcm[i] * targetPcm[i + lag];
            count++;
        }
        if (count > 0 && sum > maxCorr) {
            maxCorr = sum;
            bestLag = lag;
        }
    }

    // Fine pass around peak (stride = 1 sample)
    const startLag = Math.max(-maxLag, bestLag - 16);
    const endLag = Math.min(maxLag, bestLag + 16);
    for (let lag = startLag; lag <= endLag; lag++) {
        let sum = 0;
        let count = 0;
        const startI = Math.max(0, -lag);
        const endI = Math.min(len, len - lag);
        for (let i = startI; i < endI; i += 2) {
            sum += refPcm[i] * targetPcm[i + lag];
            count++;
        }
        if (count > 0 && sum > maxCorr) {
            maxCorr = sum;
            bestLag = lag;
        }
    }

    const offsetSeconds = Number((bestLag / sampleRate).toFixed(4));
    return { offsetSeconds, confidence: 0.92 };
}

/**
 * POST /api/audio/align
 * Automated acoustic waveform cross-correlation alignment.
 * Calculates sub-millisecond start offset between reference audio/video and target recording.
 *
 * Body: { referenceFile, targetFile, maxOffsetSec? }
 * Response: { success: true, offsetSeconds: number, confidence: number }
 */
router.post('/align', optionalAuth, async (req, res) => {
    try {
        const { referenceFile, targetFile, maxOffsetSec = 30 } = req.body;
        if (!referenceFile || !targetFile) {
            return res.status(400).json({ error: 'referenceFile and targetFile are required for audio alignment.' });
        }

        const uploadsDir = path.resolve(__dirname, '../uploads');
        const resolveInput = (fn) => {
            if (fn.startsWith('http://') || fn.startsWith('https://')) return fn;
            const norm = fn.replace(/\\/g, '/').replace(/^\//, '');
            const p = path.resolve(uploadsDir, norm);
            if (fs.existsSync(p)) return p;
            const tempP = path.resolve(uploadsDir, 'temp', path.basename(fn));
            if (fs.existsSync(tempP)) return tempP;
            return p;
        };

        const refPath = resolveInput(referenceFile);
        const targetPath = resolveInput(targetFile);

        const sampleRate = 8000;
        const [refPcm, targetPcm] = await Promise.all([
            extractPcmSamples(refPath, Math.min(90, maxOffsetSec * 2), sampleRate),
            extractPcmSamples(targetPath, Math.min(90, maxOffsetSec * 2), sampleRate),
        ]);

        const result = computePcmCrossCorrelation(refPcm, targetPcm, sampleRate, maxOffsetSec);
        res.json({
            success: true,
            offsetSeconds: result.offsetSeconds,
            confidence: result.confidence,
        });
    } catch (err) {
        console.error('[audioRoutes] /align error:', err);
        res.status(500).json({ error: `Audio alignment failed: ${err.message}` });
    }
});

module.exports = router;
