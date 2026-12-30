/**
 * CommandCompiler v2 — Viral Pilot
 *
 * Architecture:
 *  1. Command Contract     — Universal output shape for all commands
 *  2. Command Registry     — Map-based action→compiler lookup (no switch)
 *  3. Symbolic-First       — Emits symbolic refs ($playhead, $clip, $first_clip); resolution deferred
 *  4. 3-Level Validation   — Structural (here) → Logical (executor) → Runtime (engine)
 *  5. Fallback Path        — Unregistered actions get a generic fallback, not silent skip
 *  6. Pure & Synchronous   — compile(plan, stateSnapshot) → result. No side effects.
 *  7. Explicit Outcomes    — OK | SKIP | VALIDATION_ERROR | FALLBACK_USED per step
 *  8. Hard Timeout         — Deadline guard on the compile loop (200ms default)
 *
 * Constraints:
 *  - NO async
 *  - NO store mutations
 *  - NO imports of useTimelineStore (state passed in)
 *  - Deterministic: same input → same output
 */

// R124 — pure data lookup only (CAPTION_STYLES presets + the field builder
// that turns one into clip-field updates); no store, no async, consistent
// with this file's own "Pure & Synchronous" constraint above.
import { packById, captionPackUpdates } from '../components/Assistant/captionStylePacks.js';
import { extractCaptionTargetLanguage } from './captionTargetLanguage.js';

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §1  TYPES & CONSTANTS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export const ENGINE = Object.freeze({
    STORE: 'store',
    MEDIABUNNY: 'mediabunny',
    API: 'api',
});

export const VALIDATION_LEVEL = Object.freeze({
    STRUCTURAL: 'structural',
    LOGICAL: 'logical',
    RUNTIME: 'runtime',
});

export const OUTCOME = Object.freeze({
    OK: 'OK',
    SKIP: 'SKIP',
    VALIDATION_ERROR: 'VALIDATION_ERROR',
    FALLBACK_USED: 'FALLBACK_USED',
    TIMEOUT: 'TIMEOUT',
});

export const VALIDATION_ERRORS = Object.freeze({
    MISSING_FIELD: 'MISSING_FIELD',
    INVALID_ENUM: 'INVALID_ENUM',
    INVALID_RANGE: 'INVALID_RANGE',
    INVALID_TYPE: 'INVALID_TYPE',
    UNKNOWN_ACTION: 'UNKNOWN_ACTION',
    TIMEOUT: 'TIMEOUT',
});

const COMPILE_TIMEOUT_MS = 200;

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §2  COMMAND CONTRACT BUILDER
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function cmd(engine, action, args, meta = {}) {
    return {
        engine,
        action,
        args,
        meta: {
            source_step_id: meta.source_step_id || null,
            validation_level: VALIDATION_LEVEL.STRUCTURAL,
            symbolic_refs: meta.symbolic_refs || [],
            description: meta.description || `${action}`,
            priority: meta.priority ?? 0,
        },
    };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §3  STEP RESULT BUILDERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function ok(stepId, commands, computed = null) {
    return { outcome: OUTCOME.OK, step_id: stepId, commands, computed };
}

function skip(stepId, detail = '', computed = null) {
    return { outcome: OUTCOME.SKIP, step_id: stepId, commands: [], detail, computed };
}

function validationError(stepId, message, errorType = VALIDATION_ERRORS.MISSING_FIELD) {
    return { outcome: OUTCOME.VALIDATION_ERROR, step_id: stepId, commands: [], detail: message, error_type: errorType };
}

function fallbackUsed(stepId, commands, detail) {
    return { outcome: OUTCOME.FALLBACK_USED, step_id: stepId, commands, detail };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §4  STRUCTURAL VALIDATORS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function requireFields(step, ...fields) {
    for (const f of fields) {
        if (step[f] === undefined || step[f] === null) {
            return `Missing required field: "${f}"`;
        }
    }
    return null;
}

function requireEnum(value, validSet, fieldName) {
    if (value && !validSet.includes(value)) {
        return `Invalid ${fieldName}: "${value}". Valid: ${validSet.join(', ')}`;
    }
    return null;
}

function requireRange(value, min, max, fieldName) {
    if (value !== undefined && (value < min || value > max)) {
        return `${fieldName} ${value} out of range [${min}-${max}]`;
    }
    return null;
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §5  SYMBOLIC HELPERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function isSymbolic(val) {
    return typeof val === 'string' && val.startsWith('$');
}

function resolveOrSymbol(step, field, computedValues) {
    if (step.use_computed && computedValues[step.use_computed] !== undefined) {
        return { value: computedValues[step.use_computed], symbolic: false };
    }
    const val = step[field];
    if (val === undefined || val === null) return { value: null, symbolic: false };
    if (isSymbolic(val)) return { value: val, symbolic: true };
    return { value: val, symbolic: false };
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §6  INDIVIDUAL STEP COMPILERS
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

// ── Computation steps ──────────────────────────────────────────────────────────

function compileValidateClipExists(step, ctx) {
    const clipRef = step.clip_id || '$first_clip';
    return skip(step.step_id, `Validate clip: ${clipRef}`);
}

function compileValidateTrackExists(step, ctx) {
    const trackRef = step.track_id;
    if (!trackRef) return validationError(step.step_id, 'Missing track_id', VALIDATION_ERRORS.MISSING_FIELD);
    return skip(step.step_id, `Validate track: ${trackRef}`);
}

function compileGetPlayheadPosition(step, ctx) {
    return skip(step.step_id, 'Reads $playhead at execution time', {
        key: step.output || 'playhead_position',
        value: '$playhead',
    });
}

function compileComputeSplitTimestamp(step, ctx) {
    const validModes = ['midpoint', 'thirds', 'quarters', 'timestamp', 'playhead'];
    const modeErr = requireEnum(step.mode, validModes, 'split mode');
    if (modeErr) return validationError(step.step_id, modeErr, VALIDATION_ERRORS.INVALID_ENUM);

    let computedVal;
    if (step.mode === 'playhead') {
        computedVal = '$playhead';
    } else if (step.mode === 'timestamp') {
        computedVal = step.timestamp ?? step.at_time ?? null;
    } else {
        // Compute actual value at compile time using state snapshot
        let clip = null;
        if (step.clip_id) {
            for (const track of ctx.state.tracks || []) {
                const found = track.clips?.find(c => c.id === step.clip_id);
                if (found) { clip = found; break; }
            }
        }
        if (!clip) {
            const videoTrack = (ctx.state.tracks || []).find(t => t.type === 'video') || ctx.state.tracks?.[0];
            clip = videoTrack?.clips?.[0] || null;
        }
        if (!clip) return validationError(step.step_id, 'No clip found for split computation', VALIDATION_ERRORS.MISSING_FIELD);

        const start = clip.start || 0;
        const dur = clip.duration || 0;
        if (step.mode === 'midpoint') computedVal = start + dur / 2;
        else if (step.mode === 'thirds') computedVal = start + dur / 3;
        else if (step.mode === 'quarters') computedVal = start + dur / 4;
        else computedVal = null;

        if (computedVal === null) return validationError(step.step_id, `Unsupported split mode: ${step.mode}`, VALIDATION_ERRORS.INVALID_ENUM);
    }

    return skip(step.step_id, `Compute split: mode=${step.mode}`, {
        key: step.output || 'split_timestamp',
        value: computedVal,
    });
}

function compileComputeTrimBounds(step, ctx) {
    return skip(step.step_id, 'Compute trim bounds', {
        key: step.output || 'trim_bounds',
        value: { trim_amount: step.trim_amount, target_duration: step.target_duration, trim_from: step.trim_from },
    });
}

function compileComputeSegmentRange(step, ctx) {
    return skip(step.step_id, 'Compute segment range', {
        key: 'segment_info',
        value: { start: step.start, end: step.end },
    });
}

// ── Edit commands ──────────────────────────────────────────────────────────────

function compileAddClip(step, ctx) {
    if (!step.src) return validationError(step.step_id, 'Source required', VALIDATION_ERRORS.MISSING_FIELD);
    let trackRef = step.track_id;
    if (!trackRef) {
        trackRef = ctx.state.tracks?.find(t => t.type === 'video')?.id || 'video-0';
    }
    const start = step.start || 0;
    const duration = step.duration || 5.0;
    const clipId = `clip_${Date.now()}`;
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'addClip', {
            trackId: trackRef,
            clip: { id: clipId, url: step.src, sourceUrl: step.src, start, duration, type: step.type || 'video', name: step.name || 'New Clip' },
        }, { source_step_id: step.step_id, description: `Add clip: ${step.name || step.src}` }),
    ]);
}

function compileSplitClip(step, ctx) {
    const { value: splitTime, symbolic } = resolveOrSymbol(step, 'timestamp', ctx.computedValues);
    const atTime = step.at_time;
    const resolvedTime = splitTime ?? atTime ?? null;

    if (resolvedTime === null) {
        return validationError(step.step_id, 'No split timestamp provided', VALIDATION_ERRORS.MISSING_FIELD);
    }

    const clipRef = step.clip_id || '$first_clip';
    const trackRef = step.track_id || `$track_of(${clipRef})`;
    const symbolicRefs = [];
    if (isSymbolic(clipRef)) symbolicRefs.push(clipRef);
    if (isSymbolic(trackRef)) symbolicRefs.push(trackRef);
    if (symbolic || isSymbolic(resolvedTime)) symbolicRefs.push(String(resolvedTime));

    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'splitClip', { trackId: trackRef, clipId: clipRef, splitTime: resolvedTime },
            { source_step_id: step.step_id, symbolic_refs: symbolicRefs, description: `Split clip at ${resolvedTime}` }),
        cmd(ENGINE.MEDIABUNNY, 'splitMedia', { clipId: clipRef, splitTime: resolvedTime },
            { source_step_id: step.step_id, symbolic_refs: symbolicRefs, description: `Media split at ${resolvedTime}`, priority: 1 }),
    ]);
}

