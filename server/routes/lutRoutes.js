'use strict';

/**
 * server/routes/lutRoutes.js
 *
 * LUT Engine API routes.
 *
 * Routes:
 *   GET  /api/luts                  — list all active LUTs (public)
 *   GET  /api/luts/:id              — get single LUT by UUID (public)
 *   GET  /api/luts/:id/preview      — get CSS filter string for preview (public)
 *   POST /api/luts/search           — search LUTs by profile / intent (public)
 *   POST /api/luts/recommend        — context-aware LUT recommendations (auth)
 *   POST /api/luts/upload           — upload a custom .cube LUT (auth)
 *                                     Storage path: luts/{userId}/custom/{assetId}.cube
 *                                     IMPORTANT: userId is always embedded in the path
 *                                     so no user can access another's LUT via a crafted URL.
 */

const express  = require('express');
const router   = express.Router();
const multer   = require('multer');
const path     = require('path');

const { authenticateUser, optionalAuth } = require('../../middleware/auth.js');
const { lutService }           = require('../lut-engine/library/LUTService.js');
const { recommendationEngine } = require('../audio-engine/recommendations/RecommendationEngine.js');
const { QueryParser }          = require('../audio-engine/search/QueryParser.js');
const { AssetType }            = require('../audio-engine/types.js');
const { userLutOwner, canUseLut, createUserLut, listUserLuts, readCube } = require('../lut-engine/library/userLuts.js');

// Multer: memory storage — the file is checked, then written to storage
const upload = multer({
    storage: multer.memoryStorage(),
    limits:  { fileSize: 10 * 1024 * 1024 }, // a 65-point .cube is about 8 MB
    fileFilter: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.cube') return cb(null, true);
        cb(new Error('Only .cube LUT files are accepted'));
    },
});

// TODO: apply apiLimiter (general rate limiter) to all LUT routes

const qp = new QueryParser();

