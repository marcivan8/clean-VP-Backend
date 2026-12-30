/**
 * IntentParser
 *
 * FIX: parseViaAPI() was calling fetch('/api/ai/parse-intent', ...) without an
 *      Authorization header. In production all /api/* routes require a Supabase
 *      JWT Bearer token. The 401 response caused the parser to fall through to
 *      FallbackParser → localParse, which mis-classified many prompts and started
 *      the clarification loop with no way out.
 *
 *      All fetch() calls replaced with authFetch().
 */

import { authFetch } from '../utils/authFetch.js';
import { uiLanguage, isFrenchUi, responseLanguageForMessage } from '../utils/uiLanguage.js';
import { ContextGenerator } from './ContextGenerator.js';
import useTimelineStore from '../store/useTimelineStore.js';
import { zoomStyleFromText } from './EditingStyles.js';
import { resolveCommand, expandMacro, extractParams, COMMAND_BY_ID } from './CommandRegistry.js';
import { FallbackParser } from './FallbackParser.js';
import { EventBus, EVENT_TYPES } from './EventBus.js';
import { IntentValidator } from './IntentValidator.js';
import { INTENT_TYPES, OPERATIONS } from './CommandConstants.js';
import { CaptionBriefParser } from './CaptionBriefParser.js';
import { VisualBriefParser } from './VisualBriefParser.js';
import useAIStore from '../store/useAIStore.js';
import { extractCaptionTargetLanguage } from './captionTargetLanguage.js';
import { getReferenceStyleProfile } from './referenceStyleService.js';
import { isReferenceAsset } from '../utils/assetRoles.js';
import { isNewTaskWhileClarifying } from './clarificationRouting.js';
import { mapSourceRangesToTimeline } from './interviewTimelineRanges.js';
import { isSpokenMomentQuestion, extractSpokenPhrase, findSpokenMoments, formatSpokenMomentsAnswer } from './spokenMomentSearch.js';
import { buildTimelineSourceMap } from '../timeline/targetRangeResolver.js';

/**
 * R91: zoom preset named in the request, or nothing, so the planner falls back
 * to the editing style's preset (podcast/vlog: subtle) and then to 'dynamic'.
 * It used to be hardcoded to 'dynamic', overriding the style.
 */
function zoomStyleParams(lower) {
    const style = zoomStyleFromText(lower);
    return style ? { style } : {};
}