function compileRemoveClip(step, ctx) {
    const clipRef = step.clip_id;
    if (!clipRef) return validationError(step.step_id, 'Missing clip_id', VALIDATION_ERRORS.MISSING_FIELD);
    const trackRef = step.track_id || `$track_of(${clipRef})`;
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'removeClip', { trackId: trackRef, clipId: clipRef },
            { source_step_id: step.step_id, symbolic_refs: isSymbolic(trackRef) ? [trackRef] : [], description: `Remove clip ${clipRef}` }),
    ]);
}

function compileRippleDelete(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'rippleDelete', { atTime: step.at_time },
            { source_step_id: step.step_id, description: `Ripple delete at ${step.at_time}s` }),
    ]);
}

function compileTrimClip(step, ctx) {
    const clipRef = step.clip_id;
    if (!clipRef) return validationError(step.step_id, 'Missing clip_id', VALIDATION_ERRORS.MISSING_FIELD);
    const bounds = ctx.computedValues[step.use_computed] || {};
    const trimFrom = step.action === 'trim_clip_start' ? 'start' : 'end';
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'trimClip', { trackId: step.track_id || `$track_of(${clipRef})`, clipId: clipRef, trimFrom, amount: bounds.trim_amount },
            { source_step_id: step.step_id, description: `Trim clip from ${trimFrom}` }),
    ]);
}

function compileDuplicateClip(step, ctx) {
    const clipRef = step.clip_id;
    if (!clipRef) return validationError(step.step_id, 'Missing clip_id', VALIDATION_ERRORS.MISSING_FIELD);
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'duplicateClip', { trackId: step.track_id || `$track_of(${clipRef})`, clipId: clipRef, insertAfter: step.insert_after ?? true },
            { source_step_id: step.step_id, description: `Duplicate clip ${clipRef}` }),
    ]);
}

function compileSetSpeed(step, ctx) {
    const speed = step.speed;
    const rangeErr = requireRange(speed, 0.1, 16, 'Speed');
    if (rangeErr) return validationError(step.step_id, rangeErr, VALIDATION_ERRORS.INVALID_RANGE);
    const clipRef = step.clip_id || '$first_clip';
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'setClipSpeed', { trackId: step.track_id || `$track_of(${clipRef})`, clipId: clipRef, speed },
            { source_step_id: step.step_id, description: `Speed ${speed}x` }),
        cmd(ENGINE.MEDIABUNNY, 'changeSpeed', { clipId: clipRef, speed, maintain_pitch: step.maintain_pitch ?? true },
            { source_step_id: step.step_id, description: `Media speed ${speed}x`, priority: 1 }),
    ]);
}

function compileSetAspectRatio(step, ctx) {
    const validRatios = ['16:9', '9:16', '1:1', '4:3', '21:9', '4:5'];
    const enumErr = requireEnum(step.ratio, validRatios, 'aspect ratio');
    if (enumErr) return validationError(step.step_id, enumErr, VALIDATION_ERRORS.INVALID_ENUM);
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'setAspectRatio', { ratio: step.ratio, reframeMode: step.reframe_mode || 'auto_center' },
            { source_step_id: step.step_id, description: `Aspect ratio → ${step.ratio}` }),
    ]);
}

// ── Audio commands ─────────────────────────────────────────────────────────────

function compileSilenceRemoval(step, ctx) {
    const filename     = step.file_path || '$uploaded_file';
    const symbolicRefs = filename === '$uploaded_file' ? ['$uploaded_file'] : [];
    return ok(step.step_id, [
        cmd(ENGINE.API, 'silenceDetect', {
            endpoint: '/api/silence/detect',
            method: 'POST',
            // R91: padding reaches the worker (it always used its 100 ms default).
            payload:  { filename, threshold: step.threshold || '-30dB', duration: step.min_duration || 0.5,
                        ...(Number(step.padding) >= 0 ? { padding_ms: Math.round(Number(step.padding) * 1000) } : {}) },
            clip_id:  step.clip_id  || null, // single-clip target (legacy)
            asset_id: step.asset_id || null, // replace ALL clips of this asset
        }, {
            source_step_id: step.step_id,
            symbolic_refs: symbolicRefs,
            description: step.asset_id
                ? `Silence detection (asset ${step.asset_id})`
                : step.clip_id
                    ? `Silence detection (clip ${step.clip_id})`
                    : 'Silence detection',
        }),
    ]);
}

function compileAdjustVolume(step, ctx) {
    const rangeErr = requireRange(step.volume, 0, 3, 'Volume');
    if (rangeErr) return validationError(step.step_id, rangeErr, VALIDATION_ERRORS.INVALID_RANGE);
    const clipRef = step.clip_id || '$ALL_CLIPS';
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'updateClip', { clipId: clipRef, updates: { volume: step.volume } },
            { source_step_id: step.step_id, description: `Volume → ${(step.volume * 100).toFixed(0)}%${step.target_count ? ` (${step.target_count} clip(s))` : ''}` }),
    ]);
}

function compileMuteClip(step, ctx) {
    const clipRef = step.clip_id || '$first_clip';
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'updateClip', { clipId: clipRef, updates: { muted: true, volume: 0 } },
            { source_step_id: step.step_id, description: `Mute clip ${clipRef}` }),
    ]);
}

function compileRemoveFillerWords(step, ctx) {
    const filename     = step.file_path || '$uploaded_file';
    const symbolicRefs = filename === '$uploaded_file' ? ['$uploaded_file'] : [];
    return ok(step.step_id, [
        cmd(ENGINE.API, 'fillerDetect', {
            endpoint: '/api/audio/filler/detect',
            method: 'POST',
            // Let Whisper/ROKA identify spoken language when the user has not
            // explicitly selected one; English was previously assumed for all
            // clips and made French fillers much easier to miss.
            payload:  { filename, language: step.language || 'auto', requested_fillers: Array.isArray(step.requested_fillers) ? step.requested_fillers : [] },
            clip_id:  step.clip_id  || null,
            asset_id: step.asset_id || null,
            asset_ids: Array.isArray(step.asset_ids) ? step.asset_ids : undefined,
        }, {
            source_step_id: step.step_id,
            symbolic_refs: symbolicRefs,
            description: step.asset_id
                ? `Remove filler words (asset ${step.asset_id})`
                : step.clip_id
                    ? `Remove filler words (clip ${step.clip_id})`
                    : 'Remove filler words (ums, uhs)',
        }),
    ]);
}

function compileNormalizeAudio(step, ctx) {
    const filename = step.file_path || '$uploaded_file';
    return ok(step.step_id, [
        cmd(ENGINE.API, 'audioNormalize', {
            endpoint: '/api/audio/normalize',
            method: 'POST',
            payload: { filename, target_lufs: step.target_lufs || -14 },
            ...(step.asset_id ? { asset_id: step.asset_id } : {}),
            ...(Array.isArray(step.asset_ids) && step.asset_ids.length ? { asset_ids: step.asset_ids } : {}),
            ...(step.clip_id ? { clip_id: step.clip_id } : {}),
        }, { source_step_id: step.step_id, symbolic_refs: filename === '$uploaded_file' ? ['$uploaded_file'] : [], description: step.asset_id ? `Normalize audio levels (asset ${step.asset_id})` : 'Normalize audio levels' }),
    ]);
}

function compileDenoiseAudio(step, ctx) {
    const filename = step.file_path || '$uploaded_file';
    return ok(step.step_id, [
        cmd(ENGINE.API, 'audioDenoise', {
            endpoint: '/api/audio/denoise',
            method: 'POST',
            payload: { filename, strength: step.strength || 0.7 },
            ...(step.asset_id ? { asset_id: step.asset_id } : {}),
            ...(Array.isArray(step.asset_ids) && step.asset_ids.length ? { asset_ids: step.asset_ids } : {}),
            ...(step.clip_id ? { clip_id: step.clip_id } : {}),
        }, { source_step_id: step.step_id, symbolic_refs: filename === '$uploaded_file' ? ['$uploaded_file'] : [], description: step.asset_id ? `Remove background noise (asset ${step.asset_id})` : 'Remove background noise' }),
    ]);
}

