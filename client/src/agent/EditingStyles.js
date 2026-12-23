/**
 * EditingStyles.js (R91): the editing styles picked under the chat box, like
 * picking a model in a chatbot. Pure module, no imports.
 *
 * A style steers the brain in two ways:
 *  - Normal mode: it is sent as context with every prompt and fills the
 *    defaults a request leaves open (which recipe, which zoom rhythm, which
 *    transition, how long a reel should be). Nothing runs on its own.
 *  - Auto mode: "edit it" runs the style's playbook from start to finish
 *    (agent/StyleAutopilot.js), each step through the normal pipeline,
 *    all of it one undo step.
 *
 * Recipes are the bundles in motion/StyleRecipes.js (R90).
 */

export const EDITING_STYLE_IDS = ['vlog', 'talking_head', 'interview', 'podcast', 'reel'];
export const EDITING_MODES = ['normal', 'auto'];

export const EDITING_STYLES = {
    vlog: {
        id: 'vlog',
        // Silence removal: shortest pause that gets cut, and breathing room kept around speech.
        pacing: { minSilence: 0.6, padding: 0.1 },
        recipeId: 'travel',
        rhythmZoom: 'subtle',
        transition: 'speed-lines',
        targetDuration: null,
        guidance: 'Vlog: keep story order and natural breaths, use relevant b-roll and occasional location/subject vector illustrations, with relaxed motion and light upbeat energy.',
    },
    talking_head: {
        id: 'talking_head',
        // Silence removal: shortest pause that gets cut, and breathing room kept around speech.
        pacing: { minSilence: 0.35, padding: 0.05 },
        recipeId: 'punchy',
        rhythmZoom: 'dynamic',
        transition: 'flash',
        targetDuration: null,
        guidance: 'Talking head: one speaker to camera. Cut silences and filler tightly; use punch-ins, bold captions, relevant b-roll, restrained animated graphics, and occasional topic-matched vector illustrations.',
    },
    interview: {
        id: 'interview',
        // Silence removal: shortest pause that gets cut, and breathing room kept around speech.
        pacing: { minSilence: 0.7, padding: 0.15 },
        recipeId: 'interview',
        rhythmZoom: 'subtle',
        transition: 'dip',
        targetDuration: null,
        guidance: 'Interview: preserve complete questions and answers, switch to the active speaker, use clean captions and editable speaker introduction cards with known names and roles. Keep the footage clean; add other graphics only when the user explicitly names what and where.',
    },
    podcast: {
        id: 'podcast',
        // Silence removal: shortest pause that gets cut, and breathing room kept around speech.
        pacing: { minSilence: 0.8, padding: 0.15 },
        recipeId: 'podcast',
        rhythmZoom: 'subtle',
        transition: 'dip',
        targetDuration: null,
        guidance: 'Podcast: keep the natural flow and clear audio, use readable captions and gentle camera rhythm. Keep the footage clean; do not add decorative graphics or speaker cards unless the user explicitly names what and where.',
    },
    reel: {
        id: 'reel',
        // Silence removal: shortest pause that gets cut, and breathing room kept around speech.
        pacing: { minSilence: 0.3, padding: 0.05 },
        recipeId: 'punchy',
        // R173: Reel captions set the key words larger in the same colour
        // (CaptionModel 'big-words'), instead of the recipe's own pack.
        captionPack: 'big-words',
        rhythmZoom: 'dynamic',
        transition: 'whip-left',
        // Instagram Reels' own ideal range (PlatformProfiles.js 'reels':
        // length.ideal [15, 30]) is 15-30s -- used only as a soft starting
        // point (e.g. normal-mode "make a short" with no explicit length and
        // no platform named). The real output length follows the source
        // video: extract_short keeps the whole thing untouched when it's
        // already within maxDuration, and only trims down -- to the
        // strongest content, not an arbitrary fixed number -- when the
        // source runs longer than that cap. See maxDuration below.
        targetDuration: 22,
        // Keep the Auto Reel ceiling aligned with PlatformProfiles.reels' 150s
        // short-form ceiling. The previous 120s cap forced a four-minute
        // source to lose half its runtime even when the content supported a
        // longer Reel. A source below this ceiling is never cut to the soft
        // target; extract_short only selects a window when the source exceeds
        // the cap.
        maxDuration: 150,
        guidance: 'Reel: lead with the strongest moment, use vertical 9:16, tight cuts, bold captions, fast relevant b-roll, kinetic motion, and varied topic-matched vector illustrations.',
    },
};

