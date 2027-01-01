/**
 * EditPlanner Agent
 *
 * FIX: planViaAPI() was calling fetch('/api/ai/generate-plan', ...) without an
 *      Authorization header. In production this returned 401, so every operation
 *      that fell through to the API (complex or unrecognized operations) silently
 *      failed with "Could not generate an edit plan."
 *
 *      All fetch() calls replaced with authFetch().
 */

import { authFetch } from '../utils/authFetch.js';
import { describeAiFailure } from '../lib/aiRequestError.js';
import { responseLanguageForMessage } from '../utils/uiLanguage.js';
import { ContextGenerator } from './ContextGenerator.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { ClarificationGenerator } from './ClarificationGenerator.js';
import { normalizeTransitionType, transitionFromText } from '../motion/TransitionFX.js';
import { templateFromText } from '../motion/TemplateGraphics.js';
import { recipeFromText } from '../motion/StyleRecipes.js';
import { getEditingStyle, stylePacing, zoomStyleFromText } from './EditingStyles.js';
import { activeSkillContext } from './EditingSkills.js';
import { buildAssetManifest } from './AssetManifest.js';
import { resolveClipSourcePath } from '../timeline/transcriptMap.js';

const REQUESTABLE_FILLER_PHRASES = ['en fait', 'du coup', 'tu vois', 'tu sais', 'you know', 'i mean', 'kind of', 'sort of'];
function extractRequestedFillers(prompt = '') {
    const text = String(prompt).toLocaleLowerCase();
    if (!/\b(?:remove|cut|delete|enl[eè]ve|retire|supprime|coupe)\b/i.test(text)) return [];
    return REQUESTABLE_FILLER_PHRASES.filter(phrase => new RegExp(`\\b${phrase.split(' ').join('\\s+')}\\b`, 'i').test(text));
}

export const ACTIONS = {
    COMPUTE_SPLIT_TIMESTAMP: 'compute_split_timestamp',
    COMPUTE_TRIM_BOUNDS: 'compute_trim_bounds',
    COMPUTE_SEGMENT_RANGE: 'compute_segment_range',
    CUT_SEGMENT: 'cut_segment',
    VALIDATE_CLIP_EXISTS: 'validate_clip_exists',
    VALIDATE_TRACK_EXISTS: 'validate_track_exists',
    GET_PLAYHEAD_POSITION: 'get_playhead_position',
    SPLIT_CLIP: 'split_clip',
    REMOVE_CLIP: 'remove_clip',
    TRIM_CLIP_START: 'trim_clip_start',
    TRIM_CLIP_END: 'trim_clip_end',
    MOVE_CLIP: 'move_clip',
    DUPLICATE_CLIP: 'duplicate_clip',
    SET_CLIP_SPEED: 'set_clip_speed',
    SET_ASPECT_RATIO: 'set_aspect_ratio',
    RIPPLE_DELETE: 'ripple_delete',
    SILENCE_REMOVAL: 'silence_removal',
    ADJUST_VOLUME: 'adjust_volume',
    MUTE_CLIP: 'mute_clip',
    UNLINK_AUDIO: 'unlink_audio',
    ADD_TRANSITION: 'add_transition',
    ADD_FILTER: 'add_filter',
    ADD_TEXT_OVERLAY: 'add_text_overlay',
    COLOR_GRADE: 'color_grade',
    PREPARE_EXPORT: 'prepare_export',
    VALIDATE_EXPORT_SETTINGS: 'validate_export_settings',
    QUEUE_EXPORT: 'queue_export',
    CREATE_SNAPSHOT: 'create_snapshot',
    COMPARE_SNAPSHOTS: 'compare_snapshots',
    UNDO_ACTION: 'undo_action',
    REDO_ACTION: 'redo_action'
};

// Words that say "grade it" but not WHICH look; what's left is the look.
const COLOR_FILLER_WORDS = new Set(['color', 'colour', 'colors', 'colours', 'grade', 'grading', 'graded',
    'apply', 'a', 'an', 'the', 'look', 'make', 'it', 'its', 'my', 'this', 'video', 'clip', 'clips',
    'footage', 'please', 'give', 'me', 'add', 'some', 'to', 'up', 'down', 'more', 'bit', 'of', 'and',
    'with', 'style', 'feel', 'vibe', 'lut', 'filter', 'can', 'you', 'go', 'for', 'into', 'like']);

/** The LUT search text for a colour-grade request ("cinematic" when none is given). */
export function colorLookQuery(constraints, originalPrompt = '') {
    const lookWords = (text) => (String(text || '').toLowerCase().match(/[a-zà-ÿ-]+/g) || [])
        .filter(w => !COLOR_FILLER_WORDS.has(w));
    // The registry's free-text `style` param can be a stray word ("add" from
    // "add a color grade"), so it is filtered the same way as the prompt.
    const explicit = lookWords(constraints?.style || constraints?.look || constraints?.query);
    if (explicit.length) return explicit.join(' ');
    const rest = lookWords(originalPrompt);
    return rest.length ? rest.join(' ') : 'cinematic';
}

import { sfxQueryFromText } from './sfxCues.js'; // R92 round A
import { stickerQueryFromText } from './stickerQuery.js'; // R97
import { zoneFromText } from './zoneQuery.js'; // R99
import { platformsFromText, shortCountFromText, requestedShortCountFromText, autoShortCount, getPlatformProfile, MAX_SHORT_COUNT } from './PlatformProfiles.js'; // R92 round B
// R106 — 15-second default floor for anything presented as a "short".
import { MIN_SHORT_SECONDS } from './shortLength.js';
import { contractFor, deriveResources } from './CapabilityGraph.js';
import { COMMANDS } from './CommandRegistry.js';
import { groupSpeakerRangesByAsset, mapSourceRangesToTimeline, mergeTimelineRanges } from './interviewTimelineRanges.js';

export function unclearRequestMessage(prompt = '') {
    return responseLanguageForMessage(prompt) === 'fr'
        ? 'Je ne suis pas sûr de la modification que vous voulez. Choisissez-en une, ou reformulez.'
        : 'I am not sure which edit you mean. Pick one, or say it another way.';
}

export function unclearRequestQuestion(prompt = '') {
    const fr = responseLanguageForMessage(prompt) === 'fr';
    return {
        parameter: 'answer',
        question: fr ? 'Choisissez une action :' : 'Choose an action:',
        type: 'option',
        options: fr ? [
            { label: 'Tout nettoyer (silences, hésitations, reprises, voix)', value: 'nettoie tout' },
            { label: 'Supprimer les silences', value: 'supprimer les silences' },
            { label: 'Ajouter des sous-titres', value: 'ajouter des sous-titres' },
            { label: 'Dynamiser le montage', value: 'rendre le montage plus dynamique' },
        ] : [
            { label: 'Clean it up (silences, fillers, retakes, voice)', value: 'clean up the video' },
            { label: 'Remove silences', value: 'remove silences' },
            { label: 'Add captions', value: 'add captions' },
            { label: 'Make it more dynamic', value: 'make it more dynamic' },
        ],
    };
}

/** "the selected clip", "this selected clip", "the current clip", "le clip sélectionné". */
export function asksForSelectedClip(prompt = '') {
    return /\b(?:selected|current|highlighted)\s+(?:clip|video|shot)\b|\bclip\s+s[ée]lectionn[ée](?![\p{L}])/iu.test(String(prompt || ''));
}

export class EditPlanner {

    static async generatePlan(intent, signal = null) {
        console.log('[AG_DEBUG] [EditPlanner] Generating plan for:', intent?.intent);

        if (!intent) {
            console.error('[AG_DEBUG] [EditPlanner] Error: No intent provided');
            return { success: false, error: 'No intent provided' };
        }

        if (intent.needs_clarification) {
            console.warn('[AG_DEBUG] [EditPlanner] Clarification needed:', intent.reason);
            return {
                success: true,
                status: 'clarification_needed',
                questions: intent.questions || [{ question: intent.reason || 'Could you clarify your request?', parameter: 'clarify_0', type: 'text' }],
                originalIntent: intent
            };
        }

        if (intent.confidence !== 'HIGH') {
            console.log(`[EditPlanner] Intent confidence is ${intent.confidence}. Requesting clarification.`);
            const questions = ClarificationGenerator.generate(intent);
            if (questions.length === 0) {
                // A guess with nothing missing used to show "I need a few more
                // details to proceed." with no question at all, only Cancel.
                // Ask something the user can answer with one tap.
                return {
                    status: 'clarification_needed',
                    missingParameters: [],
                    message: unclearRequestMessage(intent.originalPrompt),
                    questions: [unclearRequestQuestion(intent.originalPrompt)],
                    // No operation: the tapped answer is parsed again, rather
                    // than running the low-confidence guess with it attached.
                    originalIntent: { ...intent, intent: null, operation: null }
                };
            }
            return {
                status: 'clarification_needed',
                missingParameters: intent.missingParameters,
                message: 'I need a few more details to proceed.',
                questions,
                originalIntent: intent
            };
        }

        const planId = this.generatePlanId();
        const state = useTimelineStore.getState();

        const durationCheck = this.validateDurationLogic(intent, state);
        if (durationCheck) {
            console.warn('[EditPlanner] Duration logic violation:', durationCheck);
            return {
                status: 'clarification_needed',
                missingParameters: [],
                message: durationCheck,
                questions: [],
                originalIntent: intent
            };
        }

        try {
            console.log(`[AG_DEBUG] [EditPlanner] Creating plan (ID: ${planId}) for operation: ${intent.operation}`);
            const plan = this.createPlan(intent, state, planId);

            if (!plan) {
                console.log('[AG_DEBUG] [EditPlanner] No local plan found, attempting API plan...');
                const planned = await this.planViaAPI(intent, signal, planId);
                if (planned?.success && planned.plan) {
                    const sourceResolution = this.prepareMediaBinSource(planned.plan, intent, state);
                    if (sourceResolution?.clarification) return sourceResolution.clarification;
                    planned.plan = this.attachEditorialBrief(sourceResolution?.plan || planned.plan, intent, state);
                    const preflight = this.preflightPlan(planned.plan, state, intent);
                    if (preflight) return preflight;
                }
                return planned;
            }
            if (plan.error) return { success: false, error: plan.error };

            const sourceResolution = this.prepareMediaBinSource(plan, intent, state);
            if (sourceResolution?.clarification) return sourceResolution.clarification;
            this.attachEditorialBrief(sourceResolution?.plan || plan, intent, state);
            const finalPlan = sourceResolution?.plan || plan;
            const preflight = this.preflightPlan(finalPlan, state, intent);
            if (preflight) return preflight;
            console.log(`[AG_DEBUG] [EditPlanner] Plan generated successfully. Steps: ${finalPlan.steps.length}`);
            return { success: true, plan: finalPlan };

        } catch (error) {
            if (error.name === 'AbortError') throw error;
            console.error('[EditPlanner] Error:', error);
            return { success: false, error: error.message };
        }
    }

    /** Refuse a plan before execution when its declared command prerequisites
     * are absent. Producers earlier in the same plan satisfy later steps. */
    static preflightPlan(plan, state, intent = null) {
        const have = deriveResources(state);
        const failures = [];
        for (const step of Array.isArray(plan?.steps) ? plan.steps : []) {
            const commandId = COMMANDS.find(command => command.id === step?.action || command.executes === step?.action)?.id || step?.action;
            const contract = contractFor(commandId);
            if (!contract) continue; // API-owned/non-registry steps keep their own validation.
            const missing = contract.requires.filter(resource => !have.has(resource));
            if (step?.target === 'clip' && (!have.has('selection') || !step.clip_id)) missing.push('selection');
            if (missing.length) failures.push({ action: step.action, missing });
            for (const resource of contract.provides) have.add(resource);
        }
        if (!failures.length) return null;
        const names = { clips: 'a video on the timeline', assets: 'a source asset in the Media Bin', transcript: 'a transcript', captionClips: 'captions on the timeline', diarization: 'speaker detection', audioTrack: 'a separate audio track', selection: 'a selected clip' };
        const details = failures.map(({ action, missing }) => `${action} needs ${missing.map(resource => names[resource] || resource).join(' and ')}`);
        return {
            success: true,
            status: 'clarification_needed',
            message: `I haven't run this edit because ${details.join('; ')}. Add the missing input or ask me to create it first.`,
            questions: [{ question: `Can you provide ${[...new Set(failures.flatMap(item => item.missing))].map(resource => names[resource] || resource).join(', ')} before I run ${failures.map(item => item.action).join(', ')}?`, parameter: 'missing_prerequisites', type: 'text' }],
            preflight: { failures },
            originalIntent: intent,
        };
    }