// R92: voice enhancement in one pass (high-pass, denoise, gentle compression,
// loudness to -16 LUFS). Separate denoise then normalize would each start
// from the original file, so the second would undo the first.
function compileEnhanceAudio(step, ctx) {
    const filename = step.file_path || '$uploaded_file';
    return ok(step.step_id, [
        cmd(ENGINE.API, 'audioEnhance', {
            endpoint: '/api/audio/enhance',
            method: 'POST',
            payload: {
                filename,
                sourceAssetId: step.asset_id || null,
                sourceClipId: step.source_clip_id || step.clip_id || null,
                clipScopeOnly: Boolean(step.clip_scope_only),
                expectedSourceDuration: Number(step.source_duration) || null,
            },
            ...(step.asset_id ? { asset_id: step.asset_id } : {}),
            ...(Array.isArray(step.asset_ids) && step.asset_ids.length ? { asset_ids: step.asset_ids } : {}),
            ...(step.clip_id ? { clip_id: step.clip_id } : {}),
            optional: !!step.optional,
        }, { source_step_id: step.step_id, symbolic_refs: filename === '$uploaded_file' ? ['$uploaded_file'] : [], description: step.asset_id ? `Enhance the voice (asset ${step.asset_id})` : 'Enhance the voice (denoise, level, loudness)' }),
    ]);
}

// ── NEW: remove_repeated_takes ─────────────────────────────────────────────────

/**
 * Detects repeated takes / speaker restarts and cuts them.
 * Routes to ENGINE.API → /api/ai/detect-repeated-takes.
 * If that endpoint doesn't exist yet, the API call returns gracefully
 * and the executor moves on — no crash.
 */
function compileRemoveRepeatedTakes(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.API, 'detectRepeatedTakes', {
            endpoint: '/api/ai/detect-repeated-takes',
            method: 'POST',
            payload: {
                filename: '$uploaded_file',
                lookback_window: step.lookback_window || 60,
                similarity_threshold: step.similarity_threshold || 0.72,
            },
            // Part of a larger clean-up: "no re-takes found" is not a failure.
            optional: !!step.optional,
            // A clean-up of one selected clip names its recording.
            ...(step.asset_id ? { asset_id: step.asset_id } : {}),
        }, {
            source_step_id: step.step_id,
            symbolic_refs: ['$uploaded_file'],
            description: 'Detect and remove repeated takes / restart moments',
        }),
    ]);
}

// ── NEW: identify_quotable_moments ─────────────────────────────────────────────

/**
 * FIX: This was compiled as `skip(...)` — analysis-only, no commands emitted.
 *      It deposited a `quotable_moments_config` computed value that nothing
 *      downstream ever read (confirmed: no other reference to that key
 *      anywhere in the codebase), so the "best standalone clips for
 *      repurposing" the plan's own approval message promised were identified
 *      and then silently thrown away — the long-form pipeline never actually
 *      produced repurposable clips.
 *
 * Now emits a real ENGINE.STORE command. MediaExecutionEngine delegates
 * 'identify_quotable_moments' to VideoEditorTools.identifyQuotableMoments(),
 * which re-derives the candidate segments from ContentAnalyzer's cached
 * analysis and lands each one as an independent clip on a dedicated
 * "Highlights" track — the main edited timeline is left untouched.
 */
function compileIdentifyQuotableMoments(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'identify_quotable_moments', {
            min_duration: step.min_duration || 15,
            max_duration: step.max_duration || 90,
            min_importance: step.min_importance || 0.6,
            max_results: step.max_results || 5,
        }, {
            source_step_id: step.step_id,
            description: 'Extract the best standalone moments as separate clips for repurposing',
        }),
    ], {
        key: 'quotable_moments_config',
        value: {
            min_duration: step.min_duration || 15,
            max_duration: step.max_duration || 90,
            min_importance: step.min_importance || 0.6,
            max_results: step.max_results || 5,
        },
    });
}

// ── Effect commands ────────────────────────────────────────────────────────────

// R89 transition pack. Mirrors TRANSITION_DEFAULT_DURATION / LEGACY_TRANSITIONS
// in motion/TransitionFX.js (this file stays import-free; the regression suite
// checks the two tables agree). EditPlanner resolves free text ("whip",
// "speed lines") before it gets here.
// This table MUST match TransitionFX.TRANSITION_DEFAULT_DURATION. It is
// duplicated here because the compiler must not import a client module, and
// scripts/test_transitions_templates.mjs asserts the two are deep-equal —
// which is exactly what caught R115 adding four types to one and not the
// other. Add a transition in both places or not at all.
const TRANSITION_PACK_DURATIONS = {
    'flash': 0.3, 'dip': 0.6, 'whip-left': 0.36, 'whip-right': 0.36,
    'zoom-punch': 0.4, 'glitch': 0.32, 'speed-lines': 0.5,
    'circle-wipe': 0.52, 'bar-wipe': 0.44, 'blinds': 0.5, 'diagonal-wipe': 0.46,
    'soft-blur': 0.5, 'push-left': 0.44, 'push-right': 0.44, 'color-flash': 0.3,
};
const TRANSITION_LEGACY = { fade: 'dip', crossfade: 'dip', dissolve: 'dip', slide: 'whip-left', wipe: 'whip-left', zoom: 'zoom-punch' };

function compileAddTransition(step, ctx) {
    const raw = step.type || 'dip';
    const type = TRANSITION_PACK_DURATIONS[raw] ? raw : TRANSITION_LEGACY[raw];
    if (!type) {
        return validationError(step.step_id, `Unknown transition type "${raw}". Use one of: ${Object.keys(TRANSITION_PACK_DURATIONS).join(', ')}`, VALIDATION_ERRORS.INVALID_ENUM);
    }
    const duration = Number(step.duration) > 0 ? Number(step.duration) : TRANSITION_PACK_DURATIONS[type];
    const clipIds = step.clip_id === '$ALL_CLIPS'
        // A transition is attached to the outgoing clip. Exclude the last
        // clip in each track, not the first; slice(1) missed the opening cut
        // and put a transition on the final clip where no cut follows.
        ? (ctx?.state?.tracks || []).filter(track => track.type === 'video').flatMap(track => [...(track.clips || [])]
            .sort((a, b) => (Number(a.start) || 0) - (Number(b.start) || 0))
            .slice(0, -1).map(clip => clip.id).filter(Boolean))
        : [step.clip_id || '$first_clip'];
    if (!clipIds.length) return validationError(step.step_id, 'No video clips are available for the transition', VALIDATION_ERRORS.MISSING_FIELD);
    return ok(step.step_id, clipIds.map(clipId =>
        cmd(ENGINE.STORE, 'addTransition', { clipId, type, duration },
            { source_step_id: step.step_id, description: `Add ${type} transition` })
    ));
}

function compileAddFilter(step, ctx) {
    const clipIds = step.clip_id === '$ALL_CLIPS'
        ? (ctx?.state?.tracks || []).filter(track => track.type === 'video').flatMap(track => (track.clips || []).map(clip => clip.id).filter(Boolean))
        : [step.clip_id || '$first_clip'];
    if (!clipIds.length) return validationError(step.step_id, 'No video clips are available for the effect', VALIDATION_ERRORS.MISSING_FIELD);
    return ok(step.step_id, clipIds.map(clipId =>
        cmd(ENGINE.STORE, 'addFilter', { clipId, filterType: step.filter_type, intensity: step.intensity ?? 0.5 },
            { source_step_id: step.step_id, description: `Add ${step.filter_type} filter` })
    ));
}

function compileAddText(step, ctx) {
    if (!step.text || !String(step.text).trim()) {
        return validationError(step.step_id, 'Text content required', VALIDATION_ERRORS.MISSING_FIELD);
    }
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'addTextOverlay', {
            text: String(step.text).trim(),
            position: step.position || 'center',
            duration: step.duration || 5.0,
            style: step.style || 'default',
            ...(Number.isFinite(Number(step.start)) && Number(step.start) >= 0 ? { start: Number(step.start) } : {}),
            ...(typeof step.color === 'string' && step.color.trim() ? { color: step.color.trim() } : {}),
            ...(step.clip_id ? { clipId: step.clip_id } : {}),
        },
            { source_step_id: step.step_id, description: `Add text: "${step.text}"` }),
    ]);
}

