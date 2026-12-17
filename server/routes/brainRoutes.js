/**
 * server/routes/brainRoutes.js
 *
 * Brain API — exposes Editorial Brain + Media Intelligence to the frontend.
 * DO NOT modify any existing route file.
 *
 * All routes require authenticateUser middleware.
 * Rate limited via aiLimiter (applied at mount point in index.js).
 *
 * Routes:
 *   POST   /api/brain/command         — Execute a command via the brain
 *   POST   /api/brain/analyze         — Analyze project state (advise only; returns judge verdicts)
 *   POST   /api/brain/judge-shorts    — Score candidate short windows (advisory; may return null)
 *   POST   /api/brain/feedback        — Record suggestion chip feedback
 *   POST   /api/brain/observe-command — Learn from an executed command (no GPT)
 *   POST   /api/brain/observe-export  — Save edits from a successfully rendered export
 *   POST   /api/brain/analyze-asset   — Queue asset analysis (BullMQ job); video via gcsPath, image via imageBase64
 *   POST   /api/brain/locate-target   — Queue a query-specific visual scan, returns timed review candidates
 *   GET    /api/brain/analysis-status — Read queued visual-analysis status for a project
 *   GET    /api/brain/bin-summary     — Fast media bin summary (no AI)
 *   GET    /api/brain/broll-profiles  — Raw per-asset visual profiles (no AI)
 *   GET    /api/brain/profile         — Return learned user style (for "Your Style" page)
 *   DELETE /api/brain/profile/reset   — Reset learned profile (GDPR: right to erasure)
 *   GET    /api/brain/profile/export  — Export raw profile JSON (GDPR: right to data portability)
 */

'use strict';

const express = require('express');
const { randomUUID } = require('crypto');
const { sanitizeEditingStyle, sanitizeEditingMode, platformForStyle } = require('../brain/editingStyles');
const { EDITING_SKILLS, MAX_SKILL_INSTRUCTIONS, normalizeSkill } = require('../brain/EditingSkills');
const router  = express.Router();

const { authenticateUser }      = require('../../middleware/auth');
const { BrainOrchestrator }     = require('../brain/Orchestrator');
const { PatternLearner }        = require('../brain/PatternLearner');
const { UserProfileEngine }     = require('../brain/UserProfileEngine');
const { judgeCandidates } = require('../brain/JudgeService');
const { judgeShortWindows, MAX_WINDOWS } = require('../brain/ShortJudge');
const { MediaIntelligencePipeline } = require('../brain/media/MediaIntelligencePipeline');
const { ProjectIntelligence }   = require('../brain/ProjectIntelligence');
const { StoryIntelligence }     = require('../brain/StoryIntelligence');
const { getOrCreateSession }    = require('../brain/Session');
const { supabaseAdmin }         = require('../../config/database');
const { ASSET_ANALYSIS_DONE, ASSET_ANALYSIS_PENDING, ASSET_ANALYSIS_FAILED } = require('../brain/media/analysisStatus');
const { readAllRows } = require('../brain/media/readAllRows');

// Singleton instances — shared across requests
const orchestrator   = new BrainOrchestrator();
const learner        = new PatternLearner();
const profileEngine  = new UserProfileEngine();
const mediaIntel     = new MediaIntelligencePipeline();
const projectIntel   = new ProjectIntelligence();
const storyIntel     = new StoryIntelligence();

async function loadActiveEditingSkills(userId) {
    try {
        const { data, error } = await supabaseAdmin
            .from('user_editing_skills')
            .select('skill_key, name, summary, instructions, source, is_active')
            .eq('user_id', userId)
            .eq('is_active', true)
            .order('created_at', { ascending: true })
            .limit(12);
        if (error) throw error;
        return (data || []).map(normalizeSkill).filter(Boolean);
    } catch (err) {
        // Keep editing and advisory flows available before/while the additive
        // migration is deployed; the Style page still reports its own error.
        if (err?.code !== '42P01' && err?.code !== 'PGRST205') {
            console.warn('[brainRoutes] active editing skills unavailable:', err.message);
        }
        return [];
    }
}

router.get('/skills', authenticateUser, async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin
            .from('user_editing_skills')
            .select('skill_key, name, summary, instructions, source, is_active, created_at')
            .eq('user_id', req.user.id)
            .order('created_at', { ascending: true });
        if (error) throw error;
        const installed = (data || []).map(normalizeSkill).filter(Boolean);
        const installedByKey = new Map(installed.map(skill => [skill.skillKey, skill]));
        const catalog = EDITING_SKILLS.map(skill => ({
            ...skill,
            source: 'built_in',
            installed: installedByKey.has(skill.skillKey),
            active: installedByKey.get(skill.skillKey)?.active === true,
        }));
        return res.json({ catalog, installed, active: installed.filter(skill => skill.active) });
    } catch (err) {
        console.error('[brainRoutes] GET /skills error:', err.message);
        return res.status(500).json({ error: 'Could not load editing skills.' });
    }
});

router.post('/skills/install', authenticateUser, async (req, res) => {
    const skillKey = String(req.body?.skillKey || '').trim();
    const definition = EDITING_SKILLS.find(skill => skill.skillKey === skillKey);
    if (!definition) return res.status(400).json({ error: 'Choose a skill from the library.' });
    try {
        const { data, error } = await supabaseAdmin
            .from('user_editing_skills')
            .upsert({
                user_id: req.user.id,
                skill_key: definition.skillKey,
                name: definition.name,
                summary: definition.summary,
                instructions: definition.instructions,
                source: 'built_in',
                is_active: true,
                updated_at: new Date().toISOString(),
            }, { onConflict: 'user_id,skill_key' })
            .select('skill_key, name, summary, instructions, source, is_active')
            .single();
        if (error) throw error;
        return res.json({ skill: normalizeSkill(data) });
    } catch (err) {
        console.error('[brainRoutes] POST /skills/install error:', err.message);
        return res.status(500).json({ error: 'Could not install this skill.' });
    }
});

