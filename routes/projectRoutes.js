/**
 * projectRoutes.js
 *
 * Server-side project helpers that require server credentials (GCS, Supabase admin).
 * Currently exposes:
 *   POST /api/projects/:id/thumbnail — upload a JPEG thumbnail for a project
 */

const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const path    = require('path');
const fs      = require('fs');

const { authenticateUser, optionalAuth } = require('../middleware/auth');
const { supabaseAdmin }                  = require('../config/database');
const storageConfig                      = require('../config/storage');
const { deleteProjectFiles }             = require('../services/projectFiles');
const { exportProtection }               = require('../services/social/scheduledExports');

const MAX_ROKA_CHECKPOINT_BYTES = 48 * 1024 * 1024;

// Declared before the first route that uses it (a const is not hoisted).
const authMiddleware =
    process.env.NODE_ENV === 'production' ? authenticateUser : optionalAuth;

async function getOwnedProject(projectId, userId) {
    const { data, error } = await supabaseAdmin.from('projects').select('id, user_id')
        .eq('id', projectId).eq('user_id', userId).maybeSingle();
    if (error) throw error;
    return data;
}

function rokaCheckpointPath(userId, projectId) {
    return `roka-checkpoints/${userId}/${projectId}.json`;
}

function localRokaCheckpointPath(userId, projectId) {
    return path.join(__dirname, '..', 'uploads', 'roka-checkpoints', userId, `${projectId}.json`);
}

// Store a recovery copy after the browser has already committed it locally.
// The editor does not wait on this endpoint before it starts a ROKA action.
router.put('/:id/roka-checkpoint', authMiddleware, async (req, res) => {
    const userId = resolveUserId(req);
    const projectId = req.params.id;
    const checkpoint = req.body?.checkpoint;
    if (!userId) return res.status(401).json({ error: 'Sign in required' });
    if (!checkpoint || checkpoint.version !== 1 || checkpoint.projectId !== projectId || !checkpoint.snapshot?._timelineState) {
        return res.status(400).json({ error: 'Invalid recovery checkpoint' });
    }
    try {
        const project = await getOwnedProject(projectId, userId);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        const serialized = JSON.stringify(checkpoint);
        if (Buffer.byteLength(serialized, 'utf8') > MAX_ROKA_CHECKPOINT_BYTES) {
            return res.status(413).json({ error: 'Recovery checkpoint is too large' });
        }
        if (storageConfig.bucket && !storageConfig.useLocalStorage) {
            await storageConfig.bucket.file(rokaCheckpointPath(userId, projectId)).save(serialized, {
                contentType: 'application/json', resumable: false,
            });
        } else {
            const filePath = localRokaCheckpointPath(userId, projectId);
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            fs.writeFileSync(filePath, serialized, 'utf8');
        }
        return res.json({ saved: true });
    } catch (error) {
        console.error('[projects] ROKA checkpoint backup failed:', error.message);
        return res.status(503).json({ error: 'Could not save recovery checkpoint' });
    }
});

router.get('/:id/roka-checkpoint', authMiddleware, async (req, res) => {
    const userId = resolveUserId(req);
    const projectId = req.params.id;
    if (!userId) return res.status(401).json({ error: 'Sign in required' });
    try {
        const project = await getOwnedProject(projectId, userId);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        let serialized;
        if (storageConfig.bucket && !storageConfig.useLocalStorage) {
            const file = storageConfig.bucket.file(rokaCheckpointPath(userId, projectId));
            const [exists] = await file.exists();
            if (!exists) return res.status(404).json({ error: 'No recovery checkpoint' });
            const [contents] = await file.download();
            serialized = contents.toString('utf8');
        } else {
            const filePath = localRokaCheckpointPath(userId, projectId);
            if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'No recovery checkpoint' });
            serialized = fs.readFileSync(filePath, 'utf8');
        }
        return res.type('application/json').send(serialized);
    } catch (error) {
        console.error('[projects] ROKA checkpoint read failed:', error.message);
        return res.status(503).json({ error: 'Could not load recovery checkpoint' });
    }
});

router.delete('/:id/roka-checkpoint', authMiddleware, async (req, res) => {
    const userId = resolveUserId(req);
    const projectId = req.params.id;
    if (!userId) return res.status(401).json({ error: 'Sign in required' });
    try {
        const project = await getOwnedProject(projectId, userId);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        if (storageConfig.bucket && !storageConfig.useLocalStorage) {
            await storageConfig.bucket.file(rokaCheckpointPath(userId, projectId)).delete({ ignoreNotFound: true });
        } else {
            fs.rmSync(localRokaCheckpointPath(userId, projectId), { force: true });
        }
        return res.json({ deleted: true });
    } catch (error) {
        console.error('[projects] ROKA checkpoint delete failed:', error.message);
        return res.status(503).json({ error: 'Could not delete recovery checkpoint' });
    }
});

// Accept the thumbnail in memory (max 2 MB — more than enough for a JPEG thumb)
const upload = multer({
    storage: multer.memoryStorage(),
    limits:  { fileSize: 2 * 1024 * 1024 },
});

function resolveUserId(req) {
    if (req.user?.id) return req.user.id;
    if (process.env.NODE_ENV !== 'production') return 'dev-user';
    return null;
}