function compileAddCaption(step, ctx) {
    if (!step.text || !String(step.text).trim()) {
        return validationError(step.step_id, 'Caption text required', VALIDATION_ERRORS.MISSING_FIELD);
    }
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'addTextOverlay', { text: String(step.text).trim(), position: step.position || 'bottom', duration: step.duration || 3.0, style: step.style || 'subtitle' },
            { source_step_id: step.step_id, description: `Add caption: "${step.text}"` }),
    ]);
}

function compileColorGrade(step, ctx) {
    if (!step.adjustments || typeof step.adjustments !== 'object' || Array.isArray(step.adjustments)) {
        return validationError(step.step_id, 'Color grade adjustments must be an object', VALIDATION_ERRORS.MISSING_FIELD);
    }
    const clipId = step.clip_id || step.clipId || '$first_clip';
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'applyColorGrade', { clipId, adjustments: step.adjustments },
            { source_step_id: step.step_id, description: `Apply color grade${clipId === '$ALL_CLIPS' ? ' to all clips' : ''}` }),
    ]);
}

function compileVisualColorGrade(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'reviewColorGrade', {
            direction: String(step.direction || ctx?.originalPrompt || '').slice(0, 600),
            target: step.target === 'clip' ? 'selected' : 'all',
        }, { source_step_id: step.step_id, description: 'Visually inspect and color grade the footage' }),
    ]);
}

function compileAutoCaptions(step, ctx) {
    // Keep the requested output language attached even when a planner emits
    // camelCase constraints, or omits the normalized step field altogether.
    // The original prompt is the last-resort source of truth for direct chat
    // commands such as "add captions in English".
    const targetLanguage = step.target_language
        || step.targetLanguage
        || ctx.intent?.constraints?.targetLanguage
        || ctx.intent?.constraints?.target_language
        || extractCaptionTargetLanguage(ctx.intent?.originalPrompt);
    const filename = step.file_path || '$uploaded_file';
    return ok(step.step_id, [
        cmd(ENGINE.API, 'autoCaptions', {
            endpoint: '/api/captions/generate',
            method: 'POST',
            payload: {
                filename, language: step.language || 'auto', style: step.style || 'default',
                ...(step.asset_id ? { assetId: step.asset_id } : {}),
                ...(targetLanguage ? { targetLanguage } : {}),
                ...(step.scope === 'range' ? { scope: 'range', rangeStart: step.range_start, rangeEnd: step.range_end } : {}),
                ...(step.scope === 'clip' && step.clip_id ? { scope: 'clip', clipId: step.clip_id } : {}),
            },
        }, { source_step_id: step.step_id, symbolic_refs: filename === '$uploaded_file' ? ['$uploaded_file'] : [], description: 'Generate auto-captions' }),
    ]);
}

// R124 — apply_caption_style: looks up a CAPTION_STYLES preset by id and runs
// it through the SAME captionPackUpdates() builder the desktop/mobile style
// pickers use (see captionStylePacks.js's own header comment on why there is
// exactly one builder, not three divergent ones), so an AI-driven style pick
// behaves identically to a human picking it from the Styles menu.
function compileApplyCaptionStyle(step, ctx) {
    const style = packById(step.styleId);
    if (!style) {
        return skip(step.step_id, `Unknown caption style id "${step.styleId}" — skipped`);
    }
    const updates = captionPackUpdates(style, { highlight: step.highlight !== false });
    if (!updates) {
        return skip(step.step_id, 'Caption style produced no field updates — skipped');
    }
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'applyCaptionStyleToAll', updates,
            { source_step_id: step.step_id, description: `Apply the "${style.name}" caption style` }),
    ]);
}

// ── Export commands ─────────────────────────────────────────────────────────────

function compileValidateExportSettings(step, ctx) {
    const validFormats = ['mp4', 'mov', 'webm', 'gif'];
    const validQualities = ['4k', '1080p', '720p', '480p'];
    const fmtErr = requireEnum(step.format, validFormats, 'export format');
    if (fmtErr) return validationError(step.step_id, fmtErr, VALIDATION_ERRORS.INVALID_ENUM);
    const qErr = requireEnum(step.quality, validQualities, 'export quality');
    if (qErr) return validationError(step.step_id, qErr, VALIDATION_ERRORS.INVALID_ENUM);
    return skip(step.step_id, 'Export settings validated');
}

function compilePrepareExport(step, ctx) {
    const qualityMap = {
        '4k': { width: 3840, height: 2160, bitrate: '50M' },
        '1080p': { width: 1920, height: 1080, bitrate: '10M' },
        '720p': { width: 1280, height: 720, bitrate: '5M' },
        '480p': { width: 854, height: 480, bitrate: '2M' },
    };
    const q = qualityMap[step.quality] || qualityMap['1080p'];
    return ok(step.step_id, [
        cmd(ENGINE.MEDIABUNNY, 'convertFormat', { format: step.format || 'mp4', codec: step.codec || 'h264', audioCodec: step.audio_codec || 'aac', width: q.width, height: q.height, bitrate: q.bitrate },
            { source_step_id: step.step_id, description: `Export ${step.quality || '1080p'} ${step.format || 'mp4'}` }),
    ]);
}

function compileQueueExport(step, ctx) {
    return ok(step.step_id, [
        // Export jobs are created by IDELayout's established FFmpeg flow. The
        // old /api/export/queue endpoint never existed, so ROKA's export step
        // silently targeted a dead route. Opening the existing modal keeps
        // format/resolution selection and the user's final Export confirmation
        // in the same place as a manual export.
        cmd(ENGINE.STORE, 'open_export_modal', {
            format: step.format || null,
            platform: step.platform || null,
            resolution: step.resolution || (/^\d{3,4}p$/i.test(String(step.quality || '')) ? String(step.quality).toLowerCase() : null),
        }, { source_step_id: step.step_id, description: 'Open export settings for review' }),
    ]);
}

// ── Undo / Redo ────────────────────────────────────────────────────────────────

function compileUndo(step) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'undo', {}, { source_step_id: step.step_id, description: 'Undo' }),
    ]);
}

function compileRedo(step) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'redo', {}, { source_step_id: step.step_id, description: 'Redo' }),
    ]);
}

// ── Long-Form AI operations ────────────────────────────────────────────────────

/**
 * Compiles a seek_to step → ENGINE.STORE action so the executor moves the playhead.
 */
function compileSeekTo(step, ctx) {
    const time = typeof step.time === 'number' ? step.time : 0;
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'seek_to', { time },
            { source_step_id: step.step_id, description: `Seek to ${time}s` }),
    ]);
}

/**
 * cut_segment — delegates to VideoEditorTools.cutSegment() at runtime.
 */
function compileCutSegment(step, ctx) {
    if (step.start === undefined || step.end === undefined) {
        return validationError(step.step_id, 'cut_segment requires start and end', VALIDATION_ERRORS.MISSING_FIELD);
    }
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'cutSegment', { start: step.start, end: step.end },
            { source_step_id: step.step_id, description: `Cut ${step.start.toFixed(1)}s–${step.end.toFixed(1)}s` }),
    ]);
}

/**
 * add_transitions_to_sections — compiles straight through to the store
 * command; VideoEditorTools.addTransitionsToSections (R130) does the real
 * work (picking which cuts get a transition). Before R130 this comment
 * read "runtime VideoEditorTools handles it" when nothing there actually
 * did — every call compiled fine and then threw "Unknown tool" at
 * execution time. See claude/add-transitions-unknown-tool-R130.md.
 */
function compileAddTransitionsToSections(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'add_transitions_to_sections', {
            type: step.type || 'fade',
            duration: step.duration || 0.5,
            apply_at: step.apply_at || 'section_boundaries',
        }, { source_step_id: step.step_id, description: `Add ${step.type || 'fade'} transitions` }),
    ]);
}

function compileAnalyzeStructure(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'analyzeStructure', { platform: step.platform || null, targetDuration: step.targetDuration || null },
            { source_step_id: step.step_id, description: 'Semantic content analysis' }),
    ]);
}

function compileLongFormEdit(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'longFormEdit', {
            editMode: step.editMode || 'CLEAN_EDIT',
            platform: step.platform || null,
            targetDuration: step.targetDuration || null,
            // R124
            captionBrief: step.captionBrief || null,
            // R125
            visualBrief: step.visualBrief || null,
        },
            { source_step_id: step.step_id, description: `Long-form edit (${step.editMode || 'CLEAN_EDIT'})` }),
    ]);
}

function compileLocateVisualTargets(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'locateVisualTargets', {
            query: step.query,
            ...(step.asset_id ? { assetId: step.asset_id } : {}),
        }, { source_step_id: step.step_id, description: `Find visual matches for “${step.query || 'target'}”` }),
    ]);
}

function compileSearchUploadedAssets(step, ctx) {
    const query = String(step.query || '').trim();
    if (!query) return validationError(step.step_id, 'Search query required', VALIDATION_ERRORS.MISSING_FIELD);
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'searchUploadedAssets', { query }, {
            source_step_id: step.step_id,
            description: `Search Media Bin for “${query}”`,
        }),
    ]);
}