router.post('/skills/custom', authenticateUser, async (req, res) => {
    const name = String(req.body?.name || '').trim();
    const summary = String(req.body?.summary || '').trim();
    const instructions = String(req.body?.instructions || '').trim();
    if (!name || name.length > 60) return res.status(400).json({ error: 'Skill name must be 1–60 characters.' });
    if (summary.length > 180) return res.status(400).json({ error: 'Skill summary must be 180 characters or fewer.' });
    if (!instructions || instructions.length > MAX_SKILL_INSTRUCTIONS) {
        return res.status(400).json({ error: `Instructions must be 1–${MAX_SKILL_INSTRUCTIONS} characters.` });
    }
    try {
        const { count, error: countError } = await supabaseAdmin
            .from('user_editing_skills')
            .select('id', { count: 'exact', head: true })
            .eq('user_id', req.user.id);
        if (countError) throw countError;
        if ((count || 0) >= 20) return res.status(409).json({ error: 'You can keep up to 20 editing skills installed.' });

        const { data, error } = await supabaseAdmin
            .from('user_editing_skills')
            .insert({
                user_id: req.user.id,
                skill_key: `custom-${randomUUID()}`,
                name,
                summary,
                instructions,
                source: 'custom',
                is_active: true,
            })
            .select('skill_key, name, summary, instructions, source, is_active')
            .single();
        if (error) throw error;
        return res.status(201).json({ skill: normalizeSkill(data) });
    } catch (err) {
        console.error('[brainRoutes] POST /skills/custom error:', err.message);
        return res.status(500).json({ error: 'Could not create this skill.' });
    }
});

router.patch('/skills/:skillKey', authenticateUser, async (req, res) => {
    if (typeof req.body?.active !== 'boolean') return res.status(400).json({ error: 'active must be true or false.' });
    try {
        const { data, error } = await supabaseAdmin
            .from('user_editing_skills')
            .update({ is_active: req.body.active, updated_at: new Date().toISOString() })
            .eq('user_id', req.user.id)
            .eq('skill_key', req.params.skillKey)
            .select('skill_key, name, summary, instructions, source, is_active')
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Skill not found.' });
        return res.json({ skill: normalizeSkill(data) });
    } catch (err) {
        console.error('[brainRoutes] PATCH /skills/:skillKey error:', err.message);
        return res.status(500).json({ error: 'Could not update this skill.' });
    }
});

router.delete('/skills/:skillKey', authenticateUser, async (req, res) => {
    try {
        const { data, error } = await supabaseAdmin
            .from('user_editing_skills')
            .delete()
            .eq('user_id', req.user.id)
            .eq('skill_key', req.params.skillKey)
            .select('skill_key')
            .maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ error: 'Skill not found.' });
        return res.json({ ok: true });
    } catch (err) {
        console.error('[brainRoutes] DELETE /skills/:skillKey error:', err.message);
        return res.status(500).json({ error: 'Could not uninstall this skill.' });
    }
});

// ── asset-analysis queue (lazy singleton) ────────────────────────────────────
// Lazy so requiring this router never opens a Redis connection at import time
// (which would make every route file depend on Redis being up), but created
// ONCE rather than per request.
//
// THE NAME MUST MATCH worker.js's `new Worker('asset-analysis', …)`. Producer
// and consumer names are two string literals in two files with no compile-time
// link — the same drift hazard as R44's analysis_status. If they diverge, jobs
// accumulate in a queue nothing reads: no error, no log, and media_assets stays
// empty exactly as if the analyser were broken.
const ASSET_ANALYSIS_QUEUE = 'asset-analysis';
let _assetAnalysisQueue = null;

function getAssetAnalysisQueue() {
    if (!_assetAnalysisQueue) {
        const { Queue } = require('bullmq');
        const { connection } = require('../../queue/connection');
        _assetAnalysisQueue = new Queue(ASSET_ANALYSIS_QUEUE, { connection });
    }
    return _assetAnalysisQueue;
}

// ── POST /api/brain/command ───────────────────────────────────────────────────
// Execute a natural-language command via the Editorial Brain.
// Returns full BrainOutput including intent, response, and learning.
router.post('/command', authenticateUser, async (req, res) => {
    try {
        const { rawInput, trigger = 'user_typed', projectState = {} } = req.body || {};

        // Validate: need rawInput OR a non-text trigger
        const nonTextTriggers = ['suggestion_tapped', 'project_opened', 'asset_added'];
        if (!rawInput && !nonTextTriggers.includes(trigger)) {
            return res.status(400).json({ error: 'rawInput is required for user_typed and user_spoke triggers' });
        }

        // Validate: projectId is required
        if (!projectState.projectId) {
            return res.status(400).json({ error: 'projectState.projectId is required' });
        }

        /** @type {import('../brain/types').BrainInput} */
        const input = {
            userId:   req.user.id,
            rawInput: rawInput || null,
            trigger,
            context: {
                ...projectState,
                responseLanguage: /^fr(?:-|$)/i.test(String(projectState.responseLanguage || '')) ? 'fr' : 'en',
                editingStyle: sanitizeEditingStyle(projectState.editingStyle),
                editingMode: sanitizeEditingMode(projectState.editingMode),
                activeEditingSkills: await loadActiveEditingSkills(req.user.id),
                projectId: projectState.projectId,
            },
        };

        const brainOutput = await orchestrator.process(input);
        return res.json(brainOutput);

    } catch (err) {
        console.error('[brainRoutes] /command error:', err.message);
        return res.status(500).json({ error: err.message, message: 'Brain command failed' });
    }
});