export function getEditingStyle(id) {
    return EDITING_STYLES[id] || null;
}

/** Infer a style only when the request names one explicitly. */
export function inferEditingStyle(text) {
    const request = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    if (/\b(reel|reels|instagram reel|instagram reels|tiktok|short[- ]form)\b/.test(request)) return 'reel';
    if (/\b(podcast|podcast clip)\b/.test(request)) return 'podcast';
    if (/\b(interview|two[- ]person conversation)\b/.test(request)) return 'interview';
    if (/\b(vlog|video diary|travel diary)\b/.test(request)) return 'vlog';
    if (/\b(talking head|face[- ]?cam|face camera)\b/.test(request)) return 'talking_head';
    return null;
}

/** Silence removal defaults for the style, or null (planner keeps its own). */
export function stylePacing(styleId) {
    return getEditingStyle(styleId)?.pacing || null;
}

/** Zoom preset named in a request ('subtle' | 'cinematic' | 'dynamic'), or null. */
export function zoomStyleFromText(text) {
    const t = String(text || '').toLowerCase();
    if (/\b(subtle|gentle|soft|calm|doux|douce|l[ée]ger|l[ée]g[eè]re)\b/.test(t)) return 'subtle';
    if (/\b(cinematic|cin[ée]matique)\b/.test(t)) return 'cinematic';
    if (/\b(punchy|aggressive|intense|percutant)\b/.test(t)) return 'dynamic';
    return null;
}

export function normalizeEditingMode(mode) {
    return mode === 'auto' ? 'auto' : 'normal';
}

/**
 * Whether Interview Auto should attempt synthetic camera angles. A timeline
 * clip's linked asset can be temporarily absent during hydration, so source
 * IDs are authoritative when present; known references, stock, and non-video
 * assets remain excluded.
 */
export function hasSingleAngleInterviewSource(videoClips = [], assets = []) {
    const clips = (Array.isArray(videoClips) ? videoClips : []).filter(clip => clip?.type === 'video');
    if (clips.some(clip => !!clip.virtualCam)) return false;
    const assetById = new Map((Array.isArray(assets) ? assets : []).map(asset => [asset.id, asset]));
    const isEligibleAsset = asset => !asset || (
        String(asset.type || '').toLowerCase().startsWith('video')
        && !asset.provider && !asset.isStock && !asset.assistantReference && !asset.is_reference
    );
    const timelineIds = [...new Set(clips.map(clip => clip.assetId).filter(Boolean))];
    if (clips.length) {
        return timelineIds.length === 1
            && clips.every(clip => clip.assetId === timelineIds[0] && isEligibleAsset(assetById.get(clip.assetId)))
            && isEligibleAsset(assetById.get(timelineIds[0]));
    }
    const binSources = (Array.isArray(assets) ? assets : []).filter(asset => isEligibleAsset(asset)
        && String(asset?.type || '').toLowerCase().startsWith('video'));
    return binSources.length === 1;
}