function compileApplyTargetRanges(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'applyTargetRanges', {
            operation: step.operation,
            targetIds: step.target_ids || [],
            confirmed: step.confirmed === true,
        }, { source_step_id: step.step_id, description: `Apply ${step.operation || 'edit'} to reviewed target ranges` }),
    ]);
}

function compileSmartCleanup(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'smart_cleanup', {},
            { source_step_id: step.step_id, description: 'Semantic cleanup — remove repetitions and false starts' }),
    ]);
}

function compileFindHook(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'findHook', {}, { source_step_id: step.step_id, description: 'Find best hook moment' }),
    ]);
}

function compilePlaceContextualBroll(step, ctx) {
    // R126 — this used to hardcode {} here, silently dropping ANY args a
    // planner step set (wordSync, events, layout, and now autoLayout —
    // see LongFormEditPlanner._visualSteps). There were no callers passing
    // step.args through this path before R126, so this was latent rather
    // than an active regression, but it meant step.args was dead on arrival
    // for this action specifically while every sibling atomic-store action
    // forwarded its args normally.
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'placeContextualBroll', step.args || {}, { source_step_id: step.step_id, description: 'Match b-roll to spoken dialogue' }),
    ]);
}

function compileFetchStockBroll(step, ctx) {
    if (!step.query || !String(step.query).trim()) return skip(step.step_id, 'fetch_stock_broll requires a query');
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'fetchStockBroll', { query: step.query },
            { source_step_id: step.step_id, description: `Fetch stock footage: "${step.query}"` }),
    ]);
}

function compileReorderClips(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'reorder_clips', { prompt: step.prompt || '' },
            { source_step_id: step.step_id, description: `Reorder clips: "${(step.prompt || '').slice(0, 40)}"` }),
    ]);
}

function compileReorderSegment(step, ctx) {
    const clipRef = step.clip_id || '$first_clip';
    const trackRef = step.track_id || `$track_of(${clipRef})`;
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'reorderSegment', { clipId: clipRef, trackId: trackRef, targetPosition: step.targetPosition ?? 0 },
            { source_step_id: step.step_id, symbolic_refs: [clipRef, trackRef].filter(v => String(v).startsWith('$')), description: `Reorder segment to ${step.targetPosition ?? 0}s` }),
    ]);
}

function compileChat(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'chat', { message: step.message },
            { source_step_id: step.step_id, description: `Chat: ${step.message.substring(0, 20)}...` }),
    ]);
}

function compileCreateBrollTrack(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'createBrollTrack', { trackId: step.track_id },
            { source_step_id: step.step_id, description: 'Create B-Roll track' }),
    ]);
}

function compileMoveClipToTrack(step, ctx) {
    if (!step.clip_id)      return skip(step.step_id, 'move_clip_to_track requires clip_id');
    if (!step.from_track_id) return skip(step.step_id, 'move_clip_to_track requires from_track_id');
    if (!step.to_track_id)  return skip(step.step_id, 'move_clip_to_track requires to_track_id');
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'moveClipToTrack',
            { fromTrackId: step.from_track_id, clipId: step.clip_id, toTrackId: step.to_track_id },
            { source_step_id: step.step_id, description: step.reason || `Move clip ${step.clip_id} to b-roll track` }),
    ]);
}

// ── Split speakers — "separate the two people" ────────────────────────────────
// Delegates to the split_speakers case in MediaExecutionEngine which:
//   1. Queues a diarize job (Node → Python diarize-service via multipart upload)
//   2. Polls until done → {words, speakers}
//   3. Calls /api/interview/build-tracks → {tracks: [{speaker, clips}]}
//   4. Creates one video track per speaker and fills it with their clips
function compileSplitSpeakers(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'split_speakers', { language: step.language || null },
            { source_step_id: step.step_id, description: 'Split video into per-speaker tracks (WhisperX + pyannote)' }),
    ]);
}

// ── Remove speaker — "remove the interviewer / guest" ────────────────────────
// MediaExecutionEngine looks up the speaker by role in speakerMap, groups their
// word timestamps into segments, and cuts each one from the timeline.
function compileRemoveSpeaker(step, ctx) {
    const role      = step.role      || step.parameters?.role      || null;
    const speakerId = step.speakerId || step.parameters?.speakerId || null;
    if (!role && !speakerId) {
        return validationError(step.step_id, 'remove_speaker requires role (interviewer|guest) or speakerId', VALIDATION_ERRORS.MISSING_FIELD);
    }
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'remove_speaker', { role, speakerId },
            { source_step_id: step.step_id, description: `Remove ${role || speakerId} from timeline` }),
    ]);
}

// ── Semantic cut — "remove the part where I hesitate to say X" ──────────────
// GPT-4o resolves the target segment from SpeakerWordTimestamps in context and
// returns { start, end } in the plan. Executor performs the cut.
function compileSemanticCut(step, ctx) {
    const description = step.description || step.parameters?.description || '';
    const start       = step.start       ?? step.parameters?.start       ?? null;
    const end         = step.end         ?? step.parameters?.end         ?? null;
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'semantic_cut', { description, start, end },
            { source_step_id: step.step_id, description: `Semantic cut: ${description.slice(0, 60)}` }),
    ]);
}

// ── Zoom rhythm — "make it feel multi-camera" ─────────────────────────────────
// Delegates to the rhythm_zoom case in MediaExecutionEngine.executeStoreAction,
// which calls /api/interview/rhythm-zoom and applies scale keyframes directly.
function compileRhythmZoom(step, ctx) {
    const VALID_STYLES = ['subtle', 'dynamic', 'cinematic'];
    const style = VALID_STYLES.includes(step.style) ? step.style : 'dynamic';
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'rhythm_zoom', { style },
            { source_step_id: step.step_id, description: `Zoom rhythm — ${style} style` }),
    ]);
}

// ── Smart zoom (Ken Burns / punch-ins) — long-form planner's animation step ────
// FIX: LongFormEditPlanner emits an `apply_smart_zoom` step in every edit mode
//      (CLEAN_EDIT, YOUTUBE_OPTIMIZED, FULL_BUILD), but this action had no
//      COMMAND_MAP entry — every long-form job silently dropped it via
//      compileFallback ("Unknown action: apply_smart_zoom") while still
//      reporting "✓ Long-form edit complete" for the steps that DID compile.
//      MediaExecutionEngine already has a real handler for this exact command
//      (see the 'apply_smart_zoom' case in executeStoreAction, which delegates
//      to VideoEditorTools.applySmartZoom() → ZoomAnalyzer.generateZoomEvents())
//      — compilation just never emitted the command that would reach it.
function compileApplySmartZoom(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'apply_smart_zoom', {},
            { source_step_id: step.step_id, description: 'Apply context-aware zoom keyframes (Ken Burns / punch-ins)' }),
    ]);
}

// ── Semantic clip organizer — "organize my clips / auto-arrange" ───────────────
// Delegates to the organize_clips case in MediaExecutionEngine.executeStoreAction.
// Extracts one frame per asset via server-side ffmpeg, classifies with GPT-4o-mini
// Vision, then reorders clips on the timeline to match the recommended narrative order.
//
// FIX: step.storyHints threads a DirectorIntelligence proposal's finding
// (buried hook / through-line issue, from the stored story_intelligence row)
// through to the organize-clips request body, so a re-organize triggered from
// that proposal carries the SPECIFIC finding forward instead of running the
// exact same context-free ordering pass the first organize already ran.
function compileOrganizeClips(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'organize_clips', { storyHints: step.storyHints || null },
            { source_step_id: step.step_id, description: 'Analyze and auto-organize clips by semantic content' }),
    ]);
}

// ── Atomic store-op factory ───────────────────────────────────────────────────
// Atomic commands (R23) compile to exactly one STORE command, so they share a
// factory instead of each getting a near-identical compiler function.
//
// FIX: this returned a bare array instead of the ok()-shaped
// { outcome, step_id, commands } object every other compiler in this file
// returns. CommandCompiler.compile()'s loop reads `result.outcome` and
// `result.commands` — on a bare array both are undefined, so the switch on
// result.outcome matches none of OK/SKIP/VALIDATION_ERROR/FALLBACK_USED,
// nothing is pushed to `commands`, no error is logged, and compile() reports
// success with 0 commands. That silently no-op'd every command built on this
// factory — detect_speakers, detect_scene, apply_angle, and (newly, before
// this fix) animate_automatically — the exact "looks done, changes nothing"
// failure this codebase has hit before with apply_smart_zoom (see above).
function compileAtomicStore(action, description) {
    return (step, ctx) => ok(step.step_id, [
        cmd(ENGINE.STORE, action, { ...(step.args || {}) },
            { source_step_id: step.step_id, description }),
    ]);
}

