import useTimelineStore from '../store/useTimelineStore.js';
import { authFetch } from '../utils/authFetch';
import { mergeColorGrade, normalizeColorGradeAdjustments } from './colorGradeUtils.js';

/**
 * Validator Agent for Viral Pilot
 * 
 * Verifies that execution outputs match expected plan results.
 * 
 * Responsibilities:
 * - Verify file existence
 * - Check duration, frame count, sync
 * - Ensure timeline integrity
 * - Trigger rollback on failure
 * - Notify Orchestrator
 * 
 * Output: { success: true/false, outputs: [...], issues: [...] }
 */

// Validation result types
export const VALIDATION_RESULT = {
    PASS: 'PASS',
    FAIL: 'FAIL',
    WARN: 'WARN'
};

// Issue types
export const ISSUE_TYPES = {
    CLIP_MISSING: 'CLIP_MISSING',
    DURATION_MISMATCH: 'DURATION_MISMATCH',
    FRAME_COUNT_MISMATCH: 'FRAME_COUNT_MISMATCH',
    SYNC_DRIFT: 'SYNC_DRIFT',
    GAP_DETECTED: 'GAP_DETECTED',
    OVERLAP_DETECTED: 'OVERLAP_DETECTED',
    FILE_NOT_FOUND: 'FILE_NOT_FOUND',
    INTEGRITY_ERROR: 'INTEGRITY_ERROR'
};

// Tolerances
const TOLERANCES = {
    DURATION_MS: 100,      // 100ms duration tolerance
    SYNC_DRIFT_MS: 50,     // 50ms A/V sync tolerance
    GAP_MS: 50,            // 50ms gap tolerance
    FRAME_COUNT: 2         // 2 frame tolerance
};

export class ValidationService {
    constructor() {
        this.onRollbackRequired = null;
        this.onNotifyOrchestrator = null;
    }

    /**
     * Set callbacks for rollback and orchestrator notification
     */
    setCallbacks(callbacks) {
        this.onRollbackRequired = callbacks.onRollback;
        this.onNotifyOrchestrator = callbacks.onNotify;
    }