// ── GET /api/luts ─────────────────────────────────────────────────────────────
router.get('/', optionalAuth, async (req, res) => {
    const limit         = Math.min(parseInt(req.query.limit, 10) || 20, 50);
    const cinematicOnly = req.query.cinematic === 'true';
    const category      = req.query.category || null;

    try {
        const luts = await lutService.listLUTs({ limit, cinematicOnly, category });
        const own = category || cinematicOnly ? [] : await listUserLuts(req.user?.id);
        return res.json({ luts: [...own, ...luts] });
    } catch (err) {
        console.error('[lutRoutes GET /] error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /api/luts/:id ─────────────────────────────────────────────────────────
router.get('/:id', optionalAuth, async (req, res) => {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'id is required' });

    try {
        const lut = await lutService.getLUTById(id);
        if (!lut || !canUseLut(lut, req.user?.id)) return res.status(404).json({ error: 'LUT not found' });
        return res.json({ lut });
    } catch (err) {
        console.error('[lutRoutes GET /:id] error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /api/luts/:id/cube ────────────────────────────────────────────────────
// The owner's uploaded .cube, for the editor preview. Library LUTs have no file.
router.get('/:id/cube', optionalAuth, async (req, res) => {
    try {
        const lut = await lutService.getLUTById(req.params.id);
        if (!lut || !userLutOwner(lut) || !canUseLut(lut, req.user?.id)) {
            return res.status(404).json({ error: 'LUT file not found' });
        }
        return res.type('text/plain').send(await readCube(lut.gcs_path));
    } catch (err) {
        console.error('[lutRoutes GET /:id/cube] error:', err.message);
        return res.status(500).json({ error: 'LUT file could not be read' });
    }
});

// ── GET /api/luts/:id/preview ─────────────────────────────────────────────────
// Returns { cssFilter: string } — NEVER null.
// Used by the editor to apply real-time preview without FFmpeg.
router.get('/:id/preview', async (req, res) => {
    const { id } = req.params;
    if (!id) return res.status(400).json({ error: 'id is required' });

    try {
        const cssFilter = await lutService.getPreviewFilter(id);
        return res.json({ cssFilter });
    } catch (err) {
        console.error('[lutRoutes GET /:id/preview] error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── POST /api/luts/search ─────────────────────────────────────────────────────
router.post('/search', optionalAuth, async (req, res) => {
    const { query, warmthMin, warmthMax, contrastMin, contrastMax, saturationMin, saturationMax, cinematicOnly, limit } = req.body || {};

    try {
        let profileQuery = {};

        if (query) {
            // Natural language → structured query
            profileQuery = qp.parse(query, { forcedAssetType: AssetType.LUT });
        } else {
            profileQuery = {
                warmth_min:     warmthMin    ?? -5,
                warmth_max:     warmthMax    ??  5,
                contrast_min:   contrastMin  ?? -5,
                contrast_max:   contrastMax  ??  5,
                saturation_min: saturationMin ?? -5,
                saturation_max: saturationMax ??  5,
                cinematicOnly:  cinematicOnly ?? false,
            };
        }

        const luts = await lutService.searchLUTs(profileQuery, Math.min(parseInt(limit, 10) || 10, 30));
        const own = cinematicOnly ? [] : await listUserLuts(req.user?.id, query);
        return res.json({ luts: [...own, ...luts] });
    } catch (err) {
        console.error('[lutRoutes POST /search] error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── POST /api/luts/upload ─────────────────────────────────────────────────────
// Upload a custom 3D .cube LUT, private to the signed-in user (see userLuts.js).
// The preview and the export both read this file.
const receiveCube = (req, res, next) => upload.single('lut')(req, res, err => {
    if (!err) return next();
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'The .cube file is larger than 10 MB' : err.message;
    return res.status(400).json({ error: message });
});

router.post('/upload', authenticateUser, receiveCube, async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'A .cube file is required (field name: lut)' });
    }

    try {
        const created = await createUserLut({
            userId:      req.user.id,
            buffer:      req.file.buffer,
            displayName: req.body.name || path.basename(req.file.originalname, path.extname(req.file.originalname)),
        });
        return res.status(201).json({ ...created, cssFilterPreview: 'none' });
    } catch (err) {
        console.error('[lutRoutes POST /upload] error:', err.message);
        return res.status(err.status || 500).json({ error: err.status ? err.message : 'LUT upload failed' });
    }
});

// ── POST /api/luts/recommend ──────────────────────────────────────────────────
router.post('/recommend', authenticateUser, async (req, res) => {
    const { projectState = null, projectId = null } = req.body || {};
    const userId = req.user?.id || null;

    // projectId alone is enough to run — recommendLUTs degrades gracefully with
    // an empty projectState (format signals just won't be available), and
    // projectId is what unlocks the content-aware tone lookup below. This also
    // fixes a real gap: the AI-command path (typed "recommend a lut" / a Brain
    // suggestion accept) never had a full projectState to send — only a
    // projectId — so it 400'd every time before this.
    if (!projectState && !projectId) {
        return res.status(400).json({ error: 'projectState or projectId is required' });
    }

    try {
        // Content-aware signal: the project's derived tone (ProjectIntelligence),
        // e.g. "dramatic" / "conversational" — fed to RecommendationEngine as a
        // mood word so results react to what the footage actually IS, not just
        // its platform/aspect-ratio. Mirrors the storyHints auto-fetch-by-
        // projectId pattern already used by /api/interview/organize-clips.
        let tone = null;
        if (projectId) {
            try {
                const { ProjectIntelligence } = require('../brain/ProjectIntelligence');
                const map = await new ProjectIntelligence().getMap(projectId, userId);
                tone = map?.tone || null;
            } catch (piErr) {
                console.warn('[lutRoutes POST /recommend] tone lookup failed (continuing without it):', piErr.message);
            }
        }

        const luts = await recommendationEngine.recommendLUTs(
            projectState || {},
            userId,
            { limit: 3, tone }
        );
        return res.json({ luts, toneApplied: !!tone });
    } catch (err) {
        console.error('[lutRoutes POST /recommend] error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;