// A request that only says "go": the playbook alone is the edit.
const GENERIC_REQUEST = /^(please\s+)?(edit|edit it|edit this|edit this video|edit this clip|edit the video|edit my video|edit my clip|go|start|do it|run|auto edit|make it|make the edit|fais le montage|monte la vid[eé]o|monte|vas[- ]y|lance|lance le montage|[eé]dite|[eé]dite la vid[eé]o|[eé]dite ma vid[eé]o)[\s.!]*$/i;
// Naming the selected format/style is still a generic request to run its Auto
// playbook. Without this, "edit this interview" was routed as a bespoke edit
// request and the intent planner asked for clarification instead.
const GENERIC_STYLE_REQUEST = /^(?:please\s+)?edit\s+(?:(?:this|the|my|a)\s+)?(?:(?:video|clip)\s+(?:in|as)\s+)?(?:an?\s+)?(?:interview|podcast|vlog|reel|talking\s+head)(?:\s+(?:video|clip))?[\s.!]*$/i;
// A reference-guided edit is still an instruction to run the selected style's
// Auto playbook. Previously this full sentence fell through as a bespoke
// command, whose planner asked for clarification instead of editing:
// "I want to edit my video just like this reference video".
const REFERENCE_GUIDED_EDIT = /^(?:please\s+)?(?:(?:i|we)\s+(?:want|would like|need)\s+to\s+)?edit\s+(?:(?:my|the|this|these|a|an|uploaded)\s+)*(?:video|clip|assets?|footage|media|it)\b.*\b(?:like|match|mimic|in the style of|based on|according to|inspired by|similar to|the same as)\b.*\b(?:reference|example|attached)\b/i;
// Other verbs carry specific requests ("make it shorter, like in the example"),
// so the comparison has to follow the object directly.
const REFERENCE_GUIDED_BUILD = /^(?:please\s+)?(?:(?:i|we)\s+(?:want|would like|need)\s+to\s+)?(?:make|apply|build|create)\s+(?:(?:my|the|this|these|a|an|uploaded)\s+)*(?:video|clip|assets?|footage|media|edit|it)\s+(?:(?:look|feel)\s+)?(?:(?:exactly|just)\s+)?(?:like|similar to|the same as|match|mimic|in the style of|based on|according to|inspired by)\b.*\b(?:reference|example|attached)\b/i;
const REFERENCE_SAME_EDIT = /^(?:please\s+)?(?:(?:i|we)\s+(?:want|would like|need)\s+to\s+)?(?:edit|make|apply|build|create)\s+(?:(?:the|this|an?)\s+)?same\s+(?:edit|look|style|design|treatment)(?:\s+as|\s+like)\s+(?:(?:this|the|attached)\s+)?(?:reference|example|video)\b/i;

export function isGenericEditRequest(text) {
    const s = String(text || '').split(/\n\n(?:Reference documents supplied by the user|Media attached to this request and available in the project Media Bin|Reference media supplied by the user for guidance only \(not source footage\)):/i, 1)[0].trim();
    return s === '' || GENERIC_REQUEST.test(s) || GENERIC_STYLE_REQUEST.test(s) || REFERENCE_GUIDED_EDIT.test(s) || REFERENCE_GUIDED_BUILD.test(s) || REFERENCE_SAME_EDIT.test(s);
}

export function isReferenceGuidedEditRequest(text) {
    const s = String(text || '').split(/\n\n(?:Reference documents supplied by the user|Media attached to this request and available in the project Media Bin|Reference media supplied by the user for guidance only \(not source footage\)):/i, 1)[0].trim();
    return REFERENCE_GUIDED_EDIT.test(s) || REFERENCE_GUIDED_BUILD.test(s) || REFERENCE_SAME_EDIT.test(s);
}

