const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const { authenticateUser, optionalAuth } = require('../middleware/auth');
const { exportQueue } = require('../queue/queues');
const { connection } = require('../queue/connection');
const { claimExportJobLock, releaseExportJobLock } = require('../services/exportJobLock');


// ============================================================================
// PLATFORM PRESETS
// ============================================================================

const PLATFORM_PRESETS = {
    tiktok: {
        label: 'TikTok',
        width: 1080, height: 1920,
        aspectRatio: '9:16',
        fps: 30,
        bitrate: '6000k',
        audioBitrate: '128k',
        maxDuration: 60,
        codec: 'libx264',
        profile: 'high',
        level: '4.0'
    },
    youtube: {
        label: 'YouTube',
        width: 1920, height: 1080,
        aspectRatio: '16:9',
        fps: 30,
        bitrate: '8000k',
        audioBitrate: '192k',
        maxDuration: null,
        codec: 'libx264',
        profile: 'high',
        level: '4.2'
    },
    reels: {
        label: 'Instagram Reels',
        width: 1080, height: 1920,
        aspectRatio: '9:16',
        fps: 30,
        bitrate: '5500k',
        audioBitrate: '128k',
        maxDuration: 90,
        codec: 'libx264',
        profile: 'high',
        level: '4.0'
    },
    shorts: {
        label: 'YouTube Shorts',
        width: 1080, height: 1920,
        aspectRatio: '9:16',
        fps: 60,
        bitrate: '6000k',
        audioBitrate: '192k',
        maxDuration: 60,
        codec: 'libx264',
        profile: 'high',
        level: '4.1'
    },
    custom: null  // Use user-provided settings
};

// ============================================================================
// RESOLUTION PRESETS
// ============================================================================

const RESOLUTION_PRESETS = {
    '720p':  { width: 1280, height: 720,  bitrate: '4000k' },
    '1080p': { width: 1920, height: 1080, bitrate: '8000k' },
    '2k':    { width: 2560, height: 1440, bitrate: '16000k' },
    '4k':    { width: 3840, height: 2160, bitrate: '35000k' }
};

// ============================================================================
// HELPERS
// ============================================================================

function buildScaleFilter(width, height) {
    return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
}

// ============================================================================
// POST /render — Enqueue export job and return immediately
// ============================================================================

const authMiddleware = process.env.NODE_ENV === 'production' ? authenticateUser : optionalAuth;

// Render-worker progress is server-to-server only. Browser callers must not
// be able to advance another user's export job.
router.post('/worker-progress', async (req, res) => {
    const secret = process.env.WORKER_SECRET;
    const supplied = req.headers.authorization || req.headers['x-worker-secret'];
    if (!secret || supplied !== secret) return res.status(401).json({ error: 'Unauthorized worker request' });
    const jobId = String(req.body?.jobId || '');
    const progress = Number(req.body?.progress);
    if (!jobId || !Number.isFinite(progress)) return res.status(400).json({ error: 'jobId and progress are required' });
    const job = await exportQueue.getJob(jobId);
    if (!job) return res.status(404).json({ error: 'Export job not found' });
    // The Revideo pass occupies the real 82–89% window. Keep this monotonic
    // in case renderer workers report out of order.
    const measured = 82 + Math.round(Math.max(0, Math.min(1, progress)) * 7);
    const current = typeof job.progress === 'number' ? job.progress : 82;
    await job.updateProgress(Math.max(current, Math.min(89, measured)));
    res.json({ ok: true });
});

router.post('/', authMiddleware, async (req, res) => {
    try {
        const { timeline, settings = {} } = req.body;

        if (!timeline || !timeline.tracks) {
            return res.status(400).json({ error: 'Invalid timeline data' });
        }

        const hasVideoClips = timeline.tracks.some(t =>
            (t.type === 'video' || t.type === 'image') && t.clips?.length > 0
        );
        if (!hasVideoClips) {
            return res.status(400).json({ error: 'No video or image clips found in timeline' });
        }

        // Build assetId→asset map from the assets array the client sends.
        // The worker needs this to recover source URLs for segment clips.
        const sentAssets = Array.isArray(timeline.assets) ? timeline.assets : [];
        const assetMap = {};
        sentAssets.forEach(a => { if (a.id) assetMap[a.id] = a; });

        const userId = req.user ? req.user.id : 'anonymous';
        const uniqueJobId = `export-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const projectId = typeof settings.projectId === 'string' && settings.projectId.trim()
            ? settings.projectId.trim()
            : null;
        // A project is the natural export lock. For unsaved projects, derive a
        // stable scope from source placements so rapid duplicate requests for
        // the same timeline still share one lock without blocking unrelated
        // timelines owned by the same account.
        const timelineIdentity = projectId || JSON.stringify({
            duration: Number(timeline.duration) || 0,
            clips: timeline.tracks.flatMap(track => (track.clips || []).map(clip => ({
                assetId: clip.assetId || null,
                clipId: clip.id || null,
                start: Number(clip.start) || 0,
                offset: Number(clip.offset) || 0,
                duration: Number(clip.duration) || 0,
            }))),
        });
        const lockKey = `export:active:${crypto.createHash('sha256').update(`${userId}:${timelineIdentity}`).digest('hex')}`;
        const lock = await claimExportJobLock({ redis: connection, queue: exportQueue, key: lockKey, jobId: uniqueJobId });
        if (!lock.acquired) {
            if (lock.jobId) return res.json({ jobId: lock.jobId, deduplicated: true, message: 'This project is already exporting.' });
            return res.status(409).json({ error: 'An export for this project is already starting.', code: 'EXPORT_ALREADY_RUNNING' });
        }

        let job;
        try {
            job = await exportQueue.add('render', {
                timeline,
                settings,
                userId,
                assetMap,
                projectId,
                exportLockKey: lockKey,
            }, { jobId: uniqueJobId });
        } catch (error) {
            await releaseExportJobLock(connection, lockKey, uniqueJobId).catch(() => {});
            throw error;
        }

        console.log(`🎬 Export job ${job.id} queued`);

        res.json({ jobId: job.id, deduplicated: false });

    } catch (error) {
        console.error('❌ Export enqueue failed:', error);
        res.status(500).json({ error: error.message });
    }
});

// ============================================================================
// GET /presets — Return platform and resolution presets for the frontend
// ============================================================================

router.get('/presets', (req, res) => {
    res.json({
        platforms: Object.entries(PLATFORM_PRESETS)
            .filter(([k, v]) => v !== null)
            .map(([key, preset]) => ({
                id: key,
                label: preset.label,
                aspectRatio: preset.aspectRatio,
                resolution: `${preset.width}x${preset.height}`,
                fps: preset.fps,
                maxDuration: preset.maxDuration
            })),
        resolutions: Object.entries(RESOLUTION_PRESETS).map(([key, preset]) => ({
            id: key,
            label: key.toUpperCase(),
            width: preset.width,
            height: preset.height,
            bitrate: preset.bitrate
        }))
    });
});

module.exports = router;