function parseCaptionTrackFormat(prompt) {
    const text = String(prompt || '');
    if (!/\b(?:captions?|subtitles?|sous[- ]?titres?)\b/i.test(text)
        || /\b(?:remove|delete|clear|supprime|retire|enl[eè]ve|efface)\b/i.test(text)) return null;
    const colors = {
        yellow: '#FFE500', jaune: '#FFE500', white: '#FFFFFF', blanc: '#FFFFFF',
        black: '#111111', noir: '#111111', red: '#EF4444', rouge: '#EF4444',
        orange: '#F97316', green: '#22C55E', vert: '#22C55E', blue: '#3B82F6', bleu: '#3B82F6',
        cyan: '#06B6D4', teal: '#14B8A6', pink: '#EC4899', rose: '#EC4899',
        purple: '#A855F7', violet: '#8B5CF6',
    };
    const result = {};
    const hex = text.match(/#[\da-f]{3}(?:[\da-f])?(?:[\da-f]{2}(?:[\da-f]{2})?)?/i)?.[0];
    const namedColor = Object.entries(colors).find(([name]) => new RegExp(`\\b${name}\\b`, 'i').test(text));
    if (hex) result.color = hex.toUpperCase();
    else if (namedColor) result.color = namedColor[1];
    if (/\b(?:top|upper|haut|dessus)\b/i.test(text)) result.position = 'top';
    else if (/\b(?:bottom|lower|bas|dessous)\b/i.test(text)) result.position = 'bottom';
    else if (/\b(?:center|centre|middle|milieu)\b/i.test(text)) result.position = 'center';
    return Object.keys(result).length ? result : null;
}

/** Preserve an explicit silence-duration threshold from the user's wording. */
function parseSilenceMinDuration(prompt) {
    const text = String(prompt || '').toLowerCase();
    const match = text.match(/(?:more\s+than|longer\s+than|over|at\s+least|greater\s+than|de\s+plus\s+de|sup[eé]rieur(?:e)?\s+[àa]|au\s+moins)\s*(\d+(?:[.,]\d+)?)\s*(seconds?|secs?|s\b|secondes?|secondes?)/i);
    if (!match) return null;
    const seconds = Number(match[1].replace(',', '.'));
    return Number.isFinite(seconds) && seconds > 0 && seconds <= 3600 ? seconds : null;
}

export { INTENT_TYPES, OPERATIONS };

const NLP_MAP = {
    split: [
        'split', 'divide', 'cut in half', 'cut in two', 'cut into two',
        'chop in half', 'break in half', 'break apart', 'separate',
        'slice', 'bisect', 'split it', 'split the clip', 'split this clip',
        'split the video', 'cut this in half', 'cut it in half',
        'cut down the middle', 'halve it', 'halve the clip',
    ],
    cut: [
        'cut', 'cut at', 'cut here', 'cut it', 'snip', 'slice at',
        'cut at playhead', 'cut at this point', 'make a cut',
    ],
    remove: [
        'remove', 'delete', 'erase', 'get rid of', 'trash', 'drop',
        'ditch', 'wipe out', 'take out', 'cut out', 'cut away',
        'eliminate', 'clear', 'purge', 'strip', 'exclude',
        'remove this clip', 'delete this clip', 'remove the clip',
    ],
    trim: [
        // 'crop' was REMOVED from this list. It read as "shorten in time" here,
        // so "crop all the parts where speaker 00 is speaking to 200%" matched
        // trim/cleanup vocabulary and ran SILENCE REMOVAL — reporting success
        // while doing something the user never asked for. 'crop' now belongs
        // exclusively to the spatial crop_clip command in CommandRegistry.js,
        // which also lists 'crop' as a negative on the cutting commands so the
        // two can never be confused again. Do not re-add it here.
        'trim', 'shorten', 'cut to', 'make it shorter', 'shrink',
        'tighten', 'tighten up', 'truncate', 'clip it to',
        'reduce the length', 'make shorter', 'shorter',
        'trim the start', 'trim the end', 'trim the beginning',
        'trim from the start', 'trim from the end',
        'remove the beginning', 'remove the start', 'remove the end',
        'cut the beginning', 'cut the end', 'cut the start',
        'chop the beginning', 'chop the end', 'chop off',
    ],
    speed: [
        'speed', 'speed up', 'faster', 'fast forward', 'slow down',
        'slower', 'slow motion', 'slowmo', 'slo-mo', 'timelapse',
        'time lapse', 'speed change', 'change speed', 'set speed',
        'make it faster', 'make it slower', 'double speed', 'half speed',
        'speed it up', 'slow it down', '2x', '0.5x', '1.5x',
        'make faster', 'make slower', 'play faster', 'play slower',
        'speed this up', 'slow this down',
    ],
    silence: [
        'silence', 'remove silence', 'cut silence', 'delete silence',
        'remove silences', 'remove dead air', 'cut dead air',
        'remove pauses', 'cut pauses', 'remove quiet parts',
        'clean up audio', 'tighten audio', 'remove gaps',
        'no silence', 'without silence', 'kill the silence',
        'eliminate silence', 'trim silence', 'auto trim',
        // French — silence removal
        'supprimer les silences', 'supprimer le silence',
        'couper les silences', 'couper le silence',
        'enlever les silences', 'enlever le silence',
        'retirer les silences', 'retirer le silence',
        'retirer les parties silencieuses', 'supprimer les parties silencieuses',
        'enlever les parties silencieuses', 'couper les parties silencieuses',
        'nettoyer l\'audio', 'supprimer les pauses', 'enlever les pauses',
        'couper les pauses', 'retirer les pauses',
        'pas de silence', 'sans silence', 'suppression des silences',
        // French — low-audio / quiet-parts removal ("son trop bas")
        'son trop bas', 'le son est trop bas', 'son bas',
        'retirer les parties où le son est trop bas',
        'retire les parties où le son est trop bas',
        'supprimer les parties où le son est bas',
        'enlever les parties où le son est bas',
        'parties où le son est bas', 'parties silencieuses',
        'parties trop silencieuses', 'audio trop bas', 'volume trop bas',
    ],
    aspect: [
        'vertical', 'horizontal', 'square', 'portrait', 'landscape',
        'aspect ratio', 'aspect', '9:16', '16:9', '1:1', '4:3', '21:9',
        'tiktok format', 'reels format', 'youtube format', 'widescreen',
        'change format', 'format for', 'resize for', 'convert to vertical',
        'convert to horizontal', 'make it vertical', 'make it horizontal',
        'instagram format', 'twitter format', 'cinematic',
    ],
    transition: [
        'transition', 'add transition', 'fade', 'dissolve', 'wipe',
        'slide transition', 'zoom transition', 'add fade', 'add dissolve',
        'smooth cut', 'add a fade', 'fade in', 'fade out',
        'cross dissolve', 'crossfade',
    ],
    filter: [
        'filter', 'effect', 'blur', 'sharpen', 'vignette',
        'black and white', 'b&w', 'grayscale', 'sepia', 'add filter',
        'apply filter', 'add effect', 'apply effect',
        'make it black and white', 'desaturate',
    ],
    color: [
        'color', 'grade', 'color grade', 'color grading', 'lut',
        'saturation', 'brightness', 'contrast', 'warm', 'cool',
        'adjust color', 'fix color', 'color correct', 'exposure',
        'highlights', 'shadows', 'tone',
    ],
    text: [
        'text', 'title', 'caption', 'subtitle', 'add text', 'add title',
        'add caption', 'put text', 'overlay text', 'text overlay',
        'add a title', 'add a caption', 'write on screen',
        'add subtitles', 'burn in captions',
    ],
    volume: [
        'volume', 'audio', 'louder', 'quieter', 'mute', 'unmute',
        'turn up', 'turn down', 'lower the volume', 'raise the volume',
        'increase volume', 'decrease volume', 'boost audio',
        'lower audio', 'adjust volume', 'audio level',
        'make it louder', 'make it quieter', 'silence the audio',
    ],
    undo: [
        'undo', 'go back', 'revert', 'take that back', 'undo that',
        'undo last', 'undo the last', 'undo action', 'ctrl z',
    ],
    redo: [
        'redo', 'redo that', 'redo last', 'redo action', 'ctrl y',
    ],
    export: [
        'export', 'render', 'save', 'save as', 'download', 'finish',
        'export video', 'render video', 'finalize', 'publish',
        'save the video', 'export the video', 'create the video',
        'generate the video', 'output', 'produce',
    ],
    duplicate: [
        'duplicate', 'copy', 'clone', 'repeat', 'copy clip',
        'duplicate clip', 'make a copy', 'copy this clip',
    ],
    analyze: [
        'analyze', 'analyse', 'analyze my video', 'analyze this video',
        'analyze the content', 'analyze structure', 'segment',
        'what is in this video', 'understand this content',
        'break down the video', 'scan the video', 'review the content',
        'check the video', 'inspect the video',
        'show me the video structure', 'show me the structure of this video',
        'what is the structure of this video', 'what is the structure of the edited video',
        'give me the video outline', 'show the chapters', 'list the chapters',
        'summarize the sections of the video', 'what are the sections in this edit',
    ],
    hook: [
        'find the hook', 'find hook', 'best opening', 'strongest moment',
        'most engaging part', 'best hook', 'what should i use as hook',
        'find the best part', 'find the opener',
    ],
    contextualBroll: [
        'place my b-roll', 'place the b-roll', 'match my b-roll', 'match the b-roll',
        'sync my b-roll', 'sync the b-roll', 'sync b-roll to the dialogue',
        'cut to my b-roll', 'add cutaways', 'add the cutaways',
        'match footage to what he\'s saying', 'match my footage to the dialogue',
        'place b-roll automatically', 'auto place my b-roll', 'auto-edit my b-roll',
        'insert b-roll where it fits', 'cut away to matching footage',
        // Plain natural phrasing — "add some b-rolls", "add b-roll" — was
        // entirely missing here (every phrase above required a possessive
        // "my"/"the" or a specific verb like "sync"/"match"), which sent a
        // bare "add b-roll" request to the server LLM parser instead of
        // resolving locally.
        'add b-roll', 'add b-rolls', 'add some b-roll', 'add some b-rolls',
        'add the b-roll', 'add the b-rolls', 'add more b-roll', 'add more b-rolls',
        'add relevant b-roll', 'add matching b-roll',
        'add cutaway footage', 'add some cutaway footage',
        // R123: "illustrate ... with b-roll/footage/stock" and bare
        // "insert/add stock footage" requests — previously these either got
        // hijacked by animate_automatically's bare "illustrate this" phrase
        // (CommandRegistry) or matched nothing at all here.
        'illustrate this with b-roll', 'illustrate the video with b-roll', 'illustrate it with b-roll',
        'illustrate this with footage', 'illustrate the video with footage',
        'illustrate this with stock footage', 'illustrate the video with stock footage',
        'illustrate with b-roll', 'illustrate with footage', 'illustrate with stock footage',
        'add stock footage', 'add some stock footage', 'insert b-roll', 'insert some b-roll',
        'insert stock footage', 'add stock b-roll', 'add b-roll footage',
    ],
    fetchStockBroll: [
        'stock footage', 'stock video', 'stock clip', 'stock clips',
        'vecteezy footage', 'vecteezy video', 'vecteezy clip', 'from vecteezy', 'search vecteezy',
        'pexels footage', 'pexels video', 'pexels clip', 'from pexels',
        'from stock', 'search pexels', 'search stock',
    ],
    buildFromRushes: [
        'build a full video', 'build from rushes', 'build from raw',
        'assemble the video', 'edit my rushes', 'edit the rushes',
        'compile the footage', 'put together a video', 'build me a video',
        'create a video from', 'make a video from', 'assemble footage',
        'create from raw', 'edit the raw footage',
    ],
    cleanEdit: [
        // Generic clip cleaning (most common user phrasing)
        'clean this clip', 'clean the clip', 'clean this video', 'clean the video',
        'clean it up', 'clean it', 'clean up this clip', 'clean up the clip',
        // The selected clip: these used to reach the AI, which answered with an
        // empty "I need a few more details" and no question.
        'clean the selected clip', 'clean up the selected clip', 'clean selected clip',
        'clean the current clip', 'clean up the current clip', 'clean this selected clip',
        'clean the selected video', 'clean up the selected video',
        'nettoie le clip selectionne', 'nettoie le clip sélectionné', 'nettoie ce clip',
        'make it clean', 'clean up my clip', 'clean up the video',
        // Bare "clean up" used to sit in `improve` below (creative_enhance →
        // a "TikTok or YouTube?" question) instead of cleaning anything.
        'clean up', 'clean up my video', 'clean up this video', 'clean my video',
        'clean up everything', 'tidy it up', 'tidy up the video',
        // R92: "full cleanup" no longer adds a zoom rhythm.
        'full cleanup', 'full clean up', 'clean and polish', 'nettoie la video', 'nettoie tout',
        // Podcast / interview context
        'clean this podcast', 'clean the podcast', 'edit the podcast',
        'clean up the interview', 'edit this interview', 'clean up the recording',
        'tighten up the interview', 'tighten the podcast', 'clean up this recording',
        'clean the recording', 'edit my podcast',
    ],
    rhythmZoom: [
        // Direct phrasing users actually say (talking-head zoom rhythm only)
        'make it more dynamic', 'more dynamic', 'make it dynamic',
        'make this clip more dynamic', 'make this more dynamic', 'make the clip more dynamic',
        'rends ca plus dynamique', 'rend ca plus dynamique', 'rends la plus dynamique',
        'rend sa plus dynamique', 'rend sa plus dynamic', 'rends le plus dynamique',
        // Zoom rhythm vocabulary (no multicam/multi-camera — those route to virtualMulticam)
        'zoom rhythm', 'rhythm zoom', 'add zoom rhythm', 'camera rhythm', 'add rhythm',
        // Engagement / style
        'vlog style', 'dynamic style', 'talking head style',
        'make it more engaging', 'more engaging', 'keep viewers', 'hold attention',
        'boost engagement',
    ],
    youtubeOptimize: [
        'optimize for youtube', 'make a youtube video', 'edit for youtube',
        'youtube long form', 'make it youtube ready', 'build a youtube video',
        'create a youtube video', 'make a full youtube video',
        'format for youtube',
    ],
    removeRepetition: [
        'repetition', 'repetitions',
        'remove repetition', 'remove repetitions', 'cut out repetitions',
        'cut repetition', 'cut repetitions',
        'remove duplicate parts', 'cut repeated content', 'remove repeats',
        'no repetition', 'clean up repetition', 'clean up repetitions', 'deduplicate',
        'retakes', 'repeated takes', 'false starts',
        'supprimer les repetitions', 'enlever les repetitions', 'couper les repetitions', 'retirer les repetitions',
        'supprimer les répétitions', 'enlever les répétitions', 'couper les répétitions', 'retirer les répétitions',
        'supprime les repetitions', 'enleve les repetitions', 'coupe les repetitions', 'retire les repetitions',
        'supprime les répétitions', 'enleve les répétitions', 'coupe les répétitions', 'retire les répétitions',
    ],
    splitSpeakers: [
        'split speakers', 'split speaker', 'separate speakers', 'separate speaker',
        'diarize', 'speaker diarization', 'speaker separation',
        'split by speaker', 'separate by speaker', 'identify speakers',
        'split the speakers', 'separate the speakers',
    ],
    virtualMulticam: [
        // Direct feature names — with and without "virtual" prefix.
        // "multi camera" / "multicam" alone must live HERE (not in rhythmZoom) so
        // that any prompt containing these words (including French "effet de multi
        // camera") is caught by tryLocalFirst before the API sees it and mis-routes
        // it based on conversation-history bias.
        'virtual multicam', 'virtual multi camera', 'virtual multi-camera',
        // Common voice/autocorrect slip: "multicalm" instead of "multicam".
        // Keep this deterministic so it never reaches a model that can confuse
        // camera-angle edits with transcript-timed zoom rhythm.
        'virtual multicalm', 'add virtual multicalm', 'multicalm',
        'multicam', 'multi cam', 'multi camera', 'multi-camera', 'multi-cam',
        'effet de multi camera', 'effet multicam', 'effet multi camera',
        // Interview angle vocabulary
        'interview angles', 'interview style edit', 'multicam interview',
        'close shot editing', 'close shot interview', 'close shots interview',
        'speaker close up', 'speaker close shots', 'cut to speaker',
        'zoom to speaker', 'zoom in on speaker', 'zoom to the speaker',
        // Single camera → multicam feel
        'single camera multicam', 'fake multicam interview',
        'simulate interview angles', 'simulate multicam interview',
        'create interview angles', 'create close shots',
        // Feature description phrasing
        'two person interview edit', '2 person interview angles',
        'host and guest angles', 'podcast video angles', 'podcast style angles',
        // Action verbs that clearly imply this feature (not generic dynamic)
        'cut between speakers', 'cut between host and guest',
        'switch between speakers', 'alternate speakers',
        // "add multicam" variants
        'add multicam', 'add multi cam', 'add multi-cam',
        'add multicam angles', 'add interview angles', 'add speaker angles',
        'add virtual multicam', 'add multicam edit',
    ],
    organizeClips: [
        // ML-based semantic clip organizer (organize_clips operation)
        'organize', 'organize clips', 'organize my clips', 'organize the clips',
        'organize those clips', 'organize all clips', 'organize the footage',
        'arrange', 'arrange clips', 'arrange them', 'arrange those clips',
        'arrange on the timeline', 'arrange them on the timeline',
        'arrange the clips on the timeline', 'put them on the timeline',
        'add to timeline', 'add all to timeline', 'add clips to timeline',
        'put clips on timeline', 'put on timeline', 'place on timeline',
        'add all clips', 'add all videos', 'add them to the timeline',
        'lay out', 'lay them out', 'lay the clips out',
        'sequence', 'sequence clips', 'sequence the clips', 'sequence the footage',
        'order my clips', 'order the clips', 'order the footage',
        'sort the clips', 'sort clips', 'sort my footage',
        'find the best order', 'best order', 'optimal order',
        'yes arrange', 'yes add', 'yes organize', 'yes put them',
    ],
    reorderClips: [
        'reorder clips', 'reorder the clips', 'rearrange clips', 'rearrange the clips',
        'put the best', 'put the hook', 'put the most important',
        'move the strongest', 'lead with', 'start with',
    ],
    reorganize: [
        'reorganize', 're-organize', 'reorganise', 'reorganize the',
        'restructure', 'restructure the', 'rearrange', 'rearrange the',
        'reorder by', 'order by topic', 'group by topic', 'order by theme',
    ],
    reorderSegments: [
        'reorder segments', 'rearrange segments', 'reorder the segments',
        'change the order', 'swap the order', 'flip the order',
        'put this first', 'put that first', 'move to front',
    ],
    fillerWords: [
        'filler', 'filler words', 'um', 'uh', 'ums', 'uhs', 'stutter',
        'clean up speech', 'remove hesitations', 'remove filler',
    ],
    extractHighlights: [
        'extract', 'pull out', 'find stories', 'personal stories', 'anecdotes',
        'best parts', 'best moments', 'best clips', 'highlight', 'highlights',
        'highlight reel', 'quotable', 'quotable moments', 'key moments',
        'extract segments', 'find segments', 'extract clips',
        'most engaging', 'impactful moments', 'memorable parts',
    ],
    conversational: [
        'what is this', "what's this", 'what is the', 'tell me about',
        'what did', 'what does', 'who is', 'who are', 'where is', 'where does',
        'how does', 'why does', 'explain', 'describe',
        'what are the', 'how many', 'show me', 'give me a summary',
    ],
    improve: [
        'make it better', 'improve', 'enhance', 'polish', 'fix this',
        'make it look good', 'optimize', 'refine',
        'make it professional', 'look more professional', 'upgrade',
        'fix it up', 'tune up', 'tune it',
    ],
    viral: [
        'make it viral', 'viral', 'go viral', 'optimize for social',
        'social media', 'edit for social', 'make it pop',
        'make it engaging', 'hook people', 'attention grabbing',
        'make it shareable', 'boost engagement',
    ],
    ripple: [
        'ripple delete', 'close gap', 'ripple cut', 'delete and close',
        'ripple', 'remove gap', 'collapse', 'shift delete'
    ],
    normalizeAudio: [
        'normalize', 'normalize audio', 'level audio', 'audio level',
        'match volume', 'standardize audio'
    ],
    // ── Auto-captions: must be a dedicated category so it is caught BEFORE
    // the generic 'text' category, which maps to add_text_overlay.
    removeSpeaker: [
        'remove the interviewer', 'cut the interviewer', 'delete the interviewer',
        'remove the host', 'cut the host', 'delete the host',
        'remove the guest', 'cut the guest', 'delete the guest',
        'remove the speaker', 'cut the speaker', 'remove speaker',
        'remove everything the interviewer says', 'cut everything the interviewer says',
        'remove everything the host says', 'remove everything the guest says',
        'keep only the guest answers', 'keep only guest answers', 'keep only the guests answers',
        'keep the guest answers', 'keep only answers from the guest', 'keep only guest answers',
        'remove the questions but keep the answers', 'cut the questions but keep the answers',
        'delete all interviewer', 'delete all guest', 'delete all host',
        // French
        'supprimer l\'intervieweur', 'supprimer l\'animateur', 'supprimer l\'invité',
        'retirer l\'intervieweur', 'enlever l\'interviewer', 'couper l\'interviewer',
    ],
    semanticCut: [
        'remove where i', 'remove the part where', 'cut the part where',
        'delete the part where', 'remove where he', 'remove where she',
        'cut where i', 'remove the section where', 'cut the section where',
        'remove when i', 'cut when i', 'find and remove', 'find and cut',
    ],
    autoCaptions: [
        'add captions', 'add caption', 'auto captions', 'auto caption',
        'captions', 'generate captions', 'add subtitles', 'subtitles',
        'transcribe', 'transcription', 'closed captions', 'cc captions',
        'burn in captions', 'burn captions', 'caption the video',
        'subtitle the video', 'add closed captions', 'create captions',
        'transcript', 'generate transcript', 'generate the transcript',
        'create transcript', 'make transcript', 'run transcript',
        'get transcript', 'show transcript', 'extract transcript',
    ],
};

function negatesCameraEdit(text) {
    const lower = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const subject = String.raw`(?:camera\s+angles?|angles?\s+(?:de\s+)?camera|virtual\s+multicam|multi[- ]?cam(?:era)?|multicam|close[- ]?ups?)`;
    return new RegExp(String.raw`\b(?:do\s+not|don't|dont|never|without|no|avoid|skip|remove|disable)\b(?:[\w'-]+\s+){0,5}${subject}`).test(lower)
        || new RegExp(String.raw`\bne\s+(?:[\w'-]+\s+){0,5}(?:pas|plus)\s+(?:[\w'-]+\s+){0,3}${subject}`).test(lower)
        || new RegExp(String.raw`\bsans\s+(?:aucun\s+)?${subject}`).test(lower);
}

const CAMERA_EDIT_OPERATIONS = new Set([
    'apply_angle', 'apply_camera_angles', 'virtual_multicam', 'macro_multicam',
    'compound_clean_virtual_multicam', 'compound_split_speakers_virtual_multicam',
]);

// System prompt lives server-side in controllers/aiAgentController.js (parseIntentHandler).
// It is never sent from the client — only { prompt, context, conversationHistory } are posted.

export class IntentParser {
    static _buildCommandSuggestions(prompt = '') {
        const isFrench = responseLanguageForMessage(prompt) === 'fr' || (!prompt && isFrenchUi());
        return {
            // No edit is started for an unclear request. The answer buttons are
            // real commands; choosing one re-parses it as a new task.
            needs_clarification: true,
            reason: isFrench ? 'Que souhaitez-vous modifier dans cette vidéo ?' : 'What would you like to change in this video?',
            originalPrompt: String(prompt || ''),
            questions: [{
                parameter: 'answer',
                question: isFrench ? 'Choisissez une action :' : 'Choose an action:',
                type: 'option',
                options: isFrench ? [
                    { label: 'Dynamiser le montage', value: 'rendre le montage plus dynamique' },
                    { label: 'Nettoyer les silences', value: 'supprimer les silences' },
                    { label: 'Ajouter des sous-titres', value: 'ajouter des sous-titres' },
                    { label: 'Passer au format vertical', value: 'passer le montage au format vertical 9:16' },
                ] : [
                    { label: 'Make it more dynamic', value: 'make it more dynamic' },
                    { label: 'Remove silences', value: 'remove silences' },
                    { label: 'Add captions', value: 'add captions' },
                    { label: 'Make it vertical', value: 'make the edit vertical 9:16' },
                ],
            }],
        };
    }

    /** Unsupported capabilities get one valid fallback, never a generic menu. */
    static _buildUnavailableResponse(apiResult, prompt = '') {
        const explanation = String(apiResult?.reason || apiResult?.message || apiResult?.error || '');
        if (!/\b(?:unsupported|not supported|unavailable|not available|cannot do|can't do|impossible|pas disponible|non pris en charge|impossible)\b/i.test(explanation)) return null;
        const candidate = apiResult?.nearestSupportedAction || apiResult?.nearestOption
            || (Array.isArray(apiResult?.commandSuggestions) ? apiResult.commandSuggestions[0] : null)
            || (Array.isArray(apiResult?.suggestions) ? apiResult.suggestions[0] : null);
        const command = typeof candidate === 'string'
            ? candidate.trim()
            : String(candidate?.command || candidate?.prompt || candidate?.value || '').trim();
        if (!command) return null;
        const label = typeof candidate === 'object' && candidate
            ? String(candidate.label || candidate.title || command).trim()
            : command;
        const french = responseLanguageForMessage(prompt) === 'fr';
        return {
            intent: INTENT_TYPES.CHAT,
            operation: OPERATIONS.CHAT,
            confidence: 'HIGH',
            missingParameters: [],
            needs_clarification: false,
            message: french
                ? 'Cette action n’est pas disponible ici. Voici l’option prise en charge la plus proche :'
                : 'That action is not available here. Here is the closest supported option:',
            commandSuggestions: [{ label, command }],
        };
    }

    static _resolveRecentAssistantFollowUp(prompt) {
        const normalized = String(prompt || '').trim().toLowerCase();
        if (!/^(?:do it|yes|yeah|yep|sure|go ahead|please do|that one|the first one|sounds good|proceed|fais[- ]le|vas[- ]y|oui|d'accord)[.!\s]*$/i.test(normalized)) return null;

        const logs = useAIStore.getState().logs || [];
        const lastUserIndex = logs.reduce((found, log, index) =>
            log.type === 'info' && log.message?.startsWith('You: ') ? index : found, -1);
        const previousAssistant = logs.slice(0, lastUserIndex < 0 ? logs.length : lastUserIndex).reverse().find(log =>
            log.type === 'assistant' || log.type === 'success' || log.type === 'command_suggestions' || log.type === 'task_complete');
        if (!previousAssistant) return null;
        // A completed edit is an outcome, not an open proposal. Do not revive
        // an older suggestion when the user confirms after seeing completion.
        if (previousAssistant.type === 'task_complete') return null;

        const options = previousAssistant.commandSuggestions || previousAssistant.data?.commandSuggestions;
        if (Array.isArray(options) && options.length) {
            const first = options[0];
            return typeof first === 'string' ? first : first?.command || first?.label || null;
        }

        const message = String(previousAssistant.message || '').trim();
        // Older brain replies embedded suggested actions as Markdown instead
        // of a structured card. Keep “do it” tied to that proposal when a
        // saved conversation predates the structured suggestion handoff.
        const boldAction = message.match(/\*\*([^*]{3,100})\*\*/);
        if (boldAction && /suggest|consider|recommend|could benefit|enhance/i.test(message)) {
            const title = boldAction[1].replace(/\s+/g, ' ').trim();
            if (/colou?r grade|lut/i.test(title)) return 'apply a LUT for a cinematic look';
            if (/sound effects?/i.test(title)) return 'add sound effects';
            if (/b[- ]?roll|cutaways?/i.test(title)) return 'add relevant B-roll or cutaways';
            return title;
        }
        // Recover legacy suggestion lists from saved conversations as well as
        // new structured cards, so an older chat can still understand “do it”.
        const quoted = message.match(/[“\"]([^”\"]{3,100})[”\"]/);
        if (quoted && /not sure i understood|here are some things you can try/i.test(message)) return quoted[1];

        // A confirmation refers to ROKA's proposal, not to an arbitrary prior
        // status message. Only resolve messages that explicitly offered an
        // action, and pass that proposal back through the normal intent parser.
        const proposal = message.match(/\b(?:i can|i could|i would|you can|you could|we can|let's|i recommend(?: that we)?|i suggest(?: that we)?|want me to|shall i)\s+([^?.!\n]{4,180})/i);
        if (proposal) return proposal[1].replace(/\s+/g, ' ').trim().replace(/^(?:to\s+)/i, '');
        const directAction = message.match(/^(?:please\s+)?(illustrate|create|design|add|make|turn|convert|reframe|crop|trim|clean|remove|animate|highlight|show|generate|build|summarize|summarise)\b[^\n]{2,180}/i);
        if (directAction) return directAction[0].replace(/[.…]+$/g, '').trim();
        return null;
    }

    /** R92: a request for the recap of what was edited, why and with what impact. */
    static isRecapRequest(lower) {
        return /what did you|what have you (?:done|edited|changed)|show me what you|what changed|summari[sz]e.*(edit|change)|\brecap\b|why did you (?:edit|cut|do|change|make|remove|add)|explain (?:the|your|what you|all the|all your) ?(?:edits|changes|did|cuts)|what (?:was|has been) (?:done|edited|changed)|summary of (?:the |my |your )?edits|qu.est.ce que tu as fait|qu.as.tu fait|r[ée]sum[ée] des (?:modifs|modifications|changements)/.test(String(lower || ''));
    }

    static async parse(userPrompt, signal = null) {
        console.log('[IntentParser] Parsing:', userPrompt);

        if (!userPrompt || typeof userPrompt !== 'string' || !userPrompt.trim()) {
            return this.needsClarification('Empty or invalid input');
        }

        let prompt = userPrompt.trim();
        const followUpAction = isNewTaskWhileClarifying(prompt) ? null : this._resolveRecentAssistantFollowUp(prompt);
        if (followUpAction && followUpAction.toLowerCase() !== prompt.toLowerCase()) {
            console.log('[IntentParser] Resolved confirmation from ROKA conversation:', followUpAction);
            prompt = followUpAction;
        }
        // A question about who says what is answered from the transcripts
        // before any edit routing (see trySpokenMomentQuestion).
        const spokenMoment = this.trySpokenMomentQuestion(prompt);
        if (spokenMoment) return this.validateAndNormalize(spokenMoment, prompt);
        // Contradictory silence instructions are not a safe edit target. In
        // particular, "cut all silences but keep the pauses" must not fall
        // through to the silence remover just because its first clause wins.
        if (/(?:remove|cut|delete|trim|supprime|coupe|retire|enl[eè]ve).{0,35}\b(?:silences?|dead air|pauses?)\b.{0,50}\b(?:but|while|except|keep|preserve|mais|garde|conserve)\b.{0,35}\b(?:silences?|dead air|pauses?)\b/i.test(prompt)) {
            const french = responseLanguageForMessage(prompt) === 'fr';
            return {
                needs_clarification: true,
                confidence: 'LOW',
                reason: french
                    ? 'La demande parle à la fois de supprimer et de garder des pauses. J’ai besoin d’une précision avant le montage.'
                    : 'The request both removes and keeps pauses, so I need one detail before editing.',
                questions: [{
                    question: french ? 'Quelles pauses faut-il supprimer : seulement les longs silences ou toutes les pauses ?' : 'Which pauses should I remove: only long silent gaps, or every pause?',
                    parameter: 'pause_policy',
                    type: 'option',
                    options: [
                        { label: 'Only long silent gaps', value: 'long_silences' },
                        { label: 'Every pause', value: 'all_pauses' },
                    ],
                }],
                originalPrompt: prompt,
            };
        }
        const identityText = prompt.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const confirmedRoleName = role => {
            const label = role === 'interviewer' ? 'interviewer|host|intervieweur|intervieweuse' : 'guest|invitee?';
            const match = identityText.match(new RegExp(`\\b(?:${label})\\s*(?:is|est|=|:|named|s appelle)\\s*([^,;\\n]+)`, 'i'));
            return match?.[1]?.trim().split(/\s+(?:and|et)\s+(?=(?:(?:the|le)\s+|l[’']\s*)?(?:guest|interviewer|host|invite|intervieweur|intervieweuse)\b)/i)[0].trim() || null;
        };
        const confirmedInterviewer = confirmedRoleName('interviewer');
        const confirmedGuest = confirmedRoleName('guest');
        if (confirmedInterviewer && confirmedGuest) {
            return this.validateAndNormalize({
                intent: 'edit', operation: 'set_speaker_identity', targets: [],
                constraints: { identities: { interviewer: confirmedInterviewer, guest: confirmedGuest } },
                confidence: 'HIGH', missingParameters: [], originalPrompt: prompt,
            }, prompt);
        }
        if (/\b(?:affiche|montre|indique|ecris|ajoute)\s+(?:le\s+)?nom\s+de\s+chaque\s+personne\b/.test(identityText)
            || /\b(?:name|label)\s+each\s+(?:interview\s+)?speaker\b/.test(identityText)) {
            const speakerMap = useTimelineStore.getState().speakerMap || {};
            const entryFor = role => Object.entries(speakerMap).find(([, info]) => String(info?.role || '').toLowerCase() === role);
            const sampleFor = entry => {
                const info = entry?.[1];
                const byAsset = info?.wordsByAsset || {};
                for (const [assetId, assetWords] of Object.entries(byAsset)) {
                    const words = [...assetWords].sort((a, b) => Number(a.start) - Number(b.start)).slice(0, 12);
                    if (!words.length) continue;
                    const text = words.map(word => word.word || word.text || '').filter(Boolean).join(' ').trim();
                    const start = Math.max(0, Number(words[0].start) || 0);
                    const end = Math.max(start + 0.5, Number(words.at(-1).end) || start + 3);
                    const placements = useTimelineStore.getState().tracks.filter(track => track.type === 'video')
                        .flatMap(track => track.clips || []);
                    const timelineSample = mapSourceRangesToTimeline([{ start, end }], placements, assetId)[0];
                    return { text, previewRange: timelineSample ? { start: timelineSample.start, end: timelineSample.end } : null };
                }
                const words = Object.values(byAsset).flat().sort((a, b) => Number(a.start) - Number(b.start));
                return { text: words.slice(0, 12).map(word => word.word || word.text || '').filter(Boolean).join(' ').trim(), previewRange: null };
            };
            const interviewer = entryFor('interviewer');
            const guest = entryFor('guest');
            if (!interviewer || !guest) {
                return { needs_clarification: true, confidence: 'LOW', originalPrompt: prompt,
                    reason: 'Je dois d’abord identifier les deux voix. Lance « Découpe par locuteur », puis indique les noms.',
                    questions: [{ parameter: 'speaker_identification', question: 'Les voix ne sont pas encore identifiées. Voulez-vous les séparer maintenant ?', type: 'option', options: [
                        { label: 'Identifier les deux voix', value: 'découpe par locuteur' },
                        { label: 'Annuler', value: 'annule' },
                    ] }] };
            }
            const interviewerSample = sampleFor(interviewer);
            const guestSample = sampleFor(guest);
            return { needs_clarification: true, confidence: 'LOW', originalPrompt: prompt,
                reason: 'Je ne vais pas inventer les noms. Indique les deux noms confirmés dans la transcription.',
                questions: [
                    { parameter: 'interviewer_name', question: `Qui est-ce — intervieweur ? Extrait : « ${interviewerSample.text || 'transcription indisponible'} »`, type: 'text', previewRange: interviewerSample.previewRange },
                    { parameter: 'guest_name', question: `Qui est-ce — invité ? Extrait : « ${guestSample.text || 'transcription indisponible'} »`, type: 'text', previewRange: guestSample.previewRange },
                ] };
        }
        // An explicitly stated time range is a concrete timeline cut, including
        // French "coupe de 0:10 à 0:20". Route it before generic chat/API
        // classification so it cannot be mistaken for an underspecified ask.
        if (/^(?:please\s+)?(?:cut|remove|delete|trim|coupe|couper|enleve|enlève|retire|supprime)\b/i.test(prompt)) {
            const range = this.extractTimeRange(prompt);
            if (range && range.end > range.start) {
                return this.validateAndNormalize({
                    intent: INTENT_TYPES.CUT, operation: OPERATIONS.CUT_SEGMENT,
                    targets: [], constraints: range, confidence: 'HIGH',
                    missingParameters: [], originalPrompt: prompt,
                }, prompt);
            }
        }
        // A caption color/position request is a whole-track operation. Parse
        // it before the general model router, which otherwise tends to bind
        // the request to whichever caption happens to be selected.
        const captionFormat = parseCaptionTrackFormat(prompt);
        if (captionFormat) {
            return this.validateAndNormalize({
                intent: 'edit', operation: 'format_caption_track', targets: [],
                constraints: captionFormat, confidence: 'HIGH', missingParameters: [], originalPrompt: prompt,
            }, prompt);
        }
        let structuredContext = ContextGenerator.getStructuredContext();
        const autoMontageStage = /^Build an editable montage from the uploaded (?:video clips only|video and image assets) as the first stage of this request\./i.test(prompt);
        if (autoMontageStage) {
            const latestReference = (useTimelineStore.getState().assets || []).filter(isReferenceAsset).slice(-1)[0] || null;
            if (latestReference?.id && (!(Number(latestReference.visualStyleProfile?.profileVersion) >= 6) || !latestReference.referenceAudioSummary)) {
                try {
                    const analysis = await getReferenceStyleProfile(latestReference.id, signal);
                    if (analysis) {
                        useTimelineStore.getState().updateAsset(latestReference.id, {
                            ...(analysis.profile ? { visualStyleProfile: analysis.profile } : {}),
                            ...(analysis.referenceAudioSummary ? { referenceAudioSummary: analysis.referenceAudioSummary } : {}),
                            referenceAnalysisStatus: analysis.profile ? 'ready' : analysis.referenceAudioSummary ? 'audio_ready' : 'unavailable',
                        });
                        structuredContext = ContextGenerator.getStructuredContext();
                    }
                } catch (error) {
                    if (signal && signal.aborted) throw error;
                    console.warn('[IntentParser] Reference analysis unavailable; continuing with the brief and available source evidence:', error.message);
                }
            }
            // This is a prerequisite step generated by Auto, not a standalone
            // user command. Route it through the media-aware parser so the
            // user's complete brief and per-asset evidence survive planning.
            // It must bypass single-command phrase matches embedded in that
            // brief (e.g. "add captions") and complete-brief routing.
            try {
                const parsed = await this.parseViaAPI(prompt, structuredContext, signal);
                const operation = parsed?.operation || parsed?.intent?.operation;
                if (parsed && operation === 'create_video_from_assets' && !parsed.needs_clarification) {
                    // This is an internal prerequisite generated by Auto, and
                    // its brief explicitly delegates shot selection to ROKA.
                    // The API often marks such open creative choices MEDIUM;
                    // EditPlanner treats that as a hard clarification gate,
                    // which prevents the montage from ever being built. The
                    // operation itself is concrete and the source evidence is
                    // available, so allow the montage planner to make those
                    // choices without changing confidence for normal prompts.
                    return this.validateAndNormalize({ ...parsed, confidence: 'HIGH' }, prompt);
                }
                if (parsed && !parsed.needs_clarification) {
                    console.warn('[IntentParser] Auto montage stage returned a non-montage action; using the bounded source-assembly fallback.');
                }
            } catch (error) {
                if (signal && signal.aborted) throw error;
                console.warn('[IntentParser] Auto montage planning unavailable; using evidence-based source assembly:', error.message);
            }
            const includeImages = !/^Build an editable montage from the uploaded video clips only/i.test(prompt);
            return this.validateAndNormalize({
                intent: 'edit',
                operation: 'create_video_from_assets',
                parameters: { includeImages },
                constraints: { includeImages },
                // Bounded fallback assembly is also an executable prerequisite:
                // the montage executor can use the uploaded media and brief.
                confidence: 'HIGH',
                missingParameters: [],
                originalPrompt: prompt,
            }, prompt);
        }

        // Auto mode can only execute a step when the parser gives it a
        // concrete operation. Its default interview request is deliberately
        // concise, but the API parser has sometimes treated "edit this
        // interview video" as an underspecified question and returned a
        // clarification instead of an edit. In this product, that exact
        // request means the established interview clean-up playbook. Keep the
        // match narrow so requests with additional instructions still go
        // through the normal parser/planner path. The style guidance suffix is
        // metadata added by StyleAutopilot, not part of the user's request.
        if (/^edit this interview video\s*(?:\n\s*Editing style:\s*Interview\..*)?$/i.test(prompt)) {
            return this.validateAndNormalize({
                intent: 'long_form_build',
                operation: 'long_form_edit',
                parameters: {
                    editMode: 'CLEAN_EDIT',
                    actions: ['silence_removal', 'remove_filler_words', 'remove_repetition', 'enhance_audio'],
                    reason: 'Default interview edit: clean pauses, filler words and repeated takes, then enhance the voice.',
                },
                confidence: 'HIGH',
                missingParameters: [],
            }, prompt);
        }

        // R92: "what did you do / why did you cut that / explain the edits" is a
        // recap of the saved ledger. Checked first: those questions otherwise
        // read as chat, or as a cut command because they contain "cut".
        if (IntentParser.isRecapRequest(prompt.toLowerCase())) {
            return this.createIntent(INTENT_TYPES.QUERY, 'query_session_summary', { constraints: {} });
        }

        // ── Fast local-first check ───────────────────────────────────────────────────────────────
        // For deterministic single-operation commands (captions, silence, filler
        // words, undo/redo, export) we skip the API entirely. This avoids GPT
        // conversation-history pollution that can misclassify clear commands
        // (e.g. "add captions" being returned as "remove_filler_words" when the
        // prior turn involved filler detection).
        // ── Registry resolution (highest authority) ──────────────────────────
        // CommandRegistry is the single source of truth for vocabulary. It runs
        // BEFORE the legacy keyword lists and before the API because it is the
        // only layer that understands NEGATIVE terms — "crop"/"zoom"/"angle"
        // veto every cutting command, which is what stops a framing request from
        // silently executing silence removal (see R23). It also refuses to guess:
        // a close call on a destructive command becomes a question, not an edit.
        // Several clean-up actions in ONE request ("Remove silences and filler
        // words", a suggestion chip) must run together. The registry resolves a
        // single command, so it used to pick just one of them (fillers only).
        const combinedCleanup = this.tryCombinedCleanup(prompt);
        if (combinedCleanup) {
            console.log('[IntentParser] Combined clean-up:', combinedCleanup.parameters.actions.join(' + '));
            return this.validateAndNormalize(combinedCleanup, prompt);
        }

        // R124: a long, multi-section creative brief ("Act as a senior YouTube
        // editor... [12 sections of detailed creative direction]...") must NOT
        // be handed to CommandRegistry. Registry's phrase matching was built
        // for short commands, and any ONE narrow phrase buried anywhere in a
        // long brief — "captions", "color grade", "crop" — wins outright and
        // silently executes just that single, isolated operation while every
        // other instruction in the brief is discarded. A brief this size is
        // never a request to run exactly one atomic command; checked before
        // Registry, same as tryCombinedCleanup above.
        const completeBrief = this.tryCompleteCreativeBrief(prompt);
        if (completeBrief) {
            console.log('[IntentParser] Complete creative brief detected — routing to full edit planning, bypassing Registry');
            return this.validateAndNormalize(completeBrief, prompt);
        }

        // Resolve caption translation before CommandRegistry. Its phrase match
        // is intentionally broad, while this path needs the actual target
        // language. Selection only helps recognize a terse request; translation
        // always applies to the complete generated caption track.
        const translationTarget = extractCaptionTargetLanguage(prompt);
        const lowerPrompt = prompt.toLowerCase();
        const state = useTimelineStore.getState();
        const selectedId = state.activeClipId || state.selectedClipIds?.[0] || null;
        const selectedTrack = state.tracks?.find(track => track.clips?.some(clip => clip.id === selectedId));
        const selected = selectedTrack?.type === 'text' ? selectedTrack.clips.find(clip => clip.id === selectedId) : null;
        const isSelectedCaption = selected && (Array.isArray(selected.words) || selected.style === 'subtitle' || String(selected.clipId || selected.id || '').startsWith('caption-'));
        const translationRequest = translationTarget
            && /\b(?:translate|translation|translated|traduire|traduis|traduction|traduit)\b/i.test(lowerPrompt)
            // Let the compound parser preserve a second action such as
            // "add captions and translate them into Arabic".
            && !/\b(?:and|then|also|et puis|et aussi|et)\s+(?:translate|traduire|traduis|tradisez)\b/i.test(lowerPrompt)
            && (/\b(?:captions?|subtitles?|sous[- ]?titres?)\b/i.test(lowerPrompt)
                || /\b(?:this|that|selected|current)\s+(?:caption|subtitle)\b/i.test(lowerPrompt)
                || /\b(?:ce|cette|ces)\s+(?:sous[- ]?titre|caption)\b/i.test(lowerPrompt)
                || isSelectedCaption);
        if (translationRequest) {
            return this.validateAndNormalize({
                intent: 'edit', operation: 'translate_captions',
                constraints: { target_language: translationTarget },
                confidence: 'HIGH', missingParameters: [],
            }, prompt);
        }

        const applyTargets = this.tryApplyTargetRanges(prompt);
        if (applyTargets) return this.validateAndNormalize(applyTargets, prompt);

        // Two-person interview layouts must win over the generic split-screen
        // command. The generic preset is speaker-over-b-roll; this operation
        // uses the detected interviewer and guest crops from one camera.
        const interviewText = prompt.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const selectedInterviewRange = ContextGenerator.getTimelineContext()?.selectedTimelineRange;
        if (/\b(?:mets|place|garde|affiche)[-\s]+les\s+(?:deux\s+)?(?:en\s+)?ecran\s+partage\b/.test(interviewText)
            || /\b(?:split the two interview speakers|show both interview speakers split screen)\b/.test(interviewText)) {
            return this.validateAndNormalize({ intent: 'edit', operation: 'interview_layout', constraints: { layout: 'split' }, confidence: 'HIGH', missingParameters: [] }, prompt);
        }
        if (/\b(?:mets|place|garde|affiche)\s+l.?intervieweur\s+dans\s+(?:une\s+)?(?:petite\s+fenetre|un\s+petit\s+cadre|un\s+coin)\b/.test(interviewText)) {
            return this.validateAndNormalize({ intent: 'edit', operation: 'interview_layout', constraints: { layout: 'pip', mainSpeaker: 'guest', smallSpeaker: 'interviewer' }, confidence: 'HIGH', missingParameters: [] }, prompt);
        }
        if (/\b(?:mets|affiche)\s+l.?invite\s+en\s+plein\s+ecran\b/.test(interviewText)) {
            if (selectedInterviewRange?.end > selectedInterviewRange?.start) {
                return this.validateAndNormalize({ intent: 'edit', operation: 'interview_layout', constraints: { layout: 'fullscreen', speaker: 'guest', scope: 'range', range: { start: selectedInterviewRange.start, end: selectedInterviewRange.end } }, confidence: 'HIGH', missingParameters: [] }, prompt);
            }
            if (/\b(?:toute\s+la\s+video|sur\s+toute\s+la\s+video)\b/.test(interviewText)) {
                return this.validateAndNormalize({ intent: 'edit', operation: 'interview_layout', constraints: { layout: 'fullscreen', speaker: 'guest', scope: 'whole' }, confidence: 'HIGH', missingParameters: [] }, prompt);
            }
            return { needs_clarification: true, confidence: 'LOW', originalPrompt: prompt,
                reason: 'Avant de recadrer l’invité, choisissez la portée.',
                questions: [{ parameter: 'scope', question: 'Sur quel passage ?', type: 'option', options: [
                    { label: 'Toute la vidéo', value: 'mets l’invité en plein écran sur toute la vidéo' },
                    { label: 'Annuler', value: 'annule' },
                ] }] };
        }

        // A filename lookup is a read-only Media Bin search, not an edit or a
        // frame scan. Resolve explicit name/filename requests locally so they
        // remain reliable even if the intent provider is unavailable.
        const assetNameSearch = this.tryUploadedAssetSearch(prompt);
        if (assetNameSearch) return this.validateAndNormalize(assetNameSearch, prompt);

        // A visual noun (guest, face) inside an edit instruction must not
        // steal a registered operation such as fullscreen or face blur.
        const visualCommand = resolveCommand(prompt);
        const visualTargetSearch = this.tryVisualTargetSearch(prompt);
        if (visualTargetSearch && !visualCommand?.match) return this.validateAndNormalize(visualTargetSearch, prompt);

        // Preserve separately stated actions instead of ranking the whole
        // sentence and silently discarding every command after the winner.
        const compound = this.tryCompoundRegistry(prompt);
        if (compound && !compound._deferToAI) {
            if (compound.needs_clarification) return compound;
            return this.validateAndNormalize(compound, prompt);
        }

        // Even if compound splitting yielded _deferToAI (e.g. subordinate clauses),
        // check whether the prompt as a whole matches an explicit registered command.
        // A sentence with a clause nothing understood must not run as just its
        // recognised part: skip the whole-sentence shortcuts and let the model
        // (or, offline, a clarification) handle the complete request.
        const reg = compound?._fallbackClarification ? null : this.tryRegistry(prompt);
        if (reg) {
            if (reg.needs_clarification) return reg;
            console.log('[IntentParser] Registry match:', reg.operation, `(confidence: ${reg._confidence})`);
            return this.validateAndNormalize(reg, prompt);
        }

        if (!compound?._deferToAI) {
            const localFirst = this.tryLocalFirst(prompt);
            if (localFirst) {
                console.log('[IntentParser] Local-first match (skipped API):', localFirst.operation);
                return this.validateAndNormalize(localFirst, prompt);
            }
        }

        try {
            console.log('[IntentParser] Attempting API parse...');
            const apiResult = await this.parseViaAPI(prompt, structuredContext, signal);
            if (apiResult) {
                const apiClarification = String(apiResult.reason || apiResult.message || '');
                const unavailable = apiResult.needs_clarification ? this._buildUnavailableResponse(apiResult, prompt) : null;
                if (unavailable) return unavailable;
                if (apiResult.needs_clarification && /not sure i understood|here are some things you can try/i.test(apiClarification)) {
                    return this._buildCommandSuggestions(prompt);
                }
                const apiOperation = apiResult.operation || apiResult.intent?.operation;
                console.log('[IntentParser] API parse successful:', apiOperation);
                if (!(negatesCameraEdit(prompt) && CAMERA_EDIT_OPERATIONS.has(apiOperation))) {
                    return this.validateAndNormalize(apiResult, prompt);
                }
                console.warn('[IntentParser] Ignoring camera-angle operation contradicted by the request.');
            }
        } catch (error) {
            if (signal && signal.aborted) throw error;
            console.warn('[IntentParser] API unavailable, using local parsers. Error:', error.message);
            EventBus.emit(EVENT_TYPES.AI_UNAVAILABLE, { error: error.message, prompt });
            if (compound?._fallbackClarification) return compound._fallbackClarification;

            const fallbackResult = FallbackParser.parse(prompt);
            if (fallbackResult && !(negatesCameraEdit(prompt) && CAMERA_EDIT_OPERATIONS.has(fallbackResult.action))) {
                console.log('[IntentParser] FallbackParser matched:', fallbackResult.action);
                return this.validateAndNormalize({
                    success: true,
                    intent: {
                        type: fallbackResult.type,
                        operation: fallbackResult.action,
                        ...fallbackResult,
                        parsedBy: 'fallback',
                        confidence: fallbackResult.confidence || 'medium'
                    }
                }, prompt);
            }
        }

        if (compound?._fallbackClarification) return compound._fallbackClarification;
        console.log('[IntentParser] Using enhanced localParse...');
        return this.localParse(prompt, ContextGenerator.getTimelineContext());
    }

    /**
     * Deterministic local-first parser for unambiguous single-operation commands.
     * Returns a result if the prompt clearly maps to one operation, null otherwise.
     * Runs BEFORE the API call to prevent conversation-history contamination.
     */
    /**
     * Build a context-aware chat reply for conversational/question prompts
     * without going through the edit pipeline or hitting the API.
     */
    static _buildQuestionResponse(prompt) {
        const lower = String(prompt || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const french = responseLanguageForMessage(prompt) === 'fr';
        const ctx = ContextGenerator.getStructuredContext();
        const { hasTranscript, transcriptSummary, contentType } = ctx?.MediaMetadata ?? {};
        const state = useTimelineStore.getState();
        const chapters = Array.isArray(ctx?.EditedVideoStructure) ? ctx.EditedVideoStructure : [];
        let timelineWords = Array.isArray(state.captions) ? state.captions
            .map(word => ({
                text: String(word?.word || word?.content || word?.text || '').trim(),
                start: Number(word?.start),
                end: Number(word?.end),
            }))
            .filter(word => word.text && Number.isFinite(word.start) && word.start >= 0)
            .sort((a, b) => a.start - b.start) : [];
        if (!timelineWords.length) {
            const basename = value => String(value || '').split(/[\\/]/).pop();
            const placements = Array.isArray(ctx?.TimelineState?.sourcePlacements) ? ctx.TimelineState.sourcePlacements : [];
            timelineWords = placements.flatMap(placement => {
                const sourceWords = state.transcripts?.[basename(placement.assetName)] || [];
                const sourceStart = Number(placement.sourceStart) || 0;
                const sourceEnd = Number(placement.sourceEnd);
                const timelineStart = Number(placement.timelineStart) || 0;
                const speed = Number(placement.speed) > 0 ? Number(placement.speed) : 1;
                return sourceWords.filter(word => Number(word?.start) >= sourceStart && Number(word?.end) <= sourceEnd)
                    .map(word => ({
                        text: String(word?.word || word?.content || word?.text || '').trim(),
                        start: timelineStart + (Number(word.start) - sourceStart) / speed,
                        end: timelineStart + (Number(word.end) - sourceStart) / speed,
                    }))
                    .filter(word => word.text && Number.isFinite(word.start) && word.start >= 0);
            }).sort((a, b) => a.start - b.start);
        }

        const timecode = seconds => {
            const value = Math.max(0, Math.floor(Number(seconds) || 0));
            const hours = Math.floor(value / 3600);
            const minutes = Math.floor((value % 3600) / 60);
            const secs = value % 60;
            return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
                : `${minutes}:${String(secs).padStart(2, '0')}`;
        };

        const asksStructure = /\b(chapters?|structure|outline|sections?|chapitres?|structure|plan|parties?)\b/.test(lower);
        if (asksStructure && chapters.length) {
            const lines = chapters.map(chapter => {
                const start = Number(chapter.start) || 0;
                const end = Number(chapter.end) || start;
                return `• ${timecode(start)}–${timecode(end)} — ${chapter.title}`;
            });
            return french
                ? `Voici la structure actuelle du montage :\n${lines.join('\n')}`
                : `Here’s the current edit structure:\n${lines.join('\n')}`;
        }
        if (asksStructure) {
            return french
                ? 'Aucun chapitre n’est encore défini sur la timeline. Demandez à ROKA de générer la structure du montage après l’analyse de la transcription.'
                : 'There are no chapter markers on this timeline yet. Ask ROKA to generate the edit structure after transcript analysis.';
        }

        // A question about a named subject should return grounded moments from
        // the complete edited timeline, not a summary excerpt from the first clip.
        const stopWords = new Set((french
            ? 'que quoi qui quel quelle quels quelles est sont dans pour avec sur cette video montage parle dit explique montre trouve moi quand ou comment pourquoi les des une un du de la le l et ou a au aux en ce cette ces il elle ils elles'.split(' ')
            : 'what which who whom whose where when how why does did is are was were the a an of in on for with about this that these those video edit talk says said explain show find me it they he she and or to from'.split(' ')));
        const queryTerms = lower.replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)
            .filter(term => term.length >= 3 && !stopWords.has(term));
        if (queryTerms.length && timelineWords.length && !/\b(summary|summarize|overview|recap|synopsis|résumé|resume|aperçu|apercu|structure|chapters?|chapitres?)\b/.test(lower)) {
            const matches = timelineWords.filter(word => {
                const normalized = word.text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
                return queryTerms.some(term => normalized.includes(term));
            });
            const hits = [];
            for (const match of matches) {
                if (!hits.length || match.start - hits[hits.length - 1].end > 8) hits.push({ start: match.start, end: match.end || match.start, text: match.text });
                else {
                    const hit = hits[hits.length - 1];
                    hit.end = match.end || match.start;
                    hit.text += ` ${match.text}`;
                }
            }
            if (hits.length) {
                const excerpts = hits.slice(0, 3).map(hit => {
                    const before = timelineWords.filter(word => word.start >= hit.start - 4 && word.start < hit.start).slice(-8).map(word => word.text);
                    const after = timelineWords.filter(word => word.start > hit.end && word.start <= hit.end + 5).slice(0, 10).map(word => word.text);
                    return `• ${timecode(hit.start)} — “${[...before, hit.text, ...after].join(' ').slice(0, 220)}”`;
                });
                return french
                    ? `J’ai trouvé ces passages dans le montage :\n${excerpts.join('\n')}`
                    : `I found these moments in the edit:\n${excerpts.join('\n')}`;
            }
            return french
                ? 'Je n’ai pas trouvé ce sujet dans les sous-titres actuels. Essayez un autre mot-clé ou ajoutez les sous-titres.'
                : 'I couldn’t find that topic in the current captions. Try another keyword or add captions first.';
        }

        const isAboutQuestion  = /\b(about|regarding|cover|topic|content|subject|sujet|contenu|parle|aborde)\b/.test(lower);
        const isSummaryRequest = /\b(summar|overview|recap|synopsis|brief|resume|apercu|fais-moi un resume)\b/.test(lower);
        const isTranscriptAsk  = /\b(transcript|transcription|words|said|dialogue|speech|spoken|transcription|mots|dit|dialogue|paroles)\b/.test(lower);

        if (isTranscriptAsk) {
            if (!hasTranscript)
                return french ? 'Il n’y a pas encore de transcription. Ajoutez les sous-titres pour que je puisse lire les dialogues.' : 'No transcript yet. Add captions first and I’ll be able to read the dialogue.';
            const preview = transcriptSummary?.slice(0, 400) ?? '';
            return french ? `Voici un extrait de ce qui est dit dans la vidéo :\n\n« ${preview}${preview.length >= 400 ? '…' : ''} »` : `Here’s an excerpt of what is said in the video:\n\n“${preview}${preview.length >= 400 ? '…' : ''}”`;
        }

        if (isAboutQuestion || isSummaryRequest) {
            if (!hasTranscript) {
                return contentType
                    ? (french
                        ? `Je vois une vidéo de type ${contentType.replace(/_/g, ' ')}, mais il n’y a pas encore de transcription. Ajoutez les sous-titres pour que je puisse résumer le contenu.`
                        : `I can see this is a ${contentType.replace(/_/g, ' ')} video, but I don't have a transcript yet. Run "add captions" and I'll be able to give you a full summary of the content.`)
                    : (french ? 'Je n’ai pas encore de transcription. Ajoutez les sous-titres pour que je puisse résumer la vidéo.' : 'I don’t have a transcript for this video yet. Run “add captions” and I can summarize it.');
            }
            const preview = transcriptSummary?.slice(0, 500) ?? '';
            const typeLine = contentType ? ` It looks like a **${contentType.replace(/_/g, ' ')}** format.` : '';
            const evenlySampled = timelineWords.length > 500
                ? Array.from({ length: 5 }, (_, index) => timelineWords[Math.round((timelineWords.length - 1) * index / 4)]).filter(Boolean).map(word => `${timecode(word.start)} ${word.text}`).join(' · ')
                : '';
            return french
                ? `D’après la transcription, la vidéo aborde ces sujets.${contentType ? ` Format : ${contentType.replace(/_/g, ' ')}.` : ''}\n\n${evenlySampled || `« ${preview}${preview.length >= 500 ? '…' : ''} »`}`
                : `Based on the transcript, the video covers these topics:${typeLine}\n\n${evenlySampled || `“${preview}${preview.length >= 500 ? '…' : ''}”`}`;
        }

        // Generic question fallback
        if (!hasTranscript) {
            return french ? 'J’ai besoin d’une transcription pour répondre. Ajoutez les sous-titres, puis je pourrai analyser le contenu.' : 'I need a transcript to answer that. Add captions first and I can analyse the content.';
        }
        return french ? `Voici un extrait de la transcription :\n\n« ${(transcriptSummary ?? '').slice(0, 400)} »` : `Here’s an excerpt of the transcript:\n\n“${(transcriptSummary ?? '').slice(0, 400)}”`;
    }

    /**
     * Resolve a prompt against CommandRegistry.
     *
     * Returns:
     *   null                       — no registry command matched; fall through
     *   { needs_clarification }    — matched, but too close to call on a
     *                                destructive command: ASK instead of acting
     *   { operation, constraints } — confident match, params extracted
     */
    static tryRegistry(prompt) {
        let resolved;
        try {
            // An explicit leading "Pro finish" names its command. The brief
            // after it may describe motion graphics or scenes, whose words
            // belong to other commands' phrases and must not take over.
            resolved = /^\s*pro finish\b/i.test(String(prompt || ''))
                ? resolveCommand(String(prompt).split(/[.:]/)[0])
                : resolveCommand(prompt);
        } catch (err) {
            console.warn('[IntentParser] registry resolve failed:', err.message);
            return null;
        }
        if (!resolved?.match) return null;

        // Declared but not yet executable — fall through to the legacy path
        // rather than routing to a handler that doesn't exist.
        if (resolved.match.unimplemented) {
            console.log(`[IntentParser] registry matched "${resolved.match.id}" but it has no executor yet — falling through`);
            return null;
        }

        // Ambiguity guard. Previously a near-tie silently executed the winner —
        // which is how a crop request became an irreversible 29-segment cut that
        // then reported "complete". Destructive + unclear now always asks.
        if (resolved.ambiguous) {
            const options = [resolved.match, ...resolved.alternatives].slice(0, 3);
            return {
                ...this.needsClarification(
                    `That could mean a few different things:\n` +
                    options.map(o => `  • ${o.label} — ${o.summary}`).join('\n') +
                    `\n\nWhich did you mean?`
                ),
                _registryOptions: options.map(o => ({ id: o.id, label: o.label })),
            };
        }

        const cmd = resolved.match;

        // A phrase match inside an instruction such as "do not add camera
        // angles" is not authorization to run the positive command. Let the
        // broader edit planner interpret the rest of the request instead.
        if (['apply_angle', 'macro_multicam'].includes(cmd.id) && negatesCameraEdit(prompt)) return null;

        // `executes` is the operation the pipeline actually runs. It lets a
        // registry id differ from the legacy operation name (e.g. split_by_speaker
        // → split_speakers) so the vocabulary can be reorganised without
        // rewriting the planner/compiler in the same change.
        const operation = cmd.executes || cmd.id;

        return {
            intent: 'edit',
            operation,
            targets: [],
            constraints: extractParams(cmd, prompt),
            // resolveCommand() reports 'high'/'low'; the pipeline compares
            // against 'HIGH'. Passing it through unchanged sent EVERY registry
            // command (silences, captions, split, speed, crop, LUT…) to an
            // empty "I need a few more details" clarification.
            confidence: String(resolved.confidence || '').toUpperCase() || 'LOW',
            _confidence: resolved.confidence,
            originalPrompt: prompt,
            _registry: true,
            _macro: cmd.macro ? expandMacro(cmd.id) : null,
        };
    }

    /** Resolve explicit conjunction-separated clauses as one atomic plan. */
    static tryCompoundRegistry(prompt) {
        const cleanPrompt = String(prompt || '').split(/\n\n(?:Editing style|Reference documents|Media attached|Reference media)/i, 1)[0].trim();
        const lowerPrompt = cleanPrompt.toLowerCase();
        // These creation intents are complete operations. Splitting a prompt
        // such as "create a video from the attached images and video clips"
        // at its final "and" breaks the registered phrase before the normal
        // registry pass can match it, then localParse can misroute it as
        // build_from_rushes.
        const wholeCommand = resolveCommand(cleanPrompt).match || resolveCommand(prompt).match;
        // These are complete operations that intentionally accept compound
        // details. Splitting a footage effect stack at "and" turns one stack
        // into separate clauses (and "film grain" alone is not a full intent),
        // which previously deferred the command to the legacy filter parser.
        if (['create_video_from_assets', 'create_video_from_script', 'apply_motion_effect_stack', 'apply_aesthetic_preset', 'apply_motion_expression', 'set_track_matte', 'set_vector_trim', 'set_layer_parent', 'repurpose_shorts', 'animate_automatically', 'add_motion_component'].includes(wholeCommand?.id)) return null;
        if ((lowerPrompt.includes('clean') || lowerPrompt.includes('remove silence'))
            && (lowerPrompt.includes('dynamic') || lowerPrompt.includes('zoom rhythm'))
            && !/\b(multicam|multi-cam|multi camera|multi-camera)\b/.test(lowerPrompt)) {
            return {
                intent: 'edit', operation: 'compound_clean_dynamic',
                parameters: zoomStyleParams(lowerPrompt),
                constraints: zoomStyleParams(lowerPrompt),
                confidence: 'HIGH', originalPrompt: prompt,
            };
        }
        // A prompt that IS one registered cleanup phrase ("clean and polish")
        // is a single command, even though it contains a conjunction.
        const wholePhrase = lowerPrompt.replace(/[\s.!?]+$/g, '');
        if ((NLP_MAP.cleanEdit || []).includes(wholePhrase)) return null;
        const firstClause = cleanPrompt.split(/[.!?\n]/, 1)[0].trim();
        const leadingCommand = firstClause ? resolveCommand(firstClause).match : null;
        // These commands intentionally bundle several visual/audio actions.
        // Their explanatory follow-up sentences are details for that bundle,
        // not separate tool requests. `sync_cutaways` is also kept intact:
        // splitting "sync the b-roll and number pops" at "and" would leave
        // the first clause as contextual-b-roll-only and discard number pops.
        if (leadingCommand?.macro || ['polish_short', 'apply_style_recipe', 'storyboard_video', 'sync_cutaways', 'repurpose_shorts', 'animate_automatically', 'add_motion_component'].includes(leadingCommand?.id)) return null;
        const clauses = cleanPrompt
            .split(/\s+(?:and then|then|and also|also|and|plus(?!\s+(?:de|d['’]|que|qu['’]|long|longue|longs|tard|tôt|vite|bas|haut)\b)|et puis|et aussi|et ensuite|puis|ensuite|et)\s+|\s*;\s*|,\s*(?=(?:please\s+)?(?:add|remove|delete|cut|trim|translate|denoise|normalize|normalise|enhance|make|create|generate|set|export|ajoute|ajouter|g[eé]n[eè]re|g[eé]n[eé]rer|cr[eé]e|cr[eé]er|mets|mettre|enl[eè]ve|enlever|supprime|supprimer|retire|retirer|coupe|couper|[eé]limine|[eé]liminer|traduis|traduire|nettoie|nettoyer)\b)/i)
            .map(part => part.trim().replace(/^[,.;\s]+|[,.;\s]+$/g, ''))
            .filter(Boolean);
        if (clauses.length < 2 || clauses.length > 6) {
            // If the user clearly asked for multiple actions but the local
            // splitter cannot safely identify their boundaries, let the AI
            // parser interpret the complete request instead of matching only
            // its first recognizable command.
            const compoundCue = /\b(?:and|then|also|plus|et|puis|ensuite|également|ainsi que|as well as|tout en|while)\b|;/i.test(cleanPrompt)
                || /,\s*(?=(?:please\s+)?(?:add|remove|delete|cut|trim|translate|create|generate|ajoute|ajouter|g[eé]n[eè]re|cr[eé]e|mets|enl[eè]ve|supprime|retire|coupe|nettoie)\b)/i.test(cleanPrompt);
            return compoundCue ? { _deferToAI: true } : null;
        }

        const commands = [];
        const requestCoverage = [];
        const ambiguousClauses = [];
        let unresolvedClause = false;
        for (const clause of clauses) {
            let resolved = resolveCommand(clause);
            // In a compound request, "translate them into Arabic" refers to
            // captions created or named earlier. Preserve that action and its
            // language even though the short clause omits the noun "captions".
            const translatedLanguage = extractCaptionTargetLanguage(clause);
            if ((!resolved?.match || resolved.match.unimplemented) && translatedLanguage
                && /\b(?:translate|translated|traduire|traduis|traduisez)\b/i.test(clause)
                && /\b(?:them|these|those|it|les|ceux|celles|ça|cela)\b/i.test(clause)) {
                resolved = { match: COMMAND_BY_ID.translate_captions, ambiguous: false, alternatives: [], confidence: 'high' };
            }
            if (resolved?.ambiguous) {
                const options = [resolved.match, ...resolved.alternatives].slice(0, 3);
                requestCoverage.push({ text: clause, status: 'ambiguous', candidates: options.map(option => option.id) });
                ambiguousClauses.push({ text: clause, labels: options.map(option => option.label) });
                continue;
            }
            if (!resolved?.match || resolved.match.unimplemented) {
                unresolvedClause = true;
                requestCoverage.push({ text: clause, status: 'not_understood', reason: 'No supported command matched this action.' });
                continue;
            }
            const command = resolved.match;
            const operation = command.executes || command.id;
            // Preserve repeated operations too: two caption/title/transition
            // requests can target different moments or carry different params.
            // A later planner may merge safe duplicates, but parsing must not
            // silently erase an explicit clause.
            const constraints = extractParams(command, clause);
            if (command.id === 'translate_captions' && translatedLanguage) constraints.targetLanguage = translatedLanguage;
            commands.push({
                operation,
                constraints,
                prompt: clause,
                confidence: resolved.confidence,
                macro: command.macro ? expandMacro(command.id) : null,
                destructive: !!command.destructive,
            });
            requestCoverage.push({ text: clause, status: 'understood', operation });
        }
        if (ambiguousClauses.length) {
            const french = responseLanguageForMessage(prompt) === 'fr';
            return {
                needs_clarification: true,
                confidence: 'LOW',
                reason: french
                    ? `J’ai trouvé plusieurs actions possibles dans ${ambiguousClauses.map(item => `« ${item.text} »`).join('; ')}.`
                    : `I found more than one possible action in ${ambiguousClauses.map(item => `"${item.text}"`).join('; ')}.`,
                requestCoverage,
                questions: ambiguousClauses.map((item, index) => ({
                    question: french ? `Que souhaitez-vous faire exactement pour « ${item.text} » ?` : `Which action did you mean for "${item.text}"? ${item.labels.join(' or ')}`,
                    parameter: `command_${index + 1}`,
                    type: 'text',
                })),
                originalPrompt: prompt,
            };
        }
        if (commands.length < 2 && !unresolvedClause) return { _deferToAI: true };
        if (unresolvedClause) {
            // A partial local read must not execute a subset and then tell the
            // user the rest was unsupported. Give the complete sentence to the
            // language model, which can resolve phrasing and clause boundaries.
            // If the model is unavailable, ask rather than run only the part
            // that was understood.
            const understood = requestCoverage.filter(item => item.status === 'understood').map(item => item.text);
            const notUnderstood = requestCoverage.filter(item => item.status !== 'understood').map(item => item.text);
            return {
                _deferToAI: true,
                _fallbackClarification: {
                    needs_clarification: true,
                    confidence: 'LOW',
                    reason: `I understood ${understood.length ? understood.join('; ') : 'none of the requested actions'}, but could not map ${notUnderstood.join('; ')} to a supported edit.`,
                    requestCoverage,
                    questions: [{
                        question: `I can identify: ${understood.join('; ') || 'no supported action'}. What should I do about: ${notUnderstood.join('; ')}?`,
                        parameter: 'unsupported_actions',
                        type: 'text',
                    }],
                    originalPrompt: prompt,
                },
            };
        }

        return {
            intent: 'edit',
            operation: 'multi_command',
            commands,
            requestCoverage,
            targets: [],
            constraints: {},
            confidence: 'HIGH',
            originalPrompt: prompt,
            _registry: true,
        };
    }

    /**
     * "remove silences and filler words (and repeated takes)" → one CLEAN_EDIT
     * plan with exactly the named actions. Null unless at least two clean-up
     * kinds are named and nothing asks for zoom/dynamic (compound_clean_dynamic).
     */
    static tryCombinedCleanup(prompt) {
        const lower = String(prompt || '').toLowerCase().trim();
        const has = (category) => NLP_MAP[category]?.some(phrase => lower.includes(phrase)) ?? false;
        const actions = [];
        if (has('silence') || /\bsilen(ce|ces|t)\b|\bpauses?\b|dead air/.test(lower)) actions.push('silence_removal');
        if (has('fillerWords') || /\bfillers?\b|\bums?\b|\buhs?\b/.test(lower)) actions.push('remove_filler_words');
        if (has('removeRepetition') || /\brep[eé]tit(ion|ions)?\b|\brepeat(s|ed)?\b|\bretakes?\b|\bre-takes?\b|false starts?/i.test(lower)) actions.push('remove_repetition');
        if (actions.length < 2) return null;
        if (/\b(dynamic|zoom|rhythm|engaging|multicam|angles?)\b/.test(lower)) return null;
        return {
            intent: 'long_form_build',
            operation: 'long_form_edit',
            parameters: {
                editMode: 'CLEAN_EDIT',
                actions,
                ...(parseSilenceMinDuration(prompt) != null ? { min_duration: parseSilenceMinDuration(prompt) } : {}),
                originalPrompt: prompt,
                reason: 'Combined clean-up request — only the named clean-up actions',
            },
            confidence: 'HIGH',
            missingParameters: [],
        };
    }

    /**
     * R124 — detect a detailed, multi-section creative brief that should
     * become ONE complete edit request, regardless of source-video duration,
     * never a single narrow
     * CommandRegistry match. See the call site in parse() for why this has
     * to run before tryRegistry at all, not just win a tie-break after it.
     *
     * Deliberately conservative on BOTH axes — length alone isn't enough (a
     * long rambling single-purpose request is still a single request), and
     * role-play language alone isn't enough (a short "act as my editor and
     * crop this" is still one short command) — so this only fires when a
     * genuinely long message ALSO carries the kind of role/production
     * language that marks a from-scratch creative brief rather than a
     * verbose way of asking for one thing.
     *
     * The caption-specific detail in such a brief is captured separately by
     * CaptionBriefParser, attached in validateAndNormalize() — this method
     * only has to recognize that the request AS A WHOLE is a full creative
     * build, not extract every individual instruction in it.
     */
    static tryCompleteCreativeBrief(prompt) {
        const text = String(prompt || '');
        if (text.length < 220) return null;

        // Explicit finish or style recipe commands carry their own dedicated
        // finishing pipelines (polish_short, apply_style_recipe). They must not
        // be intercepted as a generic long_form_edit build.
        if (/^(?:pro finish|polish (?:short|the short)|apply (?:the )?[\w\s-]+(?:style )?recipe)\b/i.test(text.trim())) {
            return null;
        }

        const lower = text.toLowerCase();
        const briefSignals = [
            'act as a senior', 'act as a professional', 'act as an experienced',
            'creative director', 'motion designer', 'visual storyteller',
            'professionally edited', 'production team', 'editing structure',
            'overall visual style', 'full creative edit', 'final objective',
            'complete, polished', 'dynamic creator edit',
            'visual direction', 'creator content', 'attention-grabbing hook',
            'high-retention', 'documentary-style', 'sophisticated motion',
        ];

        // Multi-domain creative prompt detection:
        // A multi-paragraph or multi-sentence prompt covering multiple editing
        // dimensions (hook, cuts/dead air, captions/typography, motion/graphics,
        // camera/zoom, sound design, grading, transitions, social destination)
        // is a complete creative brief, NOT a request for one isolated single atomic tool.
        const domainPatterns = [
            /\b(?:hook|opening hook|first \d+ seconds?)\b/i,
            /\b(?:tight cuts?|dead air|retention|eliminate dead air|cut out pauses|eliminate pauses)\b/i,
            /\b(?:captions?|subtitles?|kinetic typography|animated text|typography)\b/i,
            /\b(?:motion graphics?|callouts?|icons?|animated overlays?|motion design)\b/i,
            /\b(?:punch-in|zooms?|camera movement|reframing|kinetic camera)\b/i,
            /\b(?:sound design|whoosh(?:es)?|sfx|sound effects?|background music)\b/i,
            /\b(?:color grad(?:ing|e)|cinematic color|lut|lighting)\b/i,
            /\b(?:transitions?|seamless transitions?)\b/i,
            /\b(?:vertical reel|reel|tiktok|youtube shorts?|shorts?)\b/i,
        ];
        const matchedDomains = domainPatterns.filter(re => re.test(lower)).length;

        const isBrief = briefSignals.some(s => lower.includes(s)) || matchedDomains >= 3;
        if (!isBrief) return null;

        return {
            intent: 'long_form_build',
            operation: 'long_form_edit',
            parameters: {
                editMode: 'FULL_BUILD',
                reason: 'Complete creative brief — full ContentAnalyzer-driven edit rather than one isolated command',
            },
            confidence: 'HIGH',
            missingParameters: [],
        };
    }

    /**
     * "What's the clip where the guest says she's from Sierra Leone?" is a
     * search of the transcripts, not an edit. Sent to the server it came back
     * as "could not safely map it to an available editing action".
     */
    static trySpokenMomentQuestion(prompt) {
        if (!isSpokenMomentQuestion(prompt)) return null;
        const state = useTimelineStore.getState();
        const phrase = extractSpokenPhrase(prompt);
        const search = findSpokenMoments({
            phrase,
            placements: buildTimelineSourceMap(state.tracks, state.assets),
            assets: state.assets,
            transcriptsByAsset: state.transcriptsByAsset,
            transcripts: state.transcripts,
        });
        return {
            intent: 'chat', operation: 'chat', confidence: 'HIGH', missingParameters: [],
            message: formatSpokenMomentsAnswer({ phrase, ...search }, { french: responseLanguageForMessage(prompt) === 'fr' }),
        };
    }

    static tryLocalFirst(prompt) {
        const lower = prompt.toLowerCase().trim();
        const matches = (category) =>
            NLP_MAP[category]?.some(phrase => lower === phrase || lower.startsWith(phrase + ' ') || lower.endsWith(' ' + phrase) || lower.includes(' ' + phrase + ' ')) ?? false;

        // Named commercial songs may need rights for the intended platform.
        // Route this as guidance before edit parsing so ROKA never silently
        // substitutes or implies that a copyrighted recording is cleared.
        const asksForNamedSong = /\b(?:add|use|play|put|set|ajoute|mets|utilise|joue)\b/i.test(prompt)
            && (/\bby\s+[\p{L}]/iu.test(prompt)
                || /["“”'][^"“”']{2,}["“”']/u.test(prompt)
                || /\b(?:song|track|chanson|titre)\s+(?:called\s+|named\s+)?[\p{L}\d][\p{L}\d'’ -]{2,}/iu.test(prompt));
        if (asksForNamedSong) {
            const french = /\b(?:ajoute|mets|utilise|joue|chanson|musique|titre)\b/i.test(prompt);
            return {
                intent: 'chat', operation: 'chat', confidence: 'HIGH', missingParameters: [],
                message: french
                    ? 'Cette chanson peut être protégée et son usage dépend des droits et des règles de la plateforme. Je peux chercher une piste libre de droits parmi vos assets audio, ou utiliser un fichier que vous avez le droit d’utiliser. Quelle ambiance souhaitez-vous garder ?'
                    : 'That song may be copyrighted, and using it depends on your rights and the platform’s music rules. I can look for a royalty-free track in your audio assets, or use a file you have rights to. What mood should the replacement have?',
            };
        }

        // ── Conversational questions — catch BEFORE the API so they never spin up
        // the edit pipeline. The API frequently misclassifies "what is the video about"
        // and similar questions as edit intents.
        // Exclude phrases that overlap with real edit commands (analyze, extract, etc.).
        if (
            matches('conversational') &&
            !matches('autoCaptions') && !matches('analyze') &&
            !matches('extractHighlights') && !matches('silence') &&
            !matches('fillerWords') && !matches('buildFromRushes')
        ) {
            return {
                intent: 'chat',
                operation: 'chat',
                message: this._buildQuestionResponse(prompt),
                confidence: 'HIGH',
                missingParameters: [],
            };
        }

        // Translation changes existing caption text; it must be detected before
        // the broader captions/transcription matcher below. Otherwise a short
        // selected caption can be sent through the transcript generation path.
        const translationTarget = extractCaptionTargetLanguage(prompt);
        const asksToTranslateCaptions = translationTarget &&
            /\b(?:translate|translation|translated|traduire|traduis|traduction|traduit)\b/i.test(lower) &&
            (/\b(?:captions?|subtitles?|sous[- ]?titres?)\b/i.test(lower) || /\b(?:this|that|selected|current)\s+(?:caption|subtitle)\b/i.test(lower) || /\b(?:ce|cette|ces)\s+(?:sous[- ]?titre|caption)\b/i.test(lower));
        if (asksToTranslateCaptions) {
            return {
                intent: 'edit', operation: 'translate_captions',
                constraints: { target_language: translationTarget },
                confidence: 'HIGH', missingParameters: [], originalPrompt: prompt,
            };
        }

        // ── Caption / transcription (highest priority — most misclassified) ──
        if (matches('autoCaptions')) {
            const timeline = ContextGenerator.getTimelineContext();
            const selectedRange = timeline.selectedTimelineRange;
            const wantsFull = /\b(all|entire|whole|full video|whole timeline)\b/.test(lower);
            const wantsClip = /\b(this|that|selected|current|specific)\s+(?:video\s+)?clip\b/.test(lower);
            const params = {};
            const targetLanguage = extractCaptionTargetLanguage(prompt);
            if (targetLanguage) {
                params.targetLanguage = targetLanguage;
                // "in English" describes the desired subtitle output, not the
                // language to force on speech recognition.
                params.language = 'auto';
            }
            if (!wantsFull && selectedRange?.end > selectedRange?.start) {
                params.scope = 'range';
                params.range_start = selectedRange.start;
                params.range_end = selectedRange.end;
            } else if (!wantsFull && wantsClip && timeline.activeClipId) {
                params.scope = 'clip';
                params.clip_id = timeline.activeClipId;
            }
            return {
                intent: 'edit',
                operation: 'auto_captions',
                constraints: params,
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Undo / Redo (always deterministic) ──
        if (matches('undo')) return { intent: 'undo', operation: 'undo_action', parameters: {}, confidence: 'HIGH', missingParameters: [] };
        if (matches('redo')) return { intent: 'redo', operation: 'redo_action', parameters: {}, confidence: 'HIGH', missingParameters: [] };

        // ── Silence removal (unambiguous verb + object) ──
        if (lower.match(/^(remove|cut|delete|trim)\s+(silence|silences|dead\s*air|pauses|quiet\s*parts|gaps)$/)) {
            return { intent: 'edit', operation: 'silence_removal', parameters: { threshold: '-30dB', ...(parseSilenceMinDuration(prompt) != null ? { min_duration: parseSilenceMinDuration(prompt) } : {}) }, confidence: 'HIGH', missingParameters: [] };
        }

        // ── French: silence / low-audio removal ──
        // Covers "retire les parties où le son est trop bas", "supprimer les silences",
        // "enlever les pauses", "son trop bas", etc.
        if (
            /\b(supprim|retir|enlev|couper?)\b.*\b(silences?|pauses?|parties?\s+silencieuses?)\b/.test(lower) ||
            /\b(son|audio|volume)\s+trop\s+bas\b/.test(lower) ||
            /\bparties?\s+(où\s+le\s+son|silencieuses?)\b/.test(lower) ||
            matches('silence')
        ) {
            // Use a slightly higher threshold (-20dB) for "son trop bas" (quiet speech)
            // vs strict silence (-30dB) to catch more borderline quiet segments.
            // NOTE: must use `constraints` (not `parameters`) — validateAndNormalize reads constraints.
            const isQuietSpeech = /\b(trop\s+bas|quiet|low)\b/.test(lower);
            const minDuration = parseSilenceMinDuration(prompt);
            return {
                intent: 'edit',
                operation: 'silence_removal',
                constraints: { threshold: isQuietSpeech ? '-20dB' : '-30dB', ...(minDuration != null ? { min_duration: minDuration } : {}) },
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Filler words (unambiguous) ──
        if (lower.match(/^(remove|cut|delete)\s+(filler|filler\s*words?|ums?|uhs?|hesitations?)$/)) {
            return { intent: 'edit', operation: 'remove_filler_words', parameters: {}, confidence: 'HIGH', missingParameters: [] };
        }

        // ── Combined cleanup: "remove silences and filler words" ────────────────
        // ROOT CAUSE FIX: this exact phrase is the suggestion chip text emitted by
        // SuggestionEngine.js ("Remove silences and filler words"), but it matched
        // none of the atomic ^...$ -anchored regexes above (they require the WHOLE
        // prompt to be just "remove silences" or just "remove filler words") and it
        // doesn't contain "dynamic", so the compound_clean_dynamic guard below never
        // caught it either. It fell all the way through to parseViaAPI() (GPT-4o),
        // which — per the mis-routing pattern already documented elsewhere in this
        // file (see the removeRepetition/removeSpeaker comments on conversation-
        // history contamination) — would infer the broader "clean + dynamic" bundle
        // and return compound_clean_dynamic, silently adding rhythm_zoom that was
        // never requested. Caught here deterministically, before the API ever sees
        // it, and routed to the same CLEAN_EDIT plan the "clean it up" phrasing
        // uses — which only ever emits silence_removal + remove_filler_words steps
        // (see EditPlanner.planLongFormEdit) and never rhythm_zoom.
        {
            const hasSilenceToken = matches('silence');
            const hasFillerToken  = matches('fillerWords');
            const hasDynamicWord  = /\b(dynamic|zoom\s*rhythm|make\s+it\s+(more\s+)?engaging)\b/.test(lower);
            if (hasSilenceToken && hasFillerToken && !hasDynamicWord) {
                return {
                    intent: 'long_form_build',
                    operation: 'long_form_edit',
                    parameters: {
                        editMode: 'CLEAN_EDIT',
                        actions: ['silence_removal', 'remove_filler_words'],
                        ...(parseSilenceMinDuration(prompt) != null ? { min_duration: parseSilenceMinDuration(prompt) } : {}),
                        originalPrompt: prompt,
                        reason: 'Combined "remove silences and filler words" request — cleanup only, no rhythm',
                    },
                    confidence: 'HIGH',
                    missingParameters: []
                };
            }
        }

        // ── Split-speakers compound: "split speakers and add multicam" ──────────
        // Must run before the virtualMulticam / rhythmZoom blocks so "multicam" in
        // "split speakers and add multicam" doesn't get swallowed by rhythmZoom.
        // ─────────────────────────────────────────────────────────────────────────
        const hasSplitSpeakersToken = matches('splitSpeakers') || /\b(split\s+speakers?|separate\s+speakers?|diarize|decoupe\s+par\s+locuteur|separe\s+les\s+intervenants)\b/.test(lower);
        const hasMulticamSignal = !negatesCameraEdit(lower) && (matches('virtualMulticam') || /\b(add\s+(virtual\s+)?multi[\s-]?cam(era)?|add\s+multicam)\b/.test(lower));

        // Explicit layouts for two people in one recorded shot. These remain
        // separate from camera switching: a split/PiP is a composition choice,
        // while multicam chooses whose full-frame close-up is active.
        if (/\b(split\s+(?:screen\s+)?(?:the\s+)?(?:two\s+)?(?:interview\s+)?speakers?|(?:interview\s+)?speakers?\s+split\s+screen|show\s+both\s+interview\s+speakers\s+split|mets\s+les\s+en\s+ecran\s+partage|mets\s+les\s+deux\s+en\s+ecran\s+partage)\b/.test(lower)) {
            return { intent: 'edit', operation: 'interview_layout', parameters: { layout: 'split' }, confidence: 'HIGH', missingParameters: [] };
        }
        if (/\b(?:mets|place|garde|affiche)\s+l.?intervieweur\s+dans\s+(?:une\s+)?(?:petite\s+fenetre|un\s+petit\s+cadre|un\s+coin)\b/.test(lower)) {
            return { intent: 'edit', operation: 'interview_layout', parameters: { layout: 'pip', mainSpeaker: 'guest', smallSpeaker: 'interviewer' }, confidence: 'HIGH', missingParameters: [] };
        }
        if (/\b(?:guest|speaker)\s+(?:in\s+)?(?:picture\s+in\s+picture|pip|a\s+small\s+window|a\s+corner)\b/.test(lower)
            || /\b(?:keep|put|show)\s+the\s+guest\s+in\s+(?:a\s+)?(?:small\s+window|corner)\b/.test(lower)) {
            return { intent: 'edit', operation: 'interview_layout', parameters: { layout: 'pip', mainSpeaker: 'interviewer', smallSpeaker: 'guest' }, confidence: 'HIGH', missingParameters: [] };
        }
        if (/\b(?:mets\s+l.?invite\s+en\s+plein\s+ecran|affiche\s+l.?invite\s+en\s+plein\s+ecran|show\s+each\s+speaker\s+full\s+screen|full\s+screen\s+speaker\s+framing|show\s+the\s+interview\s+speaker\s+full\s+screen)\b/.test(lower)) {
            const selectedRange = ContextGenerator.getTimelineContext()?.selectedTimelineRange;
            if (selectedRange?.end > selectedRange?.start) {
                return { intent: 'edit', operation: 'interview_layout', parameters: { layout: 'fullscreen', speaker: 'guest', scope: 'range', range: { start: selectedRange.start, end: selectedRange.end } }, confidence: 'HIGH', missingParameters: [] };
            }
            if (/\b(?:toute\s+la\s+video|sur\s+toute\s+la\s+video|whole\s+video|entire\s+video)\b/.test(lower)) {
                return { intent: 'edit', operation: 'interview_layout', parameters: { layout: 'fullscreen', speaker: 'guest', scope: 'whole' }, confidence: 'HIGH', missingParameters: [] };
            }
            return {
                needs_clarification: true,
                confidence: 'LOW',
                reason: 'Avant de recadrer l’invité, choisissez la portée.',
                originalPrompt: prompt,
                questions: [{ parameter: 'scope', question: 'Sur quel passage ?', type: 'option', options: [
                    { label: 'Toute la vidéo', value: 'mets l’invité en plein écran sur toute la vidéo' },
                    { label: 'Annuler', value: 'annule' },
                ] }],
            };
        }
        if (/\b(?:show\s+each\s+speaker\s+full\s+screen|full\s+screen\s+speaker\s+framing|show\s+the\s+interview\s+speaker\s+full\s+screen)\b/.test(lower)) {
            return { intent: 'edit', operation: 'interview_layout', parameters: { layout: 'fullscreen', speaker: 'guest', scope: 'whole' }, confidence: 'HIGH', missingParameters: [] };
        }

        if (hasSplitSpeakersToken && hasMulticamSignal) {
            return {
                intent: 'edit',
                operation: 'compound_split_speakers_virtual_multicam',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        if (hasSplitSpeakersToken) {
            return {
                intent: 'edit',
                operation: 'split_speakers',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Virtual multicam — MUST be checked before the compound clean+dynamic
        // block below, because "multicam" appears in the hasDynamicToken regex
        // and would otherwise hijack "clean + virtual multicam" → compound_clean_dynamic.
        // ─────────────────────────────────────────────────────────────────────────
        const hasVirtualMulticamToken = matches('virtualMulticam') && !negatesCameraEdit(lower);
        const hasCleanToken = /\b(clean|remove\s+silence|filler)\b/.test(lower);

        // "clean the clips and add a virtual multicam feel" → silence_removal → virtual_multicam
        if (hasCleanToken && hasVirtualMulticamToken) {
            return {
                intent: 'edit',
                operation: 'compound_clean_virtual_multicam',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // Pure virtual multicam (no clean prefix)
        if (hasVirtualMulticamToken) {
            return {
                intent: 'edit',
                operation: 'virtual_multicam',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Compound: "clean AND dynamic" (rhythm zoom) ───────────────────────
        // Multicam vocabulary is intentionally excluded — it routes to virtualMulticam.
        const hasDynamicToken = /\b(dynamic|zoom\s*rhythm|make\s+it\s+(more\s+)?engaging)\b/.test(lower);
        if (hasCleanToken && hasDynamicToken) {
            return {
                intent: 'edit',
                operation: 'compound_clean_dynamic',
                parameters: zoomStyleParams(lower),
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Rhythm zoom / push-ins (explicit dynamic commands only) ──────────
        // One uncut clip works too: it is split into virtual shots, nothing is
        // cut (rhythmShots.js). It used to switch to compound_clean_dynamic,
        // so "rhythm zoom" on one clip also removed the silences.
        if (matches('rhythmZoom')) {
            return {
                intent: 'edit',
                operation: 'rhythm_zoom',
                parameters: zoomStyleParams(lower),
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Generic clip cleaning (clean it up / clean this clip / etc.) ──────
        if (matches('cleanEdit')) {
            return {
                intent: 'long_form_build',
                operation: 'long_form_edit',
                parameters: {
                    editMode: 'CLEAN_EDIT',
                    actions: ['silence_removal', 'remove_filler_words', 'remove_repetition', 'enhance_audio'],
                    reason: 'Generic "clean" command: silences, filler words, repeated takes and voice enhancement',
                },
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Organize / arrange clips onto the timeline ────────────────────────
        if (matches('organizeClips')) {
            return {
                intent: 'edit',
                operation: 'organize_clips',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Remove repetition — must be deterministic to avoid conversation-history
        // contamination (GPT-4o can mis-map "remove repetition" → silence_removal when
        // prior turns involved silence operations).
        if (matches('removeRepetition')) {
            return {
                intent: 'edit',
                operation: 'remove_repetition',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        // ── Remove speaker — "remove the interviewer / guest / host" ─────────
        // Deterministic: caught before API to prevent mis-routing. Role is resolved
        // from speakerMap at execution time (interviewer → SPEAKER_00 or SPEAKER_01).
        const keepGuestOnly = /\bkeep\s+(?:only\s+)?(?:the\s+)?guest(?:'s)?\s+answers?\b/i.test(lower)
            || /\bkeep\s+only\s+answers?\s+from\s+the\s+guest\b/i.test(lower)
            || /\b(?:remove|cut)\s+the\s+questions?\s+but\s+keep\s+the\s+answers?\b/i.test(lower)
            || /\b(?:garde|gardez)\s+seulement\s+les\s+reponses\s+de\s+l.?invite\b/i.test(lower.normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
        if (keepGuestOnly || matches('removeSpeaker')) {
            const roleMatch = lower.match(/\b(interview(?:er|ee)?|host|guest|speaker\s*\d*)\b/i);
            const rawRole   = (roleMatch?.[1] || '').toLowerCase();
            const role      = keepGuestOnly ? 'interviewer'
                            : rawRole.startsWith('interview') ? 'interviewer'
                            : rawRole === 'host'              ? 'interviewer'
                            : rawRole === 'guest'             ? 'guest'
                            : null;
            return {
                intent: 'edit',
                operation: 'remove_speaker',
                parameters: { role: role || 'unknown', ...(keepGuestOnly ? { keepRoleOnly: 'guest', requireRoleMatch: true } : {}) },
                confidence: 'HIGH',
                missingParameters: role ? [] : ['role'],
            };
        }

        // Confirm interview names once, then retain them against the stable
        // project role so all source clips and generated cards use the same name.
        const roleNameMatch = (role) => {
            const escaped = role === 'interviewer' ? 'interviewer|host|intervieweur|intervieweuse' : 'guest|invitee?';
            const match = lower.match(new RegExp(`\\b(?:${escaped})\\s*(?:is|est|=|:|named|s appelle)\\s*([^,;\\n]+)`, 'iu'));
            return match?.[1]?.trim().split(/\s+(?:and|et)\s+(?=(?:(?:the|le)\s+|l[’']\s*)?(?:guest|interviewer|host|invite|intervieweur|intervieweuse)\b)/i)[0].trim() || null;
        };
        const interviewerName = roleNameMatch('interviewer');
        const guestName = roleNameMatch('guest');
        if (interviewerName && guestName) {
            return {
                intent: 'edit',
                operation: 'set_speaker_identity',
                parameters: { identities: { interviewer: interviewerName, guest: guestName } },
                confidence: 'HIGH',
                missingParameters: [],
            };
        }

        // ── Semantic cut — "remove the part where I hesitate / mention X" ───
        // Cannot be fully resolved locally (needs word timestamps from GPT-4o).
        // We still catch it here to set operation correctly; GPT-4o in EditPlanner
        // resolves the exact start/end from SpeakerWordTimestamps in context.
        if (matches('semanticCut')) {
            return {
                intent: 'edit',
                operation: 'semantic_cut',
                parameters: { description: lower },
                confidence: 'HIGH',
                missingParameters: [],
            };
        }

        return null; // let the API handle it
    }

    static tryApplyTargetRanges(prompt) {
        const text = String(prompt || '').toLowerCase().trim();
        const findings = useTimelineStore.getState().targetFindings || [];
        if (findings.length === 0) return null;
        const broll = /\b(b-?roll|cutaway|plan de coupe)\b/.test(text) && /\b(add|place|insert|put|apply|ajoute|place|insere)\b/.test(text);
        const cut = /\b(cut|remove|delete|drop|supprime|retire|coupe)\b/.test(text);
        const confirmsTargetList = /\b(these|those|them|matches|findings|detected|results|all of them|oui|yes|do it|go ahead)\b/.test(text);
        if (!confirmsTargetList || (!broll && !cut)) return null;
        return {
            intent: 'edit', operation: 'apply_target_ranges',
            constraints: { operation: broll ? 'broll' : 'cut', confirmed: true },
            confidence: 'HIGH', missingParameters: [],
        };
    }

    static tryVisualTargetSearch(prompt) {
        const text = String(prompt || '').trim();
        const lower = text.toLowerCase();
        const locatorPrefix = /^(?:please\s+)?(?:find|locate|show|identify|detect|search for)\b/i;
        const explicitAssetTarget = /^(?:(?:please\s+)?(?:find|locate|show(?:\s+me)?|identify|detect|search(?:\s+the\s+media\s+bin\s+)?for)|(?:trouve|chercher|recherche|recherchez|montre(?:-moi)?|affiche|identifie))\s+(?:(?:the|a|an|any|all|which|what|le|la|les|un|une|des|quel|quelle|quels|quelles)\s+)?(?:(?:uploaded|media bin|project|téléchargé|importe|importé)\s+)?(?:assets?|files?|clips?|videos?|footage|images?|photos?|fichiers?|clips?|vidéos?|images?|photos?)\s+(?:(?:that|which|qui|que)\s+)?(?:contains?|contain|shows?|show|has|have|features?|featuring|with|of|contient|contiennent|montre|montrant|présente|présentant|avec|de)\s+(.+?)\s*[?.!]*$/i;
        const mediaBinTarget = /^(?:please\s+)?(?:search|look)\s+(?:the\s+)?media\s+bin\s+for\s+(.+?)\s*[?.!]*$|^(?:cherche|recherche|recherchez|trouve)\s+(?:dans\s+)?(?:le\s+)?(?:media\s+bin|bac\s+media)\s+(?:pour|le|la)?\s*(.+?)\s*[?.!]*$/i;
        const whenPattern = /^(?:when|where)\s+(?:does|do|is|are)\s+(.+?)\s+(?:appear|visible|shown|on screen|in frame)\b/i;
        const actionTargetPattern = /\b(?:part|parts|moment|moments|scene|scenes|time|times)\s+(?:where|when)\s+(.+?)\s+(?:appears?|is visible|shows? up|is on screen)\b/i;
        const whenMatch = lower.match(whenPattern);
        const actionMatch = lower.match(actionTargetPattern);
        const assetMatch = text.match(explicitAssetTarget);
        const mediaBinMatch = text.match(mediaBinTarget);
        if (!locatorPrefix.test(text) && !whenMatch && !actionMatch && !assetMatch && !mediaBinMatch) return null;

        let query = assetMatch?.[1] || mediaBinMatch?.[1] || mediaBinMatch?.[2] || whenMatch?.[1] || actionMatch?.[1] || text.replace(locatorPrefix, '');
        query = query
            .replace(/^(?:(?:me|which|what)\s+)?(?:(?:the|a|an|uploaded|media bin|project)\s+)*(?:assets?|files?|clips?|videos?|footage|images?|photos?)\s+(?:where|when|that|which)\s+/i, '')
            .replace(/^(?:the|a|an|uploaded|media bin|project)\s+/i, '')
            .replace(/^(?:all|every|each)\s+(?:(?:time|moment|scene|frame|instance)s?\s+(?:where|when)\s+)?/i, '')
            .replace(/^(?:the\s+)?(?:moments?|times?|scenes?|frames?|instances?)\s+(?:where|when)\s+/i, '')
            .replace(/^(?:a|an|the)\s+/i, '')
            .replace(/\s+(?:in|throughout)\s+(?:the\s+)?(?:video|clip|footage)\s*\??$/i, '')
            .replace(/\s+(?:appears?|is visible|shows? up|is on screen|in frame)\s*\??$/i, '')
            .trim();
        if (!query || query.length < 2) return null;

        const timeline = ContextGenerator.getTimelineContext();
        const active = timeline.clips.find(c => c.id === timeline.activeClipId);
        const explicitlyScopedToActiveAsset = /\b(?:this|that|selected|current)\s+(?:video\s+)?(?:clip|asset)\b/i.test(text);
        return {
            intent: 'edit', operation: 'locate_visual_targets',
            constraints: { query, ...(explicitlyScopedToActiveAsset && active?.assetId ? { asset_id: active.assetId } : {}) },
            confidence: 'HIGH', missingParameters: [],
        };
    }

    static tryUploadedAssetSearch(prompt) {
        const text = String(prompt || '').trim();
        const patterns = [
            /^(?:please\s+)?(?:find|search\s+for|locate|show(?:\s+me)?|identify)\s+(?:(?:the|an?|all|any)\s+)?(?:uploaded\s+)?(?:media\s+)?(?:assets?|files?|clips?|videos?|images?|photos?)\s+(?:named|called|with\s+(?:the\s+)?(?:file\s+)?name|whose\s+(?:file\s+)?name\s+is)\s+(.+?)\s*[?.!]*$/i,
            /^(?:which|what)\s+(?:uploaded\s+)?(?:media\s+)?(?:assets?|files?|clips?|videos?|images?|photos?)\s+(?:is|are)\s+(?:named|called)\s+(.+?)\s*[?.!]*$/i,
            /^(?:trouve|cherche|recherche|recherchez|affiche|identifie)\s+(?:(?:le|la|les|un|une|des)\s+)?(?:fichier|asset|clip|vidéo|image|photo)s?\s+(?:nommé|nommée|nommés|nommées|appelé|appelée|appelés|appelées)\s+(.+?)\s*[?.!]*$/i,
            /^(?:search|look)\s+(?:the\s+)?(?:media\s+bin|uploaded\s+assets?|project\s+assets?)\s+by\s+name\s+(?:for\s+)?(.+?)\s*[?.!]*$/i,
        ];
        let query = '';
        for (const pattern of patterns) {
            const match = text.match(pattern);
            if (match?.[1]) { query = match[1].trim(); break; }
        }
        if (!query) return null;
        query = query.replace(/^["'`]+|["'`]+$/g, '').trim();
        if (query.length < 2) return null;
        return {
            intent: 'edit', operation: 'search_uploaded_assets',
            constraints: { query },
            confidence: 'HIGH', missingParameters: [],
        };
    }

    static async parseViaAPI(prompt, context, signal) {
        const controller = new AbortController();
        // Default timeout — must be long enough for Whisper + GPT on a 30-min video.
        // Previous value (30s) was too short: heavy jobs like caption/filler-detect
        // take 60-120s on large files, causing TIMEOUT → invalid-transition spam.
        const DEFAULT_TIMEOUT_MS = 180000; // 3 minutes
        const timeoutId = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
        if (signal) signal.addEventListener('abort', () => controller.abort());

        // Build conversation history from the AI log so the model understands
        // prior exchanges in the same session. We include the last 10 entries
        // (5 turns) of user ↔ assistant pairs — excluding step/warning noise.
        const conversationHistory = (() => {
            const logs = useAIStore.getState().logs;
            const relevant = logs.filter(l =>
                (l.type === 'info' && l.message?.startsWith('You: ')) ||
                l.type === 'assistant' ||
                l.type === 'command_suggestions' ||
                l.type === 'success'
            );
            // Drop the last entry if it IS the current prompt (just added before this call)
            const withoutCurrent = relevant.length > 0 &&
                relevant[relevant.length - 1].message === `You: ${prompt}`
                    ? relevant.slice(0, -1)
                    : relevant;
            return withoutCurrent.slice(-10).map(l => ({
                role: (l.type === 'info') ? 'user' : 'assistant',
                content: (l.type === 'info') ? l.message.replace(/^You:\s*/, '') : l.message
            }));
        })();

        try {
            // FIX: was fetch('/api/ai/parse-intent', ...) — no auth → 401 in production
            const response = await authFetch('/api/ai/parse-intent', {
                method: 'POST',
                // Keep ROKA in the user's language on every surface, not only
                // the mobile chat. The server adds this rule when the flag is true.
                body: JSON.stringify({
                    prompt, context, conversationHistory,
                    responseLanguage: responseLanguageForMessage(prompt),
                }),
                signal: controller.signal
            });
            clearTimeout(timeoutId);
            if (!response.ok) return null;
            const result = await response.json();

            if (result.intent === 'clarification_required') {
                return {
                    needs_clarification: true,
                    reason: result.message,
                    intent: null,
                    operation: null,
                    targets: [],
                    constraints: {},
                    intentDraft: result.intentDraft || null,
                    originalPrompt: prompt
                };
            }
            return result;
        } catch (error) {
            clearTimeout(timeoutId);
            throw error;
        }
    }

    static localParse(prompt, context) {
        const lower = prompt.toLowerCase().trim();
        const clips = context?.clips || [];
        const activeClip = clips.find(c => c.isActive);
        
        const matches = (category) =>
            NLP_MAP[category]?.some(phrase => lower.includes(phrase)) ?? false;

        const translationTarget = extractCaptionTargetLanguage(prompt);
        if (translationTarget && /\b(?:translate|translation|translated|traduire|traduis|traduction|traduit)\b/i.test(lower)
            && (/\b(?:captions?|subtitles?|sous[- ]?titres?)\b/i.test(lower) || /\b(?:this|that|selected|current)\s+(?:caption|subtitle)\b/i.test(lower))) {
            return this.createIntent(INTENT_TYPES.EDIT, 'translate_captions', {
                constraints: { target_language: translationTarget },
            });
        }

        // ── Caption / transcription — highest priority in localParse too.
        // tryLocalFirst handles the direct case; this covers re-parses that come
        // through resumeJob (where the prompt is a combined string like
        // "generate the transcript. Clarification answers: {...}").
        if (matches('autoCaptions')) {
            const targetLanguage = extractCaptionTargetLanguage(prompt);
            return this.createIntent(INTENT_TYPES.EDIT, 'auto_captions', {
                constraints: targetLanguage ? { language: 'auto', targetLanguage } : {},
            });
        }

        // Pure conversational questions → route directly to CHAT, never spin up the pipeline.
        if (matches('conversational') && !matches('extractHighlights') && !matches('silence')
            && !matches('fillerWords') && !matches('analyze') && !matches('buildFromRushes')) {
            return { ...this.createIntent(INTENT_TYPES.CHAT, OPERATIONS.CHAT, {}), message: null };
        }

        // Repurpose long video into shorts / social clips (Shorts tab — main edit untouched)
        // Plural only: "make it short" / "create a short intro" are trims, and
        // "make a short" / "make a reel" create one sidecar short in the Shorts tab.
        const isShortsRepurpose = (/\b(repurpos\w*|recycle\w*|decoupe)\b/i.test(lower)
            && /\b(shorts?|reels?|tiktok|socials?)\b/i.test(lower))
            || /\b(make|create|generate|turn (?:it |this )?into|cut (?:it |this )?into|fais des?)\s+(?:\d+\s+|some\s+|a few\s+|several\s+|three\s+|two\s+)?(?:shorts|reels|short videos|short clips|clips for (?:tiktok|socials?))\b/i.test(lower);

        if (isShortsRepurpose) {
            const countMatch = lower.match(/\b(\d+)\s+(?:shorts?|reels?|videos?|clips?)\b/i);
            const count = countMatch ? parseInt(countMatch[1], 10) : 3;
            // createIntent drops extra keys; the planner reads count and
            // platforms from originalPrompt, so it has to ride on the intent.
            return {
                ...this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.REPURPOSE_SHORTS, { constraints: { count, platform: this.inferPlatform(lower) } }),
                originalPrompt: prompt,
            };
        }

        // "extract personal stories" / "best parts for social" etc.
        // Maps to long_form_edit so clips are actually cut onto the timeline.
        // (analyze_structure now ALSO places real chapter markers on the
        // timeline from its detected sections, not just a chat summary —
        // see VideoEditorTools.analyzeStructure — but this route stays
        // long_form_edit for "extract"-phrased requests since that's the
        // one that produces trimmed, repurposable highlight clips.)
        if (matches('extractHighlights')) {
            return this.createIntent(INTENT_TYPES.LONG_FORM_BUILD, OPERATIONS.LONG_FORM_EDIT, {
                constraints: {
                    editMode: 'CLEAN_EDIT',
                    focus: 'highlights',
                    platform: this.inferPlatform(lower),
                    targetDuration: this._extractTargetDuration(lower),
                }
            });
        }

        if (matches('analyze')) {
            return this.createIntent(INTENT_TYPES.ANALYZE, OPERATIONS.ANALYZE_STRUCTURE, {
                constraints: {
                    platform: this.inferPlatform(lower),
                    targetDuration: this._extractTargetDuration(lower)
                }
            });
        }

        if (matches('hook')) {
            return this.createIntent(INTENT_TYPES.ANALYZE, OPERATIONS.FIND_HOOK, { constraints: {} });
        }

        // "match my b-roll to the dialogue" / "place cutaways automatically" —
        // reads word-level transcript timestamps + each clip's already-computed
        // visual content profile (VisualAnalyzer), no new LLM call. See
        // VideoEditorTools.placeContextualBroll.
        if (matches('contextualBroll')) {
            return this.createIntent(INTENT_TYPES.ANALYZE, OPERATIONS.PLACE_CONTEXTUAL_BROLL, { constraints: {} });
        }

        // "find stock footage of a city skyline from pexels" — a NEW asset
        // fetched from Pexels (services/PexelsService.js via
        // /api/stock/search), not a match against footage already imported.
        // See VideoEditorTools.fetchStockBroll.
        if (matches('fetchStockBroll')) {
            const query = this.extractStockQuery(lower);
            if (!query) {
                return this.needsClarification('What should I search stock footage for? (e.g., "find stock footage of a city skyline at night")');
            }
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.FETCH_STOCK_BROLL, { constraints: { query } });
        }

        if (matches('buildFromRushes')) {
            return this.createIntent(INTENT_TYPES.LONG_FORM_BUILD, OPERATIONS.BUILD_FROM_RUSHES, {
                constraints: {
                    platform: this.inferPlatform(lower),
                    targetDuration: this._extractTargetDuration(lower),
                    editMode: 'FULL_BUILD'
                }
            });
        }

        if (matches('cleanEdit')) {
            return this.createIntent(INTENT_TYPES.LONG_FORM_BUILD, OPERATIONS.LONG_FORM_EDIT, {
                constraints: { editMode: 'CLEAN_EDIT', actions: ['silence_removal', 'remove_filler_words', 'remove_repetition', 'enhance_audio'], platform: this.inferPlatform(lower) || 'podcast' }
            });
        }

        // ── Split-speakers compound (localParse) ──────────────────────────────
        {
            const _hasSplitSp = matches('splitSpeakers') || /\b(split\s+speakers?|separate\s+speakers?|diarize)\b/.test(lower);
            const _hasVMSignal = !negatesCameraEdit(lower) && (matches('virtualMulticam') || /\b(add\s+(virtual\s+)?multi[\s-]?cam(era)?|add\s+multicam)\b/.test(lower));

            if (_hasSplitSp && _hasVMSignal) {
                return {
                    intent: 'edit',
                    operation: 'compound_split_speakers_virtual_multicam',
                    parameters: {},
                    targets: [],
                    constraints: {},
                    confidence: 'HIGH',
                    missingParameters: [],
                    needs_clarification: false,
                };
            }

            if (_hasSplitSp) {
                return {
                    intent: 'edit',
                    operation: 'split_speakers',
                    parameters: {},
                    targets: [],
                    constraints: {},
                    confidence: 'HIGH',
                    missingParameters: [],
                    needs_clarification: false,
                };
            }
        }

        // ── Virtual multicam — check BEFORE compound_clean_dynamic to avoid
        // "multicam" token hijacking "clean + virtual multicam" prompts.
        {
            const _hasVMToken = matches('virtualMulticam') && !negatesCameraEdit(lower);
            const _hasClean   = lower.includes('clean') || lower.includes('remove silence');

            if (_hasClean && _hasVMToken) {
                return {
                    intent: 'edit',
                    operation: 'compound_clean_virtual_multicam',
                    parameters: {},
                    targets: [],
                    constraints: {},
                    confidence: 'HIGH',
                    missingParameters: [],
                    needs_clarification: false,
                };
            }

            if (_hasVMToken) {
                return {
                    intent: 'edit',
                    operation: 'virtual_multicam',
                    parameters: {},
                    targets: [],
                    constraints: {},
                    confidence: 'HIGH',
                    missingParameters: [],
                    needs_clarification: false,
                };
            }
        }

        // ── Organize / arrange clips (add to timeline + ML semantic reorder) ─────
        if (matches('organizeClips')) {
            return {
                intent: 'edit',
                operation: 'organize_clips',
                parameters: {},
                targets: [],
                constraints: {},
                confidence: 'HIGH',
                missingParameters: [],
                needs_clarification: false,
            };
        }

        // ── Rhythm zoom / dynamic multi-camera feel ────────────────────────────
        if (matches('rhythmZoom')) {
            return {
                intent: 'edit',
                operation: 'rhythm_zoom',
                parameters: zoomStyleParams(lower),
                targets: [],
                constraints: zoomStyleParams(lower),
                confidence: 'HIGH',
                missingParameters: [],
                needs_clarification: false,
            };
        }

        // ── Compound clean + dynamic (rhythm zoom) ────────────────────────────
        // Multicam vocabulary is excluded — it routes to virtualMulticam, not rhythmZoom.
        {
            const hasClean   = lower.includes('clean') || lower.includes('remove silence');
            const hasDynamic = lower.includes('dynamic') || lower.includes('zoom rhythm');
            if (hasClean && hasDynamic) {
                return {
                    intent: 'edit',
                    operation: 'compound_clean_dynamic',
                    parameters: zoomStyleParams(lower),
                    targets: [],
                    constraints: zoomStyleParams(lower),
                    confidence: 'HIGH',
                    missingParameters: [],
                    needs_clarification: false,
                };
            }
        }

        if (matches('youtubeOptimize')) {
            return this.createIntent(INTENT_TYPES.LONG_FORM_BUILD, OPERATIONS.LONG_FORM_EDIT, {
                constraints: {
                    editMode: 'YOUTUBE_OPTIMIZED',
                    platform: 'youtube',
                    targetDuration: this._extractTargetDuration(lower)
                }
            });
        }

        if (matches('removeRepetition')) {
            return {
                intent: 'edit',
                operation: 'remove_repetition',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: []
            };
        }

        if (matches('organizeClips')) {
            return {
                intent: 'edit',
                operation: 'organize_clips',
                parameters: {},
                confidence: 'HIGH',
                missingParameters: [],
            };
        }

        if (matches('reorderClips') || matches('reorganize') || matches('reorderSegments')) {
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.REORDER_CLIPS, { constraints: { prompt: lower } });
        }

        if (matches('undo')) return this.createIntent(INTENT_TYPES.UNDO, 'undo_action');
        if (matches('redo')) return this.createIntent(INTENT_TYPES.REDO, 'redo_action');

        if (matches('export')) {
            const format = this.extractExportFormat(lower);
            const quality = this.extractQuality(lower);
            return this.createIntent(INTENT_TYPES.EXPORT, OPERATIONS.EXPORT_VIDEO, {
                constraints: { format, quality }
            });
        }

        if (matches('speed')) {
            const speed = this.extractSpeed(lower);
            if (speed !== null) {
                return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.SET_CLIP_SPEED, {
                    targets: activeClip ? [activeClip.id] : [],
                    constraints: { speed }
                });
            }
            return this.needsClarification('What speed? (e.g., "2x faster", "half speed", "0.5x")');
        }

        if (matches('silence')) {
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.SILENCE_REMOVAL, {
                constraints: { threshold: this.extractSilenceThreshold(lower) }
            });
        }

        if (matches('fillerWords')) {
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.REMOVE_FILLER_WORDS, {
                targets: activeClip ? [activeClip.id] : [],
                constraints: {}
            });
        }

        if (matches('aspect')) {
            const ratio = this.extractAspectRatio(lower);
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.SET_ASPECT_RATIO, {
                constraints: { ratio }
            });
        }

        if (matches('split')) return this.parseSplitIntent(lower, activeClip, context);
        if (matches('cut')) return this.parseCutIntent(lower, activeClip, context);

        if (matches('trim')) {
            if (!activeClip && clips.length === 1) return this.parseTrimIntent(lower, clips[0], context);
            if (!activeClip) return this.needsClarification('Which clip should I trim? Please select a clip first.');
            return this.parseTrimIntent(lower, activeClip, context);
        }

        if (matches('remove')) {
            const clip = activeClip || (clips.length === 1 ? clips[0] : null);
            if (!clip) return this.needsClarification('Which clip should I remove? Please select one.');
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.REMOVE_CLIP, {
                targets: [clip.id],
                target_track_id: clip.trackId
            });
        }

        if (matches('transition')) return this.parseTransitionIntent(lower, activeClip);
        if (matches('filter')) return this.parseFilterIntent(lower, activeClip);
        if (matches('color')) return this.parseColorIntent(lower, activeClip);
        if (matches('text')) return this.parseTextIntent(lower);
        if (matches('volume')) return this.parseVolumeIntent(lower, activeClip);

        if (matches('duplicate')) {
            const clip = activeClip || (clips.length === 1 ? clips[0] : null);
            if (!clip) return this.needsClarification('Which clip should I duplicate?');
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.DUPLICATE_CLIP, { targets: [clip.id] });
        }

        if (matches('viral')) {
            const platform = this.inferPlatform(lower);
            if (platform) {
                return {
                    needs_clarification: true,
                    reason: `Making it viral for ${platform}. Should we keep the same duration, or shorten it for higher retention?`,
                    intent: INTENT_TYPES.OPTIMIZE,
                    operation: OPERATIONS.PLATFORM_OPTIMIZE,
                    targets: [],
                    constraints: { platform },
                    confidence: 'MEDIUM',
                    missingParameters: ['targetDuration', 'style']
                };
            }
            return {
                needs_clarification: true,
                reason: `Which platform is this for?\n1️⃣ TikTok / Reels\n2️⃣ YouTube Shorts\n3️⃣ YouTube (long-form)`,
                intent: INTENT_TYPES.OPTIMIZE,
                operation: OPERATIONS.PLATFORM_OPTIMIZE,
                targets: [],
                constraints: {},
                confidence: 'LOW',
                missingParameters: ['platform', 'targetDuration', 'style']
            };
        }

        if (matches('improve')) {
            return {
                needs_clarification: true,
                reason: `I can improve this! Is this primarily for:\n1️⃣ TikTok / Reels\n2️⃣ YouTube Shorts\n3️⃣ Regular YouTube`,
                intent: INTENT_TYPES.CREATIVE_EDIT,
                operation: OPERATIONS.CREATIVE_ENHANCE,
                targets: [],
                constraints: {},
                confidence: 'LOW',
                missingParameters: ['platform', 'style', 'strategies']
            };
        }

        // R92: recap of the saved ledger (what / why / impact), in more phrasings.
        if (IntentParser.isRecapRequest(lower)) {
            return this.createIntent(INTENT_TYPES.QUERY, 'query_session_summary', { constraints: {} });
        }

        if (/ease\s*up|less\s*aggressive|too\s*tight|cut\s*too\s*much|breathing\s*room|too\s*fast.*edit|lighten\s*up|back\s*off\s*the\s*cuts/.test(lower)) {
            return {
                intent: INTENT_TYPES.EDIT,
                operation: 'adjust_last_edit',
                targets: [],
                target_track_id: null,
                constraints: { direction: 'softer', referenceJobId: null },
                needs_clarification: false,
                confidence: 'MEDIUM',
                missingParameters: [],
            };
        }

        if (/restore\s+the|put\s+back|bring\s+back|undo\s+(what\s+you|the\s+last|that\s+edit)/.test(lower)) {
            return this.createIntent(INTENT_TYPES.UNDO, 'undo_action', {
                constraints: { scope: 'last_ai_edit' }
            });
        }

        // ── Smart contextual fallback — understand what the user is hinting at ──
        const smart = this._buildContextualSuggestion(lower, context);
        if (smart) return smart;

        return this._buildCommandSuggestions(prompt);
    }

    /**
     * Returns a conversational chat response when the prompt is a high-level or
     * ambiguous intent that we understood contextually but can't execute blindly.
     * The response tells the user what we detected and asks what they want to do.
     */
    static _buildContextualSuggestion(lower, context) {
        const isFrench = isFrenchUi();
        const hasTalkingHead  = /\b(talking[\s-]?head|selfie|on[\s-]?camera|to[\s-]?camera|face[\s-]?cam|presenter|solo|speaker)\b/.test(lower);
        const hasPodcast      = /\b(podcast|interview|conversation|discussion|guest|host)\b/.test(lower);
        const hasVlog         = /\b(vlog|vlogger|daily|lifestyle|travel|diary)\b/.test(lower);
        const hasTutorial     = /\b(tutorial|how[\s-]?to|explainer|lesson|training|course)\b/.test(lower);
        const hasGenericVideo = /\b(clip|video|footage|recording|take)\b/.test(lower);
        const hasEditIntent   = /\b(edit|improve|fix|make|help|work\s+on|do\s+(something|anything)|what\s+can|what\s+should|give\s+me|show\s+me|produce|process)\b/.test(lower);

        const chat = (message) => ({
            intent: INTENT_TYPES.CHAT,
            operation: OPERATIONS.CHAT,
            targets: [],
            constraints: {},
            confidence: 'HIGH',
            missingParameters: [],
            needs_clarification: false,
            message,
        });

        if (hasTalkingHead && hasEditIntent) {
            return chat(isFrench ?
                `Je vois une vidéo face caméra. Voici ce que je peux faire :\n\n` +
                `• « dynamiser le montage » — ajouter un rythme de zooms pour donner un effet multicaméra\n` +
                `• « nettoyer cette séquence » — supprimer les silences et les mots de remplissage\n` +
                `• « ajouter des sous-titres » — générer automatiquement des sous-titres\n` +
                `• « passer au format vertical » — recadrer en 9:16 pour TikTok ou Reels\n\n` +
                `Que souhaitez-vous travailler en priorité ?` :
                `I can see this is a talking head clip. Here's what I can do with it:\n\n` +
                `• "make it more dynamic" — adds zoom rhythm for a multi-camera feel\n` +
                `• "clean this clip" — removes silences and filler words\n` +
                `• "add captions" — auto-generates subtitles\n` +
                `• "make it vertical" — converts to 9:16 for TikTok/Reels\n\n` +
                `What would you like to focus on?`
            );
        }

        if (hasPodcast && hasEditIntent) {
            return chat(isFrench ?
                `D'accord, il s'agit d'un podcast ou d'une interview. Voici ce qui fonctionne bien :\n\n` +
                `• « nettoyer cette séquence » — supprimer les silences et les mots de remplissage\n` +
                `• « séparer les intervenants » — placer l'hôte et l'invité sur des pistes distinctes\n` +
                `• « ajouter des sous-titres » — générer automatiquement des sous-titres\n` +
                `• « dynamiser le montage » — rythmer les plans avec des zooms\n\n` +
                `Par quoi souhaitez-vous commencer ?` :
                `Got it — a podcast or interview clip. Here's what works best:\n\n` +
                `• "clean this clip" — removes silences and filler words\n` +
                `• "split speakers" — separates host and guest onto different tracks\n` +
                `• "add captions" — auto-generates subtitles\n` +
                `• "make it more dynamic" — adds zoom rhythm between shots\n\n` +
                `Where do you want to start?`
            );
        }

        if (hasVlog && hasEditIntent) {
            return chat(isFrench ?
                `C'est un vlog. Voici ce que je peux faire :\n\n` +
                `• « dynamiser le montage » — ajouter un rythme de zooms\n` +
                `• « nettoyer cette séquence » — supprimer les silences et les mots de remplissage\n` +
                `• « ajouter des sous-titres » — générer automatiquement des sous-titres\n` +
                `• « passer au format vertical » — recadrer en 9:16 pour Reels ou TikTok\n\n` +
                `Quel est votre objectif ?` :
                `A vlog — nice! Here's what I can do:\n\n` +
                `• "make it more dynamic" — zoom rhythm for energy\n` +
                `• "clean this clip" — silences and filler words removed\n` +
                `• "add captions" — auto-generates subtitles\n` +
                `• "make it vertical" — converts to 9:16 for Reels/TikTok\n\n` +
                `What's the goal?`
            );
        }

        if (hasTutorial && hasEditIntent) {
            return chat(isFrench ?
                `Je peux vous aider à améliorer cette vidéo pédagogique :\n\n` +
                `• « nettoyer cette séquence » — supprimer les silences et les mots de remplissage\n` +
                `• « ajouter des sous-titres » — générer des sous-titres accessibles\n` +
                `• « dynamiser le montage » — ajouter un rythme de zooms pour retenir l'attention\n` +
                `• « raccourcir à 10 minutes » — réduire la vidéo à la durée souhaitée\n\n` +
                `Que souhaitez-vous faire ?` :
                `Tutorial content — I can help polish it:\n\n` +
                `• "clean this clip" — removes silences and filler words\n` +
                `• "add captions" — auto-generates subtitles for accessibility\n` +
                `• "make it more dynamic" — zoom rhythm to keep attention\n` +
                `• "trim to 10 minutes" — shorten to a target length\n\n` +
                `What do you want to do?`
            );
        }

        // Generic "edit this video/clip" with no content-type context
        if (hasEditIntent && hasGenericVideo) {
            return chat(isFrench ?
                `Prêt à monter la vidéo. Que souhaitez-vous faire ?\n\n` +
                `• « dynamiser le montage » — ajouter du rythme pour capter l'attention\n` +
                `• « nettoyer cette séquence » — supprimer les silences et les mots de remplissage\n` +
                `• « ajouter des sous-titres » — générer des sous-titres\n` +
                `• « passer au format vertical » — recadrer en 9:16\n` +
                `• « raccourcir à 60 secondes » — réduire la durée\n` +
                `• « exporter » — rendre la vidéo finale` :
                `Ready to edit! What would you like to focus on?\n\n` +
                `• "make it more dynamic" — zoom rhythm for engagement\n` +
                `• "clean this clip" — silence + filler word removal\n` +
                `• "add captions" — auto-subtitles\n` +
                `• "make it vertical" — convert to 9:16\n` +
                `• "trim to 60 seconds" — shorten the clip\n` +
                `• "export" — render the final video`
            );
        }

        return null; // no context detected — use the generic fallback message
    }

    static parseTrimIntent(prompt, clip, context) {
        const duration = this.extractDuration(prompt);
        const targetDuration = this.extractTargetDuration(prompt);

        if (targetDuration !== null) {
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.TRIM_CLIP, {
                targets: [clip.id],
                target_track_id: clip.trackId,
                constraints: { targetDuration, from: 'end' }
            });
        }

        if (duration !== null) {
            const from = this.extractTrimFrom(prompt);
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.TRIM_CLIP, {
                targets: [clip.id],
                target_track_id: clip.trackId,
                constraints: { duration, from }
            });
        }

        if (/shorter|shorten|trim|tighten/i.test(prompt) && duration === null) {
            const defaultTrim = clip.duration ? clip.duration * 0.2 : 2;
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.TRIM_CLIP, {
                targets: [clip.id],
                target_track_id: clip.trackId,
                constraints: { duration: defaultTrim, from: 'end' }
            });
        }

        return this.needsClarification('How much should I trim? (e.g., "trim 5 seconds from the end")');
    }

    static parseSplitIntent(prompt, activeClip, context) {
        const clip = activeClip || (context?.clips?.length === 1 ? context.clips[0] : null);
        if (!clip) return this.needsClarification('Which clip should I split? Please select a clip first.');

        let mode = null;
        if (/half|middle|midpoint|in\s?2|in two|50[%]?/.test(prompt)) mode = 'midpoint';
        else if (/third|in\s?3|in three|33[%]?/.test(prompt)) mode = 'thirds';
        else if (/quarter|in\s?4|in four|25[%]?/.test(prompt)) mode = 'quarters';
        else if (/playhead|current position|here|at this point/.test(prompt)) mode = 'playhead';
        else mode = 'midpoint';

        const timestamp = this.extractExplicitTimestamp(prompt);
        if (timestamp !== null) mode = 'timestamp';

        return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.SPLIT_CLIP, {
            targets: [clip.id],
            target_track_id: clip.trackId,
            constraints: { mode, ...(timestamp !== null && { timestamp }) }
        });
    }

    static parseCutIntent(prompt, activeClip, context) {
        const clip = activeClip || (context?.clips?.length === 1 ? context.clips[0] : null);

        if (/\bto\b/.test(prompt)) {
            const targetDuration = this.extractTargetDuration(prompt);
            if (targetDuration !== null && clip) {
                return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.TRIM_CLIP, {
                    targets: [clip.id],
                    target_track_id: clip?.trackId,
                    constraints: { targetDuration, from: 'end' }
                });
            }
        }

        if (/out|remove|delete|cut|coupe|couper|enleve|enlève|retire|supprime/.test(prompt)) {
            const range = this.extractTimeRange(prompt);
            if (range) {
                return this.createIntent(INTENT_TYPES.CUT, OPERATIONS.CUT_SEGMENT, {
                    constraints: { start: range.start, end: range.end }
                });
            }
        }

        if (/here|playhead|current/.test(prompt)) {
            return this.createIntent(INTENT_TYPES.CUT, OPERATIONS.CUT_AT_PLAYHEAD, {
                targets: clip ? [clip.id] : []
            });
        }

        const timestamp = this.extractExplicitTimestamp(prompt);
        if (timestamp !== null) {
            return this.createIntent(INTENT_TYPES.CUT, OPERATIONS.CUT_AT_TIMESTAMP, {
                targets: clip ? [clip.id] : [],
                constraints: { timestamp }
            });
        }

        if (clip) {
            return this.createIntent(INTENT_TYPES.EDIT, OPERATIONS.SPLIT_CLIP, {
                targets: [clip.id],
                target_track_id: clip.trackId,
                constraints: { mode: 'playhead' }
            });
        }

        return this.needsClarification('How should I cut? (e.g., "cut at playhead", "cut at 0:30", "cut to 3 seconds")');
    }

    static parseTransitionIntent(prompt, activeClip) {
        const type = this.extractTransitionType(prompt);
        const duration = this.extractDuration(prompt) || 0.5;
        return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.ADD_TRANSITION, {
            targets: activeClip ? [activeClip.id] : [],
            constraints: { type, duration }
        });
    }

    static parseFilterIntent(prompt, activeClip) {
        const filterType = this.extractFilterType(prompt);
        const intensity = this.extractIntensity(prompt);
        return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.ADD_FILTER, {
            targets: activeClip ? [activeClip.id] : [],
            constraints: { type: filterType, intensity }
        });
    }

    static parseTextIntent(prompt) {
        const textMatch = prompt.match(/["']([^"']+)["']/);
        if (textMatch) {
            return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.ADD_TEXT, {
                constraints: { text: textMatch[1] }
            });
        }
        const textAfterKeyword = prompt.replace(/add\s+(text|title|caption|subtitle)[:\-]?\s*/i, '').trim();
        if (textAfterKeyword && textAfterKeyword.length > 0 && textAfterKeyword !== prompt.toLowerCase()) {
            return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.ADD_TEXT, {
                constraints: { text: textAfterKeyword }
            });
        }
        return this.needsClarification('What text should I add? (e.g., \'add title "Hello World"\')');
    }

    static parseVolumeIntent(prompt, activeClip) {
        if (/mute|silence the audio|no audio/.test(prompt)) {
            return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.ADJUST_VOLUME, {
                targets: activeClip ? [activeClip.id] : [],
                constraints: { volume: 0 }
            });
        }
        const volume = this.extractVolume(prompt);
        if (volume !== null) {
            return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.ADJUST_VOLUME, {
                targets: activeClip ? [activeClip.id] : [],
                constraints: { volume }
            });
        }
        return this.needsClarification('What volume level? (e.g., "50%", "louder", "mute")');
    }

    static parseColorIntent(prompt, activeClip) {
        const adjustments = {};
        const current = activeClip?.grading || {};
        const pct = key => Number.isFinite(Number(current[key])) ? Number(current[key]) : 100;
        const signed = key => Number.isFinite(Number(current[key])) ? Number(current[key]) : 0;
        const absoluteOrDelta = (key, neutral = 100) => {
            const base = pct(key);
            const explicit = prompt.match(new RegExp(`\\b(?:to|at|set(?:\\s+it)?\\s+to)\\s*(-?\\d+(?:\\.\\d+)?)\\s*%?`));
            if (explicit) return Number(explicit[1]);
            const delta = prompt.match(/\b(?:by|de|decreased? by|increased? by)\s+(\d+(?:\.\d+)?)\s*%?/);
            if (delta) return base + (/\b(?:decrease|reduce|lower|less|dim|minimise|diminish)\b/.test(prompt) ? -1 : 1) * Number(delta[1]);
            if (/\b(?:decrease|reduce|lower|less|dim|minimise|diminish)\b/.test(prompt)) return base - 12;
            if (/\b(?:increase|boost|raise|more|enhance|increase)\b/.test(prompt)) return base + 12;
            return neutral;
        };
        const signedOrDelta = (key, direction) => {
            const base = signed(key);
            const explicit = prompt.match(new RegExp(`\\b(?:to|at|set(?:\\s+it)?\\s+to)\\s*(-?\\d+(?:\\.\\d+)?)\\s*%?`));
            if (explicit) return Number(explicit[1]);
            const delta = prompt.match(/\b(?:by|de|decreased? by|increased? by)\s+(\d+(?:\.\d+)?)\s*%?/);
            if (delta) return base + direction * Number(delta[1]);
            return base + direction * 18;
        };

        if (/\b(?:saturation|saturat|desaturat)\b/.test(prompt)) adjustments.saturation = absoluteOrDelta('saturation');
        if (/\b(?:brightness|brighten|darken|exposure)\b/.test(prompt)) {
            if (/\bexposure\b/.test(prompt)) adjustments.exposure = signedOrDelta('exposure', /\b(?:lower|reduce|decrease|darken)\b/.test(prompt) ? -1 : 1);
            else adjustments.brightness = absoluteOrDelta('brightness');
        }
        if (/\bcontrast\b/.test(prompt)) adjustments.contrast = absoluteOrDelta('contrast');
        if (/\b(?:warm|warmth|cool|cooler|temperature|temp)\b/.test(prompt)) {
            adjustments.temperature = signedOrDelta('temperature', /\b(?:cool|cooler|cold|lower|reduce|decrease)\b/.test(prompt) ? -1 : 1);
        }
        if (/\b(?:tint|magenta|green cast)\b/.test(prompt)) {
            adjustments.tint = signedOrDelta('tint', /\b(?:green|less magenta|reduce|decrease|lower)\b/.test(prompt) ? -1 : 1);
        }
        if (/\b(?:white balance|neutralize the color|neutralise the colour|remove the color cast|remove the colour cast)\b/.test(prompt)
            && adjustments.temperature === undefined && adjustments.tint === undefined) {
            adjustments.temperature = 0;
            adjustments.tint = 0;
        }
        if (/\bhighlights?\b/.test(prompt)) adjustments.highlights = signedOrDelta('highlights', /\b(?:lower|reduce|decrease|pull)\b/.test(prompt) ? -1 : 1);
        if (/\bshadows?\b/.test(prompt)) adjustments.shadows = signedOrDelta('shadows', /\b(?:lower|reduce|decrease|crush)\b/.test(prompt) ? -1 : 1);
        if (/\bvibrance\b/.test(prompt)) adjustments.vibrance = signedOrDelta('vibrance', /\b(?:lower|reduce|decrease)\b/.test(prompt) ? -1 : 1);

        if (Object.keys(adjustments).length === 0) {
            const look = prompt.match(/\b(cinematic|vibrant|warm|cool|vintage|film|natural|moody)\b/);
            if (look) {
                return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.COLOR_GRADE, {
                    targets: activeClip ? [activeClip.id] : [],
                    constraints: { style: look[1] }
                });
            }
            return this.needsClarification('What color adjustments? (e.g., "increase saturation", "add warmth")');
        }
        return this.createIntent(INTENT_TYPES.APPLY_EFFECT, OPERATIONS.COLOR_GRADE, {
            targets: activeClip ? [activeClip.id] : [],
            constraints: { adjustments }
        });
    }

    // ── Extractors ────────────────────────────────────────────────────────────

    static extractExplicitTimestamp(prompt) {
        const timeMatch = prompt.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
        if (timeMatch) {
            const h = timeMatch[3] ? parseInt(timeMatch[1]) : 0;
            const m = timeMatch[3] ? parseInt(timeMatch[2]) : parseInt(timeMatch[1]);
            const s = timeMatch[3] ? parseInt(timeMatch[3]) : parseInt(timeMatch[2]);
            return h * 3600 + m * 60 + s;
        }
        const secMatch = prompt.match(/(\d+(?:\.\d+)?)\s*(?:seconds?|sec|s\b)/i);
        if (secMatch) return parseFloat(secMatch[1]);
        return null;
    }

    static extractTargetDuration(prompt) {
        const toMatch = prompt.match(/(?:to|at|=)\s*(\d+(?:\.\d+)?)\s*(?:seconds?|sec|s\b)/i);
        if (toMatch) return parseFloat(toMatch[1]);
        const clipMatch = prompt.match(/(\d+(?:\.\d+)?)\s*(?:second|sec)\s*(?:clip|long|video)/i);
        if (clipMatch) return parseFloat(clipMatch[1]);
        const minMatch = prompt.match(/(?:to|at)\s*(\d+(?:\.\d+)?)\s*(?:minute|min)/i);
        if (minMatch) return parseFloat(minMatch[1]) * 60;
        return null;
    }

    static extractTrimFrom(prompt) {
        if (/start|beginning|front|head/.test(prompt)) return 'start';
        return 'end';
    }

    static extractTimeRange(prompt) {
        const rangeMatch = prompt.match(/(?:from|de)?\s*(\d{1,2}:\d{2})\s*(?:to|until|a|à|-)\s*(\d{1,2}:\d{2})/i);
        if (rangeMatch) {
            return {
                start: this.parseTimeString(rangeMatch[1]),
                end: this.parseTimeString(rangeMatch[2])
            };
        }
        return null;
    }

    static parseTimeString(timeStr) {
        const parts = timeStr.split(':').map(Number);
        return parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0] * 3600 + parts[1] * 60 + parts[2];
    }

    static extractDuration(prompt) {
        const match = prompt.match(/(\d+(?:\.\d+)?)\s*(?:seconds?|sec|s\b)/i);
        return match ? parseFloat(match[1]) : null;
    }

    static extractSpeed(prompt) {
        if (/double|2x speed/.test(prompt)) return 2.0;
        if (/half speed|50%\s*speed|0\.5x/.test(prompt)) return 0.5;
        if (/triple|3x/.test(prompt)) return 3.0;
        if (/quarter speed|0\.25x/.test(prompt)) return 0.25;
        if (/slow.?motion|slo.?mo/.test(prompt)) return 0.5;
        if (/timelapse|time.?lapse/.test(prompt)) return 4.0;
        if (/1\.5x/.test(prompt)) return 1.5;
        if (/4x/.test(prompt)) return 4.0;
        if (/speed up|faster|make.+faster|make.+quicker/.test(prompt)) return 2.0;
        if (/slow down|slower|make.+slower/.test(prompt)) return 0.5;
        const match = prompt.match(/(\d+(?:\.\d+)?)\s*x/);
        return match ? parseFloat(match[1]) : null;
    }

    /**
     * Pulls the search subject out of a "find stock footage of X" style
     * request, for OPERATIONS.FETCH_STOCK_BROLL. Returns null when no
     * subject could be isolated (caller asks for clarification instead of
     * sending an empty query to Pexels).
     * @param {string} prompt lowercased prompt
     * @returns {string|null}
     */
    static extractStockQuery(prompt) {
        const p = String(prompt || '').trim();

        // "b-roll of X from stock/vecteezy/pexels" / "footage of X from stock/vecteezy/pexels"
        let m = p.match(/\b(?:b-?roll|footage|video|clip)\s+(?:of|for|showing|about)\s+(.+?)\s+from\s+(?:stock|vecteezy|pexels)\b/i);
        if (m && m[1].trim()) return m[1].trim().replace(/[.?!]+$/, '');

        // "search vecteezy/pexels/stock for X"
        m = p.match(/\bsearch\s+(?:stock|vecteezy|pexels)\s+for\s+(.+)$/i);
        if (m && m[1].trim()) return m[1].trim().replace(/[.?!]+$/, '');

        // "find/get/add/fetch/insert/grab [me] [some] stock/vecteezy/pexels footage/video/clip/b-roll (of|for|showing|about) X"
        m = p.match(/\b(?:find|get|fetch|add|insert|grab|pull)\b[^.?!]*?\b(?:stock|vecteezy|pexels)\b[^.?!]*?\b(?:footage|video|clip|clips|b-?roll)\b\s*(?:of|for|showing|about)?\s*(.*)$/i);
        if (m && m[1].trim()) return m[1].trim().replace(/[.?!]+$/, '');

        return null;
    }

    static extractAspectRatio(prompt) {
        if (/9[:\s]?16|vertical|portrait|tiktok|reel|shorts/.test(prompt)) return '9:16';
        if (/16[:\s]?9|horizontal|landscape|youtube|widescreen/.test(prompt)) return '16:9';
        if (/1[:\s]?1|square|instagram/.test(prompt)) return '1:1';
        if (/4[:\s]?3/.test(prompt)) return '4:3';
        if (/21[:\s]?9|ultrawide|cinematic/.test(prompt)) return '21:9';
        return '16:9';
    }

    static extractSilenceThreshold(prompt) {
        const match = prompt.match(/-?\d+\s*dB/i);
        return match ? match[0] : '-30dB';
    }

    static extractExportFormat(prompt) {
        if (/mp4/.test(prompt)) return 'mp4';
        if (/mov/.test(prompt)) return 'mov';
        if (/webm/.test(prompt)) return 'webm';
        if (/gif/.test(prompt)) return 'gif';
        return 'mp4';
    }

    static extractQuality(prompt) {
        if (/4k|2160/.test(prompt)) return '4k';
        if (/1080|full hd/.test(prompt)) return '1080p';
        if (/720|hd/.test(prompt)) return '720p';
        if (/480/.test(prompt)) return '480p';
        return '1080p';
    }

    static extractTransitionType(prompt) {
        if (/dissolve|crossfade|cross.?fade/.test(prompt)) return 'dissolve';
        if (/wipe/.test(prompt)) return 'wipe';
        if (/slide/.test(prompt)) return 'slide';
        if (/zoom/.test(prompt)) return 'zoom';
        return 'fade';
    }

    static extractFilterType(prompt) {
        if (/blur/.test(prompt)) return 'blur';
        if (/sharpen/.test(prompt)) return 'sharpen';
        if (/vignette/.test(prompt)) return 'vignette';
        if (/black.?and.?white|b.?&.?w|grayscale|desaturate/.test(prompt)) return 'grayscale';
        if (/sepia/.test(prompt)) return 'sepia';
        return 'none';
    }

    static extractIntensity(prompt) {
        const match = prompt.match(/(\d+)\s*%/);
        return match ? parseInt(match[1]) / 100 : 0.5;
    }

    static extractVolume(prompt) {
        if (/louder|turn up|boost|increase|raise/.test(prompt)) return 1.5;
        if (/quieter|softer|turn down|lower|decrease/.test(prompt)) return 0.5;
        const match = prompt.match(/(\d+)\s*%/);
        return match ? parseInt(match[1]) / 100 : null;
    }

    static extractPercentage(prompt) {
        const match = prompt.match(/(\d+)\s*%/);
        return match ? parseInt(match[1]) : null;
    }

    static inferPlatform(prompt) {
        if (/tiktok|tik.?tok/.test(prompt)) return 'TikTok';
        if (/reel|reels/.test(prompt)) return 'Instagram Reels';
        if (/shorts|youtube.?short/.test(prompt)) return 'YouTube Shorts';
        if (/youtube/.test(prompt)) return 'YouTube';
        if (/instagram|insta/.test(prompt)) return 'Instagram';
        if (/twitter|x\.com/.test(prompt)) return 'Twitter/X';
        if (/podcast/.test(prompt)) return 'Podcast';
        return null;
    }

    static _extractTargetDuration(prompt) {
        const minMatch = prompt.match(/(\d+(?:\.\d+)?)\s*(?:minute|min)/i);
        if (minMatch) return parseFloat(minMatch[1]) * 60;
        const secMatch = prompt.match(/(\d+(?:\.\d+)?)\s*(?:seconds?|sec|s\b)/i);
        if (secMatch) return parseFloat(secMatch[1]);
        const hourMatch = prompt.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hr)/i);
        if (hourMatch) return parseFloat(hourMatch[1]) * 3600;
        return null;
    }

    static createIntent(intent, operation, extras = {}) {
        const baseIntent = {
            intent,
            operation,
            targets: extras.targets || [],
            target_track_id: extras.target_track_id || null,
            constraints: extras.constraints || {},
            needs_clarification: false
        };

        const validation = IntentValidator.validate({
            operation,
            parameters: {
                ...baseIntent.constraints,
                targets: baseIntent.targets,
                clipId: baseIntent.targets[0],
                trimType: baseIntent.constraints.from
            }
        });

        return {
            ...baseIntent,
            confidence: validation.confidence,
            missingParameters: validation.missingParameters
        };
    }

    static needsClarification(reason) {
        return {
            needs_clarification: true,
            reason,
            intent: null,
            operation: null,
            targets: [],
            constraints: {}
        };
    }

    /**
     * @param {object} result
     * @param {string} [prompt] — the user's original, raw request text. Passed
     *        explicitly by every call site in parse() rather than relying on
     *        result.originalPrompt, which not every upstream path sets (the
     *        server LLM's JSON response, for one, never echoes it back).
     */
    static validateAndNormalize(result, prompt) {
        // The API parser has returned both flat `{ operation }` and nested
        // `{ intent: { operation } }` shapes over time. Normalize before
        // extracting caption language so neither response shape can drop an
        // explicit output-language request.
        const operation = result.operation || result.intent?.operation || null;
        const constraints = { ...(result.parameters || {}), ...(result.constraints || {}) };
        if (operation === 'auto_captions') {
            const targetLanguage = extractCaptionTargetLanguage(prompt || result.originalPrompt);
            if (targetLanguage) {
                constraints.targetLanguage = targetLanguage;
                constraints.language = 'auto';
            }
        }
        // Caption intents can be recognized by the registry before the
        // local-first parser gets a chance to attach the user's timeline
        // selection. Resolve the scope here so every parse path behaves the
        // same way.
        if (operation === 'auto_captions' && !constraints.scope) {
            const text = String(prompt || result.originalPrompt || '').toLowerCase();
            const asksForWholeEdit = /\b(all|entire|whole|full video|whole timeline)\b/.test(text);
            const asksForSpecificClip = /\b(this|that|selected|current|specific)\s+(?:video\s+)?clip\b/.test(text);
            if (!asksForWholeEdit) {
                const timeline = ContextGenerator.getTimelineContext();
                const selectedRange = timeline.selectedTimelineRange;
                if (selectedRange?.end > selectedRange?.start) {
                    constraints.scope = 'range';
                    constraints.range_start = selectedRange.start;
                    constraints.range_end = selectedRange.end;
                } else if (asksForSpecificClip && timeline.activeClipId) {
                    constraints.scope = 'clip';
                    constraints.clip_id = timeline.activeClipId;
                }
            }
        }

        // Compound requests are planned one operation at a time. Preserve a
        // language named alongside the caption request on the caption
        // subcommand, even when the planner/API did not attach it there.
        const commands = Array.isArray(result.commands) ? result.commands.map(command => {
            if (command?.operation !== 'auto_captions') return command;
            const targetLanguage = extractCaptionTargetLanguage(command.prompt || prompt || result.originalPrompt);
            if (!targetLanguage) return command;
            return {
                ...command,
                constraints: {
                    ...(command.constraints || {}),
                    targetLanguage,
                    language: 'auto',
                },
            };
        }) : null;

        // R124: a long_form_edit request can be a single short phrase ("edit
        // this for me") or an entire multi-paragraph creative brief. Neither
        // CommandRegistry's phrase matching nor the server LLM's flat
        // operation+parameters schema has anywhere for caption-specific detail
        // ("highlight important keywords with an accent color", "keep clear of
        // the speaker's face") to land, so it was silently dropped before ever
        // reaching the long-form planner. Attaching it here — unconditionally,
        // from the ORIGINAL prompt text, regardless of which path resolved the
        // operation — means that detail survives no matter how the request got
        // classified. An explicit constraints.captionBrief from upstream (none
        // currently sets one, but if that changes) is left untouched.
        if (operation === 'long_form_edit' && constraints.captionBrief === undefined) {
            const text = prompt || result.originalPrompt || '';
            if (text) constraints.captionBrief = CaptionBriefParser.parseCaptionBrief(text);
        }
        // R125: same reasoning, for the visual-direction half of a brief —
        // see VisualBriefParser.js.
        if (operation === 'long_form_edit' && constraints.visualBrief === undefined) {
            const text = prompt || result.originalPrompt || '';
            if (text) constraints.visualBrief = VisualBriefParser.parseVisualBrief(text);
        }

        return {
            intent: result.intent || null,
            operation,
            ...(commands ? { commands } : {}),
            targets: result.targets || [],
            target_track_id: result.target_track_id || null,
            // Local-first intents put their settings in `parameters` (e.g. the
            // CLEAN_EDIT actions list); the planner reads `constraints`. They
            // were silently dropped here. `constraints` wins on a clash.
            constraints,
            needs_clarification: result.needs_clarification || false,
            reason: result.reason || null,
            message: result.message || null,
            confidence: result.confidence
                ? String(result.confidence).toUpperCase()
                : (result.needs_clarification ? 'LOW' : 'HIGH'),
            missingParameters: result.missingParameters || [],
            originalPrompt: result.originalPrompt || prompt || null,
            intentDraft: result.intentDraft || null,
            // Keep skills on all parser paths (registry, local, and API) so a
            // deterministic EditPlanner plan has the same guidance available
            // as an AI-generated plan.
            activeEditingSkills: ContextGenerator.getStructuredContext()?.ProjectContext?.activeEditingSkills || [],
        };
    }
}

export default IntentParser;