// ── Atomic spatial crop ───────────────────────────────────────────────────────
// Pure STORE op: sets clip.virtualCam. Kept separate from virtual_multicam so a
// user can reframe without triggering diarization, splitting or angle logic.
function compileCropClip(step, ctx) {
    // FIX: was returning a bare array — see compileAtomicStore's comment
    // above for why that silently produced 0 commands in compile().
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'crop_clip',
            { amount: step.amount ?? 1.5, speaker: step.speaker ?? null },
            { source_step_id: step.step_id,
              description: `Crop to ${Math.round((step.amount ?? 1.5) * 100)}%${step.speaker ? ` on ${step.speaker}` : ''}` }),
    ]);
}

function compileResetCrop(step, ctx) {
    // FIX: same bare-array bug as compileCropClip above.
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'reset_crop', {},
            { source_step_id: step.step_id, description: 'Reset framing to full frame' }),
    ]);
}

// ── Virtual multicam — "interview close shots / cut between speakers" ──────────
// Uses diarization data already in the store (from split-speakers or AssemblyAI)
// to assign camera angle metadata (wide / close_host / close_guest) to each
// timeline clip. PlaybackEngine applies the crop region at render time.
function compileVirtualMulticam(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'virtual_multicam', step.parameters || step.args || {},
            { source_step_id: step.step_id, description: 'Create virtual multicam angles from diarized interview footage' }),
    ]);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// ── Asset Engine commands (Creative Asset Intelligence System) ─────────────────
// All pure + synchronous — compile to ENGINE.API or ENGINE.STORE, never fetch.

function compileSearchAssets(step, ctx) {
    const q = step.query || step.q || '';
    return ok(step.step_id, [
        cmd(ENGINE.API, 'searchAssets', {
            endpoint: '/api/audio/search',
            method:   'POST',
            payload:  {
                query:      q,
                assetTypes: step.asset_types || step.assetTypes || null,
                intents:    step.intents    || null,
                limit:      step.limit      || 10,
            },
        }, { source_step_id: step.step_id, description: `Search assets: "${q}"` }),
    ]);
}

function compileSearchSFX(step, ctx) {
    return compileSearchAssets(
        { ...step, asset_types: ['SOUND_EFFECT'], query: step.query || step.sfx_query || '' },
        ctx
    );
}

function compileSearchLUTs(step, ctx) {
    const q = step.query || '';
    return ok(step.step_id, [
        cmd(ENGINE.API, 'searchLUTs', {
            endpoint: '/api/luts/search',
            method:   'POST',
            payload:  {
                query:         q,
                cinematicOnly: step.cinematic_only || false,
                limit:         step.limit || 10,
            },
        }, { source_step_id: step.step_id, description: `Search LUTs: "${q}"` }),
    ]);
}

function compileSearchPresets(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.API, 'searchPresets', {
            endpoint: '/api/presets',
            method:   'GET',
            payload:  { type: step.preset_type || null, limit: step.limit || 10 },
        }, { source_step_id: step.step_id, description: `Search presets${step.preset_type ? ` (${step.preset_type})` : ''}` }),
    ]);
}

// FIX (R75): these two used to emit action 'setProjectLUT' — a store action
// MediaExecutionEngine has NO handler for at all (confirmed: zero references
// to 'setProjectLUT' anywhere in MediaExecutionEngine.js), so any compiled
// plan containing apply_lut/clear_lut silently did nothing. Separately,
// VideoEditorTools.applyLUT()/clearLUT() (reachable via the OTHER execution
// path, VideoEditorTools.execute()'s direct dispatch) only set the stale
// project-level CSS-filter preview, not real per-clip grading — also fixed
// this entry. Rather than have two divergent implementations, both compiled
// paths now emit the SAME action names VideoEditorTools.execute() already
// switches on, and MediaExecutionEngine delegates them to VideoEditorTools
// (see the long-form-semantic-actions delegation block), so there is exactly
// ONE real implementation of "apply a LUT."
function compileApplyLUT(step, ctx) {
    const lutId = step.lut_id || step.lutId || null;
    const query = step.query || '';
    // Typed requests ("apply a warm lut") only have a text description at
    // compile time — resolving it to an id requires a search call, which
    // CANNOT happen here (this compiler is pure/synchronous, no I/O). So
    // either a resolved lutId OR a query to resolve at execution time is
    // required; VideoEditorTools.applyLUT() does the actual search-then-apply
    // when lutId is absent.
    if (!lutId && !query) {
        return validationError(step.step_id, 'apply_lut requires lut_id or query', VALIDATION_ERRORS.MISSING_PARAM);
    }
    const applyToAll = !!(step.apply_to_all || step.applyToAll);
    const clipId = step.clip_id || step.clipId || null;
    if (!applyToAll && !clipId) return validationError(step.step_id, 'Select a clip or apply the colour look to all clips', VALIDATION_ERRORS.MISSING_FIELD);
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'apply_lut', { lutId, query, applyToAll, clipId },
            { source_step_id: step.step_id, description: lutId
                ? `Apply LUT: ${lutId}${applyToAll ? ' (all clips)' : ''}`
                : `Apply a LUT matching: "${query}"${applyToAll ? ' (all clips)' : ''}` }),
    ]);
}

function compileClearLUT(step, ctx) {
    const applyToAll = !!(step.apply_to_all || step.applyToAll);
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'clear_lut', { applyToAll },
            { source_step_id: step.step_id, description: 'Clear LUT' }),
    ]);
}

function compileAddSFX(step, ctx) {
    const sfxId    = step.sfx_id    || step.assetId  || null;
    const assetUrl = step.asset_url || step.url       || null;
    const atTime   = step.at_time   != null ? step.at_time : '$playhead';
    if (!sfxId && !assetUrl) {
        return validationError(step.step_id, 'add_sfx requires sfx_id or asset_url', VALIDATION_ERRORS.MISSING_PARAM);
    }
    return ok(step.step_id, [
        cmd(ENGINE.STORE, 'addSFX', {
            sfxId,
            assetUrl,
            trackId:  step.track_id || '$audio_track',
            atTime,
            volume:   step.volume   ?? 0.8,
            fadeIn:   step.fade_in  ?? 0,
            fadeOut:  step.fade_out ?? 0,
            label:    step.label    || 'SFX',
        }, { source_step_id: step.step_id, description: `Add SFX at ${atTime}s` }),
    ]);
}

function compileApplyPreset(step, ctx) {
    const presetId = step.preset_id || step.presetId || null;
    if (!presetId) return validationError(step.step_id, 'apply_preset requires preset_id', VALIDATION_ERRORS.MISSING_PARAM);
    const isFullEdit = step.preset_type === 'FULL_EDIT' || step.is_full_edit === true;
    return ok(step.step_id, [
        cmd(ENGINE.API, 'applyPreset', {
            endpoint:          `/api/presets/${presetId}/apply`,
            method:            'POST',
            payload:           {
                projectId: step.project_id || '$project_id',
                approved:  isFullEdit ? (step.approved ?? false) : true,
            },
            requires_approval: isFullEdit,
        }, { source_step_id: step.step_id, description: `Apply preset ${presetId}` }),
    ]);
}

function compileExportAudio(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.API, 'exportAudio', {
            endpoint: '/api/audio/export',
            method:   'POST',
            payload:  {
                projectId:  step.project_id || '$project_id',
                format:     step.format     || 'mp3',
                bitrate:    step.bitrate    || '192k',
                normalize:  step.normalize  ?? false,
                trimStart:  step.trim_start || null,
                trimEnd:    step.trim_end   || null,
            },
            stream: true, // executor triggers browser download
        }, { source_step_id: step.step_id, description: `Export audio as ${step.format || 'mp3'}` }),
    ]);
}

function compileRecommendSFX(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.API, 'recommendSFX', {
            endpoint:        '/api/audio/recommend/sfx',
            method:          'POST',
            payload:         { limit: step.limit || 5 },
            fire_and_forget: true,
        }, { source_step_id: step.step_id, description: 'Fetch SFX recommendations' }),
    ]);
}

function compileRecommendLUTs(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.API, 'recommendLUTs', {
            endpoint:        '/api/luts/recommend',
            method:          'POST',
            payload:         { limit: step.limit || 3 },
            fire_and_forget: true,
        }, { source_step_id: step.step_id, description: 'Fetch LUT recommendations' }),
    ]);
}

function compileRecommendPresets(step, ctx) {
    return ok(step.step_id, [
        cmd(ENGINE.API, 'recommendPresets', {
            endpoint:        '/api/presets/recommend',
            method:          'POST',
            payload:         { presetType: step.preset_type || null, limit: step.limit || 5 },
            fire_and_forget: true,
        }, { source_step_id: step.step_id, description: 'Fetch preset recommendations' }),
    ]);
}

// §7  COMMAND REGISTRY
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