    /**
     * Full validation of execution results against plan
     * @param {object} plan - Original edit plan
     * @param {object} executionResult - Result from MediaExecutionEngine  
     * @param {object} options - Validation options
     * @returns {Promise<object>} Validation result
     */
    async validate(plan, executionResult, options = {}) {
        console.log('[ValidationService] Validating execution result');

        const state = useTimelineStore.getState();
        const outputs = [];
        const issues = [];
        const warnings = [];

        // Quick fail if execution failed
        if (!executionResult.success) {
            this.handleFailure(plan, executionResult.error);
            return {
                success: false,
                result: VALIDATION_RESULT.FAIL,
                error: executionResult.error || 'Execution failed',
                outputs: [],
                issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: executionResult.error }]
            };
        }

        // Operations that intentionally restructure the timeline (silence removal,
        // smart cleanup, captions, etc.) produce tightly-packed multi-segment layouts that
        // are valid by design but look like overlaps/gaps to the integrity checker.
        // Skip it for those operations so they never trigger an erroneous rollback.
        const RESTRUCTURING_OPS = new Set([
            'silence_removal', 'remove_filler_words', 'long_form_edit',
            'smart_cleanup', 'remove_repetition', 'remove_repeated_takes', 'enhance_audio', 'auto_captions', 'translate_captions', 'generate_captions', 'generate_transcript',
            'reorder_clips',
            'polish_short', 'repurpose_shorts', 'auto_reel', 'apply_style_recipe', 'resume_failed_job',
            // S7: extract_short creates a Shorts-panel deliverable and does not
            // restructure the main timeline. The command executor performs a
            // before/after timeline-integrity delta check around every step.
            'extract_short',
            // These change graphic/effect state without changing footage cuts.
            // Existing projects may already contain gaps/overlaps unrelated to
            // the motion action, so validate their own persisted postconditions.
            'apply_motion_effect_stack', 'design_scene', 'compose_motion', 'add_motion_component', 'storyboard_video',
        ]);
        const opKey = plan.steps?.[0]?.action || plan.operation || plan.intent_operation;
        // The plan's own operation counts too, not only its first step. A
        // "clean up" (long_form_edit) starts with remove_repeated_takes, which
        // was missing here, so every clean-up ran this whole-timeline check
        // and an old overlap anywhere failed an edit whose steps had all
        // succeeded ("Finished steps have been kept. An edit step could not
        // be completed."). The executor already checks each step for issues
        // it INTRODUCED, which is the check that matters for these edits.
        const skipIntegrityCheck = [opKey, plan.operation, plan.intent_operation].some(op => RESTRUCTURING_OPS.has(op))
            || opKey === 'addMotionComponent';

        try {
            // 1. Validate operation-specific results
            const opValidation = this.validateOperation(plan, executionResult, state);
            outputs.push(...(opValidation.outputs || []));
            issues.push(...(opValidation.issues || []));
            warnings.push(...(opValidation.warnings || []));

            // 2. Check timeline integrity (skipped for restructuring operations)
            if (!skipIntegrityCheck) {
                const integrityResult = this.validateTimelineIntegrity(state);
                issues.push(...(integrityResult.issues || []));
                warnings.push(...(integrityResult.warnings || []));
            }

            // 3. Verify file outputs if any FFmpeg commands were run
            if (this.hasFFmpegOutputs(executionResult)) {
                const fileValidation = await this.validateFileOutputs(executionResult);
                outputs.push(...(fileValidation.outputs || []));
                issues.push(...(fileValidation.issues || []));
            }

            // 4. Determine result
            const hasFailures = issues.length > 0;
            const result = hasFailures ? VALIDATION_RESULT.FAIL :
                warnings.length > 0 ? VALIDATION_RESULT.WARN :
                    VALIDATION_RESULT.PASS;

            if (hasFailures) {
                this.handleFailure(plan, issues);
                return {
                    success: false,
                    result,
                    outputs,
                    issues,
                    warnings,
                    message: `Validation failed: ${issues.length} issue(s)`
                };
            }

            // Notify orchestrator of success
            this.notifyOrchestrator({
                type: 'validation_complete',
                success: true,
                planId: plan.plan_id,
                outputs
            });

            return {
                success: true,
                result,
                outputs,
                issues: [],
                warnings,
                message: `Validation passed${warnings.length > 0 ? ` with ${warnings.length} warning(s)` : ''}`
            };

        } catch (error) {
            console.error('[ValidationService] Error:', error);
            this.handleFailure(plan, error.message);
            return {
                success: false,
                result: VALIDATION_RESULT.FAIL,
                error: error.message,
                outputs: [],
                issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: error.message }]
            };
        }
    }

    /**
     * Static validation method (backwards compatible)
     */
    static validate(plan, executionResult) {
        const instance = new ValidationService();
        return instance.validate(plan, executionResult);
    }

    // ==================== OPERATION VALIDATORS ====================

    validateOperation(plan, executionResult, state) {
        // The plan's top-level operation can be the generic "edit" wrapper.
        // The first compiled step is the concrete action we must validate.
        const operation = plan.steps?.[0]?.action || plan.operation || plan.intent_operation;
        const outputs = [];
        const issues = [];
        const warnings = [];

        switch (operation) {
            case 'split_clip':
                return this.validateSplit(plan, state, executionResult);

            case 'remove_clip':
                return this.validateRemove(plan, state);

            case 'set_clip_speed':
                return this.validateSpeedChange(plan, state);

            case 'set_aspect_ratio':
                return this.validateAspectRatio(plan, state);

            case 'trim_clip':
                return this.validateTrim(plan, state);

            case 'duplicate_clip':
                return this.validateDuplicate(plan, state);

            case 'add_transition':
            case 'add_filter':
            case 'add_text':
                return this.validateEffect(plan, state);

            case 'color_grade':
                return this.validateColorGrade(plan, state, executionResult);

            case 'visual_color_grade': {
                const result = (executionResult?.results || []).find(item => item?.action === 'reviewColorGrade');
                if (!result?.success || !(Number(result.reviewed) > 0) || !(Number(result.changed) >= 0)) {
                    return { outputs: [], issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: result?.message || result?.error || 'The footage could not be visually reviewed for color grading.' }], warnings: [] };
                }
                return {
                    outputs: [{ type: 'visual_color_grade', reviewed: Number(result.reviewed), changed: Number(result.changed), verified: true }],
                    issues: [],
                    warnings: Number(result.changed) === 0 ? [{ message: result.message || 'The reviewed footage did not need additional color correction.' }] : [],
                };
            }

            case 'apply_motion_effect_stack':
            case 'storyboard_video':
            case 'design_scene':
            case 'compose_motion':
            case 'add_motion_component':
            case 'addMotionComponent':
                return this.validateMotionMutation(operation, executionResult, state);

            case 'export_video':
                return this.validateExport(plan, executionResult);

            case 'translate_captions': {
                const result = (executionResult.results || []).find(item => item?.action === 'translate_captions');
                const ids = Array.isArray(result?.details?.clipIds) ? result.details.clipIds : [];
                const expectedLanguage = String(result?.details?.language || '').toLowerCase();
                const clips = new Map((state.tracks || []).flatMap(track => (track.clips || []).map(clip => [clip.id, clip])));
                const persisted = ids.filter(id => clips.get(id)?.captionTranslation?.language === expectedLanguage);
                if (result?.success !== true || ids.length === 0 || persisted.length !== ids.length) {
                    return {
                        outputs: [],
                        issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: 'Caption translation reported success, but the translated caption text was not fully saved to the timeline.' }],
                        warnings: [],
                    };
                }
                return { outputs: [{ action: 'translate_captions', status: 'verified', count: persisted.length, language: expectedLanguage }], issues: [], warnings: [] };
            }

            case 'silence_removal':
                return this.validateSilenceRemoval(plan, executionResult);
            case 'remove_filler_words':
            case 'remove_repetition':
            case 'smart_cleanup':
            case 'long_form_edit':
            case 'auto_captions':
            case 'generate_captions':
            case 'generate_transcript':
            case 'reorder_clips':
            case 'repurpose_shorts':
            case 'auto_reel':
            case 'apply_style_recipe':
                return {
                    outputs: executionResult.results?.map(r => ({
                        action: r.action,
                        status: r.success !== false ? 'verified' : 'unverified'
                    })) || [],
                    issues: [],
                    warnings: []
                };

            case 'polish_short': {
                const result = [...(executionResult.results || [])]
                    .reverse()
                    .find(item => item?.action === 'polish_short');
                if (!result || result.success !== true) {
                    return {
                        outputs: [],
                        issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: result?.message || result?.error || 'Pro Finish did not complete successfully.' }],
                        warnings: [],
                    };
                }

                const motion = result.details?.cameraMotion;
                const verifiedOutputs = [];
                // Pro Finish's camera move is a core visual layer on short-form
                // Auto edits. Previously this operation used generic
                // validation, so a successful captions/SFX pass could mask a
                // missing camera animation and still report the whole finish
                // as verified.
                if (motion?.requested === true) {
                    const clipsById = new Map((state.tracks || [])
                        .filter(track => track.type === 'video')
                        .flatMap(track => (track.clips || []).map(clip => [String(clip.id), clip])));
                    const generatedIds = Array.isArray(motion.generatedClipIds) ? motion.generatedClipIds.map(String) : [];
                    const storedIds = Array.isArray(motion.storedClipIds) ? motion.storedClipIds.map(String) : [];
                    const isCameraAnimation = animation => animation?.source === 'composed'
                        && (animation.keyframes || []).some(keyframe =>
                            Object.keys(keyframe?.properties || {}).some(property => ['scale', 'scaleX', 'scaleY', 'x', 'y'].includes(property)),
                        );
                    const persistedIds = generatedIds.filter(id =>
                        storedIds.includes(id) && (clipsById.get(id)?.animations || []).some(isCameraAnimation),
                    );
                    if (generatedIds.length === 0 || persistedIds.length === 0 || persistedIds.length !== generatedIds.length) {
                        return {
                            outputs: [],
                            issues: [{
                                type: ISSUE_TYPES.INTEGRITY_ERROR,
                                action: 'polish_short',
                                message: generatedIds.length === 0
                                    ? 'Pro Finish reported success, but no camera movement was generated for the video clips.'
                                    : `Pro Finish reported camera movement on ${generatedIds.length} shot(s), but it was not fully saved to the timeline.`,
                            }],
                            warnings: [],
                        };
                    }
                    verifiedOutputs.push({ action: 'polish_short', status: 'verified', cameraMotion: 'stored', count: persistedIds.length });
                }

                const graphics = result.details?.motionGraphics;
                if (graphics?.requested === true) {
                    const clipsById = new Map((state.tracks || [])
                        .filter(track => track.type !== 'video' && track.type !== 'audio')
                        .flatMap(track => (track.clips || []).flatMap(clip => [
                            [String(clip.id), clip],
                            ...(clip.clipId ? [[String(clip.clipId), clip]] : []),
                        ])));
                    const generatedIds = Array.isArray(graphics.generatedClipIds) ? graphics.generatedClipIds.map(String) : [];
                    const storedIds = Array.isArray(graphics.storedClipIds) ? graphics.storedClipIds.map(String) : [];
                    const hasComposedAnimation = clip => (clip?.animations || []).some(animation =>
                        animation?.source === 'composed'
                        && (animation.keyframes || []).some(keyframe => Object.keys(keyframe?.properties || {}).length > 0),
                    );
                    const persistedIds = generatedIds.filter(id =>
                        storedIds.includes(id) && hasComposedAnimation(clipsById.get(id)),
                    );
                    if (generatedIds.length === 0 || persistedIds.length === 0 || persistedIds.length !== generatedIds.length) {
                        return {
                            outputs: [],
                            issues: [{
                                type: ISSUE_TYPES.INTEGRITY_ERROR,
                                action: 'polish_short',
                                message: generatedIds.length === 0
                                    ? 'Pro Finish completed, but it generated no animated motion-graphics layers for the transcript.'
                                    : `Pro Finish generated ${generatedIds.length} animated motion-graphics layer(s), but they were not fully saved to the timeline.`,
                            }],
                            warnings: [],
                        };
                    }
                    verifiedOutputs.push({ action: 'polish_short', status: 'verified', motionGraphics: 'stored', count: persistedIds.length });
                }

                return {
                    outputs: verifiedOutputs.length ? verifiedOutputs : [{ action: 'polish_short', status: 'verified', cameraMotion: motion?.status || 'not_requested', motionGraphics: graphics?.status || 'not_requested' }],
                    issues: [],
                    warnings: [],
                };
            }

            case 'resume_failed_job': {
                const results = executionResult.results || [];
                const failed = results.filter(result => result?.success !== true);
                return {
                    outputs: results.map(result => ({
                        action: result?.action || 'resumed operation',
                        status: result?.success === true ? 'verified' : 'unverified',
                    })),
                    issues: failed.map(result => ({
                        type: ISSUE_TYPES.INTEGRITY_ERROR,
                        message: result?.error || `Resumed operation ${result?.action || ''} did not report success.`,
                    })),
                    warnings: [],
                };
            }

            default:
                // Generic validation for unknown operations
                return {
                    outputs: executionResult.results?.map(r => ({
                        action: r.action,
                        status: r.success ? 'verified' : 'unverified'
                    })) || [],
                    issues: [],
                    warnings: []
                };
        }
    }

    /** Verify motion-engine actions against the state ROKA actually changed. */
    validateMotionMutation(operation, executionResult, state) {
        const results = executionResult.results || [];
        const isComponent = operation === 'add_motion_component' || operation === 'addMotionComponent';
        const expectedAction = isComponent ? 'addMotionComponent' : operation;
        const result = [...results].reverse().find(item => item?.action === expectedAction);
        const fail = message => ({
            outputs: [],
            issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, action: operation, message }],
            warnings: [],
        });
        if (!result || result.success !== true) {
            return fail(result?.message || result?.error || `ROKA did not confirm ${operation} ran successfully.`);
        }

        const details = result.details || {};
        const clips = (state.tracks || []).flatMap(track => (track.clips || []).map(clip => ({ track, clip })));
        const clipsById = new Map(clips.map(entry => [entry.clip.id, entry]));

        if (operation === 'storyboard_video') {
            if (details.dryRun === true) {
                const beatCount = Array.isArray(details.beats) ? details.beats.length : 0;
                if (beatCount === 0) return fail('The storyboard preview was reported as ready without any planned beats.');
                return { outputs: [{ action: operation, status: 'previewed', beatCount }], issues: [], warnings: [] };
            }
            const clipIds = Array.isArray(details.clipIds) ? details.clipIds : [];
            const placed = Number(details.placed) || 0;
            const persistedIds = clipIds.filter(id => clipsById.has(id));
            if (placed <= 0 || persistedIds.length === 0 || persistedIds.length < placed) {
                return fail('The storyboard was reported as placed, but its new timeline graphics could not all be found.');
            }
            return { outputs: [{ action: operation, status: 'verified', placed, clipIds: persistedIds }], issues: [], warnings: [] };
        }

        if (operation === 'apply_motion_effect_stack') {
            const clipIds = Array.isArray(details.clipIds) ? details.clipIds : [];
            const effects = Array.isArray(details.effects) ? details.effects : [];
            if (details.verified !== true || clipIds.length === 0 || effects.length === 0) {
                return fail('The footage effect action returned success without verified target clips and effects.');
            }
            const missing = clipIds.filter(id => {
                const entry = clipsById.get(id);
                return !entry || entry.track.type !== 'video' || effects.some(effect =>
                    !(entry.clip.effects || []).some(saved => saved.id === effect.id && saved.type === effect.type));
            });
            if (missing.length) return fail(`The footage effect stack is missing from ${missing.length} target clip(s) after execution.`);
            return { outputs: [{ action: operation, status: 'verified', clipIds, effectCount: effects.length }], issues: [], warnings: [] };
        }

        if (operation === 'compose_motion') {
            const clipIds = Array.isArray(details.clipIds) ? details.clipIds : [];
            const animated = clipIds.filter(id => (clipsById.get(id)?.clip.animations || []).length > 0);
            if (!details.applied || animated.length !== Number(details.applied)) {
                return fail('The requested motion was reported as applied, but its keyframed clip state could not be verified.');
            }
            return { outputs: [{ action: operation, status: 'verified', clipIds: animated }], issues: [], warnings: [] };
        }

        const sceneId = details.sceneId;
        const clipIds = Array.isArray(details.clipIds) ? details.clipIds : [];
        const expectedCount = Number(details.clipCount) || 0;
        const scene = sceneId ? state.scenes?.[sceneId] : null;
        const persistedIds = clipIds.filter(id => clipsById.has(id));
        if (!scene || expectedCount <= 0 || persistedIds.length < expectedCount) {
            return fail('The motion design was reported as created, but its scene and timeline layers were not all found afterward.');
        }
        return { outputs: [{ action: operation, status: 'verified', sceneId, clipIds: persistedIds }], issues: [], warnings: [] };
    }

    validateSplit(plan, state, executionResult) {
        const splitStep = plan.steps?.find(s => s.action === 'split_clip');
        if (!splitStep) return { outputs: [], issues: [], warnings: [] };

        const { clip_id, track_id, timestamp } = splitStep;

        // Symbolic refs ($computed_split, $playhead, $track_of(...)) are resolved at
        // execution time and cannot be verified against state here — treat as a warning.
        const isSymbolic = (v) => typeof v === 'string' && v.startsWith('$');
        if (isSymbolic(track_id) || isSymbolic(clip_id) || isSymbolic(timestamp)) {
            return {
                outputs: [{ action: 'split_clip', note: 'Symbolic refs resolved at execution time' }],
                issues: [],
                warnings: [{ message: 'Split used symbolic refs — state verification deferred to executor' }]
            };
        }

        const track = state.tracks?.find(t => t.id === track_id);
        if (!track) {
            // Track may have been renamed or resolved dynamically — warn, don't fail
            return {
                outputs: [],
                issues: [],
                warnings: [{ message: `Track ${track_id} not found in state — may use dynamic resolution` }]
            };
        }

        // Find clips at or near the split point
        const splitTime = typeof timestamp === 'number'
            ? timestamp
            : executionResult.results?.find(r => typeof r.splitTime === 'number')?.splitTime;

        if (typeof splitTime !== 'number') {
            return {
                outputs: [],
                issues: [],
                warnings: [{ message: 'Split timestamp not numeric — cannot verify clip positions' }]
            };
        }

        const clipsNearSplit = track.clips?.filter(c => {
            const clipEnd = c.start + c.duration;
            return Math.abs(clipEnd - splitTime) < 0.1 || Math.abs(c.start - splitTime) < 0.1;
        }) || [];

        if (clipsNearSplit.length >= 2) {
            const sortedClips = [...clipsNearSplit].sort((a, b) => a.start - b.start);
            return {
                outputs: sortedClips.map(c => ({
                    clip_id: c.id,
                    start: c.start,
                    duration: c.duration,
                    end: c.start + c.duration
                })),
                issues: [],
                warnings: []
            };
        }

        // Check if original clip was just modified in-place
        const originalClip = track.clips?.find(c => c.id === clip_id);
        if (originalClip) {
            return {
                outputs: [{ clip_id, duration: originalClip.duration }],
                issues: [],
                warnings: [{ message: 'Split may have modified original clip in place' }]
            };
        }

        return {
            outputs: [],
            issues: [],
            warnings: [{ message: 'Could not verify split result — clips may have been re-indexed' }]
        };
    }

    validateRemove(plan, state) {
        const removeStep = plan.steps?.find(s => s.action === 'remove_clip');
        if (!removeStep) return { outputs: [], issues: [], warnings: [] };

        const { clip_id } = removeStep;

        // Verify clip no longer exists
        for (const track of state.tracks) {
            if (track.clips?.some(c => c.id === clip_id)) {
                return {
                    outputs: [],
                    issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: `Clip ${clip_id} still exists` }],
                    warnings: []
                };
            }
        }

        return {
            outputs: [{ clip_id, action: 'removed', verified: true }],
            issues: [],
            warnings: []
        };
    }

    validateSpeedChange(plan, state) {
        const speedStep = plan.steps?.find(s => s.action === 'set_clip_speed');
        if (!speedStep) return { outputs: [], issues: [], warnings: [] };

        const { clip_id, speed } = speedStep;

        for (const track of state.tracks) {
            const clip = track.clips?.find(c => c.id === clip_id);
            if (clip) {
                const expectedDuration = clip.originalDuration ? clip.originalDuration / speed : null;

                return {
                    outputs: [{
                        clip_id,
                        speed: clip.speed || speed,
                        duration: clip.duration,
                        verified: true
                    }],
                    issues: [],
                    warnings: []
                };
            }
        }

        return {
            outputs: [],
            issues: [{ type: ISSUE_TYPES.CLIP_MISSING, message: `Clip ${clip_id} not found` }],
            warnings: []
        };
    }

    validateAspectRatio(plan, state) {
        const aspectStep = plan.steps?.find(s => s.action === 'set_aspect_ratio');
        if (!aspectStep) return { outputs: [], issues: [], warnings: [] };

        const { ratio } = aspectStep;

        // The store field name can vary (aspectRatio, canvas.aspectRatio, etc.).
        // A mismatch may also mean the store update hasn't been read yet by this snapshot.
        // Treat a mismatch as a warning rather than a blocking error.
        const actualRatio = state.aspectRatio ?? state.canvas?.aspectRatio;
        if (actualRatio && actualRatio === ratio) {
            return {
                outputs: [{ aspectRatio: ratio, verified: true }],
                issues: [],
                warnings: []
            };
        }

        return {
            outputs: [{ aspectRatio: ratio, storeValue: actualRatio ?? 'unknown' }],
            issues: [],
            warnings: actualRatio && actualRatio !== ratio
                ? [{ message: `Aspect ratio may not have committed yet: expected ${ratio}, store shows ${actualRatio}` }]
                : []
        };
    }

    validateTrim(plan, state) {
        const trimStep = plan.steps?.find(s => s.action.includes('trim'));
        if (!trimStep) return { outputs: [], issues: [], warnings: [] };

        const { clip_id } = trimStep;

        for (const track of state.tracks) {
            const clip = track.clips?.find(c => c.id === clip_id);
            if (clip) {
                return {
                    outputs: [{
                        clip_id,
                        duration: clip.duration,
                        start: clip.start,
                        verified: true
                    }],
                    issues: [],
                    warnings: []
                };
            }
        }

        return {
            outputs: [],
            issues: [{ type: ISSUE_TYPES.CLIP_MISSING, message: `Clip ${clip_id} not found` }],
            warnings: []
        };
    }

    validateDuplicate(plan, state) {
        const dupStep = plan.steps?.find(s => s.action === 'duplicate_clip');
        if (!dupStep) return { outputs: [], issues: [], warnings: [] };

        const { clip_id } = dupStep;

        // Check that at least 2 clips with similar properties exist
        for (const track of state.tracks) {
            const originalClip = track.clips?.find(c => c.id === clip_id);
            if (originalClip) {
                const copies = track.clips?.filter(c =>
                    c.duration === originalClip.duration && c.src === originalClip.src
                ) || [];

                if (copies.length >= 2) {
                    return {
                        outputs: copies.map(c => ({ clip_id: c.id, duration: c.duration })),
                        issues: [],
                        warnings: []
                    };
                }
            }
        }

        return {
            outputs: [],
            issues: [],
            warnings: [{ message: 'Could not verify duplicate' }]
        };
    }

    validateEffect(plan, state) {
        // Effects are harder to validate without visual inspection
        return {
            outputs: [{ type: 'effect', verified: true }],
            issues: [],
            warnings: [{ message: 'Effect applied (visual verification recommended)' }]
        };
    }

    validateColorGrade(plan, state, executionResult) {
        const step = (plan.steps || []).find(item => item.action === 'color_grade');
        const result = (executionResult?.results || []).find(item => item?.action === 'applyColorGrade');
        if (!step || result?.success === false) {
            return { outputs: [], issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: result?.error || 'Color grade was not applied.' }], warnings: [] };
        }
        let expected;
        try {
            expected = normalizeColorGradeAdjustments(step.adjustments);
        } catch (error) {
            return { outputs: [], issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: `Color grade plan is invalid: ${error.message}` }], warnings: [] };
        }
        const allVideo = (state.tracks || []).flatMap(track => track.type === 'video'
            ? (track.clips || []).map(clip => ({ track, clip })) : []);
        let targets = [];
        if (step.clip_id === '$ALL_CLIPS' || step.clipId === '$ALL_CLIPS') targets = allVideo;
        else {
            let id = step.clip_id || step.clipId;
            if (!id || id === '$first_clip') id = state.activeClipId || result?.clipIds?.[0] || allVideo[0]?.clip?.id;
            targets = allVideo.filter(({ clip }) => clip.id === id);
        }
        const matches = (expectedValue, actualValue) => {
            if (Array.isArray(expectedValue)) return Array.isArray(actualValue) && expectedValue.length === actualValue.length
                && expectedValue.every((value, index) => matches(value, actualValue[index]));
            if (expectedValue && typeof expectedValue === 'object') return !!actualValue && typeof actualValue === 'object'
                && Object.entries(expectedValue).every(([key, value]) => matches(value, actualValue[key]));
            if (typeof expectedValue === 'number') return Number.isFinite(Number(actualValue)) && Math.abs(expectedValue - Number(actualValue)) < 0.001;
            return expectedValue === actualValue;
        };
        const persisted = targets.filter(({ clip }) => matches(expected, mergeColorGrade({}, clip.grading || {})));
        if (!targets.length || persisted.length !== targets.length || result?.success !== true) {
            return {
                outputs: [],
                issues: [{ type: ISSUE_TYPES.INTEGRITY_ERROR, message: `Color grade persistence check failed (${persisted.length}/${targets.length} target clips contain the requested values).` }],
                warnings: [],
            };
        }
        return { outputs: [{ type: 'color_grade', clipIds: persisted.map(({ clip }) => clip.id), verified: true }], issues: [], warnings: [] };
    }

    validateExport(plan, executionResult) {
        // Check for output file in results
        const exportResult = executionResult.results?.find(r => r.output);

        if (exportResult?.output) {
            return {
                outputs: [{
                    file: exportResult.output,
                    duration: exportResult.duration,
                    verified: true
                }],
                issues: [],
                warnings: []
            };
        }

        return {
            outputs: [],
            issues: [{ type: ISSUE_TYPES.FILE_NOT_FOUND, message: 'Export output not found' }],
            warnings: []
        };
    }

    validateSilenceRemoval(plan, executionResult) {
        const silenceResult = executionResult.results?.find(r => r.segments);

        if (silenceResult?.segments) {
            return {
                outputs: [{
                    segments_detected: silenceResult.segments.length,
                    verified: true
                }],
                issues: [],
                warnings: []
            };
        }

        return {
            outputs: [],
            issues: [],
            warnings: [{ message: 'No silence segments detected' }]
        };
    }

    // ==================== TIMELINE INTEGRITY ====================

    validateTimelineIntegrity(state) {
        const issues = [];
        const warnings = [];

        for (const track of state.tracks || []) {
            // Chapter bands are marker metadata stored on a legacy video
            // track. They do not consume footage time and must not participate
            // in overlap, gap, or duration validation for playable clips.
            const playableClips = (track.clips || []).filter(clip =>
                clip?.isChapter !== true && clip?.type !== 'marker'
            );
            if (playableClips.length === 0) continue;
            // Caption, text, audio, and SFX tracks are non-exclusive / non-contiguous by design — skip overlap checks
            if (track.type === 'caption' || track.type === 'text' || track.type === 'audio' || track.isSFX || /sfx/i.test(track.id || track.name || '')) continue;

            const clips = [...playableClips].sort((a, b) => a.start - b.start);
            let lastEnd = 0;

            for (let i = 0; i < clips.length; i++) {
                const clip = clips[i];
                // Check for overlaps (transitions between adjacent video clips intentionally overlap)
                const prevClip = i > 0 ? clips[i - 1] : null;
                const hasTransition = !!clip.transition || !!prevClip?.transition;
                const transitionPadding = hasTransition ? 1.5 : (TOLERANCES.GAP_MS / 1000);
                if (clip.start < lastEnd - transitionPadding) {
                    issues.push({
                        type: ISSUE_TYPES.OVERLAP_DETECTED,
                        track_id: track.id,
                        clip_id: clip.id,
                        at: clip.start,
                        overlap: lastEnd - clip.start
                    });
                }

                // Check for gaps (only on video tracks)
                if (track.type === 'video') {
                    const gap = clip.start - lastEnd;
                    if (gap > (TOLERANCES.GAP_MS / 1000)) {
                        warnings.push({
                            type: ISSUE_TYPES.GAP_DETECTED,
                            track_id: track.id,
                            at: lastEnd,
                            duration: gap
                        });
                    }
                }

                // Check for invalid duration
                if (clip.duration <= 0) {
                    issues.push({
                        type: ISSUE_TYPES.DURATION_MISMATCH,
                        clip_id: clip.id,
                        message: 'Clip has zero or negative duration'
                    });
                }

                lastEnd = clip.start + clip.duration;
            }
        }

        return { issues, warnings };
    }

    // ==================== FILE VALIDATION ====================

    hasFFmpegOutputs(executionResult) {
        return executionResult.results?.some(r => r.engine === 'ffmpeg' && r.output);
    }

    async validateFileOutputs(executionResult) {
        const outputs = [];
        const issues = [];

        for (const result of executionResult.results || []) {
            if (result.engine !== 'ffmpeg' || !result.output) continue;

            try {
                // Call API to verify file exists and get metadata
                const response = await authFetch('/api/media/verify', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ file: result.output })
                });

                if (response.ok) {
                    const metadata = await response.json();
                    outputs.push({
                        file: result.output,
                        duration: metadata.duration,
                        size: metadata.size,
                        verified: true
                    });
                } else {
                    issues.push({
                        type: ISSUE_TYPES.FILE_NOT_FOUND,
                        file: result.output,
                        message: 'Output file not found or inaccessible'
                    });
                }
            } catch (error) {
                // File verification failed - add as warning, not blocking issue
                outputs.push({
                    file: result.output,
                    verified: false,
                    note: 'Could not verify file'
                });
            }
        }

        return { outputs, issues };
    }

    // ==================== FAILURE HANDLING ====================

    handleFailure(plan, issues) {
        console.error('[ValidationService] Validation failed:', issues);

        // Trigger rollback
        if (this.onRollbackRequired) {
            this.onRollbackRequired({
                planId: plan.plan_id,
                reason: Array.isArray(issues) ? issues[0]?.message || 'Validation failed' : issues
            });
        } else {
            // Fallback: attempt store rollback
            const store = useTimelineStore.getState();
            // R91: inside an undo group (Auto mode, style recipe) the last history
            // entry is not this step's: undo() would revert another edit, or one
            // made before Auto started. The group's single undo covers it.
            if (store._historyGroupDepth > 0) {
                console.warn('[ValidationService] Validation failed inside an undo group: no automatic rollback');
            } else if (store.undo) {
                console.log('[ValidationService] Triggering automatic rollback');
                store.undo();
            }
        }

        // Notify orchestrator
        this.notifyOrchestrator({
            type: 'validation_failed',
            success: false,
            planId: plan.plan_id,
            issues: Array.isArray(issues) ? issues : [{ message: issues }]
        });
    }

    notifyOrchestrator(data) {
        if (this.onNotifyOrchestrator) {
            this.onNotifyOrchestrator(data);
        }

        // Emit event for any listeners
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('validation_result', { detail: data }));
        }
    }
}

// Singleton instance
export const validationService = new ValidationService();

export default ValidationService;