// ─── POST /api/projects/:id/thumbnail ────────────────────────────────────────
//
// Body: multipart/form-data with a single field "thumbnail" (JPEG)
// Response: { thumbnailUrl: string }
//
router.post('/:id/thumbnail', authMiddleware, upload.single('thumbnail'), async (req, res) => {
    const projectId = req.params.id;
    const userId    = resolveUserId(req);
    if (!userId)    return res.status(401).json({ error: 'Unauthorized' });
    if (!req.file)  return res.status(400).json({ error: 'No thumbnail file provided' });

    try {
        let thumbnailUrl;
        const gcsObjectPath = `thumbnails/${userId}/${projectId}.jpg`;

        if (storageConfig.bucket && !storageConfig.useLocalStorage) {
            // ── GCS: save without legacy ACL (uniform bucket-level access) ──
            // predefinedAcl: 'publicRead' fails on buckets with uniform access
            // enabled. Instead, serve through the server proxy so we never need
            // the object to be directly public.
            const file = storageConfig.bucket.file(gcsObjectPath);
            await file.save(req.file.buffer, {
                contentType: 'image/jpeg',
            });

            // Serve through the existing GCS proxy — no direct bucket URL needed
            thumbnailUrl = `/api/proxy/gcs-media/${gcsObjectPath}`;
            console.log(`[projectRoutes] Thumbnail uploaded to GCS: ${gcsObjectPath}`);
        } else {
            // ── Local storage fallback (dev / staging without GCS) ──────────
            const uploadsDir = path.join(__dirname, '..', 'uploads');
            const thumbDir   = path.join(uploadsDir, 'thumbnails', userId);
            fs.mkdirSync(thumbDir, { recursive: true });
            fs.writeFileSync(path.join(thumbDir, `${projectId}.jpg`), req.file.buffer);
            thumbnailUrl = `/uploads/thumbnails/${userId}/${projectId}.jpg`;
            console.log(`[projectRoutes] Thumbnail saved locally: ${thumbnailUrl}`);
        }

        // Update the projects row in Supabase. Only the owner's row: the id comes
        // from the URL, and without the user_id filter anyone signed in could
        // point someone else's project thumbnail at an image of theirs (R27).
        // The version suffix makes galleries load the new picture instead of a
        // cached one (the object path never changes).
        const versionedUrl = `${thumbnailUrl}?v=${Date.now()}`;
        const { data: updated, error } = await supabaseAdmin
            .from('projects')
            .update({ thumbnail_url: versionedUrl })
            .eq('id', projectId)
            .eq('user_id', userId)
            .select('id, updated_at');

        if (error) {
            console.error('[projectRoutes] Supabase update failed:', error.message);
            return res.status(500).json({ error: 'Failed to persist thumbnail URL' });
        }
        // R38: an update matching no row is not an error; a project that is not
        // this user's reads exactly like a missing one.
        if (!updated || updated.length === 0) return res.status(404).json({ error: 'Project not found' });

        // R195: this write moves projects.updated_at (the set_updated_at trigger),
        // which Design Studio uses as the design's revision: return it so the
        // editor's next save does not mistake it for another tab's save.
        res.json({ thumbnailUrl: versionedUrl, updatedAt: updated[0].updated_at || null });
    } catch (err) {
        console.error('[projectRoutes] Thumbnail upload error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ─── DELETE /api/projects/:id ────────────────────────────────────────────────
// Deletes the project AND its files (uploads, playback proxies, exports,
// thumbnail, waveforms), except files another project of the same user still
// uses. The dashboard used to delete only the database row, leaving every
// video in storage.
router.delete('/:id', authMiddleware, async (req, res) => {
    const userId = resolveUserId(req);
    const projectId = req.params.id;
    if (!userId) return res.status(401).json({ error: 'Sign in required' });
    if (!projectId) return res.status(400).json({ error: 'Project id is required' });

    try {
        const { data: project, error } = await supabaseAdmin
            .from('projects')
            .select('id, user_id, thumbnail_url, timeline_state')
            .eq('id', projectId)
            .eq('user_id', userId)
            .maybeSingle();
        if (error) throw error;
        if (!project) return res.status(404).json({ error: 'Project not found' });

        const { data: others, error: othersErr } = await supabaseAdmin
            .from('projects')
            .select('id, user_id, thumbnail_url, timeline_state')
            .eq('user_id', userId)
            .neq('id', projectId);
        if (othersErr) throw othersErr;

        // R175: keep any export a scheduled post still has to publish.
        const protect = await exportProtection(supabaseAdmin, userId, storageConfig.bucket?.name || null);
        const report = await deleteProjectFiles(storageConfig.bucket, project, others || [], { userId, protect });
        if (report.failed.length) {
            console.warn(`[projects] DELETE ${projectId}: ${report.failed.length} file(s) could not be deleted`, report.failed.slice(0, 5));
        }

        const { error: delErr } = await supabaseAdmin.from('projects').delete().eq('id', projectId).eq('user_id', userId);
        if (delErr) throw delErr;
        if (!storageConfig.bucket || storageConfig.useLocalStorage) {
            fs.rmSync(localRokaCheckpointPath(userId, projectId), { force: true });
        }

        console.log(`[projects] DELETE ${projectId}: ${report.deleted.length} file(s) deleted, ${report.kept.length} kept (used by another project)`);
        return res.json({ success: true, filesDeleted: report.deleted.length, filesKept: report.kept.length });
    } catch (err) {
        console.error('[projects] DELETE error:', err.message);
        return res.status(500).json({ error: 'Could not delete the project' });
    }
});

module.exports = router;