// ── POST /api/brain/analyze ───────────────────────────────────────────────────
// Analyse the current project state and return suggestions (NO command execution).
// Used when opening a project or after adding an asset.
// Returns ONLY { response, nextSuggestions } — intent/learning are not exposed.
router.post('/analyze', authenticateUser, async (req, res) => {
    try {
        const { projectState = {}, trigger = 'project_opened' } = req.body || {};
        // R91: the editing style picked under the chat box overrides the format
        // the brain detects; a reel or podcast also implies its platform.
        const editingStyle = sanitizeEditingStyle(projectState.editingStyle);
        const editingMode = sanitizeEditingMode(projectState.editingMode);
        const platform = projectState.platform || platformForStyle(editingStyle) || null;

        // ── Enrich with MEDIA INTELLIGENCE ────────────────────────────────────
        // The client can only describe the timeline (durations, counts). What the
        // footage actually CONTAINS — scene type, people on camera, framing,
        // content description — lives in media_assets, written by the
        // asset-analysis worker. Reading it here is what lets the Brain give
        // advice tailored to the material instead of generic pacing tips.
        // Best-effort: any failure leaves the Brain with timeline-only context.
        let assetIntelligence = [];
        try {
            if (projectState.projectId && (projectState.mediaBin || []).length > 0) {
                // Query the project's owned rows directly and page through the
                // result. Avoid a large IN list and ensure client-side bin
                // truncation cannot silently hide analyzed footage from ROKA.
                const rawAssets = await readAllRows(() => supabaseAdmin
                    .from('media_assets')
                    .select('id, name, scene_type, camera_angle, subject_count, has_main_speaker, has_faces, is_broll, is_screen_recording, location_type, lighting_quality, stability, emotional_tone, content_description, suggested_label, transcript_text, audio_type, has_spoken_word, analysis_status')
                    .eq('project_id', projectState.projectId)
                    .eq('user_id', req.user.id));
                // Transcript is useful for finding semantically relevant
                // rushes when filenames are opaque. Keep only a planning
                // excerpt here; full transcript data remains in its store.
                assetIntelligence = Array.isArray(rawAssets)
                    ? rawAssets.map(asset => ({ ...asset, transcript_text: String(asset.transcript_text || '').slice(0, 500) }))
                    : [];
            }
        } catch (miErr) {
            console.warn('[brainRoutes] /analyze: media intelligence lookup failed (continuing without it):', miErr.message);
        }

        // ── Enrich with the PROJECT MAP ───────────────────────────────────────
        // One level up from per-asset intelligence: what this project IS, which
        // asset plays which role in it, and what it's missing (R44). Derivation
        // is fingerprint-gated, so this is a cheap read on every request except
        // the ones where the bin or timeline actually changed.
        //
        // Best-effort by design: ensureMap() never throws, and a null map just
        // means the Brain reasons without project-level context exactly as it
        // did before this existed. A slow or failed derivation must never take
        // down the advisory request that triggered it.
        let projectMap = null;
        try {
            if (projectState.projectId) {
                projectMap = await projectIntel.ensureMap({
                    projectId: projectState.projectId,
                    userId:    req.user.id,
                    assets:    assetIntelligence,
                    clipCount: projectState.clipCount || 0,
                    platform,
                    editingStyle,
                });
            }
        } catch (pmErr) {
            console.warn('[brainRoutes] /analyze: project map failed (continuing without it):', pmErr.message);
        }

        // ── Enrich with the STORY MAP ─────────────────────────────────────────
        // One level above the project map: does the ASSEMBLED cut actually tell
        // the story? Fingerprinted on the CUT (clip order + durations), so this
        // is a cheap read except on the requests where the timeline actually
        // changed. Depends on the project map for the through-line, so it runs
        // after it — but degrades fine without one.
        //
        // Best-effort, exactly like the project map: ensureMap() never throws,
        // and a null story map means the Brain reasons without narrative context
        // rather than the request failing.
        let storyMap = null;
        try {
            if (projectState.projectId && Array.isArray(projectState.cut) && projectState.cut.length) {
                // Enrich cut clips with transcript_text from media asset intelligence when missing
                const enrichedCut = projectState.cut.map(clip => {
                    const text = (clip.transcript || clip.text || '').trim();
                    if (text) return { ...clip, transcript: text };
                    const asset = (assetIntelligence || []).find(a => a.id === clip.assetId);
                    if (asset?.transcript_text) {
                        return { ...clip, transcript: String(asset.transcript_text).slice(0, 300) };
                    }
                    return clip;
                });

                storyMap = await storyIntel.ensureMap({
                    projectId:  projectState.projectId,
                    userId:     req.user.id,
                    clips:      enrichedCut,
                    projectMap,
                    platform,
                    editingStyle,
                });
            }
        } catch (smErr) {
            console.warn('[brainRoutes] /analyze: story map failed (continuing without it):', smErr.message);
        }

        /** @type {import('../brain/types').BrainInput} */
        const input = {
            userId:   req.user.id,
            rawInput: null,
            trigger,
            // Forces the orchestrator to treat any 'execute' intent as 'advise' —
            // this route must never run a command, only observe and suggest.
            adviceOnly: true,
            context: {
                ...projectState,
                responseLanguage: /^fr(?:-|$)/i.test(String(projectState.responseLanguage || '')) ? 'fr' : 'en',
                editingStyle,
                editingMode,
                activeEditingSkills: await loadActiveEditingSkills(req.user.id),
                platform,
                assetIntelligence,
                projectMap,
                storyMap,
                projectId: projectState.projectId || null,
            },
        };

        const brainOutput = await orchestrator.process(input);

        // ── Arbitration (R157) ────────────────────────────────────────────────
        // Score the suggestions the Brain just produced with the small, fast
        // judge model, so the client can order them by whether they actually
        // serve THIS video rather than by the Brain's emission order.
        //
        // Strictly additive: judgeCandidates() fails closed (no judge
        // configured, malformed JSON, rate limit, timeout → null) and the
        // client's blend treats a null as "no opinion" and keeps its own
        // deterministic ranking. It is also awaited rather than
        // fire-and-forget, because a verdict that arrives after the chips are
        // rendered is worse than no verdict: the order would change under the
        // user's cursor.
        let judgeVerdicts = null;
        const suggestions = brainOutput.response?.suggestions || [];
        if (suggestions.length > 1) {
            judgeVerdicts = await judgeCandidates({
                candidates: suggestions.map(sg => ({
                    id: sg.type,
                    summary: sg.text || sg.type,
                    reasons: sg.reason ? [sg.reason] : [],
                })),
                context: {
                    styleId: editingStyle,
                    platform,
                    // The same shape editorialKnowledge.detectSituations reads,
                    // so the judge is told what this edit measurably needs
                    // rather than only what the candidates are called.
                    facts: {
                        ...projectState,
                        editingStyle,
                        platform,
                        projectMap,
                        storyMap,
                    },
                    throughLine: projectMap?.through_line || null,
                    duration: projectState.duration || 0,
                    clipCount: (projectState.tracks || [])
                        .filter(t => t.type === 'video')
                        .reduce((n, t) => n + (t.clips?.length || 0), 0),
                    editsDone: projectState.editHistory || [],
                    findings: [
                        ...(storyMap?.issues || []).map(i => i.issue).filter(Boolean),
                        ...(projectMap?.coverage_gaps || []).map(g => g.gap).filter(Boolean),
                    ],
                },
            });
        }

        // Return only response fields — no intent or learning exposed.
        //
        // projectMap/storyMap were computed above (GPT-4o calls, real cost) and
        // fed into the Brain's own prose via ContextEngine/EditorialBrain, but
        // were never actually returned to the client — DirectorIntelligence.js
        // (client/src/agent/DirectorIntelligence.js), the module that turns
        // these two maps into ranked, verified-executable proposals, had no way
        // to receive them and was consequently never callable from the UI.
        // Exposing the raw maps here is what makes that wiring possible.
        return res.json({
            response:        brainOutput.response,
            nextSuggestions: brainOutput.response?.suggestions || [],
            projectMap,
            storyMap,
            // id → { confidence, why }, or null when no judgement was available.
            judgeVerdicts,
        });

    } catch (err) {
        console.error('[brainRoutes] /analyze error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── POST /api/brain/judge-shorts ─────────────────────────────────────────────
// Score candidate short windows the client's heuristic picker already found.
//
// R159. This is arbitration, not selection: the client sends the top handful
// of windows its own scoring produced, and gets back a confidence per window
// that it folds into that scoring, bounded. The deliberate consequences:
//
//   - `{ verdicts: null }` is a SUCCESS. It is what a project with no judge
//     model configured gets, and the client must pick exactly as it does
//     today when it sees one. A 500 here would turn an optional improvement
//     into a dependency of making shorts at all.
//   - Nothing is derived. No project map, no story map, no media
//     intelligence: those are GPT-4o calls and this sits in front of a button
//     the user already pressed. Context is whatever the client already had.
//   - Nothing is written. No timeline, no project, no learning.
//
// TODO: apply aiLimiter (mounted at /api/brain in index.js, so this inherits it)
router.post('/judge-shorts', authenticateUser, async (req, res) => {
    const { windows, context = {} } = req.body || {};

    if (!Array.isArray(windows) || windows.length === 0) {
        return res.status(400).json({ error: 'windows must be a non-empty array' });
    }
    if (windows.length > MAX_WINDOWS * 2) {
        return res.status(400).json({ error: `windows must hold at most ${MAX_WINDOWS * 2} entries` });
    }

    // Shape-check here rather than trusting the judge to ignore junk: an entry
    // without a usable id could never have its verdict matched back anyway.
    const clean = windows
        .filter(w => w && typeof w.id === 'string' && w.id
            && Number.isFinite(Number(w.start)) && Number.isFinite(Number(w.end))
            && Number(w.end) > Number(w.start))
        .map(w => ({
            id: String(w.id).slice(0, 64),
            start: Number(w.start),
            end: Number(w.end),
            opener: typeof w.opener === 'string' ? w.opener : '',
            tail: typeof w.tail === 'string' ? w.tail : '',
            words: Number(w.words) > 0 ? Number(w.words) : 0,
        }));

    if (clean.length === 0) {
        return res.status(400).json({ error: 'no window had a usable id and time range' });
    }

    try {
        const verdicts = await judgeShortWindows({
            windows: clean,
            context: {
                styleId: sanitizeEditingStyle(context.editingStyle),
                platform: context.platform || null,
                duration: Number(context.duration) || 0,
                throughLine: typeof context.throughLine === 'string' ? context.throughLine : null,
                opening: typeof context.opening === 'string' ? context.opening : null,
            },
        });
        // null is a legitimate answer, not an error. See the note above.
        return res.json({ verdicts: verdicts || null });
    } catch (err) {
        console.error('[brainRoutes] /judge-shorts error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── POST /api/brain/feedback ──────────────────────────────────────────────────
// Record user accept/dismiss on a suggestion chip.
// Always returns { ok: true } even if Supabase is down.
router.post('/feedback', authenticateUser, async (req, res) => {
    try {
        const { suggestionType, accepted, sessionId } = req.body || {};

        if (typeof suggestionType !== 'string' || !suggestionType) {
            return res.status(400).json({ error: 'suggestionType must be a non-empty string' });
        }
        if (typeof accepted !== 'boolean') {
            return res.status(400).json({ error: 'accepted must be a boolean' });
        }

        // recordFeedback never throws — always { ok: true }
        await learner.recordFeedback(req.user.id, suggestionType, accepted, sessionId || 'unknown');

        return res.json({ ok: true });

    } catch (err) {
        // Belt-and-suspenders — recordFeedback should never throw, but just in case
        console.error('[brainRoutes] /feedback error:', err.message);
        return res.json({ ok: true }); // still return ok — feedback loss is acceptable
    }
});

// ── POST /api/brain/observe-command ──────────────────────────────────────────
// Record a command the REAL execution pipeline just ran, and update the user's
// editing profile from it. Learning only — NO GPT call, no execution, no
// suggestions returned.
//
// WHY THIS EXISTS (see CLAUDE.md R37): profile learning used to happen only in
// Orchestrator PHASE 5, which is reachable only via POST /api/brain/command.
// The client deliberately stopped calling that route — the Brain was making a
// SECOND, independent GPT-4o interpretation of text the real pipeline had
// already parsed, which could disagree with what actually executed. Removing it
// was correct, but it silently took the only `updateFromCommand()` hook with
// it: every `/analyze` path passes executionResult = null, so the condition
// `engineResult?.success` was never true again. `common_commands`,
// `typically_removes_silences`, `typically_adds_captions`,
// `typically_adds_music` and `skill_level` all stopped accumulating, while the
// client's own `editHistory` ledger (R19/R29) knew exactly what had run and had
// no way to tell the server.
//
// This endpoint is that missing hook, and nothing more. It takes an ALREADY
// RESOLVED command name from the pipeline that actually executed it, so there
// is no second interpretation to disagree with. It is called fire-and-forget,
// so it must never be slow and must never return an error the caller has to
// handle — a lost learning event is strictly preferable to a broken edit.
router.post('/observe-command', authenticateUser, async (req, res) => {
    try {
        const { command, success = true, projectId = null, sessionId = null, summary = null } = req.body || {};

        if (typeof command !== 'string' || !command.trim()) {
            return res.status(400).json({ error: 'command must be a non-empty string' });
        }

        // Only successful commands shape the profile. A failed command says
        // nothing about what the user PREFERS — it usually says the opposite of
        // what they got — and letting failures vote would teach the profile
        // habits the user never actually completed.
        if (success === true) {
            // Awaited so skill_level is recomputed from the same write (see
            // UserProfileEngine.updateFromCommand). Still fast: two Supabase
            // round-trips, no model call.
            await profileEngine.updateFromCommand(req.user.id, command.trim(), true);
        }

        // Best-effort session log — mirrors what PatternLearner.persistAsync
        // writes for the /command path, so the editing_sessions ledger stays
        // complete now that real executions no longer flow through there.
        try {
            await supabaseAdmin
                .from('editing_sessions')
                .insert({
                    user_id:          req.user.id,
                    project_id:       projectId || null,
                    session_id:       sessionId || 'unknown',
                    trigger:          'command_executed',
                    raw_input:        summary || null,
                    resolved_command: command.trim(),
                    executed:         success === true,
                });
        } catch (logErr) {
            console.error('[brainRoutes] /observe-command session log failed:', logErr.message);
        }

        return res.json({ ok: true });

    } catch (err) {
        console.error('[brainRoutes] /observe-command error:', err.message);
        // Never surface a hard failure to a fire-and-forget caller.
        return res.json({ ok: true });
    }
});

// Learn only from the edit ledger attached to a video that rendered
// successfully. This is the durable boundary for session habits: an abandoned
// edit session or failed render must not teach the user's profile.
router.post('/observe-export', authenticateUser, async (req, res) => {
    try {
        const { projectId = null, commands = [] } = req.body || {};
        if (!Array.isArray(commands)) {
            return res.status(400).json({ error: 'commands must be an array' });
        }

        const normalized = commands
            .map(item => typeof item === 'string' ? item : item?.op)
            .filter(command => typeof command === 'string' && command.trim())
            .map(command => command.trim())
            .slice(-60);

        for (const command of normalized) {
            await profileEngine.updateFromCommand(req.user.id, command, true);
        }

        try {
            await supabaseAdmin.from('editing_sessions').insert({
                user_id: req.user.id,
                project_id: projectId || null,
                session_id: `export:${projectId || 'project'}:${Date.now()}`,
                trigger: 'export_completed',
                raw_input: `Saved ${normalized.length} edit(s) after successful export`,
                executed: true,
            });
        } catch (logErr) {
            console.error('[brainRoutes] /observe-export session log failed:', logErr.message);
        }

        return res.json({ ok: true, saved: normalized.length });
    } catch (err) {
        console.error('[brainRoutes] /observe-export error:', err.message);
        // Preference learning must never turn a successful render into a failure.
        return res.json({ ok: true, saved: 0 });
    }
});

// ── POST /api/brain/analyze-asset ────────────────────────────────────────────
// Queue asset analysis as a BullMQ job.
// Returns { jobId, status: 'queued' } immediately — DO NOT run inline.
// Vision analysis can take 10–30s and must not block the HTTP response.
router.post('/analyze-asset', authenticateUser, async (req, res) => {
    try {
        const { assetId, gcsPath, projectId, name, imageBase64, isReference = false } = req.body || {};

        if (!assetId || typeof assetId !== 'string') {
            return res.status(400).json({ error: 'assetId is required' });
        }
        // A still image has no GCS upload to point at (IDELayout.jsx never
        // uploads images to GCS — they only ever lived as client-side blob
        // URLs) — it sends its raw base64 bytes directly instead. Exactly one
        // of the two must be present.
        if ((!gcsPath || typeof gcsPath !== 'string') && (!imageBase64 || typeof imageBase64 !== 'string')) {
            return res.status(400).json({ error: 'gcsPath or imageBase64 is required' });
        }
        // ~15MB of image bytes is already ~20MB base64 — comfortably inside
        // the 50mb express.json() limit (index.js) but large enough to be worth
        // a named cap rather than silently accepting anything the client sends.
        if (imageBase64 && Buffer.byteLength(imageBase64, 'utf8') > 20 * 1024 * 1024) {
            return res.status(413).json({ error: 'imageBase64 too large (20MB base64 limit)' });
        }

        // Make queued jobs visible to the Brain's bounded readiness poll
        // immediately. The worker updates this row to `processing` when it
        // starts, then to `done` or `failed`; without the placeholder, a job
        // waiting in BullMQ looked identical to an asset that was never queued.
        const { error: statusRowError } = await supabaseAdmin
            .from('media_assets')
            .upsert({
                id: assetId,
                user_id: req.user.id,
                project_id: projectId || null,
                name: (typeof name === 'string' && name.trim())
                    ? name.trim()
                    : (gcsPath ? (gcsPath.split('/').pop() || null) : null),
                gcs_path: gcsPath || null,
                is_reference: isReference === true,
                analysis_status: ASSET_ANALYSIS_PENDING,
            }, { onConflict: 'id', ignoreDuplicates: true });
        if (statusRowError) throw statusRowError;

        // Module-level singleton, NOT a per-request Queue. This used to
        // construct `new Queue('asset-analysis', ...)` inside the handler and
        // never close it, so every upload leaked a BullMQ queue wrapper for the
        // lifetime of the process. The queue name must stay in sync with
        // worker.js's `new Worker('asset-analysis', …)` — a mismatch here queues
        // jobs nothing ever consumes, which is silent and looks exactly like a
        // broken analyser (see CLAUDE.md R48 and GET /api/health/queues).
        const assetAnalysisQueue = getAssetAnalysisQueue();

        let job;
        try {
            job = await assetAnalysisQueue.add('analyze', {
                assetId,
                filePath: gcsPath || null,
                imageBase64: imageBase64 || null,
                projectId: projectId || null,
                userId: req.user.id,
                // Stored on the media_assets row so the Brain can refer to footage
                // BY NAME (R22) rather than as an opaque id. Falls back to the
                // filename in the GCS key when the client doesn't send one (not
                // meaningful for the imageBase64 path, which always sends a name).
                name: (typeof name === 'string' && name.trim())
                    ? name.trim()
                    : (gcsPath ? (gcsPath.split('/').pop() || null) : null),
                isReference: isReference === true,
            });
        } catch (queueError) {
            await supabaseAdmin.from('media_assets')
                .update({ analysis_status: ASSET_ANALYSIS_FAILED, updated_at: new Date().toISOString() })
                .eq('id', assetId)
                .eq('user_id', req.user.id);
            throw queueError;
        }

        return res.json({ jobId: job.id, status: 'queued' });

    } catch (err) {
        console.error('[brainRoutes] /analyze-asset error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// Analyze a previously uploaded video as a style reference. Cached profiles
// return immediately; older assets are sampled once and the profile is saved.
router.post('/analyze-style-reference', authenticateUser, async (req, res) => {
    try {
        const assetId = String(req.body?.assetId || '').trim();
        if (!assetId) return res.status(400).json({ error: 'assetId is required' });
        const analysis = await mediaIntel.analyzeStyleReference(assetId, req.user.id);
        if (!analysis) return res.status(422).json({ error: 'No visual or spoken reference profile could be extracted.' });
        return res.json({
            success: true,
            assetId,
            profile: analysis.profile || null,
            referenceAudioSummary: analysis.transcriptText || null,
        });
    } catch (err) {
        console.error('[brainRoutes] /analyze-style-reference error:', err.message);
        return res.status(err.message === 'Reference asset was not found.' ? 404 : 500).json({ error: err.message });
    }
});

// ── POST /api/brain/locate-target ───────────────────────────────────────────
// Query-specific visual search is queued so snapshot sampling and vision calls
// never block a web request. Results are candidates; callers must review them.
router.post('/locate-target', authenticateUser, async (req, res) => {
    try {
        const assetId = String(req.body?.assetId || '').trim();
        const query = String(req.body?.query || '').trim().slice(0, 240);
        const range = req.body?.range || null;
        if (!assetId || !query) return res.status(400).json({ error: 'assetId and query are required' });
        if (range && (!Number.isFinite(Number(range.start)) || !Number.isFinite(Number(range.end)) || Number(range.end) <= Number(range.start))) {
            return res.status(400).json({ error: 'range must contain increasing numeric start and end times' });
        }

        const { data: asset, error } = await supabaseAdmin
            .from('media_assets')
            .select('id, user_id, gcs_path, name')
            .eq('id', assetId)
            .eq('user_id', req.user.id)
            .maybeSingle();
        if (error) throw error;
        if (!asset?.gcs_path) return res.status(404).json({ error: 'Video asset was not found or is not ready for analysis.' });

        const jobId = `target-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
        const queue = getAssetAnalysisQueue();
        const job = await queue.add('locate-visual-target', {
            action: 'locate-visual-target', assetId: asset.id, filePath: asset.gcs_path,
            userId: req.user.id, name: asset.name || null, query, range,
        }, { jobId, removeOnComplete: 100, removeOnFail: 200 });
        return res.json({ jobId: job.id, status: 'queued', assetId: asset.id, query });
    } catch (err) {
        console.error('[brainRoutes] /locate-target error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /api/brain/analysis-status ───────────────────────────────────────────
// Read only the caller's visual-analysis status for this project. This is a
// cheap DB poll, not an AI call; it lets the frontend wait briefly before the
// Brain writes its first project-specific advisory.
router.get('/analysis-status', authenticateUser, async (req, res) => {
    try {
        const { projectId, assetIds: rawAssetIds = '' } = req.query;
        const assetIds = [...new Set(String(rawAssetIds).split(',').map(id => id.trim()).filter(Boolean))];
        if (!projectId || assetIds.length === 0) {
            return res.status(400).json({ error: 'projectId and assetIds query params are required' });
        }
        if (assetIds.length > 200) {
            return res.status(400).json({ error: 'Request at most 200 asset IDs at a time. Batch larger media bins into separate requests.' });
        }

        const { data, error } = await supabaseAdmin
            .from('media_assets')
            .select('id, analysis_status')
            .eq('project_id', projectId)
            .eq('user_id', req.user.id)
            .in('id', assetIds);
        if (error) throw error;

        return res.json({ statuses: (data || []).map(row => ({ assetId: row.id, status: row.analysis_status })) });
    } catch (err) {
        console.error('[brainRoutes] /analysis-status error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /api/brain/bin-summary ────────────────────────────────────────────────
// Fast read of the media bin — pure DB query + summary, no AI calls.
// Should return in < 200ms.
router.get('/bin-summary', authenticateUser, async (req, res) => {
    try {
        const { projectId } = req.query;

        if (!projectId) {
            return res.status(400).json({ error: 'projectId query param required' });
        }

        const assets = await readAllRows(() => supabaseAdmin
            .from('media_assets')
            .select('*')
            .eq('project_id', projectId)
            .eq('user_id', req.user.id));

        const summary = mediaIntel.getSummary(assets || []);
        return res.json(summary);

    } catch (err) {
        console.error('[brainRoutes] /bin-summary error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /api/brain/broll-profiles ────────────────────────────────────────────
// Fast read of each analyzed asset's stored visual-content profile — pure DB
// query, no AI calls (same shape as bin-summary). Feeds the client-side
// place_contextual_broll matcher (VideoEditorTools.placeContextualBroll),
// which otherwise has NO way to see VisualAnalyzer's output: /analyze-asset
// only ever returns {jobId, status:'queued'}, and nothing client-side reads
// the finished row back — confirmed by grep, this route is the missing link,
// not a duplicate of an existing one. Unlike bin-summary, this does NOT run
// the result through MediaIntelligencePipeline.getSummary() (which reduces
// each asset down to just a name) — the matcher needs the raw
// content_description/scene_type/etc, so this returns those fields directly.
router.get('/broll-profiles', authenticateUser, async (req, res) => {
    try {
        const { projectId } = req.query;

        if (!projectId) {
            return res.status(400).json({ error: 'projectId query param required' });
        }

        const assets = await readAllRows(() => supabaseAdmin
            .from('media_assets')
            .select('id, name, content_description, suggested_label, scene_type, location_type, is_broll, has_main_speaker, has_spoken_word, audio_type, camera_angle, emotional_tone, lighting_quality, stability, is_reference, visual_style_profile')
            .eq('project_id', projectId)
            .eq('user_id', req.user.id)
            .eq('analysis_status', ASSET_ANALYSIS_DONE));

        const profiles = (assets || []).map(a => ({
            assetId:        a.id,
            name:           a.name || null,
            contentDescription: a.content_description || null,
            suggestedLabel: a.suggested_label || null,
            sceneType:      a.scene_type || null,
            locationType:   a.location_type || null,
            isBroll:        a.is_broll === true,
            hasMainSpeaker: a.has_main_speaker === true,
            hasSpokenWord:  a.has_spoken_word === true,
            audioType:      a.audio_type || null,
            cameraAngle:    a.camera_angle || null,
            emotionalTone:  a.emotional_tone || null,
            lightingQuality: a.lighting_quality || null,
            stability:      a.stability || null,
            isReference:    a.is_reference === true,
            visualStyleProfile: a.visual_style_profile || null,
        }));

        return res.json({ success: true, profiles });

    } catch (err) {
        console.error('[brainRoutes] /broll-profiles error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── POST /api/brain/organize — REMOVED (R157) ─────────────────────────────────
// R157 — POST /api/brain/organize was removed along with
// server/brain/strategies/ and MediaIntelligencePipeline.buildOrganizePlan().
// The strategies emitted command strings that do not exist in
// CommandRegistry (remove_silence, generate_captions, apply_smart_zoom,
// add_clip_to_track, add_music_bed, set_track_volume), so the endpoint could
// only return a plan of no-ops, and no client code ever called it. Bin
// organisation goes through the real `organize_clips` command.

// ── GET /api/brain/profile ────────────────────────────────────────────────────
// Returns the user's learned editing style in a display-friendly format.
// Powers the "Your Style" settings page.
//
// Response shape:
// {
//   pacePreference:  string     — 'Fast cuts (8/min)' | 'Medium' | 'Slow'
//   typicalPlatform: string     — first preferred platform or 'Not set'
//   commonWorkflow:  string[]   — top 3 commands by frequency
//   favoriteLUT:     { name, useCount } | null
//   favoritePreset:  { name, useCount } | null
//   skillLevel:      string
//   contentType:     string
//   patterns: {
//     removeSilences: boolean
//     addsCaptions:   boolean
//     addsMusic:      boolean
//   }
//   dataAvailable:   boolean    — false when profile is brand new / no data yet
// }
router.get('/profile', authenticateUser, async (req, res) => {
    try {
        const userId  = req.user.id;
        const profile = await profileEngine.getProfile(userId);

        // ── Pace preference from avg_cut_rate ─────────────────────────────────
        const avgCutRate = profile.avg_cut_rate || 0;
        let pacePreference = 'Not established yet';
        if (avgCutRate >= 6)      pacePreference = `Fast cuts (${avgCutRate.toFixed(1)}/min)`;
        else if (avgCutRate >= 3) pacePreference = `Medium pace (${avgCutRate.toFixed(1)}/min)`;
        else if (avgCutRate > 0)  pacePreference = `Slow / deliberate (${avgCutRate.toFixed(1)}/min)`;

        // ── Common workflow from top 3 commands ───────────────────────────────
        const commands = profile.common_commands || {};
        const commonWorkflow = Object.entries(commands)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([cmd]) => cmd);

        // ── Favourite LUT from asset_usage_log ───────────────────────────────
        let favoriteLUT = null;
        try {
            const { data: lutRows } = await supabaseAdmin
                .from('asset_usage_log')
                .select('asset_id, count:asset_id.count()')
                .eq('user_id', userId)
                .eq('asset_type', 'LUT')
                .eq('accepted', true)
                .order('count', { ascending: false })
                .limit(1);

            if (lutRows?.length) {
                const topRow = lutRows[0];
                const { data: lutAsset } = await supabaseAdmin
                    .from('assets')
                    .select('display_name')
                    .eq('id', topRow.asset_id)
                    .single();
                favoriteLUT = {
                    name:     lutAsset?.display_name || topRow.asset_id,
                    useCount: topRow.count || 0,
                };
            }
        } catch { /* not critical — continues below */ }

        // ── Favourite preset from user_presets ────────────────────────────────
        let favoritePreset = null;
        try {
            const { data: presetRows } = await supabaseAdmin
                .from('user_presets')
                .select('name, use_count')
                .eq('user_id', userId)
                .order('use_count', { ascending: false })
                .limit(1);

            if (presetRows?.length) {
                favoritePreset = {
                    name:     presetRows[0].name,
                    useCount: presetRows[0].use_count || 0,
                };
            }
        } catch { /* not critical */ }

        // ── Preferred sounds from profile ────────────────────────────────────
        const preferredSounds = profile.preferred_sounds || [];

        const dataAvailable = commonWorkflow.length > 0 || avgCutRate > 0;

        return res.json({
            pacePreference,
            typicalPlatform: (profile.preferred_platforms || [])[0] || 'Not set',
            commonWorkflow,
            preferredSounds,
            favoriteLUT,
            favoritePreset,
            skillLevel:      profile.skill_level   || 'beginner',
            contentType:     profile.content_type  || 'unknown',
            patterns: {
                removeSilences: profile.typically_removes_silences || false,
                addsCaptions:   profile.typically_adds_captions   || false,
                addsMusic:      profile.typically_adds_music       || false,
            },
            dataAvailable,
        });

    } catch (err) {
        console.error('[brainRoutes] GET /profile error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── DELETE /api/brain/profile/reset ──────────────────────────────────────────
// GDPR right to erasure: deletes learned editing/profile signals. Explicitly
// authored or installed editing skills are user instructions, not learned
// profile data, so this reset intentionally preserves them.
// The user's projects and assets are NOT deleted.
router.delete('/profile/reset', authenticateUser, async (req, res) => {
    const userId = req.user.id;

    try {
        await Promise.all([
            supabaseAdmin.from('user_editing_profiles').delete().eq('user_id', userId),
            supabaseAdmin.from('suggestion_feedback').delete().eq('user_id', userId),
            supabaseAdmin.from('user_presets').delete().eq('user_id', userId),
            supabaseAdmin.from('asset_usage_log').delete().eq('user_id', userId),
            supabaseAdmin.from('editing_sessions').delete().eq('user_id', userId),
            supabaseAdmin.from('user_asset_preferences').delete().eq('user_id', userId),
            // R180: agent runs stay (history, export) but stop teaching the next plan.
            supabaseAdmin.from('agent_runs').update({ learning_excluded: true }).eq('user_id', userId),
        ]);

        console.log(`[brainRoutes] Profile reset for user ${userId}`);
        return res.json({ ok: true, message: 'Your learned style data has been deleted.' });

    } catch (err) {
        console.error('[brainRoutes] DELETE /profile/reset error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

// ── GET /api/brain/profile/export ────────────────────────────────────────────
// GDPR right to data portability: returns all learned data as downloadable JSON.
router.get('/profile/export', authenticateUser, async (req, res) => {
    const userId = req.user.id;

    try {
        const [profileRes, feedbackRes, presetsRes, usageRes, sessionsRes, assetPrefsRes, agentRunsRes, skillsRes] = await Promise.all([
            supabaseAdmin.from('user_editing_profiles').select('*').eq('user_id', userId).maybeSingle(),
            supabaseAdmin.from('suggestion_feedback').select('*').eq('user_id', userId),
            supabaseAdmin.from('user_presets').select('*').eq('user_id', userId),
            supabaseAdmin.from('asset_usage_log').select('*').eq('user_id', userId),
            supabaseAdmin.from('editing_sessions').select('*').eq('user_id', userId),
            supabaseAdmin.from('user_asset_preferences').select('*').eq('user_id', userId),
            // R180: agent runs (goal, plan, steps, approvals, decisions, posts, cost).
            supabaseAdmin.from('agent_runs').select('*').eq('user_id', userId).order('created_at', { ascending: true }),
            supabaseAdmin.from('user_editing_skills').select('*').eq('user_id', userId),
        ]);

        const exportData = {
            exported_at:       new Date().toISOString(),
            user_id:           userId,
            editing_profile:   profileRes.data   || null,
            suggestion_feedback: feedbackRes.data || [],
            user_presets:      presetsRes.data    || [],
            asset_usage_log:   usageRes.data      || [],
            editing_sessions:  sessionsRes.data   || [],
            asset_preferences: assetPrefsRes.data || [],
            agent_runs:        agentRunsRes.data  || [],
            editing_skills:    skillsRes.data     || [],
        };

        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Disposition', `attachment; filename="vibed-style-data-${userId.slice(0, 8)}.json"`);
        return res.json(exportData);

    } catch (err) {
        console.error('[brainRoutes] GET /profile/export error:', err.message);
        return res.status(500).json({ error: err.message });
    }
});

module.exports = router;