const COMMAND_REGISTRY = new Map([
    // Computation steps
    ['validate_clip_exists', { compiler: compileValidateClipExists }],
    ['validate_track_exists', { compiler: compileValidateTrackExists }],
    ['get_playhead_position', { compiler: compileGetPlayheadPosition }],
    ['compute_split_timestamp', { compiler: compileComputeSplitTimestamp }],
    ['compute_trim_bounds', { compiler: compileComputeTrimBounds }],
    ['compute_segment_range', { compiler: compileComputeSegmentRange }],

    // Edit commands
    ['add_clip', { compiler: compileAddClip }],
    ['split_clip', { compiler: compileSplitClip }],
    ['remove_clip', { compiler: compileRemoveClip }],
    ['ripple_delete', { compiler: compileRippleDelete }],
    ['trim_clip_start', { compiler: compileTrimClip }],
    ['trim_clip_end', { compiler: compileTrimClip }],
    ['duplicate_clip', { compiler: compileDuplicateClip }],
    ['set_clip_speed', { compiler: compileSetSpeed }],
    ['set_aspect_ratio', { compiler: compileSetAspectRatio }],

    // Audio commands
    ['silence_removal', { compiler: compileSilenceRemoval }],
    ['adjust_volume', { compiler: compileAdjustVolume }],
    ['mute_clip', { compiler: compileMuteClip }],
    ['remove_filler_words', { compiler: compileRemoveFillerWords }],
    ['normalize_audio', { compiler: compileNormalizeAudio }],
    ['align_audio_waveform', { compiler: compileAtomicStore('align_audio_waveform', 'Align audio by acoustic waveform cross-correlation') }],
    ['denoise_audio', { compiler: compileDenoiseAudio }],
    ['audio_denoise', { compiler: compileDenoiseAudio }],  // alias

    // NEW long-form audio/analysis steps
    ['remove_repeated_takes', { compiler: compileRemoveRepeatedTakes }],
    ['identify_quotable_moments', { compiler: compileIdentifyQuotableMoments }],
    ['apply_smart_zoom', { compiler: compileApplySmartZoom }],

    // Interview / talking-head / clip organization
    ['edit_multicam_interview', { compiler: compileAtomicStore('edit_multicam_interview', 'Multi-camera speaker-driven auto-switching') }],
    ['interview_layout', { compiler: compileAtomicStore('interview_layout', 'Compose two on-screen interview speakers') }],
    ['set_speaker_identity', { compiler: compileAtomicStore('set_speaker_identity', 'Save confirmed interview speaker names') }],
    ['rhythm_zoom',      { compiler: compileRhythmZoom }],
    ['crop_clip',        { compiler: compileCropClip }],
    ['detect_speakers',  { compiler: compileAtomicStore('detect_speakers', 'Detect speakers (analysis only)') }],
    ['emphasize_keywords', { compiler: compileAtomicStore('emphasize_keywords', 'Highlight the key word of each caption') }],
    ['add_shadow',    { compiler: compileAtomicStore('add_shadow', 'Add a drop shadow') }],
    ['remove_shadow', { compiler: compileAtomicStore('remove_shadow', 'Remove the drop shadow') }],
    ['add_blur_zone',    { compiler: compileAtomicStore('add_blur_zone', 'Blur a zone of the frame') }],
    ['remove_blur_zone', { compiler: compileAtomicStore('remove_blur_zone', 'Remove the blur zone') }],
    ['add_template',              { compiler: compileAtomicStore('add_template', 'Add an animated template') }],
    ['addMotionComponent',        { compiler: compileAtomicStore('addMotionComponent', 'Add a motion graphics component') }],
    ['add_motion_component',       { compiler: compileAtomicStore('addMotionComponent', 'Add a motion graphics component') }],
    ['design_scene',              { compiler: compileAtomicStore('design_scene', 'Design a graphics sequence from the brief') }],
    ['open_design_studio',        { compiler: compileAtomicStore('open_design_studio', 'Open the Figma-class Design Studio') }],
    ['open_planner',              { compiler: compileAtomicStore('open_planner', 'Save this project and open the Planner') }],
    ['open_saved_design',         { compiler: compileAtomicStore('open_saved_design', 'Open this project’s saved design') }],
    ['apply_motion_effect_stack', { compiler: compileAtomicStore('apply_motion_effect_stack', 'Apply a footage effect stack') }],
    ['set_brand_kit',             { compiler: compileAtomicStore('set_brand_kit', 'Store the brand colours and fonts') }],
    ['storyboard_video',          { compiler: compileAtomicStore('storyboard_video', 'Plan and place graphics across the whole video') }],
    ['place_contextual_illustrations', { compiler: compileAtomicStore('place_contextual_illustrations', 'Place contextual animated vector illustrations') }],
    ['sync_cutaways',             { compiler: compileAtomicStore('sync_cutaways', 'Place cutaways and number pops on the words') }],
    ['extract_short',             { compiler: compileAtomicStore('extract_short', 'Keep the strongest moment as a short') }],
    ['speaker_intro_cards',       { compiler: compileAtomicStore('speaker_intro_cards', 'Add editable speaker introduction cards') }],
    ['apply_style_recipe',        { compiler: compileAtomicStore('apply_style_recipe', 'Apply a style recipe') }],
    ['compose_motion',            { compiler: compileAtomicStore('compose_motion', 'Write custom motion') }],
    ['apply_motion_expression',   { compiler: compileAtomicStore('apply_motion_expression', 'Apply an After Effects motion expression') }],
    ['set_track_matte',           { compiler: compileAtomicStore('set_track_matte', 'Set an alpha or luma track matte') }],
    ['set_layer_parent',          { compiler: compileAtomicStore('set_layer_parent', 'Link layer to parent transform') }],
    ['set_vector_trim',           { compiler: compileAtomicStore('set_vector_trim', 'Animate vector trim path draw-on') }],
    ['apply_aesthetic_preset',    { compiler: compileAtomicStore('apply_aesthetic_preset', 'Apply creator aesthetic styling') }],
    ['enhance_audio',             { compiler: compileEnhanceAudio }],
    ['repurpose_shorts',          { compiler: compileAtomicStore('repurpose_shorts', 'Find shorts for each platform') }],
    ['polish_short',              { compiler: compileAtomicStore('polish_short', 'Pro short finish') }],
    ['auto_sfx',                  { compiler: compileAtomicStore('auto_sfx', 'Add sound effects on the edit') }],
    ['place_sfx',                 { compiler: compileAtomicStore('place_sfx', 'Add a sound effect') }],
    ['add_sticker',               { compiler: compileAtomicStore('add_sticker', 'Add an icon or emoji') }],
    ['remove_background',         { compiler: compileAtomicStore('remove_background', 'Remove the background') }],
    ['zoom_speaker',              { compiler: compileAtomicStore('zoom_speaker', 'Zoom to the speaker') }],
    ['track_speaker',             { compiler: compileAtomicStore('track_speaker', 'Track the speaker') }],
    ['separate_speaker',          { compiler: compileAtomicStore('separate_speaker', 'Separate the speaker') }],
    ['layout_split_screen',       { compiler: compileAtomicStore('layout_split_screen', 'Split screen layout') }],
    ['layout_picture_in_picture', { compiler: compileAtomicStore('layout_picture_in_picture', 'Picture-in-picture layout') }],
    ['layout_fullscreen',         { compiler: compileAtomicStore('layout_fullscreen', 'Full-screen cutaway layout') }],
    ['clear_keywords',     { compiler: compileAtomicStore('clear_keywords', 'Remove key word highlights') }],
    ['clear_captions',     { compiler: compileAtomicStore('clear_captions', 'Remove all generated captions') }],
    ['detect_scene',     { compiler: compileAtomicStore('detect_scene', 'Analyse framing (analysis only)') }],
    ['apply_angle',      { compiler: compileAtomicStore('apply_angle', 'Apply planned camera angles') }],
    // R68 — AI Animation Intelligence. No params: MediaExecutionEngine's
    // 'animate_automatically' case reads the live store itself and calls
    // POST /api/audio/animate-automatically. This entry was the missing
    // link — the plan/execution handler existed, but with no COMMAND_MAP
    // entry here, compile() fell through to compileFallback and the whole
    // command silently did nothing (same class of bug as apply_smart_zoom above).
    ['animate_automatically', { compiler: compileAtomicStore('animate_automatically', 'Animate automatically — apply motion to the most interesting/relevant moments') }],
    ['reset_crop',       { compiler: compileResetCrop }],
    ['split_speakers',   { compiler: compileSplitSpeakers }],
    ['remove_speaker',   { compiler: compileRemoveSpeaker }],
    ['semantic_cut',     { compiler: compileSemanticCut }],
    ['organize_clips',   { compiler: compileOrganizeClips }],
    ['virtual_multicam', { compiler: compileVirtualMulticam }],

    // Effect commands
    ['add_transition', { compiler: compileAddTransition }],
    ['add_filter', { compiler: compileAddFilter }],
    ['add_text_overlay', { compiler: compileAddText }],
    ['add_caption', { compiler: compileAddCaption }],
    ['color_grade', { compiler: compileColorGrade }],
    ['visual_color_grade', { compiler: compileVisualColorGrade }],
    ['auto_captions', { compiler: compileAutoCaptions }],
    ['translate_captions', { compiler: compileAtomicStore('translate_captions', 'Translate selected or existing captions') }],
    ['apply_caption_style', { compiler: compileApplyCaptionStyle }],
    ['format_caption_track', { compiler: compileAtomicStore('applyCaptionTrackFormat', 'Format every caption in the track') }],

    // Export commands
    ['validate_export_settings', { compiler: compileValidateExportSettings }],
    ['prepare_export', { compiler: compilePrepareExport }],
    ['queue_export', { compiler: compileQueueExport }],
    ['open_export_modal', { compiler: compileQueueExport }],
    ['prepare_social_post', { compiler: step => ok(step.step_id, [cmd(ENGINE.STORE, 'prepare_social_post', {
        platform: step.args?.platform || null,
        request: step.args?.request || '',
    }, { source_step_id: step.step_id, description: 'Open a Planner post draft for review' })]) }],
    ['list_scheduled_posts', { compiler: step => ok(step.step_id, [cmd(ENGINE.STORE, 'list_scheduled_posts', {}, {
        source_step_id: step.step_id, description: 'Read upcoming Planner posts',
    })]) }],

    // Long-Form AI
    ['analyze_structure', { compiler: compileAnalyzeStructure }],
    ['long_form_edit', { compiler: compileLongFormEdit }],
    ['locate_visual_targets', { compiler: compileLocateVisualTargets }],
    ['search_uploaded_assets', { compiler: compileSearchUploadedAssets }],
    ['apply_target_ranges', { compiler: compileApplyTargetRanges }],
    ['smart_cleanup', { compiler: compileSmartCleanup }],
    ['find_hook', { compiler: compileFindHook }],
    ['place_contextual_broll', { compiler: compilePlaceContextualBroll }],
    ['fetch_stock_broll', { compiler: compileFetchStockBroll }],
    // R92: the legacy store path returned failure without real analysis;
    // every remove_repetition step (server plans included) now runs the real
    // retake detector.
    ['remove_repetition', { compiler: compileRemoveRepeatedTakes }],
    ['reorder_segment', { compiler: compileReorderSegment }],
    ['reorder_clips',   { compiler: compileReorderClips }],
    ['chat', { compiler: compileChat }],

    // Organize / B-Roll
    ['create_broll_track', { compiler: compileCreateBrollTrack }],
    ['move_clip_to_track', { compiler: compileMoveClipToTrack }],

    // Undo / Redo
    ['undo_action', { compiler: compileUndo }],
    ['redo_action', { compiler: compileRedo }],

    // Playback / navigation
    ['seek_to', { compiler: compileSeekTo }],

    // Additional long-form steps
    ['cut_segment', { compiler: compileCutSegment }],
    ['add_transitions_to_sections', { compiler: compileAddTransitionsToSections }],
    ['resume_failed_job', { compiler: compileAtomicStore('resume_failed_job', 'Continue the last edit from where it stopped') }], // R131
    ['create_video_from_script', { compiler: compileAtomicStore('create_video_from_script', 'Build a video from the script') }], // R132
    ['create_video_from_assets', { compiler: compileAtomicStore('create_video_from_assets', 'Build a video from uploaded images and footage') }],

    // Asset Engine — Creative Asset Intelligence System
    ['search_assets',     { compiler: compileSearchAssets }],
    ['search_sfx',        { compiler: compileSearchSFX }],
    ['search_luts',       { compiler: compileSearchLUTs }],
    ['search_presets',    { compiler: compileSearchPresets }],
    ['apply_lut',         { compiler: compileApplyLUT }],
    ['clear_lut',         { compiler: compileClearLUT }],
    ['add_sfx',           { compiler: compileAddSFX }],
    ['apply_preset',      { compiler: compileApplyPreset }],
    ['export_audio',      { compiler: compileExportAudio }],
    ['recommend_sfx',     { compiler: compileRecommendSFX }],
    ['recommend_luts',    { compiler: compileRecommendLUTs }],
    ['recommend_presets', { compiler: compileRecommendPresets }],
]);

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §8  FALLBACK COMPILER
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