    /**
     * If a command edits footage and the timeline is empty, place the clearly
     * intended uploaded source from the Media Bin before executing the edit.
     * We only auto-select an exact filename match or a single unambiguous video;
     * multiple candidates require a user choice instead of editing the wrong file.
     */
    static prepareMediaBinSource(plan, intent, state) {
        const timelineVideos = (state?.tracks || [])
            .filter(track => track.type === 'video')
            .flatMap(track => track.clips || [])
            .filter(clip => ['video', 'image'].includes(clip.type));
        if (timelineVideos.length || !Array.isArray(plan?.steps) || !plan.steps.length) return null;

        if (plan.steps.some(step => ['create_video_from_assets', 'create_video_from_script'].includes(step.action))) return null;
        const sourceDependentActions = new Set([
            'split_clip', 'cut_at_playhead', 'cut_at_timestamp', 'cut_segment', 'remove_clip',
            'trim_clip', 'duplicate_clip', 'set_clip_speed', 'silence_removal',
            'remove_filler_words', 'audio_denoise', 'denoise_audio', 'normalize_audio',
            'auto_captions', 'translate_captions', 'add_filter', 'color_grade', 'color_grade_clip',
            'rhythm_zoom', 'apply_smart_zoom', 'apply_zoom', 'animate_automatically',
            'add_motion_component', 'design_scene', 'compose_motion', 'apply_motion_effect_stack',
            'apply_motion_expression', 'add_text_overlay', 'add_text', 'remove_repetition',
            'long_form_edit', 'build_from_rushes', 'split_speakers', 'edit_multicam_interview',
            'place_contextual_broll', 'place_contextual_illustrations', 'apply_lut', 'clear_lut', 'enhance_audio',
            'emphasize_keywords', 'add_transition', 'add_transitions_to_sections',
        ]);
        if (!plan.steps.some(step => sourceDependentActions.has(step.action))) return null;

        const manifest = buildAssetManifest(state?.assets || []);
        const videoSources = manifest.filter(asset => asset.type === 'video'
            && asset.editable !== false
            && asset.role === 'source'
            && (state.assets || []).some(item => String(item.id) === asset.id
                && !item.provider && !item.isStock && !item.stockProvider
                && !item.isGenerated && item.generated !== true
                && !item.assistantReference && !item.isReference
                && (item.userUploaded || item.file || /^asset-/.test(String(item.id)))));
        if (!videoSources.length) return null;

        const prompt = String(intent?.originalPrompt || '').toLowerCase();
        const requestedSource = intent?.constraints?.source_asset ?? intent?.parameters?.source_asset;
        const requestedSourceId = typeof requestedSource === 'object'
            ? String(requestedSource.value ?? requestedSource.id ?? '')
            : String(requestedSource ?? '');
        const normalizeName = value => String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        const requestedSourceName = normalizeName(requestedSourceId);
        const namedMatches = videoSources.filter(asset => {
            const name = normalizeName(asset.name);
            return name.length >= 4 && normalizeName(prompt).includes(name);
        });
        const selectedByAnswer = videoSources.find(asset => String(asset.id) === requestedSourceId
            || (requestedSourceName && normalizeName(asset.name) === requestedSourceName)) || null;
        const selected = selectedByAnswer || (namedMatches.length === 1
            ? namedMatches[0]
            : namedMatches.length > 1
                ? null
                : videoSources.length === 1 ? videoSources[0] : null);

        if (!selected) {
            const names = videoSources.slice(0, 4).map(asset => asset.name).join(', ');
            return {
                clarification: {
                    success: true,
                    status: 'clarification_needed',
                    message: `Which Media Bin video should I edit? I found ${names}${videoSources.length > 4 ? ', and more' : ''}.`,
                    questions: [{
                        question: `Choose the source video: ${names}${videoSources.length > 4 ? ', and more' : ''}`,
                        parameter: 'source_asset',
                        type: 'option',
                        options: videoSources.slice(0, videoSources.length > 4 ? 3 : 4).map(source => ({ label: source.name, value: source.id })),
                        ...(videoSources.length > 4 ? { allowTextReply: true } : {}),
                    }],
                    originalIntent: intent,
                },
            };
        }

        const asset = (state.assets || []).find(item => String(item.id) === String(selected.id));
        const toGcsRawPath = value => {
            if (!value || typeof value !== 'string') return null;
            if (/^(raw|temp)\//.test(value)) return value;
            const raw = value.match(/\/(raw\/[^?#]+)/);
            if (raw) return raw[1];
            const proxy = value.match(/\/api\/proxy\/gcs-media\/proxies\/([^/]+)\/([^/?#]+)/);
            if (proxy) return `raw/${proxy[1]}/${proxy[2]}`;
            return null;
        };
        const filePath = toGcsRawPath(asset?.gcsPath)
            || toGcsRawPath(asset?.sourceUrl)
            || toGcsRawPath(asset?.proxyUrl)
            || null;
        const sourceStep = {
            step_id: 'source_from_media_bin',
            action: 'create_video_from_assets',
            args: { assetIds: [selected.id], includeImages: false },
            reason: `Place ${selected.name} from the Media Bin on the timeline before applying the requested edit`,
        };
        const mediaActions = new Set(['silence_removal', 'remove_filler_words', 'auto_captions', 'denoise_audio', 'normalize_audio']);
        const steps = [sourceStep, ...plan.steps.map(step => mediaActions.has(step.action)
            ? { ...step, asset_id: selected.id, ...(filePath ? { file_path: filePath } : {}) }
            : step)];
        return { plan: { ...plan, steps, step_count: steps.length, sourceAssetId: selected.id } };
    }

    static attachEditorialBrief(plan, intent, state) {
        const steps = Array.isArray(plan?.steps) ? plan.steps : [];
        const previous = plan.editorialBrief || {};
        const targets = new Set([...(intent?.targets || []), intent?.target_clip_id].filter(Boolean).map(String));
        for (const step of steps) {
            for (const key of ['asset_id', 'assetId', 'clip_id', 'clipId']) if (step?.[key]) targets.add(String(step[key]));
        }
        const constraints = intent?.constraints || intent?.parameters || {};
        const activeEditingSkills = Array.isArray(previous.activeEditingSkills)
            ? previous.activeEditingSkills
            : (Array.isArray(intent?.activeEditingSkills) ? intent.activeEditingSkills : []);
        const skillGuidance = activeSkillContext(activeEditingSkills);
        // Carry user skills to the execution stage for both deterministic and
        // model-authored plans. Atomic edit operations keep their exact intent.
        if (skillGuidance) {
            for (const step of steps) {
                if (!step || !['design_scene', 'compose_motion', 'animate_automatically', 'storyboard_video'].includes(step.action)) continue;
                step.args = { ...(step.args || {}), skillGuidance };
            }
        }
        plan.editorialBrief = {
            intendedResult: previous.intendedResult || String(intent?.originalPrompt || intent?.intent || intent?.operation || 'Edit the current project').slice(0, 500),
            targetAssets: Array.isArray(previous.targetAssets) ? previous.targetAssets : [...targets],
            timelineChanges: Array.isArray(previous.timelineChanges) ? previous.timelineChanges : steps.map(step => step.reason || step.action).filter(Boolean),
            techniques: Array.isArray(previous.techniques) ? previous.techniques : [...new Set(steps.map(step => step.action).filter(Boolean))],
            constraints: Array.isArray(previous.constraints) ? previous.constraints : Object.entries(constraints).map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
            unresolvedQuestions: Array.isArray(previous.unresolvedQuestions) ? previous.unresolvedQuestions : [],
            activeEditingSkills,
            style: state?.editingStyle || null,
            instructionPriority: 'Explicit user instructions override style defaults; style guidance fills only unspecified choices.',
        };
        return plan;
    }

    static validateDurationLogic(intent, state) {
        const { tracks, activeClipId } = state;

        let activeClip = null;
        for (const track of tracks) {
            const found = track.clips?.find(c => c.id === activeClipId);
            if (found) { activeClip = found; break; }
        }

        if (!activeClip) return null;

        const clipDuration = activeClip.duration || 0;
        // Source this clip shows: its timeline length × its speed (NOT the
        // asset's sourceDuration, which is the whole file).
        const sourceDuration = clipDuration * (Number(activeClip.speed) || 1);
        const params = intent.parameters || intent.args || {};

        if (intent.operation === 'trim_clip' || intent.operation === 'set_duration') {
            const targetDuration = params.targetDuration || params.duration;
            if (targetDuration && targetDuration > clipDuration) {
                return `The selected clip is currently ${clipDuration.toFixed(1)} seconds long, so it cannot be trimmed to ${targetDuration} seconds. Would you like to extend it using slow motion, or select a different segment?`;
            }
        }

        if (intent.operation === 'set_clip_speed') {
            const speed = params.speed;
            if (speed && speed > 0) {
                const newDuration = sourceDuration / speed;
                if (newDuration > 3600) {
                    return `Setting speed to ${speed}x would make the clip ${(newDuration / 60).toFixed(0)} minutes long. This seems unintended. Did you mean a faster speed?`;
                }
            }
        }

        return null;
    }

    static createPlan(intent, state, planId) {
        const operation = intent.operation;
        if (operation === 'multi_command') {
            const requested = Array.isArray(intent.commands) ? intent.commands : [];
            if (requested.length < 1) return this.errorPlan(planId, 'No supported edit actions were recognized.');
            const steps = [];
            let requiresApproval = false;
            for (let commandIndex = 0; commandIndex < requested.length; commandIndex++) {
                const command = requested[commandIndex];
                const subIntent = {
                    ...intent,
                    operation: command.operation,
                    commands: undefined,
                    constraints: { ...(command.constraints || {}) },
                    parameters: { ...(command.constraints || {}) },
                    originalPrompt: command.prompt || intent.originalPrompt,
                };
                const subPlan = this.createPlan(subIntent, state, `${planId}_${commandIndex + 1}`);
                if (!subPlan) return null; // Let the plan model handle a genuinely unsupported combination.
                if (subPlan.error || !Array.isArray(subPlan.steps) || subPlan.steps.length === 0) {
                    return this.errorPlan(planId, `Could not plan every requested action. ${command.operation} was not planned.`);
                }
                requiresApproval ||= !!subPlan.requiresApproval || !!command.destructive;
                for (let stepIndex = 0; stepIndex < subPlan.steps.length; stepIndex++) {
                    const step = subPlan.steps[stepIndex];
                    steps.push({
                        ...step,
                        step_id: `${commandIndex + 1}_${step.step_id || stepIndex + 1}`,
                        reason: step.reason || command.prompt || command.operation,
                        _commandOperation: command.operation,
                    });
                }
            }
            return this.buildPlan(planId, 'multi_command', steps, {
                requiresApproval,
                commandOperations: requested.map(command => command.operation),
                requestCoverage: intent.requestCoverage || [],
            });
        }
        const targets = intent.targets || [];
        const constraints = intent.constraints || {};
        const trackId = intent.target_track_id;

        let clipId = targets[0];
        let clip = this.findClip(state, clipId);

        if (!clip && !clipId) {
            const firstClip = this.findFirstClip(state);
            if (firstClip) {
                clip = firstClip;
                clipId = firstClip.id;
                console.log('[EditPlanner] Auto-selected clip:', clipId);
            }
        }

        const track = this.findTrack(state, trackId || clip?.trackId);

        switch (operation) {
            case 'split_clip': return this.planSplit(planId, clip, track, constraints, state);
            case 'cut_at_playhead': return this.planCutAtPlayhead(planId, clip, track, state);
            case 'cut_at_timestamp': return this.planCutAtTimestamp(planId, clip, track, constraints);
            case 'cut_segment': return this.planCutSegment(planId, constraints);
            case 'remove_clip': return this.planRemove(planId, clipId, track);
            case 'trim_clip': return this.planTrim(planId, clip, track, constraints);
            case 'duplicate_clip': return this.planDuplicate(planId, clip, track);
            case 'set_clip_speed': return this.planSpeedChange(planId, clip, track, constraints);
            case 'set_aspect_ratio': return this.planAspectRatio(planId, constraints);
            case 'silence_removal': return this.planSilenceRemoval(planId, constraints);
            case 'remove_filler_words': return this.planFillerRemoval(planId, constraints, intent.originalPrompt || '');
            case 'audio_denoise':
            case 'denoise_audio': return this.planAudioDenoise(planId, constraints);
            case 'normalize_audio': return this.planNormalizeAudio(planId, constraints);
            case 'align_audio_waveform': {
                return this.buildPlan(planId, 'align_audio_waveform', [
                    { step_id: 'step_1', action: 'align_audio_waveform', args: constraints || {}, reason: 'Synchronize audio and video tracks by acoustic waveform cross-correlation' },
                ]);
            }
            case 'edit_multicam_interview': {
                return this.buildPlan(planId, 'edit_multicam_interview', [
                    { step_id: 'step_1', action: 'edit_multicam_interview', args: constraints || {}, reason: 'Align camera angles and cut automatically between speakers' },
                ]);
            }
            case 'auto_captions': return this.planAutoCaptions(planId, constraints);
            case 'translate_captions': return this.buildPlan(planId, 'translate_captions', [{
                step_id: 'step_1', action: 'translate_captions',
                args: { targetLanguage: constraints?.target_language || constraints?.targetLanguage },
                reason: 'Translate every generated caption while preserving its timing and styling',
            }]);
            case 'clear_captions': return this.planSingleStep(planId, 'clear_captions', 'Remove all generated captions');
            case 'format_caption_track': return this.buildPlan(planId, 'format_caption_track', [{
                step_id: 'step_1', action: 'format_caption_track', args: constraints || {},
                reason: `Apply the requested color and position to all ${constraints?.color ? 'captions' : 'caption lines'}`,
            }]);
            case 'locate_visual_targets': return this.planLocateVisualTargets(planId, constraints);
            case 'search_uploaded_assets': return this.planSearchUploadedAssets(planId, constraints);
            case 'apply_target_ranges': return this.planApplyTargetRanges(planId, constraints);
            case 'adjust_volume': return this.planVolumeAdjust(planId, clip, { ...constraints, _explicitTargetClip: !!targets[0] });
            case 'add_transition': return this.planAddTransition(planId, clip, { ...constraints, _explicitTargetClip: !!targets[0] }, intent.originalPrompt);
            case 'add_filter': return this.planAddFilter(planId, clip, { ...constraints, _explicitTargetClip: !!targets[0] });
            case 'add_text':
            case 'add_text_overlay': return this.planAddText(planId, constraints);
            case 'color_grade': return this.planColorGrade(planId, clip, { ...constraints, _explicitTargetClip: !!targets[0] }, intent.originalPrompt);
            case 'export_video': return this.planExport(planId, constraints);
            case 'compare_versions': return this.planCompare(planId);
            case 'undo_action': return this.planUndo(planId);
            case 'redo_action': return this.planRedo(planId);
            case 'analyze_structure': return this.planAnalyzeStructure(planId, constraints);
            case 'long_form_edit': return this.planLongFormEdit(planId, { ...constraints, originalPrompt: intent.originalPrompt || '' });
            case 'build_from_rushes': return this.planLongFormEdit(planId, { ...constraints, editMode: 'FULL_BUILD' });
            case 'find_hook': return this.planFindHook(planId);
            case 'place_contextual_broll': return this.planPlaceContextualBroll(planId);
            case 'fetch_stock_broll': return this.planFetchStockBroll(planId, constraints);
            case 'remove_repetition': return this.planRemoveRepetition(planId);
            case 'chat': return this.planChat(planId, intent.message);
            case 'reorder_segment': return this.planReorderSegment(planId, constraints);
            case 'reorder_clips': return this.planReorderClips(planId, constraints);
            case 'organize_clips': return this.planOrganizeClips(planId, state, constraints);
            case 'rhythm_zoom': return this.planRhythmZoom(planId, constraints, intent.originalPrompt);
            case 'crop_clip':   return this.planCropClip(planId, constraints);
            case 'sync_cutaways': {
                const txt = String(intent.originalPrompt || '').toLowerCase();
                const layout = /split|partag/.test(txt) ? 'split' : /picture in picture|\bpip\b|incrust|corner|coin/.test(txt) ? 'pip' : 'fullscreen';
                const numbersOnly = /number|price|prix|chiffre/.test(txt) && !/b ?roll|cutaway|plan de coupe|plans de coupe/.test(txt);
                return this.buildPlan(planId, 'sync_cutaways', [
                    { step_id: 'step_1', action: 'sync_cutaways', args: { layout, broll: !numbersOnly, numberPops: true }, reason: 'Place cutaways and number pops on the words' },
                ]);
            }
            case 'extract_short': {
                // R91/S7: "a 30 second short" → 30; otherwise keep the
                // current style/platform sizing, but create a Shorts-panel
                // deliverable and leave the main edit untouched.
                const m = String(intent.originalPrompt || '').match(/(\d{2,3})\s*(?:s\b|sec|second|seconde)/i);
                const activeStyle = getEditingStyle(useTimelineStore.getState().editingStyle);
                const styleTarget = activeStyle?.targetDuration;
                // R93: a style can cap how long the output is allowed to be.
                const styleMax = activeStyle?.maxDuration;
                // R92 round B: "a short for TikTok" → the middle of TikTok's sweet spot.
                const named = getPlatformProfile(platformsFromText(intent.originalPrompt)[0]);
                // Shorts default to 15–60 seconds; the picker chooses the
                // exact sentence-aligned window from the transcript.
                const platformTarget = named ? (named.shortForm?.min || MIN_SHORT_SECONDS) : null;
                // An explicit number in the request ("a 30 second short") is an
                // exact ask and wins over the floor as well as over the style's
                // cap. A minimum the user cannot override is not a default.
                const target = m
                    ? Math.min(180, Math.max(10, Number(m[1])))
                    : Math.max(MIN_SHORT_SECONDS, platformTarget || styleTarget || 30);
                const max = m ? target : 60;
                const requestedPlatforms = platformsFromText(intent.originalPrompt);
                const platform = requestedPlatforms[0] || null;
                return this.buildPlan(planId, 'extract_short', [{
                    step_id: 'step_1', action: 'extract_short',
                    args: { target, max, explicit: Boolean(m), ...(platform ? { platform } : {}), brief: intent.originalPrompt || '' },
                    reason: `Create one ${platform ? `${platform} ` : ''}short in the Shorts panel; keep the main edit unchanged${max > target ? ` and target up to ${max} s` : ` at about ${target} s`}`,
                }]);
            }
            case 'remove_background': {
                // R92: the look comes from the words; the Background panel tunes it.
                const bg = backgroundFromText(intent.originalPrompt);
                return this.buildPlan(planId, 'remove_background', [
                    { step_id: 'step_1', action: 'remove_background', args: bg, reason: `Background: ${bg.mode}` },
                ]);
            }
            case 'zoom_speaker':
            case 'track_speaker': {
                return this.buildPlan(planId, operation, [
                    { step_id: 'step_1', action: operation, args: {}, reason: operation === 'zoom_speaker' ? 'Frame the speaker' : 'Keep the speaker framed' },
                ]);
            }
            case 'sandwich_text': {
                return this.buildPlan(planId, 'sandwich_text', [
                    { step_id: 'step_1', action: 'sandwich_text', args: {}, reason: 'Place text behind speaker in sandwich layer' },
                ]);
            }
            case 'polish_short': {
                const brief = String(intent.originalPrompt || '').slice(0, 600);
                const autoCreative = /ROKA Auto creative direction/i.test(brief);
                return this.buildPlan(planId, 'polish_short', [
                    { step_id: 'step_1', action: 'polish_short', args: { brief, ...(autoCreative ? { autoCreative: true } : {}) }, reason: autoCreative ? 'Let ROKA direct the creative finish from the transcript and footage' : 'Give the short a pro finish for its platform' },
                ]);
            }
            case 'repurpose_shorts': {
                // R92 round B: count and platforms come from the words.
                // R101: with no explicit count, the default scales with how
                // much video there actually is (autoShortCount) instead of a
                // flat 3, so a long upload yields real variety instead of
                // always stopping at the same three shorts.
                const text = intent.originalPrompt || '';
                const platforms = platformsFromText(text);
                const requested = shortCountFromText(text);
                const requestedRaw = requestedShortCountFromText(text);
                const total = (useTimelineStore.getState().tracks || [])
                    .reduce((m, t) => Math.max(m, ...(t.clips || []).map(c => (Number(c.start) || 0) + (Number(c.duration) || 0))), 0);
                const count = /\b(?:one|a|1)\s+(?:for\s+)?each\b/.test(text.toLowerCase()) && platforms.length
                    ? platforms.length
                    : Math.max(requested ?? autoShortCount(total), platforms.length || 0);
                return this.buildPlan(planId, 'repurpose_shorts', [
                    { step_id: 'step_1', action: 'repurpose_shorts', args: { count, platforms, ...(requestedRaw != null && requestedRaw > count ? { requestedCount: requestedRaw } : {}) }, reason: `Find ${count} short(s) for ${platforms.length ? platforms.join(', ') : 'TikTok, Reels and YouTube Shorts'}${requestedRaw != null && requestedRaw > count ? ` (limit: ${MAX_SHORT_COUNT})` : ''}` },
                ]);
            }
            case 'enhance_audio': {
                const audioState = this.audioTargetState(state, constraints);
                const steps = this._buildPerAssetSteps(audioState, 'enhance_audio', { target: constraints?.target || 'all' });
                return this.buildPlan(planId, 'enhance_audio', [
                    ...(steps.length ? steps : [{ step_id: 'step_1', action: 'enhance_audio', target: constraints?.target || 'all' }]),
                ]);
            }
            case 'add_sticker': {
                // R97: icon/emoji insert. A literal emoji the user typed
                // wins outright; otherwise resolve a keyword against the
                // sticker library; otherwise fall back to a default glyph
                // at execution time (see MediaExecutionEngine's add_sticker).
                const parsed = stickerQueryFromText(intent.originalPrompt) || {};
                const reason = parsed.emoji
                    ? `Add the ${parsed.emoji} emoji`
                    : parsed.keyword
                        ? `Add a ${parsed.keyword} ${parsed.kind || 'icon/emoji'}`
                        : 'Add an icon or emoji';
                return this.buildPlan(planId, 'add_sticker', [
                    { step_id: 'step_1', action: 'add_sticker', args: { emoji: parsed.emoji || null, query: parsed.keyword || null, kind: parsed.kind || null }, reason },
                ]);
            }
            case 'add_sfx': {
                // R92: "add a whoosh" → that sound at the playhead; "add sound
                // effects" → sound the whole edit (transitions, pops), at the
                // level the editing style allows.
                const query = sfxQueryFromText(intent.originalPrompt) || constraints?.query || null;
                const chapterChanges = /(?:each|every|all)\s+(?:topic|chapter)|(?:à|a)\s+chaque\s+(?:changement\s+de\s+sujet|chapitre)/i.test(String(intent.originalPrompt || ''));
                if (chapterChanges) {
                    return this.buildPlan(planId, 'add_sfx', [
                        { step_id: 'step_1', action: 'auto_sfx', args: { chapterChanges: true, level: 'subtle' }, reason: 'Place a soft sound at each chapter or topic change, below the speech' },
                    ]);
                }
                if (query) {
                    return this.buildPlan(planId, 'add_sfx', [
                        { step_id: 'step_1', action: 'place_sfx', args: { query }, reason: `Add a ${query} sound at the playhead` },
                    ]);
                }
                return this.buildPlan(planId, 'add_sfx', [
                    { step_id: 'step_1', action: 'auto_sfx', args: {}, reason: 'Add sound effects on the transitions and pops' },
                ]);
            }
            case 'compose_motion': {
                // R92: the request itself is the motion brief.
                const brief = String(intent.originalPrompt || '').slice(0, 600);
                // A named title is a creation request as well as a motion
                // request. Previously compose_motion only animated existing
                // layers, so it could produce camera moves/SFX but no title.
                const quotedTitle = brief.match(/\b(?:title|text)\b[^\n]{0,80}?['\"“”«»]([^'\"“”«»]{1,90})['\"“”«»]/i)?.[1]?.trim();
                const titleClipId = quotedTitle ? `roka-title-${String(planId).replace(/[^a-z0-9_-]/gi, '')}` : null;
                if (quotedTitle) {
                    return this.buildPlan(planId, 'compose_motion', [
                        { step_id: 'step_1', action: 'add_text_overlay', clip_id: titleClipId, text: quotedTitle, position: 'center', duration: Number(constraints?.duration) || 5, style: 'default', reason: `Add the requested title “${quotedTitle}”` },
                        { step_id: 'step_2', action: 'compose_motion', args: { brief, targetClipId: titleClipId }, reason: 'Animate the newly created title from the user’s motion brief' },
                    ]);
                }
                return this.buildPlan(planId, 'compose_motion', [
                    { step_id: 'step_1', action: 'compose_motion', args: { brief }, reason: 'Write custom motion for the requested layers' },
                ]);
            }
            case 'apply_motion_effect_stack': {
                const prompt = String(intent.originalPrompt || '').toLowerCase();
                const normalizedPrompt = prompt.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                const wholeVideo = /\b(whole video|entire video|all (?:the )?video|every shot|all shots|all clips|whole project)\b/.test(prompt)
                    || /\b(toute la video|video entiere|tout le montage|chaque plan|tous les plans|tous les clips)\b/.test(normalizedPrompt);
                const effects = [];
                const add = type => { if (!effects.some(effect => effect.type === type)) effects.push({ type }); };
                if (/\b(film grain|grain|noise texture|analog noise)\b/.test(prompt)) add('film_grain');
                if (/\b(vignette|darken the edges|dark corners)\b/.test(prompt)) add('vignette');
                if (/\b(glow|bloom|halation)\b/.test(prompt)) add('glow');
                if (/\b(chromatic aberration|rgb split|color fringing)\b/.test(prompt)) add('rgb_split');
                if (/\b(glitch|digital distortion)\b/.test(prompt)) add('glitch');
                if (/\b(radial blur|zoom blur)\b/.test(prompt)) add('blur_radial');
                else if (/\b(motion blur|directional blur)\b/.test(prompt)) add('blur_motion');
                else if (/\b(gaussian blur|soft focus|blur the footage|blur the video)\b/.test(prompt)) add('blur_gaussian');
                if (/\b(fade in|fade into the footage)\b/.test(prompt)) add('fade_in');
                if (/\b(fade out|fade from the footage)\b/.test(prompt)) add('fade_out');
                return this.buildPlan(planId, 'apply_motion_effect_stack', [
                    { step_id: 'step_1', action: 'apply_motion_effect_stack', args: { effects, ...(wholeVideo ? { target: 'all' } : {}) }, reason: effects.length
                        ? `Apply ${effects.map(effect => effect.type.replaceAll('_', ' ')).join(' and ')} to ${wholeVideo ? 'all video shots' : 'the selected footage'}`
                        : 'Resolve the requested footage effects' },
                ]);
            }
            case 'apply_motion_expression': {
                const prompt = String(intent.originalPrompt || '');
                const constraints = intent.constraints || {};
                let property = constraints.property || 'scale';
                if (/\b(rotation|rotate|spin|angle)\b/i.test(prompt)) property = 'rotation';
                else if (/\b(opacity|fade|alpha)\b/i.test(prompt)) property = 'opacity';
                else if (/\b(blur)\b/i.test(prompt)) property = 'blur';
                else if (/\b(x\b|horizontal)\b/i.test(prompt)) property = 'x';
                else if (/\b(y\b|vertical)\b/i.test(prompt)) property = 'y';
                else if (/\b(scale|zoom|size)\b/i.test(prompt)) property = 'scale';

                let expression = constraints.expression || "wiggle(2, 8)";
                if (/\b(bass|pulse with (the )?bass|audio reactive|sound reactive|pulse with (the )?music)\b/i.test(prompt)) {
                    expression = "1 + audioAmp('bass') * 0.22";
                } else if (/\b(pingpong|ping-pong|ping pong|loop( out)? pingpong)\b/i.test(prompt)) {
                    expression = "loopOut('pingpong')";
                } else if (/\b(bounce|inertial bounce|overshoot|rebond)\b/i.test(prompt)) {
                    expression = "1 + bounce(time, 0.12, 3.5, 6)";
                } else if (/\b(loop\s*wiggle|seamless wiggle|seamless loop)\b/i.test(prompt)) {
                    expression = "loopWiggle(2, 10, 4)";
                } else if (/\b(squash|squash and stretch|ecrasement)\b/i.test(prompt)) {
                    expression = "squash(scale)";
                } else if (/\b(wiggle)\b/i.test(prompt)) {
                    const match = prompt.match(/wiggle\((\d+(?:\.\d+)?),\s*(\d+(?:\.\d+)?)\)/i);
                    expression = match ? `wiggle(${match[1]}, ${match[2]})` : "wiggle(2, 8)";
                } else if (/\b(spring)\b/i.test(prompt)) {
                    expression = "spring(time, 180, 14, 1)";
                }

                return this.buildPlan(planId, 'apply_motion_expression', [
                    { step_id: 'step_1', action: 'apply_motion_expression', args: { property, expression, target: constraints.target || 'clip' }, reason: `Apply ${expression} expression to ${property}` },
                ]);
            }
            case 'set_track_matte': {
                const prompt = String(intent.originalPrompt || '');
                const constraints = intent.constraints || {};
                let mode = constraints.mode || 'alpha';
                if (/\b(alpha-inverted|alpha inverted|inverted alpha)\b/i.test(prompt)) mode = 'alpha-inverted';
                else if (/\b(luma-inverted|luma inverted|inverted luma)\b/i.test(prompt)) mode = 'luma-inverted';
                else if (/\b(luma|luminance)\b/i.test(prompt)) mode = 'luma';
                else if (/\b(alpha)\b/i.test(prompt)) mode = 'alpha';

                return this.buildPlan(planId, 'set_track_matte', [
                    { step_id: 'step_1', action: 'set_track_matte', args: { mode, sourceLayerId: constraints.sourceLayerId || null, target: constraints.target || 'clip' }, reason: `Apply ${mode} track matte to layer` },
                ]);
            }
            case 'set_layer_parent': {
                const constraints = intent.constraints || {};
                return this.buildPlan(planId, 'set_layer_parent', [
                    { step_id: 'step_1', action: 'set_layer_parent', args: { parentId: constraints.parentId || null, target: constraints.target || 'clip' }, reason: 'Link layer to parent transform' },
                ]);
            }
            case 'set_vector_trim': {
                const constraints = intent.constraints || {};
                return this.buildPlan(planId, 'set_vector_trim', [
                    { step_id: 'step_1', action: 'set_vector_trim', args: { trimEnd: constraints.trimEnd ?? 1.0, trimStart: constraints.trimStart ?? 0, drawOn: true, target: constraints.target || 'clip' }, reason: 'Animate kinetic vector trim path draw-on' },
                ]);
            }
            case 'apply_aesthetic_preset': {
                const prompt = String(intent.originalPrompt || '').toLowerCase();
                let preset = 'vox';
                if (/\b(ali abdaal|abdaal|clean minimal)\b/.test(prompt)) preset = 'ali_abdaal';
                else if (/\b(mrbeast|mr beast|hyper retention)\b/.test(prompt)) preset = 'mrbeast';
                else if (/\b(iman gadzhi|gadzhi|dark luxury)\b/.test(prompt)) preset = 'iman_gadzhi';
                else if (/\b(apple|apple minimal|showcase)\b/.test(prompt)) preset = 'apple_minimal';
                else if (/\b(hormozi|alex hormozi|bold punch)\b/.test(prompt)) preset = 'hormozi';
                else if (/\b(vox|documentary)\b/.test(prompt)) preset = 'vox';

                return this.buildPlan(planId, 'apply_aesthetic_preset', [
                    { step_id: 'step_1', action: 'apply_aesthetic_preset', args: { preset }, reason: `Apply ${preset.replace('_', ' ')} aesthetic styling` },
                ]);
            }
            case 'apply_style_recipe': {
                const activeStyle = getEditingStyle(useTimelineStore.getState().editingStyle);
                const recipeId = recipeFromText(intent.originalPrompt)
                    // R91: "apply my style" → the recipe of the style picked under the chat box.
                    || activeStyle?.recipeId
                    || null;
                // R173: the style's own caption look (Reel → Big Words) replaces
                // the recipe's when the recipe IS that style's recipe.
                const captionPack = activeStyle?.captionPack && recipeId === activeStyle.recipeId ? activeStyle.captionPack : undefined;
                return this.buildPlan(planId, 'apply_style_recipe', [
                    { step_id: 'step_1', action: 'apply_style_recipe', args: { recipeId, ...(captionPack ? { captionPack } : {}) }, reason: recipeId ? `Apply the ${recipeId} style recipe` : 'Apply a style recipe' },
                ]);
            }
            case 'add_template': {
                // R89: kind and values come from the request ("day 14 of 30",
                // "15-20€", quoted code); defaults fill the rest.
                const tpl = templateFromText(intent.originalPrompt)
                    || (constraints?.kind ? { kind: constraints.kind, params: constraints.params || {} } : null);
                return this.buildPlan(planId, 'add_template', [
                    { step_id: 'step_1', action: 'add_template', args: tpl || { kind: null, params: {} }, reason: tpl ? `Add a ${tpl.kind} template` : 'The requested graphic type or content could not be identified' },
                ]);
            }
            case 'set_brand_kit': {
                // The colour IS in the sentence. Hex first, then a small table
                // of names — enough to cover "make it red" without pretending
                // to be a colour parser.
                const said = String(intent.originalPrompt || '');
                const NAMED = {
                    red: '#ff3b30', orange: '#ff9500', yellow: '#ffe500', green: '#10b981',
                    teal: '#00e5ff', cyan: '#00e5ff', blue: '#2f6bff', indigo: '#5856d6',
                    purple: '#a855f7', violet: '#8a2be2', pink: '#ff3b5c', magenta: '#ff3b5c',
                    white: '#ffffff', black: '#0b0e14', gold: '#c8a96a',
                    rouge: '#ff3b30', orange_fr: '#ff9500', jaune: '#ffe500', vert: '#10b981',
                    bleu: '#2f6bff', violet_fr: '#8a2be2', rose: '#ff3b5c', noir: '#0b0e14', blanc: '#ffffff',
                };
                const hex = (said.match(/#[0-9a-fA-F]{6}\b/) || [])[0] || null;
                let named = null;
                if (!hex) {
                    const low = said.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
                    for (const [word, value] of Object.entries(NAMED)) {
                        const bare = word.replace(/_fr$/, '');
                        if (new RegExp(`\\b${bare}\\b`).test(low)) { named = value; break; }
                    }
                }
                const accent = hex || named;
                return this.buildPlan(planId, 'set_brand_kit', [
                    {
                        step_id: 'step_1',
                        action: 'set_brand_kit',
                        args: { ...(accent ? { accent } : {}), said },
                        reason: accent ? `Set the brand accent to ${accent}` : 'Report what the brand kit needs',
                    },
                ]);
            }
            case 'storyboard_video': {
                // Nothing about the CONTENT is decided here: the planner reads
                // the project's own transcript and duration from the store at
                // execution time, so there is no brief to parse.
                //
                // One thing IS decided — whether to place the storyboard or
                // only show it. Dropping a dozen graphics onto someone's
                // timeline is a big edit, and "show me the storyboard" is a
                // request to look, not to act. The same command answers both;
                // a review run touches nothing.
                const asked = String(intent.originalPrompt || '').toLowerCase();
                const dryRun = /\b(show|preview|plan(?!\s+to)|what would|suggest|montre|planifie|propose)\b/.test(asked)
                    && !/\b(do it|apply|place|add them|go ahead|fais le|applique)\b/.test(asked);
                // A request to apply a whole-video storyboard should use the
                // same AI scene planner and compound compositor as a designed
                // motion pass. Keep the lightweight deterministic storyboard
                // for previews, where the user is only asking what would be
                // placed and has not approved any timeline changes.
                if (!dryRun) {
                    const autoCreative = /ROKA Auto creative direction/i.test(asked);
                    return this.buildPlan(planId, 'design_scene', [{
                        step_id: 'step_1',
                        action: 'design_scene',
                        args: { brief: String(intent.originalPrompt || 'Create a contextual motion graphics sequence').trim(), wholeVideo: true, asCompound: false, ...(autoCreative ? { autoCreative: true } : {}) },
                        reason: autoCreative ? 'Let ROKA build and animate original visuals for the moments that need them' : 'Design an evidence-led motion sequence and place it across the full edit',
                    }]);
                }
                return this.buildPlan(planId, 'storyboard_video', [
                    {
                        step_id: 'step_1',
                        action: 'storyboard_video',
                        args: { dryRun },
                        reason: dryRun
                            ? 'Plan a graphic for each moment worth showing, and report the plan without changing the edit'
                            : 'Plan a graphic for each moment worth showing, across the whole video',
                    },
                ]);
            }
            case 'design_scene': {
                // The brief IS the prompt: the director reads its tone and
                // beats (motion/SceneDirector.js), so nothing is decided here
                // beyond passing the words through intact.
                const brief = String(intent.originalPrompt || intent.constraints?.brief || '').trim();
                const wholeVideo = /\b(?:throughout|across (?:the )?(?:whole|entire) (?:video|edit|timeline)|through (?:the )?(?:whole )?video|whole[- ]video|full[- ]edit|entire video|from beginning to end)\b/i.test(brief);
                const autoCreative = /ROKA Auto creative direction/i.test(brief);
                return this.buildPlan(planId, 'design_scene', [{
                    step_id: 'step_1', action: 'design_scene',
                    // Not bundled by default: text layers inside a compound clip have no
                    // export source yet, and the server then drops every overlay.
                    args: { brief, wholeVideo, asCompound: false, ...(autoCreative ? { autoCreative: true } : {}) },
                    reason: wholeVideo
                        ? autoCreative ? 'Let ROKA build an original transcript-grounded visual direction across the edit' : 'Design an evidence-led motion sequence across the full edit'
                        : 'Design the requested graphics sequence on the timeline',
                }]);
            }
            case 'open_design_studio': return this.planSingleStep(planId, 'open_design_studio', 'Open the Figma-class Design Studio');
            case 'open_saved_design': return this.planSingleStep(planId, 'open_saved_design', 'Open the saved design for this video project');
            case 'open_planner': return this.planSingleStep(planId, 'open_planner', 'Save this project and open the Planner');
            case 'list_scheduled_posts': return this.planSingleStep(planId, 'list_scheduled_posts', 'Read upcoming scheduled posts');
            case 'prepare_social_post': return this.buildPlan(planId, 'prepare_social_post', [{
                step_id: 'step_1', action: 'prepare_social_post', args: {
                    platform: constraints?.platform || constraints?.provider || null,
                    request: intent.originalPrompt || '',
                }, reason: 'Open a Planner draft for this project; do not schedule or publish it',
            }]);
            case 'add_motion_component': {
                const raw = String(intent.originalPrompt || '');
                const text = raw.toLowerCase();
                // A generic request is a whole-video art direction request,
                // not a request for one title. Keep model-produced intents
                // on the same path as explicit CommandRegistry phrases;
                // otherwise the defaults below turn "create motion graphics"
                // into one oversized title made from the first caption words.
                const namesOneComponent = /\b(title(?:\s+sequence)?|kinetic(?:\s+title)?|stat(?:\s+callout)?|metric(?:\s+callout)?|growth(?:\s+callout)?|lower\s+third|quote(?:\s+card)?|cta(?:\s+card)?|data\s+counter)\b/i.test(raw);
                if (!namesOneComponent) {
                    return this.buildPlan(planId, 'design_scene', [
                        {
                            step_id: 'step_1',
                            action: 'design_scene',
                            args: { brief: raw, wholeVideo: true, asCompound: false },
                            reason: 'Design an evidence-led motion graphics sequence and place it across the full edit',
                        },
                    ]);
                }
                let component = 'TitleSequence';
                let preset = 'cinematic';
                const notCompound = /\b(?:flat|unbundle|separate tracks|flatten)\b/i.test(text);
                const wantsCompound = !notCompound;
                const params = { asCompound: wantsCompound };
                // The words to show: quoted text, or what follows "saying" / "that says" / "with the text".
                const quoted = raw.match(/["“”«]([^"“”«»]{1,80})["“”»]/);
                const said = raw.match(/\b(?:saying|that says|which says|with the text|reading|disant)\s*:?\s+(.{1,80})$/i);
                const shown = (quoted?.[1] || said?.[1] || '').trim().replace(/[.!]+$/, '');
                if (shown) params.title = shown;
                const figure = raw.match(/[+-]?[$€£]?\d[\d,.]*\s*(?:%|x|k|m|€|\$)?/i);
                if (text.includes('kinetic')) {
                    component = 'KineticTitle';
                    preset = text.includes('creator') ? 'creator' : 'punchy';
                } else if (text.includes('stat') || text.includes('metric') || text.includes('growth')) {
                    component = 'StatCallout';
                    preset = text.includes('growth') ? 'growth' : 'metric-callout';
                    if (figure) params.value = figure[0].replace(/\s+/g, '');
                    if (shown) { params.label = shown; delete params.title; }
                } else if (text.includes('lower third')) {
                    component = 'LowerThird';
                    preset = text.includes('modern') ? 'modern-line' : 'pro-minimal';
                } else if (text.includes('quote')) {
                    component = 'QuoteCard';
                    preset = 'editorial';
                } else if (text.includes('cta') || text.includes('subscribe') || text.includes('follow')) {
                    component = 'CTAWidget';
                    preset = 'subscribe';
                } else {
                    component = 'TitleSequence';
                    preset = text.includes('bold') ? 'modern-bold' : text.includes('minimal') ? 'minimal' : 'cinematic';
                }
                if (!params.title && !params.label && (component === 'TitleSequence' || component === 'KineticTitle')) {
                    const words = Array.isArray(state?.captions) ? state.captions : [];
                    if (words.length > 0) {
                        const snippet = words.slice(0, 5).map(w => w.word || w.text || '').filter(Boolean).join(' ').trim();
                        if (snippet) params.title = snippet.toUpperCase();
                    } else if (state?.transcriptSummary) {
                        params.title = String(state.transcriptSummary).slice(0, 30).trim().toUpperCase();
                    }
                }
                return this.buildPlan(planId, 'add_motion_component', [
                    { step_id: 'step_1', action: 'addMotionComponent', args: { component, preset, params }, reason: wantsCompound ? `Add a ${component} (${preset}) motion component as a compound clip` : `Add a ${component} (${preset}) motion component` },
                ]);
            }
            case 'layout_split_screen':       return this.planSingleStep(planId, 'layout_split_screen', 'Split screen: speaker top, b-roll bottom');
            case 'layout_picture_in_picture': return this.planSingleStep(planId, 'layout_picture_in_picture', 'Picture in picture');
            case 'interview_layout': return this.buildPlan(planId, 'interview_layout', [
                { step_id: 'step_1', action: 'interview_layout', args: {
                    layout: constraints?.layout || 'fullscreen',
                    speaker: constraints?.speaker || 'guest',
                    mainSpeaker: constraints?.mainSpeaker,
                    smallSpeaker: constraints?.smallSpeaker,
                    scope: constraints?.scope,
                    range: constraints?.range,
                }, reason: 'Apply the requested two-speaker interview composition' },
            ]);
            case 'set_speaker_identity': return this.buildPlan(planId, 'set_speaker_identity', [
                { step_id: 'step_1', action: 'set_speaker_identity', args: { identities: constraints?.identities || {} }, reason: 'Save the user-confirmed speaker names for this interview' },
            ]);
            case 'layout_fullscreen':         return this.planSingleStep(planId, 'layout_fullscreen', 'Full-screen cutaway');
            case 'emphasize_keywords': return this.planSingleStep(planId, 'emphasize_keywords', 'Highlight the key word of each caption');
            case 'clear_keywords':     return this.planSingleStep(planId, 'clear_keywords', 'Remove key word highlights from the captions');
            case 'add_shadow':    return this.planSingleStep(planId, 'add_shadow', 'Add a drop shadow');
            case 'remove_shadow': return this.planSingleStep(planId, 'remove_shadow', 'Remove the drop shadow');
            case 'add_blur_zone': {
                // R99: freeform zone blur. The location (a named corner or
                // edge, optionally a size word) is parsed from the prompt;
                // a prompt naming no location at all gets the default
                // top-right corner (zoneQuery.js) rather than failing --
                // same "no keyword -> sensible default" rule add_sticker
                // (R97) established.
                const zone = zoneFromText(intent.originalPrompt);
                return this.buildPlan(planId, 'add_blur_zone', [
                    { step_id: 'step_1', action: 'add_blur_zone', args: { zone }, reason: 'Blur a zone of the frame' },
                ]);
            }
            case 'remove_blur_zone': return this.planSingleStep(planId, 'remove_blur_zone', 'Remove the blur zone');
            case 'apply_lut':      return this.planApplyLUT(planId, constraints, intent.originalPrompt);
            case 'clear_lut':      return this.planClearLUT(planId, constraints);
            case 'recommend_luts': return this.planRecommendLUTs(planId, constraints);
            case 'speaker_intro_cards': return this.planSingleStep(planId, 'speaker_intro_cards', 'Add editable speaker introduction cards for verified interview speakers');
            case 'detect_speakers': return this.planSingleStep(planId, 'detect_speakers', 'Detect who is speaking (no timeline changes)');
            case 'detect_scene':    return this.planSingleStep(planId, 'detect_scene', 'Analyse framing and plan camera angles (no timeline changes)');
            case 'virtual_multicam': return this.planSingleStep(planId, 'virtual_multicam', 'Cut between camera angles that follow whoever is speaking');
            case 'apply_angle':     return this.planSingleStep(planId, 'apply_angle', 'Apply the planned camera angles to the clips');
            case 'animate_automatically': return this.planSingleStep(planId, 'animate_automatically', 'Detect and animate the most interesting moments — reveals, punchlines, emphasis, and emotional beats');
            case 'place_contextual_illustrations': return this.buildPlan(planId, 'place_contextual_illustrations', [
                { step_id: 'step_1', action: 'place_contextual_illustrations', args: { max: 4 }, reason: 'Add animated vector illustrations where the transcript matches a supported subject' },
            ]);
            case 'create_video_from_script': {
                // The script IS the prompt, same pattern as design_scene's
                // brief: SceneSegmenter/createVideoFromScript reads the raw
                // text itself, nothing is decided or stripped here.
                const script = String(intent.originalPrompt || intent.constraints?.script || '').trim();
                return this.buildPlan(planId, 'create_video_from_script', [
                    { step_id: 'step_1', action: 'create_video_from_script', args: { script }, reason: 'Build a cartoonish-style video from this script using stock vectors/video/photo, with no footage needed' },
                ]);
            }
            case 'create_video_from_assets': {
                const request = String(intent.originalPrompt || '').trim();
                const constraints = intent.constraints || {};
                const asksForImages = /\b(images?|photos?|pictures?|photographs?)\b|\b(images|photos|photographies)\b/i.test(request);
                const referenceOnly = /\b(?:brand ?kit|logo|reference image|mood ?board|style guide|inspiration image)\b/i.test(request)
                    && !/\b(?:include|use|build|make|create|turn).{0,24}\b(?:image|photo|logo)\b/i.test(request);
                const includeImages = typeof constraints.includeImages === 'boolean'
                    ? constraints.includeImages
                    : !/\bvideos?(?: clips?)? only\b/i.test(request) && (!referenceOnly || asksForImages);
                const durationMatch = request.match(/\b(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/i);
                const shotMatch = request.match(/\b(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)\s*(?:second|sec)s?\s+shots?\b/i);
                const targetDuration = Number(constraints.targetDuration) || (durationMatch ? Number(durationMatch[1]) : null);
                const shotDuration = Number(constraints.shotDuration) || (shotMatch ? (Number(shotMatch[1]) + Number(shotMatch[2])) / 2 : null);
                const speedFactor = Number(constraints.speedFactor) || (/\bslow[- ]motion\b/i.test(request) ? 0.75 : null);
                const preserveSourceOrder = constraints.preserveSourceOrder === true;
                const style = constraints.style || (/\bbeautiful\s+visuals?\b/i.test(request) ? 'cinematic' : undefined);
                const assetIds = Array.isArray(constraints.assetIds)
                    ? [...new Set(constraints.assetIds.map(id => String(id || '').trim()).filter(Boolean))]
                    : [];
                const baseAssetIds = Array.isArray(constraints.baseAssetIds)
                    ? [...new Set(constraints.baseAssetIds.map(id => String(id || '').trim()).filter(Boolean))]
                    : [];
                const overlayAssetIds = Array.isArray(constraints.overlayAssetIds)
                    ? [...new Set(constraints.overlayAssetIds.map(id => String(id || '').trim()).filter(Boolean))]
                    : [];
                const suggestedUseByAssetId = new Map(buildAssetManifest(state?.assets || []).map(asset => [asset.id, asset.suggestedUse]));
                const overlayPlacements = Array.isArray(constraints.overlayPlacements)
                    ? constraints.overlayPlacements.slice(0, 12).filter(item => item && item.assetId).map(item => ({
                        assetId: String(item.assetId),
                        ...(item.start != null && item.start !== '' && Number.isFinite(Number(item.start)) && Number(item.start) >= 0 ? { start: Number(item.start) } : {}),
                        ...(item.duration != null && item.duration !== '' && Number.isFinite(Number(item.duration)) && Number(item.duration) > 0 ? { duration: Number(item.duration) } : {}),
                        kind: ['graphic', 'cutaway'].includes(item.kind)
                            ? item.kind
                            : suggestedUseByAssetId.get(String(item.assetId)) === 'overlay_cutaway' ? 'cutaway' : 'graphic',
                        ...(item.layout && ['fullscreen', 'split', 'pip'].includes(item.layout) ? { layout: item.layout } : {}),
                        ...(item.x != null && item.x !== '' && Number.isFinite(Number(item.x)) ? { x: Math.max(0, Math.min(100, Number(item.x))) } : {}),
                        ...(item.y != null && item.y !== '' && Number.isFinite(Number(item.y)) ? { y: Math.max(0, Math.min(100, Number(item.y))) } : {}),
                        ...(item.scale != null && item.scale !== '' && Number.isFinite(Number(item.scale)) ? { scale: Math.max(0.1, Math.min(8, Number(item.scale))) } : {}),
                    }))
                    : [];
                const sourceSegments = Array.isArray(constraints.sourceSegments)
                    ? constraints.sourceSegments.slice(0, 60).filter(segment => segment && segment.assetId
                        && Number.isFinite(Number(segment.start)) && Number(segment.start) >= 0
                        && Number.isFinite(Number(segment.end)) && Number(segment.end) > Number(segment.start))
                        .map(segment => ({
                            assetId: String(segment.assetId),
                            start: Number(segment.start),
                            end: Number(segment.end),
                            ...(segment.reason ? { reason: String(segment.reason).slice(0, 180) } : {}),
                        }))
                    : [];
                return this.buildPlan(planId, 'create_video_from_assets', [
                    { step_id: 'step_1', action: 'create_video_from_assets', args: {
                        ...(assetIds.length ? { assetIds } : {}),
                        ...(baseAssetIds.length ? { baseAssetIds } : {}),
                        ...(overlayAssetIds.length ? { overlayAssetIds } : {}),
                        ...(overlayPlacements.length ? { overlayPlacements } : {}),
                        ...(sourceSegments.length ? { sourceSegments } : {}),
                        ...(request ? { selectionBrief: request } : {}),
                        ...(constraints.rebuildTimeline === true ? { rebuildTimeline: true } : {}),
                        ...(constraints.reorder === true ? { reorder: true } : {}),
                        ...(preserveSourceOrder ? { preserveSourceOrder: true } : {}),
                        includeImages,
                        ...(Number(constraints.sourceDuration) > 0 ? { sourceDuration: Number(constraints.sourceDuration) } : {}),
                        ...(targetDuration ? { targetDuration } : {}),
                        ...(shotDuration ? { shotDuration } : {}),
                        ...(Number(constraints.imageDuration) > 0 ? { imageDuration: Number(constraints.imageDuration) } : {}),
                        ...(speedFactor ? { speedFactor } : {}),
                        ...(style ? { style } : {}),
                    }, reason: 'Build a visual edit from the user’s uploaded media assets' },
                ]);
            }
            case 'resume_failed_job': return this.planSingleStep(planId, 'resume_failed_job', 'Continue the last edit from where it stopped'); // R131
            case 'reset_crop':  return this.planResetCrop(planId);
            case 'split_speakers': return this.planSplitSpeakers(planId);
            case 'remove_speaker': return this.planRemoveSpeaker(planId, constraints || {}, intent.originalPrompt || '');
            case 'compound_clean_dynamic': return this.planCompoundCleanDynamic(planId, constraints, intent.originalPrompt);
            case 'compound_clean_virtual_multicam': return this.planCompoundCleanVirtualMulticam(planId);
            case 'compound_split_speakers_virtual_multicam': return this.planSplitSpeakersVirtualMulticam(planId);
            default:
                console.warn(`[EditPlanner] Unhandled operation: ${operation}`);
                return null;
        }
    }

    // ── Plan Generators ───────────────────────────────────────────────────────

    static planSplit(planId, clip, track, constraints, _state) {
        if (!clip || !track) return this.errorPlan(planId, 'No clip selected for split');

        const steps = [];
        let stepNum = 1;

        steps.push({ step_id: `step_${stepNum++}`, action: ACTIONS.VALIDATE_CLIP_EXISTS, clip_id: clip.id, track_id: track.id });

        const mode = constraints.mode || 'midpoint';
        let timestamp = null;

        if (mode === 'timestamp' && constraints.timestamp !== undefined) {
            timestamp = constraints.timestamp;
        } else if (mode === 'playhead') {
            steps.push({ step_id: `step_${stepNum++}`, action: ACTIONS.GET_PLAYHEAD_POSITION, output: 'split_timestamp' });
        } else {
            steps.push({ step_id: `step_${stepNum++}`, action: ACTIONS.COMPUTE_SPLIT_TIMESTAMP, clip_id: clip.id, clip_start: clip.start, clip_duration: clip.duration, mode, output: 'split_timestamp' });
        }

        steps.push({ step_id: `step_${stepNum++}`, action: ACTIONS.SPLIT_CLIP, clip_id: clip.id, track_id: track.id, timestamp, use_computed: timestamp === null ? 'split_timestamp' : null });

        return this.buildPlan(planId, 'split_clip', steps);
    }

    static planCutAtPlayhead(planId, clip, track, _state) {
        return this.buildPlan(planId, 'cut_at_playhead', [
            { step_id: 'step_1', action: ACTIONS.GET_PLAYHEAD_POSITION, output: 'cut_timestamp' },
            { step_id: 'step_2', action: ACTIONS.SPLIT_CLIP, clip_id: clip?.id, track_id: track?.id, use_computed: 'cut_timestamp' }
        ]);
    }

    static planCutAtTimestamp(planId, clip, track, constraints) {
        if (constraints.timestamp === undefined) return this.errorPlan(planId, 'No timestamp specified for cut');
        return this.buildPlan(planId, 'cut_at_timestamp', [
            { step_id: 'step_1', action: ACTIONS.SPLIT_CLIP, clip_id: clip?.id, track_id: track?.id, timestamp: constraints.timestamp }
        ]);
    }

    static planCutSegment(planId, constraints) {
        if (!Number.isFinite(Number(constraints.start)) || !Number.isFinite(Number(constraints.end)) || Number(constraints.end) <= Number(constraints.start)) {
            return this.errorPlan(planId, 'No valid time range specified for segment cut');
        }
        return this.buildPlan(planId, 'cut_segment', [
            // The old five-step plan emitted split commands but compileRemoveClip
            // could not resolve its use_computed reference, so the actual cut
            // was silently omitted. The timeline store already provides one
            // atomic, history-aware range cut that removes the span and ripples
            // every track together.
            { step_id: 'step_1', action: ACTIONS.CUT_SEGMENT, start: constraints.start, end: constraints.end }
        ]);
    }

    static planRemove(planId, clipId, track) {
        if (!clipId) return this.errorPlan(planId, 'No clip specified for removal');
        return this.buildPlan(planId, 'remove_clip', [
            { step_id: 'step_1', action: ACTIONS.VALIDATE_CLIP_EXISTS, clip_id: clipId },
            { step_id: 'step_2', action: ACTIONS.REMOVE_CLIP, clip_id: clipId, track_id: track?.id }
        ]);
    }

    static planTrim(planId, clip, track, constraints) {
        if (!clip) return this.errorPlan(planId, 'No clip selected for trim');

        let trimAmount = constraints.duration;
        if (constraints.targetDuration !== undefined) {
            trimAmount = clip.duration - constraints.targetDuration;
            if (trimAmount <= 0) return this.errorPlan(planId, `Clip is already ${clip.duration.toFixed(1)}s, cannot trim to ${constraints.targetDuration}s`);
        }

        const steps = [
            { step_id: 'step_1', action: ACTIONS.COMPUTE_TRIM_BOUNDS, clip_id: clip.id, current_start: clip.start, current_duration: clip.duration, trim_amount: trimAmount, target_duration: constraints.targetDuration, trim_from: constraints.from || 'end' }
        ];

        if (constraints.from === 'start') {
            steps.push({ step_id: 'step_2', action: ACTIONS.TRIM_CLIP_START, clip_id: clip.id, track_id: track?.id, use_computed: 'trim_bounds' });
        } else {
            steps.push({ step_id: 'step_2', action: ACTIONS.TRIM_CLIP_END, clip_id: clip.id, track_id: track?.id, use_computed: 'trim_bounds' });
        }

        return this.buildPlan(planId, 'trim_clip', steps);
    }

    static planDuplicate(planId, clip, track) {
        if (!clip) return this.errorPlan(planId, 'No clip selected to duplicate');
        return this.buildPlan(planId, 'duplicate_clip', [
            { step_id: 'step_1', action: ACTIONS.DUPLICATE_CLIP, clip_id: clip.id, track_id: track?.id, insert_after: true }
        ]);
    }

    static planSpeedChange(planId, clip, track, constraints) {
        return this.buildPlan(planId, 'set_clip_speed', [
            { step_id: 'step_1', action: ACTIONS.SET_CLIP_SPEED, clip_id: clip?.id, track_id: track?.id, speed: constraints.speed || 1.0, maintain_pitch: true }
        ]);
    }

    static planAspectRatio(planId, constraints) {
        return this.buildPlan(planId, 'set_aspect_ratio', [
            // R91: Reel style → 9:16 by default, filled with a crop on the speaker.
            { step_id: 'step_1', action: ACTIONS.SET_ASPECT_RATIO,
              ratio: constraints.ratio || (useTimelineStore.getState().editingStyle === 'reel' ? '9:16' : '16:9'),
              reframe_mode: useTimelineStore.getState().editingStyle === 'reel' ? 'face' : 'auto_center' }
        ]);
    }

    // ── Per-asset step builder ────────────────────────────────────────────────
    // Groups timeline clips by assetId so we always generate 1 step per UNIQUE
    // SOURCE FILE — not 1 step per clip. This prevents the step explosion when
    // silence removal has already segmented the timeline into hundreds of clips:
    // each clip group shares the same assetId, so they collapse back to 1 step.
    static _buildPerAssetSteps(state, action, extraFields = {}) {
        const freshTracks = state.manager?.toLegacyTracks() || state.tracks || [];
        const videoTracks = freshTracks.filter(t => t.type === 'video');
        const allVideoClips = videoTracks
            .flatMap(t => (t.clips || []))
            .sort((a, b) => a.start - b.start);
        const allClips = state._audioScopeClipId
            ? allVideoClips.filter(clip => String(clip.id) === String(state._audioScopeClipId))
            : allVideoClips;

        // Deduplicate by the canonical source path before the editor asset id.
        // Imports can create multiple asset records for one source recording,
        // while proxy URLs may carry a different query token per placement.
        // A cleanup job must run once per file, never once per timeline clip.
        const assetMap = new Map();
        for (const clip of allClips) {
            const canonicalPath = resolveClipSourcePath(clip, state.assets);
            const normalizedUrl = (clip.sourceUrl || clip.url || '').split(/[?#]/)[0];
            const key = canonicalPath || normalizedUrl || clip.assetId || clip.id;
            if (!assetMap.has(key)) {
                const asset = state.assets?.find(a => a.id === clip.assetId);
                assetMap.set(key, { firstClip: clip, asset, canonicalPath, assetIds: new Set() });
            }
            if (clip.assetId) assetMap.get(key).assetIds.add(clip.assetId);
        }

        const uniqueAssets = [...assetMap.values()];
        console.log(`[EditPlanner] _buildPerAssetSteps(${action}): ${uniqueAssets.length} unique asset(s) across ${allClips.length} clip(s)`);

        // Extract GCS-relative raw path from any URL format the asset might store.
        // Handles: "raw/…", full HTTPS GCS URL, "/api/proxy/gcs-media/proxies/…" API URL.
        const toGcsRawPath = (url) => {
            if (!url) return null;
            if (url.startsWith('raw/') || url.startsWith('temp/')) return url;
            const m = url.match(/\/(raw\/[^?#]+)/);
            if (m) return m[1];
            const p = url.match(/\/api\/proxy\/gcs-media\/proxies\/([^/]+)\/([^/]+)/);
            if (p) return `raw/${p[1]}/${p[2]}`;
            return null;
        };

        return uniqueAssets.map(({ firstClip, asset, canonicalPath, assetIds }, i) => {
            const groupedAssetIds = [...assetIds];
            const filePath = toGcsRawPath(canonicalPath)
                || toGcsRawPath(asset?.gcsPath)
                || toGcsRawPath(asset?.sourceUrl)
                || toGcsRawPath(firstClip.sourceUrl)
                || toGcsRawPath(asset?.proxyUrl)
                || null;

            return {
                step_id: `step_${i + 1}`,
                action,
                ...extraFields,
                asset_id:  firstClip.assetId || null, // primary identity for older API consumers
                asset_ids: groupedAssetIds.length > 1 ? groupedAssetIds : undefined,
                file_path: filePath,                  // source file to send to backend
                target_asset_count: uniqueAssets.length,
                target_clip_count: allClips.filter(clip => ((groupedAssetIds.length && groupedAssetIds.includes(clip.assetId))
                    || (!firstClip.assetId && resolveClipSourcePath(clip, state.assets) === canonicalPath))).length,
                // Capture identity at plan time. Audio jobs can take minutes;
                // never infer the target from whatever is selected when they
                // finish.
                // clip_id is a target restriction only for an explicitly
                // selected clip. Keep a representative source clip separately
                // so the worker can bind and verify each per-file result.
                ...(state._audioScopeClipId ? { clip_id: state._audioScopeClipId } : {}),
                source_clip_id: firstClip.id,
                clip_scope_only: Boolean(state._audioScopeClipId),
                source_duration: Number(asset?.sourceDuration || asset?.duration) || null,
            };
        });
    }

    /**
     * R91: silence-removal pacing. An explicit value wins, then the editing
     * style's pacing (podcast cuts only long pauses, reel cuts tight), then
     * the long-standing default.
     */
    static _silencePacing(constraints = {}) {
        const pace = stylePacing(useTimelineStore.getState().editingStyle);
        return {
            min_duration: constraints.min_duration || pace?.minSilence || 0.5,
            // `padding` is kept on BOTH sides of speech, so it is also the
            // breath left at the join (2 × padding). 0.05 s clipped word edges
            // (speech-to-text word times are often a little late/early) and
            // glued sentences together; 0.12 s is the floor for style values.
            padding:      constraints.padding      || Math.max(0.12, pace?.padding || 0.12),
        };
    }

    static planSilenceRemoval(planId, constraints) {
        const state = useTimelineStore.getState();
        const pace = this._silencePacing(constraints);
        const steps = this._buildPerAssetSteps(state, ACTIONS.SILENCE_REMOVAL, {
            threshold:    constraints.threshold    || '-30dB',
            min_duration: pace.min_duration,
            padding:      pace.padding,
        });

        if (steps.length === 0) {
            return this.buildPlan(planId, 'silence_removal', [
                { step_id: 'step_1', action: ACTIONS.SILENCE_REMOVAL, threshold: constraints.threshold || '-30dB', min_duration: pace.min_duration, padding: pace.padding }
            ]);
        }

        // Keep explicit source identity even for one asset. `$uploaded_file`
        // may point at a stale/last imported file in a multi-asset project.
        if (steps.length === 1) {
            return this.buildPlan(planId, 'silence_removal', steps);
        }

        return this.buildPlan(planId, 'silence_removal', steps);
    }

    static planFillerRemoval(planId, constraints = {}, originalPrompt = '') {
        const state = useTimelineStore.getState();
        const requestedFillers = extractRequestedFillers(originalPrompt);
        const steps = this._buildPerAssetSteps(state, 'remove_filler_words', {
            ...(requestedFillers.length ? { requested_fillers: requestedFillers } : {}),
        });

        if (steps.length === 0) {
            return this.buildPlan(planId, 'remove_filler_words', [{ step_id: 'step_1', action: 'remove_filler_words' }]);
        }

        return this.buildPlan(planId, 'remove_filler_words', steps);
    }

    static planAudioDenoise(planId, constraints = {}) {
        const state = this.audioTargetState(useTimelineStore.getState(), constraints);
        const steps = this._buildPerAssetSteps(state, 'denoise_audio', { strength: constraints.strength || 0.7, target: constraints.target || 'all' });
        return this.buildPlan(planId, 'denoise_audio', steps.length ? steps : [{ step_id: 'step_1', action: 'denoise_audio', strength: constraints.strength || 0.7, target: constraints.target || 'all' }]);
    }

    static planNormalizeAudio(planId, constraints = {}) {
        const state = this.audioTargetState(useTimelineStore.getState(), constraints);
        const steps = this._buildPerAssetSteps(state, 'normalize_audio', { target_lufs: constraints.target_lufs || -14, target: constraints.target || 'all' });
        return this.buildPlan(planId, 'normalize_audio', steps.length ? steps : [{ step_id: 'step_1', action: 'normalize_audio', target_lufs: constraints.target_lufs || -14, target: constraints.target || 'all' }]);
    }

    /** Resolve explicit single-clip audio scope; all is the safe default. */
    static audioTargetState(state, constraints = {}) {
        const selectedIds = (state?.selectedClipIds || []).map(String).filter(Boolean);
        const explicitClipScope = constraints.target === 'clip' || constraints.scope === 'clip';
        if (!explicitClipScope && !(constraints.target !== 'all' && selectedIds.length === 1)) return state;
        const selected = new Set(explicitClipScope
            ? [state?.activeClipId, ...selectedIds].filter(Boolean).map(String)
            : selectedIds);
        const tracks = state?.tracks || [];
        const chosen = tracks.filter(track => track.type === 'video').flatMap(track => track.clips || [])
            .find(clip => selected.has(String(clip.id)) || selected.has(String(clip.clipId)));
        if (!chosen) return { ...state, manager: null, tracks: [] };
        return {
            ...state,
            manager: null,
            _audioScopeClipId: chosen.id,
            tracks: tracks.map(track => ({ ...track, clips: track.type === 'video'
                ? (track.clips || []).filter(clip => clip.id === chosen.id)
                : [] })),
        };
    }

    static planAutoCaptions(planId, constraints) {
        const selected = useTimelineStore.getState().selectedTimelineRange;
        const rangeStart = Number(constraints?.range_start ?? (constraints?.scope === 'range' ? selected?.start : NaN));
        const rangeEnd = Number(constraints?.range_end ?? (constraints?.scope === 'range' ? selected?.end : NaN));
        const clipId = constraints?.clip_id || null;
        const targetLanguage = constraints?.targetLanguage || constraints?.target_language || null;
        return this.buildPlan(planId, 'auto_captions', [{
            step_id: 'step_1', action: 'auto_captions',
            language: constraints?.language || 'auto', style: constraints?.style || 'default',
            ...(targetLanguage ? { target_language: targetLanguage } : {}),
            ...(Number.isFinite(rangeStart) && Number.isFinite(rangeEnd) && rangeEnd > rangeStart
                ? { scope: 'range', range_start: rangeStart, range_end: rangeEnd }
                : clipId ? { scope: 'clip', clip_id: clipId } : {}),
        }]);
    }

    static planLocateVisualTargets(planId, constraints = {}) {
        return this.buildPlan(planId, 'locate_visual_targets', [{
            step_id: 'step_1', action: 'locate_visual_targets',
            query: String(constraints.query || '').trim(),
            ...(constraints.asset_id ? { asset_id: constraints.asset_id } : {}),
            reason: 'Search video frames for timestamped visual matches and return them for review',
        }], { requiresApproval: false });
    }

    static planSearchUploadedAssets(planId, constraints = {}) {
        const query = String(constraints.query || '').trim();
        return this.buildPlan(planId, 'search_uploaded_assets', [{
            step_id: 'step_1', action: 'search_uploaded_assets', query,
            reason: `Search uploaded asset names and saved analysis for “${query}”`,
        }], { requiresApproval: false });
    }

    static planApplyTargetRanges(planId, constraints = {}) {
        return this.buildPlan(planId, 'apply_target_ranges', [{
            step_id: 'step_1', action: 'apply_target_ranges',
            operation: constraints.operation === 'broll' ? 'broll' : 'cut',
            target_ids: Array.isArray(constraints.target_ids) ? constraints.target_ids : [],
            confirmed: constraints.confirmed === true,
            reason: 'Apply an explicitly confirmed edit only to reviewed target ranges',
        }], { requiresApproval: false });
    }

    static planVolumeAdjust(planId, clip, constraints) {
        const state = useTimelineStore.getState();
        const allClips = (state.tracks || []).filter(track => track.type === 'video')
            .reduce((count, track) => count + (track.clips || []).length, 0);
        const candidateClipId = clip?.id || state.activeClipId || state.selectedClipIds?.[0] || null;
        const selectedClipId = (state.tracks || []).filter(track => track.type === 'video')
            .some(track => (track.clips || []).some(item => item.id === candidateClipId)) ? candidateClipId : null;
        const selectedIds = (state.selectedClipIds || []).filter(id => (state.tracks || []).some(track => track.type === 'video' && (track.clips || []).some(item => item.id === id)));
        const namedIds = constraints?._explicitTargetClip && clip?.id ? [clip.id] : [];
        const targetIds = constraints?.target === 'all' ? ['$ALL_CLIPS']
            : constraints?.target === 'clip' ? (namedIds.length ? namedIds : selectedIds.length ? selectedIds : [selectedClipId].filter(Boolean))
                : namedIds.length ? namedIds : selectedIds.length ? selectedIds : ['$ALL_CLIPS'];
        return this.buildPlan(planId, 'adjust_volume', targetIds.map((targetClipId, index) => ({
            step_id: `step_${index + 1}`, action: ACTIONS.ADJUST_VOLUME, clip_id: targetClipId,
            volume: constraints.volume ?? constraints.amount, normalize: constraints.normalize || false,
            target_count: targetClipId === '$ALL_CLIPS' ? allClips : targetIds.length,
            target: targetClipId === '$ALL_CLIPS' ? 'all' : 'clip',
        })));
    }

    static planAddTransition(planId, clip, constraints, originalPrompt = '') {
        const state = useTimelineStore.getState();
        const explicitIds = constraints?._explicitTargetClip && clip?.id ? [clip.id] : [constraints?.clip_id || constraints?.clipId].filter(Boolean);
        const selectedIds = (state.selectedClipIds || []).filter(Boolean);
        const targetIds = constraints.target === 'all' ? ['$ALL_CLIPS']
            : constraints.target === 'clip' ? (explicitIds.length ? explicitIds : selectedIds.length ? selectedIds : [clip?.id].filter(Boolean))
                : explicitIds.length ? explicitIds : selectedIds.length ? selectedIds : ['$ALL_CLIPS'];
        return this.buildPlan(planId, 'add_transition', targetIds.map((targetId, index) => ({
            // R89: the type is resolved onto the pack here (free text → pack
            // name). Whole-project by default; honor a named or selected clip.
            step_id: `step_${index + 1}`, action: ACTIONS.ADD_TRANSITION, clip_id: targetId,
            type: normalizeTransitionType(constraints.type) || transitionFromText(constraints.type) || transitionFromText(originalPrompt) || getEditingStyle(state.editingStyle)?.transition || 'dip',
            duration: constraints.duration || null, position: 'between_clips',
        })));
    }

    static planAddFilter(planId, clip, constraints) {
        const state = useTimelineStore.getState();
        const explicitIds = constraints?._explicitTargetClip && clip?.id ? [clip.id] : [constraints?.clip_id || constraints?.clipId].filter(Boolean);
        const selectedIds = (state.selectedClipIds || []).filter(Boolean);
        const targetIds = constraints.target === 'all' ? ['$ALL_CLIPS']
            : constraints.target === 'clip' ? (explicitIds.length ? explicitIds : selectedIds.length ? selectedIds : [clip?.id].filter(Boolean))
                : explicitIds.length ? explicitIds : selectedIds.length ? selectedIds : ['$ALL_CLIPS'];
        return this.buildPlan(planId, 'add_filter', targetIds.map((targetId, index) => ({
            step_id: `step_${index + 1}`, action: ACTIONS.ADD_FILTER, clip_id: targetId,
            filter_type: constraints.type, intensity: constraints.intensity ?? 0.5,
        })));
    }

    static planAddText(planId, constraints) {
        return this.buildPlan(planId, 'add_text', [
            { step_id: 'step_1', action: ACTIONS.ADD_TEXT_OVERLAY, text: constraints.text, position: constraints.position || 'center', duration: constraints.duration || 5.0, style: constraints.style || 'default' }
        ]);
    }

    /** A detailed grade uses renderer-backed controls; a look-only request
     * inspects the actual footage unless the user explicitly asks for a LUT. */
    static planColorGrade(planId, clip, constraints, originalPrompt = '') {
        const supported = ['brightness', 'contrast', 'saturation', 'saturate', 'hueRotate', 'temperature', 'tint', 'exposure', 'highlights', 'shadows', 'vibrance', 'wheels', 'curves', 'selective'];
        const supplied = constraints?.adjustments && typeof constraints.adjustments === 'object'
            ? constraints.adjustments
            : Object.fromEntries(supported.filter(key => constraints?.[key] !== undefined).map(key => [key, constraints[key]]));
        if (Object.keys(supplied).length) {
            const state = useTimelineStore.getState();
            const selectedId = state.selectedClipIds?.length === 1 ? state.selectedClipIds[0] : null;
            const namedId = constraints?.clipId || constraints?.clip_id || constraints?.targets?.[0] || null;
            const applyToAll = constraints?.target === 'all' || constraints?.applyToAll === true || constraints?.apply_to_all === true
                || (constraints?.target !== 'clip' && !constraints?._explicitTargetClip && !namedId && !selectedId);
            const clipId = applyToAll ? '$ALL_CLIPS' : (constraints?._explicitTargetClip ? clip?.id : namedId || selectedId || clip?.id || '$first_clip');
            return this.buildPlan(planId, 'color_grade', [
                {
                    step_id: 'step_1',
                    action: 'color_grade',
                    clip_id: clipId,
                    adjustments: supplied,
                    reason: `Apply a detailed color grade${applyToAll ? ' to all video clips' : ' to the selected clip'}`,
                }
            ]);
        }
        const lutId = constraints?.lutId || constraints?.lut_id || null;
        const explicitlyRequestsLut = /\blut\b/i.test(String(originalPrompt || ''));
        if (!explicitlyRequestsLut && !lutId) {
            return this.buildPlan(planId, 'visual_color_grade', [
                {
                    step_id: 'step_1',
                    action: 'visual_color_grade',
                    direction: originalPrompt,
                    target: constraints?.target || 'all',
                    reason: 'Inspect representative video frames and apply a restrained, scene-aware grade',
                },
            ]);
        }
        const query = colorLookQuery(constraints, originalPrompt);
        const state = useTimelineStore.getState();
        const selectedId = state.selectedClipIds?.length === 1 ? state.selectedClipIds[0] : null;
        const singleClipId = constraints?._explicitTargetClip ? clip?.id : constraints?.clipId || constraints?.clip_id || selectedId || null;
        const applyToAll = constraints?.target === 'all' || (!singleClipId && constraints?.target !== 'clip');
        return this.buildPlan(planId, 'color_grade', [
            {
                step_id: 'step_1',
                action: 'apply_lut',
                lut_id: lutId,
                query,
                apply_to_all: applyToAll,
                ...(singleClipId ? { clip_id: singleClipId } : {}),
                reason: `Apply a "${query}" colour look to the video`,
            }
        ]);
    }

    static planExport(planId, constraints) {
        const resolution = /^\d{3,4}p$/i.test(String(constraints.resolution || constraints.quality || ''))
            ? String(constraints.resolution || constraints.quality).toLowerCase() : '1080p';
        // Opening Export is a screen handoff, not an export job. Keep the
        // user's final confirmation in ExportModal and don't require a clip
        // preflight merely to open the settings screen.
        return this.buildPlan(planId, 'export_video', [
            { step_id: 'step_1', action: 'open_export_modal', format: constraints.format || 'mp4', resolution },
        ]);
    }

    static planCompare(planId) {
        return this.buildPlan(planId, 'compare_versions', [
            { step_id: 'step_1', action: ACTIONS.CREATE_SNAPSHOT, snapshot_type: 'current_state' },
            { step_id: 'step_2', action: ACTIONS.COMPARE_SNAPSHOTS, compare_mode: 'side_by_side' }
        ]);
    }

    static planUndo(planId) {
        return this.buildPlan(planId, 'undo', [{ step_id: 'step_1', action: ACTIONS.UNDO_ACTION }]);
    }

    static planRedo(planId) {
        return {
            plan_id: planId, operation: 'redo', step_count: 1, requiresApproval: false,
            steps: [{ step_id: 'step_1', action: 'redo_action' }]
        };
    }

    static planChat(planId, message) {
        return {
            plan_id: planId, operation: 'chat', step_count: 1, requiresApproval: false,
            steps: [{ step_id: 'step_1', action: 'chat', message: message || 'I am here to help.' }]
        };
    }

    static planAnalyzeStructure(planId, constraints) {
        return {
            plan_id: planId, operation: 'analyze_structure', step_count: 1, requiresApproval: true,
            steps: [{ step_id: 'step_1', action: 'analyze_structure', platform: constraints?.platform || null, targetDuration: constraints?.targetDuration || null, reason: 'Semantic content analysis — results will be shown for approval before any edits are made' }]
        };
    }

    static planLongFormEdit(planId, constraints) {
        const editMode = constraints?.editMode || 'CLEAN_EDIT';
        const actions   = constraints?.actions || [];

        // CLEAN_EDIT = "clean up" / "remove silences" / "remove filler" type requests.
        // Route to direct operations instead of the long_form_edit VideoEditorTool,
        // which requires ContentAnalyzer (a 30-60 s GPT-4 call) and can timeout on
        // long videos. Direct ops are faster, more reliable, and produce correct results.
        if (editMode === 'CLEAN_EDIT') {
            // "clean the selected clip": clean only that clip's recording, not
            // every file on the timeline. With nothing selected it stays the
            // whole timeline, as "clean this clip" always did.
            const fullState = useTimelineStore.getState();
            const scopedState = (constraints?.target === 'clip' || asksForSelectedClip(constraints?.originalPrompt))
                ? this.audioTargetState(fullState, { target: 'clip' })
                : null;
            const state = scopedState?._audioScopeClipId ? scopedState : fullState;
            const scopedAssetId = state._audioScopeClipId
                ? (state.tracks.flatMap(t => t.clips || [])[0]?.assetId || null)
                : null;
            const steps = [];

            // Silence removal is always included for CLEAN_EDIT.
            // Use per-asset steps so a timeline that was already segmented by a
            // previous silence removal doesn't explode into N×assets steps.
            const wantsSilence = actions.length === 0 || actions.some(a =>
                a === 'silence_removal' || a === 'remove_silences');
            if (wantsSilence) {
                const pace = this._silencePacing(constraints);
                const silenceSteps = this._buildPerAssetSteps(state, 'silence_removal', {
                    threshold: '-30dB', min_duration: pace.min_duration, padding: pace.padding,
                    reason: 'Remove dead air and long pauses',
                });
                if (silenceSteps.length === 0) {
                    steps.push({ step_id: `step_${steps.length + 1}`, action: 'silence_removal', threshold: '-30dB', min_duration: pace.min_duration, padding: pace.padding, reason: 'Remove dead air and long pauses' });
                } else {
                    silenceSteps.forEach(s => { s.step_id = `step_${steps.length + 1}`; steps.push(s); });
                }
            }

            // Filler removal — always include unless only pacing was requested
            const wantsFiller = actions.length === 0 || actions.some(a =>
                a === 'remove_filler_words' || a === 'filler');
            if (wantsFiller) {
                const requestedFillers = extractRequestedFillers(constraints.originalPrompt || '');
                const fillerSteps = this._buildPerAssetSteps(state, 'remove_filler_words', {
                    reason: 'Remove ums, uhs, and filler phrases',
                    ...(requestedFillers.length ? { requested_fillers: requestedFillers } : {}),
                });
                if (fillerSteps.length === 0) {
                    steps.push({ step_id: `step_${steps.length + 1}`, action: 'remove_filler_words', reason: 'Remove ums, uhs, and filler phrases' });
                } else {
                    fillerSteps.forEach(s => { s.step_id = `step_${steps.length + 1}`; steps.push(s); });
                }
            }

            // Repeated takes / false starts — part of a full "clean up"
            // (asked explicitly, or no specific action list). Optional: a
            // video with no re-takes must not fail the whole clean-up.
            const wantsRepetition = actions.length === 0 || actions.some(a =>
                a === 'remove_repetition' || a === 'remove_repeated_takes');
            if (wantsRepetition) {
                // FIRST: you review the retakes before anything else is cut,
                // and they are detected on the untouched recording.
                steps.unshift({
                    step_id: 'step_0',
                    action: 'remove_repeated_takes',
                    lookback_window: 60,
                    similarity_threshold: 0.72,
                    optional: true,
                    ...(scopedAssetId ? { asset_id: scopedAssetId } : {}),
                    reason: 'Remove repeated takes and false starts, keeping the best take',
                });
            }

            // R92: a full "clean up" also enhances the voice (denoise, level,
            // loudness). LAST, after every cut, and optional: a missing source
            // file must not fail the cuts already made.
            const wantsEnhance = actions.length === 0 || actions.some(a => a === 'enhance_audio');
            if (wantsEnhance) {
                const enhanceSteps = state._audioScopeClipId
                    ? this._buildPerAssetSteps(state, 'enhance_audio', { optional: true, reason: 'Enhance the voice: less noise, even level, standard loudness' })
                    : [];
                if (enhanceSteps.length) enhanceSteps.forEach(st => steps.push(st));
                else steps.push({ step_id: 'step_x', action: 'enhance_audio', optional: true, reason: 'Enhance the voice: less noise, even level, standard loudness' });
            }

            steps.forEach((st, n) => { st.step_id = `step_${n + 1}`; });
            return {
                plan_id: planId,
                operation: 'long_form_edit',
                step_count: steps.length,
                requiresApproval: true,
                steps,
            };
        }

        // SMART_CLEANUP — semantic pass on existing timeline clips.
        // Uses the transcript + GPT-4o to remove false starts, word-level
        // repetitions, and non-speech content. Does NOT restructure the video.
        if (editMode === 'SMART_CLEANUP') {
            return {
                plan_id: planId,
                operation: 'long_form_edit',
                step_count: 1,
                requiresApproval: true,
                approvalMessage: 'The AI will analyze the transcript of each segment and remove repetitions, false starts, and non-speech content. The overall flow and meaning will be preserved.',
                steps: [{
                    step_id: 'step_1',
                    action: 'smart_cleanup',
                    reason: 'Semantic cleanup — remove repetitions, false starts, and non-speech while preserving natural flow',
                }],
            };
        }

        // FULL_BUILD / YOUTUBE_OPTIMIZED — keep the full ContentAnalyzer pipeline
        return {
            plan_id: planId,
            operation: 'long_form_edit',
            step_count: 1,
            requiresApproval: true,
            constraints: constraints || {},
            steps: [{
                step_id: 'step_1',
                action: 'long_form_edit',
                editMode,
                platform: constraints?.platform || null,
                targetDuration: constraints?.targetDuration || null,
                // R124: carried from IntentParser.validateAndNormalize() (via
                // CaptionBriefParser) all the way through to
                // LongFormEditPlanner, so a creative brief's caption
                // instructions actually reach execution instead of being
                // dropped at this step boundary.
                captionBrief: constraints?.captionBrief || null,
                visualBrief: constraints?.visualBrief || null, // R125
                reason: `Full ${editMode} edit — content analysis + structural rebuild`,
            }],
        };
    }

    static planFindHook(planId) {
        return {
            plan_id: planId, operation: 'find_hook', step_count: 1, requiresApproval: true,
            steps: [{ step_id: 'step_1', action: 'find_hook', reason: 'Scan content analysis for the highest-energy opening segment' }]
        };
    }

    // Matches b-roll clips already on the timeline to moments in the spoken
    // dialogue using each clip's already-computed visual content profile
    // (VisualAnalyzer, via GET /api/brain/broll-profiles) against word-level
    // transcript timestamps — no new LLM call. Gated by the same
    // requiresApproval:true → EditJobManager approval-dialog mechanism every
    // other real-edit ANALYZE operation here uses (find_hook, analyze_structure).
    // "find stock footage of X" — a single fetch_stock_broll step carrying
    // the search query through to VideoEditorTools.fetchStockBroll, which
    // calls services/PexelsService.js (via /api/stock/search) and drops the
    // result on a B-Roll track. Distinct from place_contextual_broll below,
    // which only matches footage ALREADY in the project.
    static planFetchStockBroll(planId, constraints) {
        const query = String(constraints?.query || '').trim();
        return {
            plan_id: planId, operation: 'fetch_stock_broll', step_count: 1, requiresApproval: false,
            steps: [{
                step_id: 'step_1',
                action: 'fetch_stock_broll',
                query,
                reason: query ? `Search Pexels stock footage for "${query}" and add it as b-roll` : 'Search Pexels stock footage',
            }],
        };
    }

    static planPlaceContextualBroll(planId) {
        return {
            plan_id: planId, operation: 'place_contextual_broll', step_count: 1, requiresApproval: true,
            steps: [{ step_id: 'step_1', action: 'place_contextual_broll', reason: 'Match b-roll (video and images, on the timeline or still in the media bin) to spoken dialogue and chapter transitions using their stored visual content profile' }]
        };
    }

    // Routes to `remove_repeated_takes`, NOT the legacy `remove_repetition`
    // action, which was a guaranteed no-op that still reported success:
    // it delegated to VideoEditorTools.removeRepetition(), which filters
    // ContentAnalyzer segments by `importance_score < 0.3 || type === 'filler'`.
    // ContentAnalyzer falls back to _localAnalysis() whenever the backend call
    // fails OR there's no transcript, and that fallback hardcodes EVERY segment
    // to `importance_score: 0.5, type: VALUE` — so the filter matched nothing,
    // 100% of the time, and the tool returned `success: true` with
    // "Removed 0 low-value segment(s)". That's the "said complete, changed
    // nothing" symptom. It was also clip-granular (it can only delete whole
    // clips), so on a single unsplit clip it had nothing it could ever remove.
    //
    // `remove_repeated_takes` is the real implementation and was already fully
    // built but unreachable — nothing routed to it. It hits
    // POST /api/ai/detect-repeated-takes (embedding similarity scan → GPT-4o
    // arbitration over which take to keep) and returns `activeSegments`, the
    // same shape silence/filler removal produce, so it flows through
    // _applySegmentsToTimeline and re-segments a single source clip into kept
    // pieces — the pipeline the user's own logs prove works.
    static planRemoveRepetition(planId) {
        return {
            plan_id: planId, operation: 'remove_repetition', step_count: 1, requiresApproval: true,
            steps: [{
                step_id: 'step_1',
                action: 'remove_repeated_takes',
                lookback_window: 60,
                similarity_threshold: 0.72,
                reason: 'Detect repeated takes / restated points in the transcript and cut the weaker version',
            }]
        };
    }

    static planReorderClips(planId, constraints) {
        const prompt = constraints?.prompt || constraints?.userPrompt || 'reorganize for better flow';
        return {
            plan_id: planId,
            operation: 'reorder_clips',
            step_count: 1,
            requiresApproval: true,
            approvalMessage: `AI will semantically reorder your clips: "${prompt}"`,
            steps: [{
                step_id: 'step_1',
                action:  'reorder_clips',
                prompt,
                reason:  'Reorder clips based on transcript content and user intent',
            }],
        };
    }

    static planReorderSegment(planId, constraints) {
        if (!constraints?.clipId && !constraints?.segmentIndex) return this.errorPlan(planId, 'No segment specified for reorder');
        return {
            plan_id: planId, operation: 'reorder_segment', step_count: 1, requiresApproval: true,
            steps: [{ step_id: 'step_1', action: 'reorder_segment', clip_id: constraints.clipId, track_id: constraints.trackId, target_position: constraints.targetPosition ?? 0, reason: constraints.reason || 'Reorder segment for narrative structure' }]
        };
    }

    /**
     * Atomic spatial crop. One step, no bundled behaviour — it composes with
     * angles and zoom rhythm rather than replacing them (see R23).
     */
    /**
     * Generic one-step plan. Atomic commands (R23) are all shaped the same way —
     * a single action with no bundled stages — so they don't each need a bespoke
     * planner function.
     */
    static planSingleStep(planId, action, reason) {
        return this.buildPlan(planId, action, [
            { step_id: 'step_1', action, reason }
        ]);
    }

    static planCropClip(planId, constraints) {
        const amount  = constraints?.amount  ?? 1.5;
        const speaker = constraints?.speaker ?? null;
        return this.buildPlan(planId, 'crop_clip', [
            {
                step_id: 'step_1',
                action:  'crop_clip',
                amount,
                speaker,
                reason: speaker
                    ? `Crop to ${Math.round(amount * 100)}% where ${speaker} is speaking`
                    : `Crop to ${Math.round(amount * 100)}%`,
            }
        ]);
    }

    static planResetCrop(planId) {
        return this.buildPlan(planId, 'reset_crop', [
            { step_id: 'step_1', action: 'reset_crop', reason: 'Clear crop back to the full frame' }
        ]);
    }

    static planApplyLUT(planId, constraints, originalPrompt = '') {
        const lutId       = constraints?.lutId || constraints?.lut_id || null;
        const explicitlyRequestsLut = /\blut\b/i.test(String(originalPrompt || ''));
        // A look request (including "cinematic") is a visual judgment task:
        // inspect the footage and grade it. Use a library LUT only when the
        // user explicitly asks for a LUT or supplies a LUT id.
        if (!explicitlyRequestsLut && !lutId) {
            return this.buildPlan(planId, 'visual_color_grade', [
                {
                    step_id: 'step_1',
                    action: 'visual_color_grade',
                    direction: originalPrompt,
                    target: constraints?.target || 'all',
                    reason: 'Inspect representative video frames and apply a restrained, scene-aware grade',
                },
            ]);
        }
        const query       = constraints?.query || (lutId ? '' : colorLookQuery(constraints, originalPrompt));
        // Same targeting as every other per-clip edit: an explicit/selected
        // clip wins; with nothing named or selected the look goes on all clips.
        const lutState    = useTimelineStore.getState();
        const selectedId  = lutState.selectedClipIds?.length === 1 ? lutState.selectedClipIds[0] : null;
        const namedId     = constraints?.clipId || constraints?.clip_id || constraints?.targets?.[0] || null;
        const targetClip  = namedId || selectedId || null;
        const applyToAll  = constraints?.target === 'all' || !targetClip;
        return this.buildPlan(planId, 'apply_lut', [
            {
                step_id: 'step_1',
                action:  'apply_lut',
                lut_id:  lutId,
                query,
                apply_to_all: applyToAll,
                ...(applyToAll ? {} : { clip_id: targetClip }),
                reason: query
                    ? `Apply a LUT matching: "${query}"${applyToAll ? ' (all clips)' : ''}`
                    : `Apply LUT${lutId ? `: ${lutId}` : ''}${applyToAll ? ' (all clips)' : ''}`,
            }
        ]);
    }

    static planClearLUT(planId, constraints) {
        const applyToAll = constraints?.target === 'all';
        return this.buildPlan(planId, 'clear_lut', [
            {
                step_id: 'step_1',
                action:  'clear_lut',
                apply_to_all: applyToAll,
                reason: `Clear LUT${applyToAll ? ' (all clips)' : ''}`,
            }
        ]);
    }

    static planRecommendLUTs(planId, constraints) {
        const limit = constraints?.limit || 3;
        return this.buildPlan(planId, 'recommend_luts', [
            {
                step_id: 'step_1',
                action:  'recommend_luts',
                limit,
                reason: 'Fetch LUT recommendations based on the current project',
            }
        ]);
    }

    static planRhythmZoom(planId, constraints, originalPrompt = '') {
        // R91: a preset named in the request wins, then the editing style's, then 'dynamic'.
        const style = constraints?.style || zoomStyleFromText(originalPrompt)
            || getEditingStyle(useTimelineStore.getState().editingStyle)?.rhythmZoom || 'dynamic';
        return this.buildPlan(planId, 'rhythm_zoom', [
            {
                step_id: 'step_1',
                action: 'rhythm_zoom',
                style,
                reason: `Add dynamic zoom rhythm — ${style} style`,
            }
        ]);
    }

    static planSplitSpeakers(planId) {
        return this.buildPlan(planId, 'split_speakers', [
            {
                step_id: 'step_1',
                action: 'split_speakers',
                language: null,
                reason: 'Separate speaker tracks using diarization',
            }
        ]);
    }

    static planRemoveSpeaker(planId, constraints = {}, originalPrompt = '') {
        const state = useTimelineStore.getState();
        const role = String(constraints.role || 'interviewer').toLowerCase();
        const match = Object.entries(state.speakerMap || {}).find(([, info]) =>
            String(info?.role || '').toLowerCase() === role);
        if (!match) return {
            plan_id: planId,
            operation: 'remove_speaker',
            step_count: 0,
            steps: [],
            needs_clarification: true,
            message: 'Je dois d’abord identifier les voix avant de retirer les questions. Lance « Découpe par locuteur », puis réessaie.',
            questions: [{ parameter: 'speaker_data', question: 'Identifier les voix maintenant ?', type: 'option', options: [
                { label: 'Oui, identifier les voix', value: 'découpe par locuteur' },
                { label: 'Annuler', value: 'annule' },
            ] }],
        };
        const speaker = match[0];
        const speakerInfo = match[1];
        const sourceWords = speakerInfo?.wordsByAsset && Object.keys(speakerInfo.wordsByAsset).length
            ? speakerInfo.wordsByAsset
            : (speakerInfo?.words || []).reduce((groups, word) => {
                if (word.assetId) (groups[word.assetId] ||= []).push(word);
                return groups;
            }, {});
        const sourceRanges = groupSpeakerRangesByAsset(sourceWords, 0.12);
        const placements = (state.tracks || []).filter(track => track.type === 'video')
            .flatMap(track => (track.clips || []).map(clip => ({ ...clip, _trackId: track.id })));
        const removedRanges = mergeTimelineRanges(Object.entries(sourceRanges).flatMap(([assetId, ranges]) =>
            mapSourceRangesToTimeline(ranges, placements, assetId)));
        const before = Math.max(0, ...placements.map(clip => (Number(clip.start) || 0) + (Number(clip.duration) || 0)));
        const removed = removedRanges.reduce((sum, range) => sum + Math.max(0, range.end - range.start), 0);
        const after = Math.max(0, before - removed);
        const fmt = value => `${Math.floor(value / 60)}:${String(Math.round(value % 60)).padStart(2, '0')}`;
        const french = responseLanguageForMessage(originalPrompt) === 'fr';
        const reason = removedRanges.length
            ? (french
                ? `Retirer les questions de l’intervieweur et garder les réponses complètes · ${fmt(before)} → environ ${fmt(after)} (${Math.round(removed)} s retirées)`
                : `Remove interviewer questions and keep complete answers · ${fmt(before)} → about ${fmt(after)} (${Math.round(removed)} s removed)`)
            : (french ? 'Retirer les passages de l’intervieweur après vérification des voix' : 'Remove interviewer passages after verifying speaker turns');
        return this.buildPlan(planId, 'remove_speaker', [
            { step_id: 'step_1', action: 'remove_speaker', role, speakerId: speaker, reason },
        ], { estimatedDuration: { seconds: after, lowerMinutes: after / 60, upperMinutes: after / 60 } });
    }

    /**
     * Compound: clean up silences + filler words, then add zoom rhythm.
     * Runs as a two-step plan so both execute sequentially.
     */
    static planCompoundCleanDynamic(planId, constraints, originalPrompt = '') {
        // R91: the editing style's zoom preset and pacing when none is named.
        const style = constraints?.style || zoomStyleFromText(originalPrompt)
            || getEditingStyle(useTimelineStore.getState().editingStyle)?.rhythmZoom || 'dynamic';
        const pace = this._silencePacing(constraints || {});
        return this.buildPlan(planId, 'compound_clean_dynamic', [
            {
                step_id: 'step_1',
                action: 'silence_removal',
                threshold: '-30dB',
                min_duration: pace.min_duration,
                padding: pace.padding,
                reason: 'Remove silences',
            },
            {
                step_id: 'step_2',
                action: 'rhythm_zoom',
                style,
                reason: `Add dynamic zoom rhythm — ${style} style`,
            },
        ]);
    }

    /**
     * Compound: remove silences first, then apply virtual multicam close-up angles.
     */
    static planCompoundCleanVirtualMulticam(planId) {
        const pace = this._silencePacing({});
        return this.buildPlan(planId, 'compound_clean_virtual_multicam', [
            {
                step_id: 'step_1',
                action: 'silence_removal',
                threshold: '-30dB',
                min_duration: pace.min_duration,
                padding: pace.padding,
                reason: 'Remove silences to create clean clip segments',
            },
            {
                step_id: 'step_2',
                action: 'virtual_multicam',
                reason: 'Apply virtual multicam close-up angles using diarization',
            },
        ]);
    }

    /**
     * Compound: diarize + split speakers onto separate tracks, then apply
     * virtual multicam close-up angles driven by speaker turns.
     * "split speakers and add multicam" → this plan.
     */
    static planSplitSpeakersVirtualMulticam(planId) {
        return this.buildPlan(planId, 'compound_split_speakers_virtual_multicam', [
            {
                step_id: 'step_1',
                action: 'split_speakers',
                language: null,
                reason: 'Separate speakers onto individual tracks using diarization',
            },
            {
                step_id: 'step_2',
                action: 'virtual_multicam',
                reason: 'Apply virtual multicam close-up angles — zooming in on whichever speaker is active',
            },
        ]);
    }

    static planOrganizeClips(planId, state, _constraints) {
        // Collect all video clips across all video tracks with their track id
        const videoTracks = (state.tracks || []).filter(t => t.type === 'video');
        const allClips = videoTracks.flatMap(t => (t.clips || []).map(c => ({ ...c, trackId: t.id })));

        if (allClips.length === 0) {
            return this.planChat(planId, 'The timeline has no video clips to organize. Please add your clips first.');
        }
        if (allClips.length === 1) {
            return this.planChat(planId, 'There is only one clip on the timeline — nothing to separate into b-roll.');
        }

        // Sort descending by duration; longest = main clip
        const sorted = [...allClips].sort((a, b) => (b.duration || 0) - (a.duration || 0));
        const mainClip = sorted[0];
        const brollClips = sorted.slice(1);

        // Re-use an existing secondary video track, or mark one for creation
        const secondaryTrack = videoTracks.find(t => t.id !== mainClip.trackId);
        const brollTrackId = secondaryTrack?.id || `track-broll-${planId}`;

        const steps = [];

        if (!secondaryTrack) {
            steps.push({
                step_id: 'step_create_broll',
                action: 'create_broll_track',
                track_id: brollTrackId,
                reason: 'Create a B-Roll track for secondary footage',
            });
        }

        brollClips.forEach((clip, i) => {
            steps.push({
                step_id: `step_move_${i + 1}`,
                action: 'move_clip_to_track',
                clip_id: clip.id,
                from_track_id: clip.trackId,
                to_track_id: brollTrackId,
                reason: `Move "${clip.name || clip.id}" (${(clip.duration || 0).toFixed(1)}s) to B-Roll`,
            });
        });

        return {
            plan_id: planId,
            operation: 'organize_clips',
            step_count: steps.length,
            requiresApproval: false,
            steps,
        };
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    static buildPlan(planId, operation, steps, options = {}) {
        return { plan_id: planId, operation, step_count: steps.length, ...options, steps };
    }

    static errorPlan(planId, error) {
        return { plan_id: planId, operation: 'error', error, steps: [] };
    }

    static generatePlanId() {
        return `plan_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
    }

    static findClip(state, clipId) {
        if (!clipId) return null;
        for (const track of state.tracks || []) {
            const clip = track.clips?.find(c => c.id === clipId);
            if (clip) return { ...clip, trackId: track.id };
        }
        return null;
    }

    static findTrack(state, trackId) {
        if (!trackId) return null;
        return state.tracks?.find(t => t.id === trackId) || null;
    }

    static findFirstClip(state) {
        const referenceAssetIds = new Set((state?.assets || [])
            .filter(asset => asset?.assistantReference === true)
            .map(asset => asset.id));
        for (const track of state.tracks || []) {
            const clip = (track.clips || []).find(candidate => candidate?.assistantReference !== true
                && !referenceAssetIds.has(candidate?.assetId));
            if (clip) return { ...clip, trackId: track.id };
        }
        return null;
    }

    /**
     * Call API for complex planning
     * FIX: was fetch('/api/ai/generate-plan', ...) — no auth → 401 in production
     */
    static async planViaAPI(intent, signal, planId) {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 30000);

        if (signal) {
            signal.addEventListener('abort', () => controller.abort());
        }

        try {
            const context = ContextGenerator.getTimelineContext();
            // Resolve the same registered tool capability contracts that the
            // executor validates. The planner can see tool inputs and limits
            // instead of proposing unsupported operations from prose alone.
            const { TOOL_CAPABILITIES } = await import('./VideoEditorTools.js');
            context.toolCapabilities = TOOL_CAPABILITIES;

            // FIX: replaced fetch() with authFetch()
            const response = await authFetch('/api/ai/generate-plan', {
                method: 'POST',
                body: JSON.stringify({
                    intent,
                    context,
                    responseLanguage: intent?.responseLanguage || responseLanguageForMessage(intent?.originalPrompt || ''),
                }),
                signal: controller.signal
            });

            clearTimeout(timeoutId);

            if (!response.ok) {
                // "API planning failed" was the same sentence for a missing
                // provider key, an expired session and a spent quota, so the
                // screen never said which and neither did the logs.
                return { success: false, error: await describeAiFailure(response, 'The planner did not respond.') };
            }

            const result = await response.json();
            return {
                success: true,
                plan: { plan_id: planId, ...result.plan }
            };

        } catch (error) {
            clearTimeout(timeoutId);
            if (error.name === 'AbortError') throw error;
            return { success: false, error: error.message };
        }
    }
}

export default EditPlanner;

/**
 * R92: read the wanted background look from a request.
 * "blur" → blur; "dim/darken" → dim; "green screen" / a colour → color;
 * plain "remove" → a dark backdrop (an mp4 cannot be transparent).
 */
export function backgroundFromText(text) {
    const s = String(text || '').toLowerCase();
    const all = /\b(all|every|each)\b|\btous\b|\btoutes\b/.test(s);
    const hex = (s.match(/#[0-9a-f]{6}\b/) || [])[0];
    const COLORS = { black: '#000000', noir: '#000000', white: '#ffffff', blanc: '#ffffff', green: '#00b140', vert: '#00b140',
        blue: '#1e40ff', bleu: '#1e40ff', grey: '#3a3a40', gray: '#3a3a40', gris: '#3a3a40', red: '#d1202f', rouge: '#d1202f',
        yellow: '#ffd400', jaune: '#ffd400', pink: '#ff4fa3', rose: '#ff4fa3', purple: '#7b2cbf', violet: '#7b2cbf' };
    const named = Object.keys(COLORS).find(k => new RegExp(`\\b${k}\\b`).test(s));

    let reveal = 'none';
    if (/rack focus/.test(s)) reveal = 'rack-focus';
    else if (/focus pull/.test(s)) reveal = 'focus-pull';
    else if (/dim spotlight|spotlight/.test(s)) reveal = 'dim-spotlight';
    else if (/flash reveal|flash/.test(s)) reveal = 'flash-reveal';
    else if (/zoom drift|drift/.test(s)) reveal = 'zoom-drift';

    const res = { mode: 'blur', all };
    if (reveal !== 'none') res.reveal = reveal;

    if (/green screen|chroma/.test(s)) { res.mode = 'color'; res.color = '#00b140'; return res; }
    if (hex || named) { res.mode = 'color'; res.color = hex || COLORS[named]; return res; }
    if (/\bdim\b|darken|assombri/.test(s) || reveal === 'dim-spotlight') { res.mode = 'dim'; return res; }
    if (/blur|flou|floute/.test(s) || reveal === 'rack-focus' || reveal === 'focus-pull') { res.mode = 'blur'; return res; }
    if (/remove|cut out|enleve|supprime|replace|remplace|change/.test(s)) { res.mode = 'color'; res.color = '#101014'; return res; }
    return res;
}