// Questions stay normal chat even in Auto mode.
export function isQuestion(text) {
    const s = String(text || '').trim().toLowerCase();
    if (!s) return false;
    if (/\?\s*$/.test(s)) return true;
    return /^(what|why|how|who|where|when|which|can you explain|explain|describe|tell me|qu[e']|quoi|pourquoi|comment|qui|o[uù] |quand|est-ce que)/.test(s);
}

/** Auto's finishing grade: request a restrained, named look from the curated
 * LUT catalog so the existing color pipeline can apply it consistently across
 * ungraded video clips while preserving clips the user graded by hand. */
function autoColorGradePrompt(styleId, hasStyleReference) {
    if (hasStyleReference) {
        return 'Apply a restrained, consistent color grade to every ungraded video clip. Match the analyzed reference footage’s palette, contrast, and warmth while keeping skin tones credible and detail in highlights and shadows. Use the closest matching curated color look; preserve clips already graded by hand.';
    }
    const looks = {
        interview: 'natural documentary interview with neutral white balance and true-to-life skin tones',
        podcast: 'natural podcast with neutral white balance, true-to-life skin tones, and subtle contrast',
        talking_head: 'natural editorial talking head with neutral white balance and true-to-life skin tones',
        vlog: 'natural lifestyle documentary with balanced warmth and true-to-life skin tones',
        reel: 'polished social video with lively but true-to-life color and credible skin tones',
    };
    const look = looks[styleId] || looks.talking_head;
    return `Apply a restrained, consistent color grade to every ungraded video clip for a ${look}. Keep exposure and white balance believable, preserve highlight and shadow detail, and avoid an exaggerated tint. Use the closest matching curated color look; preserve clips already graded by hand.`;
}

/**
 * The Auto playbook: plain prompts, each run through the normal pipeline.
 *
 * R92 round A: a SPECIFIC request in Auto mode ("animate it", "remove the
 * repetitions") runs on its own, hands-free, as one undo. Only a generic
 * request ("edit it", "do your thing") runs the style's whole playbook.
 * Before, "animate" in Auto mode also ran silences, fillers, captions and the
 * recipe, which read as "animate runs clean up".
 *
 * Order in a playbook matters:
 *  - cuts first, captions AFTER them: caption clips are placed on the timeline
 *    as it is, and a later cut does not move them;
 *  - "Clean up the video" is the full clean up: silences, filler words,
 *    repeated takes, then voice enhancement (after the cuts);
 *  - transcript-timed storyboard beats precede the finishing recipe, so Auto
 *    plans motion from the actual dialogue instead of only applying a fixed look;
 *  - Reel picks its moment from the transcript; with no transcript yet it
 *    transcribes first.
 * @param {string} styleId
 * @param {string} request what the user typed
 * @param {{hasTranscript?: boolean}} facts
 * @returns {Array<{key: string, prompt: string}>}
 */
export function buildAutopilotSteps(styleId, request, facts = {}) {
    const style = getEditingStyle(styleId);
    if (!style) return [];
    if (!isGenericEditRequest(request)) {
        const custom = String(request || '').trim();
        // A standalone animation command already has a stable, explicit scope.
        // Keep its payload exact across styles so Auto runs only that action;
        // style context remains available through the normal execution context.
        if (/^(?:please\s+)?(?:animate(?:\s+(?:it|this|the\s+video|this\s+video|my\s+video))?|auto\s+animate(?:\s+it)?|animate\s+automatically|add\s+(?:animations?|motion\s+graphics?)(?:\s+(?:to|in)\s+(?:this\s+video|it|the\s+video|my\s+video))?|motion\s+graphics?)[.!?]*$/i.test(custom)) {
            return custom ? [{ key: 'request', prompt: custom }] : [];
        }
        return custom ? [{
            key: 'request',
            prompt: `${custom}\n\nEditing style: ${style.id === 'talking_head' ? 'Talking Head' : style.id[0].toUpperCase() + style.id.slice(1)}. Treat this as style guidance for choices the request leaves open; preserve the user's explicit constraints.`,
        }] : [];
    }
    if (facts.visualOnly) {
        const sourcePrompt = facts.videoOnly
            ? 'Create a video from the uploaded video clips only'
            : 'Create a video from the uploaded images and event footage';
        const steps = [{ key: 'montage', prompt: sourcePrompt }];
        if (style.id === 'reel') steps.push({ key: 'vertical', prompt: 'Set the aspect ratio to 9:16' });
        if (facts.hasStyleReference) {
            steps.push({
                key: 'creative',
                prompt: 'Storyboard the whole video. ROKA Auto creative direction: use the analyzed reference as an edit blueprint. Match its observed main-shot and overlay hierarchy, title and caption treatment, palette, graphic density, motion language, and evidenced transition rhythm while adapting content to the uploaded footage. Create original editable graphics only for roles visible in the reference; do not copy unrelated reference wording or footage. Choose matching sound effects from the project catalog only where the visual/audio beat supports them.',
            });
        }
        if (facts.hasVideoSource) {
            steps.push({ key: 'grade', prompt: autoColorGradePrompt(style.id, facts.hasStyleReference) });
        }
        return steps;
    }
    const steps = [];
    // R144 — the mobile flow asks for a short of a named length whatever the
    // style, because its outcome cards ARE lengths ("Reel, 15-30s"). Only the
    // Reel playbook cut a short before this; every other style cleaned and
    // captioned the whole video, so a phone could not ask Talking head for a
    // 40-second cut at all. Opt-in through facts, so desktop Auto, which never
    // passes it, behaves exactly as it did.
    //
    // The seconds go into the PROMPT on purpose: EditPlanner reads a 2-3 digit
    // number followed by s/sec/second from the request and sets explicit:true,
    // which is what drops the one-minute floor (R106). Reusing that path means
    // there is one rule for an explicit length, not two.
    const shortTarget = Number(facts.shortTargetSeconds) || 0;
    const wantsShort = shortTarget >= 10 && shortTarget <= 180;
    if (style.id === 'reel' || wantsShort) {
        if (!facts.hasTranscript) steps.push({ key: 'transcript', prompt: 'Add captions' });
        // Without a named length the length follows the source video, capped at
        // maxDuration -- see EditPlanner.js/MediaExecutionEngine.js extract_short.
        steps.push({
            key: 'short',
            prompt: wantsShort
                ? `Extract a ${shortTarget} second short of the strongest moment`
                : 'Extract a short of the strongest moment',
        });
        steps.push({ key: 'vertical', prompt: 'Set the aspect ratio to 9:16' });
    }
    if (style.id === 'vlog') {
        // A vlog keeps its natural "ums": silences only, plus the voice.
        steps.push({ key: 'silences', prompt: 'Remove silences' });
        steps.push({ key: 'enhance', prompt: 'Enhance the audio' });
    } else {
        steps.push({ key: 'cleanup', prompt: 'Clean up the video' });
    }
    // Virtual multicam is useful for single-camera interviews and podcasts
    // when at least two speakers are present. If diarization has not run yet,
    // let the operation determine that and safely no-op for a solo recording.
    // Auto plans against the timeline before a Media Bin source montage is
    // built, so an explicit read-only speaker pass is needed here: capability
    // planning cannot see clips that a later montage step will create.
    if (['interview', 'podcast'].includes(style.id)
        && facts.hasVideoSource
        && facts.speakerCount !== 1) {
        if (facts.speakerCount === 0) {
            steps.push({ key: 'speaker_analysis', prompt: 'Detect who is speaking (no timeline changes)' });
        }
        steps.push({ key: 'multicam', prompt: `Apply virtual multicam to this ${style.id}` });
    }
    // Auto keeps the editing stages explicit, then gives the creative pass to
    // ROKA. It no longer applies a fixed style recipe after captions.
    if (style.id === 'reel') {
        // Names the platform explicitly: MediaExecutionEngine's polish_short
        // handler resolves the platform from the prompt text first and only
        // falls back to re-deriving it from the live editingStyle store value
        // when nothing is named (a fallback that silently defaults to
        // 'tiktok' whenever that store value isn't exactly 'reel' at the
        // moment this step executes — the last Auto step). Naming it
        // here removes that fragility for the one path that matters most.
        steps.push({
            key: 'finish',
            prompt: facts.hasStyleReference
                ? 'Pro finish for Instagram Reels. ROKA Auto creative direction: use the attached reference only as visual guidance and as an edit blueprint. Match its observed main-shot and overlay hierarchy, title and caption treatment, palette, graphic density, motion language, and evidenced transition rhythm while adapting content to this source transcript and footage. Create original editable graphics only for roles visible in the reference; do not copy unrelated reference wording or footage. Choose matching sound effects from the project catalog only where the visual/audio beat supports them. Do not repeat a fixed template or style recipe. Preserve source audio, keep the 9:16 format and readable captions.'
                : 'Pro finish for Instagram Reels. ROKA Auto creative direction: inspect the transcript and actual scenes, then build original motion graphics and animations that clarify the story. Choose the composition, vector or 3D artwork, layer styling, and sound effects for each moment; do not repeat a fixed template or style recipe. Preserve source audio, keep the 9:16 format and readable captions.',
        });
    } else {
        steps.push({ key: 'captions', prompt: 'Add captions' });
        if (!['interview', 'podcast'].includes(style.id) || facts.hasStyleReference) {
            steps.push({
                key: 'creative',
                prompt: facts.hasStyleReference
                    ? 'Storyboard the whole video. ROKA Auto creative direction: use the attached reference only as visual guidance and as an edit blueprint. Match its observed main-shot and overlay hierarchy, title and caption treatment, palette, graphic density, motion language, and evidenced transition rhythm while adapting content to this source transcript and footage. Create original editable graphics only for roles visible in the reference; do not copy unrelated reference wording or footage. Choose matching sound effects from the project catalog only where the visual/audio beat supports them. Do not repeat a fixed template or style recipe. Preserve source audio.'
                    : 'Storyboard the whole video. ROKA Auto creative direction: inspect the transcript and scenes, then build original motion visuals that clarify the story. Choose the composition, vector or 3D artwork, layer styling, animation, and semantic sound effects for each moment; do not repeat a fixed template or style recipe. Preserve source audio.',
            });
        } else if (style.id === 'interview') {
            steps.push({ key: 'speaker_cards', prompt: 'Add editable speaker introduction cards for interview speakers with verified names and roles. Do not invent identity details.' });
        }
        // The semantic motion pass plans camera movement and sound from this
        // edit's transcript and scene changes; it is separate from the creative
        // scene planner so style recipes never supply a fixed SFX/motion pack.
        // Interview and podcast camera treatment is speaker driven above.
        // Running the generic animation pass afterwards adds unrelated zoom
        // keyframes that compete with the virtual multicam crop changes.
        if (!['reel', 'interview', 'podcast'].includes(style.id) && !facts.hasStyleReference) {
            steps.push({ key: 'motion', prompt: 'Animate automatically' });
        }
    }
    if (facts.hasVideoSource) {
        steps.push({ key: 'grade', prompt: autoColorGradePrompt(style.id, facts.hasStyleReference) });
    }
    return steps;
}

/** Context line for the LLM (ContextGenerator). */
export function styleContext(styleId, mode) {
    const style = getEditingStyle(styleId);
    if (!style) return null;
    return { id: style.id, mode: normalizeEditingMode(mode), guidance: style.guidance, recipe: style.recipeId, targetDurationSec: style.targetDuration, maxDurationSec: style.maxDuration };
}

export default { EDITING_STYLES, EDITING_STYLE_IDS, EDITING_MODES, getEditingStyle, stylePacing, zoomStyleFromText, normalizeEditingMode, hasSingleAngleInterviewSource, isGenericEditRequest, isReferenceGuidedEditRequest, isQuestion, buildAutopilotSteps, styleContext };