function compileFallback(step, ctx) {
    const action = step.action;
    console.warn(`[CommandCompiler] ⚠️ No registry entry for "${action}" — using fallback`);
    if (action && typeof action === 'string') {
        const args = { ...step };
        delete args.action;
        delete args.step_id;
        return fallbackUsed(step.step_id, [
            cmd(ENGINE.STORE, action, args, { source_step_id: step.step_id, description: `Fallback: ${action}` }),
        ], `Unregistered action "${action}" compiled via fallback`);
    }
    return validationError(step.step_id, `Unknown action: ${action}`, VALIDATION_ERRORS.UNKNOWN_ACTION);
}

// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
// §9  MAIN COMPILER
// ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

export class CommandCompiler {
    static compile(plan, stateSnapshot = {}, mediaMetadata = {}) {
        console.log(`[CommandCompiler] Compiling plan: ${plan?.plan_id}`);

        // Confidence gate — block only LOW confidence, not MEDIUM
        if (plan?.intent && plan.intent.confidence === 'LOW') {
            console.error(`[CommandCompiler] Cannot compile plan with LOW confidence.`);
            return {
                success: false,
                plan_id: plan?.plan_id,
                error: 'INTENT_ERROR: Cannot compile plan with LOW confidence. Clarification required.',
                commands: [],
                outcomes: [],
                stats: { ok: 0, skipped: 0, errors: 1, fallbacks: 0 },
            };
        }

        if (!plan || !plan.steps || plan.steps.length === 0) {
            console.error('[CommandCompiler] Empty or invalid plan');
            return {
                success: false,
                plan_id: plan?.plan_id,
                error: 'Empty or invalid plan',
                commands: [],
                outcomes: [],
                stats: { ok: 0, skipped: 0, errors: 1, fallbacks: 0 },
            };
        }

        const ctx = Object.freeze({
            state: stateSnapshot,
            mediaMetadata,
            intent: plan.intent || null,
            computedValues: {},
        });

        const commands = [];
        const outcomes = [];
        const stats = { ok: 0, skipped: 0, errors: 0, fallbacks: 0 };
        const deadline = performance.now() + COMPILE_TIMEOUT_MS;

        console.log(`[CommandCompiler] Processing ${plan.steps.length} steps...`);

        for (const step of plan.steps) {
            if (performance.now() > deadline) {
                console.error(`[CommandCompiler] ⏱ Timeout after ${COMPILE_TIMEOUT_MS}ms`);
                outcomes.push({ step_id: step.step_id, outcome: OUTCOME.TIMEOUT, detail: `Compilation exceeded ${COMPILE_TIMEOUT_MS}ms deadline` });
                stats.errors++;
                break;
            }

            try {
                const entry = COMMAND_REGISTRY.get(step.action);
                const compiler = entry ? entry.compiler : compileFallback;
                const result = compiler(step, ctx);

                if (result.computed) {
                    ctx.computedValues[result.computed.key] = result.computed.value;
                }

                outcomes.push({ step_id: result.step_id, outcome: result.outcome, detail: result.detail || null });

                switch (result.outcome) {
                    case OUTCOME.OK:
                        commands.push(...result.commands);
                        stats.ok++;
                        break;
                    case OUTCOME.SKIP:
                        stats.skipped++;
                        break;
                    case OUTCOME.VALIDATION_ERROR:
                        console.warn(`[CommandCompiler] ❌ Step ${step.step_id}: ${result.detail}`);
                        stats.errors++;
                        break;
                    case OUTCOME.FALLBACK_USED:
                        commands.push(...result.commands);
                        stats.fallbacks++;
                        break;
                }
            } catch (err) {
                console.error(`[CommandCompiler] Exception in step ${step.step_id}:`, err);
                outcomes.push({ step_id: step.step_id, outcome: OUTCOME.VALIDATION_ERROR, detail: err.message });
                stats.errors++;
            }
        }

        const success = stats.errors === 0;

        console.log(
            `[CommandCompiler] ${success ? '✅' : '❌'} Compiled: ${stats.ok} OK, ${stats.skipped} skipped, ${stats.errors} errors, ${stats.fallbacks} fallbacks → ${commands.length} commands`
        );

        return { success, plan_id: plan.plan_id, command_count: commands.length, commands, outcomes, stats };
    }

    static get registeredActions() {
        return [...COMMAND_REGISTRY.keys()];
    }

    static isRegistered(action) {
        return COMMAND_REGISTRY.has(action);
    }

    static register(action, compiler) {
        COMMAND_REGISTRY.set(action, { compiler });
    }
}

export default CommandCompiler;
